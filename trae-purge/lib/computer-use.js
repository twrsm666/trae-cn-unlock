import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as paths from "./paths.js";
import { parseJsonc } from "./jsonc.js";
import { BRIDGE_VERSION } from "./bridge.js";

export const DEFAULT_CU_PLUGIN = {
  registry: "trae-remote-official",
  name: "computer-use",
  marketplaceId: "ba7138ba-ba41-43df-b71c-aefa5f2cd724",
  id: "trae-remote-official:computer-use",
};

function readJsonSafe(fp) {
  try {
    const t = fs.readFileSync(fp, "utf8");
    return JSON.parse(t);
  } catch {
    return null;
  }
}

export function userDataDir(env = process.env) {
  if (env.TRAE_CN_USER_DATA) return path.resolve(env.TRAE_CN_USER_DATA);
  // settings.json is <userData>/User/settings.json
  return path.dirname(path.dirname(paths.settingsFile(env)));
}

function readProduct(env) {
  const root = paths.findInstallRoot(env);
  if (!root) return {};
  return readJsonSafe(paths.productJsonFile(root)) || {};
}

export function resolveCuMainAvailable(cuConfig, { isSoloLite = false, isMacintosh = process.platform === "darwin", isLinux = process.platform === "linux" } = {}) {
  if (isLinux) return false;
  const enable = cuConfig?.enable;
  const enableMac = cuConfig?.enableMac;
  if (isSoloLite) return enable !== false;
  return enable === true || (isMacintosh && enableMac === true);
}

function readDynamicComputerUse(env, product) {
  const nameShort = product.nameShort || "Trae CN";
  const dbFile = path.join(userDataDir(env), "Local Storage", "config.db");
  try {
    const buf = fs.readFileSync(dbFile);
    const iv = buf.subarray(0, 16);
    const body = buf.subarray(16);
    const key = Buffer.from(crypto.createHash("md5").update(nameShort).digest("hex"), "utf8");
    const dec = crypto.createDecipheriv("aes-256-cbc", key, iv);
    const plain = Buffer.concat([dec.update(body), dec.final()]).toString("utf8");
    const json = JSON.parse(plain);
    if (json && json.iCubeApp) {
      return {
        config: json.iCubeApp.computerUse || {},
        source: "dynamic-config-cache",
        mtime: fs.statSync(dbFile).mtime.toISOString(),
      };
    }
  } catch {
    /* fallback to product default */
  }
  return {
    config: product.iCubeApp?.computerUse || {},
    source: "product-default",
    mtime: "",
  };
}

function listInstalledEntries(env) {
  const json = readJsonSafe(path.join(paths.dataDir(env), "installed-plugins.json"));
  if (!json) return [];
  const data = json.data && typeof json.data === "object" ? json.data : json;
  const out = [];
  if (Array.isArray(data.global_plugins)) out.push(...data.global_plugins);
  if (Array.isArray(data)) out.push(...data);
  for (const m of Array.isArray(data.marketplaces) ? data.marketplaces : []) {
    const list = Array.isArray(m?.plugins) ? m.plugins : Object.values(m?.plugins || {});
    out.push(...list);
  }
  return out.filter((x) => x && typeof x === "object");
}

function matchesCuEntry(e, spec) {
  const id = `${spec.registry}:${spec.name}`;
  if (e.plugin_id === id || e.id === id || e.id === spec.marketplaceId || e.marketplace_plugin_id === spec.marketplaceId) return true;
  if (e.registry === spec.registry && (e.origin_plugin_name === spec.name || e.name === spec.name || e.name === id)) return true;
  return false;
}

export function isCuPluginInstalledOffline(env = process.env, cuConfig = {}) {
  const spec = {
    registry: cuConfig?.plugin?.registry || DEFAULT_CU_PLUGIN.registry,
    name: cuConfig?.plugin?.name || DEFAULT_CU_PLUGIN.name,
    marketplaceId: cuConfig?.plugin?.marketplaceId || DEFAULT_CU_PLUGIN.marketplaceId,
  };
  const entry = listInstalledEntries(env).find((e) => matchesCuEntry(e, spec));
  if (!entry) return false;
  const srcPath = entry.source && typeof entry.source.path === "string" ? entry.source.path : "";
  if (srcPath) {
    try {
      if (fs.existsSync(srcPath)) return true;
    } catch {
      /* ignore */
    }
  }
  const fallbackDir = path.join(paths.dataDir(env), "plugins", spec.registry, spec.name);
  return fs.existsSync(fallbackDir);
}

function readPluginEnabledFromConfig(env, spec) {
  const json = readJsonSafe(path.join(paths.dataDir(env), "plugin-config.json"));
  const plugins = json && json.plugins && typeof json.plugins === "object" ? json.plugins : {};
  const candidates = [spec.id, `${spec.registry}:${spec.name}`, spec.name, spec.marketplaceId].filter(Boolean);
  let entry;
  for (const k of candidates) {
    if (Object.prototype.hasOwnProperty.call(plugins, k)) {
      entry = plugins[k];
      break;
    }
  }
  if (!entry || typeof entry !== "object") return true;
  if (entry.enabled === false || entry.user_enabled === false) return false;
  if (entry.global && typeof entry.global === "object" && entry.global.enabled === false) return false;
  return true;
}

function readSettingsRaw(env) {
  try {
    return parseJsonc(fs.readFileSync(paths.settingsFile(env), "utf8"), {}) || {};
  } catch {
    return {};
  }
}

export function readComputerUseOffline(env = process.env) {
  const product = readProduct(env);
  const cu = readDynamicComputerUse(env, product);
  const spec = {
    registry: cu.config?.plugin?.registry || DEFAULT_CU_PLUGIN.registry,
    name: cu.config?.plugin?.name || DEFAULT_CU_PLUGIN.name,
    marketplaceId: cu.config?.plugin?.marketplaceId || DEFAULT_CU_PLUGIN.marketplaceId,
  };
  const isSoloLite = String(product.urlProtocol || "").toLowerCase().startsWith("solo");
  const mainAvailable = resolveCuMainAvailable(cu.config, { isSoloLite });
  const pluginInstalled = isCuPluginInstalledOffline(env, cu.config);
  const pluginEnabled = pluginInstalled && readPluginEnabledFromConfig(env, spec);
  const settings = readSettingsRaw(env);
  const appApprovalMode = settings["AI.ide.computerUse.appApprovalMode"] ?? "need_approval";
  const effectiveEnabled = Boolean(mainAvailable && pluginInstalled && pluginEnabled);

  return {
    source: "offline",
    hostMode: isSoloLite ? "soloLite" : "ide",
    dynamicConfigSource: cu.source,
    dynamicConfigMtime: cu.mtime,
    dynamicEnable: cu.config?.enable,
    dynamicEnableMac: cu.config?.enableMac,
    mainAvailable: Boolean(mainAvailable),
    pluginInstalled: Boolean(pluginInstalled),
    pluginEnabled: Boolean(pluginEnabled),
    effectiveEnabled,
    appApprovalMode,
    fullAccessEnabled: Boolean(effectiveEnabled && appApprovalMode === "full_access"),
    pluginId: `${spec.registry}:${spec.name}`,
    legacyIdeEnabled: settings["AI.ide.computerUse.enable"],
    legacySoloEnabled: settings["AI.soloLite.computerUse.enable"],
  };
}

export function readComputerUse(env = process.env, bridgeStatus = null) {
  const offline = readComputerUseOffline(env);
  const live = bridgeStatus && bridgeStatus.mode === "apply" && bridgeStatus.computerUse;
  const checkedAtMs = live && live.checkedAt ? Date.parse(live.checkedAt) : NaN;
  const fresh =
    bridgeStatus &&
    bridgeStatus.bridgeVersion === BRIDGE_VERSION &&
    live &&
    typeof live.effectiveEnabled === "boolean" &&
    Number.isFinite(checkedAtMs) &&
    Math.abs(Date.now() - checkedAtMs) < 60_000;
  if (fresh) {
    return {
      ...offline,
      ...live,
      source: "bridge-live",
      appApprovalMode: live.appApprovalMode ?? offline.appApprovalMode,
      fullAccessEnabled: Boolean((live.effectiveEnabled ?? offline.effectiveEnabled) && (live.appApprovalMode ?? offline.appApprovalMode) === "full_access"),
      legacyIdeEnabled: offline.legacyIdeEnabled,
      legacySoloEnabled: offline.legacySoloEnabled,
    };
  }
  return offline;
}

export function computerUseDetailText(cu) {
  return [
    `source=${cu.source}`,
    `mainAvailable=${cu.mainAvailable} (iCubeApp.computerUse.enable=${String(cu.dynamicEnable)})`,
    `pluginInstalled=${cu.pluginInstalled}`,
    `pluginEnabled=${cu.pluginEnabled}`,
    `appApprovalMode=${String(cu.appApprovalMode)}`,
    `effectiveEnabled=${cu.effectiveEnabled}`,
  ].join(", ");
}
