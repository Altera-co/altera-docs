#!/usr/bin/env python3
"""Render a crisp Altera 16:9 docs video, WebP poster, and WebVTT captions.

Consumes the directory produced by record_video.mjs (raw video + timeline.json).
"""
from __future__ import annotations

import argparse
import json
import subprocess
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
FPS = 30
BAR_H = 60
PAD = 24
FRAME_BG = "#EEF3F0"
BAR_BG = "#FFFFFF"
BORDER = "#D7E2DC"
TEXT_MAIN = "#12241D"
TEXT_MUTED = "#4D6359"
ACCENT_COMPANY = "#0D9373"
ACCENT_OFFICE = "#6C5CE0"
EXTENDED = set("ĄĆĘŁŃŚŹŻąćęłńśźż")


def resolve_font_paths(repo_root: Path) -> list[Path]:
    main_fonts = repo_root.parent / "altera-mainPage" / "public" / "fonts" / "alegreya-sans"
    candidates = [
        main_fonts / "alegreya-sans-latin-700.woff2",
        Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
        Path("/System/Library/Fonts/Supplemental/Arial.ttf"),
        Path("/System/Library/Fonts/SFNS.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
    ]
    return [p for p in candidates if p.is_file()]


@lru_cache(maxsize=64)
def load_font(size: int, bold: bool = False, extended: bool = False, repo_root: str = "") -> ImageFont.FreeTypeFont:
    root = Path(repo_root)
    main_fonts = root.parent / "altera-mainPage" / "public" / "fonts" / "alegreya-sans"
    weight = 700 if bold else 500
    subset = "latin-ext" if extended else "latin"
    alegreya = main_fonts / f"alegreya-sans-{subset}-{weight}.woff2"
    if alegreya.is_file():
        return ImageFont.truetype(str(alegreya), size)
    fallbacks = (
        [
            Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
            Path("/System/Library/Fonts/SFNS.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        ]
        if bold
        else [
            Path("/System/Library/Fonts/Supplemental/Arial.ttf"),
            Path("/System/Library/Fonts/SFNS.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        ]
    )
    for fp in fallbacks:
        if fp.is_file():
            return ImageFont.truetype(str(fp), size)
    return ImageFont.load_default()


def draw_text(
    draw: ImageDraw.ImageDraw,
    xy: tuple[int, int],
    text: str,
    size: int,
    fill: str,
    bold: bool,
    repo_root: Path,
) -> float:
    x, y = xy
    runs: list[tuple[bool, str]] = []
    for ch in text:
        ext = ch in EXTENDED
        if runs and runs[-1][0] == ext:
            runs[-1] = (ext, runs[-1][1] + ch)
        else:
            runs.append((ext, ch))
    cursor = float(x)
    for ext, segment in runs:
        face = load_font(size, bold=bold, extended=ext, repo_root=str(repo_root))
        draw.text((round(cursor), y), segment, font=face, fill=fill, anchor="ls")
        cursor += face.getlength(segment)
    return cursor - x


def measure_text(text: str, size: int, bold: bool, repo_root: Path) -> float:
    runs: list[tuple[bool, str]] = []
    for ch in text:
        ext = ch in EXTENDED
        if runs and runs[-1][0] == ext:
            runs[-1] = (ext, runs[-1][1] + ch)
        else:
            runs.append((ext, ch))
    return sum(load_font(size, bold=bold, extended=ext, repo_root=str(repo_root)).getlength(seg) for ext, seg in runs)


def cubic_ease(t: float) -> float:
    if t <= 0:
        return 0.0
    if t >= 1:
        return 1.0
    lo, hi = 0.0, 1.0
    for _ in range(20):
        u = (lo + hi) / 2
        x = 3 * (1 - u) ** 2 * u * 0.4 + 3 * (1 - u) * u * u * 0.2 + u ** 3
        if x < t:
            lo = u
        else:
            hi = u
    u = (lo + hi) / 2
    return 3 * (1 - u) * u * u + u ** 3


def fmt_vtt_ts(ms: float) -> str:
    total = max(0, int(round(ms)))
    hh = total // 3_600_000
    mm = (total % 3_600_000) // 60_000
    ss = (total % 60_000) // 1000
    mmm = total % 1000
    return f"{hh:02d}:{mm:02d}:{ss:02d}.{mmm:03d}"


def probe_video(ffmpeg_bin: str, ffprobe_bin: str, path: Path) -> tuple[int, int, float]:
    out = subprocess.check_output(
        [
            ffprobe_bin,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height:format=duration",
            "-of",
            "json",
            str(path),
        ],
        text=True,
    )
    info = json.loads(out)
    stream = info["streams"][0]
    dur = float(info.get("format", {}).get("duration", 0.0))
    return int(stream["width"]), int(stream["height"]), dur


def load_logo(repo_root: Path, max_h: int = 28) -> Image.Image | None:
    logo_path = repo_root / "logo" / "light.png"
    if not logo_path.is_file():
        return None
    src = Image.open(logo_path).convert("RGBA")
    ratio = max_h / src.height
    return src.resize((max(1, round(src.width * ratio)), max_h), Image.Resampling.LANCZOS)


def make_desktop_base(
    beat_idx: int,
    beat_total: int,
    title: str,
    accent: str,
    repo_root: Path,
    logo: Image.Image | None,
) -> tuple[Image.Image, tuple[int, int, int, int]]:
    canvas = Image.new("RGB", (W, H), FRAME_BG)
    draw = ImageDraw.Draw(canvas)
    draw.rectangle((0, 0, W, BAR_H), fill=BAR_BG)
    draw.line((0, BAR_H, W, BAR_H), fill=BORDER, width=1)

    x = 28
    if logo is not None:
        canvas.paste(logo, (x, (BAR_H - logo.height) // 2), logo)
        x += logo.width + 24

    pill_text = f"Krok {beat_idx + 1} / {beat_total}"
    pill_w = round(measure_text(pill_text, 20, True, repo_root)) + 28
    pill_box = (x, 14, x + pill_w, BAR_H - 14)
    draw.rounded_rectangle(pill_box, radius=16, fill=accent)
    draw_text(draw, (x + 14, 38), pill_text, 20, "#FFFFFF", True, repo_root)
    x += pill_w + 18

    draw_text(draw, (x, 39), title, 25, TEXT_MAIN, True, repo_root)

    # Progress bar along bottom edge of top strip
    progress = (beat_idx + 1) / max(1, beat_total)
    draw.rectangle((0, BAR_H - 3, round(W * progress), BAR_H), fill=accent)

    app_box = (PAD, BAR_H + PAD // 2 + 4, W - PAD * 2, H - BAR_H - PAD)
    ax, ay, aw, ah = app_box
    draw.rounded_rectangle((ax - 1, ay - 1, ax + aw + 1, ay + ah + 1), radius=10, outline=BORDER, width=2)
    return canvas, app_box


def make_rounded_mask(w: int, h: int, radius: int, ss: int = 4) -> Image.Image:
    big = Image.new("L", (w * ss, h * ss), 0)
    d = ImageDraw.Draw(big)
    d.rounded_rectangle((0, 0, w * ss - 1, h * ss - 1), radius=radius * ss, fill=255)
    return big.resize((w, h), Image.Resampling.LANCZOS)


def make_dynamic_island(width: int = 116, height: int = 30, ss: int = 4) -> Image.Image:
    img = Image.new("RGBA", (width * ss, height * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    r = (height * ss) // 2
    d.rounded_rectangle((0, 0, width * ss - 1, height * ss - 1), radius=r, fill=(10, 12, 12, 255))
    # Subtle camera lens reflection on the right end
    lx = (width - 17) * ss
    ly = (height * ss) // 2
    lr_outer = 6 * ss
    lr_inner = 3 * ss
    d.ellipse((lx - lr_outer, ly - lr_outer, lx + lr_outer, ly + lr_outer), fill=(22, 28, 34, 255))
    d.ellipse((lx - lr_inner, ly - lr_inner, lx + lr_inner, ly + lr_inner), fill=(36, 56, 76, 255))
    return img.resize((width, height), Image.Resampling.LANCZOS)


def make_mobile_base(
    beats: list[dict],
    active_idx: int,
    accent: str,
    repo_root: Path,
    logo: Image.Image | None,
    heading: str,
    src_w: int = 390,
    src_h: int = 844,
) -> tuple[Image.Image, tuple[int, int, int, int]]:
    canvas = Image.new("RGBA", (W, H), FRAME_BG)

    # Left side: sleek modern iPhone 17 Pro Max bezel with native aspect ratio
    phone_h = 948
    phone_w = round(phone_h * src_w / max(1, src_h))
    px = (round(W * 0.42) - phone_w) // 2 + 20
    py = (H - phone_h) // 2
    outer_pad = 12
    screen_r = 48
    outer_r = screen_r + outer_pad

    # Layered soft drop shadow behind phone
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    for expand, offset_y, alpha in ((16, 18, 18), (9, 11, 26), (3, 5, 34)):
        sd.rounded_rectangle(
            (
                px - outer_pad - expand,
                py - outer_pad + offset_y - expand // 2,
                px + phone_w + outer_pad + expand,
                py + phone_h + outer_pad + offset_y + expand // 2,
            ),
            radius=outer_r + expand,
            fill=(16, 28, 22, alpha),
        )
    canvas = Image.alpha_composite(canvas, shadow)

    draw = ImageDraw.Draw(canvas)
    # Side hardware buttons (left: Action + Volume, right: Side/Power)
    btn_color = "#3A423F"
    draw.rounded_rectangle((px - outer_pad - 3, py + 150, px - outer_pad + 1, py + 188), radius=2, fill=btn_color)
    draw.rounded_rectangle((px - outer_pad - 3, py + 216, px - outer_pad + 1, py + 278), radius=2, fill=btn_color)
    draw.rounded_rectangle((px - outer_pad - 3, py + 292, px - outer_pad + 1, py + 354), radius=2, fill=btn_color)
    draw.rounded_rectangle((px + phone_w + outer_pad - 1, py + 240, px + phone_w + outer_pad + 3, py + 332), radius=2, fill=btn_color)

    # Outer titanium/graphite housing + inner black bezel
    draw.rounded_rectangle(
        (px - outer_pad, py - outer_pad, px + phone_w + outer_pad, py + phone_h + outer_pad),
        radius=outer_r,
        fill="#2E3532",
        outline="#525C57",
        width=2,
    )
    draw.rounded_rectangle(
        (px - 8, py - 8, px + phone_w + 8, py + phone_h + 8),
        radius=screen_r + 8,
        fill="#101513",
    )

    # Right side: live Polish checklist
    rx = round(W * 0.44)
    if logo is not None:
        canvas.paste(logo, (rx, 92), logo)
    draw_text(draw, (rx, 178), heading, 44, TEXT_MAIN, True, repo_root)

    y = 248
    for idx, beat in enumerate(beats):
        is_active = idx == active_idx
        is_done = idx < active_idx
        card_fill = "#FFFFFF" if is_active else ("#F5F9F6" if is_done else "#E7EEEA")
        outline = accent if is_active else BORDER
        draw.rounded_rectangle((rx, y, W - 72, y + 76), radius=14, fill=card_fill, outline=outline, width=2 if is_active else 1)
        cx, cy = rx + 36, y + 38
        badge_fill = accent if (is_active or is_done) else "#9BB0A6"
        draw.ellipse((cx - 17, cy - 17, cx + 17, cy + 17), fill=badge_fill)
        if is_done:
            # Crisp vector checkmark (Alegreya Sans lacks the Unicode checkmark glyph)
            draw.line([(cx - 7, cy + 1), (cx - 2, cy + 6), (cx + 8, cy - 5)], fill="#FFFFFF", width=3, joint="curve")
        else:
            label = str(idx + 1)
            lw = measure_text(label, 20, True, repo_root)
            draw_text(draw, (round(cx - lw / 2), cy + 7), label, 20, "#FFFFFF", True, repo_root)
        draw_text(
            draw,
            (rx + 70, y + 46),
            beat["title"],
            26,
            TEXT_MAIN if is_active else TEXT_MUTED,
            is_active,
            repo_root,
        )
        y += 94
        if y > H - 100:
            break

    return canvas.convert("RGB"), (px, py, phone_w, phone_h)


def zoom_crop(frame: Image.Image, target_rect: list[float] | None, zoom: float, factor: float) -> Image.Image:
    if not target_rect or zoom <= 1.01 or factor <= 0.001:
        return frame
    z = 1.0 + (zoom - 1.0) * factor
    fw, fh = frame.size
    cw, ch = fw / z, fh / z
    cx = target_rect[0] + target_rect[2] / 2
    cy = target_rect[1] + target_rect[3] / 2
    left = max(0.0, min(cx - cw / 2, fw - cw))
    top = max(0.0, min(cy - ch / 2, fh - ch))
    return frame.crop((round(left), round(top), round(left + cw), round(top + ch)))


def fit_paste(
    base: Image.Image,
    frame: Image.Image,
    box: tuple[int, int, int, int],
    mobile_mask: Image.Image | None = None,
    dynamic_island: Image.Image | None = None,
) -> Image.Image:
    ax, ay, aw, ah = box
    out = base.copy()
    if mobile_mask is not None:
        resized = frame.resize((aw, ah), Image.Resampling.LANCZOS)
        out.paste(resized, (ax, ay), mobile_mask)
        if dynamic_island is not None:
            ix = ax + (aw - dynamic_island.width) // 2
            iy = ay + 15
            out.paste(dynamic_island, (ix, iy), dynamic_island)
        return out
    fw, fh = frame.size
    scale = min(aw / fw, ah / fh)
    nw, nh = round(fw * scale), round(fh * scale)
    resized = frame.resize((nw, nh), Image.Resampling.LANCZOS)
    ox = ax + (aw - nw) // 2
    oy = ay + (ah - nh) // 2
    out.paste(resized, (ox, oy))
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Output directory from record_video.mjs")
    parser.add_argument("--out", required=True, type=Path, help="Output directory for final MP4, poster, and VTT")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--ffprobe", default="ffprobe")
    parser.add_argument("--crf", type=int, default=23)
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    meta_path = args.input / "timeline.json"
    timeline = json.loads(meta_path.read_text(encoding="utf-8"))

    video_id = timeline["id"]
    version = timeline.get("version", "v1")
    layout = timeline.get("layout", "desktop")
    theme = timeline.get("theme", "company")
    accent = ACCENT_OFFICE if theme == "office" else ACCENT_COMPANY
    heading = timeline.get("title", "Instrukcja krok po kroku")
    raw_video = args.input / timeline["rawVideo"]
    beats: list[dict] = timeline["beats"]
    src_viewport = timeline["viewport"]
    trim_start_ms = float(timeline.get("trimStartMs", 0.0))

    args.out.mkdir(parents=True, exist_ok=True)
    out_mp4 = args.out / f"{video_id}-{version}.mp4"
    out_poster = args.out / f"{video_id}-{version}-poster.webp"
    out_vtt = args.out / f"{video_id}-{version}-pl.vtt"

    src_w, src_h, raw_dur = probe_video(args.ffmpeg, args.ffprobe, raw_video)
    scale_x = src_w / float(src_viewport["width"])
    scale_y = src_h / float(src_viewport["height"])
    logo = load_logo(repo_root, max_h=28 if layout == "desktop" else 34)

    # Pre-build base canvases per beat
    bases: list[tuple[Image.Image, tuple[int, int, int, int]]] = []
    for idx, beat in enumerate(beats):
        if layout == "mobile":
            bases.append(make_mobile_base(beats, idx, accent, repo_root, logo, heading, src_w=src_w, src_h=src_h))
        else:
            bases.append(make_desktop_base(idx, len(beats), beat["title"], accent, repo_root, logo))

    mobile_mask: Image.Image | None = None
    dynamic_island: Image.Image | None = None
    if layout == "mobile" and bases:
        _, (_, _, pw, ph) = bases[0]
        mobile_mask = make_rounded_mask(pw, ph, radius=48, ss=4)
        # simctl io recordVideo already renders the native Apple Dynamic Island pill.
        if timeline.get("recorder") != "ios-simulator":
            dynamic_island = make_dynamic_island(width=116, height=30, ss=4)

    # Build output timeline segments with optional adaptive speed-up on wait segments
    segments = []
    out_cursor_ms = 0.0
    for idx, beat in enumerate(beats):
        s_ms = max(0.0, float(beat["startMs"]) - trim_start_ms)
        e_ms = max(s_ms + 300.0, float(beat["endMs"]) - trim_start_ms)
        speed = float(beat.get("speed", 1.5 if beat.get("kind") == "wait" else 1.0))
        out_dur = (e_ms - s_ms) / max(0.5, speed)
        rect = beat.get("targetRect")
        scaled_rect = (
            [rect[0] * scale_x, rect[1] * scale_y, rect[2] * scale_x, rect[3] * scale_y]
            if rect
            else None
        )
        segments.append(
            {
                "idx": idx,
                "title": beat["title"],
                "srcStartMs": s_ms,
                "srcEndMs": e_ms,
                "speed": speed,
                "outStartMs": out_cursor_ms,
                "outEndMs": out_cursor_ms + out_dur,
                "zoom": float(beat.get("zoom", 1.0)) if layout == "desktop" else 1.0,
                "targetRect": scaled_rect,
            }
        )
        out_cursor_ms += out_dur

    total_frames = max(1, round(out_cursor_ms / 1000.0 * FPS))

    # Decode raw frames sequentially into memory-light streaming buffer per segment
    vtt_lines = ["WEBVTT", ""]
    for seg in segments:
        vtt_lines.append(f"{fmt_vtt_ts(seg['outStartMs'])} --> {fmt_vtt_ts(seg['outEndMs'])}")
        vtt_lines.append(f"Krok {seg['idx'] + 1}/{len(beats)}: {seg['title']}")
        vtt_lines.append("")
    out_vtt.write_text("\n".join(vtt_lines), encoding="utf-8")

    # Spawn encoder
    enc_cmd = [
        args.ffmpeg,
        "-hide_banner",
        "-loglevel",
        "warning",
        "-nostdin",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{W}x{H}",
        "-r",
        str(FPS),
        "-i",
        "pipe:0",
        "-an",
        "-vf",
        "scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        str(args.crf),
        "-g",
        "60",
        "-profile:v",
        "high",
        "-level:v",
        "4.1",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-map_metadata",
        "-1",
        "-movflags",
        "+faststart",
        str(out_mp4),
    ]
    encoder = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)
    assert encoder.stdin is not None

    frame_bytes = src_w * src_h * 3
    poster_saved = False
    written = 0

    for seg in segments:
        base_img, app_box = bases[seg["idx"]]
        seg_frames = max(1, round((seg["outEndMs"] - seg["outStartMs"]) / 1000.0 * FPS))
        seek_s = max(0.0, seg["srcStartMs"] / 1000.0)
        dec_cmd = [
            args.ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-ss",
            f"{seek_s:.3f}",
            "-i",
            str(raw_video),
            "-vf",
            f"setpts=(PTS-STARTPTS)/{seg['speed']:.3f},fps={FPS}",
            "-frames:v",
            str(seg_frames),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        ]
        decoder = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE)
        assert decoder.stdout is not None
        last_frame: Image.Image | None = None
        for i in range(seg_frames):
            blob = bytearray()
            while len(blob) < frame_bytes:
                chunk = decoder.stdout.read(frame_bytes - len(blob))
                if not chunk:
                    break
                blob.extend(chunk)
            if len(blob) == frame_bytes:
                src_frame = Image.frombytes("RGB", (src_w, src_h), bytes(blob))
                last_frame = src_frame
            elif last_frame is not None:
                src_frame = last_frame
            else:
                src_frame = Image.new("RGB", (src_w, src_h), "#FFFFFF")

            # Smooth zoom in (first 12 frames) / hold / zoom out (last 12 frames)
            ramp = 12
            if seg["zoom"] > 1.01 and seg_frames > ramp * 2:
                if i < ramp:
                    factor = cubic_ease(i / ramp)
                elif i >= seg_frames - ramp:
                    factor = cubic_ease((seg_frames - 1 - i) / ramp)
                else:
                    factor = 1.0
            else:
                factor = 0.0

            cropped = zoom_crop(src_frame, seg["targetRect"], seg["zoom"], factor)
            composed = fit_paste(base_img, cropped, app_box, mobile_mask=mobile_mask, dynamic_island=dynamic_island)
            if not poster_saved and seg["idx"] == 0 and i == min(seg_frames - 1, 10):
                composed.resize((1280, 720), Image.Resampling.LANCZOS).save(
                    out_poster, format="WEBP", quality=85, method=6
                )
                poster_saved = True
            encoder.stdin.write(composed.tobytes())
            written += 1
        decoder.stdout.close()
        dec_rc = decoder.wait()
        if dec_rc != 0:
            encoder.stdin.close()
            encoder.wait()
            raise RuntimeError(f"ffmpeg decode failed for beat {seg['idx']} (rc={dec_rc})")

    encoder.stdin.close()
    rc = encoder.wait()
    if rc != 0:
        raise RuntimeError(f"ffmpeg encode exited with code {rc}")

    manifest = {
        "id": video_id,
        "version": version,
        "layout": layout,
        "theme": theme,
        "rawDurationSec": round(raw_dur, 2),
        "outputFrames": written,
        "expectedFrames": total_frames,
        "outputDurationSec": round(written / FPS, 2),
        "mp4": out_mp4.name,
        "mp4Bytes": out_mp4.stat().st_size,
        "poster": out_poster.name,
        "posterBytes": out_poster.stat().st_size if out_poster.is_file() else 0,
        "vtt": out_vtt.name,
        "segments": [
            {
                "beatIndex": s["idx"],
                "title": s["title"],
                "outStartSec": round(s["outStartMs"] / 1000.0, 2),
                "outEndSec": round(s["outEndMs"] / 1000.0, 2),
                "zoom": s["zoom"],
                "speed": s["speed"],
            }
            for s in segments
        ],
    }
    (args.out / "render-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps(manifest, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
