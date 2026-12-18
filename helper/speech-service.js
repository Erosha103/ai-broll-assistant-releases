"use strict";

// Local-only speech jobs. The child receives file paths, never transcript text
// on its command line; the temporary input is removed after the child exits.
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { verifySpeechSource } = require("./codex-contract");
const { SpeechWorkspaceError, targetOf, targetKey } = require("./speech-workspace-store");

class SpeechError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "SpeechError";
    this.code = code;
    this.status = status;
  }
}

function audioExtractionError(conversion) {
  const stderr = conversion.stderr || "";
  let error;
  if (conversion.timedOut) {
    error = new SpeechError("AUDIO_EXTRACT_TIMEOUT", "FFmpeg не успел извлечь звук. Проверьте доступ к исходнику и попробуйте на его локальной копии.", 504);
  } else if (/no space left|disk full|not enough space/i.test(stderr)) {
    error = new SpeechError("ENOSPC", "На диске с временной папкой Helper не хватает места для WAV.", 507);
  } else if (/permission denied|access is denied|sharing violation/i.test(stderr)) {
    error = new SpeechError("EACCES", "FFmpeg не получил доступ к исходному видео или временной папке Helper.", 403);
  } else if (/decoder .*not found|unsupported codec|could not find decoder/i.test(stderr)) {
    error = new SpeechError("AUDIO_DECODER_UNAVAILABLE", "FFmpeg не поддерживает аудиокодек исходника. Используйте копию с дорожкой AAC или PCM.");
  } else {
    error = new SpeechError("AUDIO_EXTRACT_FAILED", "FFmpeg не смог извлечь аудио. Проверьте, что исходный видеофайл воспроизводится со звуком и доступен на диске.");
  }
  if (Number.isInteger(conversion.code)) { error.diagnostic = { exitCode: conversion.code }; }
  return error;
}

function speechStorageError(error) {
  if (error.code === "ENOSPC") {
    return new SpeechError("ENOSPC", "На диске Helper не хватает места для синхронизации речи.", 507);
  }
  if (["EACCES", "EPERM", "EBUSY", "ENOENT", "ENOTDIR"].includes(error.code)) {
    return new SpeechError(error.code, "Helper не смог записать временные данные синхронизации. Проверьте доступ к его рабочей папке.", 503);
  }
  return error;
}

const finite = value => typeof value === "number" && Number.isFinite(value);

function cleanComposition(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpeechError("INVALID_COMPOSITION", "Получите данные активной композиции заново.");
  }
  const durationSeconds = raw.durationSeconds;
  const frameRate = raw.frameRate;
  if (!finite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 8 * 3600 ||
      !finite(frameRate) || frameRate <= 0 || frameRate > 240) {
    throw new SpeechError("INVALID_COMPOSITION", "Некорректная длительность или частота кадров композиции.");
  }
  return {
    name: typeof raw.compName === "string" ? raw.compName.slice(0, 500) : "",
    itemId: Number.isSafeInteger(raw.compId) ? raw.compId : null,
    durationSeconds,
    frameRate,
    frameDuration: finite(raw.frameDuration) && raw.frameDuration > 0 ? raw.frameDuration : 1 / frameRate,
    displayStartTime: finite(raw.displayStartTime) ? raw.displayStartTime : 0,
    displayStartFrame: Number.isSafeInteger(raw.displayStartFrame) ? raw.displayStartFrame : null,
    dropFrame: raw.dropFrame === true,
    width: Number.isSafeInteger(raw.width) ? raw.width : null,
    height: Number.isSafeInteger(raw.height) ? raw.height : null,
    projectFile: typeof raw.projectFile === "string" ? raw.projectFile : null,
    timeBasis: "seconds from composition start",
    audioSource: "selected footage layer"
  };
}

function cleanLayer(raw, composition) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpeechError("NO_LAYER", "Выделите один слой с речью на таймлайне.");
  }
  const audioOnly = raw.sourceHasVideo === false && typeof raw.sourcePath === "string" && /\.(wav|mp3)$/i.test(raw.sourcePath);
  if (raw.sourceType !== "FileSource" || (!audioOnly && raw.sourceHasVideo !== true) || (audioOnly && raw.alignedAudioPath != null)) {
    throw new SpeechError("UNSUPPORTED_SOURCE", "Выберите локальное видео с речью, WAV или MP3.");
  }
  if (raw.hasAudio !== true || raw.sourceHasAudio !== true || raw.audioEnabled !== true) {
    throw new SpeechError("NO_LAYER_AUDIO", "У выбранного слоя нет включённого исходного звука.");
  }
  if (raw.timeRemapEnabled === true) {
    throw new SpeechError("TIME_REMAP_UNSUPPORTED", "Для слоя включён Time Remapping. Выберите слой без изменения времени.");
  }
  if (raw.useProxy === true || (finite(raw.sourceLoop) && raw.sourceLoop !== 1)) {
    throw new SpeechError("COMPLEX_SOURCE", "Прокси или циклический источник не поддерживается для точной синхронизации.");
  }
  if (typeof raw.sourcePath !== "string" || !raw.sourcePath || !path.isAbsolute(raw.sourcePath)) {
    throw new SpeechError("INVALID_SOURCE_PATH", "Не получен путь к локальному исходному видео.");
  }
  const alignedAudio = raw.alignedAudioPath;
  if (alignedAudio != null && (typeof alignedAudio !== "string" || !path.isAbsolute(alignedAudio) ||
      !/^speech-speed-[A-Za-z0-9_-]{32}\.wav$/.test(path.basename(alignedAudio)))) {
    throw new SpeechError("INVALID_SPEED_AUDIO", "Не удалось определить связанный WAV ускоренной речи.");
  }
  for (const key of ["startTime", "inPoint", "outPoint", "stretch", "sourceDurationSeconds"]) {
    if (!finite(raw[key])) throw new SpeechError("INVALID_LAYER_TIME", "У слоя некорректные параметры времени.");
  }
  if (raw.stretch <= 0 || raw.stretch > 9900) {
    throw new SpeechError("UNSUPPORTED_STRETCH", "Обратное воспроизведение или недопустимая скорость слоя не поддерживается.");
  }
  if (raw.sourceDurationSeconds <= 0 || raw.inPoint >= raw.outPoint) {
    throw new SpeechError("INVALID_LAYER_TIME", "У слоя нет доступного участка для синхронизации.");
  }
  const compStart = Math.max(0, raw.inPoint);
  const compEnd = Math.min(composition.durationSeconds, raw.outPoint);
  if (compEnd - compStart < 0.1) {
    throw new SpeechError("LAYER_OUTSIDE_COMP", "Видимый участок слоя слишком короткий или лежит вне композиции.");
  }
  // AE startTime anchors source time 0; stretch is percentage of duration.
  const sourceStart = (compStart - raw.startTime) * 100 / raw.stretch;
  const sourceEnd = (compEnd - raw.startTime) * 100 / raw.stretch;
  // Do not clamp a missing part of the source without also shifting the
  // composition offset: that would silently make every word time incorrect.
  if (sourceStart < -1e-6 || sourceEnd > raw.sourceDurationSeconds + 1e-6 || sourceEnd <= sourceStart) {
    throw new SpeechError("SOURCE_RANGE", "Участок слоя выходит за границы исходного файла. Проверьте обрезку и смещение.");
  }
  return {
    index: Number.isSafeInteger(raw.index) ? raw.index : null,
    id: Number.isSafeInteger(raw.id) ? raw.id : null,
    sourceItemId: Number.isSafeInteger(raw.sourceItemId) ? raw.sourceItemId : null,
    name: typeof raw.name === "string" ? raw.name.slice(0, 500) : "",
    sourceName: typeof raw.sourceName === "string" ? raw.sourceName.slice(0, 500) : path.basename(raw.sourcePath),
    sourcePath: path.resolve(raw.sourcePath),
    ...(audioOnly ? { audioOnly: true } : {}),
    ...(alignedAudio ? { alignedAudioPath: path.resolve(alignedAudio) } : {}),
    sourceDurationSeconds: raw.sourceDurationSeconds,
    startTime: raw.startTime, inPoint: raw.inPoint, outPoint: raw.outPoint,
    stretch: raw.stretch,
    sourceStartSeconds: Math.max(0, sourceStart), sourceEndSeconds: sourceEnd,
    compositionStartSeconds: compStart, compositionEndSeconds: compEnd
  };
}

function atempoFilters(stretch) {
  // Chain factors in 0.5..2; FFmpeg may skip samples when atempo > 2.
  let speed = 100 / stretch;
  const factors = [];
  while (speed > 2 + 1e-9) { factors.push(2); speed /= 2; }
  while (speed < 0.5 - 1e-9) { factors.push(0.5); speed /= 0.5; }
  if (Math.abs(speed - 1) > 1e-9) factors.push(speed);
  return factors.map(factor => `atempo=${factor.toFixed(8)}`);
}

function ffmpegArgs(sourcePath, wavPath, layer, audioStreamIndex, videoStartTime) {
  const filters = [
    `atrim=start=${(layer.sourceStartSeconds + videoStartTime).toFixed(6)}:end=${(layer.sourceEndSeconds + videoStartTime).toFixed(6)}`,
    "asetpts=PTS-STARTPTS", ...atempoFilters(layer.stretch),
    `atrim=duration=${(layer.compositionEndSeconds - layer.compositionStartSeconds).toFixed(6)}`,
    "asetpts=PTS-STARTPTS", "aresample=16000"
  ];
  return [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-copyts",
    "-i", sourcePath, "-map", `0:${audioStreamIndex}`, "-vn", "-sn", "-dn",
    "-af", filters.join(","), "-ac", "1", "-ar", "16000",
    "-c:a", "pcm_s16le", "-f", "wav", wavPath
  ];
}

function validateStartInput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      typeof raw.text !== "string" || raw.text.length > 100000 ||
      (!raw.text.trim() && !["ru", "en"].includes(raw.recognitionLanguage))) {
    throw new SpeechError("INVALID_TRANSCRIPT", "Вставьте расшифровку до 100 000 символов или выберите русский либо английский язык распознавания.");
  }
  const composition = cleanComposition(raw.composition);
  return { text: raw.text, composition, layer: cleanLayer(raw.layer, composition),
    ...(!raw.text.trim() ? { recognitionLanguage: raw.recognitionLanguage } : {}) };
}

function runCommand(program, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(program, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { reject(error); return; }
    const output = { stdout: "", stderr: "" };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    for (const kind of ["stdout", "stderr"]) {
      child[kind].on("data", chunk => {
        if (output[kind].length < 2 * 1024 * 1024) output[kind] += chunk.toString("utf8");
      });
    }
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, timedOut, ...output }); });
  });
}

async function probeMedia(mediaPath, ffprobePath, composition, layer) {
  let stat;
  try { stat = await fs.stat(mediaPath); } catch (error) {
    if (["EACCES", "EPERM", "EBUSY"].includes(error.code)) {
      throw new SpeechError(error.code, "Не удалось прочитать исходный файл. Проверьте доступ к файлу и его папке.", 403);
    }
    throw new SpeechError("SOURCE_NOT_FOUND", "Исходный файл не найден на диске.");
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new SpeechError("INVALID_SOURCE", "Исходный файл пуст или недоступен.");
  }
  let probe;
  try {
    probe = await runCommand(ffprobePath, [
      "-v", "error", "-show_entries", "format=duration,start_time:stream=index,codec_type,start_time",
      "-of", "json", mediaPath
    ], 30000);
  } catch (_) {
    throw new SpeechError("FFPROBE_NOT_FOUND", "Не удалось запустить FFprobe. Проверьте установку FFmpeg.", 503);
  }
  if (probe.code !== 0 || probe.timedOut) {
    throw new SpeechError("SOURCE_PROBE_FAILED", "FFprobe не смог прочитать исходный файл.");
  }
  let metadata;
  try { metadata = JSON.parse(probe.stdout); } catch (_) {
    throw new SpeechError("SOURCE_PROBE_FAILED", "FFprobe вернул некорректные сведения о файле.");
  }
  const streams = Array.isArray(metadata.streams) ? metadata.streams : [];
  const video = streams.find(item => item.codec_type === "video");
  const audio = streams.find(item => item.codec_type === "audio");
  if (!video && !layer.audioOnly) throw new SpeechError("NO_VIDEO_STREAM", "Исходный файл не содержит видеопотока.");
  if (!audio) throw new SpeechError("NO_AUDIO_STREAM", "Исходный файл не содержит аудиодорожки.");
  if (!Number.isSafeInteger(audio.index) || audio.index < 0) {
    throw new SpeechError("SOURCE_PROBE_FAILED", "Не удалось определить аудиодорожку исходного файла.");
  }
  const audioStart = Number(audio.start_time || metadata.format?.start_time || 0);
  // A standalone MP3 may have encoder delay and an attached cover image.
  // Its clock is the first decoded audio sample, regardless of the cover.
  const videoStart = layer.audioOnly ? audioStart : Number(video.start_time || metadata.format?.start_time || 0);
  const fileDuration = Number(metadata.format?.duration);
  const tolerance = Math.max(composition.frameDuration * 2, 0.12);
  // Do not silently drop a meaningful leading audio gap when atrim resets PTS.
  const streamStartTolerance = Math.min(tolerance, 0.04);
  if (!Number.isFinite(videoStart) || !Number.isFinite(audioStart) || Math.abs(videoStart - audioStart) > streamStartTolerance) {
    throw new SpeechError("STREAM_OFFSET", "Начало аудио и видео в исходном файле различается. Для точных таймкодов подготовьте файл с синхронными дорожками.");
  }
  if (Number.isFinite(fileDuration) && layer.sourceEndSeconds > fileDuration + tolerance) {
    throw new SpeechError("SOURCE_RANGE", "Выбранный участок выходит за длительность исходного файла.");
  }
  return { audioStreamIndex: audio.index, videoStartTime: videoStart };
}

async function probeWavDuration(wavPath, ffprobePath) {
  let probe;
  try {
    probe = await runCommand(ffprobePath, [
      "-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", wavPath
    ], 30000);
  } catch (_) {
    throw new SpeechError("FFPROBE_NOT_FOUND", "Не удалось запустить FFprobe.", 503);
  }
  if (probe.code !== 0 || probe.timedOut) throw new SpeechError("AUDIO_EXTRACT_FAILED", "Не удалось проверить извлечённый WAV.");
  let metadata;
  try { metadata = JSON.parse(probe.stdout); } catch (_) {
    throw new SpeechError("AUDIO_EXTRACT_FAILED", "Извлечённый WAV имеет неверный формат.");
  }
  const duration = Number(metadata.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || !metadata.streams?.some(item => item.codec_type === "audio")) {
    throw new SpeechError("AUDIO_EXTRACT_FAILED", "Из выбранного участка не удалось получить аудио.");
  }
  return duration;
}

async function removeJobFiles(directory) {
  // Directory comes only from mkdtemp under the private application temp root.
  await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
}

function createSpeechService(options = {}) {
  const pythonPath = options.pythonPath || process.env.AIBROLL_PYTHON ||
    path.join(__dirname, ".venv", "Scripts", "python.exe");
  const workerPath = options.workerPath || path.join(__dirname, "speech", "align.py");
  const ffmpegPath = options.ffmpegPath || process.env.AIBROLL_FFMPEG || "ffmpeg";
  const ffprobePath = options.ffprobePath || process.env.AIBROLL_FFPROBE || "ffprobe";
  const spawnProcess = options.spawnProcess || spawn;
  const mediaProbe = options.probeMedia || probeMedia;
  const commandRunner = options.runCommand || runCommand;
  const wavProbe = options.probeWavDuration || probeWavDuration;
  const temporaryRoot = options.temporaryRoot || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "AI-BRoll-Assistant", "temp");
  const diagnosticDirectory = options.diagnosticDirectory || path.join(__dirname, ".local", "speech-diagnostics");
  const workspaceStore = options.workspaceStore || null;
  let activeJob = null;
  let starting = false;
  let startingWorkspaceKey = null;
  const jobs = new Map();

  function workerDiagnostic(code, signal, status) {
    const stages = ["queued", "preparing", "alignment", "aligning", "result", "completed", "failed"];
    const exitCode = Number.isInteger(code) && code >= -2147483648 && code <= 4294967295 ? code : null;
    return {
      exitCode,
      exitCodeHex: exitCode === null ? null : "0x" + (exitCode >>> 0).toString(16).padStart(8, "0").toUpperCase(),
      signal: ["SIGABRT", "SIGINT", "SIGTERM", "SIGKILL", "SIGSEGV", "SIGILL", "SIGBUS", "SIGFPE"].includes(signal) ? signal : null,
      stage: status && stages.includes(status.stage) ? status.stage : "unknown",
      workerStatus: status && ["queued", "running", "completed", "failed"].includes(status.status) ? status.status : "unknown"
    };
  }

  async function saveFailureDiagnostic(job, failure) {
    // Keep only process metadata. Worker messages can contain a transcript or
    // local paths, so they are deliberately excluded from this retained file.
    const diagnostic = {
      schemaVersion: 1, jobId: job.id, timestamp: new Date().toISOString(),
      code: failure.code, stage: failure.stage,
      ...(failure.exitCode !== undefined ? {
        exitCode: failure.exitCode, exitCodeHex: failure.exitCodeHex,
        signal: failure.signal, workerStatus: failure.workerStatus
      } : {})
    };
    const temporary = path.join(diagnosticDirectory, ".last-failure." + job.id + ".tmp");
    try {
      await fs.mkdir(diagnosticDirectory, { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, JSON.stringify(diagnostic, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, path.join(diagnosticDirectory, "last-failure.json"));
    } catch (_) {
      // Diagnostic storage failure must not hide the worker error or prevent
      // removal of the temporary audio and transcript.
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  async function runWorker(inputFile, resultFile, statusFile) {
    let child;
    try {
      child = spawnProcess(pythonPath, ["-B", workerPath, inputFile, resultFile, statusFile], {
        cwd: __dirname, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
          HF_DATASETS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
          AIBROLL_FFPROBE: ffprobePath, AIBROLL_FFMPEG: ffmpegPath,
          // Windows CPU PyTorch 2.8 GELU can terminate natively (0xC0000005)
          // with parallel kernels. Scope the verified single-thread workaround
          // to this worker; never change the parent/AE/user environment.
          ...(process.platform === "win32" ? {
            SystemRoot: process.env.SystemRoot || process.env.WINDIR || "C:\\Windows",
            WINDIR: process.env.WINDIR || process.env.SystemRoot || "C:\\Windows",
            OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1"
          } : {})
        }
      });
    } catch (_) {
      throw new SpeechError("PYTHON_START_FAILED", "Не удалось запустить локальный Python.", 503);
    }
    // Keep a bounded tail in memory for classification. Python's raw stderr
    // can contain user paths or text and is never written to diagnostics.
    let stderr = "";
    child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-8192); });
    const exit = await new Promise((resolve, reject) => {
      child.once("error", () => reject(new SpeechError("PYTHON_START_FAILED", "Не удалось запустить локальный Python.", 503)));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const status = await readStatus(statusFile);
    const diagnostic = workerDiagnostic(exit.code, exit.signal, status);
    if (exit.code !== 0 || exit.signal) {
      let failure;
      if (status && status.status === "failed" && typeof status.message === "string" && status.message.trim()) {
        const recognitionCodes = ["WHISPER_MODEL_MISSING", "WHISPER_RUNTIME_UNAVAILABLE", "WHISPER_NO_WORDS", "SPEECH_NOT_DETECTED"];
        const code = recognitionCodes.includes(status.code) ? status.code : "ALIGNMENT_FAILED";
        failure = new SpeechError(code, status.message.slice(0, 500));
      } else if (/^(?:ModuleNotFoundError|ImportError):/m.test(stderr)) {
        failure = new SpeechError("PYTHON_WORKER_IMPORT_ERROR",
          "Локальный Python не смог загрузить модуль синхронизации. Сверьте файлы Helper и зависимости его виртуальной среды.", 503);
      } else if (/^(?:PermissionError|FileNotFoundError|OSError):/m.test(stderr)) {
        failure = new SpeechError("PYTHON_WORKER_IO_ERROR",
          "Локальный Python не смог прочитать или записать файл синхронизации. Проверьте доступ к временной папке и установке Helper.", 503);
      } else {
        const stageNames = { preparing: "подготовка модели", alignment: "сопоставление слов со звуком",
          aligning: "формирование таймкодов", result: "сохранение результата" };
        const detail = diagnostic.exitCode === null ? "код выхода неизвестен"
          : `код ${diagnostic.exitCode} / ${diagnostic.exitCodeHex}`;
        const signalDetail = diagnostic.signal ? `; сигнал ${diagnostic.signal}` : "";
        const stageDetail = stageNames[diagnostic.stage] ? ` на этапе «${stageNames[diagnostic.stage]}»` : "";
        failure = new SpeechError("ALIGNMENT_WORKER_EXITED",
          `Процесс локальной синхронизации неожиданно завершился${stageDetail} (${detail}${signalDetail}). Результат не получен.`);
      }
      failure.diagnostic = diagnostic;
      throw failure;
    }
    let result;
    try { result = JSON.parse(await fs.readFile(resultFile, "utf8")); } catch (_) {
      const failure = new SpeechError("INVALID_RESULT", "Не удалось прочитать результат локальной синхронизации.");
      failure.diagnostic = diagnostic;
      throw failure;
    }
    try { validateResult(result, false); }
    catch (error) { error.diagnostic = diagnostic; throw error; }
    return result;
  }

  async function execute(job, input) {
    const startedAt = Date.now();
    const record = options.recordDiagnostic || (() => {});
    const directory = job.directory;
    const inputFile = path.join(directory, "input.json");
    const resultFile = path.join(directory, "result.json");
    const statusFile = job.statusFile;
    const wavPath = path.join(directory, "speech.wav");
    let terminalStatus = "completed";
    let terminalMessage = "Готово. Проверьте границы фраз.";
    try {
      job.status = "running";
      job.stage = "extracting";
      record("speech_start", "stage", { stage: job.stage });
      job.progress = 3;
      job.message = "Получение аудио выделенного слоя…";
      const expected = input.layer.compositionEndSeconds - input.layer.compositionStartSeconds;
      let args;
      if (input.layer.alignedAudioPath) {
        const duration = await wavProbe(input.layer.alignedAudioPath, ffprobePath);
        if (Math.abs(duration - expected) > 0.002) {
          throw new SpeechError("INVALID_SPEED_AUDIO", "Длительность связанного WAV изменилась. Проверьте слой ускоренной речи.");
        }
        args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", input.layer.alignedAudioPath,
          "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath];
      } else {
        const media = await mediaProbe(input.layer.sourcePath, ffprobePath, input.composition, input.layer);
        args = ffmpegArgs(input.layer.sourcePath, wavPath, input.layer, media.audioStreamIndex, media.videoStartTime);
      }
      let conversion;
      try { conversion = await commandRunner(ffmpegPath, args, 10 * 60 * 1000); } catch (error) {
        if (["EACCES", "EPERM"].includes(error.code)) {
          throw new SpeechError(error.code, "Windows не разрешила запустить FFmpeg. Проверьте доступ к исполняемому файлу.", 503);
        }
        throw new SpeechError("FFMPEG_NOT_FOUND", "Не удалось запустить FFmpeg. Проверьте установку FFmpeg.", 503);
      }
      if (conversion.code !== 0 || conversion.timedOut) {
        throw audioExtractionError(conversion);
      }
      const wavDuration = await wavProbe(wavPath, ffprobePath);
      if (Math.abs(wavDuration - expected) > Math.max(input.composition.frameDuration * 2, 0.12)) {
        throw new SpeechError("AUDIO_DURATION_MISMATCH", "Извлечённое аудио короче видимого участка слоя. Проверьте обрезку и скорость воспроизведения.");
      }
      job.stage = "preparing";
      record("speech_start", "stage", { stage: job.stage });
      job.progress = 25;
      job.message = "Подготовка локальной модели…";
      const workerInput = {
        ...input, audioPath: wavPath,
        audioTimelineStart: input.layer.compositionStartSeconds,
        audioTimelineDuration: expected
      };
      try { await fs.writeFile(inputFile, JSON.stringify(workerInput), { encoding: "utf8", mode: 0o600 }); }
      catch (error) { throw speechStorageError(error); }
      job.result = await runWorker(inputFile, resultFile, statusFile);
      if (typeof job.selection.layer.sourceVersion === "string" && /^\d+\/\d+$/.test(job.selection.layer.sourceVersion))
        job.result.audio.sourceVersion = job.selection.layer.sourceVersion;
      if (input.layer.alignedAudioPath) job.result.audio.speedTake = path.basename(input.layer.alignedAudioPath);
      // Keep the completed result even when CEP was closed during alignment.
      // A disk/conflict failure is not a failed alignment and must not erase it.
      if (workspaceStore && job.workspaceTarget && !job.persistenceWarning) {
        try {
          const workspace = await workspaceStore.save({ target: job.workspaceTarget,
            expectedRevision: job.workspaceExpectedRevision, result: job.result,
            selection: job.selection, transcript: job.result.sourceText });
          job.workspaceRevision = workspace.revision;
        } catch (error) {
          job.persistenceWarning = { code: error.code || "SPEECH_WORKSPACE_SAVE_FAILED",
            message: error instanceof SpeechWorkspaceError ? error.message : "Синхронизация готова, но автоматическое сохранение не удалось. Сохраните результат в JSON." };
        }
      }
    } catch (error) {
      terminalStatus = "failed";
      terminalMessage = error instanceof SpeechError ? error.message : "Не удалось синхронизировать речь выделенного слоя.";
      job.error = {
        code: error instanceof SpeechError ? error.code : "SPEECH_FAILED",
        message: terminalMessage, stage: job.stage, retryable: false,
        ...(error instanceof SpeechError && error.diagnostic ? error.diagnostic : {})
      };
      await saveFailureDiagnostic(job, job.error);
    } finally {
      job.stage = "cleaning";
      job.progress = 99;
      job.message = "Очистка временных файлов…";
      await removeJobFiles(directory);
      job.status = terminalStatus;
      job.stage = terminalStatus;
      job.progress = 100;
      job.message = terminalMessage;
      record("speech_start", terminalStatus === "completed" ? "completed" : "error",
        { code: job.error?.code || job.persistenceWarning?.code, exitCode: job.error?.exitCode,
          stage: job.error?.stage, durationMs: Date.now() - startedAt, count: job.result?.phrases?.length });
      if (activeJob === job) activeJob = null;
    }
  }

  async function start(raw) {
    if (starting || activeJob && (activeJob.status === "queued" || activeJob.status === "running")) {
      throw new SpeechError("ALIGNMENT_BUSY", "Дождитесь завершения текущей синхронизации.", 409);
    }
    starting = true;
    try { return await prepareJob(raw); }
    finally { starting = false; startingWorkspaceKey = null; }
  }

  async function prepareJob(raw) {
    const input = validateStartInput(raw);
    let workspaceTarget = null, workspaceExpectedRevision = 0, persistenceWarning = null;
    // An untitled AE project has no durable key yet. CEP can bind the
    // result after the first Save, subject to the usual source checks.
    if (workspaceStore && input.composition.projectFile) {
      try {
        workspaceTarget = targetOf({ projectFile: input.composition.projectFile, compositionId: input.composition.itemId });
        startingWorkspaceKey = targetKey(workspaceTarget);
        const previous = await workspaceStore.read(workspaceTarget);
        workspaceExpectedRevision = previous ? previous.revision : 0;
        if (raw.workspaceExpectedRevision !== undefined && raw.workspaceExpectedRevision !== workspaceExpectedRevision) {
          throw new SpeechWorkspaceError("SPEECH_WORKSPACE_CONFLICT", "Сохранённая синхронизация изменилась. Обновите состояние перед новым запуском.", 409);
        }
      } catch (error) {
        if (error.code === "SPEECH_WORKSPACE_CONFLICT") throw error;
        persistenceWarning = { code: error.code || "SPEECH_WORKSPACE_READ_FAILED",
          message: error instanceof SpeechWorkspaceError ? error.message : "Автосохранение пока недоступно. Сохраните готовый результат в JSON." };
      }
    }
    try { await fs.access(pythonPath); } catch (_) {
      throw new SpeechError("PYTHON_NOT_READY", "Python для синхронизации не установлен. Выполните раздел установки речи в README.", 503);
    }
    try { await fs.access(workerPath); } catch (_) {
      throw new SpeechError("ALIGNER_NOT_FOUND", "Локальный модуль синхронизации не найден.", 500);
    }
    let directory;
    try {
      await fs.mkdir(temporaryRoot, { recursive: true });
      directory = await fs.mkdtemp(path.join(temporaryRoot, "speech-"));
    } catch (error) { throw speechStorageError(error); }
    const job = {
      id: crypto.randomUUID(), status: "queued", stage: "queued", progress: 0,
      message: "Задача создана.", result: null, directory,
      statusFile: path.join(directory, "status.json"),
      selection: JSON.parse(JSON.stringify({ composition: raw.composition, layer: raw.layer })),
      workspaceTarget, workspaceExpectedRevision, persistenceWarning
    };
    jobs.clear();
    jobs.set(job.id, job);
    activeJob = job;
    setImmediate(() => { void execute(job, input); });
    return { jobId: job.id };
  }

  async function getJob(id) {
    const job = jobs.get(id);
    if (!job) throw new SpeechError("JOB_NOT_FOUND", "Задача синхронизации не найдена.", 404);
    if (job.status === "running" && job.stage !== "extracting" && job.stage !== "cleaning") {
      const status = await readStatus(job.statusFile);
      if (job.status === "running" && job.stage !== "cleaning" && status && status.status === "running") {
        job.stage = status.stage === "alignment" || status.stage === "aligning" || status.stage === "result"
          ? "aligning" : "preparing";
        job.progress = finite(status.progress) ? Math.max(25, Math.min(99, Math.round(25 + status.progress * 0.74))) : job.progress;
        job.message = typeof status.message === "string" ? status.message.slice(0, 500) : job.message;
      }
    }
    return {
      status: job.status,
      stage: job.stage,
      progress: job.progress,
      message: job.message,
      ...(job.status === "failed" ? { error: job.error } : {}),
      ...(job.status === "completed" ? { result: job.result,
        ...(job.workspaceRevision ? { workspaceRevision: job.workspaceRevision } : {}),
        ...(job.persistenceWarning ? { persistenceWarning: job.persistenceWarning } : {}) } : {})
    };
  }

  async function save(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.path !== "string" || !/\.json$/i.test(raw.path)) {
      throw new SpeechError("INVALID_SAVE_PATH", "Выберите путь к файлу JSON.");
    }
    validateResult(raw.result, true);
    const target = path.resolve(raw.path);
    const directory = path.dirname(target);
    const stat = await fs.stat(directory).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new SpeechError("INVALID_SAVE_PATH", "Папка для JSON недоступна.");
    const temporary = path.join(directory, "." + path.basename(target) + "." + crypto.randomUUID() + ".part");
    try {
      await fs.writeFile(temporary, JSON.stringify(raw.result, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw new SpeechError("SAVE_FAILED", "Не удалось сохранить JSON. Проверьте права записи и путь.", 500);
    }
    return { path: target };
  }

  async function readWorkspace(raw) {
    if (!workspaceStore) throw new SpeechWorkspaceError("SPEECH_WORKSPACE_UNAVAILABLE", "Автосохранение синхронизации недоступно в этой версии Helper.", 503);
    const target = targetOf(raw && raw.target);
    const key = targetKey(target);
    const ownsTarget = () => activeJob && activeJob.workspaceTarget && targetKey(activeJob.workspaceTarget) === key;
    const alignmentPending = () => startingWorkspaceKey === key || ownsTarget();
    let workspace = await workspaceStore.read(target);
    // Upgrade a pre-existing plan only once. A draft or deletion is intentional.
    // A running replacement owns its captured revision; legacy recovery must
    // not create a competing revision while the panel reconnects to that job.
    if (!workspace && !alignmentPending() && typeof options.recoverAlignment === "function") {
      const result = await options.recoverAlignment(raw.target);
      if (result && !alignmentPending()) {
        validateResult(result, false);
        if (targetKey({ projectFile: result.composition.projectFile,
          compositionId: result.composition.itemId || result.composition.compId }) === targetKey(target)) {
          try { workspace = await workspaceStore.save({ target, expectedRevision: 0,
            result, selection: null, transcript: result.sourceText, source: "plan" }); }
          catch (error) {
            if (error.code !== "SPEECH_WORKSPACE_CONFLICT") throw error;
            workspace = await workspaceStore.read(target);
          }
        }
      }
    }
    return { workspace, job: ownsTarget()
      ? { jobId: activeJob.id, selection: JSON.parse(JSON.stringify(activeJob.selection)) } : null };
  }
  async function saveWorkspace(raw) {
    if (!workspaceStore) throw new SpeechWorkspaceError("SPEECH_WORKSPACE_UNAVAILABLE", "Автосохранение синхронизации недоступно в этой версии Helper.", 503);
    const target = targetOf(raw && raw.target);
    let result = raw.result, selection = raw.selection;
    if (typeof raw.transcript !== "string") throw new SpeechWorkspaceError("SPEECH_WORKSPACE_INVALID", "Некорректный текст синхронизации.");
    if (result !== null) {
      result = importResult({ result, aeContext: raw.aeContext }).result;
      const comp = raw.aeContext.composition, layer = raw.aeContext.layer || raw.aeContext.selectedLayer;
      if (targetKey({ projectFile: comp.projectFile, compositionId: comp.compId || comp.itemId }) !== targetKey(target) ||
          !selection || !selection.composition || !selection.layer ||
          targetKey({ projectFile: selection.composition.projectFile,
            compositionId: selection.composition.compId || selection.composition.itemId }) !== targetKey(target) ||
          selection.layer.id !== layer.id || raw.transcript.trim() !== result.sourceText.trim()) {
        throw new SpeechWorkspaceError("SPEECH_WORKSPACE_MISMATCH", "Текст или исходный слой не соответствует сохраняемой синхронизации.");
      }
      selection = { composition: comp, layer };
    }
    return { workspace: await workspaceStore.save({ target, expectedRevision: raw.expectedRevision,
      result, selection, transcript: raw.transcript }) };
  }
  async function removeWorkspace(raw) {
    if (!workspaceStore) throw new SpeechWorkspaceError("SPEECH_WORKSPACE_UNAVAILABLE", "Автосохранение синхронизации недоступно в этой версии Helper.", 503);
    return { workspace: await workspaceStore.remove({ target: raw && raw.target, expectedRevision: raw && raw.expectedRevision }) };
  }

  return { start, getJob, save, importResult, readWorkspace, saveWorkspace, removeWorkspace };
}

function importResult(raw) {
  const result = raw && raw.result;
  validateResult(result, false);
  // Reuse the planner's identity/time checks. Loading never launches Python,
  // reads media, changes saved timing, or sends a request to Codex.
  verifySpeechSource(result, raw.aeContext);
  return { result: JSON.parse(JSON.stringify(result)) };
}

async function readStatus(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch (_) { return null; }
}

function validateResult(result, edited) {
  if (!result || typeof result !== "object" || result.schemaVersion !== 1 ||
      typeof result.sourceText !== "string" || !Array.isArray(result.words) ||
      !Array.isArray(result.phrases) || !result.composition || typeof result.composition !== "object" ||
      !result.audio || typeof result.audio !== "object") {
    throw new SpeechError("INVALID_RESULT", "Результат синхронизации имеет неверный формат.");
  }
  const duration = result.composition.durationSeconds;
  if (!finite(duration) || duration <= 0) throw new SpeechError("INVALID_RESULT", "В результате нет длительности композиции.");
  for (const phrase of result.phrases) {
    if (!phrase || typeof phrase.text !== "string" ||
        !(phrase.start === null || (finite(phrase.start) && phrase.start >= 0 && phrase.start <= duration + 0.05)) ||
        !(phrase.end === null || (finite(phrase.end) && phrase.end >= 0 && phrase.end <= duration + 0.05)) ||
        (phrase.start !== null && phrase.end !== null && phrase.start >= phrase.end)) {
      throw new SpeechError("INVALID_PHRASE_TIME", "Границы фраз должны быть внутри композиции и начало должно быть раньше конца.");
    }
  }
  if (edited) result.editedAt = new Date().toISOString();
}

module.exports = {
  createSpeechService, SpeechError, cleanComposition, cleanLayer,
  atempoFilters, ffmpegArgs, probeMedia, probeWavDuration, runCommand, validateResult, importResult
};
