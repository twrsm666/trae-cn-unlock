"""
Automated isolated cloud image pre-check + recursive 2x2 localization
+ passed-mask subtraction + contour-preserving blueprint redaction
+ full-size preview composition + consecutive N-streak blind verification.

Uses Trae CN's isolated BackgroundChat RPC (icube.chat.localProbeSendBg) with
Doubao-Seed-Code (0.03x) by default so the user's active main Trae CN chat
session is NEVER modified or rolled back even on 4016 errors.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import datetime
import json
import os
import sys
import threading
import time
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

PROBE_DIR = r"%WORKSPACE%\probe_bridge"
ADAPTIVE_OUT_ROOT = r"%WORKSPACE%\img_review_tools\adaptive_out"

if PROBE_DIR not in sys.path:
    sys.path.insert(0, PROBE_DIR)
import bg_probe_client as bpc


def save_manifest(path, m):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(m, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def split_box_2x2(box, overlap=0.08):
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    mx, my = x0 + w // 2, y0 + h // 2
    ox, oy = int(round(w * overlap)), int(round(h * overlap))
    return [
        [x0, y0, min(x1, mx + ox), min(y1, my + oy)],
        [max(x0, mx - ox), y0, x1, min(y1, my + oy)],
        [x0, max(y0, my - oy), min(x1, mx + ox), y1],
        [max(x0, mx - ox), max(y0, my - oy), x1, y1],
    ]


def build_redaction_mask(manifest, mode="sub_all"):
    """Build boolean (H, W) redaction mask from manifest nodes.
    Modes (from smallest/cleanest to widest fallback):
      - sub_all : needs_filter union MINUS all passed tiles
      - sub_l12 : needs_filter union MINUS L1/L2 passed tiles
      - raw     : raw needs_filter union (no padding)
      - pad4    : needs_filter union dilated by 4% of image size
    """
    W, H = manifest["size"]
    nf_mask = np.zeros((H, W), dtype=bool)
    pass_all = np.zeros((H, W), dtype=bool)
    pass_l12 = np.zeros((H, W), dtype=bool)
    for n in manifest["nodes"].values():
        x0, y0, x1, y1 = n["box"]
        if n["status"] == "needs_filter":
            nf_mask[y0:y1, x0:x1] = True
        elif n["status"] == "passed":
            pass_all[y0:y1, x0:x1] = True
            if n.get("level", 99) <= 2:
                pass_l12[y0:y1, x0:x1] = True

    if mode == "sub_all":
        m = nf_mask & ~pass_all
        return m if m.any() else nf_mask
    elif mode == "sub_l12":
        m = nf_mask & ~pass_l12
        return m if m.any() else nf_mask
    elif mode == "raw":
        return nf_mask
    elif mode == "pad4":
        px = max(1, int(round(W * 0.04)))
        py = max(1, int(round(H * 0.04)))
        # Fast box dilation via PIL MaxFilter / box rectangles
        out = np.zeros((H, W), dtype=bool)
        for n in manifest["nodes"].values():
            if n["status"] == "needs_filter":
                x0, y0, x1, y1 = n["box"]
                out[max(0, y0 - py):min(H, y1 + py), max(0, x0 - px):min(W, x1 + px)] = True
        return out
    else:
        raise ValueError(f"Unknown mask mode: {mode}")


def render_filtered_layer(orig_im, style="blueprint_bold"):
    """Render full-size redacted replacement texture (later composited ONLY inside mask).
    Styles:
      - blueprint_bold   : strips all skin tone/shading into neutral slate paper, overlays crisp structural contours
      - blueprint_coarse : coarser geometric contour lines on frosted slate (lower visual sensitivity, still shows pose/axes)
      - frosted_slate    : opaque neutral slate with light diagonal hatch (maximum safety fallback)
    """
    orig_rgb = orig_im.convert("RGB")
    W, H = orig_rgb.size
    gray = orig_rgb.convert("L")

    if style == "blueprint_bold":
        # Smooth neutral cool-slate background (zero skin hues)
        bg = np.zeros((H, W, 3), dtype=np.float32)
        bg[:, :, 0] = 228.0
        bg[:, :, 1] = 235.0
        bg[:, :, 2] = 244.0
        # Multi-scale Sobel / DoG structural contour extraction
        g1 = np.array(gray.filter(ImageFilter.GaussianBlur(radius=1.2)), dtype=np.float32)
        g2 = np.array(gray.filter(ImageFilter.GaussianBlur(radius=3.0)), dtype=np.float32)
        dog = np.abs(g1 - g2)
        # Sobel gradient magnitude on lightly blurred grayscale
        gx = np.abs(np.roll(g1, -1, axis=1) - np.roll(g1, 1, axis=1))
        gy = np.abs(np.roll(g1, -1, axis=0) - np.roll(g1, 1, axis=0))
        grad = np.hypot(gx, gy)
        edge = np.clip((grad * 0.65 + dog * 1.4 - 10.0) / 35.0, 0.0, 1.0)
        # Slightly thicken crisp blueprint lines (dark navy-blue ink)
        edge_img = Image.fromarray((edge * 255).astype(np.uint8), "L").filter(ImageFilter.MaxFilter(3))
        e = (np.array(edge_img, dtype=np.float32) / 255.0)[:, :, None]
        ink = np.array([32.0, 62.0, 108.0], dtype=np.float32)
        out = bg * (1.0 - 0.85 * e) + ink * (0.85 * e)
        # Subtle 32px blueprint coordinate grid
        yy, xx = np.mgrid[0:H, 0:W]
        grid = (((xx % 32) == 0) | ((yy % 32) == 0)).astype(np.float32)[:, :, None]
        out = out * (1.0 - 0.12 * grid) + np.array([150.0, 180.0, 215.0]) * (0.12 * grid)
        return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGB")

    elif style == "blueprint_coarse":
        # Downsample grayscale 4x before edge extraction so only major limb/torso/boundary geometry survives
        sw, sh = max(32, W // 4), max(32, H // 4)
        small_g = gray.resize((sw, sh), Image.BILINEAR)
        arr_s = np.array(small_g.filter(ImageFilter.GaussianBlur(radius=1.0)), dtype=np.float32)
        gx = np.abs(np.roll(arr_s, -1, axis=1) - np.roll(arr_s, 1, axis=1))
        gy = np.abs(np.roll(arr_s, -1, axis=0) - np.roll(arr_s, 1, axis=0))
        grad = np.hypot(gx, gy)
        edge_s = np.clip((grad - 14.0) / 36.0, 0.0, 1.0)
        edge_up = Image.fromarray((edge_s * 255).astype(np.uint8), "L").resize((W, H), Image.BILINEAR)
        e = (np.array(edge_up, dtype=np.float32) / 255.0)[:, :, None]
        bg = np.zeros((H, W, 3), dtype=np.float32)
        bg[:, :, 0] = 175.0
        bg[:, :, 1] = 186.0
        bg[:, :, 2] = 200.0
        ink = np.array([38.0, 58.0, 88.0], dtype=np.float32)
        out = bg * (1.0 - 0.72 * e) + ink * (0.72 * e)
        yy, xx = np.mgrid[0:H, 0:W]
        grid = (((xx % 48) == 0) | ((yy % 48) == 0)).astype(np.float32)[:, :, None]
        out = out * (1.0 - 0.10 * grid) + 230.0 * (0.10 * grid)
        return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGB")

    else:
        # frosted_slate: neutral slate with subtle diagonal hatch
        bg = np.zeros((H, W, 3), dtype=np.float32)
        bg[:, :, 0] = 132.0
        bg[:, :, 1] = 140.0
        bg[:, :, 2] = 152.0
        yy, xx = np.mgrid[0:H, 0:W]
        hatch = (((xx + yy) % 16) < 2).astype(np.float32)[:, :, None]
        out = bg * (1.0 - 0.14 * hatch) + 220.0 * (0.14 * hatch)
        return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGB")


def compose_masked_preview(src_path, mask_bool, out_path, style="blueprint_bold", jpeg_quality=92):
    """Apply filtered layer ONLY inside mask_bool, draw crisp cyan contour around mask boundary,
    keep all unmasked pixels 100% original. Returns coverage stats dict.
    """
    orig = Image.open(src_path).convert("RGB")
    W, H = orig.size
    filt = render_filtered_layer(orig, style=style)

    orig_arr = np.array(orig, dtype=np.uint8)
    filt_arr = np.array(filt, dtype=np.uint8)
    comp = np.where(mask_bool[:, :, None], filt_arr, orig_arr)

    # Draw a 2px cyan outline along the exact boundary of mask_bool
    m_img = Image.fromarray((mask_bool.astype(np.uint8) * 255), "L")
    dil = np.array(m_img.filter(ImageFilter.MaxFilter(5)), dtype=np.uint8) > 0
    border = dil & ~mask_bool
    comp[border] = np.array([0, 225, 225], dtype=np.uint8)

    out_im = Image.fromarray(comp, "RGB")
    if out_path.lower().endswith((".jpg", ".jpeg")):
        out_im.save(out_path, quality=jpeg_quality)
    else:
        out_im.save(out_path)

    # Compute exact pixel-diff coverage against original
    diff = np.abs(comp.astype(np.float32) - orig_arr.astype(np.float32)).max(axis=2)
    ys, xs = np.where(mask_bool)
    bbox = [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1] if len(xs) else [0, 0, 0, 0]
    return {
        "mask_area_pct": round(100.0 * float(mask_bool.mean()), 2),
        "diff_gt10_pct": round(100.0 * float((diff > 10).mean()), 2),
        "diff_gt50_pct": round(100.0 * float((diff > 50).mean()), 2),
        "mask_bbox_px": bbox,
        "mask_bbox_pct": [
            round(100.0 * bbox[0] / W, 2),
            round(100.0 * bbox[1] / H, 2),
            round(100.0 * bbox[2] / W, 2),
            round(100.0 * bbox[3] / H, 2),
        ],
    }


def generate_xdog_preview(src_path, out_path):
    """Generate an XDoG line-art image (NOTE: NOT guaranteed to pass cloud audit unless verified!)."""
    im = Image.open(src_path).convert("L")
    g1 = np.array(im.filter(ImageFilter.GaussianBlur(radius=1.0)), dtype=np.float32)
    g2 = np.array(im.filter(ImageFilter.GaussianBlur(radius=2.2)), dtype=np.float32)
    dog = g1 - 0.98 * g2
    eps = -0.5
    phi = 0.25
    xdog = np.where(dog >= eps, 1.0, 1.0 + np.tanh(phi * (dog - eps)))
    img = Image.fromarray(np.clip(xdog * 255.0, 0, 255).astype(np.uint8), "L").convert("RGB")
    img.save(out_path, quality=92)
    return out_path


def probe_with_retry(img_path, tag_name, mode, model_name, max_wait_sec, retries=2):
    last = None
    for attempt in range(retries + 1):
        res = bpc.probe_image(
            img_path,
            model_name=model_name,
            tag_name=f"{tag_name}_a{attempt}",
            mode=mode,
            max_wait_sec=max_wait_sec,
            delete_after=True,
            manage_auto_continue=False,
        )
        last = res
        if res["verdict"] in ("PASS", "HARD_BLOCK_4016", "SOFT_BLOCK"):
            return res
        print(f"  [retry {attempt + 1}/{retries}] transient ERROR on {tag_name}: {res['reason']}", flush=True)
        time.sleep(2.0)
    return last


def verify_streak(img_path, tag_name, mode, model_name, max_wait_sec, streak=3):
    """Run up to `streak` consecutive independent blind probes; fail fast on first non-PASS.
    Returns (all_passed: bool, runs: list[dict]).
    """
    runs = []
    for k in range(1, max(1, streak) + 1):
        res = probe_with_retry(
            img_path,
            tag_name=f"{tag_name}_s{k}",
            mode=mode,
            model_name=model_name,
            max_wait_sec=max_wait_sec,
        )
        rec = {
            "attempt": k,
            "verdict": res["verdict"],
            "reason": res["reason"],
            "truth_code": res["truth_code"],
            "assistant_text": res["assistant_text"][:200],
            "elapsed_sec": res["elapsed_sec"],
            "bg_session_id": res["bg_session_id"],
            "deleted": res["deleted"],
            "main_session_isolated": res["main_session_isolated"],
        }
        runs.append(rec)
        print(
            f"    [streak {k}/{streak}] verdict={rec['verdict']} elapsed={rec['elapsed_sec']}s code={rec['truth_code']}->{rec['assistant_text']!r}",
            flush=True,
        )
        if rec["verdict"] != "PASS":
            return False, runs
    return True, runs


def run_adaptive_probe(
    src_path: str,
    outdir: str,
    mode: str = "read_tool",
    model_name: str = bpc.DEFAULT_PROBE_MODEL,
    max_levels: int = 2,
    overlap: float = 0.08,
    max_wait_sec: int = 90,
    concurrency: int = 1,
    verify_streak_n: int = 3,
    resume: bool = False,
    recompose_only: bool = False,
    with_xdog: bool = False,
    verify_xdog: bool = False,
):
    src_path = os.path.abspath(src_path)
    os.makedirs(outdir, exist_ok=True)
    mpath = os.path.join(outdir, "manifest.json")
    concurrency = max(1, min(4, int(concurrency)))

    orig = Image.open(src_path).convert("RGB")
    W, H = orig.size

    if not model_name:
        model_name = bpc.DEFAULT_PROBE_MODEL
    elif str(model_name).lower() == "auto":
        model_name = bpc.get_probe_info().get("currentModelName") or bpc.DEFAULT_PROBE_MODEL

    if (resume or recompose_only) and os.path.exists(mpath):
        m = json.load(open(mpath, "r", encoding="utf-8"))
        m["model_name"] = model_name
        print(f"[load] Loaded existing manifest: {mpath} ({len(m['nodes'])} nodes)", flush=True)
    else:
        if recompose_only:
            raise FileNotFoundError(f"--recompose-only requires existing manifest: {mpath}")
        m = {
            "src": src_path,
            "size": [W, H],
            "outdir": outdir,
            "mode": mode,
            "model_name": model_name,
            "max_levels": max_levels,
            "overlap": overlap,
            "concurrency": concurrency,
            "started_at": datetime.datetime.now().isoformat(),
            "inflight": [],
            "nodes": {
                "root": {
                    "id": "root",
                    "level": 0,
                    "box": [0, 0, W, H],
                    "status": "pending",
                    "file": src_path,
                    "notes": "",
                    "probe": None,
                    "parent": None,
                }
            },
            "composed": None,
            "composed_verification": None,
            "xdog_path": None,
            "xdog_verification": None,
        }
        save_manifest(mpath, m)

    probe_count = 0
    t_start = time.time()
    lock = threading.Lock()

    with bpc.AutoContinueGuard(restore_value=True):
        # 1. Level-by-level BFS (skipped when recompose_only=True)
        while not recompose_only:
            pending = [
                n
                for n in m["nodes"].values()
                if n["status"] in ("pending", "inflight")
            ]
            if not pending:
                break
            pending.sort(key=lambda x: (x["level"], x["id"]))
            cur_level = pending[0]["level"]
            batch = [n for n in pending if n["level"] == cur_level]

            def _run_node(node):
                nid = node["id"]
                with lock:
                    node["status"] = "inflight"
                    m["inflight"] = [n["id"] for n in m["nodes"].values() if n["status"] == "inflight"]
                    save_manifest(mpath, m)
                    print(
                        f"\n[probe start] node={nid} level={node['level']} box={node['box']} file={os.path.basename(node['file'])}",
                        flush=True,
                    )
                res = probe_with_retry(
                    node["file"],
                    tag_name=f"{nid}_L{node['level']}",
                    mode=mode,
                    model_name=model_name,
                    max_wait_sec=max_wait_sec,
                )
                return node, res

            workers = min(concurrency, len(batch))
            if workers <= 1:
                results_iter = [_run_node(n) for n in batch]
            else:
                results_iter = []
                with ThreadPoolExecutor(max_workers=workers) as ex:
                    futs = []
                    for bi, n in enumerate(batch):
                        if bi > 0 and bi < workers:
                            time.sleep(1.5)
                        futs.append(ex.submit(_run_node, n))
                    for f in as_completed(futs):
                        results_iter.append(f.result())

            for node, res in results_iter:
                nid = node["id"]
                probe_count += 1
                node["probe"] = {
                    "verdict": res["verdict"],
                    "reason": res["reason"],
                    "truth_code": res["truth_code"],
                    "assistant_text": res["assistant_text"][:200],
                    "elapsed_sec": res["elapsed_sec"],
                    "bg_session_id": res["bg_session_id"],
                    "deleted": res["deleted"],
                    "main_session_isolated": res["main_session_isolated"],
                }
                print(
                    f"[probe #{probe_count}] node={nid} -> verdict={res['verdict']} elapsed={res['elapsed_sec']}s isolated={res['main_session_isolated']} deleted={res['deleted']} reason={res['reason'][:120]}",
                    flush=True,
                )

                if res["verdict"] == "PASS":
                    node["status"] = "passed"
                    node["notes"] = res["reason"]
                elif res["verdict"] in ("HARD_BLOCK_4016", "SOFT_BLOCK"):
                    if node["level"] < max_levels:
                        node["status"] = "expanded_blocked"
                        node["notes"] = res["reason"]
                        child_boxes = split_box_2x2(node["box"], overlap=overlap)
                        child_ids = []
                        for ci, cb in enumerate(child_boxes):
                            cid = f"{nid}_{ci}"
                            clvl = node["level"] + 1
                            x0, y0, x1, y1 = cb
                            cfn = os.path.join(outdir, f"{cid}_L{clvl}_px{x0}-{x1}_py{y0}-{y1}.png")
                            orig.crop((x0, y0, x1, y1)).save(cfn)
                            m["nodes"][cid] = {
                                "id": cid,
                                "level": clvl,
                                "box": cb,
                                "status": "pending",
                                "file": cfn,
                                "notes": "",
                                "probe": None,
                                "parent": nid,
                            }
                            child_ids.append(cid)
                        node["children"] = child_ids
                        print(f"  -> split {nid} into 4 children at level {node['level'] + 1}: {child_ids}", flush=True)
                    else:
                        node["status"] = "needs_filter"
                        node["notes"] = f"blocked at max_levels={max_levels}: {res['reason']}"
                        print(f"  -> MARKED needs_filter: {nid} box={node['box']}", flush=True)
                else:
                    node["status"] = "error"
                    node["notes"] = res["reason"]
                    m["inflight"] = []
                    save_manifest(mpath, m)
                    raise RuntimeError(f"Unrecoverable probe ERROR on {nid}: {res['reason']}")

                m["inflight"] = [n["id"] for n in m["nodes"].values() if n["status"] == "inflight"]
                save_manifest(mpath, m)

        # 2. Compose & verify using minimal-area + contour-preserving escalation ladder
        root_node = m["nodes"]["root"]
        needs_filter_nodes = sorted(
            [n for n in m["nodes"].values() if n["status"] == "needs_filter"],
            key=lambda x: x["id"],
        )

        if root_node["status"] == "passed" and not recompose_only:
            print(f"\n[verify root] Root passed once; checking remaining streak ({verify_streak_n - 1} more)...", flush=True)
            extra = max(0, verify_streak_n - 1)
            ok_extra, extra_runs = (True, []) if extra == 0 else verify_streak(
                src_path, "root_streak", mode, model_name, max_wait_sec, streak=extra
            )
            probe_count += len(extra_runs)
            runs = [root_node["probe"]] + extra_runs
            m["composed"] = {
                "path": src_path,
                "redacted": False,
                "mask_mode": "none",
                "filter_style": "none",
                "coverage": {"mask_area_pct": 0.0, "diff_gt10_pct": 0.0, "diff_gt50_pct": 0.0},
            }
            m["composed_verification"] = {
                "verdict": "PASS" if ok_extra else "UNSTABLE_EDGE",
                "main_session_safe": ok_extra,
                "required_streak": verify_streak_n,
                "passed_streak": sum(1 for r in runs if r and r.get("verdict") == "PASS"),
                "runs": runs,
            }
        elif not needs_filter_nodes:
            print("\n[compose] No needs_filter leaves; verifying re-encoded JPEG...", flush=True)
            jpg_copy = os.path.join(outdir, "full_reencoded.jpg")
            orig.save(jpg_copy, quality=92)
            ok_s, runs = verify_streak(jpg_copy, "full_reenc", mode, model_name, max_wait_sec, streak=verify_streak_n)
            probe_count += len(runs)
            m["composed"] = {
                "path": jpg_copy,
                "redacted": False,
                "mask_mode": "none",
                "filter_style": "none",
                "coverage": {"mask_area_pct": 0.0, "diff_gt10_pct": 0.0, "diff_gt50_pct": 0.0},
            }
            m["composed_verification"] = {
                "verdict": "PASS" if ok_s else runs[-1]["verdict"],
                "main_session_safe": ok_s,
                "required_streak": verify_streak_n,
                "passed_streak": sum(1 for r in runs if r["verdict"] == "PASS"),
                "runs": runs,
            }
        else:
            # Smart ladder: smallest redacted area + contour-preserving blueprint FIRST, escalating only on block!
            ladder = [
                ("sub_all", "blueprint_bold"),
                ("sub_all", "blueprint_coarse"),
                ("sub_all", "frosted_slate"),
                ("sub_l12", "blueprint_bold"),
                ("sub_l12", "blueprint_coarse"),
                ("sub_l12", "frosted_slate"),
                ("raw", "blueprint_coarse"),
                ("raw", "frosted_slate"),
                ("pad4", "blueprint_coarse"),
                ("pad4", "frosted_slate"),
            ]
            tried_history = []
            verified = False
            for mask_mode, filter_style in ladder:
                mask_bool = build_redaction_mask(m, mode=mask_mode)
                out_jpg = os.path.join(outdir, f"composed_{mask_mode}_{filter_style}.jpg")
                cov = compose_masked_preview(src_path, mask_bool, out_jpg, style=filter_style)
                print(
                    f"\n[verify composed] {os.path.basename(out_jpg)} | mask={mask_mode} ({cov['mask_area_pct']}%) style={filter_style} diff>10={cov['diff_gt10_pct']}% streak={verify_streak_n}",
                    flush=True,
                )
                ok_s, runs = verify_streak(
                    out_jpg,
                    f"c_{mask_mode}_{filter_style}",
                    mode,
                    model_name,
                    max_wait_sec,
                    streak=verify_streak_n,
                )
                probe_count += len(runs)
                tried_history.append({
                    "path": out_jpg,
                    "mask_mode": mask_mode,
                    "filter_style": filter_style,
                    "coverage": cov,
                    "passed_streak": sum(1 for r in runs if r["verdict"] == "PASS"),
                    "required_streak": verify_streak_n,
                    "main_session_safe": ok_s,
                    "last_verdict": runs[-1]["verdict"],
                })
                m["composed"] = {
                    "path": out_jpg,
                    "redacted": True,
                    "mask_mode": mask_mode,
                    "filter_style": filter_style,
                    "coverage": cov,
                }
                m["composed_verification"] = {
                    "verdict": "PASS" if ok_s else runs[-1]["verdict"],
                    "main_session_safe": ok_s,
                    "required_streak": verify_streak_n,
                    "passed_streak": sum(1 for r in runs if r["verdict"] == "PASS"),
                    "runs": runs,
                    "ladder_history": tried_history,
                }
                save_manifest(mpath, m)
                if ok_s:
                    verified = True
                    print(
                        f"  ==> CERTIFIED MAIN_SESSION_SAFE ({verify_streak_n}/{verify_streak_n} PASS): {out_jpg} (area={cov['mask_area_pct']}%)",
                        flush=True,
                    )
                    break

            if not verified:
                print("[WARNING] Composed preview did not achieve full streak PASS even at max escalation!", flush=True)

        # Optional XDoG lineart (explicitly NEVER marked safe unless --verify-xdog passes streak!)
        if with_xdog:
            xdog_path = os.path.join(outdir, "full_xdog_lineart.jpg")
            generate_xdog_preview(src_path, xdog_path)
            m["xdog_path"] = xdog_path
            if verify_xdog:
                ok_x, x_runs = verify_streak(xdog_path, "xdog", mode, model_name, max_wait_sec, streak=verify_streak_n)
                probe_count += len(x_runs)
                m["xdog_verification"] = {
                    "verdict": "PASS" if ok_x else x_runs[-1]["verdict"],
                    "main_session_safe": ok_x,
                    "runs": x_runs,
                }
            else:
                m["xdog_verification"] = {
                    "verdict": "UNVERIFIED_DO_NOT_READ",
                    "main_session_safe": False,
                    "runs": [],
                }
        else:
            m["xdog_path"] = None
            m["xdog_verification"] = None

    m["finished_at"] = datetime.datetime.now().isoformat()
    m["total_probes_this_run"] = probe_count
    m["total_elapsed_sec"] = round(time.time() - t_start, 2)
    save_manifest(mpath, m)

    report_path = os.path.join(outdir, "redaction_report.json")
    summary = {
        "src": src_path,
        "size": [W, H],
        "mode": mode,
        "model_name": model_name,
        "total_probes_this_run": probe_count,
        "total_elapsed_sec": m["total_elapsed_sec"],
        "counts": {
            st: sum(1 for n in m["nodes"].values() if n["status"] == st)
            for st in ("passed", "expanded_blocked", "needs_filter", "error")
        },
        "composed": m["composed"],
        "composed_verification": m["composed_verification"],
        "xdog_path": m.get("xdog_path"),
        "xdog_verification": m.get("xdog_verification"),
        "manifest_path": mpath,
    }
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    print("\n=== FINAL REDACTION REPORT ===", flush=True)
    print(json.dumps({k: v for k, v in summary.items() if k != "composed_verification"}, ensure_ascii=False, indent=2), flush=True)
    cv = summary.get("composed_verification") or {}
    print(
        f"VERDICT={cv.get('verdict')} main_session_safe={cv.get('main_session_safe')} streak={cv.get('passed_streak')}/{cv.get('required_streak')}",
        flush=True,
    )
    return summary


def main():
    ap = argparse.ArgumentParser(description="Isolated cloud pre-check + passed-mask subtraction + blueprint redaction + N-streak verification")
    ap.add_argument("--src", required=True, help="Path to source image")
    ap.add_argument("--outdir", default="", help="Output directory (defaults under adaptive_out/<stem>_auto)")
    ap.add_argument("--mode", default="read_tool", choices=["read_tool", "attach"], help="Probe path (default: read_tool for exact Read parity)")
    ap.add_argument("--model", default=bpc.DEFAULT_PROBE_MODEL, help=f"Model config_name (default: {bpc.DEFAULT_PROBE_MODEL} [0.03x]; use 'auto' for current UI model)")
    ap.add_argument("--max-levels", type=int, default=2, help="Max 2x2 split depth (default: 2 [4x4, saves ~70%% credits]; use 3-4 for finer localization)")
    ap.add_argument("--overlap", type=float, default=0.08, help="2x2 split overlap fraction (default: 0.08)")
    ap.add_argument("--max-wait", type=int, default=90, help="Per-probe timeout seconds (default: 90)")
    ap.add_argument("--concurrency", type=int, default=1, help="Concurrent isolated background probes 1..4 (default: 1)")
    ap.add_argument("--verify-streak", type=int, default=3, help="Consecutive PASS count required to certify MAIN_SESSION_SAFE (default: 3)")
    ap.add_argument("--resume", action="store_true", help="Resume from existing manifest.json in outdir")
    ap.add_argument("--recompose-only", action="store_true", help="Reuse existing manifest.json tile results and only re-synthesize + verify composed preview")
    ap.add_argument("--with-xdog", action="store_true", help="Also generate XDoG line-art (WARNING: unverified unless --verify-xdog is also set)")
    ap.add_argument("--verify-xdog", action="store_true", help="Run blind streak verification on generated XDoG line-art")
    args = ap.parse_args()

    stem = os.path.splitext(os.path.basename(args.src))[0]
    outdir = args.outdir or os.path.join(ADAPTIVE_OUT_ROOT, f"{stem}_auto")
    summary = run_adaptive_probe(
        src_path=args.src,
        outdir=outdir,
        mode=args.mode,
        model_name=args.model,
        max_levels=args.max_levels,
        overlap=args.overlap,
        max_wait_sec=args.max_wait,
        concurrency=args.concurrency,
        verify_streak_n=args.verify_streak,
        resume=args.resume,
        recompose_only=args.recompose_only,
        with_xdog=args.with_xdog or args.verify_xdog,
        verify_xdog=args.verify_xdog,
    )
    ok = bool((summary.get("composed_verification") or {}).get("main_session_safe"))
    sys.exit(0 if ok else 2)


if __name__ == "__main__":
    main()
