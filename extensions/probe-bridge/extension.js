const vscode = require("vscode");
const fs = require("fs");
const path = require("path");

const BASE = "C:\\Users\\<USER>\\Documents\\Trae-CN\\default\\probe_bridge";
const REQ_DIR = path.join(BASE, "req");
const OUT_DIR = path.join(BASE, "out");
const LOG_FILE = path.join(BASE, "bridge.log");

function ensure(d) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} }
function log(msg) {
  try {
    ensure(BASE);
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch (e) {}
}
function writeJsonAtomic(fp, obj) {
  ensure(path.dirname(fp));
  const tmp = fp + ".tmp-" + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, fp);
}

const ALLOW_PREFIXES = ["icube.", "wx.bridge.", "workbench.action.chat.", "multimodal.", "lite."];

async function handleFile(fp) {
  const name = path.basename(fp);
  const proc = fp + ".processing";
  try {
    fs.renameSync(fp, proc);
  } catch (e) { return; }
  let req = null;
  try {
    req = JSON.parse(fs.readFileSync(proc, "utf8"));
  } catch (e) {
    try { fs.unlinkSync(proc); } catch (_) {}
    return;
  }
  const id = req.id || name.replace(/\.json$/, "");
  const outFp = path.join(OUT_DIR, id + ".json");
  const t0 = Date.now();
  try {
    const cmd = String(req.cmd || "");
    if (cmd !== "__eval_async" && !ALLOW_PREFIXES.some(p => cmd.startsWith(p))) {
      throw new Error("Command not in allowlist: " + cmd);
    }
    const timeoutMs = Math.min(Number(req.timeoutMs || 120000), 600000);
    let task;
    if (cmd === "__eval_async") {
      // Execute a local test script body passed as args[0]; has access to vscode and require
      const fn = new Function("vscode", "require", "args", "fs", "path", "return (async () => {\n" + String((req.args || [])[0] || "") + "\n})();");
      task = fn(vscode, require, req.args || [], fs, path);
    } else {
      task = vscode.commands.executeCommand(cmd, ...(Array.isArray(req.args) ? req.args : []));
    }
    let timer = null;
    const to = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout after " + timeoutMs + "ms")), timeoutMs); });
    let result;
    try {
      result = await Promise.race([Promise.resolve(task), to]);
    } finally {
      clearTimeout(timer);
    }
    writeJsonAtomic(outFp, { id, ok: true, ms: Date.now() - t0, result: result === undefined ? null : result });
    log(`OK ${id} cmd=${cmd} ms=${Date.now() - t0}`);
  } catch (e) {
    let errStr = String(e && (e.stack || e.message) || e);
    writeJsonAtomic(outFp, { id, ok: false, ms: Date.now() - t0, error: errStr.slice(0, 4000) });
    log(`ERR ${id} cmd=${req && req.cmd} err=${errStr.slice(0, 200)}`);
  } finally {
    try { fs.unlinkSync(proc); } catch (_) {}
  }
}

let busy = false;
function poll() {
  if (busy) return;
  busy = true;
  try {
    ensure(REQ_DIR);
    ensure(OUT_DIR);
    const files = fs.readdirSync(REQ_DIR).filter(f => f.endsWith(".json") && !f.startsWith("_")).sort();
    for (const f of files) {
      handleFile(path.join(REQ_DIR, f)); // runs async concurrently per file; requests can opt into serial via lock
    }
  } catch (e) {
    log("poll error: " + String(e));
  } finally {
    busy = false;
  }
}

function activate() {
  ensure(REQ_DIR);
  ensure(OUT_DIR);
  writeJsonAtomic(path.join(OUT_DIR, "_alive.json"), { alive: true, ts: new Date().toISOString(), version: "1.0.0" });
  log("trae-probe-bridge activated");
  const iv = setInterval(poll, 500);
  return { dispose() { clearInterval(iv); } };
}

function deactivate() {}

module.exports = { activate, deactivate };
