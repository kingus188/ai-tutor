"""Blind paired-page resolution benchmark. See docs/worksheet-budget.md for the protocol."""

import argparse
import concurrent.futures
import json
import random
import re
import shutil
import subprocess
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


PROMPT = """Read the attached mathematics test and answer sheets in attachment order, numbering
images from 1. Pair each TEST with the ANSWER bearing the same printed item ID.
Copy the four values from each, including signs and decimal points. Write stacked
fractions as numerator/denominator and exponents as base^exponent. Use null for a
blank or illegible field. Do not guess or correct the student's marks. Return only
JSON: {"items":[{"id":"...","testPage":1,"answerPage":2,"test":[...],"answer":[...]}]}.
Use strings for every nonblank value. No tools."""


def values(rng):
    return [f"-{rng.randrange(1, 10)}.{rng.randrange(10):01}{rng.randrange(10):01}",
            f"{rng.randrange(2, 10)}/{rng.randrange(11, 20)}",
            f"{rng.randrange(2, 10)}^-{rng.randrange(2, 9)}", str(rng.randrange(101, 999))]


def sheet(item_id, data, answer, font, hand, fine, width, height):
    im = Image.new("L", (width, height), 247)
    pen = ImageDraw.Draw(im)
    def face(size, written=False):
        return ImageFont.truetype(str(hand if written else font), size)
    pen.text((130, 110), ("ANSWER " if answer else "TEST ") + item_id, font=face(90), fill=25)
    sizes = (18, 17, 16, 13) if fine else (35, 34, 31, 21)
    for j, (v, size) in enumerate(zip(data, sizes)):
        y = round((550 + 590 * j) * height / 3200)
        pen.text((160, y), "ABCD"[j] + ".", font=face(48), fill=25)
        pen.line((320, y + 105, 1950, y + 105), fill=160, width=2)
        if v is None:
            continue
        x = round((480 + 111 * j) * width / 2400)
        ink = 102 if answer else 40
        if "/" in v:
            a, b = v.split("/")
            pen.text((x, y), a, font=face(size, answer), fill=ink)
            pen.line((x-3, y+size+3, x+size+10, y+size+3), fill=ink, width=2)
            pen.text((x, y+size+5), b, font=face(size, answer), fill=ink)
        elif "^" in v:
            a, b = v.split("^")
            pen.text((x, y+14), a, font=face(size, answer), fill=ink)
            pen.text((x+size, y), b, font=face(12 if fine else 21, answer), fill=ink)
        else:
            pen.text((x, y), v, font=face(size, answer), fill=ink)
    return im


def generate(args):
    rng = random.Random(args.seed)
    items = []
    edges = sorted({int(case.split("x")[1]) for case in args.cases})
    if not 0 < args.width <= args.height or min(edges) <= 0 or max(edges) > args.height:
        raise ValueError("Choose a positive long edge up to the native portrait height.")
    for i in range(max(int(case.split("x")[0]) for case in args.cases) // 2):
        key = f"Q{rng.randrange(100000, 999999)}"
        test = values(rng)
        answer = [v if rng.randrange(2) else w for v, w in zip(test, values(rng))]
        if i % 3 == 1:
            answer[i % 4] = None
        items.append(dict(id=key, test=test, answer=answer))
        for side, data in (("test", test), ("answer", answer)):
            im = sheet(key, data, side == "answer", args.font, args.hand, args.fine, args.width, args.height)
            for edge in edges:
                path = args.out / str(edge) / f"{key}-{side}.jpg"
                path.parent.mkdir(parents=True, exist_ok=True)
                im.resize((round(edge * args.width / args.height), edge), Image.Resampling.LANCZOS).save(path, quality=85)
    return items


def normalized(v):
    return str(v).translate(str.maketrans({"−": "-", " ": ""})) if v is not None else None


def run(args, items, case, repeat):
    pages, edge = map(int, case.split("x"))
    if pages % 2 or not 2 <= pages <= 30:
        raise ValueError("Use an even page count from 2 to 30.")
    batch = items[:pages // 2]
    answers = list(reversed(batch))
    paths = [args.out / str(edge) / f"{item['id']}-{side}.jpg"
             for side, group in (("test", batch), ("answer", answers)) for item in group]
    path = args.out / f"{case}-{repeat}.txt"
    cmd = [shutil.which("codex"), "exec", "--ephemeral", "--skip-git-repo-check",
           "-C", str(args.out), "-m", "gpt-6.2-sol", "-s", "read-only", "--json", "-o", str(path)]
    for image in paths:
        cmd.extend(["-i", str(image)])
    start = time.monotonic()
    result = subprocess.run([*cmd, "-"], input=PROMPT, capture_output=True, encoding="utf-8",
                            errors="replace", timeout=900)
    result.check_returncode()
    events = [json.loads(s) for s in result.stdout.splitlines() if s.startswith("{")]
    if any(e.get("item", {}).get("type") not in (None, "agent_message", "reasoning")
           for e in events):
        raise RuntimeError("Unexpected tool activity in the blind reading")
    usage = next(e["usage"] for e in events if e.get("type") == "turn.completed")
    raw = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", path.read_text(encoding="utf-8"))
    rows = json.loads(raw)["items"]
    if any(not isinstance(row.get(field), list) or len(row[field]) != 4
           for row in rows for field in ("test", "answer")):
        raise ValueError("Each row must contain exactly four test and four answer fields")
    paired = 0
    correct = 0
    judgments = 0
    for i, item in enumerate(batch):
        matches = [r for r in rows if r.get("id") == item["id"]]
        if len(matches) != 1:
            continue
        row = matches[0]
        paired += (row.get("testPage"), row.get("answerPage")) == (i+1, pages-i)
        for field in ("test", "answer"):
            correct += sum(normalized(a) == b for a, b in zip(row[field], item[field]))
        def verdict(t, a):
            return "unknown" if a is None or t is None else t == a
        judgments += sum(verdict(normalized(t), normalized(a)) == verdict(rt, ra)
                         for t, a, rt, ra in zip(row["test"], row["answer"], item["test"], item["answer"]))
    report = dict(case=case, repeat=repeat, rows=len(rows), pairs=paired, expectedPairs=len(batch),
                  exact=correct, total=8*len(batch), judgments=judgments, totalJudgments=4*len(batch),
                  input=usage["input_tokens"], output=usage["output_tokens"], seconds=round(time.monotonic()-start))
    path.with_suffix(".json").write_text(json.dumps(report), encoding="utf-8")
    print(json.dumps(report), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("out", type=Path)
    p.add_argument("font", type=Path)
    p.add_argument("hand", type=Path)
    p.add_argument("cases", nargs="+", help="PAGESxLONGEDGE")
    p.add_argument("--repeats", type=int, default=2)
    p.add_argument("--seed", type=int, default=20261202)
    p.add_argument("--width", type=int, default=2400)
    p.add_argument("--height", type=int, default=3200)
    p.add_argument("--fine", action="store_true", help="Use 12-18 px labels on native 3200 px sheets")
    args = p.parse_args()
    items = generate(args)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(run, args, items, case, r) for r in range(1, args.repeats+1) for case in args.cases]
        for future in futures:
            future.result()
