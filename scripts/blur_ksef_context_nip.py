#!/usr/bin/env python3
"""Blur test context NIP (3827483924) in selected KSeF manual screenshots.

- 01, 02: grantor („Uprawniający”) — wąskie pasy tylko na wierszach z numerem NIP.
- 03: bez zmian (nie stosujemy blur).
- 05: punktowy blur w kolumnie „Opis uprawnienia” (po „praca w kontekście”).

Requires: pip install Pillow
"""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageFilter

# (left, upper, right, lower); Pillow: right/lower są wyłączne (jak range).
# Pudełka pochodzą z OCR (tesseract na 3× upscale) z bezpiecznym marginesem ±6–8 px.
# Każde pokrywa wyłącznie znacznik „3827483924”, bez sąsiadujących nagłówków/etykiet.
CONFIG: dict[str, tuple[list[tuple[int, int, int, int]], float]] = {
    "ksef-manual-permission-01.png": (
        [
            (208, 176, 295, 197),
            (209, 229, 296, 250),
        ],
        9.0,
    ),
    "ksef-manual-permission-02.png": (
        [
            (322, 272, 435, 296),
            (322, 354, 435, 377),
        ],
        10.0,
    ),
    # Kolumna „Opis uprawnienia”, dwa wiersze tabeli.
    "ksef-manual-permission-05.png": (
        [
            (770, 311, 855, 331),
            (770, 463, 855, 483),
        ],
        7.0,
    ),
}


def blur_regions(path: Path, regions: list[tuple[int, int, int, int]], radius: float) -> None:
    im = Image.open(path).convert("RGB")
    w, h = im.size
    for box in regions:
        l, u, r, b = box
        l = max(0, min(l, w))
        r = max(0, min(r, w))
        u = max(0, min(u, h))
        b = max(0, min(b, h))
        if r <= l or b <= u:
            continue
        crop = im.crop((l, u, r, b))
        blurred = crop.filter(ImageFilter.GaussianBlur(radius))
        im.paste(blurred, (l, u))
    im.save(path, optimize=True)


def main() -> int:
    root = Path(__file__).resolve().parents[1]
    ksef = root / "images" / "ksef"
    for name, (regions, radius) in CONFIG.items():
        p = ksef / name
        if not p.is_file():
            print(f"skip (missing): {p}", file=sys.stderr)
            continue
        blur_regions(p, regions, radius)
        print(f"ok: {name} ({len(regions)} region(s), r={radius})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
