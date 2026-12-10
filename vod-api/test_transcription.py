import io
import tempfile
import unittest
import wave
from types import SimpleNamespace
from unittest.mock import Mock

from flask import Request

from server import create_app
from transcription import LANGUAGES, MAX_WAV_BYTES, model_settings


def wav():
    stream = io.BytesIO()
    with wave.open(stream, "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        audio.writeframes(bytes(32000))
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
