"""Conservative spoken English tokens with an exact map to source words.

The user's transcript is never changed. Unknown notation stays unaligned rather
than turning, for example, ``50K`` into the unrelated token ``k``.
"""

from __future__ import annotations

import math
import re
from typing import Any

from alignment_core import ValidationError

_SMALL = (
    "zero one two three four five six seven eight nine ten eleven twelve "
    "thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
).split()
_TENS = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split()
_INTEGER = re.compile(r"(?:0|[1-9][0-9]{0,8}|[1-9][0-9]{0,2}(?:,[0-9]{3}){1,2})\Z")
_WORD = re.compile(r"[a-z]+(?:'[a-z]+)*(?:-[a-z]+(?:'[a-z]+)*)*\Z")
_OUTER = ' \t\r\n.,!?;:"()[]{}«»“”'
_SCALES = {"hundred", "thousand", "million", "billion"}


def _clean(value: str) -> str:
    # Apostrophes inside words have acoustic meaning in English contractions.
    value = value.replace("’", "'").replace("‘", "'")
    value = value.replace("‐", "-").replace("‑", "-")
    numeric_start = value.lstrip(' \t\r\n:\"()[]{}«»“”\'')
    if re.match(r"[.,][0-9]", numeric_start):
        return numeric_start.lower()  # .5 must not silently become five.
    return value.strip(_OUTER).strip("'").lower()


def _cardinal(number: int) -> list[str]:
    if number < 20:
        return [_SMALL[number]]
    if number < 100:
        return [_TENS[number // 10]] + (_cardinal(number % 10) if number % 10 else [])
    if number < 1000:
        return [_SMALL[number // 100], "hundred"] + (_cardinal(number % 100) if number % 100 else [])
    for divisor, name in ((1_000_000, "million"), (1000, "thousand")):
        if number >= divisor:
            return _cardinal(number // divisor) + [name] + (_cardinal(number % divisor) if number % divisor else [])
    raise ValueError("cardinal outside supported range")


def _integer(value: str, money: bool) -> int | None:
    if not _INTEGER.fullmatch(value):
        return None
    number = int(value.replace(",", ""))
    # Bare years have several legitimate readings (e.g. twenty twenty-four).
    # An explicitly written dollar amount has an unambiguous cardinal meaning.
    if not money and "," not in value and 1900 <= number <= 2099:
        return None
    return number


def model_tokens(words: list[Any], dictionary: dict[str, int]) -> tuple[list[int], list[str]]:
    """Return CTC tokens and possibly repeated indices into original words.

    Supports ordinary letters/contractions, hyphenated words, integer cardinals
    and explicit dollar amounts. Dates, versions, decimals, percentages, compact
    amounts (50K), leading zeros and other ambiguous notation stay unsupported.
    In ``$5 million``, the tokens ``million dollars`` belong to ``million``.
    """
    indices: list[int] = []
    tokens: list[str] = []
    clean = [_clean(word.text) for word in words]
    expansions: dict[int, list[str]] = {}
    index = 0
    while index < len(clean):
        value = clean[index]
        currency = value.startswith("$")
        numeric = value[1:] if currency else value
        number = _integer(numeric, currency)
        if number is not None:
            spoken = _cardinal(number)
            if currency:
                scale = clean[index + 1] if index + 1 < len(clean) else ""
                amount_ends_with_digit = words[index].text.rstrip('\"”’\')]}').endswith(tuple("0123456789"))
                if scale in _SCALES and amount_ends_with_digit:
                    suffix = [scale, "dollars"]
                    if all(char in dictionary for token in spoken + suffix for char in token):
                        expansions[index] = spoken
                        expansions[index + 1] = suffix
                    index += 2
                    continue
                spoken.append("dollar" if number == 1 else "dollars")
            expansions[index] = spoken
        elif _WORD.fullmatch(value):
            expansions[index] = value.split("-")
        index += 1
    for index, spoken in expansions.items():
        if spoken and all(char in dictionary for token in spoken for char in token):
            indices.extend([index] * len(spoken))
            tokens.extend(spoken)
    if not tokens:
        raise ValidationError("Английская модель не поддерживает этот текст. Проверьте язык и напишите неоднозначные числа словами.")
    return indices, tokens


def merge_aligned(indices: list[int], aligned_words: list[Any]) -> dict[int, dict[str, float | None]]:
    """Merge complete, finite, monotonic token timings into source-word bounds.

    If any generated token is unaligned, its original word remains unaligned.
    Timestamps are never interpolated, guessed or borrowed from adjacent words.
    """
    if len(indices) != len(aligned_words):
        raise ValidationError("Модель не смогла сопоставить все слова. Проверьте расшифровку.")
    result: dict[int, dict[str, float | None]] = {}
    previous_index = -1
    previous_start: float | None = None
    previous_end: float | None = None
    invalid: set[int] = set()
    for index, aligned in zip(indices, aligned_words):
        if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index < previous_index:
            raise ValidationError("Нарушено соответствие слов исходной расшифровке.")
        previous_index = index
        item = result.setdefault(index, {"start": None, "end": None})
        start = aligned.get("start") if isinstance(aligned, dict) else None
        end = aligned.get("end") if isinstance(aligned, dict) else None
        valid = all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in (start, end))
        if valid:
            valid = start >= 0 and end > start and (previous_start is None or start >= previous_start) and (previous_end is None or end >= previous_end)
        if not valid:
            invalid.add(index)
            continue
        previous_start, previous_end = float(start), float(end)
        if item["start"] is None:
            item["start"] = float(start)
        item["end"] = float(end)
        score = aligned.get("score")
        if isinstance(score, (int, float)) and not isinstance(score, bool) and 0 <= score <= 1:
            item["score"] = min(item.get("score", 1.0), float(score))
    for index in invalid:
        result[index] = {"start": None, "end": None}
    return result
