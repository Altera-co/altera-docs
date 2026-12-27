#!/usr/bin/env python3
"""Automated QA gate for rendered docs videos."""
from __future__ import annotations

import argparse
import io
import json
import math
import re
import struct
import subprocess
import sys
from pathlib import Path

from PIL import Image


def check_faststart(path: Path) -> bool:
    """Verify moov atom appears before mdat atom in MP4 container."""
    data_len = path.stat().st_size
    pos = 0
    moov_pos = None
    mdat_pos = None
    with path.open("rb") as f:
        while pos + 8 <= data_len:
            f.seek(pos)
            header = f.read(8)
            if len(header) < 8:
                break
            size, atom_type = struct.unpack(">I4s", header)
            name = atom_type.decode("latin-1", errors="replace")
            if name == "moov" and moov_pos is None:
                moov_pos = pos
            if name == "mdat" and mdat_pos is None:
                mdat_pos = pos
            if size == 1:
                ext = f.read(8)
                if len(ext) < 8:
                    break
                size = struct.unpack(">Q", ext)[0]
            elif size == 0:
                break
            pos += size
    return moov_pos is not None and mdat_pos is not None and moov_pos < mdat_pos


def extract_frame(ffmpeg_bin: str, mp4: Path, sec: float) -> Image.Image:
    blob = subprocess.check_output(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-ss",
            f"{max(0.0, sec):.3f}",
            "-i",
            str(mp4),
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "pipe:1",
        ]
    )
    return Image.open(io.BytesIO(blob)).convert("RGB")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Output directory from render_doc_video.py")
    parser.add_argument("--meta", type=Path, help="Optional driver-meta.json from record_video.mjs")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--ffprobe", default="ffprobe")
    parser.add_argument("--max-mb", type=float, default=5.0)
    parser.add_argument("--min-sec", type=float, default=5.0)
    parser.add_argument("--max-sec", type=float, default=65.0)
    args = parser.parse_args()

    manifest = json.loads((args.input / "render-manifest.json").read_text(encoding="utf-8"))
    mp4 = args.input / manifest["mp4"]
    poster = args.input / manifest["poster"]
    vtt = args.input / manifest["vtt"]
    errors: list[str] = []

    if args.meta and args.meta.is_file():
        meta = json.loads(args.meta.read_text(encoding="utf-8"))
        if meta.get("log_metrics_collected") is False:
            errors.append("driver-meta log_metrics_collected=false (missing app log)")
        for key in ("missing_mock_count", "severe_count", "page_error_count"):
            if key in meta:
                val = meta[key]
                if val is None:
                    errors.append(f"driver-meta {key}=null (not collected)")
                elif val > 0:
                    errors.append(f"driver-meta {key}={val}")

    for asset in (mp4, poster, vtt):
        if not asset.is_file() or asset.stat().st_size == 0:
            errors.append(f"Missing or empty output: {asset.name}")

    probe = json.loads(
        subprocess.check_output(
            [
                args.ffprobe,
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate,color_space:format=duration,size",
                "-of",
                "json",
                str(mp4),
            ],
            text=True,
        )
    )
    streams = probe.get("streams", [])
    v_streams = [s for s in streams if s.get("codec_type") == "video"]
    a_streams = [s for s in streams if s.get("codec_type") == "audio"]
    if len(v_streams) != 1:
        errors.append(f"Expected 1 video stream, got {len(v_streams)}")
    else:
        vs = v_streams[0]
        if (vs.get("width"), vs.get("height")) != (1920, 1080):
            errors.append(f"Unexpected resolution: {vs.get('width')}x{vs.get('height')}")
        if vs.get("pix_fmt") != "yuv420p":
            errors.append(f"Unexpected pix_fmt: {vs.get('pix_fmt')}")
        if vs.get("r_frame_rate") != "30/1":
            errors.append(f"Unexpected fps: {vs.get('r_frame_rate')}")
        if vs.get("color_space") != "bt709":
            errors.append(f"Unexpected color_space: {vs.get('color_space')}")
    if a_streams:
        errors.append(f"Expected silent MP4 (0 audio streams), got {len(a_streams)}")

    dur = float(probe.get("format", {}).get("duration", 0.0))
    size_mb = mp4.stat().st_size / (1024 * 1024)
    if not (args.min_sec <= dur <= args.max_sec):
        errors.append(f"Duration {dur:.2f}s outside [{args.min_sec}, {args.max_sec}]")
    if size_mb > args.max_mb:
        errors.append(f"Size {size_mb:.2f} MB exceeds {args.max_mb:.2f} MB")
    if not check_faststart(mp4):
        errors.append("MP4 missing faststart (moov atom not before mdat)")

    layout = manifest.get("layout", "desktop")
    # Inspect the inner application canvas (excluding light branded chrome) so a black app viewport cannot hide behind margins.
    app_crop = "crop=428:930:209:74" if layout == "mobile" else "crop=1590:990:165:79"
    detect = subprocess.run(
        [
            args.ffmpeg,
            "-hide_banner",
            "-nostdin",
            "-i",
            str(mp4),
            "-vf",
            f"{app_crop},blackdetect=d=0.03:pix_th=0.02:pic_th=0.98,freezedetect=n=0.001:d=4.0",
            "-an",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
    )
    if detect.returncode != 0:
        errors.append(f"ffmpeg full decode failed: {detect.returncode}")
    if "black_start:" in detect.stderr:
        errors.append("Detected black frame(s) in application viewport")
    freezes = re.findall(r"freeze_duration:\s*([0-9.]+)", detect.stderr)
    freeze_starts = re.findall(r"freeze_start:\s*([0-9.]+)", detect.stderr)
    if freezes:
        errors.append(f"Detected long freeze(s) > 4s: {freezes}")
    elif len(freeze_starts) > len(freezes):
        tail_start = float(freeze_starts[-1])
        if dur - tail_start >= 4.0:
            errors.append(f"Detected trailing freeze from {tail_start:.2f}s to EOF ({dur - tail_start:.2f}s)")

    # Contact sheet: 1 frame per beat + final frame
    samples = [min(dur - 0.1, (s["outStartSec"] + s["outEndSec"]) / 2) for s in manifest["segments"]]
    samples.append(max(0.0, dur - 0.2))
    cols = min(3, len(samples))
    rows = math.ceil(len(samples) / cols)
    sheet = Image.new("RGB", (cols * 640, rows * 360), "#EEF3F0")
    for i, sec in enumerate(samples):
        frame = extract_frame(args.ffmpeg, mp4, sec).resize((640, 360), Image.Resampling.LANCZOS)
        sheet.paste(frame, ((i % cols) * 640, (i // cols) * 360))
    sheet_path = args.input / "contact-sheet.jpg"
    sheet.save(sheet_path, quality=92)

    report = {
        "ok": not errors,
        "durationSec": round(dur, 2),
        "sizeMb": round(size_mb, 2),
        "faststart": check_faststart(mp4),
        "contactSheet": str(sheet_path),
        "errors": errors,
    }
    (args.input / "verification.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
