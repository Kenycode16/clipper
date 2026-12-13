import io
import json
import os
import socket
import tempfile
import unittest
import wave
from email.message import Message
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.response import addinfourl

from flask import Request
from werkzeug.formparser import parse_form_data

from server import create_app
from transcription import LANGUAGES, MAX_TRANSCRIPT_BYTES, MAX_WAV_BYTES, model_settings


def wav(seconds=1):
    stream = io.BytesIO()
    with wave.open(stream, "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        audio.writeframes(bytes(32000 * seconds))
    return stream.getvalue()


class TranscriptionTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.asr = Mock()
        self.asr.available.return_value = True
        self.asr.transcribe.return_value = (
            iter([SimpleNamespace(start=0.1, end=1.2, text=" برشة ça va ")]),
            "ar",
        )
        app = create_app({
            "TESTING": True,
            "VOD_WORK_DIR": work.name,
            "CLIPPER_ASR_MODEL": "small",
            "CLIPPER_ASR_MODEL_AR_TN": "/models/tunisian",
        }, asr=self.asr)
        store = app.extensions["account_store"]
        user = store.upsert_oauth_user("google", "sub", "Alice", "alice@example.com")
        token, _ = store.create_session(user["id"])
        self.headers = {"Authorization": f"Bearer {token}"}
        self.client = app.test_client()

    def post(self, code="ar-TN", data=None):
        return self.client.post(
            f"/v1/transcribe?language={code}", data=wav() if data is None else data,
            content_type="audio/wav", headers=self.headers,
        )

    def test_authentication_and_catalog(self):
        self.assertEqual(self.client.get("/v1/transcribe/languages").status_code, 401)
        self.assertEqual(self.client.post("/v1/transcribe", data=wav()).status_code, 401)
        catalog = self.client.get("/v1/transcribe/languages", headers=self.headers).json
        self.assertTrue(catalog["available"])
        self.assertEqual(catalog["max_seconds"], 60)
        self.assertEqual([entry["code"] for entry in catalog["languages"]], list(LANGUAGES))
        self.assertEqual(model_settings("auto", {"CLIPPER_ASR_MODEL": "small"}), ("small", None, None))

    def test_tunisian_prompt_model_and_timing(self):
        response = self.post()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json, {
            "language": "ar",
            "segments": [{"start": 0.1, "end": 1.0, "text": "برشة ça va"}],
        })
        pcm, model, language, prompt = self.asr.transcribe.call_args.args
        self.assertEqual(len(pcm), 32000)
        self.assertEqual((model, language), ("/models/tunisian", "ar"))
        self.assertIn("برشة", prompt)
        self.assertIn("ça va", prompt)
        self.assertEqual(model_settings("ar-TN", {"CLIPPER_ASR_MODEL": "small"}), ("small", "ar", prompt))

    def test_invalid_uploads_and_missing_engine(self):
        self.assertEqual(self.post("unknown").status_code, 400)
        self.assertEqual(self.post(data=wav()[:-2]).status_code, 400)
        self.assertEqual(self.post(data=bytes(MAX_WAV_BYTES + 1)).status_code, 413)
        self.asr.available.return_value = False
        self.assertFalse(self.client.get("/v1/transcribe/languages", headers=self.headers).json["available"])
        response = self.post()
        self.assertEqual(response.status_code, 503)
        self.assertIn("faster-whisper", response.json["error"])
        self.asr.transcribe.assert_not_called()

    def test_slow_upload_does_not_claim_transcription_slot(self):
        get_data = Request.get_data
        responses = []

        def while_uploading(request, *args, **kwargs):
            if not responses:
                responses.append(None)
                responses[0] = self.post().status_code
            return get_data(request, *args, **kwargs)

        self.asr.transcribe.return_value = ([], "ar")
        with unittest.mock.patch.object(Request, "get_data", while_uploading):
            self.assertEqual(self.post().status_code, 200)
        self.assertEqual(responses, [200])


class HostedTranscriptionTests(unittest.TestCase):
    def signed_in_client(self, groq="", openai="", clock=None, **config):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        with patch.dict(os.environ, {"GROQ_API_KEY": groq, "OPENAI_API_KEY": openai}):
            app = create_app({
                "TESTING": True,
                "VOD_WORK_DIR": work.name,
                "CLIPPER_ASR_MODEL_AR_TN": "/unused/local/model",
                **config,
            }, **({"clock": clock} if clock else {}))
        store = app.extensions["account_store"]
        user = store.upsert_oauth_user("google", "sub", "Alice", "alice@example.com")
        token, _ = store.create_session(user["id"])
        return app.test_client(), {"Authorization": f"Bearer {token}"}

    def test_hosted_empty_transcripts_return_no_cues(self):
        client, headers = self.signed_in_client("groq-test")
        for body in ({"language": "english", "duration": 1, "text": ""},
                     {"language": "english", "duration": 1, "text": "  ", "segments": None},
                     {"language": "english", "duration": 1, "text": "", "segments": []}):
            with self.subTest(body=body), patch("transcription._HOSTED_OPENER.open",
                                                return_value=io.BytesIO(json.dumps(body).encode())):
                response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json, {"segments": [], "language": "english"})

    def test_hosted_text_without_timing_is_rejected(self):
        client, headers = self.signed_in_client("groq-test")
        body = {"language": "english", "duration": 1, "text": "untimed words"}
        with patch("transcription._HOSTED_OPENER.open", return_value=io.BytesIO(json.dumps(body).encode())), \
                self.assertLogs("server", level="WARNING"):
            response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
        self.assertEqual(response.status_code, 503)

    def test_hosted_usage_is_capped_per_user_per_day(self):
        now = [1_000_000.0]
        client, headers = self.signed_in_client("groq-test", clock=lambda: now[0], VOD_USER_DAILY_SPEECH_SECONDS=120)
        empty = json.dumps({"language": "english", "text": ""}).encode()
        with patch("transcription._HOSTED_OPENER.open", side_effect=lambda *a, **k: io.BytesIO(empty)) as open_upstream:
            for _ in range(2):
                self.assertEqual(client.post("/v1/transcribe", data=wav(60), content_type="audio/wav",
                                             headers=headers).status_code, 200)
                now[0] += 61
            response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
            self.assertEqual(response.status_code, 429)
            self.assertIn("2 minutes", response.json["error"])
            self.assertEqual(open_upstream.call_count, 2)
            now[0] += 24 * 60 * 60
            self.assertEqual(client.post("/v1/transcribe", data=wav(), content_type="audio/wav",
                                         headers=headers).status_code, 200)
            self.assertEqual(open_upstream.call_count, 3)

    def test_hosted_whisper_providers(self):
        for groq, openai, host, model, code in (
            ("groq-test", "openai-test", "api.groq.com/openai", "whisper-large-v3", "ar-TN"),
            ("  ", "openai-test", "api.openai.com", "whisper-1", "auto"),
        ):
            with self.subTest(model=model):
                client, headers = self.signed_in_client(groq, openai)
                with patch("transcription._HOSTED_OPENER.open") as open_upstream:
                    self.assertTrue(client.get("/v1/transcribe/languages", headers=headers).json["available"])
                    self.assertEqual(client.post("/v1/transcribe", data=wav()).status_code, 401)
                    self.assertEqual(client.post("/v1/transcribe", data=b"not a wave", content_type="audio/wav",
                                                 headers=headers).status_code, 400)
                    open_upstream.assert_not_called()
                    open_upstream.return_value = io.BytesIO(json.dumps({
                        "language": "Arabic",
                        "segments": [{"start": 0.1, "end": 1.2, "text": " برشة ça va "}],
                    }).encode())
                    response = client.post(f"/v1/transcribe?language={code}", data=wav(),
                                           content_type="audio/wav", headers=headers)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json, {
                    "language": "Arabic",
                    "segments": [{"start": 0.1, "end": 1.0, "text": "برشة ça va"}],
                })
                open_upstream.assert_called_once()
                (req,), options = open_upstream.call_args
                self.assertEqual(req.full_url, f"https://{host}/v1/audio/transcriptions")
                self.assertEqual(req.get_method(), "POST")
                self.assertEqual(req.get_header("Authorization"), f"Bearer {groq.strip() or openai}")
                self.assertGreater(options["timeout"], 0)
                _, fields, files = parse_form_data({
                    "wsgi.input": io.BytesIO(req.data),
                    "CONTENT_LENGTH": str(len(req.data)),
                    "CONTENT_TYPE": req.get_header("Content-type"),
                })
                self.assertEqual(fields["model"], model)
                self.assertEqual(fields["response_format"], "verbose_json")
                self.assertEqual(fields["timestamp_granularities[]"], "segment")
                self.assertEqual(files["file"].content_type, "audio/wav")
                self.assertEqual(files["file"].read(), wav())
                files["file"].close()
                if code == "ar-TN":
                    self.assertEqual(fields["language"], "ar")
                    self.assertIn("برشة", fields["prompt"])
                else:
                    self.assertNotIn("language", fields)
                    self.assertNotIn("prompt", fields)

    def test_unconfigured_falls_back_without_contacting_provider(self):
        client, headers = self.signed_in_client()
        with patch("transcription.find_spec", return_value=None), patch("transcription._HOSTED_OPENER.open") as open_upstream:
            self.assertFalse(client.get("/v1/transcribe/languages", headers=headers).json["available"])
            response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
            self.assertEqual(response.status_code, 503)
            open_upstream.assert_not_called()

    def test_unconfigured_uses_local_whisper_if_installed(self):
        client, headers = self.signed_in_client(VOD_USER_DAILY_SPEECH_SECONDS=0)
        with patch("transcription.find_spec", return_value=True), patch("transcription.WhisperASR.transcribe",
                return_value=([], "en")) as local_transcribe, patch("transcription._HOSTED_OPENER.open") as open_upstream:
            self.assertTrue(client.get("/v1/transcribe/languages", headers=headers).json["available"])
            response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
            self.assertEqual(response.json, {"segments": [], "language": "en"})
            local_transcribe.assert_called_once()
            open_upstream.assert_not_called()

    def test_hosted_failures_return_a_generic_error(self):
        client, headers = self.signed_in_client("groq-test")
        upstream_error = "provider body must not be exposed"
        for result in (TimeoutError(upstream_error), upstream_error.encode(), b" " * (MAX_TRANSCRIPT_BYTES + 1)):
            with self.subTest(kind=type(result).__name__):
                result = io.BytesIO(result) if isinstance(result, bytes) else result
                with patch("transcription._HOSTED_OPENER.open",
                           side_effect=result if isinstance(result, Exception) else None,
                           return_value=result) as open_upstream, self.assertLogs("server", level="WARNING") as logs:
                    response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
                self.assertEqual(response.status_code, 503)
                self.assertNotIn(upstream_error, response.json["error"])
                self.assertNotIn(upstream_error, "\n".join(logs.output))
                open_upstream.assert_called_once()

    def test_hosted_requests_refuse_redirects(self):
        client, headers = self.signed_in_client("groq-test")
        redirect_headers = Message()
        redirect_headers["Location"] = "https://another-host.example/"
        redirect = addinfourl(io.BytesIO(b""), redirect_headers, "https://api.groq.com/openai/v1/audio/transcriptions", 302)
        redirect.msg = "Found"
        with patch("egress.PinnedHTTPSHandler.https_open", return_value=redirect) as open_https, \
                self.assertLogs("server", level="WARNING"):
            response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
        self.assertEqual(response.status_code, 503)
        open_https.assert_called_once()

    def test_hosted_requests_reject_private_dns_answers(self):
        client, headers = self.signed_in_client(openai="openai-test")
        answer = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("192.168.0.1", 443))
        with patch("egress.socket.getaddrinfo", return_value=[answer]) as resolve, \
                patch("egress.socket.socket") as connect, self.assertLogs("server", level="WARNING"):
            response = client.post("/v1/transcribe", data=wav(), content_type="audio/wav", headers=headers)
        self.assertEqual(response.status_code, 503)
        resolve.assert_called_once_with("api.openai.com", 443, type=socket.SOCK_STREAM)
        connect.assert_not_called()
