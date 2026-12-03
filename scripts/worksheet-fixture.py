"""Generate a reproducible, synthetic paired exam for the worksheet budget benchmark.

Usage: python scripts/worksheet-fixture.py OUTPUT_DIR FONT.ttf
Requires Pillow. No student material is used. Body files use the public wire format.
"""

import base64
import io
import json
import random
import sys
import uuid
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def page(index, answers, font_path):
    width, height = 1920, 2560
    rng = random.Random(index + 15 * answers)
    # Mild scan grain exercises the byte budget independently of the printed text.
    noise = Image.frombytes("L", (width, height), rng.randbytes(width * height))
    sheet = noise.point([218 + level // 8 for level in range(256)])
    draw = ImageDraw.Draw(sheet)
    heading = ImageFont.truetype(font_path, 54)
    regular = ImageFont.truetype(font_path, 38)
    fine = ImageFont.truetype(font_path, 21)
    label = "ANSWER SHEET" if answers else "MATHEMATICS EXAM"
    draw.text((140, 160), label, font=heading, fill=25)
    draw.text((140, 330), f"Question {index}", font=regular, fill=30)
    value = index + 0.25
    if answers:
        draw.text((140, 490), "Student's final answer", font=regular, fill=30)
        attempt = (-value if index % 3 == 1 else value) if index % 3 else None
        if attempt is not None:
            draw.text((160, 650), f"{attempt:g}", font=fine, fill=87)
        draw.line((140, 694, 880, 694), fill=120, width=2)
    else:
        draw.text((140, 490), "Evaluate the expression below.", font=regular, fill=30)
        draw.text((160, 650), f"-( {index} + 0.25 )", font=fine, fill=78)
    return sheet


def main():
    root = Path(sys.argv[1])
    font_path = sys.argv[2]
    cases = [(960, 85), (1707, 55), (1707, 85), (1707, 95), (2560, 85)]
    batches = {case: [] for case in cases}
    for answers in (False, True):
        for index in range(1, 16):
            sheet = page(index, answers, font_path)
            for edge, quality in cases:
                directory = root / f"{edge}-q{quality}"
                directory.mkdir(parents=True, exist_ok=True)
                image = sheet.resize((round(sheet.width * edge / sheet.height), edge), Image.Resampling.LANCZOS)
                encoded = io.BytesIO()
                image.save(encoded, format="JPEG", quality=quality)
                number = index + 15 * answers
                data = encoded.getvalue()
                (directory / f"{number:02}.jpg").write_bytes(data)
                batches[edge, quality].append(dict(
                    sourceId=str(uuid.UUID(int=number, version=4)),
                    width=image.width, height=image.height, regions=[],
                    dataUrl="data:image/jpeg;base64," + base64.b64encode(data).decode(),
                ))
    for (edge, quality), images in batches.items():
        directory = root / f"{edge}-q{quality}"
        for count in (2, 30):
            subset = [images[0], images[15]] if count == 2 else images
            body = json.dumps({"images": subset}, separators=(",", ":")).encode()
            (directory / f"body-{count}.json").write_bytes(body)
            print(edge, quality, count, len(body))


if __name__ == "__main__":
    main()
