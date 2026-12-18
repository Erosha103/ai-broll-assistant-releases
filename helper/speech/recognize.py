"""Offline Whisper Turbo transcription with Silero voice activity detection."""

import math
import os
import wave
from pathlib import Path

from alignment_core import ValidationError, source_words


WHISPER_MODEL = "large-v3-turbo"
WHISPER_REPO = "mobiuslabsgmbh/faster-whisper-large-v3-turbo"
WHISPER_REVISION = "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf"
WEIGHTS_BYTES = 1617884929
WEIGHTS_SHA256 = "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"
MODEL_FILES = ("model.bin", "config.json", "tokenizer.json", "vocabulary.json", "preprocessor_config.json")
VAD_OPTIONS = {"min_speech_duration_ms": 300, "min_silence_duration_ms": 500, "speech_pad_ms": 160}


def whisper_input(audio_path):
    """Use Helper's mono 16 kHz PCM directly, also on existing PyAV 19 installs."""
    if isinstance(audio_path, bytes):
        import numpy as np
        return np.frombuffer(audio_path, dtype="<i2").astype(np.float32) / 32768.0
    try:
        with wave.open(str(audio_path), "rb") as stream:
            if (stream.getnchannels(), stream.getframerate(), stream.getsampwidth()) != (1, 16000, 2):
                return str(audio_path)
            import numpy as np
            samples = np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").astype(np.float32)
            samples /= 32768.0
            return samples
    except (wave.Error, EOFError, OSError):
        # Leave non-standard WAV containers to the original decoder.
        return str(audio_path)


class RecognitionError(ValidationError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def whisper_model_dir() -> Path:
    return Path(__file__).resolve().parents[1] / ".local" / "models" / "whisper-turbo"


def model_installed(directory: Path) -> bool:
    try:
        return all((directory / name).is_file() and (directory / name).stat().st_size > 0 for name in MODEL_FILES) \
            and (directory / "model.bin").stat().st_size == WEIGHTS_BYTES
    except OSError:
        return False


def recognition_document(segments, duration: float, progress):
    """Keep Whisper's spelling, case and punctuation while mapping its timed words."""
    fragments, spans = [], []
    offset = 0
    reported = 45
    for segment in segments:
        timed_units = segment.words or []
        if timed_units:
            if fragments:
                fragments.append("\n")
                offset += 1
            for index, unit in enumerate(timed_units):
                value = unit.word.replace("\r", " ").replace("\n", " ")
                if index == 0:
                    value = value.lstrip()
                start, end = unit.start, unit.end
                if value.strip() and all(isinstance(t, (int, float)) and math.isfinite(t) for t in (start, end)):
                    start, end = max(0.0, start), min(duration, end)
                    if end > start:
                        spans.append((offset, offset + len(value), start, end))
                fragments.append(value)
                offset += len(value)
        if isinstance(segment.end, (int, float)) and math.isfinite(segment.end):
            percentage = min(86, 45 + int(41 * max(0, segment.end) / duration))
            if percentage > reported:
                progress("alignment", percentage, "Распознаю речь локально…")
                reported = percentage

    rendered = "".join(fragments)
    left_trim = len(rendered) - len(rendered.lstrip())
    text = rendered.strip()
    if not spans or not any(char.isalnum() for char in text):
        raise RecognitionError("WHISPER_NO_WORDS", "Whisper не распознал слов. Проверьте язык речи и выделенный участок.")
    words = source_words(text)
    aligned = {}
    cursor = 0
    for index, word in enumerate(words):
        first, last = left_trim + word.start_offset, left_trim + word.end_offset
        while cursor < len(spans) and spans[cursor][1] <= first:
            cursor += 1
        current = cursor
        times = []
        while current < len(spans) and spans[current][0] < last:
            times.append(spans[current][2:])
            current += 1
        if times:
            aligned[index] = {"start": min(start for start, _ in times), "end": max(end for _, end in times)}
    if not aligned:
        raise RecognitionError("WHISPER_NO_WORDS", "Whisper не вернул таймкоды слов для выделенного участка.")
    return text, words, aligned


def recognize(audio_path: Path, language: str, duration: float, progress):
    directory = whisper_model_dir()
    if not model_installed(directory):
        raise RecognitionError("WHISPER_MODEL_MISSING",
                               "Подготовьте локальную модель командой helper/speech/prepare-model.py --whisper-turbo.")
    try:
        from faster_whisper import WhisperModel
    except (ImportError, OSError) as error:
        raise RecognitionError("WHISPER_RUNTIME_UNAVAILABLE",
                               "Не удалось запустить faster-whisper. Установите зависимости среды Helper из helper/speech/requirements.txt.") from error

    progress("preparing", 20, "Загружаю локальную модель Whisper Turbo…")
    try:
        model = WhisperModel(str(directory), device="cpu", compute_type="int8",
                             cpu_threads=min(4, os.cpu_count() or 1), num_workers=1, local_files_only=True)
    except (RuntimeError, ValueError, OSError) as error:
        raise RecognitionError("WHISPER_RUNTIME_UNAVAILABLE",
                               "Whisper Turbo не смог загрузить локальные веса. Проверьте модель и среду Python Helper.") from error

    progress("preparing", 35, "Ищу участки с речью…")
    segments, info = model.transcribe(whisper_input(audio_path), language=language, task="transcribe",
                                      beam_size=5, word_timestamps=True, condition_on_previous_text=False,
                                      vad_filter=True, vad_parameters=VAD_OPTIONS)
    if info.duration_after_vad <= 0:
        raise RecognitionError("SPEECH_NOT_DETECTED",
                               "На выбранном участке фильтр не нашёл речи. Проверьте слой и его звуковую дорожку.")
    progress("alignment", 45, "Распознаю речь локально…")
    return recognition_document(segments, duration, progress)
