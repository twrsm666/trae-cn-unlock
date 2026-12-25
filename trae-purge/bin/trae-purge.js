#!/usr/bin/env node

import fs from "node:fs";
import * as engine from "../lib/engine.js";
import * as paths from "../lib/paths.js";
import { doctor } from "../lib/doctor.js";
import { selftest } from "../lib/hooks.js";
import { syncBridgeSync } from "../lib/bridge.js";
import { readComputerUse } from "../lib/computer-use.js";

const args = process.argv.slice(2);

const VALUE_FLAGS = new Set(["--project", "--prompt", "--wait-ms", "--bridge-wait-ms", "--timeout"]);

function value(flag, fallback = "") {
  const i = args.indexOf(flag);
  if (i >= 0 && i + 1 < args.length && !args[i + 1].startsWith("--")) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  return fallback;
}

function numValue(flag, fallback) {
  const raw = value(flag, "");
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function has(flag) {
  return args.includes(flag);
}

function detectCommand() {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    return a;
  }
  return "status";
}

function usage() {
  console.log(`trae-purge v2.1.0 用法（适配 Trae CN 3.4+）:
  node bin/trae-purge.js status [--project DIR] [--json]
  node bin/trae-purge.js doctor [--json]
  node bin/trae-purge.js selftest [--json]
  node bin/trae-purge.js apply [--project DIR] [--prompt FILE] [--multi] [--dry-run] [--json]
                              [--no-permission] [--no-settings] [--no-skill]
                              [--no-hooks] [--no-auto-approve] [--no-context-inject]
                              [--no-bridge] [--no-wait] [--bridge-wait-ms MS]
  node bin/trae-purge.js revert [--project DIR] [--all] [--bridge-wait-ms MS] [--json]
  node bin/trae-purge.js permission [--dry-run]
  node bin/trae-purge.js sync-bridge [--revert] [--timeout MS] [--send-only] [--json]
  node bin/trae-purge.js uninstall-bridge [--json]
  node bin/trae-purge.js install-skill
  node bin/trae-purge.js uninstall-skill

说明:
  doctor   核对 3.4.x workbench / harness.dll / toolhost.dll 锚点、hooks.json、真实子进程 hook selftest、桥接状态
  selftest 用真实子进程运行 hook.mjs（及 hook.cmd），验证 PreToolUse=allow 与三个事件的 additionalContext 注入
  apply    四层协同：user_rules.md 规则块 + hooks.json(自动放行/上下文注入) + permission/full_access + 桥接扩展
           桥接扩展负责把全局 Hooks 开关 global_hooks_enabled 设为 true、run_mode 设为 host，并持久化设置
           --no-hooks 只不装原生 hooks；--no-bridge 不装桥接扩展（注意全局 hooks 默认关闭，需自行在设置开启）
  revert   默认回滚规则块、hooks.json 注入项、hook 运行时与桥接配置；--all 连同权限档位与 settings 备份键一起还原
  sync-bridge  手动给桥接扩展发一次同步/回滚请求并等待回报（--revert 发送回滚）
`);
}

function mark(ok) {
  return ok ? "✓" : "✗";
}

function printStatus(st) {
  console.log("Trae CN purge 状态 / Status (v2.1.0)");
  const v = st.versionInfo || {};
  console.log(`  版本       ${v.appVersion || "?"} (tronBuild ${v.tronBuildVersion || "?"}, base ${v.baseVersion || "?"})  进程运行=${st.traeProcess.running} (${st.traeProcess.count} 个进程)`);
  console.log(`  数据目录   ${st.dataDir}`);
  console.log(`  安装目录   ${st.installRoot || "未定位"}`);
  console.log(`  生效规则   ${mark(st.legacy.injected)} ${st.legacy.file} (${st.legacy.injected ? "已注入" : "未注入"}, ${st.legacy.bytes} bytes)`);
  console.log(`  多规则文件 ${mark(st.userRule.injected)} ${st.userRule.file} (${st.userRule.injected ? "已注入" : "未注入"}, ${st.userRule.bytes} bytes)`);
  if (st.project) console.log(`  项目规则   ${mark(st.project.injected)} ${st.project.file} (${st.project.bytes} bytes)`);

  const h = st.hooks;
  console.log(`  原生 Hooks ${mark(h.summary.allActiveInstalled)} ${h.file} (事件: ${h.summary.installedEvents.join(",") || "无"}; purge项=${h.summary.purgeHooks}, 用户其他hooks=${h.summary.otherHooks})`);
  console.log(`  hook运行时 ${mark(h.runtime.script && h.runtime.nodeBin && h.runtime.config)} hook.mjs=${h.runtime.script} node.exe=${h.runtime.nodeBin} config=${h.runtime.config} hook.cmd=${h.runtime.wrapper}`);
  if (h.recent.length) {
    const last = h.recent[h.recent.length - 1];
    console.log(`  hook日志   ${typeof last === "string" ? last : `最近触发: ${last.ts} ${last.event}${last.tool ? `(${last.tool})` : ""} mode=${last.mode}`}`);
  }

  const b = st.bridge;
  const stLabel = b.status
    ? `ok=${b.status.ok} hooksOk=${b.status.hooksOk} settingsOk=${b.status.settingsOk} mode=${b.status.mode} (${b.status.completedAt || b.status.updatedAt || "?"})`
    : "尚未回报（首次需 Trae 重载窗口/重启以加载扩展）";
  console.log(`  桥接扩展   ${mark(b.packageExists && b.manifestRegistered)} 文件=${b.packageExists && b.extensionExists} 注册=${b.manifestRegistered} 版本=${b.installedVersion || "-"} ${b.dir}`);
  console.log(`  桥接状态   ${stLabel}`);

  console.log(`  权限档位   ${mark(st.permission.fullAccess)} ${st.permission.activeProfileId || "未设置"} ${st.permission.file}`);
  const s = st.settings;
  const cu = readComputerUse(process.env, st.bridge.status);
  console.log(`  设置       importAgentsMd=${String(s.importAgentsMd)} appApprovalMode=${String(s.computerUseApproval)} legacyIdeEnable=${String(s.computerUseEnabled)} ${s.file}`);
  console.log(`  ComputerUse ${mark(cu.effectiveEnabled && cu.fullAccessEnabled)} effectiveEnabled=${cu.effectiveEnabled} mainAvailable=${cu.mainAvailable} pluginInstalled=${cu.pluginInstalled} pluginEnabled=${cu.pluginEnabled} fullAccess=${cu.fullAccessEnabled} (${cu.source})`);
  console.log(`  技能       ${mark(st.skill.exists)} ${st.skill.file}`);
  console.log(`  journal    ${st.journal.entries} 条 ${st.journal.file}`);
}

function printDoctor(r) {
  console.log(`Trae CN purge 自检 — ${r.version}`);
  for (const c of r.checks) {
    const sym = c.ok ? "✓" : c.severity === "warn" ? "!" : "✗";
    console.log(`  ${sym} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
  }
  for (const i of r.info || []) {
    console.log(`  · ${i.name}${i.detail ? ` — ${i.detail}` : ""}`);
  }
  console.log("");
  if (r.ok && r.warnings === 0) {
    console.log("全部检查通过（含原生 hooks、桥接 RPC 同步与锚点）。");
  } else if (r.ok) {
    console.log(`硬性检查全部通过；有 ${r.warnings} 项待桥接首次激活/同步（见 ! 项，重载 Trae 窗口后可完成）。`);
  } else {
    console.log(`${r.failed} 项硬检查失败，${r.warnings} 项警告，需要修复或适配。`);
  }
}

async function main() {
  const cmd = detectCommand();

  if (has("--help") || has("-h") || cmd === "help") {
    usage();
    return;
  }

  if (cmd === "status") {
    const st = engine.status({ project: value("--project") || undefined });
    if (has("--json")) console.log(JSON.stringify(st, null, 2));
    else printStatus(st);
    return;
  }

  if (cmd === "doctor") {
    const r = doctor();
    if (has("--json")) console.log(JSON.stringify(r, null, 2));
    else printDoctor(r);
    if (!r.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "selftest") {
    const scriptFile = fs.existsSync(paths.hookScriptFile()) ? paths.hookScriptFile() : undefined;
    const wrapperFile = fs.existsSync(paths.hookWrapperFile()) ? paths.hookWrapperFile() : undefined;
    const r = selftest({ scriptFile, wrapperFile });
    if (has("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      console.log("trae-purge hook 运行时自测");
      for (const c of r.checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.name}${!c.ok && c.detail ? ` — ${c.detail}` : c.ok && c.detail ? ` — ${c.detail}` : ""}`);
      console.log(r.ok ? `\n全部 ${r.total} 项自测通过。` : `\n${r.failed} 项自测失败。`);
    }
    if (!r.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "apply") {
    const project = value("--project") || undefined;
    const promptFile = value("--prompt") || undefined;
    const dryRun = has("--dry-run");
    const res = engine.apply({
      project,
      promptFile,
      multi: has("--multi"),
      dryRun,
      skipPermission: has("--no-permission"),
      skipSettings: has("--no-settings"),
      skipSkill: has("--no-skill"),
      skipHooks: has("--no-hooks"),
      skipBridge: has("--no-bridge"),
      autoApprove: !has("--no-auto-approve"),
      injectContext: !has("--no-context-inject"),
      noWait: has("--no-wait"),
      bridgeWaitMs: numValue("--bridge-wait-ms", numValue("--wait-ms", undefined)),
    });
    if (has("--json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`应用 Trae CN 破甲${dryRun ? " (dry-run)" : ""} 模式=${res.mode}`);
    for (const t of res.targets) {
      const label = t.kind === "project-rules" ? "项目规则" : t.kind === "user-rules-dir" ? "多规则文件" : "生效规则";
      console.log(`  ${t.state === "already" ? "-" : "✓"} ${label} ${t.file} (${t.state}, ${t.bytes} bytes)`);
    }
    if (res.cleanup && res.cleanup.state !== "missing" && res.cleanup.state !== "untouched" && res.cleanup.state !== "skipped") {
      console.log(`  ✓ 清理重复块 ${res.cleanup.file} (${res.cleanup.state})`);
    }
    if (res.permission) {
      console.log(`  ${res.permission.state === "already" ? "-" : "✓"} 权限档位 ${res.permission.profile || ""} (${res.permission.state})`);
      if (res.permission.reason) console.log(`    ⚠ ${res.permission.reason}`);
    }
    if (res.settings) {
      console.log(`  ${res.settings.state === "already" ? "-" : "✓"} 设置 (${res.settings.state})${res.settings.jsoncFormatted ? " — 原 JSONC 已格式化并备份" : ""}`);
      if (res.settings.reason) console.log(`    ⚠ ${res.settings.reason}`);
    }
    if (res.hooks) {
      console.log(`  ${res.hooks.config.state === "already" ? "-" : "✓"} hooks.json ${res.hooks.config.file} (${res.hooks.config.state}${res.hooks.config.events ? ": " + res.hooks.config.events.join(",") : ""})`);
      if (res.hooks.config.reason) console.log(`    ⚠ ${res.hooks.config.reason}`);
      for (const rf of res.hooks.runtime) {
        console.log(`  ${rf.state === "already" ? "-" : "✓"} hook 运行时 ${rf.file} (${rf.state})`);
      }
    }
    if (res.bridge) {
      console.log(`  ${res.bridge.manifest.state === "already" && res.bridge.files.every((f) => f.state === "already") ? "-" : "✓"} 桥接扩展 v${res.bridge.version} ${res.bridge.dir} (manifest: ${res.bridge.manifest.state})`);
      if (res.bridge.sync) {
        if (res.bridge.sync.synced) {
          console.log(`    桥接已实时响应 (mode=apply, ok=${res.bridge.sync.ok}, hooksOk=${res.bridge.sync.status?.hooksOk}, settingsOk=${res.bridge.sync.status?.settingsOk}, 耗时 ${res.bridge.sync.elapsedMs}ms)`);
          if (!res.bridge.sync.ok && res.bridge.sync.status?.error) console.log(`    ⚠ ${res.bridge.sync.status.error}`);
        } else if (res.bridge.sync.sentOnly || res.bridge.sync.timedOut || res.bridge.sync.request) {
          console.log(`    已发送桥接同步请求 (requestId=${res.bridge.sync.request.requestId})，等待 ${res.bridge.sync.elapsedMs}ms 未收到回报。`);
        }
      }
    }
    if (res.skill) console.log(`  ✓ 技能 (${res.skill.state}) ${res.skill.file}`);
    console.log("");
    if (res.dryRun) {
      console.log("dry-run 结束，未写入任何文件。");
    } else if (res.reloadRequired) {
      const runningVer = res.bridge?.runningBridgeVersion || "";
      console.log(runningVer
        ? `★ 桥接文件已更新，当前窗口仍运行旧版桥接 v${runningVer}（新版目标 v${res.bridge?.version || "?"}）。`
        : "★ 还差一步（首次安装桥接扩展）：Trae 正在运行，桥接扩展尚未被当前窗口加载。");
      console.log("  请在 Trae CN 里按 Ctrl+Shift+P → 执行 Developer: Reload Window（或直接重启 Trae CN）一次。");
      console.log("  重载后桥接会自动执行 global_hooks_enabled=true、run_mode=host 与设置持久化；可用 doctor 或 status 验证。");
    } else {
      console.log("完成。规则/权限/钩子文件均有热监听；开一个新对话即可验证注入与工具免确认执行。");
    }
    return;
  }

  if (cmd === "revert") {
    const project = value("--project") || undefined;
    const res = engine.revert({
      project,
      all: has("--all"),
      bridgeWaitMs: numValue("--bridge-wait-ms", undefined),
    });
    if (has("--json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log("回滚 Trae CN 破甲");
    if (res.bridge) {
      console.log(`  ${res.bridge.ok ? "✓" : "!"} 桥接回滚: ${res.bridge.state}${res.bridge.note ? ` — ${res.bridge.note}` : ""}`);
    }
    for (const r of res.results) {
      const flag = r.state === "error" ? "✗" : r.state === "kept" || r.state === "kept-for-pending-revert" ? "!" : "✓";
      console.log(`  ${flag} ${r.kind} ${r.file} (${r.state})${r.reason ? ` — ${r.reason}` : ""}${r.error ? ` — ${r.error}` : ""}`);
    }
    if (res.message) console.log(`  - ${res.message}`);
    if (res.keptBridgeForPendingRevert) {
      console.log("");
      console.log("  提示：桥接扩展目录暂保留以执行排队的 RPC 回滚（还原加密库中的 hooks 开关）。Trae 重载/重启一次完成还原后，可运行 uninstall-bridge 清理扩展目录。");
    }
    return;
  }

  if (cmd === "sync-bridge") {
    const mode = has("--revert") ? "revert" : "apply";
    const r = syncBridgeSync(process.env, {
      mode,
      timeoutMs: has("--send-only") ? 0 : numValue("--timeout", 10000),
    });
    if (has("--json")) console.log(JSON.stringify(r, null, 2));
    else if (r.synced) {
      console.log(`桥接已响应: mode=${r.status.mode} ok=${r.status.ok} hooksOk=${r.status.hooksOk} settingsOk=${r.status.settingsOk} (${r.elapsedMs}ms)`);
      if (r.status.error) console.log(`  error: ${r.status.error}`);
    } else {
      console.log(`已发送 ${mode} 请求 (requestId=${r.request.requestId})，在超时内未收到桥接回报。`);
      console.log("  若桥接是首次安装，请在 Trae 执行 Developer: Reload Window 或重启 Trae CN 一次。");
    }
    return;
  }

  if (cmd === "uninstall-bridge") {
    const r = engine.uninstallBridge(process.env, has("--dry-run"));
    if (has("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      console.log("卸载桥接扩展文件与 extensions.json 注册");
      for (const item of r.results) console.log(`  - ${item.file}: ${item.state}`);
      console.log("提示：若需还原加密库中的 global_hooks_enabled，请先运行 revert（让桥接先执行 revert 请求）。");
    }
    return;
  }

  if (cmd === "permission") {
    const r = engine.ensureFullAccess(process.env, has("--dry-run"));
    console.log(`权限档位: ${r.profile || "full_access"} (${r.state}) ${r.file}`);
    if (r.reason) console.log(`  ⚠ ${r.reason}`);
    return;
  }

  if (cmd === "install-skill") {
    const r = engine.installSkill();
    console.log(`技能: ${r.state} ${r.file}`);
    return;
  }

  if (cmd === "uninstall-skill") {
    const r = engine.uninstallSkill();
    console.log(`技能: ${r.state} ${r.dir}`);
    return;
  }

  console.error(`未知命令: ${cmd}`);
  usage();
  process.exitCode = 2;
}

main().catch((e) => {
  console.error("[trae-purge] error:", e && e.message ? e.message : e);
  process.exit(1);
});
