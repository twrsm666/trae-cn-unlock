// Minimal, string-aware JSONC parser: strips // and /* */ comments outside strings
// and removes trailing commas before } or ]. Pure JS, no dependencies.

export function stripJsonc(text) {
  const src = String(text || "");
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
      } else if (ch === '"') {
        inStr = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }

  // Second pass: remove trailing commas outside strings.
  let clean = "";
  let j = 0;
  inStr = false;
  while (j < out.length) {
    const ch = out[j];
    if (inStr) {
      clean += ch;
      if (ch === "\\" && j + 1 < out.length) {
        clean += out[j + 1];
        j += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      j++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      clean += ch;
      j++;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") {
        j++; // skip comma
        continue;
      }
    }
    clean += ch;
    j++;
  }
  return clean;
}

export function parseJsonc(text, fallback = null) {
  if (text == null) return fallback;
  const raw = String(text).trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    /* try jsonc */
  }
  try {
    return JSON.parse(stripJsonc(raw));
  } catch {
    return fallback;
  }
}
