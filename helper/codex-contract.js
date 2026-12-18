"use strict";

// Pure, local contract for the AI B-Roll context. No Codex process, network,
// After Effects call, or filesystem write occurs in this module.
const crypto = require("node:crypto");
const path = require("node:path");

const SCHEMA_VERSION = "1.0";
const MAX_SEGMENTS = 100;
const MAX_MODEL_TEXT_CHARS = 16000;

class ContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ContractError";
    this.code = code;
    this.status = 400;
  }
}

function fail(code, message) { throw new ContractError(code, message); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function finite(value) { return typeof value === "number" && Number.isFinite(value); }
function positive(value) { return finite(value) && value > 0; }
function integer(value) { return Number.isSafeInteger(value); }

function boundedString(value, max, name, allowEmpty = false) {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim())) {
    fail("INVALID_CONTEXT", `Некорректное поле ${name}.`);
  }
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (object(value)) {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) result[key] = canonical(value[key]);
    }
    return result;
  }
  return value;
}

function digest(value) {
  return crypto.createHash("sha256").update(JSON.stringify(canonical(value)), "utf8").digest("hex");
}

function comparableWindowsPath(value) {
  if (typeof value !== "string" || !value.trim()) fail("INVALID_CONTEXT", "Не указан путь к исходному видео.");
  return path.win32.normalize(value).replace(/\\/g, "/").toLowerCase();
}

function compositionFrom(raw) {
  if (!object(raw)) fail("INVALID_CONTEXT", "After Effects не вернул сведения о композиции.");
  const itemId = raw.compId !== undefined ? raw.compId : raw.itemId;
  if (!integer(itemId) || itemId < 1 || !positive(raw.durationSeconds) || !positive(raw.frameDuration) ||
      !integer(raw.width) || raw.width < 1 || !integer(raw.height) || raw.height < 1) {
    fail("INVALID_CONTEXT", "Композиция не содержит устойчивого ID, размера или корректного времени.");
  }
  const projectFile = boundedString(raw.projectFile, 4096, "projectFile");
  if (!path.win32.isAbsolute(projectFile)) {
    fail("INVALID_CONTEXT", "Сохраните проект After Effects перед созданием монтажного плана.");
  }
  const frameDuration = raw.frameDuration;
  if (frameDuration > 1 || raw.durationSeconds > 8 * 3600) {
    fail("INVALID_CONTEXT", "Частота кадров или длительность композиции выходит за поддерживаемые пределы.");
  }
  return {
    itemId,
    name: boundedString(raw.compName !== undefined ? raw.compName : raw.name, 500, "compName"),
    projectFile,
    width: raw.width,
    height: raw.height,
    durationSeconds: raw.durationSeconds,
    frameDuration,
    pixelAspect: positive(raw.pixelAspect) ? raw.pixelAspect : null,
    workAreaStart: finite(raw.workAreaStart) ? raw.workAreaStart : null,
    workAreaDuration: finite(raw.workAreaDuration) ? raw.workAreaDuration : null,
    displayStartTime: finite(raw.displayStartTime) ? raw.displayStartTime : 0,
    displayStartFrame: integer(raw.displayStartFrame) ? raw.displayStartFrame : null,
    dropFrame: raw.dropFrame === true
  };
}

function layerFrom(raw) {
  if (!object(raw) || !integer(raw.id) || raw.id < 1 || !integer(raw.index) || raw.index < 1 ||
      !finite(raw.startTime) || !finite(raw.inPoint) || !finite(raw.outPoint) ||
      !positive(raw.stretch) || raw.inPoint >= raw.outPoint) {
    fail("INVALID_CONTEXT", "After Effects не вернул устойчивый ID и параметры времени выбранного слоя.");
  }
  if (raw.timeRemapEnabled === true) fail("UNSUPPORTED_TIME_REMAP", "Time Remapping выбранного слоя пока не поддерживается.");
  if (raw.audioEnabled !== true || raw.sourceHasAudio === false || raw.hasAudio === false ||
      (raw.sourceType !== undefined && raw.sourceType !== "FileSource")) {
    fail("INVALID_CONTEXT", "Выбранный слой должен содержать включённый звук локального видео.");
  }
  const sourceItemId = raw.sourceItemId !== undefined ? raw.sourceItemId : raw.sourceId;
  if (!integer(sourceItemId) || sourceItemId < 1) fail("INVALID_CONTEXT", "Нет ID исходного материала выбранного слоя.");
  const sourcePath = boundedString(raw.sourcePath, 4096, "layer.sourcePath");
  if (!path.win32.isAbsolute(sourcePath)) fail("INVALID_CONTEXT", "Не найден локальный файл выбранного слоя.");
  return {
    id: raw.id,
    index: raw.index,
    name: boundedString(raw.name, 500, "layer.name"),
    sourceItemId,
    sourceName: boundedString(raw.sourceName, 500, "layer.sourceName"),
    sourcePath,
    ...(typeof raw.alignedAudioPath === "string" ? { speedTake: path.win32.basename(raw.alignedAudioPath) } : {}),
    sourceDurationSeconds: finite(raw.sourceDurationSeconds) ? raw.sourceDurationSeconds : null,
    sourceType: typeof raw.sourceType === "string" ? raw.sourceType : null,
    sourceHasVideo: raw.sourceHasVideo === true,
    sourceHasAudio: raw.sourceHasAudio === true,
    hasAudio: raw.hasAudio === true,
    useProxy: raw.useProxy === true,
    sourceLoop: finite(raw.sourceLoop) ? raw.sourceLoop : null,
    startTime: raw.startTime,
    inPoint: raw.inPoint,
    outPoint: raw.outPoint,
    stretch: raw.stretch,
    timeRemapEnabled: false,
    audioEnabled: raw.audioEnabled === true,
    enabled: raw.enabled !== false
  };
}

function normalizeSummary(raw) {
  if (!object(raw) || !integer(raw.id) || raw.id < 1 || !integer(raw.index) || raw.index < 1) {
    fail("INVALID_CONTEXT", "Некорректный список слоёв композиции.");
  }
  const result = {
    id: raw.id,
    index: raw.index,
    name: boundedString(raw.name, 500, "layers.name"),
    sourceItemId: integer(raw.sourceItemId) ? raw.sourceItemId : null,
    sourceName: typeof raw.sourceName === "string" ? raw.sourceName.slice(0, 500) : null,
    sourceType: typeof raw.sourceType === "string" ? raw.sourceType.slice(0, 100) : null,
    inPoint: finite(raw.inPoint) ? raw.inPoint : null,
    outPoint: finite(raw.outPoint) ? raw.outPoint : null,
    startTime: finite(raw.startTime) ? raw.startTime : null,
    stretch: finite(raw.stretch) ? raw.stretch : null,
    enabled: raw.enabled !== false,
    solo: raw.solo === true,
    locked: raw.locked === true,
    hasVideo: raw.hasVideo === true,
    hasAudio: raw.hasAudio === true,
    ...(raw.managedCaption === true ? { managedCaption: true } : {}),
    audioEnabled: raw.audioEnabled === true,
    timeRemapEnabled: raw.timeRemapEnabled === true
  };
  return result;
}

function normalizeMarker(raw) {
  if (!object(raw)) fail("INVALID_CONTEXT", "Некорректный маркер композиции.");
  const timeSeconds = raw.timeSeconds !== undefined ? raw.timeSeconds : raw.time;
  if (!finite(timeSeconds) || timeSeconds < 0) fail("INVALID_CONTEXT", "Некорректное время маркера композиции.");
  return {
    frame: integer(raw.frame) ? raw.frame : null,
    timeSeconds,
    comment: typeof raw.comment === "string" ? raw.comment.slice(0, 500) : "",
    durationSeconds: finite(raw.durationSeconds) ? raw.durationSeconds : null,
    commandId: typeof raw.commandId === "string" ? raw.commandId : null
  };
}

function normalizeAeContext(aeContext) {
  if (!object(aeContext)) fail("INVALID_CONTEXT", "Не получен снимок композиции After Effects.");
  const composition = compositionFrom(aeContext.composition);
  const selectedLayer = layerFrom(aeContext.layer || aeContext.selectedLayer);
  if (!Array.isArray(aeContext.layers) || aeContext.layers.length < 1 || aeContext.layers.length > 2000 ||
      !Array.isArray(aeContext.markers) || aeContext.markers.length > 2000 ||
      typeof aeContext.stateToken !== "string" || !aeContext.stateToken || aeContext.stateToken.length > 256) {
    fail("INVALID_CONTEXT", "Нужен полный снимок слоёв, маркеров и состояния композиции.");
  }
  const layers = aeContext.layers.map(normalizeSummary);
  if (!layers.some(layer => layer.id === selectedLayer.id)) {
    fail("INVALID_CONTEXT", "Выбранный слой отсутствует в снимке композиции.");
  }
  const markers = aeContext.markers.map(normalizeMarker);
  return { composition, selectedLayer, layers, markers, stateToken: aeContext.stateToken };
}

function fingerprintAeContext(aeContext) { return digest(normalizeAeContext(aeContext)); }

function fingerprintAlignment(alignment) {
  if (!object(alignment)) fail("ALIGNMENT_REQUIRED", "Сначала синхронизируйте речь.");
  return digest({
    schemaVersion: alignment.schemaVersion,
    sourceText: alignment.sourceText,
    words: alignment.words,
    phrases: alignment.phrases,
    composition: alignment.composition,
    audio: alignment.audio,
    alignment: alignment.alignment
  });
}

function verifyAlignment(alignment, ae) {
  if (!object(alignment) || alignment.schemaVersion !== 1 || !object(alignment.alignment) ||
      alignment.alignment.timeBase !== "composition-seconds" || !object(alignment.composition) ||
      !object(alignment.audio) || !Array.isArray(alignment.phrases) ||
      typeof alignment.sourceText !== "string" || !Array.isArray(alignment.words)) {
    fail("ALIGNMENT_REQUIRED", "Нужен действующий результат синхронизации во времени композиции.");
  }
  const alignedCompId = alignment.composition.itemId !== undefined
    ? alignment.composition.itemId : alignment.composition.compId;
  if (alignedCompId !== ae.composition.itemId ||
      comparableWindowsPath(alignment.composition.projectFile) !== comparableWindowsPath(ae.composition.projectFile) ||
      comparableWindowsPath(alignment.audio.sourcePath) !== comparableWindowsPath(ae.selectedLayer.sourcePath)) {
    fail("STALE_ALIGNMENT", "Результат речи относится к другому проекту, композиции или исходнику.");
  }
  const audio = alignment.audio;
  const layer = ae.selectedLayer;
  if ((audio.speedTake || null) !== (layer.speedTake || null)) {
    fail("STALE_ALIGNMENT", "Аудио ускоренной речи изменилось. Запустите синхронизацию заново.");
  }
  if (audio.layerId !== layer.id || audio.sourceItemId !== layer.sourceItemId) {
    fail("STALE_ALIGNMENT", "Результат речи относится к другому слою или исходному элементу. Синхронизируйте выбранный слой заново.");
  }
  const compStart = Math.max(0, layer.inPoint);
  const compEnd = Math.min(ae.composition.durationSeconds, layer.outPoint);
  const sourceStart = (compStart - layer.startTime) * 100 / layer.stretch;
  const sourceEnd = (compEnd - layer.startTime) * 100 / layer.stretch;
  const epsilon = Math.max(0.002, ae.composition.frameDuration * 0.1);
  if (!finite(alignment.composition.durationSeconds) ||
      Math.abs(alignment.composition.durationSeconds - ae.composition.durationSeconds) > epsilon ||
      !positive(alignment.composition.frameDuration) ||
      Math.abs(alignment.composition.frameDuration - ae.composition.frameDuration) > 1e-5) {
    fail("STALE_ALIGNMENT", "Параметры композиции изменились после синхронизации речи.");
  }
  for (const [actual, expected] of [
    [audio.compositionStartSeconds, compStart],
    [audio.compositionEndSeconds, compEnd],
    [audio.sourceStartSeconds, sourceStart],
    [audio.sourceEndSeconds, sourceEnd],
    [audio.stretch, layer.stretch]
  ]) {
    if (!finite(actual) || Math.abs(actual - expected) > epsilon) {
      fail("STALE_ALIGNMENT", "Монтаж выбранного слоя изменился после синхронизации речи.");
    }
  }
}

function verifySpeechSource(alignment, context) {
  if (!object(context)) fail("INVALID_CONTEXT", "Не получены сведения об исходном слое.");
  const source = context.layer || context.selectedLayer;
  if (alignment?.audio?.sourceVersion && alignment.audio.sourceVersion !== source?.sourceVersion)
    fail("STALE_ALIGNMENT", "Исходный файл изменился. Синхронизируйте речь заново.");
  verifyAlignment(alignment, { composition: compositionFrom(context.composition),
    selectedLayer: layerFrom(source) });
}

function segmentId(phrase, index) {
  const number = integer(phrase.id) && phrase.id > 0 ? phrase.id : index + 1;
  return `seg_${String(number).padStart(3, "0")}`;
}

function segmentsFrom(alignment, ae) {
  const segments = [];
  const ids = new Set();
  for (let index = 0; index < alignment.phrases.length; index += 1) {
    const phrase = alignment.phrases[index];
    if (!object(phrase) || typeof phrase.text !== "string") fail("INVALID_ALIGNMENT", "Некорректная фраза результата речи.");
    const id = segmentId(phrase, index);
    if (ids.has(id)) fail("INVALID_ALIGNMENT", "Повторяющийся ID фразы результата речи.");
    ids.add(id);
    if (phrase.reviewRequired === true || !finite(phrase.start) || !finite(phrase.end)) continue;
    if (phrase.start < 0 || phrase.start >= phrase.end || phrase.end > ae.composition.durationSeconds + 0.001) {
      fail("INVALID_ALIGNMENT", "Таймкод фразы выходит за пределы композиции.");
    }
    const text = phrase.text.trim();
    if (!text || text.length > 1000) fail("INVALID_ALIGNMENT", "Некорректный текст фразы.");
    segments.push({ segmentId: id, text, startSeconds: phrase.start, endSeconds: phrase.end });
  }
  if (!segments.length) fail("NO_TIMED_SEGMENTS", "Нет фраз с надёжными таймкодами для монтажного плана.");
  if (segments.reduce((length, segment) => length + segment.text.length, 0) > MAX_MODEL_TEXT_CHARS) {
    fail("CONTEXT_TOO_LARGE", "Расшифровка слишком длинная для одного запроса монтажного плана.");
  }
  return segments;
}

function normalizeFrames(frames, duration) {
  if (frames === undefined) return [];
  if (!Array.isArray(frames) || frames.length > 10) fail("INVALID_CONTEXT", "Некорректный список кадров.");
  return frames.map(frame => {
    if (!object(frame) || !["sourceFrame", "compositionPreview"].includes(frame.kind) ||
        !finite(frame.compositionSeconds) || frame.compositionSeconds < 0 ||
        frame.compositionSeconds >= duration ||
        (frame.sourceSeconds !== undefined && (!finite(frame.sourceSeconds) || frame.sourceSeconds < 0)) ||
        (frame.description !== undefined && (typeof frame.description !== "string" || frame.description.length > 500))) {
      fail("INVALID_CONTEXT", "Некорректные сведения о кадре.");
    }
    return {
      kind: frame.kind,
      compositionSeconds: frame.compositionSeconds,
      ...(frame.sourceSeconds === undefined ? {} : { sourceSeconds: frame.sourceSeconds }),
      description: frame.description || ""
    };
  });
}

function buildContextSnapshot({ aeContext, alignment, jobId, frames } = {}) {
  const ae = normalizeAeContext(aeContext);
  verifyAlignment(alignment, ae);
  if (alignment.phrases.length > MAX_SEGMENTS) {
    fail("TOO_MANY_SEGMENTS", `Для монтажного плана поддерживается не более ${MAX_SEGMENTS} фраз.`);
  }
  if (typeof jobId !== "string" || !/^[a-zA-Z0-9_-]{8,128}$/.test(jobId)) {
    fail("INVALID_JOB", "Некорректный ID задания.");
  }
  const compositionFingerprint = digest(ae);
  const alignmentFingerprint = fingerprintAlignment(alignment);
  const segments = segmentsFrom(alignment, ae);
  const normalizedFrames = normalizeFrames(frames, ae.composition.durationSeconds);
  const snapshotFingerprint = digest({ compositionFingerprint, alignmentFingerprint, segments, normalizedFrames });
  return {
    schemaVersion: SCHEMA_VERSION,
    jobId,
    target: {
      projectFile: ae.composition.projectFile,
      compositionId: ae.composition.itemId,
      layerId: ae.selectedLayer.id,
      sourceItemId: ae.selectedLayer.sourceItemId
    },
    composition: ae.composition,
    selectedLayer: ae.selectedLayer,
    layers: ae.layers,
    markers: ae.markers,
    stateToken: ae.stateToken,
    segments,
    frames: normalizedFrames,
    compositionFingerprint,
    alignmentFingerprint,
    snapshotFingerprint
  };
}

function toModelContext(snapshot) {
  if (!object(snapshot) || snapshot.schemaVersion !== SCHEMA_VERSION || !Array.isArray(snapshot.segments)) {
    fail("INVALID_CONTEXT", "Некорректный локальный снимок композиции.");
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    task: "Plan meaningful B-roll from the supplied synchronized speech segments.",
    timeBase: "seconds from composition start",
    composition: {
      name: snapshot.composition.name,
      durationSeconds: snapshot.composition.durationSeconds,
      frameDuration: snapshot.composition.frameDuration,
      width: snapshot.composition.width,
      height: snapshot.composition.height
    },
    segments: snapshot.segments.map(segment => ({
      segmentId: segment.segmentId,
      text: segment.text,
      startSeconds: segment.startSeconds,
      endSeconds: segment.endSeconds
    })),
    frames: snapshot.frames.map(frame => ({ ...frame }))
  };
}

module.exports = {
  verifySpeechSource,
  SCHEMA_VERSION, ContractError, buildContextSnapshot, toModelContext,
  fingerprintAeContext, fingerprintAlignment,
  normalizeAeContext
};
