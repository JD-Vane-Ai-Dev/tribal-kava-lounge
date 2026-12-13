"""Bedrock writer: offline tests for configuration, signing and response handling."""
import json
import unittest
from unittest.mock import patch

import bedrock_writer
from bedrock_writer import (BedrockWriter, WriterConnectionError, configured, converse_payload,
                            parse_response, settings, sign_request, signing_key)

API_ENV = {
    "AWS_REGION": "us-east-1",
    "BEDROCK_MODEL_ID": "amazon.nova-pro-v1:0",
    "AWS_ACCESS_KEY_ID": "AKIATESTKEY",
    "AWS_SECRET_ACCESS_KEY": "testsecret",
}
ARTICLE = {"metadata": {"title": "Kava in West Palm Beach"}, "body": "# Heading\nText."}


class FakeResponse:
    def __init__(self, status, payload):
        self.status = status
        self._payload = json.dumps(payload).encode()

    def read(self, _limit=None):
        return self._payload


class FakeConnection:
    def __init__(self, response):
        self.response = response
        self.sent = {}

    def putrequest(self, method, path, **kwargs):
        self.sent["method"] = method
        self.sent["path"] = path

    def putheader(self, name, value):
        self.sent.setdefault("headers", {})[name.lower()] = value

    def endheaders(self, body):
        self.sent["body"] = body

    def getresponse(self):
        return self.response

    def close(self):
        pass


def converse_ok(content=json.dumps(ARTICLE), stop="end_turn"):
    return {"output": {"message": {"content": [{"text": content}]}},
            "stopReason": stop,
            "usage": {"inputTokens": 120, "outputTokens": 300, "totalTokens": 420}}


class ConfigurationTests(unittest.TestCase):
    def test_requires_credentials_and_model(self):
        # Never let the developer's ~/.aws/credentials satisfy a test.
        missing = {"AWS_SHARED_CREDENTIALS_FILE": "/nonexistent/credentials"}
        self.assertFalse(configured(missing))
        self.assertFalse(configured({**missing, "AWS_ACCESS_KEY_ID": "a"}))
        # Key + secret + the default model id is a complete configuration.
        self.assertTrue(configured({**missing, "AWS_ACCESS_KEY_ID": "a", "AWS_SECRET_ACCESS_KEY": "b"}))
        self.assertFalse(configured({**API_ENV, "BEDROCK_MODEL_ID": "bad model!"}))

    def test_defaults_are_region_and_nova_profile(self):
        cfg = settings({"AWS_ACCESS_KEY_ID": "a", "AWS_SECRET_ACCESS_KEY": "b"})
        self.assertEqual(cfg["region"], "us-east-1")
        self.assertTrue(cfg["model"])

    def test_aws_region_falls_back_to_default_region(self):
        self.assertEqual(settings({"AWS_DEFAULT_REGION": "us-west-2"})["region"], "us-west-2")

    def test_constructor_rejects_missing_credentials(self):
        with self.assertRaises(WriterConnectionError):
            BedrockWriter({"BEDROCK_MODEL_ID": "amazon.nova-pro-v1:0",
                           "AWS_SHARED_CREDENTIALS_FILE": "/nonexistent/credentials"})

    def test_constructor_rejects_bad_model(self):
        with self.assertRaises(WriterConnectionError):
            BedrockWriter({**API_ENV, "BEDROCK_MODEL_ID": "bad model!"})


class SigningTests(unittest.TestCase):
    def test_signing_key_is_deterministic_and_secret_bound(self):
        first = signing_key("secret", "20261213", "us-east-1")
        self.assertEqual(first, signing_key("secret", "20261213", "us-east-1"))
        self.assertNotEqual(first, signing_key("other", "20261213", "us-east-1"))

    def test_headers_carry_scope_and_session_token(self):
        headers = sign_request("POST", "bedrock-runtime.us-east-1.amazonaws.com",
                               "/model/amazon.nova-pro-v1%3A0/converse", b"{}", "us-east-1",
                               {"key": "AKIA", "secret": "s", "token": "session"})
        self.assertIn("x-amz-security-token", headers)
        self.assertTrue(headers["authorization"].startswith("AWS4-HMAC-SHA256 Credential=AKIA/"))
        self.assertIn("SignedHeaders=content-type;host;x-amz-date;x-amz-security-token", headers["authorization"])

    def test_without_session_token_header_is_absent(self):
        headers = sign_request("POST", "h", "/p", b"{}", "us-east-1", {"key": "AKIA", "secret": "s"})
        self.assertNotIn("x-amz-security-token", headers)


class PayloadTests(unittest.TestCase):
    def test_payload_keeps_json_instruction_and_token_cap(self):
        payload = converse_payload("system", "user", 512)
        self.assertEqual(payload["inferenceConfig"]["maxTokens"], 512)
        self.assertIn("Return one JSON object only.", payload["system"][0]["text"])
        self.assertEqual(payload["messages"][0]["content"][0]["text"], "user")


class ParseTests(unittest.TestCase):
    def test_parses_plain_and_fenced_json(self):
        self.assertEqual(parse_response(converse_ok()), ARTICLE)
        fenced = "Here you go:\n```json\n" + json.dumps(ARTICLE) + "\n```"
        self.assertEqual(parse_response(converse_ok(fenced)), ARTICLE)

    def test_rejects_truncated_or_empty(self):
        for stop in ("max_tokens", "content_filtered", None):
            with self.assertRaises(WriterConnectionError):
                parse_response(converse_ok(stop=stop))
        with self.assertRaises(WriterConnectionError):
            parse_response({"output": {"message": {"content": []}}, "stopReason": "end_turn"})

    def test_rejects_non_object(self):
        with self.assertRaises(WriterConnectionError):
            parse_response(converse_ok("[1,2,3]"))


class CompleteTests(unittest.TestCase):
    def _writer(self, response):
        client = BedrockWriter(API_ENV)
        fake = FakeConnection(response)
        return client, fake

    def test_successful_call_signs_encoded_path_but_sends_literal(self):
        client, fake = self._writer(FakeResponse(200, converse_ok()))
        with patch.object(bedrock_writer.http.client, "HTTPSConnection", return_value=fake):
            result = client.complete("system", "user", max_tokens=200)
        self.assertEqual(result, ARTICLE)
        # ':' stays literal on the wire, but SigV4 signed the %3A form.
        self.assertEqual(fake.sent["path"], "/model/amazon.nova-pro-v1:0/converse")
        self.assertIn("Signature=", fake.sent["headers"]["authorization"])
        self.assertEqual(client.usage["totalTokens"], 420)
        self.assertEqual(client.call_count, 1)

    def test_http_error_fails_closed(self):
        client, fake = self._writer(FakeResponse(403, {"message": "denied"}))
        with patch.object(bedrock_writer.http.client, "HTTPSConnection", return_value=fake):
            with self.assertRaises(WriterConnectionError):
                client.complete("system", "user")

    def test_call_limit_is_three(self):
        client, fake = self._writer(FakeResponse(200, converse_ok()))
        with patch.object(bedrock_writer.http.client, "HTTPSConnection", return_value=fake):
            for _ in range(3):
                client.complete("system", "user")
            with self.assertRaises(WriterConnectionError):
                client.complete("system", "user")

    def test_rejects_empty_instructions_and_bad_limits(self):
        client, fake = self._writer(FakeResponse(200, converse_ok()))
        with patch.object(bedrock_writer.http.client, "HTTPSConnection", return_value=fake):
            with self.assertRaises(WriterConnectionError):
                client.complete("  ", "user")
            with self.assertRaises(WriterConnectionError):
                client.complete("system", "user", max_tokens=0)


if __name__ == "__main__":
    unittest.main()
