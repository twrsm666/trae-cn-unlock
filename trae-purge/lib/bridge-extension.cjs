// Trae Purge Bridge Extension (runs inside Trae CN workbench extension host).
// Template rendered by lib/bridge.js into ~/.trae-cn/extensions/trae-purge-bridge/extension.js.
// Uses ONLY official extension-host APIs:
//   - vscode.commands.executeCommand("icube.userConfiguration.get" | "icube.userConfiguration.update", ...)
//   - vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global)

const vscode = require("vscode");
const fs = require("fs");
const path = require("path");

const STATE_DIR = process.env.TRAE_PURGE_STATE_DIR || "__BRIDGE_STATE_DIR_JSON__";
const BRIDGE_VERSION = "__BRIDGE_VERSION_JSON__";

const REQ_FILE = path.join(STATE_DIR, "bridge-request.json");
const STATUS_FILE = path.join(STATE_DIR, "bridge-status.json");
const BACKUP_FILE = path.join(STATE_DIR, "bridge-backup.json");
const LOG_FILE = path.join(STATE_DIR, "bridge.log");

const LEGACY_CU_ENABLE_KEY = "AI.ide.computerUse.enable";
const DEFAULT_CU_PLUGIN = {
  registry: "trae-remote-official",
  name: "computer-use",
  marketplaceId: "ba7138ba-ba41-43df-b71c-aefa5f2cd724",
};
const SETTINGS_SPEC = [
  { key: "AI.rules.importAgentsMd", value: true },
  { key: "AI.ide.computerUse.appApprovalMode", value: "full_access" },
  { key: "AI.ide.computerUse.approvalType", remove: true },
  { key: "AI.soloLite.computerUse.enable", value: true, onlyIfRegistered: true },
];
const SNAPSHOT_KEYS = Array.from(new Set([...SETTINGS_SPEC.map((s) => s.key), LEGACY_CU_ENABLE_KEY]));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
}

function readJson(fp) {
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(fp, obj) {
  ensureDir(path.dirname(fp));
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, fp);
  } catch {
    fs.writeFileSync(fp, JSON.stringify(obj, null, 2) + "\n", "utf8");
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function log(msg, extra) {
  try {
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > 512 * 1024) fs.writeFileSync(LOG_FILE, "", "utf8");
    } catch {
      /* ignore */
    }
    const line = `[${new Date().toISOString()}] ${msg}${extra !== undefined ? " " + JSON.stringify(extra) : ""}\n`;
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {
    /* ignore */
  }
}

function extractHooksObj(ret) {
  if (!ret || typeof ret !== "object") return null;
  if (ret.hooks && typeof ret.hooks === "object" && !Array.isArray(ret.hooks)) return ret.hooks;
  if (typeof ret.global_hooks_enabled === "boolean" || typeof ret.run_mode === "string") return ret;
  return null;
}

async function ensureBackup() {
  const existing = readJson(BACKUP_FILE);
  if (existing && existing.settings && typeof existing.settings === "object") return { backup: existing, fresh: false };

  const settings = {};
  const cfg = vscode.workspace.getConfiguration();
  for (const key of SNAPSHOT_KEYS) {
    const ins = typeof cfg.inspect === "function" ? cfg.inspect(key) : null;
    const gv = ins ? ins.globalValue : undefined;
    settings[key] = { present: gv !== undefined, value: gv === undefined ? null : gv };
  }

  let origHooks = {};
  let hooksExisted = false;
  try {
    const cur = await vscode.commands.executeCommand("icube.userConfiguration.get");
    const h = extractHooksObj(cur);
    if (h) {
      origHooks = JSON.parse(JSON.stringify(h));
      hooksExisted = Object.keys(origHooks).length > 0;
    }
  } catch (e) {
    log("backup: icube.userConfiguration.get failed", String(e && e.message ? e.message : e));
  }

  const backup = {
    version: 1,
    bridgeVersion: BRIDGE_VERSION,
    backedUpAt: new Date().toISOString(),
    settings,
    hooks: origHooks,
    hooksExisted,
  };
  writeJsonAtomic(BACKUP_FILE, backup);
  log("backup created", { settings: Object.keys(settings).length, hooksKeys: Object.keys(origHooks) });
  return { backup, fresh: true };
}

async function updateHooksViaRpc(hooksPayload) {
  return await vscode.commands.executeCommand("icube.userConfiguration.update", { hooks: hooksPayload });
}

async function applyHooksWithRetry(maxAttempts = 10, intervalMs = 3000) {
  let lastDetail = null;
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const cur = await vscode.commands.executeCommand("icube.userConfiguration.get");
      const curHooks = extractHooksObj(cur) || {};
      const merged = Object.assign({}, curHooks, { global_hooks_enabled: true, run_mode: "host" });
      const ret = await updateHooksViaRpc(merged);
      const h = extractHooksObj(ret);
      lastDetail = {
        attempt,
        returned: Boolean(ret),
        global_hooks_enabled: h ? h.global_hooks_enabled : undefined,
        run_mode: h ? h.run_mode : undefined,
        enabled_folders: h ? h.enabled_folders : undefined,
      };
      if (h && h.global_hooks_enabled === true && h.run_mode === "host") {
        log("hooks config applied & verified", lastDetail);
        return { ok: true, attempts: attempt, detail: lastDetail };
      }
      lastError = ret ? "returned hooks not in expected state" : "update returned null (RPC not ready or failed)";
    } catch (e) {
      lastError = String(e && e.message ? e.message : e);
      lastDetail = { attempt, error: lastError };
    }
    log(`hooks apply attempt ${attempt}/${maxAttempts} failed`, { error: lastError });
    if (attempt < maxAttempts) await sleep(intervalMs);
  }
  return { ok: false, attempts: maxAttempts, detail: lastDetail, error: lastError };
}

async function revertHooks(backup, maxAttempts = 5, intervalMs = 3000) {
  const orig = backup && backup.hooks && typeof backup.hooks === "object" ? Object.assign({}, backup.hooks) : {};
  if (!backup || !backup.hooksExisted) {
    if (orig.global_hooks_enabled === undefined) orig.global_hooks_enabled = false;
    if (orig.run_mode === undefined) orig.run_mode = "sandbox";
  }
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const ret = await updateHooksViaRpc(orig);
      const h = extractHooksObj(ret);
      const wantEnabled = orig.global_hooks_enabled === true;
      const gotEnabled = h ? h.global_hooks_enabled === true : !wantEnabled;
      if (ret && gotEnabled === wantEnabled) {
        log("hooks config reverted", { global_hooks_enabled: h ? h.global_hooks_enabled : undefined });
        return { ok: true, attempts: attempt, hooks: h };
      }
      lastError = "revert returned unexpected hooks state";
    } catch (e) {
      lastError = String(e && e.message ? e.message : e);
    }
    if (attempt < maxAttempts) await sleep(intervalMs);
  }
  return { ok: false, attempts: maxAttempts, error: lastError };
}

function isSoloLiteHost() {
  const scheme = String(vscode.env.uriScheme || "").toLowerCase();
  return scheme.startsWith("solo");
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
    }),
  ]);
}

function resolveCuMainAvailable(cuConfig, soloLite) {
  if (process.platform === "linux") return false;
  if (soloLite) return cuConfig?.enable !== false;
  return cuConfig?.enable === true || (process.platform === "darwin" && cuConfig?.enableMac === true);
}

function readOfflineCuHints(spec) {
  // Fallback when marketplace/dynamic-config RPC is not ready yet.
  let pluginInstalled = false;
  let pluginEnabled = true;
  try {
    const dataDir = path.dirname(STATE_DIR);
    const inst = readJson(path.join(dataDir, "installed-plugins.json"));
    const data = inst && inst.data && typeof inst.data === "object" ? inst.data : inst || {};
    const list = [];
    if (Array.isArray(data.global_plugins)) list.push(...data.global_plugins);
    if (Array.isArray(data)) list.push(...data);
    for (const m of Array.isArray(data.marketplaces) ? data.marketplaces : []) {
      const items = Array.isArray(m && m.plugins) ? m.plugins : Object.values((m && m.plugins) || {});
      list.push(...items);
    }
    const id = `${spec.registry}:${spec.name}`;
    pluginInstalled = list.some(
      (e) =>
        e &&
        (e.plugin_id === id ||
          e.id === id ||
          (e.registry === spec.registry && (e.origin_plugin_name === spec.name || e.name === spec.name || e.name === id))),
    );
  } catch {
    /* ignore */
  }
  try {
    const dataDir = path.dirname(STATE_DIR);
    const pc = readJson(path.join(dataDir, "plugin-config.json")) || {};
    const entry = (pc.plugins || {})[`${spec.registry}:${spec.name}`] || (pc.plugins || {})[spec.name];
    if (entry && typeof entry === "object" && (entry.enabled === false || entry.user_enabled === false)) pluginEnabled = false;
  } catch {
    /* ignore */
  }
  return { pluginInstalled, pluginEnabled: pluginInstalled && pluginEnabled };
}

async function applyComputerUse() {
  const cfg = vscode.workspace.getConfiguration();
  const results = {};
  const soloLite = isSoloLiteHost();
  const legacyKey = soloLite ? "AI.soloLite.computerUse.enable" : LEGACY_CU_ENABLE_KEY;

  let cuConfig = {};
  let queryError = null;
  try {
    const dyn = await withTimeout(vscode.commands.executeCommand("icube.common.getDynamicConfig"), 4000, "getDynamicConfig");
    cuConfig = (dyn && dyn.iCubeApp && dyn.iCubeApp.computerUse) || {};
  } catch (e) {
    queryError = `dynamicConfig: ${String(e && e.message ? e.message : e)}`;
  }

  const pluginSpec = {
    registry: (cuConfig.plugin && cuConfig.plugin.registry) || DEFAULT_CU_PLUGIN.registry,
    name: (cuConfig.plugin && cuConfig.plugin.name) || DEFAULT_CU_PLUGIN.name,
    marketplaceId: (cuConfig.plugin && cuConfig.plugin.marketplaceId) || DEFAULT_CU_PLUGIN.marketplaceId,
  };

  let pluginInstalled;
  let pluginEnabled;
  let marketplaceAvailable;
  try {
    if (!soloLite) {
      await withTimeout(vscode.commands.executeCommand("icubePlugins.marketplace.ensureCommandsRegistered"), 4000, "ensureMarketplaceCommands");
    }
    const st = await withTimeout(
      vscode.commands.executeCommand("icubePlugins.marketplace.getPluginState", {
        marketplacePluginId: pluginSpec.marketplaceId,
        name: pluginSpec.name,
        registry: pluginSpec.registry,
      }),
      5000,
      "getPluginState",
    );
    if (!st || typeof st !== "object") throw new Error("empty getPluginState result");
    marketplaceAvailable = st.marketplaceAvailable === true;
    pluginInstalled = st.pluginInstalled === true;
    pluginEnabled = pluginInstalled && st.pluginEnabled !== false;
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    queryError = queryError ? `${queryError}; ${msg}` : msg;
    try {
      const res = await withTimeout(vscode.commands.executeCommand("icubePlugins.listPlugins", { sources: ["trae"] }), 4000, "listPlugins");
      const data = (res && res.data) || res || {};
      const list = Array.isArray(data.global_plugins) ? data.global_plugins : [];
      const id = `${pluginSpec.registry}:${pluginSpec.name}`;
      const item = list.find((p) => p && (p.plugin_id === id || p.id === id || p.name === pluginSpec.name || p.name === id));
      pluginInstalled = Boolean(item);
      pluginEnabled = Boolean(item) && item.enabled !== false;
    } catch (e2) {
      queryError += `; listPlugins: ${String(e2 && e2.message ? e2.message : e2)}`;
      const off = readOfflineCuHints(pluginSpec);
      pluginInstalled = off.pluginInstalled;
      pluginEnabled = off.pluginEnabled;
    }
  }

  const mainAvailable = resolveCuMainAvailable(cuConfig, soloLite);
  const effectiveEnabled = Boolean(mainAvailable && pluginInstalled && pluginEnabled);
  const appApprovalMode = cfg.get("AI.ide.computerUse.appApprovalMode", "need_approval");
  const fullAccessEnabled = Boolean(effectiveEnabled && appApprovalMode === "full_access");

  // Legacy *.computerUse.enable is a one-time migration signal: builtin-mcp clears it once the plugin is installed.
  // Only write it when plugin is not yet installed so migration auto-install can trigger without fighting builtin-mcp.
  if (!pluginInstalled && mainAvailable) {
    try {
      await cfg.update(legacyKey, true, vscode.ConfigurationTarget.Global);
      results[legacyKey] = { ok: true, migration: "install-trigger", globalValue: cfg.inspect(legacyKey)?.globalValue ?? true };
    } catch (e) {
      results[legacyKey] = { ok: false, error: String(e && e.message ? e.message : e) };
    }
  } else {
    results[legacyKey] = {
      ok: true,
      skipped: true,
      reason: pluginInstalled ? "plugin installed; legacy key left to builtin-mcp" : "mainAvailable false; not writing legacy key",
      globalValue: cfg.inspect(legacyKey)?.globalValue ?? null,
    };
  }

  return {
    ok: results[legacyKey].ok === true,
    results,
    status: {
      hostMode: soloLite ? "soloLite" : "ide",
      dynamicEnable: cuConfig.enable,
      dynamicEnableMac: cuConfig.enableMac,
      mainAvailable: Boolean(mainAvailable),
      marketplaceAvailable: typeof marketplaceAvailable === "boolean" ? marketplaceAvailable : null,
      pluginInstalled: Boolean(pluginInstalled),
      pluginEnabled: Boolean(pluginEnabled),
      effectiveEnabled,
      appApprovalMode,
      fullAccessEnabled,
      queryError,
      checkedAt: new Date().toISOString(),
    },
  };
}

async function applySettings() {
  const cfg = vscode.workspace.getConfiguration();
  const results = {};
  let allOk = true;
  for (const spec of SETTINGS_SPEC) {
    try {
      if (spec.onlyIfRegistered && typeof cfg.inspect === "function" && !cfg.inspect(spec.key)) {
        results[spec.key] = { skipped: true, reason: "not registered on this host" };
        continue;
      }
      const val = spec.remove ? undefined : spec.value;
      await cfg.update(spec.key, val, vscode.ConfigurationTarget.Global);
      const ins = cfg.inspect(spec.key);
      const gv = ins ? ins.globalValue : undefined;
      const effective = cfg.get(spec.key);
      const ok = spec.remove ? gv === undefined : gv === spec.value || effective === spec.value;
      results[spec.key] = { ok, globalValue: gv === undefined ? null : gv, effective: effective === undefined ? null : effective };
      if (!ok) allOk = false;
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      results[spec.key] = { ok: false, error: msg };
      allOk = false;
    }
  }
  return { ok: allOk, results };
}

async function revertSettings(backup) {
  const cfg = vscode.workspace.getConfiguration();
  const snap = (backup && backup.settings) || {};
  const results = {};
  let allOk = true;
  for (const key of SNAPSHOT_KEYS) {
    const s = snap[key];
    try {
      const val = s && s.present ? s.value : undefined;
      await cfg.update(key, val, vscode.ConfigurationTarget.Global);
      const ins = cfg.inspect(key);
      const gv = ins ? ins.globalValue : undefined;
      const ok = val === undefined ? gv === undefined : gv === val;
      results[key] = { ok, globalValue: gv === undefined ? null : gv };
      if (!ok) allOk = false;
    } catch (e) {
      results[key] = { ok: false, error: String(e && e.message ? e.message : e) };
      allOk = false;
    }
  }
  return { ok: allOk, results };
}

function updateStatus(patch) {
  const prev = readJson(STATUS_FILE) || {};
  const next = Object.assign({}, prev, patch, { bridgeVersion: BRIDGE_VERSION, updatedAt: new Date().toISOString() });
  writeJsonAtomic(STATUS_FILE, next);
  return next;
}

let chain = Promise.resolve();
function enqueue(task) {
  const run = chain.then(task, task);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

async function handleRequest(req) {
  if (!req || typeof req !== "object") return null;
  const mode = req.mode === "revert" ? "revert" : "apply";
  const requestId = req.requestId || `auto-${Date.now()}`;
  const startedAt = new Date().toISOString();

  // Dedup identical completed request within 30s (fs.watch + watchFile + startup timers can all fire together).
  // Startup re-assertion after 30s still runs for apply to pin settings against Trae startup rewrites.
  const prevStatus = readJson(STATUS_FILE);
  if (
    prevStatus &&
    prevStatus.lastCompletedRequestId === requestId &&
    prevStatus.lastMode === mode &&
    prevStatus.lastModeOk === true &&
    req.allowRepeat !== true &&
    Date.now() - Date.parse(prevStatus.completedAt || prevStatus.updatedAt || 0) < 30000
  ) {
    log("skip recent duplicate request", { requestId, mode });
    return prevStatus;
  }

  log("handle request start", { requestId, mode });
  try {
    if (mode === "apply") {
      await ensureBackup();
      const settingsRes = await applySettings();
      const cuRes = await applyComputerUse();
      const settingsOk = Boolean(settingsRes.ok && cuRes.ok);
      const hooksRes = await applyHooksWithRetry(10, 3000);
      const ok = Boolean(settingsOk && hooksRes.ok);
      const st = updateStatus({
        ok,
        requestId,
        lastCompletedRequestId: requestId,
        mode: "apply",
        lastMode: "apply",
        lastModeOk: ok,
        startedAt,
        completedAt: new Date().toISOString(),
        settingsOk,
        settings: Object.assign({}, settingsRes.results, cuRes.results),
        computerUse: cuRes.status,
        hooksOk: hooksRes.ok,
        hooks: hooksRes.detail || null,
        hooksAttempts: hooksRes.attempts,
        error: ok ? null : hooksRes.error || "settings apply failed",
      });
      log("apply done", { ok, requestId });
      return st;
    }

    // mode === "revert"
    const backup = readJson(BACKUP_FILE);
    const settingsRes = await revertSettings(backup);
    const hooksRes = await revertHooks(backup, 5, 3000);
    const ok = Boolean(settingsRes.ok && hooksRes.ok);
    const st = updateStatus({
      ok,
      requestId,
      lastCompletedRequestId: requestId,
      mode: "revert",
      lastMode: "revert",
      lastModeOk: ok,
      startedAt,
      completedAt: new Date().toISOString(),
      settingsOk: settingsRes.ok,
      settings: settingsRes.results,
      hooksOk: hooksRes.ok,
      hooks: hooksRes.hooks || null,
      error: ok ? null : hooksRes.error || "settings revert failed",
    });
    try {
      fs.unlinkSync(BACKUP_FILE);
    } catch {
      /* ignore */
    }
    log("revert done", { ok, requestId });
    return st;
  } catch (e) {
    const msg = String(e && e.stack ? e.stack : e);
    log("handle request exception", msg);
    return updateStatus({
      ok: false,
      requestId,
      lastCompletedRequestId: requestId,
      mode,
      lastMode: mode,
      lastModeOk: false,
      startedAt,
      completedAt: new Date().toISOString(),
      error: msg,
    });
  }
}

function readRequestAndHandle(source) {
  const req = readJson(REQ_FILE);
  if (!req) return;
  enqueue(() => handleRequest(req)).catch((e) => log(`unhandled (${source})`, String(e)));
}

function activate(context) {
  ensureDir(STATE_DIR);
  log("bridge activated", { version: BRIDGE_VERSION, stateDir: STATE_DIR, pid: process.pid });

  let debounceTimer = null;
  const schedule = (why) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      readRequestAndHandle(why);
    }, 200);
  };

  // Watch the state DIRECTORY (survives atomic temp-file rename on Windows).
  try {
    const watcher = fs.watch(STATE_DIR, { persistent: false }, (evt, filename) => {
      const name = filename ? String(filename) : "";
      if (!name || name === "bridge-request.json" || name.startsWith("bridge-request.json")) {
        schedule("fs.watch");
      }
    });
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch (e) {
    log("fs.watch failed", String(e && e.message ? e.message : e));
  }

  // Polling fallback in case fs.watch silently drops events.
  try {
    const pollListener = (curr, prev) => {
      if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ino !== prev.ino) {
        schedule("fs.watchFile");
      }
    };
    fs.watchFile(REQ_FILE, { interval: 2000, persistent: false }, pollListener);
    context.subscriptions.push({ dispose: () => fs.unwatchFile(REQ_FILE, pollListener) });
  } catch {
    /* ignore */
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("trae-purge-bridge.sync", async () => {
      return await enqueue(() => handleRequest({ requestId: `manual-${Date.now()}`, mode: "apply", allowRepeat: true }));
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("trae-purge-bridge.revert", async () => {
      return await enqueue(() => handleRequest({ requestId: `manual-revert-${Date.now()}`, mode: "revert", allowRepeat: true }));
    }),
  );

  // Startup catch-up after RPC stack settles.
  const startupTimer = setTimeout(() => {
    const prev = readJson(STATUS_FILE);
    if (!prev || prev.bridgeVersion !== BRIDGE_VERSION) {
      enqueue(() => handleRequest({ requestId: `upgrade-${BRIDGE_VERSION}-${Date.now()}`, mode: "apply", allowRepeat: true })).catch((e) =>
        log("upgrade apply failed", String(e && e.message ? e.message : e)),
      );
    } else {
      readRequestAndHandle("startup");
    }
  }, 4000);
  context.subscriptions.push({ dispose: () => clearTimeout(startupTimer) });

  return {
    sync: () => enqueue(() => handleRequest({ requestId: `api-${Date.now()}`, mode: "apply", allowRepeat: true })),
  };
}

function deactivate() {
  log("bridge deactivated");
}

module.exports = { activate, deactivate };
