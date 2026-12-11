#!/usr/bin/env node
// CodeBuddy Code statusline:
//   模型 + 目录 + Git + 会话 token 量 + 上下文窗口(已用/总量) + 账号积分
//   + 缓存命中率 ch (逐调用汇总自 transcript, 见 transcriptCacheStats)
//   + 内存使用率 (系统 RAM 占用, 见 memInfo)
// 由 CodeBuddy 按 statusLine 配置调用 (Windows: statusline.cmd; Linux/macOS: statusline.sh 或直接 node);
// CodeBuddy 通过 stdin 传入会话 JSON。
// 积分段: 读本地缓存(5min TTL), 过期时同进程内联刷新(2.5s 超时兜底)。
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");
const crypto = require("crypto");

// ---------------------------------------------------------------------------
// 账号积分: 调 billing 接口查剩余积分与到期
//   token 依次检索, 命中即返回:
//     1) 当前进程的 CODEBUDDY_AUTH_TOKEN (CodeBuddy 实际使用的账号);
//     2) ~/.codebuddy/settings.json 的 env.CODEBUDDY_AUTH_TOKEN (CLI 的 env 配置源);
//     3) 桌面端登录态 Tencent-Cloud.coding-copilot.info (新版);
//     4) 同目录 workbuddy-desktop.info (旧版桌面登录态)。
//   base/X-Domain 由 token 的 JWT iss 决定。
// ---------------------------------------------------------------------------
const CREDITS_CACHE = path.join(os.homedir(), ".codebuddy", "statusline-credits.json");
const CREDITS_TTL = 5 * 60 * 1000;
// 缓存条目结构版本: 旧版只有 remain/expireAt, 缺 临期额度 expireRemain, 读到即当过期重取
//   (否则会短暂出现"已临期但显示不出临期额度"的半截状态)
const CREDITS_SCHEMA = 1;
const CREDITS_KEEP_MS = 24 * 3600 * 1000; // 写入时清理超过 24h 的桶
const SETTINGS_FILE = path.join(os.homedir(), ".codebuddy", "settings.json");
// 桌面端登录态文件: 新版 Tencent-Cloud.coding-copilot.info, 旧版 workbuddy-desktop.info
//   数据目录随平台而异 (VS Code 系扩展的 Paths.appData 口径):
//     Windows: %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth
//     Linux:   $XDG_DATA_HOME (默认 ~/.local/share)/CodeBuddyExtension/Data/Public/auth
//     macOS:   ~/Library/Application Support/CodeBuddyExtension/Data/Public/auth
function authDir() {
  const home = os.homedir();
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "CodeBuddyExtension", "Data", "Public", "auth");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "CodeBuddyExtension", "Data", "Public", "auth");
}
const AUTH_FILES = [
  path.join(authDir(), "Tencent-Cloud.coding-copilot.info"),
  path.join(authDir(), "workbuddy-desktop.info"),
];
// 商品码与 workbuddy-switch 同源: 前 5 个为免费包, 后 6 个为付费包
const FREE_PACKAGE_CODES = ["TCACA_code_008_cfWoLwvjU4", "TCACA_code_007_nzdH5h4Nl0", "TCACA_code_028_NtpWi0jzXs", "TCACA_code_029_6wCGEWquYy", "TCACA_code_030_BjSt89qTvr"];
const PAID_PACKAGE_CODES = ["TCACA_code_002_AkiJS3ZHF5", "TCACA_code_023_4xbGhMrE6q", "TCACA_code_026_BaESVICNoi", "TCACA_code_027_0FCGVA6vSa", "TCACA_code_009_0XmEQc2xOf", "TCACA_code_038_OhvqZtiPKr"];
// 实验: 生成速度估算的会话级状态 (由 CB_STATUSLINE_EXPERIMENT_ON 启用)
const SPEED_STATE_FILE = path.join(os.homedir(), ".codebuddy", "statusline-speed.json");

function httpPost(url, headers, body) {
  return new Promise((resolve) => {
    try {
      const req = https.request(url, { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) } }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(d));
      });
      req.on("error", () => resolve(""));
      req.setTimeout(8000, () => { req.destroy(); resolve(""); });
      req.end(body);
    } catch { resolve(""); }
  });
}

// 剩余积分: 多字段候选 (字符串数值), 与 workbuddy-switch credits.rs 同口径
function pkgRemain(p) {
  const v = p.CycleCapacityRemainPrecise ?? p.CycleCapacityRemain ?? p.CapacityRemainPrecise ?? p.CapacityRemain;
  const n = parseFloat(v);
  return isNaN(n) ? 0 : n;
}
// 到期时间: 毫秒/秒时间戳或日期字符串, 统一转毫秒
function pkgExpire(p) {
  const v = p.DeductionEndTime ?? p.deductionEndTime ?? p.ExpiredTime ?? p.expiredTime ?? p.CycleEndTime;
  if (v == null) return null;
  if (typeof v === "number" || /^\d+$/.test(String(v).trim())) {
    let n = +v;
    if (n < 1e12) n *= 1000; // 秒→毫秒
    return isNaN(n) ? null : n;
  }
  const t = Date.parse(String(v).replace(" ", "T"));
  return isNaN(t) ? null : t;
}

// 取 token: 进程 env -> settings.json env -> 两个桌面登录态文件, 依次检索命中即返回
//   文件缺失或解析失败都继续下一路, 不中断后续检索
function readToken() {
  const env = process.env.CODEBUDDY_AUTH_TOKEN;
  if (env) return env;
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    const t = j.env && j.env.CODEBUDDY_AUTH_TOKEN;
    if (t) return t;
  } catch { /* 继续下一路 */ }
  for (const file of AUTH_FILES) {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      const a = j.auth || j;
      const t = a.accessToken || a.access_token;
      if (t) return t;
    } catch { /* 文件缺失或解析失败, 继续下一路 */ }
  }
  return null;
}
// 解码 JWT payload (不验签), 取 iss 以决定请求 base / X-Domain
function jwtPayload(token) {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch { return null; }
}
// 缓存分桶 key: token 过长不直接落盘, 用 sha256 前 16 位十六进制区分账号
function tokenKey(token) {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

async function fetchCredits() {
  const token = readToken();
  if (!token) return;
  // token 签发域决定 base/X-Domain (不一致会被网关拒); 缺 iss 时兜底 codebuddy.cn
  let base = "https://www.codebuddy.cn", domain = "";
  const pl = jwtPayload(token);
  if (pl && typeof pl.iss === "string") {
    try { const u = new URL(pl.iss); base = u.origin; domain = u.host; } catch {}
  }
  const headers = {
    "Authorization": `Bearer ${token}`,
    "X-Domain": domain,
    "X-Client-Platform": "web",
    "Content-Type": "application/json",
    "Accept": "application/json",
  };
  const now = new Date();
  const s = new Date(now); s.setHours(0, 0, 0, 0);
  const e = new Date(now); e.setHours(23, 59, 59, 999);
  const f = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")} ${String(x.getHours()).padStart(2, "0")}:${String(x.getMinutes()).padStart(2, "0")}:${String(x.getSeconds()).padStart(2, "0")}`;
  const [freeR, paidR] = await Promise.all([
    httpPost(base + "/billing/meter/get-user-resource-free-packages", headers, JSON.stringify({ PageNumber: 1, PageSize: 200, Status: [0, 3], SlicePeriodStartTime: f(s), SlicePeriodEndTime: f(e), PackageCodes: FREE_PACKAGE_CODES })),
    httpPost(base + "/billing/meter/get-user-resource-paid-packages", headers, JSON.stringify({ PageNumber: 1, PageSize: 200, Status: [0, 3], PackageCodes: PAID_PACKAGE_CODES, NeedRenewInfo: true })),
  ]);
  const pick = (txt) => {
    try {
      const o = JSON.parse(txt);
      if (!(o.code === 0 || o.code === 200)) return [];
      const d = o.data || {};
      return d.Accounts || d.accounts || [];
    } catch { return []; }
  };
  const recs = [...pick(freeR), ...pick(paidR)];
  if (!recs.length) return;
  // 最近到期的额度: 总数之外再显示"最先会过期的部分"
  //   按天归组 (口径与显示一致: ceil), 同一天到期的包累加 —— 免费包是按天发的,
  //   同一天往往不止一包; 只取其中一包会少算, 只按毫秒相等累加则会漏掉同天不同时的包
  let remain = 0, expireAt = null, expireDays = null, expireRemain = null;
  const nowMs = Date.now();
  for (const p of recs) {
    const r = pkgRemain(p);
    if (r <= 0) continue;
    remain += r;
    const ex = pkgExpire(p);
    if (!ex || ex <= nowMs) continue;
    const days = Math.ceil((ex - nowMs) / 86400000);
    if (expireDays == null || days < expireDays) {
      expireDays = days;
      expireAt = ex;
      expireRemain = r;
    } else if (days === expireDays) {
      expireRemain += r;
      if (ex < expireAt) expireAt = ex;
    }
  }
  // 按当前 token hash 分桶写缓存: 保留 24h 内其他账号的桶, 清掉更旧的
  try {
    const all = {};
    const now = Date.now();
    try {
      const old = JSON.parse(fs.readFileSync(CREDITS_CACHE, "utf8"));
      if (old && typeof old === "object") {
        for (const [k, v] of Object.entries(old)) {
          if (v && typeof v === "object" && typeof v.ts === "number" && now - v.ts < CREDITS_KEEP_MS) all[k] = v;
        }
      }
    } catch {}
    all[tokenKey(token)] = {
      v: CREDITS_SCHEMA,
      ts: now,
      remain: +remain.toFixed(1),
      expireAt, // 最近到期那一档里最早的时间点 (仅展示/排查用)
      expireDays,
      expireRemain: expireRemain == null ? null : +expireRemain.toFixed(1),
    };
    fs.writeFileSync(CREDITS_CACHE, JSON.stringify(all));
  } catch {}
}

// ---------------------------------------------------------------------------
// 缓存命中率: 从 transcript 逐调用汇总 (数据源实测结论 2026-09-07):
//   - context_window.current_usage 是"最近一次调用"用量而非会话累计, 差分法不可行
//   - cost.total_api_duration_ms 在 /clear 后冻结不变, 不能算 tps
//   - transcript 每调用 rawUsage 自洽: prompt_cache_hit + prompt_cache_miss = prompt_tokens
//   ch = Σhit / Σprompt (transcript 即账本, 天然含 7 天内的全部调用, 无需自建存储)
// ---------------------------------------------------------------------------
function transcriptCacheStats(p) {
  try {
    const raw = fs.readFileSync(p, "utf8");
    // CodeBuddy transcript 为拼接 JSON 对象流(非 JSONL/数组), 字符串感知括号配平逐个提取
    let sumHit = 0, sumPrompt = 0;
    let depth = 0, start = -1, inStr = false, esc = false;
    const handle = (s) => {
      try {
        const e = JSON.parse(s);
        const ru = e.providerData && e.providerData.rawUsage;
        if (ru && ru.prompt_tokens != null) {
          sumPrompt += ru.prompt_tokens || 0;
          sumHit += ru.prompt_cache_hit_tokens || 0;
        }
      } catch {}
    };
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") { if (depth === 0) start = i; depth++; }
      else if (c === "}") { depth--; if (depth === 0 && start >= 0) { handle(raw.slice(start, i + 1)); start = -1; } }
    }
    return { hit: sumHit, prompt: sumPrompt };
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// 实验: 生成速度估算 (env CB_STATUSLINE_EXPERIMENT_ON=1 启用)
//   按 session_id 持久化记账, 单条记录字段:
//     total_output_tokens / total_api_duration_ms  = 上次有效观测的累计值 (基线)
//     session_total_api_duration_ms                 = 合格 Δapi 的累计 (初值 0)
//     session_total_api_calls                       = 累计过 session_total_api_duration_ms 的次数 (初值 0)
//     init_total_output_tokens                      = 建账时的 total_output_tokens, 之后不变
//     ts                                             = 最近一次更新时间戳
//   TTL 24h: 记录缺失或超时都视为不存在。
//   每观测一次:
//     不存在   -> 仅建账: 基线=当前值, session_total_api_duration_ms=0,
//                session_total_api_calls=0,
//                init_total_output_tokens=当前 total_output_tokens
//     已存在   -> 仅当 Δout>0 且 Δapi>0 时同时前移两基线并刷新 ts;
//                若再满足 Δout*1000/Δapi > 1 (token/s, ms 归一为秒) 则
//                session_total_api_duration_ms += Δapi, session_total_api_calls += 1。
//   显示 tps = (当前 total_output_tokens - init_total_output_tokens) * 1000
//                / session_total_api_duration_ms。
//   返回 null 表示暂无值可显示 (未建账/无累计时长/无新增输出)。
// ---------------------------------------------------------------------------
const SPEED_TTL = 24 * 3600 * 1000;
const SPEED_KEEP_MS = 7 * 24 * 3600 * 1000; // 记账文件清理: 剔除超过 7 天未更新的会话
// 写前清理超过 SPEED_KEEP_MS 未更新的记录 (超过 SPEED_TTL 的条目读取时本就视为不存在)
function writeSpeedState(st) {
  const now = Date.now();
  for (const k of Object.keys(st)) {
    const r = st[k];
    if (!r || typeof r.ts !== "number" || now - r.ts >= SPEED_KEEP_MS) delete st[k];
  }
  try { fs.writeFileSync(SPEED_STATE_FILE, JSON.stringify(st)); } catch {}
}
function calcSpeedTps(d) {
  const sid = d.session_id;
  const cw = d.context_window || {};
  const cost = d.cost || {};
  const out = cw.total_output_tokens || 0;
  const api = cost.total_api_duration_ms;
  if (!sid || typeof api !== "number" || !isFinite(api)) return null;
  let st = null;
  try { st = JSON.parse(fs.readFileSync(SPEED_STATE_FILE, "utf8")); } catch {}
  if (!st || typeof st !== "object") st = {};
  const now = Date.now();
  const rec = st[sid];
  if (!rec || typeof rec.ts !== "number" || now - rec.ts >= SPEED_TTL || typeof rec.init_total_output_tokens !== "number") {
    // 不存在或 TTL 过期: 仅建账
    st[sid] = {
      total_output_tokens: out,
      total_api_duration_ms: api,
      session_total_api_duration_ms: 0,
      session_total_api_calls: 0,
      init_total_output_tokens: out,
      ts: now,
    };
    writeSpeedState(st);
    return null;
  }
  const dOut = out - rec.total_output_tokens;
  const dApi = api - rec.total_api_duration_ms;
  if (dOut > 0 && dApi > 0) {
    // 有效观测段: 基线前移 + 刷新 ts; s>1 (token/s) 才累计时长
    rec.total_output_tokens = out;
    rec.total_api_duration_ms = api;
    rec.ts = now;
    if ((dOut * 1000) / dApi > 1) {
      rec.session_total_api_duration_ms += dApi;
      rec.session_total_api_calls = (rec.session_total_api_calls || 0) + 1;
    }
    writeSpeedState(st);
  }
  const acc = rec.session_total_api_duration_ms || 0;
  const gained = out - rec.init_total_output_tokens;
  if (acc > 0 && gained > 0) return (gained * 1000) / acc;
  return null;
}

// 入口: 内联刷新模式 (不再派生子进程 — CodeBuddy 会在 statusline 进程退出时
// 清理其子进程, detached 子进程活不到写完缓存)
runStatusline();

function runStatusline() {
  // 实验开关: 设了 CB_STATUSLINE_EXPERIMENT_ON 才启用 stdin 落盘与速度估算
  const EXPERIMENT_ON = !!process.env.CB_STATUSLINE_EXPERIMENT_ON;
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", async () => {
    // 调试: 原始 stdin 落盘
    if (EXPERIMENT_ON) {
      try { fs.writeFileSync(path.join(os.homedir(), ".codebuddy", "statusline-stdin.json"), input); } catch {}
    }
    let d = {};
    try { d = JSON.parse(input); } catch {}

    const model = (d.model && (d.model.display_name || d.model.id)) || "codebuddy";
    const dir = (d.workspace && (d.workspace.current_dir || d.workspace.project_dir)) || d.cwd || "";
    const cw = d.context_window || {};

    // ANSI 颜色
    const BLUE = "\x1b[94m", GREEN = "\x1b[0;32m", YELLOW = "\x1b[1;33m";
    const CYAN = "\x1b[0;36m", MAGENTA = "\x1b[38;5;213m", BOLD = "\x1b[1m", NC = "\x1b[0m";

    // 着色: 逐词独立下发 "复位 + 色码 + 词 + 复位"。针对状态行渲染的两点行为:
    //   1) CodeBuddy 的 TextWrapBox 换行按空格切词、且不跨行重放 ANSI —— 单段内含
    //      空格的着色 (如 "↑2M ↓9.8K" / "⎇ master") 若断在空格处, 后一词
    //      会落到新行而丢色。逐词着色后断在哪都保色。
    //   2) 状态行外层 Text 带 dimColor:true, Ink 会在每行内容前插 \x1b[2m (行尾
    //      \x1b[22m)。而我们的色码多数不以 0 开头 (\x1b[1;33m / \x1b[92m / \x1b[38;5;208m…)
    //      不会清掉 dim —— 于是每行*首个词*会被压暗一半 (第二词起被前一词的 \x1b[0m
    //      复位救回)。每个词前置 \x1b[0m 复位即可清掉行首继承的 dim。
    const paint = (col, s) => s.split(" ").map((w) => `${NC}${col}${w}${NC}`).join(" ");
    // Linux 终端下窄符号与数值贴得太紧, 图标后补一个空格; 其他平台保持原样
    const ICON_GAP = process.platform === "linux" ? " " : "";

    // token 数格式化: 1234 -> 1.2K  2345678 -> 2.3M
    const fmtTok = (n) => {
      if (n == null || isNaN(n)) return "";
      if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
      if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
      return String(Math.round(n));
    };

    // 目录名(取最后一段)
    const dirName = dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || dir;
    // 项目名用 YELLOW = 现在 ch 的颜色 (实测命中率黄档)

    // Git 分支与脏状态: 整段(⎇ + 分支名 + *)统一着色 — 绿=clean / 橙=dirty
    const ORANGE = "\x1b[38;5;208m";
    let gitInfo = "";
    const { execSync } = require("child_process");
    // git 必须显式指定 cwd: 状态行进程的工作目录不一定等于会话目录
    // (Linux/macOS 下 shell 可能在 $HOME 或用户上次所在目录执行)
    const gitCwd = dir && fs.existsSync(dir) ? dir : process.cwd();
    try {
      execSync("git rev-parse --git-dir", { cwd: gitCwd, stdio: "ignore" });
      const branch = execSync("git branch --show-current", { cwd: gitCwd, encoding: "utf8" }).trim();
      if (branch) {
        // 用 status --porcelain -uno 判脏: 等价于只比较已跟踪改动,
        // 且在没有提交的新仓库里不会因 HEAD 不存在而误判为 dirty
        let dirty = false;
        try { dirty = execSync("git status --porcelain -uno", { cwd: gitCwd, encoding: "utf8" }).trim() !== ""; } catch { dirty = false; }
        gitInfo = ` ${paint(dirty ? ORANGE : GREEN, `\u2387 ${branch}${dirty ? "*" : ""}`)}`;
      }
    } catch {}

    // 上下文窗口: 已用/总量, 按占用波段着色 (无占用数据时只显示窗口大小)
    //   波段双条件"先到为准"取高档: 已用占比 ≥50/60/70%  或  已用绝对量 ≥100K/160K/260K
    //   颜色: 1档黄(同 credit) / 2档橙(同 git dirty) / 3档亮红
    const CTX_RED = "\x1b[38;5;203m"; // 3档: 亮红但饱和度略低 (可换成 196 纯亮红或 91)
    let ctxInfo = "";
    const win = cw.context_window_size;
    if (win > 0) {
      let ut = fmtTok(win);
      let col = CYAN;
      let tier = 0;
      if (cw.used_percentage != null) {
        const used = Math.round(win * cw.used_percentage / 100);
        ut = `${fmtTok(used)}/${fmtTok(win)}`;
        tier = Math.max(
          cw.used_percentage >= 70 ? 3 : cw.used_percentage >= 60 ? 2 : cw.used_percentage >= 50 ? 1 : 0,
          used >= 260000 ? 3 : used >= 160000 ? 2 : used >= 100000 ? 1 : 0,
        );
        if (tier === 3) col = CTX_RED;
        else if (tier === 2) col = ORANGE;
        else if (tier === 1) col = YELLOW;
      }
      // 图标即水位表: 填充面积随占用档单调递增 (25/50/75/100%)
      //   选用均为 N(窄)字宽的圆族符号, 在中文终端下不撑成 2 格
      const CTX_ICON = ["\u25D4", "\u25D3", "\u25D5", "\u2B24"]; // ◔ ◓ ◕ ⬤
      ctxInfo = ` ${paint(col, `${CTX_ICON[tier]}${ICON_GAP}${ut}`)}`;
    }

    // 会话累计 token (total_input 含缓存读+写)
    const tIn = cw.total_input_tokens || 0;
    const tOut = cw.total_output_tokens || 0;

    // 缓存命中率 ch = Σ命中/Σ输入, 逐调用汇总自 transcript (精确口径)
    // 波段色 (与 vislog hitRateColor 同档): >=95 亮绿 / >=90 绿 / >=80 黄 / >=60 橙 / 红
    const chColor = (v) => v >= 95 ? "\x1b[92m" : v >= 90 ? GREEN : v >= 80 ? YELLOW : v >= 60 ? "\x1b[38;5;208m" : "\x1b[0;31m";
    let hitInfo = "";
    const cs = d.transcript_path ? transcriptCacheStats(d.transcript_path) : null;
    if (cs && cs.prompt > 0) {
      const ch = (cs.hit / cs.prompt) * 100;
      hitInfo = ` ${paint(chColor(ch), `◉${ICON_GAP}${ch.toFixed(1)}%`)}`;
    }

    // 内存使用率: 系统 RAM 占用 = (total - free) / total, 格式 ⬓80%
    //   波段色沿用 creditgauge m_memUsage (percentBands [60,70,80,90] 的 5 档):
    //   <60 亮绿 / 60-70 暗绿 / 70-80 黄 / 80-90 橙 / >=90 红
    let memInfo = "";
    const memTotal = os.totalmem();
    if (memTotal > 0) {
      const memPct = ((memTotal - os.freemem()) / memTotal) * 100;
      const memCol = memPct < 60 ? "\x1b[38;5;41m"
        : memPct < 70 ? "\x1b[38;5;29m"
        : memPct < 80 ? "\x1b[38;5;220m"
        : memPct < 90 ? "\x1b[38;5;208m"
        : "\x1b[38;5;196m";
      memInfo = ` ${paint(memCol, `\u2B13${ICON_GAP}${Math.round(memPct)}%`)}`;
    }

    // 会话 token 量: 累计输入↑ / 输出↓; 实验开关下在输出后追加估算速度 @Ntps
    let tpsStr = "";
    if (EXPERIMENT_ON) {
      const tps = calcSpeedTps(d);
      if (tps != null && Math.round(tps) >= 1) tpsStr = `@${Math.round(tps)}tps`;
    }
    const tokInfo = tIn > 0 || tOut > 0 ? ` ${paint(MAGENTA, `\u2191${ICON_GAP}${fmtTok(tIn)} \u2193${ICON_GAP}${fmtTok(tOut)}${tpsStr}`)}` : "";

    // 账号积分段: 读缓存; 缓存过期则内联刷新 (2.5s 超时兜底)
    //   内容 ✦总额度·最近到期天数; 临期(<=7天)时展开为 ✦总额度·最近到期额度·天数
    //   <=7天沿用临期段红色规则; >7天恢复按到期紧迫度着色
    //   总额度与临期额度相同时不显示总额度, ✦ 归临期段
    //   超时     -> 用已缓存数据, 暗灰色 + 数据过期时长 (·stale Nm)
    //   无缓存   -> 不显示
    const GRAY = "\x1b[90m";
    // 缓存按 token hash 分桶, 只读当前 token 对应的条目 (换账号互不串)
    const tk = readToken();
    const tkey = tk ? tokenKey(tk) : "";
    const getEntry = () => {
      if (!tkey) return null;
      try {
        const c = JSON.parse(fs.readFileSync(CREDITS_CACHE, "utf8"));
        return (c && typeof c === "object" && c[tkey]) || null;
      } catch { return null; }
    };
    const fresh = (c) => c && c.v === CREDITS_SCHEMA && c.ts && Date.now() - c.ts < CREDITS_TTL && c.remain != null;
    let cache = getEntry();
    if (!fresh(cache)) {
      await Promise.race([fetchCredits(), new Promise((r) => setTimeout(r, 2500))]);
      cache = getEntry();
    }
    let credInfo = "";
    if (cache && cache.remain != null) {
      if (fresh(cache)) {
        // expireDays/expireRemain 同一次抓取里成对写出, 且旧结构条目已被 schema 判为过期,
        // 故此刻两者必然同有同无; 下面的兜底只为防缓存被手改坏
        const days = cache.expireDays ?? (cache.expireAt ? Math.ceil((cache.expireAt - Date.now()) / 86400000) : null);
        const total = Math.round(cache.remain);
        const near = cache.expireRemain == null ? null : Math.round(cache.expireRemain);
        // ✦ 恒带, 是段标识:
        //   最近到期 <=7 天已属临期, 展开 最近到期额度·天数 并染红
        //   总额度与最近到期额度相同(显示值相等)时不显示总额度, 此时 ✦ 随临期段一起红
        //   最近到期 >7 天时恢复显示 总额度·最近到期天数, 并按紧迫度着色
        const RED = "\x1b[0;31m";
        let seg;
        if (days != null && days <= 7 && near != null) {
          seg = near === total
            ? paint(RED, `✦${ICON_GAP}${near}·${days}d`)
            : paint(YELLOW, `✦${ICON_GAP}${total}`) + paint(RED, `·${near}·${days}d`);
        } else {
          const col = days != null && days <= 30 ? YELLOW : GREEN;
          seg = paint(col, `✦${ICON_GAP}${total}${days != null ? `·${days}d` : ""}`);
        }
        credInfo = ` ${seg}`;
      } else {
        // stale: 数据过期时长 (缓存抓取时间距今)
        const age = Date.now() - cache.ts;
        const ageStr = age >= 3600000 ? `${Math.floor(age / 3600000)}h` : age >= 60000 ? `${Math.floor(age / 60000)}m` : `${Math.floor(age / 1000)}s`;
        credInfo = ` ${paint(GRAY, `✦${ICON_GAP}${Math.round(cache.remain)}·${ageStr}`)}`;
      }
    }

    process.stdout.write(`${paint(BLUE, `[${model}]`)} ${paint(YELLOW, dirName)}${gitInfo}${tokInfo}${ctxInfo}${hitInfo}${memInfo}${credInfo}\n`);
  });
}
