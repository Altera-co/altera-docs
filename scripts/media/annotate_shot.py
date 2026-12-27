#!/usr/bin/env python3
"""Annotate a full-resolution screenshot with vector-crisp callout boxes and save as WebP."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def parse_hex_rgba(hex_color: str, alpha: int = 255) -> tuple[int, int, int, int]:
    cleaned = hex_color.lstrip("#")
    if len(cleaned) != 6:
        raise ValueError(f"Expected 6-digit hex color, got: {hex_color!r}")
    return (int(cleaned[0:2], 16), int(cleaned[2:4], 16), int(cleaned[4:6], 16), alpha)


def parse_rgba(raw: str) -> tuple[int, int, int, int]:
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise ValueError(f"Expected r,g,b,a, got: {raw!r}")
    vals = [int(p) for p in parts]
    if any(v < 0 or v > 255 for v in vals):
        raise ValueError(f"RGBA values must be in 0..255, got: {raw!r}")
    return (vals[0], vals[1], vals[2], vals[3])


def load_bold_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for candidate in candidates:
        if Path(candidate).is_file():
            try:
                if candidate.endswith(".ttc"):
                    return ImageFont.truetype(candidate, size=size, index=1)
                return ImageFont.truetype(candidate, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--boxes", default="[]", help="JSON array of {x,y,w,h,badge}")
    parser.add_argument("--accent", default="#0D9373")
    parser.add_argument("--halo-rgba", default="13,147,115,41")
    parser.add_argument("--width", type=int, default=520)
    parser.add_argument("--quality", type=int, default=88)
    parser.add_argument("--dim-outside", action="store_true")
    parser.add_argument("--max-kb", type=float, default=250.0)
    args = parser.parse_args()

    boxes = json.loads(args.boxes)
    accent_rgba = parse_hex_rgba(args.accent, 255)
    halo_rgba = parse_rgba(args.halo_rgba)

    base = Image.open(args.input).convert("RGBA")
    width, height = base.size

    if args.dim_outside and boxes:
        mask = Image.new("L", (width, height), 36)
        mask_draw = ImageDraw.Draw(mask)
        for b in boxes:
            x1 = max(2, int(round(b["x"])))
            y1 = max(2, int(round(b["y"])))
            x2 = min(width - 3, int(round(b["x"] + b["w"])))
            y2 = min(height - 3, int(round(b["y"] + b["h"])))
            mask_draw.rounded_rectangle([x1, y1, x2, y2], radius=30, fill=0)
        dim_layer = Image.new("RGBA", (width, height), (15, 23, 42, 0))
        dim_layer.putalpha(mask)
        base = Image.alpha_composite(base, dim_layer)

    if boxes:
        overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        font = load_bold_font(42)

        for b in boxes:
            x1 = max(2, int(round(b["x"])))
            y1 = max(2, int(round(b["y"])))
            x2 = min(width - 3, int(round(b["x"] + b["w"])))
            y2 = min(height - 3, int(round(b["y"] + b["h"])))
            draw.rounded_rectangle(
                [max(0, x1 - 9), max(0, y1 - 9), min(width - 1, x2 + 9), min(height - 1, y2 + 9)],
                radius=36,
                outline=halo_rgba,
                width=21,
            )
            draw.rounded_rectangle(
                [x1, y1, x2, y2],
                radius=30,
                outline=accent_rgba,
                width=8,
            )

        for b in boxes:
            badge = b.get("badge")
            if badge is None:
                continue
            r = 38
            cx = max(48, min(width - 48, int(round(b["x"] - 6))))
            cy = max(170, min(height - 48, int(round(b["y"] - 6))))
            draw.ellipse(
                [cx - r, cy - r, cx + r, cy + r],
                fill=accent_rgba,
                outline=(255, 255, 255, 255),
                width=7,
            )
            label = str(badge)
            try:
                draw.text((cx, cy), label, font=font, fill=(255, 255, 255, 255), anchor="mm")
            except ValueError:
                bbox = draw.textbbox((0, 0), label, font=font)
                tw = bbox[2] - bbox[0]
                th = bbox[3] - bbox[1]
                draw.text((cx - tw / 2 - bbox[0], cy - th / 2 - bbox[1]), label, font=font, fill=(255, 255, 255, 255))

        base = Image.alpha_composite(base, overlay)

    out_rgb = base.convert("RGB")
    target_w = args.width
    target_h = round(height * target_w / width)
    resized = out_rgb.resize((target_w, target_h), Image.Resampling.LANCZOS)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    resized.save(args.output, "WEBP", quality=args.quality, method=6)
    size_kb = args.output.stat().st_size / 1024
    if size_kb > args.max_kb:
        print(
            f"ERROR: {args.output} is {size_kb:.1f} KB (exceeds {args.max_kb:.1f} KB cap)",
            file=sys.stderr,
        )
        return 1
    print(f"wrote {args.output} ({target_w}x{target_h}, {size_kb:.1f} KB, {len(boxes)} box(es))")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
