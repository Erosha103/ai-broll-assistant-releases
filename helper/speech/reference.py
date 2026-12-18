"""Timestamp speech in the selected reference excerpt using the installed model."""

import json
import os
import sys
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")

from recognize import RecognitionError, recognize


def timed_words(audio, duration):
    try:
        _, words, timings = recognize(audio, None, duration, lambda *_: None)
    except RecognitionError as exc:
        return {"speech": exc.code, "words": []}
    items = [
        {"text": words[index].text, "start": round(timing["start"], 3), "end": round(timing["end"], 3)}
        for index, timing in timings.items()
    ]
    return {"speech": "local-whisper-turbo", "words": items}


def dictate(stream):
    pcm = stream.read(180 * 32000 + 1)
    if not 8000 <= len(pcm) <= 180 * 32000 or len(pcm) % 2:
        raise ValueError("Invalid PCM size")
    try:
        text, _, _ = recognize(pcm, None, len(pcm) / 32000, lambda *_: None)
    except RecognitionError as exc:
        if exc.code not in ("SPEECH_NOT_DETECTED", "WHISPER_NO_WORDS"):
            raise
        text = ""
    return {"text": text}


if __name__ == "__main__" and sys.argv[1:] == ["--dictation-pcm"]:
    print(json.dumps(dictate(sys.stdin.buffer), ensure_ascii=True))
elif __name__ == "__main__":
    print(json.dumps(timed_words(Path(sys.argv[1]), float(sys.argv[2])), ensure_ascii=True))
