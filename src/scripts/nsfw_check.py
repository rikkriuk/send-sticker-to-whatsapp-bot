import json
import os
import sys
import tempfile
from PIL import Image, ImageSequence

try:
    from nudenet import NudeDetector
except ImportError as exc:
    sys.stderr.write(f"nudenet import failed: {exc}\n")
    sys.stderr.flush()
    sys.exit(2)

UNSAFE_THRESHOLDS = {
    "FEMALE_GENITALIA_EXPOSED": 0.50,
    "MALE_GENITALIA_EXPOSED": 0.50,
    "ANUS_EXPOSED": 0.50,
    "FEMALE_BREAST_EXPOSED": 0.55,
    "BUTTOCKS_EXPOSED": 0.65,
}

IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp")

detector = NudeDetector()
print(json.dumps({"ready": True}), flush=True)


def sample_indices(total: int) -> list[int]:
    if total <= 1:
        return [0]
    if total == 2:
        return [0, 1]
    return [0, total // 2, total - 1]


def check_file_with_detector(file_path: str) -> tuple[bool, str | None, float]:
    detections = detector.detect(file_path)
    for item in detections:
        cls = item.get("class")
        score = float(item.get("score", 0.0))
        threshold = UNSAFE_THRESHOLDS.get(cls)
        if threshold is not None and score >= threshold:
            return True, cls, score
    return False, None, 0.0


def frame_to_rgb(frame: Image.Image) -> Image.Image:
    if frame.mode in ("RGBA", "LA") or (frame.mode == "P" and "transparency" in frame.info):
        rgba = frame.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.split()[3])
        return background
    return frame.convert("RGB")


def check_image_path(image_path: str) -> tuple[bool, str | None, float]:
    with Image.open(image_path) as img:
        n_frames = getattr(img, "n_frames", 1)
        indices = set(sample_indices(n_frames))
        for idx, frame in enumerate(ImageSequence.Iterator(img)):
            if idx not in indices:
                continue
            rgb_frame = frame_to_rgb(frame)
            tmp_path = None
            try:
                with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tmp:
                    tmp_path = tmp.name
                rgb_frame.save(tmp_path, format="JPEG", quality=90)
                is_nsfw, cls, score = check_file_with_detector(tmp_path)
                if is_nsfw:
                    return True, cls, score
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass
    return False, None, 0.0


def check_dir_path(dir_path: str) -> tuple[bool, str | None, float]:
    files = sorted(
        f for f in os.listdir(dir_path)
        if f.lower().endswith(IMAGE_EXTENSIONS)
    )
    if not files:
        return False, None, 0.0

    for idx in sample_indices(len(files)):
        file_path = os.path.join(dir_path, files[idx])
        is_nsfw, cls, score = check_file_with_detector(file_path)
        if is_nsfw:
            return True, cls, score
    return False, None, 0.0


for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue

    req_id = None
    try:
        payload = json.loads(line)
        req_id = payload.get("id")
        req_type = payload.get("type")
        target_path = payload.get("path")

        if req_type == "dir":
            is_nsfw, cls, score = check_dir_path(target_path)
        else:
            is_nsfw, cls, score = check_image_path(target_path)

        print(
            json.dumps({
                "id": req_id,
                "nsfw": is_nsfw,
                "label": cls,
                "score": score,
            }),
            flush=True,
        )
    except Exception as exc:
        print(
            json.dumps({
                "id": req_id,
                "nsfw": False,
                "error": str(exc),
            }),
            flush=True,
        )
