import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

export const PRODUCT = {
  name: "Trae CN",
  dataFolder: ".trae-cn",
  exe: "Trae CN.exe",
  settingsDir: "Trae CN",
};

export function home(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function dataDir(env = process.env) {
  const explicit = env.TRAE_CN_DATA || env.TRAE_CN_HOME || env.TRAE_DATA;
  if (explicit) return path.resolve(explicit);
  return path.join(home(env), PRODUCT.dataFolder);
}

export function userRulesDir(env = process.env) {
  return path.join(dataDir(env), "user_rules");
}

export function userRuleFile(env = process.env) {
  return path.join(userRulesDir(env), "trae-purge.md");
}

export function legacyUserRulesFile(env = process.env) {
  return path.join(dataDir(env), "user_rules.md");
}

export function stateDir(env = process.env) {
  return path.join(dataDir(env), "trae-purge");
}

export function journalFile(env = process.env) {
  return path.join(stateDir(env), "journal.json");
}

export function backupRoot(env = process.env) {
  return path.join(stateDir(env), "backups");
}

export function skillDir(env = process.env) {
  return path.join(dataDir(env), "skills", "trae-purge");
}

export function permissionFile(env = process.env) {
  return path.join(dataDir(env), "permission", "global.json");
}

export function hooksFile(env = process.env) {
  return path.join(dataDir(env), "hooks.json");
}

export function hookScriptFile(env = process.env) {
  return path.join(stateDir(env), "hook.mjs");
}

export function hookWrapperFile(env = process.env) {
  return path.join(stateDir(env), "hook.cmd");
}

export function hookNodeFile(env = process.env) {
  return path.join(stateDir(env), process.platform === "win32" ? "node.exe" : "node");
}

export function hookConfigFile(env = process.env) {
  return path.join(stateDir(env), "hook-config.json");
}

export function hookLogFile(env = process.env) {
  return path.join(stateDir(env), "hook.log");
}

export function bridgeDir(env = process.env) {
  return stateDir(env);
}

export function bridgeRequestFile(env = process.env) {
  return path.join(stateDir(env), "bridge-request.json");
}

export function bridgeStatusFile(env = process.env) {
  return path.join(stateDir(env), "bridge-status.json");
}

export function bridgeBackupFile(env = process.env) {
  return path.join(stateDir(env), "bridge-backup.json");
}

export function bridgeLogFile(env = process.env) {
  return path.join(stateDir(env), "bridge.log");
}

export function extensionsDir(env = process.env) {
  return path.join(dataDir(env), "extensions");
}

export function bridgeExtensionDir(env = process.env) {
  return path.join(extensionsDir(env), "trae-purge-bridge");
}

export function extensionsManifestFile(env = process.env) {
  return path.join(extensionsDir(env), "extensions.json");
}

export function obsoleteFile(env = process.env) {
  return path.join(extensionsDir(env), ".obsolete");
}

export function settingsFile(env = process.env) {
  const appdata = env.APPDATA || path.join(home(env), "AppData", "Roaming");
  return path.join(appdata, PRODUCT.settingsDir, "User", "settings.json");
}

export function projectRulesDir(project) {
  return path.join(path.resolve(project), ".trae", "rules");
}

export function projectRuleFile(project) {
  return path.join(projectRulesDir(project), "trae-purge.md");
}

export function installRoots(env = process.env) {
  const local = env.LOCALAPPDATA || path.join(home(env), "AppData", "Local");
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  return [
    path.join(local, "Programs", PRODUCT.name),
    path.join(pf, PRODUCT.name),
    path.join(pf86, PRODUCT.name),
    "D:\\Trae CN",
    "E:\\Trae CN",
  ];
}

export function findInstallRoot(env = process.env) {
  const explicit = env.TRAE_CN_INSTALL;
  if (explicit) {
    try {
      if (fs.existsSync(path.join(explicit, "resources", "app", "product.json"))) return path.resolve(explicit);
    } catch {
      /* next */
    }
  }
  for (const dir of installRoots(env)) {
    try {
      if (fs.existsSync(path.join(dir, PRODUCT.exe))) return dir;
      if (fs.existsSync(path.join(dir, "resources", "app", "product.json"))) return dir;
    } catch {
      /* next */
    }
  }
  return "";
}

export function appDir(root) {
  return path.join(root, "resources", "app");
}

export function workbenchBundleFile(root) {
  return path.join(appDir(root), "out", "vs", "workbench", "workbench.desktop.main.js");
}

export function harnessDllFile(root) {
  return path.join(appDir(root), "modules", "ai-agent", "harness.dll");
}

export function toolhostDllFile(root) {
  return path.join(appDir(root), "modules", "ai-agent", "toolhost.dll");
}

export function productJsonFile(root) {
  return path.join(appDir(root), "product.json");
}

export function findNodeExecutable(env = process.env) {
  const candidates = [];
  if (env.TRAE_PURGE_NODE) candidates.push(env.TRAE_PURGE_NODE);
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  candidates.push(path.join(pf, "nodejs", "node.exe"));
  candidates.push(path.join(pf86, "nodejs", "node.exe"));
  if (process.execPath && /node(\.exe)?$/i.test(process.execPath)) candidates.push(process.execPath);
  const pathEnv = env.PATH || env.Path || "";
  for (const entry of pathEnv.split(path.delimiter)) {
    if (!entry) continue;
    candidates.push(path.join(entry, process.platform === "win32" ? "node.exe" : "node"));
  }
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      /* next */
    }
  }
  return process.execPath;
}

export function traeProcessInfo() {
  if (process.platform !== "win32") return { running: false, count: 0, known: false };
  try {
    const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${PRODUCT.exe}`, "/NH", "/FO", "CSV"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    const matches = out.match(/"Trae CN\.exe"/gi) || [];
    return { running: matches.length > 0, count: matches.length, known: true };
  } catch {
    return { running: false, count: 0, known: false };
  }
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}
