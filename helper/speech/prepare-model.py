"""Explicit one-time download of local speech recognition or alignment weights.

Only model weights and NLTK tokenizer data are fetched. No project audio,
transcript, Magnific key, or composition metadata is read or transmitted.
"""

from __future__ import annotations

import os
import argparse
import hashlib
import shutil
import sys

from align import MODELS, NLTK_LANGUAGES, find_nltk_punkt_tab, model_cache_dir, model_root, nltk_cache_dir
from recognize import MODEL_FILES, WEIGHTS_SHA256, WHISPER_REPO, WHISPER_REVISION, model_installed, whisper_model_dir


def prepare_whisper() -> int:
    directory = whisper_model_dir()
    try:
        if not model_installed(directory):
            from huggingface_hub import snapshot_download

            print(f"Preparing Whisper Turbo in {directory}")
            snapshot_download(repo_id=WHISPER_REPO, revision=WHISPER_REVISION,
                              local_dir=str(directory), allow_patterns=list(MODEL_FILES), token=False)
        if not model_installed(directory):
            raise RuntimeError("The pinned model is incomplete")
        digest = hashlib.sha256()
        with (directory / "model.bin").open("rb") as stream:
            for block in iter(lambda: stream.read(4 * 1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != WEIGHTS_SHA256:
            raise RuntimeError("The existing model.bin does not match the Whisper Turbo checksum")
        print(f"Whisper Turbo is verified and ready for offline recognition: {directory}")
        return 0
    except Exception as error:
        print(f"Whisper Turbo preparation failed ({type(error).__name__}): {error}")
        return 1


def main() -> int:
    if not (3, 10) <= sys.version_info[:2] < (3, 14):
        print("WhisperX 3.8.6 requires Python 3.10–3.13.")
        return 2

    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--language", choices=["ru", "en"], default="ru")
    selection.add_argument("--whisper-turbo", action="store_true")
    options = parser.parse_args()
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    if options.whisper_turbo:
        return prepare_whisper()
    language = options.language
    model_id = MODELS[language]
    root = model_root(language)
    cache_dir = model_cache_dir(root, language)
    cache_dir.mkdir(parents=True, exist_ok=True)
    nltk_dir = nltk_cache_dir(root)
    print(f"Checking the public {language} alignment model and NLTK punkt_tab.")
    print(f"Local cache: {root}")
    try:
        import nltk
        import whisperx

        available = find_nltk_punkt_tab(root, nltk, language=language)
        if available is not None and available.resolve() != nltk_dir.resolve():
            source = available / "tokenizers" / "punkt_tab"
            if source.is_dir():
                destination = nltk_dir / "tokenizers" / "punkt_tab"
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(source, destination, dirs_exist_ok=True)
                print("Copied existing NLTK punkt_tab into the project cache.")
        if find_nltk_punkt_tab(root, nltk, language=language) != nltk_dir:
            nltk_dir.mkdir(parents=True, exist_ok=True)
            if not nltk.download(
                "punkt_tab", download_dir=str(nltk_dir), quiet=False, raise_on_error=True
            ):
                raise RuntimeError("NLTK download failed")
        if find_nltk_punkt_tab(root, nltk, language=language) != nltk_dir:
            raise RuntimeError(f"NLTK punkt_tab/{NLTK_LANGUAGES[language]} was not installed in the project cache")
        print(f"NLTK punkt_tab/{NLTK_LANGUAGES[language]} is available in the project cache.")
        model, _metadata = whisperx.load_align_model(
            language_code=language,
            device="cpu",
            model_name=model_id,
            model_dir=str(cache_dir),
            # Setup is the explicit online step: refs/main may exist before
            # weights, so it must be able to finish an interrupted download.
            # Complete files are reused by HF; runtime remains local-only.
            model_cache_only=False,
        )
        del model
        print("Model cache prepared. Runtime alignment will be offline.")
        return 0
    except Exception as error:
        print(f"Model preparation failed ({type(error).__name__}): {error}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
