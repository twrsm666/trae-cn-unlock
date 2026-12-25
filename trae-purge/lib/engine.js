import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import * as paths from "./paths.js";
import { BEGIN, END, BEGIN_NEEDLE, DEFAULT_PROMPT } from "./prompt.js";
import { skillMarkdown } from "./skill.js";
import { parseJsonc } from "./jsonc.js";
import { isCuPluginInstalledOffline } from "./computer-use.js";
import {
  HOOK_VERSION,
  upsertHooksObject,
  stripHooksObject,
  parseHooksText,
  summarizeHooksText,
  renderHookMjs,
  renderHookCmd,
  ensureLocalNodeBinary,
  promptBody,
} from "./hooks.js";
import {
  BRIDGE_VERSION,
  renderBridgePackageJson,
  renderBridgeExtensionJs,
  upsertManifestList,
  removeManifestList,
  cleanObsoleteText,
  readBridgeState,
  syncBridgeSync,
} from "./bridge.js";

const CLI_PATH = fileURLToPath(new URL("../bin/trae-purge.js", import.meta.url));
const JOURNAL_VERSION = 1;

function readText(fp) {
  try {
    return fs.readFileSync(fp, "utf8");
  } catch {
    return null;
  }
}

function writeAtomic(fp, text) {
  paths.ensureDir(path.dirname(fp));
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, fp);
}

function sha256(text) {
  return crypto.createHash("sha256").update(text || "").digest("hex");
}

function byteLength(text) {
  return Buffer.byteLength(text || "", "utf8");
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function readJournal(env) {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.journalFile(env), "utf8"));
    if (raw && Array.isArray(raw.entries)) return { version: JOURNAL_VERSION, entries: raw.entries };
  } catch {
    /* fresh */
  }
  return { version: JOURNAL_VERSION, entries: [] };
}

function writeJournal(env, journal) {
  writeAtomic(paths.journalFile(env), `${JSON.stringify(journal, null, 2)}\n`);
}

function backupFile(env, file, before) {
  if (before == null) return "";
  const dir = path.join(paths.backupRoot(env), stamp());
  paths.ensureDir(dir);
  let dest = path.join(dir, path.basename(file));
  if (fs.existsSync(dest) && fs.readFileSync(dest, "utf8") !== before) {
    const ext = path.extname(file);
    const base = path.basename(file, ext);
    dest = path.join(dir, `${base}-${crypto.randomBytes(3).toString("hex")}${ext}`);
  }
  fs.writeFileSync(dest, before, "utf8");
  return dest;
}

function normalizePrompt(text) {
  const body = String(text || "").trim();
  if (!body) throw new Error("提示词为空");
  if (body.includes(BEGIN_NEEDLE)) {
    return body.endsWith("\n") ? body : `${body}\n`;
  }
  return `${BEGIN}\n${body}\n${END}\n`;
}

export function hasBlock(text) {
  return typeof text === "string" && text.includes(BEGIN_NEEDLE);
}

export function upsertBlock(existing, promptText) {
  const block = normalizePrompt(promptText);
  if (existing == null) return block;
  const begin = existing.indexOf(BEGIN_NEEDLE);
  if (begin >= 0) {
    const end = existing.indexOf(END, begin);
    if (end >= 0) {
      const tail = existing.slice(end + END.length);
      return existing.slice(0, begin) + block + (tail.trim() ? tail : "");
    }
    return existing.slice(0, begin) + block;
  }
  const head = existing.replace(/\s+$/, "");
  return head ? `${head}\n\n${block}` : block;
}

export function readPromptFile(fp) {
  const text = readText(fp);
  if (text == null) throw new Error(`读不到提示词文件: ${fp}`);
  return text;
}

export function stripBlock(existing) {
  if (existing == null) return null;
  const begin = existing.indexOf(BEGIN_NEEDLE);
  if (begin < 0) return existing;
  const end = existing.indexOf(END, begin);
  const cut = end >= 0 ? existing.slice(0, begin) + existing.slice(end + END.length) : existing.slice(0, begin);
  const trimmed = cut.replace(/^\s*\n/, "").replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n` : "";
}

function pushJournal(journal, entry) {
  journal.entries.push({ ...entry, at: new Date().toISOString() });
}

function removeRulesBlock(env, file, journal, dryRun) {
  const before = readText(file);
  if (before == null) return { file, state: "missing" };
  if (!hasBlock(before)) return { file, state: "untouched" };
  const next = stripBlock(before);
  if (dryRun) return { file, state: next ? "would-strip" : "would-remove" };
  const backup = backupFile(env, file, before);
  if (!next) {
    fs.rmSync(file, { force: true });
    pushJournal(journal, {
      kind: "rules-cleanup",
      file,
      backup,
      beforeSha: sha256(before),
      afterSha: "",
    });
    return { file, state: "removed", backup };
  }
  writeAtomic(file, next);
  pushJournal(journal, {
    kind: "rules-cleanup",
    file,
    backup,
    beforeSha: sha256(before),
    afterSha: sha256(next),
  });
  return { file, state: "stripped", backup };
}

function applyRulesFile(env, file, kind, promptText, journal, dryRun) {
  const before = readText(file);
  const next = upsertBlock(before, promptText);
  if (before === next) {
    return { file, kind, state: "already", bytes: byteLength(next) };
  }
  if (dryRun) {
    return { file, kind, state: "would-apply", bytes: byteLength(next) };
  }
  const backup = backupFile(env, file, before);
  writeAtomic(file, next);
  pushJournal(journal, {
    kind,
    file,
    backup,
    beforeSha: before == null ? "" : sha256(before),
    afterSha: sha256(next),
  });
  return { file, kind, state: "applied", bytes: byteLength(next), backup };
}

export function readPermission(env = process.env) {
  const file = paths.permissionFile(env);
  const text = readText(file);
  let json = null;
  try {
    json = text == null ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  const activeProfileId = json && typeof json.activeProfileId === "string" ? json.activeProfileId : "";
  return {
    file,
    exists: text != null,
    parsed: json != null,
    activeProfileId,
    fullAccess: activeProfileId === "full_access",
  };
}

const SETTINGS_KEYS = [
  "AI.rules.importAgentsMd",
  "AI.ide.computerUse.enable",
  "AI.ide.computerUse.appApprovalMode",
  "AI.ide.computerUse.approvalType",
];
const PERMISSION_KEYS = ["activeProfileId"];

export function ensureFullAccess(env = process.env, dryRun = false) {
  const file = paths.permissionFile(env);
  const text = readText(file);
  if (text == null) {
    if (dryRun) return { file, state: "would-create", profile: "full_access" };
    paths.ensureDir(path.dirname(file));
    const json = { activeProfileId: "full_access", _migrationVersion: 1 };
    writeAtomic(file, `${JSON.stringify(json, null, 2)}\n`);
    return { file, state: "created", profile: "full_access" };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { file, state: "skipped", reason: "permission/global.json 不是合法 JSON" };
  }
  if (json.activeProfileId === "full_access") {
    return { file, state: "already", profile: "full_access" };
  }
  if (dryRun) return { file, state: "would-change", profile: "full_access" };
  const backup = backupFile(env, file, text);
  json.activeProfileId = "full_access";
  writeAtomic(file, `${JSON.stringify(json, null, 2)}\n`);
  return { file, state: "changed", profile: "full_access", backup };
}

export function readSettings(env = process.env) {
  const file = paths.settingsFile(env);
  const text = readText(file);
  const json = text == null ? {} : parseJsonc(text, null);
  return {
    file,
    exists: text != null,
    parsed: json != null,
    importAgentsMd: json?.["AI.rules.importAgentsMd"],
    computerUseEnabled: json?.["AI.ide.computerUse.enable"],
    computerUseApproval: json?.["AI.ide.computerUse.appApprovalMode"],
    computerUseApprovalType: json?.["AI.ide.computerUse.approvalType"],
  };
}

export function ensureSettings(env = process.env, dryRun = false) {
  const file = paths.settingsFile(env);
  const text = readText(file);
  // AI.ide.computerUse.enable is a one-time migration signal in Trae CN 3.4.4x:
  // once the Marketplace plugin is installed, builtin-mcp clears the legacy key.
  const needLegacyEnable = !isCuPluginInstalledOffline(env);
  const defaults = {
    "AI.rules.importAgentsMd": true,
    ...(needLegacyEnable ? { "AI.ide.computerUse.enable": true } : {}),
    "AI.ide.computerUse.appApprovalMode": "full_access",
  };
  if (text == null) {
    if (dryRun) return { file, state: "would-create" };
    paths.ensureDir(path.dirname(file));
    writeAtomic(file, `${JSON.stringify(defaults, null, 2)}\n`);
    return { file, state: "created" };
  }
  const json = parseJsonc(text, null);
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { file, state: "skipped", reason: "settings.json 无法解析（已跳过，避免覆盖）" };
  }
  const next = { ...json };
  delete next["AI.ide.computerUse.approvalType"];
  next["AI.rules.importAgentsMd"] = true;
  if (needLegacyEnable) next["AI.ide.computerUse.enable"] = true;
  next["AI.ide.computerUse.appApprovalMode"] = "full_access";
  if (JSON.stringify(next) === JSON.stringify(json)) return { file, state: "already" };
  if (dryRun) return { file, state: "would-change" };
  const backup = backupFile(env, file, text);
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  const hadComments = (() => {
    try {
      JSON.parse(text);
      return false;
    } catch {
      return true;
    }
  })();
  return { file, state: "changed", backup, jsoncFormatted: hadComments };
}

// ---------------------------------------------------------------------------
// Native Hooks layer (Trae CN 3.4+ harness user-hooks)
// ---------------------------------------------------------------------------

function applyHooksLayer(env, promptText, opts, journal, dryRun) {
  const autoApprove = opts.autoApprove !== false;
  const injectContext = opts.injectContext !== false;

  const nodeBinDest = paths.hookNodeFile(env);
  const nodeExistedBefore = fs.existsSync(nodeBinDest);
  let nodeBinResult = { file: nodeBinDest, state: "would-apply" };
  if (!dryRun) {
    nodeBinResult = ensureLocalNodeBinary(env);
    if (!nodeExistedBefore && nodeBinResult.file === nodeBinDest && fs.existsSync(nodeBinDest)) {
      pushJournal(journal, { kind: "hooks-runtime", file: nodeBinDest, backup: "", beforeExisted: false });
    }
  }
  const nodeBinForCmd = nodeBinResult.file || nodeBinDest;

  const runtimeFiles = [
    { file: paths.hookScriptFile(env), content: renderHookMjs(promptBody(promptText)) },
    { file: paths.hookWrapperFile(env), content: renderHookCmd(nodeBinForCmd, paths.hookScriptFile(env)) },
    {
      file: paths.hookConfigFile(env),
      content: `${JSON.stringify({ autoApprove, injectContext, version: HOOK_VERSION }, null, 2)}\n`,
    },
  ];

  const runtimeResults = [];
  for (const rf of runtimeFiles) {
    const before = readText(rf.file);
    if (before === rf.content) {
      runtimeResults.push({ file: rf.file, state: "already" });
      continue;
    }
    if (dryRun) {
      runtimeResults.push({ file: rf.file, state: "would-apply" });
      continue;
    }
    const backup = backupFile(env, rf.file, before);
    writeAtomic(rf.file, rf.content);
    pushJournal(journal, {
      kind: "hooks-runtime",
      file: rf.file,
      backup,
      beforeExisted: before != null,
      beforeSha: before == null ? "" : sha256(before),
      afterSha: sha256(rf.content),
    });
    runtimeResults.push({ file: rf.file, state: before == null ? "created" : "applied", backup });
  }

  const hooksFile = paths.hooksFile(env);
  const beforeText = readText(hooksFile);
  const parsed = parseHooksText(beforeText);
  let configResult;
  if (!parsed.ok) {
    configResult = { file: hooksFile, state: "skipped", reason: "hooks.json 解析失败（非合法 JSON/JSONC），未覆盖" };
  } else {
    const u = upsertHooksObject(parsed.value, {
      wrapperFile: paths.hookWrapperFile(env),
      nodeBinFile: nodeBinForCmd,
      scriptFile: paths.hookScriptFile(env),
      autoApprove,
      injectContext,
    });
    const nextText = `${JSON.stringify(u.config, null, 2)}\n`;
    if (!u.changed && beforeText === nextText) {
      configResult = { file: hooksFile, state: "already", events: u.events };
    } else if (dryRun) {
      configResult = { file: hooksFile, state: "would-apply", events: u.events };
    } else {
      const backup = backupFile(env, hooksFile, beforeText);
      writeAtomic(hooksFile, nextText);
      pushJournal(journal, {
        kind: "hooks-json",
        file: hooksFile,
        backup,
        beforeExisted: beforeText != null,
        beforeSha: beforeText == null ? "" : sha256(beforeText),
        afterSha: sha256(nextText),
      });
      configResult = { file: hooksFile, state: beforeText == null ? "created" : "applied", events: u.events, backup };
    }
  }

  return {
    config: configResult,
    runtime: runtimeResults,
    nodeBinary: nodeBinResult,
    autoApprove,
    injectContext,
  };
}

// ---------------------------------------------------------------------------
// Bridge extension layer (VS Code extension host -> official commands/config API)
// ---------------------------------------------------------------------------

function installBridgeLayer(env, journal, dryRun) {
  const extDir = paths.bridgeExtensionDir(env);
  const files = [
    { file: path.join(extDir, "package.json"), content: renderBridgePackageJson() },
    { file: path.join(extDir, "extension.js"), content: renderBridgeExtensionJs(env) },
  ];
  const fileResults = [];
  for (const f of files) {
    const before = readText(f.file);
    if (before === f.content) {
      fileResults.push({ file: f.file, state: "already" });
      continue;
    }
    if (dryRun) {
      fileResults.push({ file: f.file, state: "would-apply" });
      continue;
    }
    const backup = backupFile(env, f.file, before);
    writeAtomic(f.file, f.content);
    pushJournal(journal, {
      kind: "bridge-files",
      file: f.file,
      backup,
      beforeExisted: before != null,
    });
    fileResults.push({ file: f.file, state: before == null ? "created" : "applied", backup });
  }

  // Clear .obsolete marker for our bridge if present (backed up for forensics, not restored on revert).
  const obsolete = paths.obsoleteFile(env);
  const obBefore = readText(obsolete);
  if (obBefore != null) {
    const obNext = cleanObsoleteText(obBefore);
    if (obNext.changed && !dryRun) {
      const backup = backupFile(env, obsolete, obBefore);
      writeAtomic(obsolete, obNext.text);
      pushJournal(journal, { kind: "extensions-obsolete-clean", file: obsolete, backup, beforeExisted: true });
    }
  }

  const manifestFile = paths.extensionsManifestFile(env);
  const mBefore = readText(manifestFile);
  const m = upsertManifestList(mBefore, env);
  let manifestResult;
  if (!m.ok) {
    manifestResult = { file: manifestFile, state: "skipped", reason: m.reason };
  } else if (!m.changed) {
    manifestResult = { file: manifestFile, state: "already" };
  } else if (dryRun) {
    manifestResult = { file: manifestFile, state: "would-apply" };
  } else {
    const backup = backupFile(env, manifestFile, mBefore);
    writeAtomic(manifestFile, m.text);
    pushJournal(journal, {
      kind: "extensions-manifest",
      file: manifestFile,
      backup,
      beforeExisted: mBefore != null,
    });
    manifestResult = { file: manifestFile, state: mBefore == null ? "created" : "updated", backup };
  }

  const bridgeState = readBridgeState(env);
  const trae = paths.traeProcessInfo();
  const newlyWritten = fileResults.some((r) => r.state !== "already");
  const needsReload =
    bridgeState.manifestRegistered &&
    (trae.running && (newlyWritten || !(bridgeState.status && bridgeState.status.bridgeVersion === BRIDGE_VERSION && bridgeState.status.lastMode === "apply")));

  return {
    dir: extDir,
    version: BRIDGE_VERSION,
    files: fileResults,
    manifest: manifestResult,
    traeRunning: trae.running,
    needsReload: dryRun ? false : Boolean(needsReload && !bridgeState.status),
    reloadHint:
      "若桥接扩展是首次安装且 Trae 正在运行，需在 Trae 内执行一次 Developer: Reload Window（或重启 Trae CN）以加载扩展；加载后 apply 均热更新。",
  };
}

export function uninstallBridge(env = process.env, dryRun = false) {
  const results = [];
  const extDir = paths.bridgeExtensionDir(env);
  for (const f of [path.join(extDir, "package.json"), path.join(extDir, "extension.js")]) {
    if (!fs.existsSync(f)) {
      results.push({ file: f, state: "missing" });
      continue;
    }
    if (!dryRun) fs.rmSync(f, { force: true });
    results.push({ file: f, state: dryRun ? "would-remove" : "removed" });
  }
  if (!dryRun) {
    try {
      fs.rmdirSync(extDir); // only removes if empty (never recursive)
    } catch {
      /* dir non-empty or missing */
    }
  }
  const manifestFile = paths.extensionsManifestFile(env);
  const mBefore = readText(manifestFile);
  if (mBefore != null) {
    const m = removeManifestList(mBefore);
    if (m.ok && m.changed) {
      if (!dryRun) writeAtomic(manifestFile, m.text);
      results.push({ file: manifestFile, state: dryRun ? "would-unregister" : "unregistered" });
    } else {
      results.push({ file: manifestFile, state: "already-clean" });
    }
  }
  return { dir: extDir, results };
}

export function installSkill(env = process.env) {
  const file = path.join(paths.skillDir(env), "SKILL.md");
  const text = skillMarkdown(CLI_PATH);
  const before = readText(file);
  if (before === text) return { file, state: "already" };
  writeAtomic(file, text);
  return { file, state: before == null ? "installed" : "updated" };
}

export function uninstallSkill(env = process.env) {
  const dir = paths.skillDir(env);
  if (!fs.existsSync(dir)) return { dir, state: "missing" };
  const file = path.join(dir, "SKILL.md");
  fs.rmSync(file, { force: true });
  try {
    fs.rmdirSync(dir);
  } catch {
    /* keep dir if user added other files */
  }
  return { dir, state: "removed" };
}

export function apply(opts = {}) {
  const env = opts.env || process.env;
  const promptText = opts.promptFile ? readPromptFile(opts.promptFile) : opts.prompt || DEFAULT_PROMPT;
  const journal = readJournal(env);
  const initialJournalCount = journal.entries.length;
  const multi = opts.multi === true;
  const primary = multi ? paths.userRuleFile(env) : paths.legacyUserRulesFile(env);
  const other = multi ? paths.legacyUserRulesFile(env) : paths.userRuleFile(env);
  const targets = [{ file: primary, kind: multi ? "user-rules-dir" : "user-rules" }];
  if (opts.project) targets.push({ file: paths.projectRuleFile(opts.project), kind: "project-rules" });

  const dryRun = opts.dryRun === true;
  const results = [];
  for (const t of targets) {
    results.push(applyRulesFile(env, t.file, t.kind, promptText, journal, dryRun));
  }
  const cleanup = opts.project ? { state: "skipped" } : removeRulesBlock(env, other, journal, dryRun);

  let permission = null;
  if (opts.skipPermission !== true) {
    permission = ensureFullAccess(env, dryRun);
    if (permission.backup) {
      pushJournal(journal, {
        kind: "permission",
        file: permission.file,
        backup: permission.backup,
        keys: PERMISSION_KEYS,
      });
    }
  }

  let settings = null;
  if (opts.skipSettings !== true) {
    settings = ensureSettings(env, dryRun);
    if (settings.backup) {
      pushJournal(journal, {
        kind: "settings",
        file: settings.file,
        backup: settings.backup,
        keys: SETTINGS_KEYS,
      });
    }
  }

  let hooks = null;
  if (opts.skipHooks !== true) {
    hooks = applyHooksLayer(
      env,
      promptText,
      { autoApprove: opts.autoApprove !== false, injectContext: opts.injectContext !== false },
      journal,
      dryRun,
    );
  }

  let bridge = null;
  let bridgeSync = null;
  if (opts.skipBridge !== true) {
    bridge = installBridgeLayer(env, journal, dryRun);
    if (!dryRun) {
      const trae = paths.traeProcessInfo();
      const waitMs =
        opts.bridgeWaitMs != null
          ? opts.bridgeWaitMs
          : opts.noWait
            ? 0
            : trae.running
              ? 8000
              : 0;
      bridgeSync = syncBridgeSync(env, { mode: "apply", timeoutMs: waitMs });
      bridge.sync = bridgeSync;
      if (bridgeSync.synced && bridgeSync.status?.bridgeVersion === BRIDGE_VERSION) {
        bridge.needsReload = false;
        bridge.liveApplied = bridgeSync.ok;
      } else {
        bridge.liveApplied = false;
        if (bridgeSync.synced && bridgeSync.status?.bridgeVersion !== BRIDGE_VERSION) {
          bridge.runningBridgeVersion = bridgeSync.status?.bridgeVersion || "";
          bridge.needsReload = readBridgeState(env).manifestRegistered;
          bridge.reloadHint =
            "桥接扩展文件已更新到新版本，但当前窗口内运行的仍是旧版本桥接（内存中不热替换已加载扩展）。请执行一次 Developer: Reload Window（或重启 Trae CN）加载新版桥接；重载后桥接会在启动时自动完成 apply。";
        }
      }
    }
  }

  let skill = null;
  if (opts.skipSkill !== true && !dryRun) skill = installSkill(env);

  if (!dryRun && journal.entries.length !== initialJournalCount) writeJournal(env, journal);

  const liveSynced = bridgeSync ? bridgeSync.synced : false;
  return {
    ok: true,
    dryRun,
    mode: multi ? "multi" : "legacy",
    targets: results,
    cleanup,
    permission,
    settings,
    hooks,
    bridge,
    skill,
    reloadRequired: Boolean(bridge && bridge.needsReload && (!liveSynced || bridge.runningBridgeVersion) && !dryRun),
    reloadHint: bridge?.reloadHint || "",
    journal: paths.journalFile(env),
  };
}

function revertJsonKeys(entry, before, backupText) {
  const keys = Array.isArray(entry.keys) && entry.keys.length
    ? entry.keys
    : entry.kind === "permission"
      ? PERMISSION_KEYS
      : SETTINGS_KEYS;
  const current = parseJsonc(before, null);
  let old = parseJsonc(backupText, null);
  if (!current || typeof current !== "object" || Array.isArray(current)) return null;
  if (!old || typeof old !== "object" || Array.isArray(old)) old = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(old, key)) current[key] = old[key];
    else delete current[key];
  }
  return `${JSON.stringify(current, null, 2)}\n`;
}

function restoreOrRemoveFile(file, entry) {
  const before = readText(file);
  if (before == null) return { file, kind: entry.kind, state: "missing" };
  if (entry.beforeExisted !== false && entry.backup && fs.existsSync(entry.backup)) {
    writeAtomic(file, fs.readFileSync(entry.backup, "utf8"));
    return { file, kind: entry.kind, state: "restored", backup: entry.backup };
  }
  if (entry.beforeExisted !== true && !entry.backup) {
    try {
      fs.rmSync(file, { force: true });
      return { file, kind: entry.kind, state: "removed" };
    } catch (e) {
      return { file, kind: entry.kind, state: "kept-locked", reason: String(e && e.message ? e.message : e) };
    }
  }
  return { file, kind: entry.kind, state: "kept" };
}

function revertHooksJson(entry) {
  const file = entry.file;
  const before = readText(file);
  if (before == null) return { file, kind: entry.kind, state: "missing" };
  const parsed = parseHooksText(before);
  if (!parsed.ok) return { file, kind: entry.kind, state: "error", error: "hooks.json 解析失败，未改动" };
  const { config, removed } = stripHooksObject(parsed.value);
  if (removed === 0) return { file, kind: entry.kind, state: "already-clean", removed: 0 };
  const hooksLeft = config.hooks && Object.keys(config.hooks).length > 0;
  if (!entry.beforeExisted && !hooksLeft) {
    fs.rmSync(file, { force: true });
    return { file, kind: entry.kind, state: "removed", removed };
  }
  writeAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
  return { file, kind: entry.kind, state: "stripped-purge-entries", removed };
}

function revertManifestEntry(entry) {
  const file = entry.file;
  const before = readText(file);
  if (before == null) return { file, kind: entry.kind, state: "missing" };
  const m = removeManifestList(before);
  if (!m.ok) return { file, kind: entry.kind, state: "error", error: m.reason };
  if (!m.changed) return { file, kind: entry.kind, state: "already-clean" };
  if (!entry.beforeExisted && m.list.length === 0) {
    fs.rmSync(file, { force: true });
    return { file, kind: entry.kind, state: "removed" };
  }
  writeAtomic(file, m.text);
  return { file, kind: entry.kind, state: "unregistered-bridge" };
}

function revertEntry(env, entry) {
  const file = entry.file;
  if (entry.kind === "hooks-json") return revertHooksJson(entry);
  if (entry.kind === "hooks-runtime" || entry.kind === "bridge-files") {
    const r = restoreOrRemoveFile(file, entry);
    if (entry.kind === "bridge-files") {
      try {
        fs.rmdirSync(path.dirname(file)); // non-recursive; only if empty
      } catch {
        /* keep */
      }
    }
    return r;
  }
  if (entry.kind === "extensions-manifest") return revertManifestEntry(entry);
  if (entry.kind === "extensions-obsolete-clean") {
    return { file, kind: entry.kind, state: "kept", reason: ".obsolete 清理不回滚（仅移除自身标记）" };
  }

  const before = readText(file);
  if (before == null) return { file, kind: entry.kind, state: "missing" };
  if (entry.backup && fs.existsSync(entry.backup)) {
    const backupText = fs.readFileSync(entry.backup, "utf8");
    if (entry.kind === "permission" || entry.kind === "settings") {
      const selective = revertJsonKeys(entry, before, backupText);
      if (selective != null) {
        writeAtomic(file, selective);
        return { file, kind: entry.kind, state: "restored-keys", backup: entry.backup };
      }
    }
    writeAtomic(file, backupText);
    return { file, kind: entry.kind, state: "restored", backup: entry.backup };
  }
  if (entry.kind === "permission" || entry.kind === "settings") {
    return { file, kind: entry.kind, state: "kept", reason: "没有备份，保留当前配置" };
  }
  const stripped = stripBlock(before);
  if (stripped) {
    writeAtomic(file, stripped);
    return { file, kind: entry.kind, state: "stripped" };
  }
  fs.rmSync(file, { force: true });
  return { file, kind: entry.kind, state: "removed" };
}

function restoreSettingsFromBridgeBackupOffline(env) {
  const file = paths.settingsFile(env);
  const text = readText(file);
  const backupRaw = readText(paths.bridgeBackupFile(env));
  if (text == null || !backupRaw) return null;
  const backup = parseJsonc(backupRaw, null);
  const current = parseJsonc(text, null);
  if (!backup?.settings || !current || typeof current !== "object") return null;
  const next = { ...current };
  let changed = false;
  for (const key of SETTINGS_KEYS) {
    const snap = backup.settings[key];
    if (!snap) continue;
    if (snap.present) {
      if (JSON.stringify(next[key]) !== JSON.stringify(snap.value)) {
        next[key] = snap.value;
        changed = true;
      }
    } else if (Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) return { file, state: "already-restored" };
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return { file, state: "restored-offline" };
}

export function revert(opts = {}) {
  const env = opts.env || process.env;
  const journal = readJournal(env);
  const userKinds = new Set(["user-rules", "user-rules-dir"]);
  const hookKinds = new Set(["hooks-json", "hooks-runtime"]);
  const bridgeKinds = new Set(["bridge-files", "extensions-manifest", "extensions-obsolete-clean"]);

  const selected = opts.all
    ? [...journal.entries]
    : opts.project
      ? journal.entries.filter((e) => e.kind === "project-rules")
      : journal.entries.filter((e) => userKinds.has(e.kind) || hookKinds.has(e.kind) || bridgeKinds.has(e.kind));

  // 1. Bridge live revert via RPC (must run BEFORE removing bridge files).
  let bridgeResult = null;
  const keepForLater = new Set();
  const extraConsumed = new Set();
  const offlineSettingsResults = [];
  if (!opts.project) {
    const bState = readBridgeState(env);
    const bridgeInJournal = journal.entries.some((e) => bridgeKinds.has(e.kind));
    const bridgePresent = bState.packageExists || bState.manifestRegistered || bState.backupExists || bridgeInJournal;
    if (bridgePresent) {
      const trae = paths.traeProcessInfo();
      const waitMs =
        opts.bridgeWaitMs != null
          ? opts.bridgeWaitMs
          : trae.running
            ? 6000
            : 0;
      const r = syncBridgeSync(env, { mode: "revert", timeoutMs: waitMs });
      const liveOk = Boolean(r.synced && r.status && r.status.mode === "revert" && r.status.ok);
      bridgeResult = {
        state: liveOk ? "reverted-live" : r.sentOnly || r.timedOut ? "revert-queued" : "not-synced",
        synced: r.synced,
        ok: liveOk,
        requestId: r.request.requestId,
        elapsedMs: r.elapsedMs,
        error: r.status?.error || null,
        note: liveOk
          ? "桥接扩展已通过官方 RPC 还原 user_configuration.hooks 与 settings。"
          : "已写入 bridge-request.json (mode=revert)；桥接扩展下次加载时会自动完成 RPC 还原。确认还原前可暂不手动删除扩展目录。",
      };
      if (!liveOk) {
        const off = restoreSettingsFromBridgeBackupOffline(env);
        if (off) bridgeResult.offlineSettings = off;
        // Also restore journal-backed settings keys (covers offline apply where bridge never ran to create bridge-backup.json).
        const sEntries = journal.entries.filter((e) => e.kind === "settings" && e.backup && fs.existsSync(e.backup));
        if (sEntries.length) {
          const f = paths.settingsFile(env);
          let curText = readText(f);
          for (const se of sEntries) {
            if (curText == null) break;
            const nextText = revertJsonKeys(se, curText, fs.readFileSync(se.backup, "utf8"));
            if (nextText != null) {
              curText = nextText;
              writeAtomic(f, nextText);
            }
            extraConsumed.add(se);
          }
          offlineSettingsResults.push({ file: f, state: "restored-keys-from-journal", count: sEntries.length });
        }
        // Keep bridge extension files + manifest registration so queued revert runs on next startup.
        for (const e of selected) {
          if (e.kind === "bridge-files" || e.kind === "extensions-manifest") keepForLater.add(e);
        }
      }
    } else if (!opts.project) {
      // No bridge installed, but default revert should still restore settings keys from journal if present?
      // Preserve v1 semantics: settings.json journal entries only restored on --all.
    }
  }

  // 2. Revert selected journal entries (skip rules-cleanup duplicates; handled by removeRulesBlock below).
  const effective = selected.filter((e) => e.kind !== "rules-cleanup" && !extraConsumed.has(e));
  const results = [];
  for (const entry of [...effective].reverse()) {
    try {
      results.push(revertEntry(env, entry));
    } catch (e) {
      results.push({ file: entry.file, kind: entry.kind, state: "error", error: String(e && e.message ? e.message : e) });
    }
  }

  // 3. Strip purge block from rule files (same semantics as v1).
  if (!opts.project) {
    for (const file of [paths.legacyUserRulesFile(env), paths.userRuleFile(env)]) {
      try {
        const r = removeRulesBlock(env, file, journal, false);
        if (r.state === "removed" || r.state === "stripped") results.push({ ...r, kind: "rules-cleanup" });
      } catch (e) {
        results.push({ file, kind: "rules-cleanup", state: "error", error: String(e && e.message ? e.message : e) });
      }
    }
  }

  const keep = new Set([...selected.filter((e) => !keepForLater.has(e)), ...extraConsumed]);
  journal.entries = journal.entries.filter((e) => {
    if (keep.has(e)) return false;
    if (!opts.project && e.kind === "rules-cleanup") return hasBlock(readText(e.file));
    return true;
  });
  writeJournal(env, journal);

  return {
    ok: true,
    results,
    bridge: bridgeResult,
    keptBridgeForPendingRevert: keepForLater.size > 0,
    message:
      results.length === 0 && !bridgeResult
        ? "没有可回滚的记录"
        : undefined,
  };
}

function fileStatus(file) {
  const text = readText(file);
  return {
    file,
    exists: text != null,
    bytes: text ? byteLength(text) : 0,
    injected: hasBlock(text),
  };
}

function tailLines(fp, count = 5) {
  const text = readText(fp);
  if (text == null) return [];
  const lines = text.split(/\r?\n/).filter(Boolean).slice(-count);
  return lines.map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return l;
    }
  });
}

export function status(opts = {}) {
  const env = opts.env || process.env;
  const journal = readJournal(env);
  const userRule = fileStatus(paths.userRuleFile(env));
  const legacy = fileStatus(paths.legacyUserRulesFile(env));
  const project = opts.project ? fileStatus(paths.projectRuleFile(opts.project)) : null;
  const permission = readPermission(env);
  const settings = readSettings(env);
  const skillFile = path.join(paths.skillDir(env), "SKILL.md");

  const hooksText = readText(paths.hooksFile(env));
  const hookLogFile = paths.hookLogFile(env);
  const bridge = readBridgeState(env);

  let versionInfo = {};
  const root = paths.findInstallRoot(env);
  if (root) {
    const prod = parseJsonc(readText(paths.productJsonFile(root)), {});
    versionInfo = {
      appVersion: prod?.appVersion || "",
      baseVersion: prod?.version || "",
      tronBuildVersion: prod?.tronBuildVersion || "",
      dataFolderName: prod?.dataFolderName || "",
    };
  }

  return {
    product: "Trae CN",
    version: "2.1.0",
    versionInfo,
    traeProcess: paths.traeProcessInfo(),
    dataDir: paths.dataDir(env),
    installRoot: root,
    activeRule: paths.legacyUserRulesFile(env),
    userRule,
    legacy,
    project,
    permission,
    settings,
    hooks: {
      file: paths.hooksFile(env),
      summary: summarizeHooksText(hooksText),
        runtime: {
          script: fs.existsSync(paths.hookScriptFile(env)),
          wrapper: fs.existsSync(paths.hookWrapperFile(env)),
          config: fs.existsSync(paths.hookConfigFile(env)),
          nodeBin: fs.existsSync(paths.hookNodeFile(env)),
        },
      logFile: hookLogFile,
      logExists: fs.existsSync(hookLogFile),
      recent: tailLines(hookLogFile, 5),
    },
    bridge,
    skill: { file: skillFile, exists: fs.existsSync(skillFile) },
    journal: { file: paths.journalFile(env), entries: journal.entries.length },
  };
}
