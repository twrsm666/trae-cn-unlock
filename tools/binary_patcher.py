#!/usr/bin/env python3
"""
Generic offset-based binary patch manager with strict precondition checks and backups.

Patch list file: runtime/patches.json (JSON array of objects)
Each item:
{
  "id": "fastpath_jcc_1",
  "file": "C:\\...\\harness.dll",
  "offset": 12345678,               // FILE OFFSET (not RVA!)
  "expect_hex": "7512",             // exact original bytes at offset
  "patch_hex": "EB12",              // replacement bytes (same length required)
  "enabled": true,
  "comment": "human note"
}

Usage:
  python binary_patcher.py --verify              # check status only, touch nothing
  python binary_patcher.py --dry-run             # simulate apply checks
  python binary_patcher.py --apply               # backup + apply to original file (may fail if DLL locked)
  python binary_patcher.py --apply --out-dir DIR # write patched copies to DIR instead (never touches original)
  python binary_patcher.py --restore             # restore from .orig_mockbak
"""
import argparse
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DEFAULT_LIST = os.path.join(ROOT, "runtime", "patches.json")
BAK_SUFFIX = ".orig_mockbak"


def load_patches(path):
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def check_item(item):
    fp = item["file"]
    if not os.path.exists(fp):
        return "missing_file", "file does not exist"
    off = int(item["offset"])
    exp = bytes.fromhex(item["expect_hex"])
    pat = bytes.fromhex(item["patch_hex"])
    if len(exp) != len(pat):
        return "bad_spec", f"length mismatch expect={len(exp)} patch={len(pat)}"
    size = os.path.getsize(fp)
    if off < 0 or off + len(exp) > size:
        return "out_of_range", f"offset {off} out of range for size {size}"
    with open(fp, "rb") as f:
        f.seek(off)
        cur = f.read(len(exp))
    if cur == exp:
        return "original", "matches expect_hex (not patched yet)"
    if cur == pat:
        return "patched", "already matches patch_hex"
    return "mismatch", f"actual bytes {cur.hex()} match neither expect ({exp.hex()}) nor patch ({pat.hex()})"


def cmd_verify(items):
    for it in items:
        st, msg = check_item(it)
        print(f"[{st}] {it.get('id','?')} {it['file']} @0x{int(it['offset']):x} -> {msg}")


def cmd_apply(items, dry_run=False, out_dir=None):
    enabled = [it for it in items if it.get("enabled", True)]
    if not enabled:
        print("No enabled patches in list.")
        return 0

    # Pre-check all before touching any file
    pre_ok = True
    for it in enabled:
        st, msg = check_item(it)
        print(f"pre-check {it.get('id','?')}: {st} ({msg})")
        if st not in ("original", "patched"):
            pre_ok = False
    if not pre_ok:
        print("ABORT: some patches failed precondition check. Nothing written.")
        return 2

    if dry_run:
        print("DRY-RUN: all preconditions passed. Nothing written.")
        return 0

    # Group by file
    by_file = {}
    for it in enabled:
        by_file.setdefault(it["file"], []).append(it)

    for fp, flist in by_file.items():
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)
            dst = os.path.join(out_dir, os.path.basename(fp))
            if not os.path.exists(dst):
                shutil.copy2(fp, dst)
            target = dst
            need_backup = False
        else:
            bak = fp + BAK_SUFFIX
            need_backup = not os.path.exists(bak)
            target = fp
            bak_path = bak

        try:
            if need_backup and not out_dir:
                shutil.copy2(fp, bak_path)
                print(f"Backup created: {bak_path}")
            with open(target, "r+b") as f:
                for it in flist:
                    off = int(it["offset"])
                    pat = bytes.fromhex(it["patch_hex"])
                    exp = bytes.fromhex(it["expect_hex"])
                    f.seek(off)
                    cur = f.read(len(exp))
                    if cur == pat:
                        continue
                    f.seek(off)
                    f.write(pat)
                    print(f"Applied {it.get('id','?')} at file offset 0x{off:x} ({len(pat)} bytes) in {target}")
            if out_dir:
                print(f"Patched copy written to: {target}")
        except PermissionError as e:
            print(f"LOCKED / PERMISSION DENIED writing {target}: {e}")
            print("The DLL is currently loaded by a running process.")
            print("Option: use --apply --out-dir <DIR> to produce patched copies safely, OR ask the user for permission to stop the host utility processes before replacing.")
        except Exception as e:
            print(f"Error writing {target}: {e}")
    return 0


def cmd_restore(items):
    files = sorted(set(it["file"] for it in items))
    if not files:
        print("Patch list empty; nothing to restore.")
        return 0
    for fp in files:
        bak = fp + BAK_SUFFIX
        if not os.path.exists(bak):
            print(f"No backup found for {fp} ({bak})")
            continue
        try:
            shutil.copy2(bak, fp)
            print(f"Restored {fp} from {bak}")
        except Exception as e:
            print(f"Failed to restore {fp}: {e}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", dest="list_file", default=DEFAULT_LIST)
    ap.add_argument("--verify", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--restore", action="store_true")
    ap.add_argument("--out-dir", help="Write patched copies into this directory instead of touching originals")
    args = ap.parse_args()

    items = load_patches(args.list_file)
    if args.restore:
        sys.exit(cmd_restore(items))
    if args.apply:
        sys.exit(cmd_apply(items, dry_run=False, out_dir=args.out_dir))
    if args.dry_run:
        sys.exit(cmd_apply(items, dry_run=True, out_dir=args.out_dir))
    cmd_verify(items)


if __name__ == "__main__":
    main()
