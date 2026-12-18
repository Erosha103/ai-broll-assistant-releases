"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { prepareOutputDirectory } = require("./download");
const { serveFile } = require("./trends-media-assets");
const {
  SpeechError, cleanComposition, cleanLayer, atempoFilters, probeMedia, probeWavDuration, runCommand
} = require("./speech-service");

const SAMPLE_RATE = 48000;
const TTL_MS = 30 * 60 * 1000;
const CONVERSION_TIMEOUT_MS = 10 * 60 * 1000;
const TAKE_ID = /^[A-Za-z0-9_-]{32}$/;

async function projectFileOf(file) {
  if (typeof file !== "string" || !path.isAbsolute(file) || !/\.aepx?$/i.test(file)) {
    throw new SpeechError("SPEED_PROJECT_REQUIRED", "Сохраните проект After Effects перед обработкой скорости.");
  }
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new SpeechError("SPEED_PROJECT_REQUIRED", "Файл проекта After Effects недоступен.");
  }
  return path.resolve(file);
}

async function sourceSnapshot(file) {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile() || !stat.size) throw new SpeechError("SOURCE_NOT_FOUND", "Исходное видео недоступно.");
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function speedInput(raw) {
  const composition = cleanComposition(raw?.composition);
  // The composition may be shorter than the explicitly trimmed layer. Speed
  // is applied before the render boundary, on the entire selected source range.
  const layer = cleanLayer(raw?.layer, raw?.layer?.outPoint > composition.durationSeconds ?
    {...composition, durationSeconds:raw.layer.outPoint} : composition);
  if (layer.audioOnly) throw new SpeechError("UNSUPPORTED_SOURCE", "Изменение скорости доступно только для видео.");
  const rate = raw.rate;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 1 || rate > 2) {
    throw new SpeechError("SPEED_RANGE", "Задайте скорость от 1× до 2×.");
  }
  const duration = (layer.sourceEndSeconds - layer.sourceStartSeconds) / rate;
  if (duration < Math.max(0.1, composition.frameDuration) ||
      layer.compositionStartSeconds + duration > (raw?.fitSpeech === true ? 10800 : composition.durationSeconds) + 1e-6) {
    throw new SpeechError("SPEED_TIMELINE_RANGE", "При этой скорости участок слишком короткий или выходит за конец композиции.");
  }
  return { composition, layer, rate, duration };
}

function createSpeechSpeedService(options = {}) {
  const ffmpeg = options.ffmpegPath || process.env.AIBROLL_FFMPEG || "ffmpeg";
  const ffprobe = options.ffprobePath || process.env.AIBROLL_FFPROBE || "ffprobe";
  const takes = new Map();
  let converting = false;

  async function convert(args) {
    const result = await runCommand(ffmpeg, [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-n", ...args
    ], CONVERSION_TIMEOUT_MS).catch(() => {
      throw new SpeechError("FFMPEG_NOT_FOUND", "Не удалось запустить FFmpeg. Проверьте установку FFmpeg.", 503);
    });
    if (result.code !== 0 || result.timedOut) {
      throw new SpeechError("SPEED_CONVERSION_FAILED", "Не удалось подготовить звук с выбранной скоростью.");
    }
  }

  function getTake(id) {
    const take = TAKE_ID.test(String(id)) && takes.get(id);
    if (!take || Date.now() >= take.expires) {
      throw new SpeechError("SPEED_PREVIEW_EXPIRED", "Срок предпросмотра истёк. Подготовьте его заново.", 404);
    }
    return take;
  }

  async function prepare(raw) {
    const { composition, layer, rate, duration } = speedInput(raw);
    if (converting || takes.size >= 12) {
      throw new SpeechError("SPEED_BUSY", "Дождитесь предыдущей обработки или закройте её предпросмотр.", 409);
    }
    converting = true;
    let directory;
    try {
      const projectFile = await projectFileOf(composition.projectFile);
      const source = await sourceSnapshot(layer.sourcePath);
      const media = await probeMedia(layer.sourcePath, ffprobe, composition, layer);
      directory = await fs.mkdtemp(path.join(options.temporaryRoot || os.tmpdir(), "aibroll-speed-"));
      const takePath = path.join(directory, "listen.wav");
      const processed = path.join(directory, "processed.wav");
      const from = (layer.sourceStartSeconds + media.videoStartTime).toFixed(9);
      const to = (layer.sourceEndSeconds + media.videoStartTime).toFixed(9);
      const filters = [
        `atrim=start=${from}:end=${to}`, `asetpts=PTS-(${from})/TB`,
        `aresample=${SAMPLE_RATE}:async=1:first_pts=0`, ...atempoFilters(100 / rate)
      ];
      await convert(["-copyts", "-i", layer.sourcePath, "-map", `0:${media.audioStreamIndex}`,
        "-af", filters.join(","), "-c:a", "pcm_s16le", processed]);
      const actual = await probeWavDuration(processed, ffprobe);
      // Trim or pad only the filter's short edge. A missing audio segment should fail.
      if (Math.abs(actual - duration) > 0.1) {
        throw new SpeechError("SPEED_AUDIO_SYNC", "В выбранном участке длительность аудио не совпадает с видео. Проверьте исходные дорожки.");
      }
      const samples = Math.round(duration * SAMPLE_RATE);
      await convert(["-i", processed, "-af", `apad=whole_len=${samples},atrim=end_sample=${samples}`,
        "-c:a", "pcm_s16le", takePath]);
      await fs.unlink(processed);
      if (await sourceSnapshot(layer.sourcePath) !== source) {
        throw new SpeechError("SPEED_SOURCE_CHANGED", "Исходное видео изменилось. Подготовьте предпросмотр заново.");
      }
      const id = crypto.randomBytes(24).toString("base64url");
      const take = { projectFile, source, sourcePath: layer.sourcePath, takePath, directory,
        duration, rate, expires: Date.now() + TTL_MS };
      takes.set(id, take);
      take.timer = setTimeout(() => { void discard(id); }, TTL_MS);
      take.timer.unref();
      return { id, duration, rate };
    } catch (error) {
      if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally { converting = false; }
  }

  async function discard(id) {
    const take = takes.get(id);
    if (!take) return;
    takes.delete(id);
    clearTimeout(take.timer);
    // An active media reader can hold the WAV open briefly on Windows.
    await fs.rm(take.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
  }

  async function publish(id) {
    const take = getTake(id);
    if (await sourceSnapshot(take.sourcePath) !== take.source) {
      throw new SpeechError("SPEED_SOURCE_CHANGED", "Исходное видео изменилось. Подготовьте предпросмотр заново.");
    }
    const projectFile = await projectFileOf(take.projectFile);
    const broll = await prepareOutputDirectory(path.dirname(projectFile));
    const directory = path.join(broll, "speech");
    await fs.mkdir(directory, { recursive: true });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new SpeechError("SPEED_OUTPUT_PATH", "Папка B-roll/speech должна быть обычной папкой проекта.");
    }
    const file = path.join(directory, `speech-speed-${id}.wav`);
    if (!take.copy) {
      take.copy = fs.copyFile(take.takePath, file, constants.COPYFILE_EXCL)
        .catch(() => {
          take.copy = null;
          throw new SpeechError("SPEED_OUTPUT_FAILED", "Не удалось сохранить WAV в папку B-roll/speech.");
        });
    }
    await take.copy;
    const saved = await fs.lstat(file).catch(() => null);
    if (!saved?.isFile() || saved.isSymbolicLink() || saved.size !== (await fs.stat(take.takePath)).size) {
      throw new SpeechError("SPEED_OUTPUT_FAILED", "Подготовленный WAV в папке проекта изменился.");
    }
    return { path: file, duration: take.duration, rate: take.rate };
  }

  return { prepare, publish, discard, serve: (id, request, response) =>
    serveFile(getTake(id).takePath, "audio/wav", request, response) };
}

module.exports = { createSpeechSpeedService };
