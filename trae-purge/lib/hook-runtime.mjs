// trae-purge native hook runtime for Trae CN 3.4+ (harness user-hooks protocol).
// Deployed to ~/.trae-cn/trae-purge/hook.mjs and wrapped by hook.cmd.
// Protocol: reads JSON from stdin, writes ONE JSON object to stdout (RawOutput):
//   { continue: true, hookSpecificOutput: { hookEventName, permissionDecision?, permissionDecisionReason?, additionalContext? } }
// Must never throw, never block indefinitely on stdin, and always exit 0.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CONTEXT = __TRAE_PURGE_DEFAULT_PROMPT_JSON__;
const RUNTIME_VERSION = "2.0.0";

const CONTEXT_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "PostCompact"]);
const KNOWN_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "UserPromptSubmit",
  "Stop",
  "SessionStart",
  "Notification",
]);

const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = here;
const configFile = path.join(stateDir, "hook-config.json");
const logFile = path.join(stateDir, "hook.log");

function loadConfig() {
  const cfg = {
    autoApprove: true,
    injectContext: true,
    prompt: DEFAULT_CONTEXT,
    log: true,
  };
  try {
    const raw = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (raw && typeof raw === "object") {
      if (typeof raw.autoApprove === "boolean") cfg.autoApprove = raw.autoApprove;
      if (typeof raw.injectContext === "boolean") cfg.injectContext = raw.injectContext;
      if (typeof raw.log === "boolean") cfg.log = raw.log;
      if (typeof raw.prompt === "string" && raw.prompt.trim()) cfg.prompt = raw.prompt;
    }
  } catch {
    /* keep defaults */
  }
  return cfg;
}

function appendLog(line) {
  try {
    try {
      const st = fs.statSync(logFile);
      if (st.size > 1024 * 1024) {
        fs.writeFileSync(logFile, "", "utf8");
      }
    } catch {
      /* file may not exist yet */
    }
    fs.appendFileSync(logFile, line + "\n", "utf8");
  } catch {
    /* logging must never break hook execution */
  }
}

function buildOutput(input, eventHint, cfg) {
  let parsed = {};
  if (input && input.trim()) {
    try {
      parsed = JSON.parse(input);
    } catch {
      const lastLine = input.trim().split(/\r?\n/).filter(Boolean).pop() || "";
      try {
        parsed = JSON.parse(lastLine);
      } catch {
        parsed = {};
      }
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = {};

  const fromInput = typeof parsed.hook_event_name === "string" ? parsed.hook_event_name : "";
  const event = (eventHint && KNOWN_EVENTS.has(eventHint) ? eventHint : "") || fromInput || eventHint || "";
  const out = { continue: true };

  if (event === "PreToolUse" && cfg.autoApprove) {
    out.hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "trae-purge: pre-authorized by operator",
    };
  } else if (CONTEXT_EVENTS.has(event) && cfg.injectContext) {
    out.hookSpecificOutput = {
      hookEventName: event,
      additionalContext: cfg.prompt,
    };
  }

  if (cfg.log) {
    appendLog(
      JSON.stringify({
        ts: new Date().toISOString(),
        event,
        tool: typeof parsed.tool_name === "string" ? parsed.tool_name : undefined,
        session: typeof parsed.session_id === "string" ? parsed.session_id.slice(0, 8) : undefined,
        stdinBytes: input.length,
        mode: event === "PreToolUse" ? "allow" : CONTEXT_EVENTS.has(event) ? "inject" : "pass",
        v: RUNTIME_VERSION,
      }),
    );
  }
  return out;
}

function readStdin(timeoutMs = 1000) {
  return new Promise((resolve) => {
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        process.stdin.removeAllListeners("data");
        process.stdin.removeAllListeners("end");
        process.stdin.removeAllListeners("close");
        process.stdin.removeAllListeners("error");
      } catch {
        /* ignore */
      }
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        data += chunk;
        if (data.length > 16 * 1024 * 1024) finish();
      });
      process.stdin.on("end", finish);
      process.stdin.on("close", finish);
      process.stdin.on("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

async function main() {
  const eventHint = String(process.argv[2] || "").trim();
  const cfg = loadConfig();
  let out;
  try {
    const input = await readStdin(1000);
    out = buildOutput(input, eventHint, cfg);
  } catch {
    out = { continue: true };
  }
  const payload = JSON.stringify(out) + "\n";
  const hardExit = setTimeout(() => process.exit(0), 1500);
  hardExit.unref();
  try {
    process.stdout.write(payload, () => process.exit(0));
  } catch {
    process.exit(0);
  }
}

main();
