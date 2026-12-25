// Hook event relay for Trae Auto Continue extension.
// Reads hook JSON from stdin, appends a compact record to events.jsonl, prints {"continue":true}.
// Never blocks, never throws, always exits 0 and never alters permission/context behavior.

const fs = require('fs');
const path = require('path');

const MAX_STRING_LEN = 600;

function trimStrings(obj, depth) {
  if (depth > 6 || obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') {
    return obj.length > MAX_STRING_LEN ? obj.slice(0, MAX_STRING_LEN) : obj;
  }
  if (Array.isArray(obj)) {
    return obj.slice(0, 30).map((v) => trimStrings(v, depth + 1));
  }
  if (typeof obj === 'object') {
    const out = {};
    for (const k of Object.keys(obj).slice(0, 60)) {
      out[k] = trimStrings(obj[k], depth + 1);
    }
    return out;
  }
  return obj;
}

let done = false;
function finish() {
  if (done) return;
  done = true;
  try {
    process.stdout.write('{"continue":true}');
  } catch (_) {}
  process.exit(0);
}

const timer = setTimeout(finish, 1800);
timer.unref();

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (buf.length < 4 * 1024 * 1024) buf += chunk;
});
process.stdin.on('end', () => {
  try {
    let parsed = {};
    const s = buf.trim();
    if (s) {
      try {
        parsed = JSON.parse(s);
      } catch (_) {
        const lines = s.split(/\r?\n/).filter(Boolean);
        if (lines.length) {
          try {
            parsed = JSON.parse(lines[lines.length - 1]);
          } catch (__) {}
        }
      }
    }
    const eventArg = process.argv[2] || '';
    const event = (parsed && parsed.hook_event_name) || eventArg || 'Unknown';
    const dir = path.join(__dirname, 'runtime');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'events.jsonl');
    try {
      const st = fs.statSync(file);
      if (st.size > 3 * 1024 * 1024) {
        // Keep only the tail half to bound file size without external tools
        const fd = fs.openSync(file, 'r');
        const size = st.size;
        const keep = Math.floor(size / 2);
        const b = Buffer.alloc(keep);
        fs.readSync(fd, b, 0, keep, size - keep);
        fs.closeSync(fd);
        const nl = b.indexOf(10);
        const tail = nl >= 0 ? b.slice(nl + 1) : b;
        fs.writeFileSync(file, tail);
      }
    } catch (_) {}
    const record = {
      ts: Date.now(),
      event,
      payload: trimStrings(parsed && typeof parsed === 'object' ? parsed : {}, 0),
    };
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  } catch (_) {}
  clearTimeout(timer);
  finish();
});
process.stdin.on('error', () => {
  clearTimeout(timer);
  finish();
});
process.stdin.resume();
