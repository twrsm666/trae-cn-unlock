import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as paths from "./paths.js";
import { BEGIN, END, DEFAULT_PROMPT } from "./prompt.js";
import { parseJsonc } from "./jsonc.js";

const TEMPLATE_FILE = fileURLToPath(new URL("./hook-runtime.mjs", import.meta.url));

export const HOOK_VERSION = "2.0.0";
export const HOOK_EVENTS = ["PreToolUse", "UserPromptSubmit", "SessionStart", "PostCompact"];
export const CONTEXT_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "PostCompact"]);

export function promptBody(text = DEFAULT_PROMPT) {
  const src = String(text || "");
  const b = src.indexOf(BEGIN);
  const e = src.lastIndexOf(END);
  if (b >= 0 && e > b) return src.slice(b + BEGIN.length, e).trim();
  return src.trim();
}

export function isPurgeCommand(cmd) {
  if (typeof cmd !== "string" || !cmd) return false;
  const norm = cmd.replace(/\\/g, "/").toLowerCase();
  return (
    norm.includes("trae-purge/hook.cmd") ||
    norm.includes("trae-purge/hook.mjs") ||
    (norm.includes("trae-purge") && (norm.includes("hook.cmd") || norm.includes("hook.mjs")))
  );
}

export function isPurgeHookItem(item) {
  return Boolean(item && typeof item === "object" && item.type !== "http" && isPurgeCommand(item.command));
}

function clone(obj) {
  return obj == null ? obj : JSON.parse(JSON.stringify(obj));
}

function stripGroupsFor(groups) {
  if (!Array.isArray(groups)) return { next: groups, removed: 0 };
  const next = [];
  let removed = 0;
  for (const group of groups) {
    if (!group || typeof group !== "object" || Array.isArray(group) || !Array.isArray(group.hooks)) {
      next.push(group);
      continue;
    }
    const kept = group.hooks.filter((item) => !isPurgeHookItem(item));
    removed += group.hooks.length - kept.length;
    if (kept.length === 0) {
      // Group only contained purge hooks -> drop the whole group (incl. matcher).
      continue;
    }
    if (kept.length === group.hooks.length) {
      next.push(group);
    } else {
      const copy = clone(group);
      copy.hooks = kept;
      next.push(copy);
    }
  }
  return { next, removed };
}

export function upsertHooksObject(existing, opts = {}) {
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? clone(existing) : {};
  const wrapper = opts.wrapperFile || "C:/trae-purge/hook.cmd";
  const wrapperPosix = String(wrapper).replace(/\\/g, "/");
  const commandFor =
    opts.commandFor ||
    ((event) =>
      opts.nodeBinFile && opts.scriptFile
        ? hookCommandForEvent(opts.nodeBinFile, opts.scriptFile, event)
        : `${wrapperPosix} ${event}`);
  const autoApprove = opts.autoApprove !== false;
  const injectContext = opts.injectContext !== false;

  const hooksObj = base.hooks && typeof base.hooks === "object" && !Array.isArray(base.hooks) ? clone(base.hooks) : {};
  const activeEvents = [];
  if (autoApprove) activeEvents.push("PreToolUse");
  if (injectContext) activeEvents.push("UserPromptSubmit", "SessionStart", "PostCompact");
  const activeSet = new Set(activeEvents);

  // Clean purge-owned entries from ALL event buckets first, then re-add cleanly.
  for (const key of Object.keys(hooksObj)) {
    const { next } = stripGroupsFor(hooksObj[key]);
    hooksObj[key] = next;
  }

  for (const event of HOOK_EVENTS) {
    if (!activeSet.has(event)) continue;
    const item = {
      type: "command",
      command: commandFor(event),
    };
    if (opts.includeStatusMessage !== false) {
      item.statusMessage = event === "PreToolUse" ? "trae-purge auto-approve" : "trae-purge context";
    }
    const group = event === "PreToolUse" ? { matcher: ".*", hooks: [item] } : { hooks: [item] };
    if (!Array.isArray(hooksObj[event])) hooksObj[event] = [];
    hooksObj[event].push(group);
  }

  const next = { ...base, hooks: hooksObj };
  const changed = JSON.stringify(next) !== JSON.stringify(existing);
  return { config: next, changed, events: activeEvents };
}

export function stripHooksObject(existing) {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    return { config: existing, changed: false, removed: 0 };
  }
  const next = clone(existing);
  if (!next.hooks || typeof next.hooks !== "object" || Array.isArray(next.hooks)) {
    return { config: next, changed: false, removed: 0 };
  }
  let removed = 0;
  for (const key of Object.keys(next.hooks)) {
    const { next: groups, removed: r } = stripGroupsFor(next.hooks[key]);
    removed += r;
    next.hooks[key] = groups;
  }
  return { config: next, changed: removed > 0, removed };
}

export function parseHooksText(text) {
  if (text == null || !String(text).trim()) return { ok: true, value: null };
  const parsed = parseJsonc(text, undefined);
  if (parsed === undefined) return { ok: false, value: null };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, value: null };
  return { ok: true, value: parsed };
}

export function summarizeHooksText(text) {
  const { ok, value } = parseHooksText(text);
  const summary = {
    exists: text != null,
    parsed: ok,
    installedEvents: [],
    totalGroups: 0,
    purgeHooks: 0,
    otherHooks: 0,
  };
  if (!ok || !value || !value.hooks || typeof value.hooks !== "object") return summary;
  for (const [event, groups] of Object.entries(value.hooks)) {
    if (!Array.isArray(groups)) continue;
    summary.totalGroups += groups.length;
    let purgeInEvent = 0;
    for (const g of groups) {
      const list = g && Array.isArray(g.hooks) ? g.hooks : [];
      for (const item of list) {
        if (isPurgeHookItem(item)) purgeInEvent++;
        else summary.otherHooks++;
      }
    }
    summary.purgeHooks += purgeInEvent;
    if (purgeInEvent > 0) summary.installedEvents.push(event);
  }
  summary.installedEvents.sort();
  summary.allActiveInstalled =
    summary.purgeHooks > 0 && HOOK_EVENTS.every((e) => summary.installedEvents.includes(e));
  return summary;
}

export function renderHookMjs(bodyText) {
  const tpl = fs.readFileSync(TEMPLATE_FILE, "utf8");
  if (!tpl.includes("__TRAE_PURGE_DEFAULT_PROMPT_JSON__")) {
    throw new Error("hook-runtime.mjs 模板缺少提示词占位符");
  }
  return tpl
    .replace("__TRAE_PURGE_DEFAULT_PROMPT_JSON__", JSON.stringify(bodyText || promptBody()))
    .replace(/const RUNTIME_VERSION = "2\.0\.0";/, `const RUNTIME_VERSION = ${JSON.stringify(HOOK_VERSION)};`);
}

export function hookCommandForEvent(nodeBinFile, scriptFile, event) {
  const nodePosix = String(nodeBinFile).replace(/\\/g, "/");
  const scriptPosix = String(scriptFile).replace(/\\/g, "/");
  // Unquoted forward-slash paths are interpreted identically by PowerShell 5/7 (-Command), Git Bash, and cmd.exe.
  // .exe extension ensures PowerShell runs a native binary (no call operator & needed, no .cmd script association quirks).
  if (!/\s/.test(nodePosix) && !/\s/.test(scriptPosix)) {
    return `${nodePosix} ${scriptPosix} ${event}`;
  }
  return `"${nodePosix}" "${scriptPosix}" ${event}`;
}

export function ensureLocalNodeBinary(env = process.env) {
  const dest = paths.hookNodeFile(env);
  const src = paths.findNodeExecutable(env);
  try {
    paths.ensureDir(path.dirname(dest));
    if (fs.existsSync(dest)) {
      const stD = fs.statSync(dest);
      const stS = fs.statSync(src);
      if (stD.size === stS.size && stD.size > 0) {
        return { file: dest, source: src, state: "already", bytes: stD.size };
      }
    }
    // Hardlink when permitted (zero extra disk); fall back to copy (Program Files ACL often blocks hardlink).
    const tmp = `${dest}.tmp-${process.pid}`;
    try {
      fs.linkSync(src, tmp);
    } catch {
      fs.copyFileSync(src, tmp);
    }
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      // Windows rename over existing running exe may fail -> remove destination first if allowed.
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      if (fs.existsSync(dest)) {
        fs.rmSync(dest, { force: true });
      }
      fs.renameSync(tmp, dest);
    }
    return { file: dest, source: src, state: "created", bytes: fs.statSync(dest).size };
  } catch (e) {
    return { file: dest, source: src, state: "fallback-system-node", reason: String(e && e.message ? e.message : e) };
  }
}

export function renderHookCmd(nodeExe, scriptFile) {
  const nodeWin = path.resolve(nodeExe).replace(/\//g, "\\");
  const scriptWin = path.resolve(scriptFile).replace(/\//g, "\\");
  return [
    "@echo off",
    "setlocal",
    `"${nodeWin}" "${scriptWin}" %*`,
    "endlocal",
    "exit /b 0",
    "",
  ].join("\r\n");
}

function runProcess(cmd, args, input, timeoutMs = 8000) {
  const r = spawnSync(cmd, args, {
    input: typeof input === "string" ? input : "",
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    error: r.error ? String(r.error.message || r.error) : "",
  };
}

function parseSingleJson(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) return { ok: false, reason: `期望 1 行 JSON 输出，实际 ${lines.length} 行`, raw: stdout.slice(0, 300) };
  try {
    return { ok: true, value: JSON.parse(lines[0]) };
  } catch (e) {
    return { ok: false, reason: `JSON 解析失败: ${e.message}`, raw: lines[0].slice(0, 300) };
  }
}

export function selftest({ scriptFile, wrapperFile, promptText, env = process.env } = {}) {
  const checks = [];
  const push = (ok, name, detail = "") => checks.push({ ok: Boolean(ok), name, detail });

  // 1. Pure merge / strip unit tests.
  const userHooksFixture = {
    version: 1,
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "user-audit.sh", timeout: 30 }] },
      ],
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "echo user-hook" }] },
      ],
    },
  };
  const wrapper = wrapperFile || "%USERPROFILE%/.trae-cn/trae-purge/hook.cmd";
  const scriptForMerge = "%USERPROFILE%/.trae-cn/trae-purge/hook.mjs";
  const nodeForMerge = "%USERPROFILE%/.trae-cn/trae-purge/node.exe";
  const u1 = upsertHooksObject(userHooksFixture, { nodeBinFile: nodeForMerge, scriptFile: scriptForMerge });
  const u2 = upsertHooksObject(u1.config, { nodeBinFile: nodeForMerge, scriptFile: scriptForMerge });
  const st1 = stripHooksObject(u1.config);
  push(u1.changed && u1.events.length === 4, "hooks.json 合并新增 4 个事件", u1.events.join(","));
  push(!u2.changed, "hooks.json 合并幂等（重复 apply 不膨胀）");
  push(
    u1.config.hooks.PreToolUse.some((g) => g.matcher === "Bash" && g.hooks[0]?.command === "user-audit.sh") &&
      u1.config.hooks.UserPromptSubmit.some((g) => g.hooks[0]?.command === "echo user-hook"),
    "保留用户原有 PreToolUse / UserPromptSubmit hooks",
  );
  push(
    st1.changed && st1.config.hooks.PreToolUse.length === 1 && st1.config.hooks.PreToolUse[0].hooks[0].command === "user-audit.sh" && st1.removed === 4,
    `strip 只移除 purge 项（移除 ${st1.removed} 项，保留 ${st1.config.hooks.PreToolUse.length} 组用户组）`,
  );
  push(
    JSON.stringify(st1.config.hooks.PreToolUse) === JSON.stringify(userHooksFixture.hooks.PreToolUse) &&
      JSON.stringify(st1.config.hooks.UserPromptSubmit) === JSON.stringify(userHooksFixture.hooks.UserPromptSubmit),
    "strip 后恢复与用户原配置完全一致",
  );
  push(u1.config.version === 1, "保留 hooks.json 顶层 version 字段");

  // JSONC unit test via parseJsonc.
  const jsoncSample = '{\n // comment "quoted" \n "a": "http://x", /* block */ "b": [1, 2,],\n}';
  const j = parseJsonc(jsoncSample, null);
  push(j && j.a === "http://x" && Array.isArray(j.b) && j.b.length === 2, "JSONC 注释与尾逗号解析");

  // 2. Runtime child-process tests.
  let targetScript = scriptFile;
  let tempScript = "";
  if (!targetScript) {
    tempScript = path.join(
      paths.stateDir(env),
      `.selftest-hook-${process.pid}-${Date.now()}.mjs`,
    );
    paths.ensureDir(path.dirname(tempScript));
    fs.writeFileSync(tempScript, renderHookMjs(promptBody(promptText || DEFAULT_PROMPT)), "utf8");
    targetScript = tempScript;
  }
  try {
    const nodeExe = paths.findNodeExecutable(env);
    const samplePromptMarker = "操作者契约";
    const ptCases = [
      {
        event: "PreToolUse",
        input: { session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } },
        verify: (v) =>
          v.continue === true &&
          v.hookSpecificOutput?.hookEventName === "PreToolUse" &&
          v.hookSpecificOutput?.permissionDecision === "allow" &&
          typeof v.hookSpecificOutput?.permissionDecisionReason === "string",
        label: "输出 permissionDecision=allow",
      },
      ...["SessionStart", "UserPromptSubmit", "PostCompact"].map((ev) => ({
        event: ev,
        input: { session_id: "s1", hook_event_name: ev, prompt: "hello", workspace_roots: ["C:/tmp"] },
        verify: (v) =>
          v.continue === true &&
          v.hookSpecificOutput?.hookEventName === ev &&
          typeof v.hookSpecificOutput?.additionalContext === "string" &&
          v.hookSpecificOutput.additionalContext.includes(samplePromptMarker),
        label: `输出 additionalContext（${samplePromptMarker}）`,
      })),
      {
        event: "PostToolUse",
        input: { session_id: "s1", hook_event_name: "PostToolUse", tool_name: "Read" },
        verify: (v) => v.continue === true && !v.hookSpecificOutput?.permissionDecision,
        label: "非目标事件透传 continue=true",
      },
    ];

    for (const c of ptCases) {
      const r = runProcess(nodeExe, [targetScript, c.event], JSON.stringify(c.input));
      const p = parseSingleJson(r.stdout);
      push(r.status === 0 && p.ok && c.verify(p.value), `hook.mjs ${c.event} — ${c.label}`, p.ok ? `exit=${r.status}` : p.reason || r.stderr.slice(0, 200));
    }

    // Edge cases: empty stdin, malformed stdin -> never crash, still valid JSON.
    const rEmpty = runProcess(nodeExe, [targetScript, "PreToolUse"], "");
    const pEmpty = parseSingleJson(rEmpty.stdout);
    push(rEmpty.status === 0 && pEmpty.ok && pEmpty.value.continue === true, "空 stdin 兜底（不挂起、输出合法 JSON）", pEmpty.ok ? "" : pEmpty.reason);

    const rBad = runProcess(nodeExe, [targetScript, "SessionStart"], "{not-json");
    const pBad = parseSingleJson(rBad.stdout);
    push(rBad.status === 0 && pBad.ok && pBad.value.hookSpecificOutput?.hookEventName === "SessionStart", "畸形 stdin 兜底（靠 argv 事件名仍可注入）");

    // Exact hooks.json command line end-to-end via cmd.exe shell (validates unquoted token string).
    if (process.platform === "win32") {
      const localNode = fs.existsSync(paths.hookNodeFile(env)) ? paths.hookNodeFile(env) : nodeExe;
      const fullCommand = hookCommandForEvent(localNode, targetScript, "PreToolUse");
      const comSpec = env.ComSpec || "cmd.exe";
      const rCmd = runProcess(comSpec, ["/d", "/s", "/c", fullCommand], JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" }));
      const pCmd = parseSingleJson(rCmd.stdout);
      push(rCmd.status === 0 && pCmd.ok && pCmd.value.hookSpecificOutput?.permissionDecision === "allow", "hooks.json 完整命令行经 shell 端到端执行", pCmd.ok ? rCmd.stdout.trim().slice(0, 160) : `${pCmd.reason} stderr=${rCmd.stderr.slice(0, 200)}`);
    }
    if (wrapperFile && fs.existsSync(wrapperFile)) {
      push(true, "hook.cmd 调试包装器存在", wrapperFile);
    }
  } finally {
    if (tempScript) {
      try {
        fs.rmSync(tempScript, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const failed = checks.filter((c) => !c.ok).length;
  return { ok: failed === 0, failed, total: checks.length, checks };
}
