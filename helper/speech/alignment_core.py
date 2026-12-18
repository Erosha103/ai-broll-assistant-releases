"""Pure text/timing helpers for the local forced aligner.

All times are seconds relative to frame 0 of the composition.  We deliberately
do not invent a timestamp for a word that the acoustic model did not align.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any


MAX_TEXT_CHARS = 200_000
MAX_PHRASE_WORDS = 14
_TOKEN_RE = re.compile(r"\S+")
_END_RE = re.compile(r'[.!?…;:]+[»”"\'\)\]]*$')
_PUNCTUATION_ONLY_END_RE = re.compile(r'^[\s.!?…;:»”"\'\)\]]+$')


class ValidationError(Exception):
    """An input error that can be shown directly in the panel."""


def transcript_language(text: str) -> str:
    """Choose between installed RU/EN aligners from writing, never transcribe audio."""
    russian = len(re.findall(r"[а-яё]", text.lower()))
    english = len(re.findall(r"[a-z]", text.lower()))
    letters = sum(char.isalpha() for char in text)
    if not letters or (russian + english) / letters < 0.9:
        raise ValidationError("Поддерживается синхронизация русского и английского текста. Не удалось определить язык расшифровки.")
    if russian / letters >= 0.7:
        return "ru"
    if english / letters >= 0.7:
        return "en"
    raise ValidationError("В расшифровке смешаны русский и английский языки. Синхронизируйте отдельные речевые участки на одном языке.")


@dataclass(frozen=True)
class SourceWord:
    text: str
    start_offset: int
    end_offset: int

    @property
    def model_text(self) -> str:
        # The Russian CTC vocabulary contains letters and a word separator.
        # Punctuation (including hyphens) is not spoken and is kept only in
        # sourceText / phrase text.
        return "".join(char.lower() for char in self.text if char.isalpha())


def source_words(text: str) -> list[SourceWord]:
    if not isinstance(text, str) or not text.strip():
        raise ValidationError("Вставьте точную расшифровку речи.")
    if len(text) > MAX_TEXT_CHARS:
        raise ValidationError("Расшифровка слишком длинная для одного задания.")

    words = [
        SourceWord(match.group(), match.start(), match.end())
        for match in _TOKEN_RE.finditer(text)
        if any(char.isalpha() or char.isdigit() for char in match.group())
    ]
    if not words:
        raise ValidationError("В расшифровке не найдены слова.")
    return words


_SMALL = "ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать".split()
_TENS = "двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто".split()
_HUNDREDS = "сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот".split()
_NUMBER = re.compile(r"([+-]?)(0|[1-9][0-9]{0,8})(?:[,.]([0-9]{1,3}))?(%?)")


def _form(n: int, one: str, few: str, many: str) -> str:
    if 11 <= n % 100 <= 14:
        return many
    if n % 10 == 1:
        return one
    return few if 2 <= n % 10 <= 4 else many


def _cardinal(n: int, feminine: bool = False) -> list[str]:
    if not n:
        return ["ноль"]
    spoken = []
    for scale, forms in ((1000000, ("миллион", "миллиона", "миллионов")),
                         (1000, ("тысяча", "тысячи", "тысяч"))):
        group, n = divmod(n, scale)
        if group:
            spoken.extend(_cardinal(group, scale == 1000))
            spoken.append(_form(group, *forms))
    if n >= 100:
        spoken.append(_HUNDREDS[n // 100 - 1])
        n %= 100
    if n >= 20:
        spoken.append(_TENS[n // 10 - 2])
        n %= 10
    if n:
        spoken.append({1: "одна", 2: "две"}.get(n, _SMALL[n]) if feminine else _SMALL[n])
    return spoken


def _spoken_number(text: str) -> list[str]:
    # Keep dates, ordinals, ranges and mixed units for manual review.
    match = _NUMBER.fullmatch(text.strip('«»“”"()[]{}!?;:').rstrip(".,"))
    if not match:
        return []
    sign, whole, fraction, percent = match.groups()
    n = int(whole)
    if not fraction and not percent and 1900 <= n <= 2099:
        return []
    spoken = {"-": ["минус"], "+": ["плюс"]}.get(sign, [])
    spoken.extend(_cardinal(n, bool(fraction)))
    if fraction:
        spoken.append(_form(n, "целая", "целых", "целых"))
        part = int(fraction)
        spoken.extend(_cardinal(part, True))
        stem = ("десят", "сот", "тысячн")[len(fraction) - 1]
        spoken.append(stem + _form(part, "ая", "ых", "ых"))
    if percent:
        spoken.append("процента" if fraction else _form(n, "процент", "процента", "процентов"))
    return spoken


def model_words(words: list[SourceWord], dictionary: dict[str, int]) -> tuple[list[int], list[str]]:
    """Return source indices and model tokens, omitting unsupported words."""
    indices: list[int] = []
    tokens: list[str] = []
    for index, word in enumerate(words):
        parts = _spoken_number(word.text) if any(c.isdigit() for c in word.text) else [word.model_text]
        if parts and all(part and all(c in dictionary for c in part) for part in parts):
            indices.extend([index] * len(parts))
            tokens.extend(parts)
    if not tokens:
        raise ValidationError(
            "Модель выравнивания не поддерживает символы расшифровки. Проверьте язык и напишите числа словами."
        )
    return indices, tokens


def validate_composition(composition: Any) -> tuple[dict[str, Any], float, float]:
    if not isinstance(composition, dict):
        raise ValidationError("Не получены сведения об активной композиции.")

    def positive_number(key: str) -> float:
        value = composition.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValidationError("Не получены корректные параметры композиции.")
        value = float(value)
        if not math.isfinite(value) or value <= 0:
            raise ValidationError("Не получены корректные параметры композиции.")
        return value

    duration = positive_number("durationSeconds")
    frame_duration = composition.get("frameDuration")
    if isinstance(frame_duration, (int, float)) and not isinstance(frame_duration, bool):
        frame_duration = float(frame_duration)
        if not math.isfinite(frame_duration) or frame_duration <= 0:
            frame_duration = None
    else:
        frame_duration = None
    if frame_duration is None:
        frame_rate = positive_number("frameRate")
        frame_duration = 1.0 / frame_rate
    else:
        frame_rate = 1.0 / frame_duration

    # Only ordinary composition metadata is written to the saved result.
    allowed = (
        "id", "itemId", "name", "compName", "durationSeconds", "frameRate",
        "frameDuration", "displayStartTime", "displayStartFrame", "dropFrame",
        "width", "height", "projectFile", "timeBasis", "audioSource",
    )
    safe_composition = {key: composition[key] for key in allowed if key in composition}
    safe_composition["durationSeconds"] = duration
    safe_composition["frameRate"] = frame_rate
    safe_composition["frameDuration"] = frame_duration
    return safe_composition, duration, frame_duration


def _time(value: Any, duration: float, tolerance: float) -> float | None:
    if value is None or isinstance(value, (bool, str)):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(number) or number < 0 or number > duration + tolerance:
        return None
    # Small positive encoder padding may produce a timestamp after comp end.
    # Do not silently clamp it to a made-up end time.
    if number > duration:
        return None
    return round(number, 3)


def _frame_bounds(start: float, end: float, frame_duration: float) -> tuple[int, int]:
    # Word time is kept at millisecond resolution. Frame indices merely show
    # which AE frames intersect the spoken interval.
    first = max(0, int(math.floor(start / frame_duration + 1e-9)))
    after_last = max(first + 1, int(math.ceil(end / frame_duration - 1e-9)))
    return first, after_last


def build_result(
    source_text: str,
    words: list[SourceWord],
    aligned_by_source_index: dict[int, dict[str, Any]],
    composition: dict[str, Any],
    audio_path: str,
    audio_duration: float,
) -> dict[str, Any]:
    safe_composition, duration, frame_duration = validate_composition(composition)
    tolerance = max(frame_duration * 2, 0.12)
    timed_words: list[dict[str, Any]] = []
    previous_start: float | None = None
    for index, source in enumerate(words):
        raw = aligned_by_source_index.get(index) or {}
        start = _time(raw.get("start"), duration, tolerance)
        end = _time(raw.get("end"), duration, tolerance)
        if (
            start is None
            or end is None
            or end <= start
            or (previous_start is not None and start < previous_start)
        ):
            start = end = None
        else:
            previous_start = start
        item: dict[str, Any] = {
            "index": index,
            "text": source.text,
            "start": start,
            "end": end,
        }
        if start is not None and end is not None:
            score = raw.get("score")
            if isinstance(score, (int, float)) and not isinstance(score, bool) and 0 <= score <= 1:
                item["alignmentScore"] = round(float(score), 3)
            item["startFrame"], item["endFrameExclusive"] = _frame_bounds(
                start, end, frame_duration
            )
        else:
            item["reviewRequired"] = True
        timed_words.append(item)

    phrase_ranges: list[tuple[int, int]] = []
    phrase_first = 0
    for index, word in enumerate(words):
        next_word = words[index + 1] if index + 1 < len(words) else None
        gap = (
            source_text[word.end_offset : next_word.start_offset]
            if next_word is not None else source_text[word.end_offset :]
        )
        punctuation_after_word = bool(_END_RE.search(word.text))
        punctuation_in_gap = bool(
            gap.strip() and _PUNCTUATION_ONLY_END_RE.fullmatch(gap)
            and any(char in ".!?…;:" for char in gap)
        )
        break_here = (
            next_word is None
            or punctuation_after_word
            or punctuation_in_gap
            or "\n" in gap
            or index - phrase_first + 1 >= MAX_PHRASE_WORDS
        )
        if break_here:
            phrase_ranges.append((phrase_first, index + 1))
            phrase_first = index + 1

    phrases: list[dict[str, Any]] = []
    for first, after_last in phrase_ranges:
        text_end = (
            words[after_last].start_offset
            if after_last < len(words) else len(source_text)
        )
        phrase_words = timed_words[first:after_last]
        start = phrase_words[0]["start"]
        end = phrase_words[-1]["end"]
        needs_review = any(word["start"] is None for word in phrase_words)
        phrase: dict[str, Any] = {
            "id": len(phrases) + 1,
            "text": source_text[words[first].start_offset:text_end].strip(),
            "wordStartIndex": first,
            "wordEndIndex": after_last,  # exclusive
            "start": start,
            "end": end,
            "reviewRequired": needs_review or start is None or end is None,
        }
        if start is not None and end is not None:
            phrase["startFrame"], phrase["endFrameExclusive"] = _frame_bounds(
                start, end, frame_duration
            )
        phrases.append(phrase)

    return {
        "schemaVersion": 1,
        "sourceText": source_text,
        "words": timed_words,
        "phrases": phrases,
        "composition": safe_composition,
        "audio": {
            "path": audio_path,
            "durationSeconds": round(audio_duration, 3),
        },
    }
