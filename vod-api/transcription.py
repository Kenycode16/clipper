import http.client
import io
import json
import math
import urllib.error
import urllib.request
import wave
from functools import lru_cache
from importlib.util import find_spec
from types import SimpleNamespace
from uuid import uuid4

from egress import PinnedHTTPSHandler


SAMPLE_RATE = 16000
MAX_SECONDS = 60
MAX_WAV_BYTES = MAX_SECONDS * SAMPLE_RATE * 2 + 4096
MAX_TRANSCRIPT_BYTES = 256 * 1024
HOSTED_PROVIDERS = (
    ("GROQ_API_KEY", "https://api.groq.com/openai/v1/audio/transcriptions", "whisper-large-v3"),
    ("OPENAI_API_KEY", "https://api.openai.com/v1/audio/transcriptions", "whisper-1"),
)
LANGUAGES = {
    "auto": ("Auto-detect language", None, None),
    "en": ("English", "en", None),
    "fr": ("French", "fr", None),
    "es": ("Spanish", "es", None),
    "de": ("German", "de", None),
    "it": ("Italian", "it", None),
    "pt": ("Portuguese", "pt", None),
    "tr": ("Turkish", "tr", None),
    "ar": ("Arabic (Modern Standard)", "ar", "اكتب الكلام بالعربية الفصحى كما قيل."),
    "ar-TN": ("Tunisian Arabic (Derja)", "ar", "شنوّة أحوالكم؟ توّا باش نلعبوا مع بعضنا. برشة حاجات تبدّلت، أما ça va، نكمّلوا في la partie."),
    "ar-DZ": ("Algerian Arabic (Darja)", "ar", "واش راكم؟ رانا نلعبو دروك، استنّى شوية ومن بعد نكمّلو."),
    "ar-MA": ("Moroccan Arabic (Darija)", "ar", "كيف دايرين؟ دابا غادي نلعبو شوية، ومن بعد نشوفو شنو وقع."),
    "ar-EG": ("Egyptian Arabic", "ar", "إزيكم؟ دلوقتي هنلعب شوية ونشوف إيه اللي حصل."),
    "ar-LEV": ("Levantine Arabic", "ar", "كيفكن؟ هلّق بدنا نلعب شوي ونشوف شو صار."),
    "ar-GULF": ("Gulf Arabic", "ar", "شلونكم؟ الحين بنلعب شوي ونشوف وش صار."),
}


def model_settings(code, config):
    _, language, prompt = LANGUAGES[code]
    override = f"CLIPPER_ASR_MODEL_{code.replace('-', '_').upper()}"
    return config.get(override) or config["CLIPPER_ASR_MODEL"], language, prompt


def read_wav(data):
    try:
        with wave.open(io.BytesIO(data), "rb") as audio:
            frames = audio.getnframes()
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, SAMPLE_RATE):
                raise ValueError
            if not 0 < frames <= MAX_SECONDS * SAMPLE_RATE:
                raise ValueError
            pcm = audio.readframes(frames)
            if len(pcm) != frames * 2:
                raise ValueError
            return pcm, frames / SAMPLE_RATE
    except (EOFError, wave.Error, ValueError) as exc:
        raise ValueError(f"Use a 16 kHz mono PCM WAV file up to {MAX_SECONDS} seconds.") from exc


class WhisperASR:
    def __init__(self, download_root):
        self.download_root = download_root

    def available(self):
        return find_spec("faster_whisper") is not None

    @lru_cache(maxsize=1)
    def model(self, name):
        from faster_whisper import WhisperModel

        return WhisperModel(name, device="cpu", compute_type="int8", download_root=self.download_root)

    def transcribe(self, pcm, model, language, prompt):
        import numpy as np

        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        segments, info = self.model(model).transcribe(
            audio, language=language, initial_prompt=prompt, vad_filter=True, task="transcribe",
        )
        return segments, info.language


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_HOSTED_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), PinnedHTTPSHandler(), NoRedirects(),
)


class HostedTranscriptionError(Exception):
    pass


class HostedWhisperASR:
    def __init__(self, api_key, url, model):
        self.api_key = api_key
        self.url = url
        self.model = model

    @classmethod
    def from_config(cls, config):
        for key, url, model in HOSTED_PROVIDERS:
            api_key = config[key].strip()
            if api_key:
                return cls(api_key, url, model)
        return None

    def available(self):
        return True

    def transcribe(self, pcm, _model, language, prompt):
        wav = io.BytesIO()
        with wave.open(wav, "wb") as audio:
            audio.setparams((1, 2, SAMPLE_RATE, 0, "NONE", "not compressed"))
            audio.writeframes(pcm)

        boundary = uuid4().hex
        fields = {"model": self.model, "response_format": "verbose_json", "timestamp_granularities[]": "segment"}
        if language:
            fields["language"] = language
        if prompt:
            fields["prompt"] = prompt
        parts = [
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
            for name, value in fields.items()
        ]
        parts.extend([
            (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\n'
             "Content-Type: audio/wav\r\n\r\n").encode(),
            wav.getvalue(), f"\r\n--{boundary}--\r\n".encode(),
        ])
        request = urllib.request.Request(self.url, data=b"".join(parts), headers={
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Accept": "application/json",
        })
        try:
            with _HOSTED_OPENER.open(request, timeout=15) as response:
                raw = response.read(MAX_TRANSCRIPT_BYTES + 1)
            if len(raw) > MAX_TRANSCRIPT_BYTES:
                raise ValueError
            result = json.loads(raw)
            segments = result.get("segments")
            detected_language = result["language"]
            if segments is None and isinstance(result.get("text"), str) and not result["text"].strip():
                segments = []
            if not isinstance(segments, list) or not isinstance(detected_language, str):
                raise ValueError
            return [SimpleNamespace(start=float(segment["start"]), end=float(segment["end"]),
                                    text=segment["text"].strip()) for segment in segments], detected_language
        except urllib.error.HTTPError as exc:
            exc.close()
            raise HostedTranscriptionError from None
        except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError, OverflowError):
            raise HostedTranscriptionError from None


def timed_segments(segments, duration):
    cues = []
    for segment in segments:
        if not (math.isfinite(segment.start) and math.isfinite(segment.end)):
            continue
        start = round(max(segment.start, cues[-1]["end"] if cues else 0), 3)
        end = round(min(segment.end, duration), 3)
        text = segment.text.strip()
        if start < end and text:
            cues.append({"start": start, "end": end, "text": text})
    return cues
