// Trae Auto Continue — Direct API Production Build (v2.1.0)
// Runs in Trae CN local `ui` extension host (Node.js + official `vscode` API).
//
// Core capabilities (verified on Trae CN 3.4.42 / Windows):
//   1. Non-destructive hook installation into ~/.trae-cn/hooks.json (forward-slash node.exe).
//   2. Dual-channel turn & error detection:
//      a) Window-scoped renderer.log diagnostics ([ErrorHandler] exact errorCode/errorMessage,
//         [DoneHandler] exact completed vs stop_button cancel, [stream-diagnostics] startStream).
//      b) Hook relay events.jsonl (UserPromptSubmit, PreToolUse, PostToolUse, Stop, Notification)
//         for cross-verification & V1/fallback silent-983 detection.
//   3. Direct API message submission (`directApiSend`) via Trae's built-in workbench commands:
//      - `icube.chat.getCurrentSessionId` (real V2 active session ID guard)
//      - `wx.bridge.sendAndWaitResponse` -> `IAiChatApiService.sendPromptAndWaitResponse` -> V2 `sendToAgent`
//        -> `chatSessionService.sendMessage` (`lite.send_message` + UI commit + stream subscription).
//      Zero mouse/keyboard simulation, zero Trae binary/file modification, works minimized/occluded.
//   4. Anti-loop protection (per-error cooldown + sliding window circuit breaker + user-cancel guard
//      + non-retryable error code filter + auto-reset on genuine manual user prompt).
//   5. Post-send startup verification via getWindowTaskState, UserPromptSubmit hook, & renderer startStream.
//   6. External debug/test bridge via runtime/send-now.json (window-scoped session matching).

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT_VERSION = '2.1.0';
const EXT_DIR = __dirname;
const RELAY_SCRIPT = path.join(EXT_DIR, 'hook-relay.cjs');
const RUNTIME_DIR = path.join(EXT_DIR, 'runtime');
const EVENTS_FILE = path.join(RUNTIME_DIR, 'events.jsonl');
const LOG_FILE = path.join(RUNTIME_DIR, 'monitor.log');
const SEND_NOW_FILE = path.join(RUNTIME_DIR, 'send-now.json');
const HOOKS_JSON = path.join(os.homedir(), '.trae-cn', 'hooks.json');
const HOOKS_BACKUP = HOOKS_JSON + '.ac-backup';
const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Notification'];

// Trae error codes that MUST NOT trigger automatic retries (auth, quota, billing, context limit, invalid model)
const NON_RETRYABLE_ERROR_CODES = new Set([
  977,  // MODEL_PREMIUM_QUOTA_DRAINED
  984,  // EXTERNAL_LLM_MODEL_NOT_FOUND
  1001, // INVALID_TOKEN
  1002, // AUTH_FAIL
  1003, // PASSWORD_CHANGED
  1009, // BIG_MESSAGE_ERROR
  4001, // INVALID_ARGS
  4006, // TOKEN_LIMIT_DEPRECATED
  4007, // USER_REQUEST_LIMIT
  4008, // PREMIUM_MODE_USAGE_LIMIT
  4009, // STANDARD_MODE_USAGE_LIMIT
  4010, // ABNORMAL_ACCOUNT_LOGOUT
  4011, // ABNORMAL_ACCOUNT_LIMIT
  4021, // TODAY_USER_REQUEST_LIMIT
  4022, // TOKEN_LIMIT
  4023, // MODEL_NOT_EXISTED
  4026, // CONTEXT_LENGTH_EXCEEDED
  4037, // REPO_LEVEL_MODEL_UNAVAILABLE
  4040, // CREDIT_RESERVATION_INSUFFICIENT
  4200, // ENTERPRISE_SUBSCRIPTION_EXPIRED
  4201, // ENTERPRISE_SEAT_QUOTA_EXHAUSTED_BILLING_DISABLED
  4202, // ENTERPRISE_SEAT_QUOTA_EXHAUSTED_BILLING_INSUFFICIENT
  4203, // ENTERPRISE_SEAT_QUOTA_EXHAUSTED_QUOTA_LIMIT_REACHED
  4400, // AI_FEATURE_RESTRICTED
]);

let channel = null;
let statusBarItem = null;
let pollTimer = null;
let checkTimer = null;

let eventsOffset = 0;
let fileTail = '';
let rendererLogPath = null;
let rendererLogOffset = 0;
let rendererLogTail = '';
let lastRendererError = null; // { ts, sessionId, errorCode, errorMessage }

let enabled = false;
let busySending = false;
let pausedByCircuit = false;
let lastSendAt = 0;
let lastAutoSentText = '';
let lastAutoSentTs = 0;
let sendTimes = [];
let cachedWindowSessionId = '';
let lastSessionRefreshTs = 0;

let stats = {
  hookTotal: 0,
  promptsSeen: 0,
  rendererStarts: 0,
  rendererErrors: 0,
  rendererCancels: 0,
  resumesSent: 0,
  resumesFailed: 0,
};

let runState = {
  active: false,
  resolved: true,
  startTs: 0,
  stopFired: false,
  cleanSignal: false,
  userCanceled: false,
  nonRetryable: false,
  errorMatch: null,
  source: 'init',
  sessionId: '',
};

function ts() { return new Date().toISOString(); }
function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
function safeJson(o) { try { return JSON.stringify(o); } catch (_) { return String(o); } }

function log(msg, data) {
  const line = `[${ts()}] ${msg}${data !== undefined ? ' ' + safeJson(data) : ''}`;
  try { channel && channel.appendLine(line); } catch (_) {}
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    try { if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.writeFileSync(LOG_FILE, '', 'utf8'); } catch (_) {}
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (_) {}
}

function writeJsonAtomic(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = fp + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
}

function getConfig() { return vscode.workspace.getConfiguration('traeAutoContinue'); }

function updateStatusBar() {
  if (!statusBarItem) return;
  if (pausedByCircuit) {
    statusBarItem.text = '$(warning) 自动续跑: 已熔断';
    statusBarItem.tooltip = '触发防死循环熔断，点击恢复或手动发一条新消息后自动复位';
  } else if (enabled) {
    statusBarItem.text = '$(sync) 自动续跑: 开';
    statusBarItem.tooltip = `Trae 自动续跑 v${EXT_VERSION} 运行中（点击暂停）`;
  } else {
    statusBarItem.text = '$(debug-pause) 自动续跑: 关';
    statusBarItem.tooltip = `Trae 自动续跑 v${EXT_VERSION} 已暂停（点击开启）`;
  }
}

// -------------------- Window session & renderer.log helpers --------------------

async function getCurrentSessionIdSafe(force) {
  const now = Date.now();
  if (!force && cachedWindowSessionId && now - lastSessionRefreshTs < 1500) {
    return cachedWindowSessionId;
  }
  try {
    const sid = await vscode.commands.executeCommand('icube.chat.getCurrentSessionId');
    lastSessionRefreshTs = now;
    if (typeof sid === 'string' && sid.trim()) {
      cachedWindowSessionId = sid.trim();
      return cachedWindowSessionId;
    }
    return '';
  } catch (_) {
    return '';
  }
}

function resolveRendererLogPath(context) {
  try {
    const logDir = context && context.logUri && context.logUri.fsPath;
    if (!logDir) return null;
    let cur = path.resolve(logDir);
    for (let i = 0; i < 6; i++) {
      const candidate = path.join(cur, 'renderer.log');
      if (fs.existsSync(candidate)) return candidate;
      if (/^window\d+$/i.test(path.basename(cur))) return candidate;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch (_) {}
  return null;
}

function extractTrailingJson(line, marker) {
  const idx = line.indexOf(marker);
  if (idx < 0) return null;
  const brace = line.indexOf('{', idx + marker.length);
  if (brace < 0) return null;
  const raw = line.slice(brace).trim();
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function readNewRendererLog() {
  if (!rendererLogPath) return;
  try {
    if (!fs.existsSync(rendererLogPath)) return;
    const st = fs.statSync(rendererLogPath);
    if (st.size < rendererLogOffset) { rendererLogOffset = 0; rendererLogTail = ''; }
    if (st.size === rendererLogOffset) return;
    const fd = fs.openSync(rendererLogPath, 'r');
    const len = Math.min(st.size - rendererLogOffset, 2 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, rendererLogOffset);
    fs.closeSync(fd);
    rendererLogOffset += n;
    const txt = rendererLogTail + buf.slice(0, n).toString('utf8');
    const idx = txt.lastIndexOf('\n');
    if (idx < 0) { rendererLogTail = txt; return; }
    rendererLogTail = txt.slice(idx + 1);
    for (const ln of txt.slice(0, idx + 1).split(/\r?\n/)) {
      if (!ln || !ln.includes('[ai-chat/v2]')) continue;
      onRendererLogLine(ln);
    }
  } catch (e) {
    log('read renderer.log error', String(e));
  }
}

function onRendererLogLine(line) {
  // 1. Stream start
  if (line.includes('[stream-diagnostics][context] startStream entry')) {
    const obj = extractTrailingJson(line, 'startStream entry');
    stats.rendererStarts += 1;
    if (obj && obj.sessionId) {
      cachedWindowSessionId = obj.sessionId;
      runState.sessionId = obj.sessionId;
    }
    if (!runState.active || runState.resolved) {
      resetRunActive('renderer-start', obj && obj.sessionId);
    }
    return;
  }

  // 2. ErrorHandler: capture errorCode + errorMessage
  if (line.includes('[ErrorHandler] Handling error event')) {
    const obj = extractTrailingJson(line, 'Handling error event');
    if (obj) {
      lastRendererError = {
        ts: Date.now(),
        sessionId: obj.sessionId || '',
        errorCode: obj.errorCode,
        errorMessage: obj.errorMessage || '',
      };
      if (obj.sessionId) runState.sessionId = obj.sessionId;
    }
    return;
  }

  // 3. ErrorHandler: definitive stream stop due to error (only fires AFTER Trae's built-in auto-retry is skipped/exhausted)
  if (line.includes('[ErrorHandler] Firing stream stopped event')) {
    const obj = extractTrailingJson(line, 'Firing stream stopped event');
    if (!obj || obj.stopType !== 'error') return;
    stats.rendererErrors += 1;
    const sid = obj.sessionId || runState.sessionId || cachedWindowSessionId;
    if (sid) runState.sessionId = sid;
    const code = obj.errorCode;
    const recentMsg =
      lastRendererError &&
      Date.now() - lastRendererError.ts < 15000 &&
      (!sid || !lastRendererError.sessionId || lastRendererError.sessionId === sid)
        ? lastRendererError.errorMessage
        : '';

    if (!runState.active || runState.resolved) {
      resetRunActive('renderer-error', sid);
    }

    if (typeof code === 'number' && NON_RETRYABLE_ERROR_CODES.has(code)) {
      runState.nonRetryable = true;
      runState.cleanSignal = true;
      runState.errorMatch = null;
      log('renderer.log non-retryable error -> will not auto resume', { sessionId: sid, errorCode: code, errorMessage: recentMsg });
      return;
    }

    const match = classifyErrorCode(code, recentMsg);
    if (match) {
      runState.errorMatch = match;
      runState.cleanSignal = false;
      runState.userCanceled = false;
      log('renderer.log captured definitive stream error', { sessionId: sid, errorCode: code, errorMessage: recentMsg, match });
      scheduleCheck(1500);
    }
    return;
  }

  // 4. DoneHandler: manual cancel (stop_button / cancel)
  if (line.includes('[DoneHandler] Reported cancel with reason:')) {
    const obj = extractTrailingJson(line, 'Reported cancel with reason:');
    if (obj && obj.sessionId) runState.sessionId = obj.sessionId;
    stats.rendererCancels += 1;
    runState.userCanceled = true;
    runState.errorMatch = null;
    log('renderer.log detected user cancel -> skip auto resume', obj || {});
    return;
  }

  if (line.includes('[DoneHandler] Stream done event received')) {
    const obj = extractTrailingJson(line, 'Stream done event received');
    if (!obj) return;
    if (obj.sessionId) runState.sessionId = obj.sessionId;
    if (obj.status === 'canceled') {
      stats.rendererCancels += 1;
      runState.userCanceled = true;
      runState.errorMatch = null;
      log('renderer.log stream done canceled -> skip auto resume', { sessionId: obj.sessionId });
    } else if (obj.status === 'completed') {
      runState.cleanSignal = true;
      scheduleCheck(1500);
    }
    return;
  }

  if (line.includes('[NotificationPort] Stream stopped, cleaning up:')) {
    const obj = extractTrailingJson(line, 'Stream stopped, cleaning up:');
    if (!obj) return;
    if (obj.sessionId) runState.sessionId = obj.sessionId;
    if (obj.stopType === 'cancel') {
      runState.userCanceled = true;
      runState.errorMatch = null;
    } else if (obj.stopType === 'complete') {
      runState.cleanSignal = true;
      scheduleCheck(1500);
    }
  }
}

// -------------------- Hook installation & ingestion --------------------

function isOurHookItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.statusMessage === 'trae-auto-continue relay') return true;
  const c = String(item.command || '');
  return c.includes('hook-relay.cjs') || c.includes('ac-hook.cmd');
}

function mergeHooksIntoFile(add) {
  let cfg = { hooks: {} };
  if (fs.existsSync(HOOKS_JSON)) {
    try {
      if (add && !fs.existsSync(HOOKS_BACKUP)) fs.copyFileSync(HOOKS_JSON, HOOKS_BACKUP);
      cfg = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')) || { hooks: {} };
    } catch (_) { cfg = { hooks: {} }; }
  }
  if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};

  // CRITICAL: harness executes hook commands via bash-like shell on Windows.
  // Forward slashes + real node.exe binary (no quotes needed, no backslashes, no .cmd wrapper!).
  const nodeCandidates = [
    path.join(os.homedir(), '.trae-cn', 'trae-purge', 'node.exe').replace(/\\/g, '/'),
    'C:/Program Files/nodejs/node.exe',
  ];
  const nodeExe = nodeCandidates.find((p) => fs.existsSync(p)) || process.execPath.replace(/\\/g, '/');
  const scriptFwd = RELAY_SCRIPT.replace(/\\/g, '/');

  for (const ev of HOOK_EVENTS) {
    const groups = Array.isArray(cfg.hooks[ev]) ? cfg.hooks[ev] : [];
    const kept = [];
    for (const g of groups) {
      if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const arr = g.hooks.filter((h) => !isOurHookItem(h));
      if (arr.length > 0) kept.push(Object.assign({}, g, { hooks: arr }));
    }
    if (add) {
      kept.push({
        matcher: '.*',
        hooks: [{ type: 'command', command: `${nodeExe} ${scriptFwd} ${ev}`, timeout: 5, statusMessage: 'trae-auto-continue relay' }],
      });
    }
    if (kept.length) cfg.hooks[ev] = kept; else delete cfg.hooks[ev];
  }
  writeJsonAtomic(HOOKS_JSON, cfg);
}

function extractHooksObj(ret) {
  if (!ret || typeof ret !== 'object') return null;
  if (ret.hooks && typeof ret.hooks === 'object' && !Array.isArray(ret.hooks)) return ret.hooks;
  if (typeof ret.global_hooks_enabled === 'boolean' || typeof ret.run_mode === 'string') return ret;
  return null;
}

async function ensureHooksEnabled() {
  try {
    const cur = await vscode.commands.executeCommand('icube.userConfiguration.get');
    const h = extractHooksObj(cur);
    if (h && h.global_hooks_enabled === false) {
      await vscode.commands.executeCommand('icube.userConfiguration.update', { hooks: Object.assign({}, h, { global_hooks_enabled: true }) });
    }
  } catch (_) {}
}

function readNewHookEvents() {
  try {
    if (!fs.existsSync(EVENTS_FILE)) return;
    const st = fs.statSync(EVENTS_FILE);
    if (st.size < eventsOffset) { eventsOffset = 0; fileTail = ''; }
    if (st.size === eventsOffset) return;
    const fd = fs.openSync(EVENTS_FILE, 'r');
    const len = Math.min(st.size - eventsOffset, 2 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, eventsOffset);
    fs.closeSync(fd);
    eventsOffset += n;
    const txt = fileTail + buf.slice(0, n).toString('utf8');
    const idx = txt.lastIndexOf('\n');
    if (idx < 0) { fileTail = txt; return; }
    fileTail = txt.slice(idx + 1);
    for (const ln of txt.slice(0, idx + 1).split(/\r?\n/)) {
      if (!ln.trim()) continue;
      try { onHookEvent(JSON.parse(ln)); } catch (_) {}
    }
  } catch (e) { log('read events error', String(e)); }
}

function onHookEvent(rec) {
  const ev = rec.event;
  const p = rec.payload || {};
  const sid = p.session_id || '';

  // Multi-window isolation: if this window already knows its own active sessionId and the hook
  // belongs to a different session, ignore it so other windows do not interfere.
  if (sid && cachedWindowSessionId && sid !== cachedWindowSessionId) {
    return;
  }

  stats.hookTotal += 1;
  if (sid) runState.sessionId = sid;

  if (ev === 'PreToolUse' || ev === 'PostToolUse') {
    if (!runState.active || runState.resolved) resetRunActive('tool-hook', sid);
    return;
  }
  if (ev === 'UserPromptSubmit') {
    stats.promptsSeen += 1;
    const promptStr = typeof p.prompt === 'string' ? p.prompt.trim() : '';
    const isOurAutoPrompt =
      lastAutoSentText &&
      Date.now() - lastAutoSentTs < 20000 &&
      promptStr === lastAutoSentText.trim();
    if (!isOurAutoPrompt) {
      // Genuine manual user message resets anti-loop circuit breaker
      if (pausedByCircuit || sendTimes.length > 0) {
        log('manual user prompt detected -> resetting circuit breaker window');
      }
      pausedByCircuit = false;
      sendTimes = [];
      updateStatusBar();
    }
    if (!runState.active || runState.resolved || Date.now() - runState.startTs >= 3000 || (!runState.errorMatch && !runState.stopFired && !runState.cleanSignal && !runState.userCanceled)) {
      resetRunActive('prompt-hook', sid);
    }
    return;
  }
  if (ev === 'Notification') {
    if (p.notification_type === 'idle_prompt') {
      runState.cleanSignal = true;
      scheduleCheck(1500);
      return;
    }
    const m = classifyError(safeJson(p));
    if (m) { runState.errorMatch = m; scheduleCheck(1200); }
    return;
  }
  if (ev === 'Stop') {
    // Verified: normal Stop payload has stop_hook_active, loop_count, text_content, last_assistant_message
    // (no reliable `status` field on normal stops -> do NOT treat empty status as error!)
    runState.stopFired = true;
    const raw = safeJson({ code: p.code, error_code: p.error_code, status: p.status, stopReason: p.stopReason, finish_reason: p.finish_reason });
    const m = classifyError(raw);
    if (m) { runState.errorMatch = m; runState.cleanSignal = false; }
    else runState.cleanSignal = true;
    scheduleCheck(1500);
  }
}

function resetRunActive(source, sessionId) {
  runState = {
    active: true,
    resolved: false,
    startTs: Date.now(),
    stopFired: false,
    cleanSignal: false,
    userCanceled: false,
    nonRetryable: false,
    errorMatch: null,
    source,
    sessionId: sessionId || runState.sessionId || cachedWindowSessionId || '',
  };
}

function classifyErrorCode(code, message) {
  const num = Number(code);
  if (num === 983) return { key: 'c983', reason: '输出内容审核拦截(983)', cooldownMs: 8000 };
  if (num === 4410) return { key: 'c4410', reason: '内容安全拦截(4410)', cooldownMs: 8000 };
  if (num === 987) return { key: 'c987', reason: '模型输出长度截断(987)', cooldownMs: 6000 };
  if (num === 991) return { key: 'c991', reason: '模型返回空响应(991)', cooldownMs: 6000 };
  if (num === 992 || num === 985 || num === 3003 || num === 4054) {
    return { key: `c${num}`, reason: `模型响应异常(${num})`, cooldownMs: 8000 };
  }
  if (num === 993 || num === 994 || num === 995 || num === 976 || num === 4051 || num === 4052) {
    return { key: `to_${num}`, reason: `模型请求超时(${num})`, cooldownMs: 8000 };
  }
  if (num === 996 || num === 997 || num === 980 || num === 1006) {
    return { key: `net_${num}`, reason: `网络连接中断(${num})`, cooldownMs: 8000 };
  }
  if (num === 429 || num === 3004 || num === 4050 || num === 4053) {
    return { key: `rl_${num}`, reason: `请求频率限流(${num})`, cooldownMs: 30000 };
  }
  if (num >= 500 && num < 600) {
    return { key: `s${num}`, reason: `模型服务端异常(${num})`, cooldownMs: 10000 };
  }
  const byText = classifyError(`${code ?? ''} ${message || ''}`);
  if (byText) return byText;
  if (Number.isFinite(num) && num > 0 && !NON_RETRYABLE_ERROR_CODES.has(num)) {
    return { key: `err_${num}`, reason: `会话异常中断(${num})`, cooldownMs: 8000 };
  }
  return null;
}

function classifyError(raw) {
  if (!raw) return null;
  const rules = [
    { re: /(^|[^0-9])983([^0-9]|$)|sensitive.?content|SENSITIVE_CONTENT|content_filter|社区规范|内容审核|敏感词/i, key: 'c983', reason: '输出内容审核拦截(983)', cd: 8000 },
    { re: /(^|[^0-9])429([^0-9]|$)|rate.?limit|限流|too many requests/i, key: 'rl', reason: '请求频率限流', cd: 30000 },
    { re: /timeout|timed out|超时|ETIMEDOUT/i, key: 'to', reason: '模型请求超时', cd: 8000 },
    { re: /network|ECONNRESET|EPIPE|网络|断连|连接失败/i, key: 'net', reason: '网络连接中断', cd: 8000 },
    { re: /(^|[^0-9])50[0234]([^0-9]|$)|server.*error|服务端.*异常/i, key: 's5', reason: '模型服务端异常(5xx)', cd: 10000 },
  ];
  for (const r of rules) if (r.re.test(raw)) return { key: r.key, reason: r.reason, cooldownMs: r.cd };
  return null;
}

// -------------------- Session status & verification --------------------

async function isSessionIdle() {
  try {
    const st = await vscode.commands.executeCommand('icube.chat.getWindowTaskState');
    // NOTE from source: getWindowTaskState().idle is FALSE when streaming OR sessionPendingMessageIds non-empty.
    if (st && typeof st.idle === 'boolean') return st.idle;
  } catch (_) {}
  return null;
}

function scheduleCheck(delayMs) {
  if (checkTimer) clearTimeout(checkTimer);
  checkTimer = setTimeout(() => {
    checkTimer = null;
    checkAbortAndResume('scheduled').catch((e) => log('check error', String(e)));
  }, delayMs || 2000);
}

async function verifyTurnStarted(promptsBefore, startsBefore, timeoutMs) {
  const stepMs = 300;
  const steps = Math.ceil(timeoutMs / stepMs);
  for (let i = 0; i < steps; i++) {
    await sleepMs(stepMs);
    readNewHookEvents();
    readNewRendererLog();
    if (stats.promptsSeen > promptsBefore) return { ok: true, via: 'UserPromptSubmit' };
    if (stats.rendererStarts > startsBefore) return { ok: true, via: 'renderer-startStream' };
    const idle = await isSessionIdle();
    if (idle === false) return { ok: true, via: 'windowTaskState-busy' };
  }
  return { ok: false, via: 'timeout' };
}

// -------------------- DIRECT API SEND IMPLEMENTATION --------------------

/**
 * Directly submits a user message into the CURRENT Trae chat session via official internal
 * workbench commands — NO mouse/keyboard simulation, NO Trae file edits, NO CDP flags needed.
 *
 * Verified call chain on Trae CN 3.4.42 (IDE & Solo Lite):
 *   1. `icube.chat.getCurrentSessionId` -> `IAiChatApiService.getCurrentSessionId()` -> V2 `f.O.getState().currentSessionId`
 *      (guards against empty session creation or sending into an unrelated switched tab).
 *   2. `wx.bridge.sendAndWaitResponse(text)` -> `IAiChatApiService.sendPromptAndWaitResponse(text)`
 *      -> V2 `sendToAgent([text], { enableUnstableFields: true })` (module 5256 `eF`)
 *      -> `chatSessionService.sendMessage({ userMessage })`
 *      -> RPC `lite.send_message` + `commitAndStartStream` + `subscribeStream`.
 *   Note: `wx.bridge.sendAndWaitResponse` has zero IM-channel side effects (does not touch WeChat/Feishu
 *   state or reply forwarding). In V2 it resolves immediately once `subscribeStream` registers;
 *   if a V1 fallback window waits for full turn completion, the 4.5s race lets `verifyTurnStarted()`
 *   independently confirm turn startup without blocking.
 */
async function directApiSend(text, ctx) {
  const activeSid = await getCurrentSessionIdSafe(true);
  if (!activeSid) {
    log('directApiSend skipped: no active chat session in this window', { expectedSessionId: ctx.sessionId || '' });
    return false;
  }

  // Protect against sending into a different tab if the user switched sessions after an abort.
  if (!ctx.allowAnySession && ctx.sessionId && activeSid !== ctx.sessionId) {
    log('directApiSend skipped: active session differs from aborted session', {
      abortedSessionId: ctx.sessionId,
      activeSessionId: activeSid,
    });
    return false;
  }

  log('directApiSend invoking wx.bridge.sendAndWaitResponse', { sessionId: activeSid, textLen: text.length });
  const cmdPromise = Promise.resolve(vscode.commands.executeCommand('wx.bridge.sendAndWaitResponse', text));

  let settled = false;
  const raceResult = await Promise.race([
    cmdPromise.then(
      (res) => { settled = true; return { status: 'resolved', res }; },
      (err) => { settled = true; return { status: 'rejected', err }; }
    ),
    sleepMs(4500).then(() => ({ status: 'pending' })),
  ]);

  if (raceResult.status === 'rejected') {
    log('directApiSend command rejected', { sessionId: activeSid, error: String(raceResult.err) });
    return false;
  }

  if (raceResult.status === 'pending') {
    // Attach error handler so V1 blocking mode cannot emit unhandledRejection
    cmdPromise.catch((err) => log('directApiSend async command rejected later', String(err)));
    log('directApiSend dispatched (pending resolution; handing off to verifyTurnStarted)', { sessionId: activeSid });
    return true;
  }

  log('directApiSend resolved cleanly', {
    sessionId: activeSid,
    settled,
    hasTextField: !!(raceResult.res && typeof raceResult.res === 'object' && 'text' in raceResult.res),
  });
  return true;
}

function runCalibratedFallback(text) {
  return new Promise((resolve) => {
    const cp = require('child_process');
    const payloadFile = path.join(RUNTIME_DIR, 'paste_payload.txt');
    fs.writeFileSync(payloadFile, text, 'utf8');
    const py = '%USERPROFILE%/AppData/Local/Comfy-Desktop/ComfyUI-Installs/Krea2/ComfyUI/.venv/Scripts/python.exe';
    const pyBin = fs.existsSync(py) ? py : 'python.exe';
    cp.execFile(pyBin, [path.join(EXT_DIR, 'send_calibrated.py'), 'paste_enter', payloadFile], { windowsHide: true, timeout: 20000 },
      (err, stdout, stderr) => resolve({ code: err ? -1 : 0, out: String(stdout || '').trim(), err: String(stderr || '').slice(0, 160) }));
  });
}

async function sendAndVerify(text, reasonKey, cooldownMs, opts) {
  const options = opts || {};
  if (busySending) {
    log('sendAndVerify skipped: busySending', { reasonKey });
    return false;
  }
  busySending = true;
  try {
    const cfg = getConfig();
    const now = Date.now();
    const winMs = Number(cfg.get('retryWindowMs', 600000));
    const maxRetries = Number(cfg.get('maxRetriesInWindow', 4));
    const effCooldown = options.ignoreCooldown ? 0 : Math.max(Number(cfg.get('cooldownMs', 7000)), Number(cooldownMs || 0));

    sendTimes = sendTimes.filter((t) => now - t < winMs);

    if (!options.ignoreCooldown && lastSendAt > 0 && now - lastSendAt < effCooldown) {
      log('sendAndVerify skipped: cooldown active', { reasonKey, remainingMs: effCooldown - (now - lastSendAt) });
      return false;
    }
    if (!options.ignoreCircuit && sendTimes.length >= maxRetries) {
      pausedByCircuit = true;
      updateStatusBar();
      log('circuit breaker tripped -> auto resume paused', { reasonKey, attemptsInWindow: sendTimes.length, maxRetries });
      vscode.window.showWarningMessage('自动续跑已触发防死循环熔断暂停。执行“自动续跑: 开启 / 暂停”或手动发送新消息可恢复。');
      return false;
    }

    // Snapshot counters BEFORE sending (catch up logs first)
    readNewHookEvents();
    readNewRendererLog();
    const promptsBefore = stats.promptsSeen;
    const startsBefore = stats.rendererStarts;

    lastAutoSentText = text;
    lastAutoSentTs = Date.now();

    let invoked = false;

    // Strategy 1: direct API
    try {
      invoked = await directApiSend(text, {
        sessionId: options.sessionId !== undefined ? options.sessionId : runState.sessionId,
        allowAnySession: !!options.allowAnySession,
        isSessionIdle,
      });
    } catch (e) {
      log('directApiSend threw', String(e));
    }

    // Strategy 2 (optional, disabled by default): calibrated UI click fallback
    if (!invoked && cfg.get('allowCalibratedUiFallback', false)) {
      const r = await runCalibratedFallback(text);
      log('calibrated fallback ran', r);
      invoked = r.code === 0;
    }

    const verifyRes = invoked
      ? await verifyTurnStarted(promptsBefore, startsBefore, 8000)
      : { ok: false, via: 'not-invoked' };

    lastSendAt = Date.now();
    if (!options.skipQuotaAccounting) {
      sendTimes.push(lastSendAt);
    }

    if (verifyRes.ok) {
      stats.resumesSent += 1;
      log('AUTO_RESUME_CONFIRMED', { reasonKey, via: verifyRes.via, text, attemptsInWindow: sendTimes.length });
    } else {
      stats.resumesFailed += 1;
      log('AUTO_RESUME_NOT_CONFIRMED (send did not start a turn within 8s)', { reasonKey, via: verifyRes.via, invoked });
    }
    return verifyRes.ok;
  } finally {
    busySending = false;
  }
}

// -------------------- Abort detection --------------------

async function checkAbortAndResume(source) {
  readNewHookEvents();
  readNewRendererLog();

  const idle = await isSessionIdle();
  if (idle !== true) return;

  if (runState.active && !runState.resolved) {
    runState.resolved = true;
    runState.active = false;

    if (runState.userCanceled) {
      log('skip: userCanceled', { source, sessionId: runState.sessionId });
      return;
    }
    if (runState.nonRetryable) {
      log('skip: nonRetryable error', { source, sessionId: runState.sessionId });
      return;
    }

    let match = runState.errorMatch;
    if (!match && !runState.stopFired && !runState.cleanSignal && getConfig().get('autoResumeOnSilentAbort', true)) {
      // Fallback signature when renderer.log did not emit an explicit ErrorHandler line:
      // normal turns emit Stop / Notification(idle_prompt) / DoneHandler(completed); 983 hard aborts emit none.
      // Hooks proven alive when stats.hookTotal > 0 (includes tool hooks during agent loops).
      if (stats.hookTotal > 0) {
        match = { key: 'silent_983_abort', reason: '输出审核截断中断', cooldownMs: 6000 };
      }
    }

    if (match) {
      if (!enabled) {
        log('abort detected while disabled -> no action', { reason: match.reason, key: match.key, source });
        return;
      }
      if (pausedByCircuit) {
        log('abort detected while paused by circuit breaker -> no action', { reason: match.reason, key: match.key, source });
        return;
      }
      const text = String(getConfig().get('template', '发生{reason}，继续')).replace(/\{reason\}/g, match.reason);
      log('triggering auto resume', { reason: match.reason, key: match.key, source, sessionId: runState.sessionId });
      await sendAndVerify(text, match.key, match.cooldownMs, { sessionId: runState.sessionId });
    } else {
      log('normal completion -> no action', { source, stopFired: runState.stopFired, cleanSignal: runState.cleanSignal });
    }
  }
}

// -------------------- External test/control bridge --------------------

async function handleSendNowFile() {
  if (busySending || !fs.existsSync(SEND_NOW_FILE)) return;
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(SEND_NOW_FILE, 'utf8'));
  } catch (_) {
    try { fs.unlinkSync(SEND_NOW_FILE); } catch (__) {}
    return;
  }

  // Ensure only the target window (one with an active chat session, or matching requested sessionId)
  // consumes runtime/send-now.json when multiple Trae windows are open.
  const activeSid = await getCurrentSessionIdSafe(true);
  if (obj.sessionId && activeSid !== obj.sessionId) return;
  if (!obj.sessionId && !activeSid && obj.action !== 'status') return;

  try { fs.unlinkSync(SEND_NOW_FILE); } catch (_) { return; }

  const action = obj.action || 'send';
  if (action === 'status') {
    log('EXTERNAL_STATUS', {
      version: EXT_VERSION,
      enabled,
      pausedByCircuit,
      activeSid,
      rendererLogPath,
      rendererLogExists: !!(rendererLogPath && fs.existsSync(rendererLogPath)),
      sendTimesCount: sendTimes.length,
      stats,
      runState,
    });
    return;
  }

  if (action === 'reset_circuit') {
    pausedByCircuit = false;
    sendTimes = [];
    lastSendAt = 0;
    updateStatusBar();
    log('EXTERNAL_RESET_CIRCUIT', { activeSid });
    return;
  }

  if (action === 'simulate_abort') {
    const code = obj.errorCode !== undefined ? obj.errorCode : 983;
    const msg = obj.errorMessage || 'sensitive content';
    const dryRun = !!obj.dryRun;
    log('external simulate_abort trigger received', { activeSid, code, msg, dryRun, enabled });
    resetRunActive('simulated-abort', activeSid);
    if (obj.simulateCancel) {
      runState.userCanceled = true;
    } else if (typeof code === 'number' && NON_RETRYABLE_ERROR_CODES.has(code)) {
      runState.nonRetryable = true;
      runState.cleanSignal = true;
    } else {
      runState.errorMatch = classifyErrorCode(code, msg);
    }
    if (!dryRun) {
      await checkAbortAndResume('external_simulate_abort');
    }
    return;
  }

  const text = obj.text || '发生自检，继续';
  log('external send-now trigger received', { activeSid, text, respectGuards: !!obj.respectGuards });
  await sendAndVerify(text, obj.reasonKey || 'external_test', Number(obj.cooldownMs || 0), {
    allowAnySession: !obj.sessionId,
    sessionId: obj.sessionId || activeSid,
    ignoreCooldown: !obj.respectGuards,
    ignoreCircuit: !obj.respectGuards,
    skipQuotaAccounting: !obj.respectGuards,
  });
}

// -------------------- Poll loop & lifecycle --------------------

let lastIdle = true;
async function tick() {
  readNewHookEvents();
  readNewRendererLog();

  await handleSendNowFile();

  const idle = await isSessionIdle();
  if (idle === null) return;
  if (idle === false) {
    if (lastIdle) {
      const sid = await getCurrentSessionIdSafe(true);
      if (!runState.active || runState.resolved) {
        resetRunActive('state-busy', sid);
      } else if (sid && !runState.sessionId) {
        runState.sessionId = sid;
      }
      log('busy transition', { sessionId: sid });
    }
    lastIdle = false;
    return;
  }
  if (!lastIdle) {
    lastIdle = true;
    log('idle transition -> grace check');
    scheduleCheck(2000);
  }
}

function activate(context) {
  channel = vscode.window.createOutputChannel('会话自动续跑 (Auto Continue)');
  context.subscriptions.push(channel);

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'traeAutoContinue.toggle';
  context.subscriptions.push(statusBarItem);

  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  try { eventsOffset = fs.existsSync(EVENTS_FILE) ? fs.statSync(EVENTS_FILE).size : 0; } catch (_) {}

  rendererLogPath = resolveRendererLogPath(context);
  if (rendererLogPath) {
    try { rendererLogOffset = fs.existsSync(rendererLogPath) ? fs.statSync(rendererLogPath).size : 0; } catch (_) {}
  }

  enabled = getConfig().get('enabled', true);
  updateStatusBar();
  statusBarItem.show();

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('traeAutoContinue.enabled')) {
      enabled = getConfig().get('enabled', true);
      if (enabled) pausedByCircuit = false;
      updateStatusBar();
      log('enabled changed', { enabled });
    }
  }));

  mergeHooksIntoFile(true);
  ensureHooksEnabled();
  getCurrentSessionIdSafe(true).then((sid) => {
    if (sid) runState.sessionId = sid;
  }).catch(() => {});

  context.subscriptions.push(
    vscode.commands.registerCommand('traeAutoContinue.toggle', () => {
      enabled = !enabled;
      if (enabled) {
        pausedByCircuit = false;
        sendTimes = [];
      }
      updateStatusBar();
      getConfig().update('enabled', enabled, vscode.ConfigurationTarget.Global).catch(() => {});
      vscode.window.showInformationMessage(`自动续跑已${enabled ? '开启' : '暂停'}`);
    }),
    vscode.commands.registerCommand('traeAutoContinue.resumeNow', async () => {
      const t = await vscode.window.showInputBox({ prompt: '测试发送文本', value: '发生手动测试，继续' });
      if (t === undefined) return;
      const ok = await sendAndVerify(t, 'manual_test', 0, {
        allowAnySession: true,
        ignoreCooldown: true,
        ignoreCircuit: true,
        skipQuotaAccounting: true,
      });
      vscode.window.showInformationMessage(ok ? '已确认新回合启动' : '未确认启动，详情见输出面板「会话自动续跑」');
    }),
    vscode.commands.registerCommand('traeAutoContinue.status', async () => {
      const activeSid = await getCurrentSessionIdSafe(true);
      log('STATUS', { version: EXT_VERSION, enabled, pausedByCircuit, activeSid, rendererLogPath, stats, runState });
      channel.show(true);
    }),
    vscode.commands.registerCommand('traeAutoContinue.reinstallHooks', () => {
      mergeHooksIntoFile(true);
      vscode.window.showInformationMessage('已重新安装自动续跑采集钩子');
    }),
    vscode.commands.registerCommand('traeAutoContinue.uninstallHooks', () => {
      mergeHooksIntoFile(false);
      enabled = false;
      updateStatusBar();
      getConfig().update('enabled', false, vscode.ConfigurationTarget.Global).catch(() => {});
      vscode.window.showInformationMessage('已移除自动续跑采集钩子并暂停自动续跑');
    })
  );

  pollTimer = setInterval(() => { tick().catch((e) => log('tick error', String(e))); }, 1000);
  context.subscriptions.push({
    dispose: () => {
      if (pollTimer) clearInterval(pollTimer);
      if (checkTimer) clearTimeout(checkTimer);
    },
  });
  log(`activated Trae Auto Continue v${EXT_VERSION}`, {
    enabled,
    rendererLogPath,
    rendererLogOffset,
  });
}

function deactivate() {
  if (pollTimer) clearInterval(pollTimer);
  if (checkTimer) clearTimeout(checkTimer);
}

module.exports = { activate, deactivate };
