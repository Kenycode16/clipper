import io
import math
import wave
from functools import lru_cache
from importlib.util import find_spec


SAMPLE_RATE = 16000
MAX_SECONDS = 60
MAX_WAV_BYTES = MAX_SECONDS * SAMPLE_RATE * 2 + 4096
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
