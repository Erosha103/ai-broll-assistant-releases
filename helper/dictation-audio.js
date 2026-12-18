"use strict";

const RATE = 16000;
const MAX_SECONDS = 180;
const MAX_BYTES = MAX_SECONDS * RATE * 2;
const MAX_BASE64 = Math.ceil(MAX_BYTES / 3) * 4;
const MAX_TEXT = 12000;

function validPcm(audio) {
  return Buffer.isBuffer(audio) && audio.length >= 8000 && audio.length <= MAX_BYTES && audio.length % 2 === 0;
}

// Only construct audio in memory from a bounded, raw, single-channel sample buffer.
// Never pass a caller-supplied URL, local file or arbitrary container to Codex.
function wavUrl(audio) {
  if (!validPcm(audio)) throw new RangeError("Invalid dictation PCM");
  const wav = Buffer.alloc(44 + audio.length);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36);
  wav.writeUInt32LE(audio.length, 40); audio.copy(wav, 44);
  return "data:audio/wav;base64," + wav.toString("base64");
}

module.exports = { MAX_SECONDS, MAX_BYTES, MAX_BASE64, MAX_TEXT, validPcm, wavUrl };
