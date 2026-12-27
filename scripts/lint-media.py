#!/usr/bin/env python3
"""Validate local media references, orphans, and real image formats in altera-docs."""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from PIL import Image

EXPECTED_FORMATS = {
    ".png": {"PNG"},
    ".jpg": {"JPEG"},
    ".jpeg": {"JPEG"},
    ".webp": {"WEBP"},
    ".gif": {"GIF"},
}

MEDIA_REF_RE = re.compile(
    r"""(?<![A-Za-z0-9_])/(images|logo)/[A-Za-z0-9_./\-]+\.(?:png|jpg|jpeg|webp|gif|svg)""",
    re.IGNORECASE,
)


def collect_refs(root: Path) -> dict[str, set[str]]:
    refs: dict[str, set[str]] = {}
    scan_files = list(root.rglob("*.mdx"))
    for cfg in ("docs.json", "mint.json"):
        cfg_path = root / cfg
        if cfg_path.is_file():
            scan_files.append(cfg_path)

    for path in sorted(scan_files):
        rel = path.relative_to(root).as_posix()
        if rel.startswith(".git/") or rel.startswith("node_modules/"):
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in MEDIA_REF_RE.finditer(text):
            media_rel = match.group(0).lstrip("/")
            refs.setdefault(media_rel, set()).add(rel)

    for cfg in ("docs.json", "mint.json"):
        cfg_path = root / cfg
        if not cfg_path.is_file():
            continue
        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        favicon = data.get("favicon")
        if isinstance(favicon, str) and favicon.startswith("/"):
            refs.setdefault(favicon.lstrip("/"), set()).add(cfg)
    return refs


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument(
        "--allow-legacy-format-dirs",
        action="append",
        default=[],
        help="Directory names under images/ where historical format mismatches are allowed as warnings.",
    )
    parser.add_argument(
        "--list-orphans",
        action="store_true",
        help="Print one orphan path per line and exit 0.",
    )
    parser.add_argument(
        "--max-kb",
        type=int,
        default=0,
        help="Optional max file size in KB for images/v3/ assets (0 = disabled).",
    )
    args = parser.parse_args()
    root = args.root.resolve()
    allow_dirs = set(args.allow_legacy_format_dirs)

    refs = collect_refs(root)
    disk_images = sorted(
        p.relative_to(root).as_posix()
        for p in (root / "images").rglob("*")
        if p.is_file() and not p.name.startswith(".")
    )
    disk_set = set(disk_images)

    orphans = [rel for rel in disk_images if rel not in refs]
    if args.list_orphans:
        for rel in orphans:
            print(rel)
        return 0

    errors: list[str] = []
    warnings: list[str] = []

    for ref, sources in sorted(refs.items()):
        if not (root / ref).is_file():
            errors.append(f"MISSING: /{ref} (referenced by {', '.join(sorted(sources))})")

    for rel in orphans:
        errors.append(f"ORPHAN: {rel}")

    for rel in disk_images:
        path = root / rel
        ext = path.suffix.lower()
        if ext in EXPECTED_FORMATS:
            try:
                with Image.open(path) as img:
                    real_fmt = img.format
            except Exception as exc:
                errors.append(f"UNREADABLE: {rel} ({exc})")
                continue
            if real_fmt not in EXPECTED_FORMATS[ext]:
                parts = Path(rel).parts
                dir_key = parts[1] if len(parts) > 2 else ""
                msg = f"FORMAT_MISMATCH: {rel} (ext={ext}, actual={real_fmt})"
                if dir_key in allow_dirs:
                    warnings.append(msg)
                else:
                    errors.append(msg)

        if args.max_kb > 0 and rel.startswith("images/v3/"):
            size_kb = path.stat().st_size / 1024
            if size_kb > args.max_kb:
                errors.append(f"TOO_LARGE: {rel} ({size_kb:.1f} KB > {args.max_kb} KB)")

    print(
        f"Checked {len(disk_images)} files in images/, {len(refs)} unique references: "
        f"{len(errors)} error(s), {len(warnings)} legacy warning(s)."
    )
    for w in warnings[:20]:
        print(f"WARN  {w}")
    if len(warnings) > 20:
        print(f"WARN  ... and {len(warnings) - 20} more legacy format warning(s)")
    for e in errors:
        print(f"ERROR {e}", file=sys.stderr)

    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
