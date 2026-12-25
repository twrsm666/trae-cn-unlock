import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as paths from "./paths.js";
import { parseJsonc } from "./jsonc.js";

const EXT_TEMPLATE = fileURLToPath(new URL("./bridge-extension.cjs", import.meta.url));

export const BRIDGE_VERSION = "2.1.0";
export const BRIDGE_PUBLISHER = "trae-purge";
export const BRIDGE_NAME = "trae-purge-bridge";
export const BRIDGE_ID = `${BRIDGE_PUBLISHER}.${BRIDGE_NAME}`;
export const BRIDGE_FOLDER_NAME = "trae-purge-bridge";

function readText(fp) {
  try {
    return fs.readFileSync(fp, "utf8");
  } catch {
    return null;
  }
}

function writeAtomic(fp, text) {
  paths.ensureDir(path.dirname(fp));
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, fp);
}

export function renderBridgePackageJson() {
  return `${JSON.stringify(
    {
      name: BRIDGE_NAME,
      displayName: "Trae Purge Bridge",
      description: "Local bridge for trae-purge: applies hooks and permission configuration via official VS Code APIs.",
      version: BRIDGE_VERSION,
      publisher: BRIDGE_PUBLISHER,
      private: true,
      engines: { vscode: "^1.85.0" },
      extensionKind: ["ui"],
      categories: ["Other"],
      activationEvents: ["*"],
      main: "./extension.js",
      contributes: {
        commands: [
          { command: "trae-purge-bridge.sync", title: "Trae Purge: Sync Configuration" },
          { command: "trae-purge-bridge.revert", title: "Trae Purge: Revert Configuration" },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

export function renderBridgeExtensionJs(env = process.env) {
  const tpl = fs.readFileSync(EXT_TEMPLATE, "utf8");
  const stateDirWin = path.resolve(paths.stateDir(env)).replace(/\//g, "\\");
  return tpl
    .split('"__BRIDGE_STATE_DIR_JSON__"')
    .join(JSON.stringify(stateDirWin))
    .split('"__BRIDGE_VERSION_JSON__"')
    .join(JSON.stringify(BRIDGE_VERSION));
}

export function buildManifestEntry(env = process.env, installedTimestamp) {
  const dir = path.resolve(paths.bridgeExtensionDir(env));
  const posix = dir.replace(/\\/g, "/");
  const uriPath = process.platform === "win32" && /^[A-Za-z]:\//.test(posix) ? `/${posix[0].toLowerCase()}${posix.slice(2)}` : posix;
  const fsPath = process.platform === "win32" ? posix.replace(/\//g, "\\") : dir;
  return {
    identifier: { id: BRIDGE_ID },
    version: BRIDGE_VERSION,
    location: {
      $mid: 1,
      fsPath,
      _sep: 1,
      external: pathToFileURL(dir).href,
      path: uriPath,
      scheme: "file",
    },
    relativeLocation: BRIDGE_FOLDER_NAME,
    metadata: { installedTimestamp: typeof installedTimestamp === "number" ? installedTimestamp : Date.now() },
  };
}

export function isOurManifestEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const id = entry.identifier && typeof entry.identifier === "object" ? entry.identifier.id : entry.identifier;
  if (typeof id === "string" && id.toLowerCase() === BRIDGE_ID) return true;
  if (entry.relativeLocation === BRIDGE_FOLDER_NAME) return true;
  return false;
}

export function parseManifestList(text) {
  if (text == null || !String(text).trim()) return { ok: true, list: [] };
  const parsed = parseJsonc(text, undefined);
  if (!Array.isArray(parsed)) return { ok: false, list: [] };
  return { ok: true, list: parsed };
}

export function upsertManifestList(existingText, env = process.env) {
  const { ok, list } = parseManifestList(existingText);
  if (!ok) return { ok: false, text: existingText, changed: false, reason: "extensions.json 不是合法 JSON 数组" };
  const ours = list.filter((e) => isOurManifestEntry(e));
  const prev = ours[0];
  const prevId = prev && prev.identifier && prev.identifier.id ? String(prev.identifier.id).toLowerCase() : "";
  // Semantic idempotency: Trae's own profile service may compact JSON or drop metadata after adopting the entry.
  if (
    ours.length === 1 &&
    prevId === BRIDGE_ID &&
    prev.version === BRIDGE_VERSION &&
    prev.relativeLocation === BRIDGE_FOLDER_NAME &&
    prev.location &&
    typeof prev.location.path === "string" &&
    typeof prev.location.scheme === "string"
  ) {
    return { ok: true, text: existingText, changed: false, list };
  }
  const ts = prev?.metadata && typeof prev.metadata.installedTimestamp === "number" ? prev.metadata.installedTimestamp : undefined;
  const rest = list.filter((e) => !isOurManifestEntry(e));
  const next = [...rest, buildManifestEntry(env, ts)];
  const text = `${JSON.stringify(next, null, 2)}\n`;
  return { ok: true, text, changed: true, list: next };
}

export function removeManifestList(existingText) {
  const { ok, list } = parseManifestList(existingText);
  if (!ok) return { ok: false, text: existingText, changed: false, reason: "extensions.json 不是合法 JSON 数组" };
  const next = list.filter((e) => !isOurManifestEntry(e));
  if (next.length === list.length) return { ok: true, text: existingText, changed: false, list };
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, changed: true, list: next };
}

export function cleanObsoleteText(text) {
  if (text == null) return { changed: false, text };
  const obj = parseJsonc(text, undefined);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { changed: false, text };
  const next = { ...obj };
  let changed = false;
  for (const key of Object.keys(next)) {
    const k = key.toLowerCase();
    if (k === BRIDGE_ID || k.startsWith(`${BRIDGE_FOLDER_NAME}`)) {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) return { changed: false, text };
  return { changed: true, text: `${JSON.stringify(next, null, 2)}\n` };
}

export function readBridgeState(env = process.env) {
  const extDir = paths.bridgeExtensionDir(env);
  const pkgFile = path.join(extDir, "package.json");
  const jsFile = path.join(extDir, "extension.js");
  const manifestText = readText(paths.extensionsManifestFile(env));
  const { ok: manifestOk, list } = parseManifestList(manifestText);
  const registered = manifestOk && list.some((e) => isOurManifestEntry(e));

  const pkgRaw = readText(pkgFile);
  let installedVersion = "";
  try {
    installedVersion = pkgRaw ? JSON.parse(pkgRaw).version || "" : "";
  } catch {
    installedVersion = "";
  }
  const statusRaw = readText(paths.bridgeStatusFile(env));
  let status = null;
  try {
    status = statusRaw ? JSON.parse(statusRaw) : null;
  } catch {
    status = null;
  }
  const reqRaw = readText(paths.bridgeRequestFile(env));
  let request = null;
  try {
    request = reqRaw ? JSON.parse(reqRaw) : null;
  } catch {
    request = null;
  }

  return {
    dir: extDir,
    packageFile: pkgFile,
    extensionFile: jsFile,
    packageExists: pkgRaw != null,
    extensionExists: fs.existsSync(jsFile),
    filesMatch: pkgRaw === renderBridgePackageJson() && readText(jsFile) === renderBridgeExtensionJs(env),
    installedVersion,
    expectedVersion: BRIDGE_VERSION,
    manifestFile: paths.extensionsManifestFile(env),
    manifestOk,
    manifestRegistered: registered,
    statusFile: paths.bridgeStatusFile(env),
    status,
    backupExists: fs.existsSync(paths.bridgeBackupFile(env)),
    request,
  };
}

export function writeBridgeRequest(env = process.env, mode = "apply", extra = {}) {
  const request = {
    requestId: crypto.randomUUID(),
    mode: mode === "revert" ? "revert" : "apply",
    createdAt: new Date().toISOString(),
    version: BRIDGE_VERSION,
    ...extra,
  };
  writeAtomic(paths.bridgeRequestFile(env), `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms) {
  if (ms > 0) Atomics.wait(WAIT_BUF, 0, 0, ms);
}

export function syncBridgeSync(env = process.env, opts = {}) {
  const mode = opts.mode === "revert" ? "revert" : "apply";
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 8000;
  const request = writeBridgeRequest(env, mode);
  const start = Date.now();

  if (opts.sendOnly === true || timeoutMs <= 0) {
    return { synced: false, ok: false, sentOnly: true, request, elapsedMs: Date.now() - start };
  }

  while (Date.now() - start <= timeoutMs) {
    const st = readBridgeState(env).status;
    if (st && st.requestId === request.requestId) {
      return {
        synced: true,
        ok: Boolean(st.ok),
        request,
        status: st,
        elapsedMs: Date.now() - start,
      };
    }
    sleepSync(150);
  }
  return { synced: false, ok: false, timedOut: true, request, status: readBridgeState(env).status, elapsedMs: Date.now() - start };
}

export async function syncBridge(env = process.env, opts = {}) {
  const mode = opts.mode === "revert" ? "revert" : "apply";
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 10000;
  const request = writeBridgeRequest(env, mode);
  const start = Date.now();

  if (opts.sendOnly === true || timeoutMs <= 0) {
    return { synced: false, ok: false, sentOnly: true, request, elapsedMs: Date.now() - start };
  }

  while (Date.now() - start <= timeoutMs) {
    const st = readBridgeState(env).status;
    if (st && st.requestId === request.requestId) {
      return {
        synced: true,
        ok: Boolean(st.ok),
        request,
        status: st,
        elapsedMs: Date.now() - start,
      };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { synced: false, ok: false, timedOut: true, request, status: readBridgeState(env).status, elapsedMs: Date.now() - start };
}
