"""Check a worksheet-fixture.py model response against its independent answer key.

Usage: python scripts/worksheet-check.py BODY.json RESPONSE.json FONT.ttf
Accepts AI Tutor HTTP JSON or a raw model JSON object with a questions array.
"""

import json
import re
import sys
import uuid
from pathlib import Path

from PIL import ImageFont


def check(body, response, font_path):
    sources = [item["sourceId"] for item in body["images"]]
    count = len(sources) // 2
    font = ImageFont.truetype(font_path, 21)
    questions = response["questions"]
    readings = []
    for q in questions:
        match = re.fullmatch(r"(?:Question\s+)?(\d+)[.)]?", str(q.get("questionNumber")), re.I)
        readings.append(int(match[1]) if match else None)
    if readings != list(range(1, count + 1)):
        raise ValueError(f"unexpected question sequence: {readings}")
    for i, q in enumerate(questions, 1):
        expected = ["unknown", "correct", "incorrect"][i % 3]
        value = i + 0.25
        expected_answer = None if i % 3 == 0 else (-value if i % 3 == 1 else value)
        if q["outcome"] != expected:
            raise ValueError(f"question {i}: outcome")
        for field, number in [("studentAnswer", expected_answer), ("referenceAnswer", -value)]:
            text = (q.get(field) or "").replace("−", "-")
            if number is None:
                if text:
                    raise ValueError(f"question {i}: expected blank student answer")
            elif not re.search(rf"(?<![\d.+-]){re.escape(str(number))}(?![\d.])", text):
                raise ValueError(f"question {i}: {field} missing expected signed decimal")
        page_ids = [str(uuid.UUID(int=n, version=4)) for n in (i, i + 15)]
        if list(dict.fromkeys(r["sourceId"] for r in q["regions"])) != page_ids:
            raise ValueError(f"question {i}: incorrect or unordered sources")
        for src, text in zip(page_ids, [f"-( {i} + 0.25 )", str(expected_answer)]):
            if src == page_ids[1] and expected_answer is None:
                continue
            left, top, right, bottom = font.getbbox(text)
            x = (160 + (left + right) / 2) / 1920
            y = (650 + (top + bottom) / 2) / 2560
            if not any(r["sourceId"] == src and r["x0"] <= x <= r["x1"]
                       and r["y0"] <= y <= r["y1"] for r in q["regions"]):
                raise ValueError(f"question {i}: missing center of expression or answer")
    print(f"PASS: {count} questions, signed decimals, outcomes, ordered sources and region centers")


if __name__ == "__main__":
    check(*(json.loads(Path(path).read_bytes()) for path in sys.argv[1:3]), sys.argv[3])
