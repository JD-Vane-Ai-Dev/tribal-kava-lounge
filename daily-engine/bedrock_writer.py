"""Bounded AWS Bedrock (Converse API) JSON client; standard library only.

Configuration (environment):
  AWS_REGION                 required in practice (defaults to us-east-1)
  BEDROCK_MODEL_ID           inference profile or model id, e.g. us.anthropic.claude-sonnet-4-6
  BEDROCK_REVIEW_MODEL_ID    optional second model for review passes
  AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN   credentials
  AWS_PROFILE                optional profile name from ~/.aws/credentials

Credentials may also come from an OIDC-assumed role exported into the environment
(aws-actions/configure-aws-credentials). No third-party packages, no retry loop,
and no Azure dependency.
"""
from __future__ import annotations

import configparser
import hashlib
import hmac
import http.client
import json
import os
import re
import urllib.parse
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path

MAX_CALLS = 3
MAX_COMPLETION_TOKENS = 12000
MAX_INPUT_BYTES = 120_000
MAX_RESPONSE_BYTES = 256_000
REQUEST_TIMEOUT_SECONDS = 180
SERVICE = "bedrock"
DEFAULT_REGION = "us-east-1"
DEFAULT_MODEL_ID = "us.anthropic.claude-sonnet-4-6"

_MODEL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")


class WriterConnectionError(RuntimeError):
    """Safe-to-display connection or model-output failure."""


def _credentials(environ: Mapping[str, str]) -> dict[str, str]:
    key = environ.get("AWS_ACCESS_KEY_ID", "").strip()
    secret = environ.get("AWS_SECRET_ACCESS_KEY", "").strip()
    token = environ.get("AWS_SESSION_TOKEN", "").strip()
    if key and secret:
        return {"key": key, "secret": secret, "token": token}
    profile = environ.get("AWS_PROFILE", "").strip() or "default"
    creds_path = Path(environ.get("AWS_SHARED_CREDENTIALS_FILE", "") or Path.home() / ".aws" / "credentials")
    if not creds_path.exists():
        return {}
    parser = configparser.RawConfigParser()
    try:
        parser.read(creds_path)
        section = parser[profile]
    except (configparser.Error, KeyError):
        return {}
    return {
        "key": (section.get("aws_access_key_id") or "").strip(),
        "secret": (section.get("aws_secret_access_key") or "").strip(),
        "token": (section.get("aws_session_token") or "").strip(),
    }


def settings(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    region = (env.get("AWS_REGION") or env.get("AWS_DEFAULT_REGION") or DEFAULT_REGION).strip()
    model = (env.get("BEDROCK_MODEL_ID") or DEFAULT_MODEL_ID).strip()
    review = (env.get("BEDROCK_REVIEW_MODEL_ID") or "").strip()
    return {"region": region, "model": model, "review": review}


def configured(environ: Mapping[str, str] | None = None) -> bool:
    """Presence only: this does not prove access, configuration validity or credit."""
    env = os.environ if environ is None else environ
    creds = _credentials(env)
    model = settings(env)["model"]
    return bool(creds.get("key") and creds.get("secret") and _MODEL_RE.fullmatch(model))


def _sign(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


def signing_key(secret: str, date_stamp: str, region: str, service: str = SERVICE) -> bytes:
    k_date = _sign(("AWS4" + secret).encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, service)
    return _sign(k_service, "aws4_request")


def sign_request(method: str, host: str, path: str, body: bytes, region: str,
                 creds: Mapping[str, str], now: datetime | None = None) -> dict[str, str]:
    """Return the SigV4 headers for one Bedrock request."""
    moment = now or datetime.now(timezone.utc)
    amz_date = moment.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = moment.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest()
    headers = {"content-type": "application/json", "host": host, "x-amz-date": amz_date}
    if creds.get("token"):
        headers["x-amz-security-token"] = creds["token"]
    signed_headers = ";".join(sorted(headers))
    canonical_headers = "".join(f"{name}:{headers[name]}\n" for name in sorted(headers))
    canonical_request = "\n".join([
        method, path, "", canonical_headers, signed_headers, payload_hash,
    ])
    scope = f"{date_stamp}/{region}/{SERVICE}/aws4_request"
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256", amz_date, scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])
    signature = hmac.new(signing_key(creds["secret"], date_stamp, region),
                         string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    headers["authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={creds['key']}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return headers


def converse_payload(system: str, user: str, max_tokens: int) -> dict:
    return {
        "system": [{"text": system + "\nReturn one JSON object only."}],
        "messages": [{"role": "user", "content": [{"text": user}]}],
        "inferenceConfig": {"maxTokens": max_tokens, "temperature": 0.4},
    }


def parse_response(result: Mapping) -> dict:
    stop = result.get("stopReason")
    if stop not in {"end_turn", "stop_sequence"}:
        raise WriterConnectionError("Bedrock writer did not finish a complete article response.")
    message = (result.get("output") or {}).get("message") or {}
    parts = message.get("content") or []
    text = "".join(part.get("text", "") for part in parts if isinstance(part, dict)).strip()
    if not text:
        raise WriterConnectionError("Bedrock writer returned no article JSON.")
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        fenced = re.search(r"\{[\s\S]*\}", text)
        if not fenced:
            raise WriterConnectionError("Bedrock writer content was not a JSON object.") from None
        try:
            parsed = json.loads(fenced.group(0))
        except json.JSONDecodeError:
            raise WriterConnectionError("Bedrock writer content was not a JSON object.") from None
    if not isinstance(parsed, dict):
        raise WriterConnectionError("Bedrock writer content was not a JSON object.")
    return parsed


class BedrockWriter:
    """One JSON object per call, bounded to MAX_CALLS attempts per run."""

    def __init__(self, environ: Mapping[str, str] | None = None):
        env = os.environ if environ is None else environ
        self.config = settings(env)
        if not _MODEL_RE.fullmatch(self.config["model"]):
            raise WriterConnectionError("BEDROCK_MODEL_ID must name a valid model or inference profile.")
        self.credentials = _credentials(env)
        if not (self.credentials.get("key") and self.credentials.get("secret")):
            raise WriterConnectionError("AWS credentials are not configured for the Bedrock writer.")
        self.region = self.config["region"]
        self.call_count = 0
        self.usage = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}

    def complete(self, system: str, user: str, max_tokens: int = 4000, deployment: str | None = None) -> dict:
        if self.call_count >= MAX_CALLS:
            raise WriterConnectionError("Writer reached its three-call run limit.")
        if type(max_tokens) is not int or not 1 <= max_tokens <= MAX_COMPLETION_TOKENS:
            raise WriterConnectionError("Writer completion token limit must be between 1 and 12000.")
        if not isinstance(system, str) or not system.strip() or not isinstance(user, str) or not user.strip():
            raise WriterConnectionError("Writer requires nonempty system and user instructions.")
        model = (deployment or self.config["model"]).strip()
        if not _MODEL_RE.fullmatch(model):
            raise WriterConnectionError("BEDROCK_MODEL_ID must name a valid model or inference profile.")
        size = len(system.encode("utf-8")) + len(user.encode("utf-8"))
        if size > MAX_INPUT_BYTES:
            raise WriterConnectionError("Writer input exceeded its size limit.")

        host = f"bedrock-runtime.{self.region}.amazonaws.com"
        # Sign the percent-encoded path, but put the literal path on the wire:
        # Bedrock canonicalises ':' itself, and double-encoding fails SigV4.
        signed_path = "/model/" + urllib.parse.quote(model, safe="") + "/converse"
        wire_path = "/model/" + model + "/converse"
        body = json.dumps(converse_payload(system, user, max_tokens), ensure_ascii=False).encode("utf-8")
        headers = sign_request("POST", host, signed_path, body, self.region, self.credentials)
        self.call_count += 1
        connection = http.client.HTTPSConnection(host, timeout=REQUEST_TIMEOUT_SECONDS)
        try:
            connection.putrequest("POST", wire_path, skip_host=True, skip_accept_encoding=True)
            for name, value in headers.items():
                connection.putheader(name, value)
            connection.putheader("content-length", str(len(body)))
            connection.endheaders(body)
            response = connection.getresponse()
            raw = response.read(MAX_RESPONSE_BYTES + 1)
            status = response.status
        except (OSError, http.client.HTTPException):
            raise WriterConnectionError("Bedrock writer could not reach AWS.") from None
        finally:
            connection.close()
        if status != 200:
            raise WriterConnectionError(f"Bedrock writer request failed with HTTP {status}.")
        if len(raw) > MAX_RESPONSE_BYTES:
            raise WriterConnectionError("Bedrock writer response exceeded its size limit.")
        try:
            result = json.loads(raw)
        except json.JSONDecodeError:
            raise WriterConnectionError("Bedrock writer returned unreadable JSON.") from None
        usage = result.get("usage") or {}
        if isinstance(usage, dict):
            for key in self.usage:
                count = usage.get(key, 0)
                if type(count) is int and count >= 0:
                    self.usage[key] += count
        return parse_response(result)
