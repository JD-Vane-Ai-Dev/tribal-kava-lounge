"""Replace a published catalogue entry with the exact text of its manuscript.

Used after a manuscript's punctuation changes, so the live body and the bound
content hash agree with the draft again.
"""
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "daily-engine"))

import auto_publish  # noqa: E402

CATALOG = ROOT / "daily-kava.js"
get_posts = (
    "const fs=require('node:fs'),vm=require('node:vm');"
    "const code=fs.readFileSync(process.argv[1],'utf8');"
    "const posts=vm.runInNewContext(code+';dailyKavaPosts',{}, {timeout:1000});"
    "if(!Array.isArray(posts))throw Error('Invalid catalogue');"
    "process.stdout.write(JSON.stringify(posts));"
)

posts = json.loads(subprocess.run(["node", "-e", get_posts, str(CATALOG)], check=True, capture_output=True, text=True).stdout)
by_slug = {post["slug"]: index for index, post in enumerate(posts)}

updated = []
for slug in sys.argv[1:]:
    path = ROOT / "daily-engine" / "drafts" / f"{slug}.md"
    markdown = path.read_text()
    fresh = auto_publish.create_post(path, markdown, [] )
    if slug not in by_slug:
        raise SystemExit(f"{slug} is not in the catalogue")
    index = by_slug[slug]
    fresh["sourceUrls"] = posts[index].get("sourceUrls", [])
    posts[index] = fresh
    updated.append(slug)

header = CATALOG.read_text()
start = header.index("[")
depth = 0
end = start
for i in range(start, len(header)):
    if header[i] == "[":
        depth += 1
    elif header[i] == "]":
        depth -= 1
        if depth == 0:
            end = i + 1
            break
output = header[:header.index("const dailyKavaPosts")] + "const dailyKavaPosts = " + json.dumps(posts, indent=2, ensure_ascii=False) + header[end:]
CATALOG.write_text(output)
print("refreshed:", ", ".join(updated))
