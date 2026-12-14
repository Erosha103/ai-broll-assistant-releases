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


if __name__ == "__main__":
    print(json.dumps(timed_words(Path(sys.argv[1]), float(sys.argv[2])), ensure_ascii=True))
