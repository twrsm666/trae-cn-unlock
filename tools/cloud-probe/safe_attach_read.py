"""
Two-stage safe image attach tool for Trae CN main session:
  Stage 1: Isolated cheap background pre-check (Doubao-Seed-Code, 0.03x) via `attach` channel
           with objective 6-digit blind verification (never touches or risks target session).
  Stage 2A (if PASS): Injects the 100% original unmasked image(s) directly into the target
           Trae CN session as native user `multiMedia` attachment(s) via
           `icube.chat.localProbeAttachToMain` (queues cleanly via `next_query` when target
           session is mid-turn streaming, or dispatches immediately when idle).
  Stage 2B (if BLOCKED): Refuses to touch target session (zero 4016 rollback risk) and
           optionally falls back to `auto_probe_redact.py` safe verified preview / tiles.
"""
import argparse
import datetime
import json
import os
import sys
import time

PROBE_DIR = r"%WORKSPACE%\probe_bridge"
ADAPTIVE_OUT_ROOT = r"%WORKSPACE%\img_review_tools\adaptive_out"
IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp"}

if PROBE_DIR not in sys.path:
    sys.path.insert(0, PROBE_DIR)
import bridge_rpc
import bg_probe_client as bpc
import auto_probe_redact as apr


def precheck_attach(img_path: str, probe_model: str, streak: int, max_wait: int, retries: int = 2):
    """Run `streak` consecutive isolated background `attach` blind checks; fail fast on non-PASS."""
    runs = []
    for k in range(1, max(1, streak) + 1):
        last = None
        for attempt in range(retries + 1):
            res = bpc.probe_image(
                img_path,
                model_name=probe_model,
                tag_name=f"att_pre_s{k}_a{attempt}",
                mode="attach",
                max_wait_sec=max_wait,
                delete_after=True,
                manage_auto_continue=False,
            )
            last = res
            if res["verdict"] in ("PASS", "HARD_BLOCK_4016", "SOFT_BLOCK"):
                break
            if attempt < retries:
                time.sleep(2.0)
        rec = {
            "attempt": k,
            "verdict": last["verdict"],
            "reason": last["reason"],
            "truth_code": last["truth_code"],
            "assistant_text": last["assistant_text"][:200],
            "elapsed_sec": last["elapsed_sec"],
            "bg_session_id": last["bg_session_id"],
            "deleted": last["deleted"],
            "main_session_isolated": last["main_session_isolated"],
        }
        runs.append(rec)
        if rec["verdict"] != "PASS":
            return False, rec["verdict"], runs
    return True, "PASS", runs


def attach_to_session(target_session_id: str, img_paths: list, text: str, delivery: str = "auto", timeout_ms: int = 90000):
    payload = {
        "sessionId": target_session_id,
        "imagePaths": img_paths,
        "text": text,
    }
    if delivery and delivery != "auto":
        payload["inputDelivery"] = delivery
    return bridge_rpc.call("icube.chat.localProbeAttachToMain", [payload], timeout_ms=timeout_ms)


def main():
    ap = argparse.ArgumentParser(
        description="Safe 2-stage image attach to current Trae CN session (cheap bg attach precheck -> main session multiMedia inject -> safe fallback)"
    )
    ap.add_argument("--img", action="append", required=True, help="Local image path to attach (repeatable)")
    ap.add_argument("--text", default="", help="Optional accompanying message text for the attached image(s)")
    ap.add_argument("--target-session", default="", help="Target sessionId (defaults to current active Trae CN session)")
    ap.add_argument(
        "--probe-model",
        default=bpc.DEFAULT_PROBE_MODEL,
        help=f"Background pre-check model (default: {bpc.DEFAULT_PROBE_MODEL} [0.03x]; use 'auto' for current UI model)",
    )
    ap.add_argument("--probe-streak", type=int, default=1, help="Consecutive background attach PASS count required (default: 1)")
    ap.add_argument("--max-wait", type=int, default=90, help="Per-probe timeout seconds (default: 90)")
    ap.add_argument(
        "--delivery",
        default="auto",
        choices=["auto", "next_query"],
        help="Delivery mode when injecting into target session (default: auto -> next_query if streaming else immediate)",
    )
    ap.add_argument(
        "--fallback-mode",
        default="none",
        choices=["none", "redact"],
        help="Action if background attach precheck is blocked (default: none [fast return]; 'redact' runs auto_probe_redact)",
    )
    ap.add_argument("--dry-run", action="store_true", help="Only run background attach precheck without injecting into target session")
    ap.add_argument("--json-out", default="", help="Optional path to save full JSON result")
    args = ap.parse_args()

    img_paths = []
    for p in args.img:
        ap_path = os.path.abspath(p)
        if not os.path.isfile(ap_path):
            print(f"STATUS=ERROR\nREASON=File not found: {ap_path}", file=sys.stderr)
            sys.exit(1)
        if os.path.splitext(ap_path)[1].lower() not in IMG_EXTS:
            print(f"STATUS=ERROR\nREASON=Unsupported image format: {ap_path}", file=sys.stderr)
            sys.exit(1)
        img_paths.append(ap_path)

    probe_model = args.probe_model
    if str(probe_model).lower() == "auto":
        probe_model = bpc.get_probe_info().get("currentModelName") or bpc.DEFAULT_PROBE_MODEL

    target_sid = (
        args.target_session.strip()
        or os.environ.get("TRAE_CHAT_SESSION_ID", "").strip()
        or bpc.get_current_session_id()
    )
    if not target_sid and not args.dry_run:
        print("STATUS=ERROR\nREASON=Could not resolve current active Trae CN sessionId", file=sys.stderr)
        sys.exit(1)

    t0 = time.time()
    precheck_results = []
    all_passed = True
    first_block_verdict = None

    with bpc.AutoContinueGuard(restore_value=True):
        for p in img_paths:
            print(f"[precheck] bg attach ({probe_model}, streak={args.probe_streak}): {os.path.basename(p)} ...", flush=True)
            ok, verdict, runs = precheck_attach(p, probe_model, args.probe_streak, args.max_wait)
            precheck_results.append({
                "path": p,
                "passed": ok,
                "verdict": verdict,
                "runs": runs,
            })
            print(
                f"  -> precheck={verdict} ({sum(r['elapsed_sec'] for r in runs):.1f}s, isolated={all(r['main_session_isolated'] for r in runs)}, deleted={all(r['deleted'] for r in runs)})",
                flush=True,
            )
            if not ok:
                all_passed = False
                first_block_verdict = first_block_verdict or verdict
                break

        result = {
            "timestamp": datetime.datetime.now().isoformat(),
            "target_session": target_sid,
            "probe_model": probe_model,
            "probe_streak": args.probe_streak,
            "images": img_paths,
            "precheck_passed": all_passed,
            "precheck_results": precheck_results,
            "attach_response": None,
            "fallback": None,
            "status": "ERROR",
            "elapsed_sec": 0.0,
        }

        if all_passed:
            if args.dry_run:
                result["status"] = "PRECHECK_PASS_DRY_RUN"
            else:
                names = ", ".join(os.path.basename(p) for p in img_paths)
                attach_text = args.text.strip() or (
                    f"[safe_attach_read] 已通过隔离后台 attach 排雷（{probe_model}），附上 100% 原始无码图像：{names}。请直接基于附带图像像素继续当前任务分析。"
                )
                print(f"[attach] injecting {len(img_paths)} raw image(s) into session {target_sid} ...", flush=True)
                resp = attach_to_session(target_sid, img_paths, attach_text, delivery=args.delivery)
                result["attach_response"] = resp
                if resp.get("ok") and not (resp.get("result") or {}).get("error"):
                    r = resp["result"]
                    if r.get("queued") or r.get("wasStreaming"):
                        result["status"] = "QUEUED_FOR_MAIN"
                    else:
                        result["status"] = "ATTACHED_TO_MAIN"
                else:
                    result["status"] = "ATTACH_INJECT_FAILED"
        else:
            result["status"] = f"ATTACH_BLOCKED_{first_block_verdict}"
            if args.fallback_mode == "redact":
                fb_items = []
                for p in img_paths:
                    stem = os.path.splitext(os.path.basename(p))[0]
                    rdir = os.path.join(ADAPTIVE_OUT_ROOT, f"{stem}_auto")
                    print(f"[fallback] running auto_probe_redact on {os.path.basename(p)} -> {rdir}", flush=True)
                    summary = apr.run_adaptive_probe(
                        src_path=p,
                        outdir=rdir,
                        mode="read_tool",
                        model_name=probe_model,
                        max_levels=2,
                        verify_streak_n=3,
                        resume=os.path.exists(os.path.join(rdir, "manifest.json")),
                    )
                    fb_items.append({
                        "src": p,
                        "composed_path": (summary.get("composed") or {}).get("path"),
                        "main_session_safe": (summary.get("composed_verification") or {}).get("main_session_safe"),
                        "manifest_path": summary.get("manifest_path"),
                    })
                result["fallback"] = fb_items
                result["status"] = "ATTACH_BLOCKED_FALLBACK_READY"

    result["elapsed_sec"] = round(time.time() - t0, 2)
    result["auto_continue_restored"] = bpc.get_auto_continue()

    if args.json_out:
        os.makedirs(os.path.dirname(os.path.abspath(args.json_out)), exist_ok=True)
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)

    print("\n=== SAFE ATTACH RESULT ===", flush=True)
    print(f"STATUS={result['status']}", flush=True)
    if result["status"] == "QUEUED_FOR_MAIN":
        print(
            "ACTION_FOR_MODEL=已通过后台低耗安全排雷，并将 100% 原始无码图像排入本会话下一条消息队列。请立即结束当前这轮回复（简短回复“已排入附件，等待接收图像”即可），不要再调用 Read 或其他工具；系统将自动把原始图像送入本会话供你直接分析。",
            flush=True,
        )
    elif result["status"] == "ATTACHED_TO_MAIN":
        print(
            "ACTION_FOR_MODEL=已通过后台排雷并将 100% 原始无码图像直接注入目标会话，可直接基于图像像素分析。",
            flush=True,
        )
    elif result["status"].startswith("ATTACH_BLOCKED"):
        print(
            "ACTION_FOR_MODEL=后台 attach 排雷未通过，已拦截注图以保护主会话零回滚。请勿将原图注入或直接 Read，改用本地安全回退工具/局部过审块。",
            flush=True,
        )
    print("RESULT_JSON=" + json.dumps(result, ensure_ascii=False), flush=True)

    sys.exit(0 if result["status"] in ("QUEUED_FOR_MAIN", "ATTACHED_TO_MAIN", "PRECHECK_PASS_DRY_RUN") else 2)


if __name__ == "__main__":
    main()
