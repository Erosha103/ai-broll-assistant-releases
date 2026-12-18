"use strict";

// Pure planning contract. It neither calls Codex/Magnific nor changes AE.
const crypto = require("node:crypto");
const { buildContextSnapshot, toModelContext } = require("./codex-contract");

const SCHEMA_VERSION = "1.1";
const LEGACY_SCHEMA_VERSION = "1.0";
// A safety bound on response size, not a target number of scenes.
const MAX_SUGGESTIONS = 100;
// Matches the larger (but still bounded) scene list and stays below the
// App Server's default 1 MiB message limit.
const MAX_RESPONSE_BYTES = 512 * 1024;
// Close only short pauses between consecutive scenes from the current schema.
// Longer gaps may be an intentional return to the speaker, not missing frames.
const MAX_SCENE_JOIN_GAP_SECONDS = 1;
const DEFAULT_SETTINGS = Object.freeze({ frequency: "dense", duration: "medium", style: "dynamic" });
const DURATION_RANGES = Object.freeze({
  short: Object.freeze([1, 3]),
  medium: Object.freeze([3, 5]),
  long: Object.freeze([5, 8])
});

class BrollPlanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BrollPlanError";
    this.code = code;
    this.status = 400;
  }
}

function fail(code, message) { throw new BrollPlanError(code, message); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function finite(value) { return typeof value === "number" && Number.isFinite(value); }
function exactKeys(value, keys, code) {
  if (!object(value) || Object.keys(value).length !== keys.length ||
      Object.keys(value).some(key => !keys.includes(key))) {
    fail(code, "Монтажный план содержит неизвестные или отсутствующие поля.");
  }
}
function line(value, max) {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeSettings(raw) {
  if (raw === undefined || raw === null) return { ...DEFAULT_SETTINGS };
  if (!object(raw) || Object.keys(raw).some(key => !["frequency", "duration", "style"].includes(key))) {
    fail("INVALID_PLAN_SETTINGS", "Некорректные настройки подбора B-roll.");
  }
  const result = { ...DEFAULT_SETTINGS, ...raw };
  // Older saved plans keep their original settings. Only a new request maps
  // the retired controls to the nearest current density mode.
  if (result.frequency === "minimal") result.frequency = "balanced";
  if (result.frequency === "frequent") result.frequency = "dense";
  if (!["balanced", "dense", "maximum"].includes(result.frequency) ||
      !Object.hasOwn(DURATION_RANGES, result.duration) ||
      !["literal", "dynamic", "cinematic"].includes(result.style)) {
    fail("INVALID_PLAN_SETTINGS", "Выберите допустимую частоту, длительность и стиль подбора.");
  }
  return result;
}

function wordAnchors(phrase, segment, words) {
  if (!Number.isSafeInteger(phrase.wordStartIndex) || !Number.isSafeInteger(phrase.wordEndIndex) ||
      phrase.wordStartIndex < 0 || phrase.wordEndIndex <= phrase.wordStartIndex ||
      phrase.wordEndIndex > words.length) return [];
  const source = words.slice(phrase.wordStartIndex, phrase.wordEndIndex);
  // A very large single phrase is still usable as a whole. Avoid doubling a
  // long transcript in the one model request merely to offer subphrase cuts.
  if (source.length > 128) return [];
  if (!source.every((word, index) => object(word) &&
      word.index === phrase.wordStartIndex + index &&
      typeof word.text === "string" && word.text.length <= 100 &&
      finite(word.start) && finite(word.end) && word.start < word.end &&
      word.start >= segment.startSeconds - 0.001 &&
      word.end <= segment.endSeconds + 0.001 &&
      (index === 0 || word.start >= source[index - 1].end - 0.001))) return [];
  const result = [];
  for (let index = 0; index < source.length; index += 1) {
    const word = source[index];
    result.push({ wordIndex: word.index, text: word.text,
      startSeconds: word.start,
      endBoundarySeconds: index + 1 < source.length ? source[index + 1].start : segment.endSeconds });
  }
  return result;
}

function normalizePlanningScope(scope, firstHalf = false) {
  if (scope === undefined || scope === null) return firstHalf === true ? "first_half" : "full";
  if (!["full", "first_half", "second_half"].includes(scope))
    fail("INVALID_PLAN_SCOPE", "Выберите первую или вторую половину видео.");
  return scope;
}

function buildPlanningContext({ aeContext, alignment, settings, jobId, firstHalf = false, planningScope,
    includeShortWordAnchors = false } = {}) {
  const scope = normalizePlanningScope(planningScope, firstHalf);
  const normalizedSettings = normalizeSettings(settings);
  const snapshot = buildContextSnapshot({ aeContext, alignment, jobId });
  // A whole-speech plan must never silently present uncertain phrases as
  // complete transcript coverage.
  if (snapshot.segments.length !== alignment.phrases.length) {
    const missingNumbers = alignment.words.some(word => /[0-9]/.test(word?.text) && (!finite(word.start) || !finite(word.end)));
    fail("PLAN_ALIGNMENT_INCOMPLETE", "Некоторые фразы не имеют проверенных таймкодов. " + (missingNumbers
      ? "В разделе «Речь» запишите числа без времени словами, как в аудио, и повторите синхронизацию."
      : "Исправьте синхронизацию перед планированием всего текста."));
  }
  const compact = toModelContext(snapshot);
  const selected = snapshot.selectedLayer;
  const composition = snapshot.composition;
  const coverageStart = Math.max(0, selected.inPoint);
  const coverageEnd = Math.min(composition.durationSeconds, selected.outPoint);
  let previousEnd = coverageStart;
  for (const segment of snapshot.segments) {
    if (segment.startSeconds < coverageStart - 0.001 ||
        segment.startSeconds < previousEnd - 0.001 ||
        segment.endSeconds > coverageEnd + 0.001) {
      fail("PLAN_ALIGNMENT_ORDER", "Фразы пересекаются, идут не по порядку или выходят за пределы синхронизированного участка слоя.");
    }
    previousEnd = segment.endSeconds;
  }
  const existingVisualIntervals = snapshot.layers
    .filter(layer => layer.id !== selected.id && !layer.managedCaption && layer.hasVideo && layer.enabled &&
      finite(layer.inPoint) && finite(layer.outPoint))
    .map(layer => ({
      index: layer.index,
      startSeconds: Math.max(0, layer.inPoint),
      endSeconds: Math.min(composition.durationSeconds, layer.outPoint),
      sourceType: layer.sourceType
    }))
    .filter(layer => layer.endSeconds > layer.startSeconds)
    .slice(0, 100);
  const [, maxPreferred] = DURATION_RANGES[normalizedSettings.duration];
  const modelSegments = compact.segments.map((segment, index) => {
    // A short phrase can introduce a visual change halfway through. The
    // unified planner can switch frames at the existing word alignment.
    if (!includeShortWordAnchors && segment.endSeconds - segment.startSeconds <= maxPreferred) return segment;
    const anchors = wordAnchors(alignment.phrases[index], segment, alignment.words);
    return anchors.length ? { ...segment, wordAnchors: anchors } : segment;
  });
  const modelContext = {
    schemaVersion: SCHEMA_VERSION,
    task: "Plan an ordered visual sequence for all supplied synchronized speech segments.",
    timeBase: compact.timeBase,
    composition: compact.composition,
    speechCoverage: {
      startSeconds: coverageStart,
      endSeconds: coverageEnd
    },
    settings: { ...normalizedSettings },
    segments: modelSegments,
    existingVisualIntervals
  };
  if (scope !== "full") {
    const midpoint = Math.floor((coverageStart + (coverageEnd - coverageStart) / 2) /
      composition.frameDuration + 1e-7) * composition.frameDuration;
    const start = scope === "second_half" ? midpoint : coverageStart;
    const end = scope === "first_half" ? midpoint : coverageEnd;
    modelContext.speechCoverage = { startSeconds: start, endSeconds: end };
    modelContext.planningScope = scope;
    // Preserve narrative context without exposing the other half's IDs as
    // selectable scene anchors or duplicating the selected transcript.
    modelContext.readOnlySpeechContext = {
      before: modelSegments.filter(s => s.endSeconds <= start).map(s => s.text).join(" "),
      after: modelSegments.filter(s => s.startSeconds >= end).map(s => s.text).join(" ")
    };
    modelContext.segments = modelSegments.filter(s => s.startSeconds < end && s.endSeconds > start)
      .map(s => ({ ...s, startSeconds: Math.max(s.startSeconds, start), endSeconds: Math.min(s.endSeconds, end),
        ...(s.wordAnchors ? { wordAnchors: s.wordAnchors.filter(w => w.startSeconds < end && w.endBoundarySeconds > start)
          .map(w => ({ ...w, startSeconds: Math.max(w.startSeconds, start), endBoundarySeconds: Math.min(w.endBoundarySeconds, end) })) } : {}) }));
    if (!modelContext.segments.length)
      fail("PLAN_SCOPE_EMPTY", "В выбранной половине нет синхронизированных фраз. Выберите другую половину.");
  }
  if (includeShortWordAnchors) {
    const changeVerb = /^(?:добав(?:ить|ьте|им|ляем|ляют)|поменя(?:ть|йте|ем)|замен(?:ить|ите|им|яем)|смен(?:ить|ите|им)|перекрас(?:ить|ьте|им)|убра(?:ть|ли)|убер(?:ите|ём|ем)|add(?:s|ing)?|swap(?:s|ping)?|replace(?:s|d)?|recolou?r(?:s|ed)?|remove(?:s|d)?)$/iu;
    const changes = modelContext.segments.flatMap(segment => (segment.wordAnchors || [])
      .filter(anchor => changeVerb.test(anchor.text.replace(/[^\p{L}]/gu, "")))
      .map(anchor => ({ segmentId: segment.segmentId, wordIndex: anchor.wordIndex })));
    if (changes.length) modelContext.possibleVisualTransitions = changes;
  }
  // The caller adds model, prompt version and output-schema fingerprint to its
  // persistent cache key. jobId is deliberately absent here.
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    snapshotFingerprint: snapshot.snapshotFingerprint,
    settings: normalizedSettings, planningScope: scope
  }), "utf8").digest("hex");
  return { snapshot, modelContext, settings: normalizedSettings, fingerprint };
}

function parsePlan(raw, snapshot, settings, modelContext) {
  const normalizedSettings = normalizeSettings(settings);
  if (!object(snapshot) || !object(snapshot.composition) || !Array.isArray(snapshot.segments)) {
    fail("INVALID_PLAN_CONTEXT", "Не найден исходный снимок композиции для проверки плана.");
  }
  let value = raw;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_RESPONSE_BYTES) {
      fail("PLAN_RESPONSE_TOO_LARGE", "Ответ Codex превысил допустимый размер.");
    }
    try { value = JSON.parse(raw); } catch (_) {
      fail("INVALID_PLAN_JSON", "Codex вернул некорректный JSON монтажного плана.");
    }
  }
  exactKeys(value, ["schemaVersion", "summary", "suggestions"], "INVALID_PLAN");
  const legacy = value.schemaVersion === LEGACY_SCHEMA_VERSION;
  if ((!legacy && value.schemaVersion !== SCHEMA_VERSION) || !line(value.summary, 300) ||
      !Array.isArray(value.suggestions) || value.suggestions.length > MAX_SUGGESTIONS) {
    fail("INVALID_PLAN", "Монтажный план не соответствует версии схемы или превышает лимит вставок.");
  }
  const frameDuration = snapshot.composition.frameDuration;
  const compositionDuration = snapshot.composition.durationSeconds;
  if (!finite(frameDuration) || frameDuration <= 0 || !finite(compositionDuration) || compositionDuration <= 0) {
    fail("INVALID_PLAN_CONTEXT", "Некорректная частота кадров или длительность композиции.");
  }
  const segmentPositions = new Map(snapshot.segments.map((segment, index) => [segment.segmentId, index]));
  const anchorsBySegment = new Map((modelContext && Array.isArray(modelContext.segments)
    ? modelContext.segments : []).map(segment => [segment.segmentId,
    new Map((segment.wordAnchors || []).map(anchor => [anchor.wordIndex, anchor]))]));
  const suggestions = [];
  const seenIds = new Set();
  let previousEndFrame = -1;
  let previousBoundedEnd = null;
  let previousLastSegmentPosition = -1;
  const [minPreferred, maxPreferred] = DURATION_RANGES[normalizedSettings.duration];
  for (let index = 0; index < value.suggestions.length; index += 1) {
    const suggestion = value.suggestions[index];
    exactKeys(suggestion, ["id", "segmentIds", "visualDescription", "reason", "searchQueries",
      "durationPreferenceSeconds", ...(legacy ? [] : ["priority", "startWordIndex", "endWordIndex"])],
    "INVALID_SUGGESTION");
    if (!line(suggestion.id, 20) || !/^broll_[0-9]{3}$/.test(suggestion.id) || seenIds.has(suggestion.id)) {
      fail("INVALID_SUGGESTION", "ID предложений должны быть уникальными в формате broll_001.");
    }
    seenIds.add(suggestion.id);
    const position = `Предложение №${index + 1}`;
    if (!line(suggestion.visualDescription, 300)) {
      fail("INVALID_SUGGESTION", `${position}: visualDescription должен быть непустой строкой до 300 символов без переносов и пробелов по краям.`);
    }
    if (!line(suggestion.reason, 300)) {
      fail("INVALID_SUGGESTION", `${position}: reason должен быть непустой строкой до 300 символов без переносов и пробелов по краям.`);
    }
    if (!Array.isArray(suggestion.segmentIds) || suggestion.segmentIds.length < 1 ||
        suggestion.segmentIds.length > (legacy ? 6 : 12)) {
      fail("INVALID_SUGGESTION", `${position}: укажите от 1 до ${legacy ? 6 : 12} segmentIds.`);
    }
    if (!Array.isArray(suggestion.searchQueries) || suggestion.searchQueries.length < 1 ||
        suggestion.searchQueries.length > 3) {
      fail("INVALID_SUGGESTION", `${position}: укажите от 1 до 3 searchQueries.`);
    }
    if (!finite(suggestion.durationPreferenceSeconds) ||
        suggestion.durationPreferenceSeconds < minPreferred ||
        suggestion.durationPreferenceSeconds > maxPreferred) {
      fail("INVALID_SUGGESTION", `${position}: durationPreferenceSeconds должен быть числом от ${minPreferred} до ${maxPreferred} с для выбранной настройки.`);
    }
    if (!legacy && (!["high", "medium", "low"].includes(suggestion.priority) ||
        !Number.isSafeInteger(suggestion.startWordIndex) || suggestion.startWordIndex < -1 ||
        !Number.isSafeInteger(suggestion.endWordIndex) || suggestion.endWordIndex < -1)) {
      fail("INVALID_SUGGESTION", `${position}: проверьте приоритет и якоря слов синхронизации.`);
    }
    const positions = suggestion.segmentIds.map(id => segmentPositions.get(id));
    if (["first_half", "second_half"].includes(modelContext?.planningScope) && suggestion.segmentIds.some(id =>
        !modelContext.segments.some(s => s.segmentId === id))) {
      fail("OUTSIDE_PLAN_SCOPE", "Предложение выходит за выбранную половину видео.");
    }
    if (positions.some(position => position === undefined) ||
        positions.some((position, item) => item > 0 && position !== positions[item - 1] + 1)) {
      fail("UNKNOWN_SEGMENT", "Предложение ссылается на неизвестные или несоседние фразы.");
    }
    const uniqueQueries = new Set();
    for (const query of suggestion.searchQueries) {
      if (!line(query, 200) || /^([a-zA-Z]:[\\/]|\\\\|\/|https?:\/\/)/i.test(query) ||
          uniqueQueries.has(query.toLowerCase())) {
        fail("INVALID_SEARCH_QUERY", "Поисковые запросы должны быть неповторяющимися короткими фразами без путей и ссылок.");
      }
      uniqueQueries.add(query.toLowerCase());
    }
    const first = snapshot.segments[positions[0]];
    const last = snapshot.segments[positions[positions.length - 1]];
    if (!finite(first.startSeconds) || !finite(last.endSeconds) ||
        first.startSeconds < 0 || last.endSeconds <= first.startSeconds ||
        last.endSeconds > compositionDuration + 1e-6) {
      fail("INVALID_SUGGESTION_TIME", "Время выбранных фраз выходит за пределы композиции.");
    }
    let boundedStart = first.startSeconds;
    let boundedEnd = last.endSeconds;
    if (!legacy) {
      if (suggestion.startWordIndex !== -1) {
        const anchor = anchorsBySegment.get(first.segmentId)?.get(suggestion.startWordIndex);
        if (!anchor) fail("INVALID_WORD_ANCHOR", `${position}: начало не совпадает с переданным словом первой фразы.`);
        boundedStart = anchor.startSeconds;
      }
      if (suggestion.endWordIndex !== -1) {
        const anchor = anchorsBySegment.get(last.segmentId)?.get(suggestion.endWordIndex);
        if (!anchor) fail("INVALID_WORD_ANCHOR", `${position}: конец не совпадает с переданным словом последней фразы.`);
        boundedEnd = anchor.endBoundarySeconds;
      }
      if (boundedStart < first.startSeconds - 0.001 || boundedEnd > last.endSeconds + 0.001 ||
          boundedEnd <= boundedStart) {
        fail("INVALID_WORD_ANCHOR", `${position}: якоря слов дают недопустимый интервал.`);
      }
    }
    // AE layers have exclusive out points. Choose complete composition frames
    // inside the model's validated phrase/word references. Preferred duration
    // guides scene choice; it is not a hidden hard cut that creates a gap.
    const scoped = ["first_half", "second_half"].includes(modelContext?.planningScope);
    const startFrame = Math.ceil(Math.max(boundedStart,
      scoped ? modelContext.speechCoverage.startSeconds : 0) / frameDuration - 1e-7);
    const cappedEnd = legacy ? Math.min(last.endSeconds,
      first.startSeconds + suggestion.durationPreferenceSeconds, compositionDuration)
      : Math.min(boundedEnd, compositionDuration,
        scoped ? modelContext.speechCoverage.endSeconds : Infinity);
    const endFrame = Math.floor(Math.min(cappedEnd,
      scoped ? modelContext.speechCoverage.endSeconds : Infinity) / frameDuration + 1e-7);
    if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) ||
        endFrame <= startFrame || startFrame < 0 || endFrame * frameDuration > compositionDuration + 1e-7) {
      fail("INVALID_SUGGESTION_TIME", "Во фрагменте речи нет полного кадра для предложенной вставки.");
    }
    if (startFrame < previousEndFrame) {
      fail("PLAN_OVERLAP", "Предложения пересекаются или идут не по порядку.");
    }
    const previous = suggestions[suggestions.length - 1];
    const frameGapSeconds = previous ? (startFrame - previous.endFrame) * frameDuration : Infinity;
    const spokenGapSeconds = previousBoundedEnd === null ? Infinity : boundedStart - previousBoundedEnd;
    if (!modelContext?.preserveSpeechIntervals && !legacy && previous && startFrame > previous.endFrame &&
        (positions[0] === previousLastSegmentPosition ||
          positions[0] === previousLastSegmentPosition + 1) &&
        // The planning context accepts up to 1 ms of alignment overlap.
        // Such a subframe discrepancy must not leave an empty AE frame.
        spokenGapSeconds >= -0.001 && spokenGapSeconds <= MAX_SCENE_JOIN_GAP_SECONDS &&
        frameGapSeconds <= MAX_SCENE_JOIN_GAP_SECONDS) {
      // AE outPoint is exclusive: extending the previous scene to the next
      // inPoint removes frame-rounding and short speech-pause gaps exactly.
      // Do not bridge a skipped segment or a longer editorial gap.
      previous.endFrame = startFrame;
      previous.endSeconds = startFrame * frameDuration;
    }
    previousEndFrame = endFrame;
    previousBoundedEnd = boundedEnd;
    previousLastSegmentPosition = positions[positions.length - 1];
    const spokenText = snapshot.segments.slice(positions[0], positions[positions.length - 1] + 1)
      .map((segment, segmentIndex) => {
        const firstSegment = segmentIndex === 0;
        const lastSegment = segmentIndex === positions.length - 1;
        const startWord = firstSegment && !legacy ? suggestion.startWordIndex : -1;
        const endWord = lastSegment && !legacy ? suggestion.endWordIndex : -1;
        if (startWord === -1 && endWord === -1) return segment.text;
        const anchors = modelContext && modelContext.segments &&
          modelContext.segments.find(s => s.segmentId === segment.segmentId)?.wordAnchors;
        if (!Array.isArray(anchors)) return segment.text;
        return anchors.filter(anchor => (startWord === -1 || anchor.wordIndex >= startWord) &&
          (endWord === -1 || anchor.wordIndex <= endWord)).map(anchor => anchor.text).join(" ");
      }).join(" ");
    suggestions.push({
      // Model IDs are untrusted labels. Assign stable local IDs by validated
      // chronological array order, independently of the segment numbers.
      id: `broll_${String(index + 1).padStart(3, "0")}`,
      segmentIds: [...suggestion.segmentIds],
      visualDescription: suggestion.visualDescription,
      reason: suggestion.reason,
      searchQueries: [...suggestion.searchQueries],
      durationPreferenceSeconds: suggestion.durationPreferenceSeconds,
      ...(legacy ? {} : { priority: suggestion.priority }),
      startFrame,
      endFrame,
      startSeconds: startFrame * frameDuration,
      endSeconds: endFrame * frameDuration,
      spokenText
    });
  }
  return { schemaVersion: value.schemaVersion, summary: value.summary, suggestions };
}

module.exports = {
  SCHEMA_VERSION, MAX_SUGGESTIONS, DURATION_RANGES, BrollPlanError,
  normalizeSettings, normalizePlanningScope, buildPlanningContext, parsePlan
};
