# -*- coding: utf-8 -*-
"""Local file-based RPC helper for trae-probe-bridge extension."""
import json, os, time, uuid

BASE = os.path.dirname(os.path.abspath(__file__))
REQ_DIR = os.path.join(BASE, "req")
OUT_DIR = os.path.join(BASE, "out")
os.makedirs(REQ_DIR, exist_ok=True)
os.makedirs(OUT_DIR, exist_ok=True)


def call(cmd, args=None, timeout_ms=180000, wait_extra=15, req_id=None):
    rid = req_id or (f"r_{int(time.time()*1000)}_{uuid.uuid4().hex[:8]}")
    payload = {"id": rid, "cmd": cmd, "args": args or [], "timeoutMs": timeout_ms}
    rf = os.path.join(REQ_DIR, rid + ".json")
    tmp = rf + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, rf)
    of = os.path.join(OUT_DIR, rid + ".json")
    deadline = time.time() + timeout_ms / 1000.0 + wait_extra
    while time.time() < deadline:
        if os.path.exists(of):
            with open(of, "r", encoding="utf-8") as f:
                return json.load(f)
        time.sleep(0.2)
    return {"id": rid, "ok": False, "error": f"bridge_rpc wait timeout ({timeout_ms}ms)"}


def eval_js(code, timeout_ms=180000, wait_extra=15, req_id=None):
    return call("__eval_async", [code], timeout_ms=timeout_ms, wait_extra=wait_extra, req_id=req_id)
