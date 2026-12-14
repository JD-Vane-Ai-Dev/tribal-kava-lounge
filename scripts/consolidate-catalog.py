"""Consolidate the Daily Kava catalogue: drop merged posts, rebuild survivors.

Thin articles were folded into deeper pages. This removes the retired slugs from
the catalogue and rebuilds each surviving entry from its checked draft, so the
live body, the bound content hash and the sitemap all agree.
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "daily-engine"))

import auto_publish  # noqa: E402

CATALOG = ROOT / "daily-kava.js"

RETIRED = [
    "two-dollar-kava-tuesday-west-palm-beach",
    "private-events-west-palm-beach-alcohol-free",
    "alcohol-free-date-night-west-palm-beach",
    "late-night-study-spot-west-palm-beach",
    "things-to-do-west-palm-beach-after-9-pm",
    "non-alcoholic-nightlife-west-palm-beach",
    "kava-bar-west-palm-beach-first-visit",
    "kava-near-lake-worth-greenacres-palm-springs-haverhill",
    "crafted-kava-drinks",
    "how-to-make-kratom-tea-taste-delicious",
]

REBUILT = [
    "weekly-events-west-palm-beach-kava-lounge",
    "late-night-kava-west-palm-beach",
    "first-time-kava-lounge-faq",
    "traditional-kava-shell-sizes-tribal",
    "kratom-tea-at-a-kava-bar",
]

get_posts = (
    "const fs=require('node:fs'),vm=require('node:vm');"
    "const code=fs.readFileSync(process.argv[1],'utf8');"
    "const posts=vm.runInNewContext(code+';dailyKavaPosts',{}, {timeout:1000});"
    "if(!Array.isArray(posts))throw Error('Invalid catalogue');"
    "process.stdout.write(JSON.stringify(posts));"
)

raw = CATALOG.read_text()
posts = json.loads(subprocess.run(["node", "-e", get_posts, str(CATALOG)],
                                  check=True, capture_output=True, text=True).stdout)
before = {post["slug"] for post in posts}

# Idempotent: a second run simply finds nothing to retire.
already_retired = [slug for slug in RETIRED if slug not in before]

kept = [post for post in posts if post["slug"] not in set(RETIRED)]
by_slug = {post["slug"]: index for index, post in enumerate(kept)}

for slug in REBUILT:
    draft = ROOT / "daily-engine" / "drafts" / f"{slug}.md"
    if not draft.exists():
        raise SystemExit(f"missing draft for {slug}")
    text = draft.read_text()
    fresh = auto_publish.create_post(draft, text, [])
    # The entry's evidence is the manuscript's own source list, always.
    fresh["sourceUrls"] = [item["url"] for item in json.loads(text[4:].partition("\n---\n")[0]).get("sources", [])]
    if slug in by_slug:
        kept[by_slug[slug]] = fresh
    else:
        kept.append(fresh)

start = raw.index("[")
depth = 0
end = start
for position in range(start, len(raw)):
    if raw[position] == "[":
        depth += 1
    elif raw[position] == "]":
        depth -= 1
        if depth == 0:
            end = position + 1
            break

header = raw[:raw.index("const dailyKavaPosts")]
output = header + "const dailyKavaPosts = " + json.dumps(kept, indent=2, ensure_ascii=False) + raw[end:]
CATALOG.write_text(output)

print(f"catalogue: {len(posts)} -> {len(kept)} posts")
print("retired:", ", ".join(RETIRED))
print("rebuilt:", ", ".join(REBUILT))
