#!/usr/bin/env python3
"""Google Search Console on autopilot for thetribalkavalounge.com.

Auth is a service account key at ~/.config/vane/gsc-sa.json. The account has to
be added once as a user on the Search Console property; after that nothing here
needs a browser or a human. Access tokens are minted in process with
cryptography and the standard library, so no client library can break this.

Commands
  sites                 properties this account can read
  submit                resubmit the sitemap
  inspect [--all]       index status per URL
  report                summary: indexed, crawled not indexed, unknown
"""

import argparse
import base64
import json
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

KEY = pathlib.Path.home() / ".config/vane/gsc-sa.json"
ADC = pathlib.Path.home() / ".config/gcloud/application_default_credentials.json"
QUOTA_PROJECT = "content-factory-501400"
SITE = "https://thetribalkavalounge.com/"
SITEMAP = "https://thetribalkavalounge.com/sitemap.xml"
SCOPE = "https://www.googleapis.com/auth/webmasters.readonly"
TOKEN_URI = "https://oauth2.googleapis.com/token"
ROOT = pathlib.Path(__file__).resolve().parent.parent


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def adc_token() -> str | None:
    """User credentials from `gcloud auth application-default login`.

    Preferred over the service account: Search Console only accepts a user that
    can be added to the property, and a service account email is rejected there.
    """
    if not ADC.exists():
        return None
    info = json.loads(ADC.read_text())
    if info.get("type") != "authorized_user":
        return None
    body = urllib.parse.urlencode({
        "grant_type": "refresh_token",
        "client_id": info["client_id"],
        "client_secret": info["client_secret"],
        "refresh_token": info["refresh_token"],
    }).encode()
    request = urllib.request.Request("https://oauth2.googleapis.com/token", data=body, method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode())["access_token"]
    except urllib.error.HTTPError as exc:
        return None


def access_token() -> str:
    token = adc_token()
    if token:
        return token
    if not KEY.exists():
        sys.exit(f"Missing service account key at {KEY}")
    info = json.loads(KEY.read_text())
    now = int(time.time())
    header = _b64(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    claims = _b64(json.dumps({
        "iss": info["client_email"],
        "scope": SCOPE,
        "aud": info.get("token_uri", TOKEN_URI),
        "iat": now,
        "exp": now + 3600,
    }).encode())
    signing_input = f"{header}.{claims}".encode()
    private_key = serialization.load_pem_private_key(info["private_key"].encode(), password=None)
    signature = private_key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
    assertion = f"{header}.{claims}.{_b64(signature)}"
    body = urllib.parse.urlencode({
        "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
        "assertion": assertion,
    }).encode()
    request = urllib.request.Request(TOKEN_URI, data=body, method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode())["access_token"]
    except urllib.error.HTTPError as exc:
        sys.exit(f"Token exchange failed: {exc.code} {exc.read().decode()[:300]}")


def call(token: str, method: str, url: str, payload: Any = None) -> tuple[int, Any]:
    headers = {"Authorization": f"Bearer {token}", "x-goog-user-project": QUOTA_PROJECT}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode()
            return response.status, (json.loads(raw) if raw.strip() else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode()
        try:
            return exc.code, json.loads(raw)
        except json.JSONDecodeError:
            return exc.code, {"raw": raw[:400]}


def sitemap_urls() -> list[str]:
    xml = (ROOT / "dist" / "sitemap.xml").read_text()
    return re.findall(r"<loc>([^<]+)</loc>", xml)


def inspect_one(token: str, url: str) -> dict:
    status, body = call(token, "POST",
                        "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
                        {"inspectionUrl": url, "siteUrl": SITE})
    if status != 200:
        detail = ""
        if isinstance(body, dict) and isinstance(body.get("error"), dict):
            detail = body["error"].get("message", "")
        return {"url": url, "error": status, "detail": detail or str(body)[:200]}
    result = (body or {}).get("inspectionResult", {}).get("indexStatusResult", {})
    return {
        "url": url,
        "verdict": result.get("verdict"),
        "coverage": result.get("coverageState"),
        "lastCrawl": result.get("lastCrawlTime"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["sites", "submit", "inspect", "report"])
    parser.add_argument("--all", action="store_true")
    parser.add_argument("urls", nargs="*")
    args = parser.parse_args()

    token = access_token()

    if args.command == "sites":
        status, body = call(token, "GET", "https://www.googleapis.com/webmasters/v3/sites")
        print(status, json.dumps(body)[:900] if body else "")
        return 0 if status == 200 else 1

    if args.command == "submit":
        site = urllib.parse.quote(SITE, safe="")
        feed = urllib.parse.quote(SITEMAP, safe="")
        status, body = call(token, "PUT",
                            f"https://www.googleapis.com/webmasters/v3/sites/{site}/sitemaps/{feed}", {})
        print("submit sitemap:", status, json.dumps(body)[:300] if body else "")
        return 0 if status in (200, 204) else 1

    urls = args.urls or (sitemap_urls() if args.all else [])
    if not urls:
        sys.exit("pass --all or explicit URLs")

    rows = [inspect_one(token, url) for url in urls]
    errors = [row for row in rows if "error" in row]

    if args.command == "inspect":
        for row in rows:
            if "error" in row:
                print(f"{row['url']}\tERROR {row['error']}\t{row['detail']}")
            else:
                print(f"{row['url']}\t{row['verdict']}\t{row['coverage']}\t{row['lastCrawl'] or 'never'}")
        return 0 if not errors else 1

    if errors:
        print(f"{len(errors)} of {len(rows)} inspections failed. First: {json.dumps(errors[0])[:400]}")
        return 1
    buckets: dict[str, list[str]] = {}
    for row in rows:
        buckets.setdefault(row.get("coverage") or row.get("verdict") or "unknown", []).append(row["url"])
    for coverage, group in sorted(buckets.items(), key=lambda item: -len(item[1])):
        print(f"{len(group):3d}  {coverage}")
    out = pathlib.Path.home() / ".hermes/cache/scratch/gsc-report.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(rows, indent=2))
    print(f"\nfull detail: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
