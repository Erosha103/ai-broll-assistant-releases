"""Offline transcript alignment and RU/EN Whisper Turbo recognition.

CLI: python align.py <input.json> <result.json> <status.json>

Input contains an extracted WAV segment and its position in the composition.
A provided transcript selects forced alignment. A blank transcript and explicit
recognition language select the separately installed Whisper Turbo model.
"""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from alignment_core import (
    ValidationError,
    build_result,
    model_words,
    source_words,
    transcript_language,
    validate_composition,
)


MODEL_ID = "jonatasgrosman/wav2vec2-large-xlsr-53-russian"
MODELS = {"ru": MODEL_ID, "en": "facebook/wav2vec2-base-960h"}
NLTK_LANGUAGES = {"ru": "russian", "en": "english"}
HELPER_DIR = Path(__file__).resolve().parents[1]


def model_root(language: str = "ru") -> Path:
    override = os.environ.get("AI_BROLL_MODEL_DIR")
    if override:
        configured = Path(override).expanduser().resolve()
        return configured / "english" if language == "en" else configured
    if language == "en":
        # Keep the additional model on the project disk; preserve RU cache paths.
        return HELPER_DIR / ".local" / "models" / "english"
    # Reuse a previously downloaded public model from the standard HF cache.
    # This avoids a second multi-gigabyte copy in LOCALAPPDATA on Windows.
    hf_home = Path(os.environ.get("HF_HOME", str(Path.home() / ".cache" / "huggingface")))
    cached_model = hf_home / "hub" / "models--jonatasgrosman--wav2vec2-large-xlsr-53-russian"
    if (cached_model / "refs" / "main").is_file():
        return hf_home.parent
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "AI-BRoll-Assistant" / "models"
    return Path.home() / ".cache" / "AI-BRoll-Assistant" / "models"


def model_cache_dir(root: Path, language: str = "ru") -> Path:
    """Point Transformers at an existing HF hub cache when one is present."""
    if language == "ru" and not os.environ.get("AI_BROLL_MODEL_DIR"):
        hf_home = Path(os.environ.get("HF_HOME", str(Path.home() / ".cache" / "huggingface")))
        standard_cache = hf_home / "hub"
        cached_model = standard_cache / "models--jonatasgrosman--wav2vec2-large-xlsr-53-russian"
        if (cached_model / "refs" / "main").is_file():
            return standard_cache
    return root / "huggingface"


def nltk_cache_dir(root: Path) -> Path:
    """Keep tokenizer data beside this worker, independent of its environment.

    The CEP helper can launch Python with different access to user profile
    directories than the setup shell has. Both setup and runtime use this
    project directory so they always agree on the prepared data location.
    ``root`` is retained for callers that also use it for the model cache.
    """
    return HELPER_DIR / ".local" / "nltk_data"


def legacy_app_nltk_cache_dir() -> Path | None:
    """The cache used by earlier installations remains a search fallback."""
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "AI-BRoll-Assistant" / "nltk_data"
    return None


def nltk_search_dirs(root: Path, nltk: Any) -> list[Path]:
    """Find data prepared by this app and by NLTK's Windows defaults.

    NLTK builds its default path from the environment at import time. A CEP
    helper may inherit different environment variables than the setup shell,
    so we also add the Windows paths explicitly.
    """
    candidates = [nltk_cache_dir(root)]
    legacy_app_cache = legacy_app_nltk_cache_dir()
    if legacy_app_cache is not None:
        candidates.append(legacy_app_cache)
    candidates.append(root / "nltk")
    configured = os.environ.get("NLTK_DATA", "")
    candidates.extend(Path(part) for part in configured.split(os.pathsep) if part)
    candidates.extend(Path(part) for part in nltk.data.path if part)
    app_data = os.environ.get("APPDATA")
    if app_data:
        candidates.append(Path(app_data) / "nltk_data")
    user_profile = os.environ.get("USERPROFILE")
    if user_profile:
        candidates.append(Path(user_profile) / "AppData" / "Roaming" / "nltk_data")
    candidates.append(Path.home() / "AppData" / "Roaming" / "nltk_data")
    seen: set[str] = set()
    result: list[Path] = []
    for candidate in candidates:
        expanded = candidate.expanduser()
        key = os.path.normcase(os.path.abspath(str(expanded)))
        if key not in seen:
            seen.add(key)
            result.append(expanded)
    return result


PUNKT_TAB_FILES = (
    "abbrev_types.txt",
    "collocations.tab",
    "ortho_context.tab",
    "sent_starters.txt",
)


def find_nltk_punkt_tab(
    root: Path, nltk: Any, diagnostics: list[tuple[Path, str]] | None = None,
    language: str = "ru",
) -> Path | None:
    """Find usable language-specific punkt_tab data, including unpacked data.

    A directory lookup can fail in the child process even when the four data
    files exist. After inserting a candidate path, load a tokenizer with fixed
    sample text so a missing or damaged installation is never accepted.
    """
    tokenizer_language = NLTK_LANGUAGES[language]
    for directory in nltk_search_dirs(root, nltk):
        russian = directory / "tokenizers" / "punkt_tab" / tokenizer_language
        file_count = sum((russian / name).is_file() for name in PUNKT_TAB_FILES)
        try:
            nltk.data.find(f"tokenizers/punkt_tab/{tokenizer_language}/", paths=[str(directory)])
            found_by_nltk = True
        except LookupError:
            found_by_nltk = False
        detail = (
            f"каталог={'есть' if russian.is_dir() else 'нет'}, "
            f"файлы={file_count}/4, поиск={'да' if found_by_nltk else 'нет'}"
        )
        if not found_by_nltk and file_count != len(PUNKT_TAB_FILES):
            if diagnostics is not None:
                diagnostics.append((directory, detail))
            continue
        path = str(directory)
        added = path not in nltk.data.path
        if added:
            nltk.data.path.insert(0, path)
        try:
            tokenizer = nltk.tokenize.PunktTokenizer(tokenizer_language)
            tokenizer.tokenize("Проверка. Второе предложение." if language == "ru" else "Check. Another sentence.")
        except Exception as error:
            if added:
                nltk.data.path.remove(path)
            if diagnostics is not None:
                diagnostics.append((directory, detail + f", токенизатор={type(error).__name__}"))
            continue
        return directory
    return None


def atomic_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(payload, stream, ensure_ascii=False, indent=2)
    for attempt in range(6):
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            # Windows can briefly deny replacement while the status is read.
            if attempt == 5:
                raise
            time.sleep(0.04 * (attempt + 1))


def set_status(
    path: Path, status: str, stage: str, progress: int, message: str, code: str | None = None
) -> None:
    atomic_json(
        path,
        {
            "status": status,
            "stage": stage,
            "progress": progress,
            "message": message,
            **({"code": code} if code else {}),
        },
    )


def probe_wav(audio_path: Path) -> float:
    if audio_path.suffix.lower() != ".wav" or not audio_path.is_file():
        raise ValidationError("Временный WAV выделенного слоя не найден.")
    with audio_path.open("rb") as stream:
        header = stream.read(12)
    if len(header) < 12 or header[:4] not in (b"RIFF", b"RF64") or header[8:] != b"WAVE":
        raise ValidationError("Временный файл не является WAV-аудио.")

    try:
        completed = subprocess.run(
            [
                os.environ.get("AIBROLL_FFPROBE") or "ffprobe", "-v", "error",
                "-show_entries", "format=duration,format_name:stream=codec_type",
                "-of", "json", str(audio_path),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
    except FileNotFoundError as error:
        raise ValidationError("Не найден FFmpeg/ffprobe. Установите FFmpeg и добавьте bin в PATH.") from error
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise ValidationError("FFprobe не смог прочитать WAV-файл.") from error

    try:
        probe = json.loads(completed.stdout)
        if "wav" not in probe["format"]["format_name"].split(","):
            raise ValueError("not a WAV container")
        if not any(stream.get("codec_type") == "audio" for stream in probe["streams"]):
            raise ValueError("no audio stream")
        duration = float(probe["format"]["duration"])
    except (KeyError, ValueError, TypeError) as error:
        raise ValidationError("WAV не содержит корректного аудиопотока или длительности.") from error
    if not math.isfinite(duration) or duration <= 0:
        raise ValidationError("WAV не содержит аудио.")
    return duration


def load_dependencies(root: Path, language: str = "ru") -> Any:
    # The setup command is the only step allowed to reach the internet.
    # Set these before importing Transformers / Hugging Face through WhisperX.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    try:
        import whisperx
        import nltk
    except ImportError as error:
        raise ValidationError(
            "Не установлены локальные зависимости. Выполните pip install -r helper/speech/requirements.txt."
        ) from error
    diagnostics: list[tuple[Path, str]] = []
    if find_nltk_punkt_tab(root, nltk, diagnostics, language) is None:
        roaming = Path(os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming"))) / "nltk_data"
        def status_for(directory: Path) -> str:
            target = os.path.normcase(os.path.abspath(str(directory)))
            for candidate, detail in diagnostics:
                if os.path.normcase(os.path.abspath(str(candidate))) == target:
                    return detail
            return "не проверен"
        raise ValidationError(
            f"Не найдены данные NLTK punkt_tab/{NLTK_LANGUAGES[language]}. "
            f"Кэш проекта ({nltk_cache_dir(root)}): {status_for(nltk_cache_dir(root))}; "
            f"Roaming: {status_for(roaming)}. "
            f"Локальный Python: {sys.executable}. "
            f"Запустите helper/speech/prepare-model.py --language {language} этим Python."
        )
    return whisperx


def align_transcript(words, language, model, metadata, audio_path, audio_duration, whisperx, status_path):
    if language == "en":
        from english_text import model_tokens, merge_aligned
        indices, tokens = model_tokens(words, metadata["dictionary"])
    else:
        indices, tokens = model_words(words, metadata["dictionary"])
    set_status(status_path, "running", "alignment", 45, "Сопоставляю слова со звуком…")
    # One known transcript segment covers only the visible audio of this layer.
    # WhisperX performs CTC forced alignment; no ASR model is invoked.
    try:
        alignment = whisperx.align(
            [{"start": 0.0, "end": audio_duration, "text": " ".join(tokens)}],
            model,
            metadata,
            str(audio_path),
            "cpu",
            interpolate_method="ignore",
            return_char_alignments=False,
        )
    except Exception as error:
        raise ValidationError(
            "Локальное выравнивание не удалось. Проверьте точность текста, WAV и доступную память."
        ) from error

    aligned_words = alignment.get("word_segments")
    if not isinstance(aligned_words, list) or len(aligned_words) != len(indices):
        raise ValidationError(
            "Модель не смогла сопоставить все слова. Проверьте расшифровку и попробуйте снова."
        )
    return merge_aligned(indices, aligned_words) if language == "en" else dict(zip(indices, aligned_words))


def align_prepared_text(words, language, audio_path, audio_duration, status_path):
    root = model_root(language)
    model_id = MODELS[language]
    language_name = "русскую" if language == "ru" else "английскую"
    set_status(status_path, "running", "preparing", 15, f"Загружаю локальную {language_name} модель…")
    whisperx = load_dependencies(root, language)
    import logging
    # WhisperX warnings can contain transcript fragments.
    logging.getLogger("whisperx").setLevel(logging.ERROR)
    cache_dir = model_cache_dir(root, language)
    cached_ref = cache_dir / ("models--" + model_id.replace("/", "--")) / "refs" / "main"
    try:
        model, metadata = whisperx.load_align_model(
            language_code=language,
            device="cpu",
            model_name=model_id,
            model_dir=str(cache_dir),
            model_cache_only=True,
        )
    except Exception as error:
        raise ValidationError(
            f"Не удалось загрузить локальную {language_name} модель. "
            f"Кэш: {cache_dir}; каталог={'есть' if cache_dir.is_dir() else 'нет'}; "
            f"ссылка модели={'есть' if cached_ref.is_file() else 'нет'}. "
            f"Выполните helper/speech/prepare-model.py --language {language}."
        ) from error
    return align_transcript(words, language, model, metadata, audio_path,
                            audio_duration, whisperx, status_path)


def run(input_path: Path, result_path: Path, status_path: Path) -> None:
    set_status(status_path, "running", "preparing", 5, "Проверяю текст и аудио…")
    with input_path.open("r", encoding="utf-8") as stream:
        request = json.load(stream)
    try:
        input_path.unlink()
    except OSError:
        # The Node helper also removes the whole temporary job on exit.
        pass
    if not isinstance(request, dict):
        raise ValidationError("Некорректное задание синхронизации.")
    text = request.get("text")
    automatic = isinstance(text, str) and not text.strip() and request.get("recognitionLanguage") in MODELS
    words = [] if automatic else source_words(text)
    language = request["recognitionLanguage"] if automatic else transcript_language(text)
    composition, expected_duration, frame_duration = validate_composition(
        request.get("composition")
    )
    timeline_start = request.get("audioTimelineStart")
    timeline_duration = request.get("audioTimelineDuration")
    if (
        isinstance(timeline_start, bool)
        or not isinstance(timeline_start, (int, float))
        or not math.isfinite(timeline_start)
        or timeline_start < 0
        or isinstance(timeline_duration, bool)
        or not isinstance(timeline_duration, (int, float))
        or not math.isfinite(timeline_duration)
        or timeline_duration <= 0
        or timeline_start + timeline_duration > expected_duration + frame_duration * 2
    ):
        raise ValidationError("Некорректный участок слоя относительно композиции.")
    audio_path_value = request.get("audioPath")
    if not isinstance(audio_path_value, str) or not audio_path_value:
        raise ValidationError("Не удалось получить аудио выделенного слоя.")
    audio_path = Path(audio_path_value).expanduser().resolve()
    audio_duration = probe_wav(audio_path)
    if abs(audio_duration - timeline_duration) > max(frame_duration * 2, 0.12):
        raise ValidationError(
            "Длительность извлечённого аудио не совпадает с видимым участком слоя. Проверьте монтаж и скорость слоя."
        )
    if shutil.which(os.environ.get("AIBROLL_FFMPEG") or "ffmpeg") is None:
        raise ValidationError("Не найден FFmpeg. Добавьте папку FFmpeg bin в PATH.")

    if automatic:
        from recognize import WHISPER_MODEL, recognize
        text, words, aligned_by_index = recognize(
            audio_path, language, min(audio_duration, timeline_duration),
            lambda stage, progress, message: set_status(status_path, "running", stage, progress, message),
        )
        model_id, engine = WHISPER_MODEL, "Whisper Turbo (faster-whisper)"
    else:
        aligned_by_index = align_prepared_text(words, language, audio_path, audio_duration, status_path)
        model_id, engine = MODELS[language], "WhisperX 3.8.6"
    for word in aligned_by_index.values():
        if isinstance(word, dict):
            for key in ("start", "end"):
                value = word.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
                    word[key] = float(value) + float(timeline_start)
    set_status(status_path, "running", "aligning", 90, "Формирую фразы и таймкоды…")
    result = build_result(
        text, words, aligned_by_index, composition, "", audio_duration
    )
    layer = request.get("layer")
    if not isinstance(layer, dict):
        raise ValidationError("Не получены сведения об исходном слое.")
    result["audio"] = {
        "layerId": layer.get("id"),
        "sourceItemId": layer.get("sourceItemId"),
        "sourcePath": layer.get("sourcePath"),
        "sourceName": layer.get("sourceName"),
        "durationSeconds": round(audio_duration, 3),
        "compositionStartSeconds": round(float(timeline_start), 3),
        "compositionEndSeconds": round(float(timeline_start + timeline_duration), 3),
        "sourceStartSeconds": layer.get("sourceStartSeconds"),
        "sourceEndSeconds": layer.get("sourceEndSeconds"),
        "stretch": layer.get("stretch"),
    }
    result["alignment"] = {
        "engine": engine,
        "source": "recognition" if automatic else "transcript",
        "model": model_id,
        "language": language,
        "timeBase": "composition-seconds",
    }
    atomic_json(result_path, result)
    set_status(status_path, "completed", "completed", 100, "Синхронизация завершена.")


def main() -> int:
    if len(sys.argv) != 4:
        print("Usage: align.py <input.json> <result.json> <status.json>", file=sys.stderr)
        return 2
    input_path, result_path, status_path = map(Path, sys.argv[1:4])
    try:
        run(input_path, result_path, status_path)
        return 0
    except ValidationError as error:
        set_status(status_path, "failed", "failed", 100, str(error), getattr(error, "code", None))
        return 1
    except Exception:
        # Never log arbitrary exception text; it may include the transcript.
        set_status(
            status_path, "failed", "failed", 100,
            "Ошибка локальной синхронизации. Проверьте выделенный слой и установку зависимостей.",
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
