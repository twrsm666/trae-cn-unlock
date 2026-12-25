import fs from "node:fs";
import path from "node:path";
import * as paths from "./paths.js";
import { status } from "./engine.js";
import { selftest } from "./hooks.js";
import { BRIDGE_VERSION } from "./bridge.js";
import { readComputerUse, computerUseDetailText } from "./computer-use.js";

const ANCHORS = [
  ["用户规则单文件常量", ["this.legacyUserRuleFilePath=\"user_rules.md\"", "this.n=\"user_rules.md\""]],
  ["用户规则目录常量", ["this.userRulesDirPath=\"user_rules\"", "this.q=\"user_rules\""]],
  ["单文件在两种模式下都读取", ["const t=this.getLegacyUserRuleFile(),s=this.getUserRulesDir()", "const t=this.db(),s=this.cb()"]],
  ["单模式仍保留 user_rules.md", ["filterRulesForSingleMode", "s.fileName===this.n"]],
  ["无 frontmatter 默认 alwaysApply", ["inferModeFromMetadata"]],
  ["权限档位读取", ["PermissionProfileWindowCache"]],
  ["权限档位字段", ["activeProfileId"]],
  ["设置 importAgentsMd", ["AI.rules.importAgentsMd"]],
  ["设置 computerUse.enable", ["AI.ide.computerUse.enable"]],
  ["设置 computerUse.appApprovalMode", ["AI.ide.computerUse.appApprovalMode"]],
  ["技能全局目录", ["productDataResource"]],
  ["全局 hooks.json 资产监听", ['projectRelPath:".trae/hooks.json",globalRelPath:"hooks.json"', 'globalRelPath:"hooks.json"']],
  ["用户配置更新命令", ['"icube.userConfiguration.update"']],
  ["用户配置读取命令", ['"icube.userConfiguration.get"']],
];

const HARNESS_ANCHORS = [
  ["HooksConfiguration 结构", ["HooksConfiguration", "global_hooks_enabled"]],
  ["Hooks 运行模式 run_mode (sandbox/host)", ["HooksRunMode", "run_mode"]],
  ["Hooks 配置字段 global_hooks_enabled", ["global_hooks_enabled", "global_import_claude_enabled"]],
  ["PreToolUse 事件", ["PreToolUse"]],
  ["UserPromptSubmit 事件", ["UserPromptSubmit"]],
  ["SessionStart 事件", ["SessionStart"]],
  ["PostCompact 事件", ["PostCompact"]],
  ["hooks.json 解析与版本校验", ["hooks.json", "unsupported hooks config version"]],
  ["RawSpecificOutput 输出结构", ["RawSpecificOutput", "hookSpecificOutput"]],
  ["hookEventName 字段", ["hookEventName"]],
  ["permissionDecision / 原因字段", ["permissionDecision", "permissionDecisionReason"]],
  ["additionalContext 注入字段", ["additionalContext"]],
  ["permissionDecision allow 分支", ["User Hook requires confirmation"]],
];

const TOOLHOST_ANCHORS = [
  ["toolhost 用户规则 user_rules.md", ["user_rules.md"]],
  ["toolhost 权限档位 activeProfileId", ["activeProfileId"]],
  ["toolhost 权限文件 global.json", ["global.json"]],
  ["toolhost full_access 档位", ["full_access"]],
  ["RecycleBinConfig (enableInFullAccess 归属)", ["RecycleBinConfig"]],
];

function readTextSafe(fp) {
  try {
    return fs.readFileSync(fp, "utf8");
  } catch {
    return "";
  }
}

function readBuffer(fp) {
  try {
    return fs.readFileSync(fp);
  } catch {
    return null;
  }
}

function latestIdeVersion(env) {
  const appdata = env.APPDATA || path.join(paths.home(env), "AppData", "Roaming");
  const logs = path.join(appdata, "Trae CN", "logs");
  try {
    const dirs = fs.readdirSync(logs).filter((d) => /^\d{8}T\d{6}$/.test(d)).sort().reverse();
    for (const d of dirs.slice(0, 3)) {
      const main = readTextSafe(path.join(logs, d, "main.log"));
      const m = main.match(/"IDEVersion":"([^"]+)"/);
      if (m) return { version: m[1], log: path.join(logs, d, "main.log") };
    }
  } catch {
    /* no logs */
  }
  return { version: "", log: "" };
}

export function doctor(env = process.env) {
  const root = paths.findInstallRoot(env);
  const checks = [];
  const info = [];
  const add = (ok, name, detail = "", severity = "error") => checks.push({ ok: Boolean(ok), name, detail, severity });

  if (!root) {
    add(false, "安装目录", "未定位 Trae CN 安装目录");
  } else {
    const app = paths.appDir(root);
    const bundle = paths.workbenchBundleFile(root);
    const text = readTextSafe(bundle);
    let product = {};
    try {
      product = JSON.parse(readTextSafe(paths.productJsonFile(root)) || "{}");
    } catch {
      product = {};
    }
    const ide = latestIdeVersion(env);
    add(true, "版本", `${product.nameShort || "Trae CN"} ${product.appVersion || ide.version || "未知"}（tronBuild ${product.tronBuildVersion || "?"}，基础包 ${product.version || "?"}，dataFolder=${product.dataFolderName || "?"}）`);
    add(Boolean(text) && (product.dataFolderName || ".trae-cn") === ".trae-cn", "bundle 与数据目录", text ? bundle : `读不到 ${bundle}`);
    for (const [name, needles] of ANCHORS) {
      const hit = needles.find((needle) => text.includes(needle)) || "";
      add(Boolean(hit), name, hit || `未命中: ${needles.join(" | ")}`);
    }
    const slimFile = path.join(app, "out", "vs", "workbench", "workbench.desktop.main.solo-lite-slim.js");
    const slim = readTextSafe(slimFile);
    if (slim) {
      add(
        slim.includes("legacyUserRuleFilePath") || slim.includes("this.n=\"user_rules.md\""),
        "solo-lite slim 规则常量",
        slimFile,
      );
    }

    // Native Rust agent runtime anchors (harness.dll) — checked via Buffer.includes (no full string alloc).
    const harnessPath = paths.harnessDllFile(root);
    const harnessBuf = readBuffer(harnessPath);
    add(Boolean(harnessBuf && harnessBuf.length > 0), "harness.dll 存在", harnessPath);
    if (harnessBuf) {
      for (const [name, needles] of HARNESS_ANCHORS) {
        const hit = needles.every((n) => harnessBuf.includes(n));
        add(hit, `harness: ${name}`, hit ? needles.join(" + ") : `未命中: ${needles.join(" + ")}`);
      }
    }

    const toolhostPath = paths.toolhostDllFile(root);
    const toolhostBuf = readBuffer(toolhostPath);
    add(Boolean(toolhostBuf && toolhostBuf.length > 0), "toolhost.dll 存在", toolhostPath);
    if (toolhostBuf) {
      for (const [name, needles] of TOOLHOST_ANCHORS) {
        const hit = needles.every((n) => toolhostBuf.includes(n));
        add(hit, `toolhost: ${name}`, hit ? needles.join(" + ") : `未命中: ${needles.join(" + ")}`);
      }
    }
  }

  const st = status({ env });
  add(st.legacy.injected || st.userRule.injected, "规则注入", `${st.legacy.injected ? st.legacy.file : st.userRule.file}`);

  // Native hooks local checks.
  add(st.hooks.summary.allActiveInstalled, "hooks.json 接入 4 个核心事件", st.hooks.summary.installedEvents.length ? `已接入: ${st.hooks.summary.installedEvents.join(", ")}（purge hooks ${st.hooks.summary.purgeHooks} 个，用户其他 hooks ${st.hooks.summary.otherHooks} 个）` : "未接入 ~/.trae-cn/hooks.json");
  const rt = st.hooks.runtime;
  add(rt.script && rt.nodeBin && rt.config, "hook 运行时文件就位", `${st.hooks.file} | hook.mjs=${rt.script} node.exe=${rt.nodeBin} config=${rt.config} hook.cmd=${rt.wrapper}`);

  if (rt.script) {
    const stRes = selftest({
      scriptFile: paths.hookScriptFile(env),
      wrapperFile: rt.wrapper ? paths.hookWrapperFile(env) : undefined,
      env,
    });
    add(stRes.ok, "hook 运行时 selftest（真实子进程）", stRes.ok ? `${stRes.total} 项全部通过` : `${stRes.failed}/${stRes.total} 失败: ${stRes.checks.filter((c) => !c.ok).map((c) => c.name).join("; ")}`);
  }

  // Bridge extension checks.
  add(st.bridge.packageExists && st.bridge.extensionExists, "桥接扩展文件", st.bridge.dir);
  add(st.bridge.manifestRegistered, "桥接已注册 extensions.json", st.bridge.manifestFile);
  add(st.bridge.installedVersion === BRIDGE_VERSION && st.bridge.filesMatch, "桥接版本与代码一致", `installed=${st.bridge.installedVersion || "无"} expected=${BRIDGE_VERSION}`);

  const bStatus = st.bridge.status;
  const pendingRequest = st.bridge.request && (!bStatus || bStatus.requestId !== st.bridge.request.requestId);
  if (bStatus && !pendingRequest && bStatus.mode === "apply") {
    add(bStatus.ok && bStatus.hooksOk && bStatus.settingsOk, "桥接 RPC 同步结果（hooks 开关 + 设置）", bStatus.ok
      ? `global_hooks_enabled=true, run_mode=host 已验证；settingsOk=${bStatus.settingsOk}（更新于 ${bStatus.completedAt || bStatus.updatedAt || "?"}）`
      : `桥接已运行但回报失败: ${bStatus.error || JSON.stringify(bStatus.hooks || bStatus.settings)}`);
  } else {
    add(false, "桥接 RPC 同步结果（hooks 开关 + 设置）", pendingRequest
      ? st.traeProcess.running
        ? "存在尚未处理的 bridge-request（若刚安装桥接扩展，请在 Trae 执行一次 Developer: Reload Window 或重启 Trae CN）"
        : "存在尚未处理的 bridge-request；Trae 当前未运行，启动并加载桥接扩展后自动执行"
      : st.traeProcess.running
        ? "桥接尚未回报状态（首次安装需在 Trae 执行一次 Developer: Reload Window 或重启 Trae CN）"
        : "Trae 当前未运行，启动并加载桥接扩展后自动同步",
      "warn");
  }

  const settingsSeverity = pendingRequest || !(bStatus && bStatus.mode === "apply" && bStatus.ok) ? "warn" : "error";
  add(st.settings.importAgentsMd === true, "设置 importAgentsMd", String(st.settings.importAgentsMd), settingsSeverity);
  const cu = readComputerUse(env, bStatus && bStatus.mode === "apply" ? bStatus : null);
  add(cu.effectiveEnabled, "Computer Use 生效状态（插件模式）", computerUseDetailText(cu), settingsSeverity);
  add(cu.fullAccessEnabled, "Computer Use full_access 生效", `effectiveEnabled=${cu.effectiveEnabled} && appApprovalMode=${String(cu.appApprovalMode)}`, settingsSeverity);
  if (bStatus && bStatus.bridgeVersion && bStatus.bridgeVersion !== BRIDGE_VERSION) {
    info.push({
      name: "桥接运行版本提示",
      detail: `当前窗口内存中的桥接为 v${bStatus.bridgeVersion}，磁盘已为 v${BRIDGE_VERSION}；规则/Hooks/full_access/桥接 RPC 均已生效，下次重载窗口后自动加载新桥接并通过官方 RPC 实时上报 Computer Use 状态。`,
    });
  }
  info.push({
    name: "旧迁移键 computerUse.enable 说明",
    detail: `3.4.4x 起 AI.ide.computerUse.enable 仅为一次性迁移信号，Marketplace 插件安装后由 builtin-mcp 自动清除（当前 settings.json 值=${String(st.settings.computerUseEnabled)}，属预期行为，不参与功能开关）；实际启用由 Dynamic Config iCubeApp.computerUse + 插件状态决定。`,
  });
  add(st.permission.fullAccess, "权限档位 full_access", `${st.permission.activeProfileId || "未设置"} ${st.permission.file}`);
  add(st.skill.exists, "技能文件", st.skill.file);

  if (st.hooks.recent.length > 0) {
    info.push({
      name: "最近 hook 触发记录",
      detail: st.hooks.recent.slice(-3).map((r) => (typeof r === "string" ? r : `${r.ts} ${r.event}${r.tool ? `(${r.tool})` : ""} ${r.mode}`)).join(" | "),
    });
  } else {
    info.push({ name: "hook 触发记录", detail: st.hooks.logExists ? "日志存在但暂无解析记录" : "暂无触发记录（新对话执行工具调用后 hook.log 会写入记录）" });
  }

  const hardFailed = checks.filter((c) => !c.ok && c.severity !== "warn");
  const warned = checks.filter((c) => !c.ok && c.severity === "warn");
  const versionDetail = checks[0]?.name === "版本" ? checks[0].detail : root ? `root=${root}` : "";
  return {
    ok: hardFailed.length === 0,
    version: versionDetail,
    checks,
    failed: hardFailed.length,
    warnings: warned.length,
    info,
  };
}
