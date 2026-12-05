# Persistent local Neural TTS worker for the LearnHarness Library plugin.
# English -> Kokoro-82M (kokoro-onnx), Russian -> Silero v4 (v4_ru.pt).
# Uses CUDA when available and otherwise runs on the CPU.
# Protocol: newline-delimited JSON on stdin/stdout.
import base64
import glob
import io
import json
import os
import re
import sys
import wave

import numpy as np

MODELS_DIR = sys.argv[1] if len(sys.argv) > 1 else "."
EN_DEVICE = (sys.argv[2] if len(sys.argv) > 2 else "auto").lower()
RU_DEVICE = (sys.argv[3] if len(sys.argv) > 3 else EN_DEVICE).lower()

KOKORO_INT8 = os.path.join(MODELS_DIR, "kokoro-v1.0.int8.onnx")
KOKORO_GPU = os.path.join(MODELS_DIR, "kokoro-v1.0.fp16-gpu.onnx")
KOKORO_VOICES = os.path.join(MODELS_DIR, "voices-v1.0.bin")
SILERO_MODEL = os.path.join(MODELS_DIR, "v4_ru.pt")

CYRILLIC_RE = re.compile(r"[А-Яа-яЁё]")
LATIN_RE = re.compile(r"[A-Za-z]")
KOKORO_LANGUAGES = {
    "en": ("en-us", "af_heart", ("af_", "am_", "bf_", "bm_")),
    "es": ("es", "ef_dora", ("ef_", "em_")),
    "fr": ("fr-fr", "ff_siwis", ("ff_",)),
    "it": ("it", "if_sara", ("if_", "im_")),
    "pt": ("pt-br", "pf_dora", ("pf_", "pm_")),
}

_kokoro = None
_kokoro_device = "cpu"
_silero = None
_silero_device = "cpu"
_dll_handles = []


def _setup_cuda_dlls():
    """Add PyTorch/NVIDIA bundled CUDA & cuDNN DLL folders to PATH so onnxruntime-gpu works with zero system CUDA Toolkit install."""
    if sys.platform != "win32":
        return
    dirs = []
    try:
        import torch
        tlib = os.path.join(os.path.dirname(torch.__file__), "lib")
        if os.path.isdir(tlib):
            dirs.append(tlib)
    except Exception:
        pass
    for sp in sys.path:
        if sp and os.path.isdir(sp):
            for pat in ("nvidia/*/bin", "nvidia/*/lib"):
                for found in glob.glob(os.path.join(sp, pat)):
                    if os.path.isdir(found):
                        dirs.append(found)
    existing = os.environ.get("PATH", "")
    for d in dict.fromkeys(dirs):
        if d not in existing:
            existing = d + os.pathsep + existing
        if hasattr(os, "add_dll_directory"):
            try:
                _dll_handles.append(os.add_dll_directory(d))
            except Exception:
                pass
    os.environ["PATH"] = existing


def _cuda_wanted(device):
    return device in ("auto", "cuda", "gpu")


def get_kokoro():
    global _kokoro, _kokoro_device
    if _kokoro is None:
        if _cuda_wanted(EN_DEVICE):
            _setup_cuda_dlls()
        import onnxruntime as ort
        ort.set_default_logger_severity(3)
        if _cuda_wanted(EN_DEVICE) and hasattr(ort, "preload_dlls"):
            try:
                ort.preload_dlls()
            except Exception:
                pass
        from kokoro_onnx import Kokoro

        providers = ort.get_available_providers()
        use_cuda = _cuda_wanted(EN_DEVICE) and ("CUDAExecutionProvider" in providers)
        if use_cuda:
            model_path = KOKORO_GPU if os.path.exists(KOKORO_GPU) else KOKORO_INT8
            try:
                sess = ort.InferenceSession(model_path, providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
                active = sess.get_providers()
                if "CUDAExecutionProvider" in active:
                    _kokoro = Kokoro.from_session(sess, KOKORO_VOICES)
                    _kokoro_device = "cuda"
                    return _kokoro
            except Exception:
                pass
        os.environ["ONNX_PROVIDER"] = "CPUExecutionProvider"
        _kokoro = Kokoro(KOKORO_INT8, KOKORO_VOICES)
        _kokoro_device = "cpu"
    return _kokoro


def get_silero():
    global _silero, _silero_device
    if _silero is None:
        import torch
        torch.set_num_threads(min(4, os.cpu_count() or 2))
        importer = torch.package.PackageImporter(SILERO_MODEL)
        model = importer.load_pickle("tts_models", "model")
        if _cuda_wanted(RU_DEVICE) and torch.cuda.is_available():
            try:
                model.to(torch.device("cuda"))
                _silero = model
                _silero_device = "cuda"
                return _silero
            except Exception:
                pass
        model.to(torch.device("cpu"))
        _silero = model
        _silero_device = "cpu"
    return _silero


# --- Russian text normalizer (Silero v4 only accepts Cyrillic + punctuation) ---
_ONES = ["", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]
_TEENS = ["десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать",
          "пятнадцать", "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать"]
_TENS = ["", "", "двадцать", "тридцать", "сорок", "пятьдесят",
         "шестьдесят", "семьдесят", "восемьдесят", "девяносто"]
_HUNDREDS = ["", "сто", "двести", "триста", "четыреста", "пятьсот",
             "шестьсот", "семьсот", "восемьсот", "девятьсот"]

_LAT_TO_CYR = str.maketrans({
    "a": "а", "b": "б", "c": "к", "d": "д", "e": "е", "f": "ф", "g": "г",
    "h": "х", "i": "и", "j": "дж", "k": "к", "l": "л", "m": "м", "n": "н",
    "o": "о", "p": "п", "q": "к", "r": "р", "s": "с", "t": "т", "u": "у",
    "v": "в", "w": "в", "x": "кс", "y": "й", "z": "з",
})


def _num_under_1000(n, feminine=False):
    parts = []
    if n >= 100:
        parts.append(_HUNDREDS[n // 100])
        n %= 100
    if 10 <= n <= 19:
        parts.append(_TEENS[n - 10])
    else:
        if n >= 20:
            parts.append(_TENS[n // 10])
            n %= 10
        if n > 0:
            if feminine and n == 1:
                parts.append("одна")
            elif feminine and n == 2:
                parts.append("две")
            else:
                parts.append(_ONES[n])
    return " ".join(parts)


def int_to_ru(n):
    if n == 0:
        return "ноль"
    if n < 0:
        return "минус " + int_to_ru(-n)
    if n >= 1_000_000_000:
        return " ".join(int_to_ru(int(ch)) for ch in str(n))
    parts = []
    millions = n // 1_000_000
    if millions:
        parts.append(_num_under_1000(millions))
        m10, m100 = millions % 10, millions % 100
        if m10 == 1 and m100 != 11:
            parts.append("миллион")
        elif 2 <= m10 <= 4 and not (12 <= m100 <= 14):
            parts.append("миллиона")
        else:
            parts.append("миллионов")
        n %= 1_000_000
    thousands = n // 1000
    if thousands:
        parts.append(_num_under_1000(thousands, feminine=True))
        t10, t100 = thousands % 10, thousands % 100
        if t10 == 1 and t100 != 11:
            parts.append("тысяча")
        elif 2 <= t10 <= 4 and not (12 <= t100 <= 14):
            parts.append("тысячи")
        else:
            parts.append("тысяч")
        n %= 1000
    if n:
        parts.append(_num_under_1000(n))
    return " ".join(parts)


def normalize_ru(text):
    text = text.replace("%", " процентов ").replace("№", " номер ").replace("$", " долларов ").replace("€", " евро ")
    text = re.sub(r"\d+", lambda m: int_to_ru(int(m.group(0))), text)
    text = re.sub(r"[A-Za-z]+", lambda m: m.group(0).lower().translate(_LAT_TO_CYR), text)
    text = re.sub(r"[^А-Яа-яЁё\s.,!?;:\-—–…()\"'«»]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def samples_to_wav_b64(samples, sample_rate):
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    arr = np.clip(arr, -1.0, 1.0)
    pcm = (arr * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm.tobytes())
    return base64.b64encode(buf.getvalue()).decode("ascii")


def synthesize(req):
    text = str(req.get("text") or "").strip()
    if not text:
        raise ValueError("Empty text")
    voice = str(req.get("voice") or "")
    speed = float(req.get("speed") or 1.0)
    speed = max(0.5, min(2.0, speed))

    cyr_count = len(CYRILLIC_RE.findall(text))
    lat_count = len(LATIN_RE.findall(text))
    language = req.get("language") or ("ru" if cyr_count > 0 and cyr_count >= lat_count else "en")

    if language == "ru":
        if RU_DEVICE == "off":
            raise ValueError("Install Russian voices or select a system voice.")
        clean = normalize_ru(text)
        model = get_silero()
        speaker = voice or req.get("ruVoice")
        if speaker not in {"aidar", "baya", "kseniya", "xenia", "eugene"}:
            speaker = "xenia"
        sample_rate = 48000
        audio = model.apply_tts(text=clean, speaker=speaker, sample_rate=sample_rate, put_accent=True, put_yo=True)
        samples = audio.detach().cpu().numpy() if hasattr(audio, "detach") else (audio.cpu().numpy() if hasattr(audio, "cpu") else np.asarray(audio))
        return {"mimeType": "audio/wav", "data": samples_to_wav_b64(samples, sample_rate), "engine": "silero", "device": _silero_device, "applyClientSpeed": True}

    if EN_DEVICE == "off":
        raise ValueError("Install Kokoro voices or select a system voice.")
    if language not in KOKORO_LANGUAGES:
        raise ValueError("Choose a supported language.")
    lang, default_voice, prefixes = KOKORO_LANGUAGES[language]
    if language == "en" and not voice:
        voice = str(req.get("enVoice") or "")
    if not voice.startswith(prefixes):
        voice = default_voice
    if language == "en" and voice.startswith(("bf_", "bm_")):
        lang = "en-gb"
    kokoro = get_kokoro()
    if voice not in kokoro.get_voices():
        voice = default_voice
    samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
    return {"mimeType": "audio/wav", "data": samples_to_wav_b64(samples, sample_rate), "engine": "kokoro", "device": _kokoro_device, "applyClientSpeed": False}


def main():
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("ping"):
                out = {"id": req_id, "ok": True}
            else:
                out = {"id": req_id, "ok": True, **synthesize(req)}
        except Exception as exc:
            out = {"id": req_id, "ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
