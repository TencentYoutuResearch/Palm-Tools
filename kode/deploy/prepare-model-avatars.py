"""Offline, not part of packaging. Requires ffmpeg with libx264.

uv run --with pillow deploy/prepare-model-avatars.py /path/to/avatars/gallery
"""
from collections import Counter
from pathlib import Path
import subprocess
import sys

from PIL import Image


MODELS = "Claude DeepSeek GLM GPT Gemini Grok Kimi MiniMax Qwen 混元 豆包".split()
OUTPUT = Path(__file__).resolve().parent / "resources/avatars/gallery"


def totals(gallery):
    sizes = Counter()
    for model in MODELS:
        folder = gallery / (model + "娘")
        for path in folder.rglob("*"):
            if path.is_file():
                sizes[path.relative_to(folder).parts[0]] += path.stat().st_size
    print(gallery, dict(sizes), sum(sizes.values()), flush=True)


def resize(source, target, size, quality):
    with Image.open(source) as image:
        if image.width * size[1] != image.height * size[0]:
            raise ValueError(f"Unexpected aspect ratio: {source}")
        image.resize(size, Image.Resampling.LANCZOS).save(target, quality=quality, method=6)


def prepare(gallery):
    totals(gallery)
    for model in MODELS:
        source = gallery / (model + "娘")
        target = OUTPUT / source.name
        for state in ("idle", "running", "awaiting", "error"):
            variant = source / state if state == "idle" else source / state / "01"
            (target / state).mkdir(parents=True, exist_ok=True)
            for i in range(1, 5):
                resize(variant / f"frame-{i:02}.png", target / state / f"frame-{i:02}.webp",
                       (256, 256), 86)
        resize(source / "background.png", target / "background.webp", (1280, 720), 80)
        subprocess.run([
            "ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", source / "background.mp4",
            "-map", "0:v:0", "-map_metadata", "-1", "-vf", "scale=960:540:flags=lanczos",
            "-c:v", "libx264", "-threads", "4", "-preset", "slow", "-crf", "24",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart", target / "background.mp4",
        ], check=True)
    totals(OUTPUT)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
