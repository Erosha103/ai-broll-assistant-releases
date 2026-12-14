"use strict";
const { parsePlan } = require('./broll-plan-contract');
const { mixedPlanSchema } = require('./broll-mixed-contract');
const VERSION = '1.4';
const LEGACY_VERSION = '1.3';
const TYPES = ['imageSearch', 'imageGeneration'];
const LEGACY_TYPES = ['video', 'web', ...TYPES, 'none'];
function allowedTypes(mode) {
  if (mode === 'search') return ['imageSearch'];
  if (mode === 'generate') return ['imageGeneration'];
  return TYPES;
}
function photoPlanSchema(settings, mode = 'auto') {
  const schema = mixedPlanSchema(settings);
  schema.$id = 'https://ai-broll-assistant.local/schemas/broll-plan-1.4.json';
  schema.properties.schemaVersion.enum = [VERSION];
  schema.properties.suggestions.minItems = 1;
  schema.properties.suggestions.items.properties.materialType.enum = [...allowedTypes(mode)];
  return schema;
}
// Check speech/word coverage before frame rounding. Adjacent aligned words can
// legitimately round to a one-frame seam; that is not a missing speech unit.
// Never manufacture missing scenes or ask the model again behind the user's back.
function assertSpeechCovered(suggestions, snapshot, context) {
  const segments = context && Array.isArray(context.segments) ? context.segments : snapshot.segments;
  const epsilon = 1e-6;
  for (const segment of segments) {
    const anchors = segment.wordAnchors || [];
    const intervals = suggestions.filter(item => item.segmentIds.includes(segment.segmentId)).map(item => {
      const first = item.segmentIds[0] === segment.segmentId;
      const last = item.segmentIds[item.segmentIds.length - 1] === segment.segmentId;
      const start = first && item.startWordIndex !== -1
        ? anchors.find(word => word.wordIndex === item.startWordIndex).startSeconds : segment.startSeconds;
      const end = last && item.endWordIndex !== -1
        ? anchors.find(word => word.wordIndex === item.endWordIndex).endBoundarySeconds : segment.endSeconds;
      return { start: Math.max(start, segment.startSeconds), end: Math.min(end, segment.endSeconds) };
    }).sort((a, b) => a.start - b.start);
    const units = anchors.length ? anchors.map(word => ({ start: word.startSeconds, end: word.endBoundarySeconds }))
      : [{ start: segment.startSeconds, end: segment.endSeconds }];
    for (const unit of units) {
      let coveredTo = unit.start;
      for (const interval of intervals) {
        if (interval.start > coveredTo + epsilon) break;
        if (interval.end > coveredTo) coveredTo = interval.end;
        if (coveredTo >= unit.end - epsilon) break;
      }
      if (coveredTo < unit.end - epsilon) {
        throw Object.assign(new Error('Codex пропустил часть речи в плане изображений. Неполный план не принят; новый запрос возможен только по вашему действию.'),
          { code: 'PHOTO_PLAN_INCOMPLETE' });
      }
    }
  }
}
function parsePhotoPlan(raw, snapshot, settings, context, mode = 'auto') {
  const fail = () => { throw Object.assign(new Error('Неверный формат плана с изображениями.'), { code: 'INVALID_PHOTO_PLAN' }); };
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 512 * 1024) fail();
  let value; try { value = JSON.parse(raw); } catch (_) { fail(); }
  if (!value || ![VERSION, LEGACY_VERSION].includes(value.schemaVersion) || !Array.isArray(value.suggestions)) fail();
  const legacy = value.schemaVersion === LEGACY_VERSION;
  if (!legacy && value.suggestions.length === 0) fail();
  const types = legacy ? LEGACY_TYPES : allowedTypes(mode);
  const choices = [];
  const suggestions = value.suggestions.map(item => {
    if (!item || !types.includes(item.materialType) || typeof item.sourceQuery !== 'string' ||
        item.sourceQuery.length > 200 || /[\x00-\x1f\x7f]|https?:\/\/|[A-Za-z]:[\\/]/.test(item.sourceQuery) ||
        item.materialType === 'web' && !item.sourceQuery.trim()) fail();
    choices.push({ materialType: item.materialType, sourceQuery: item.sourceQuery });
    const copy = { ...item }; delete copy.materialType; delete copy.sourceQuery; return copy;
  });
  // Preserve old explicit none intervals and all new photo speech boundaries.
  const result = parsePlan(JSON.stringify({ ...value, schemaVersion: '1.1', suggestions }), snapshot,
    settings, { ...context, preserveSpeechIntervals: true });
  if (!legacy) assertSpeechCovered(suggestions, snapshot, context);
  return { ...result, schemaVersion: value.schemaVersion, suggestions: result.suggestions.map((item, i) => ({ ...item, ...choices[i] })) };
}
function photoInstructions(mode) {
  return `Return schemaVersion 1.4. This is the PHOTOS AND AI IMAGES mode, separate from Video/Web. Analyze all supplied speech once. Allowed materialType values: ${allowedTypes(mode).join(', ')}. Never return video, stock, web or none; do not request website captures or video search.
Propose still visual illustrations for EVERY supplied speech segment in the selected scope, including calls to action, explanations and motion-related speech. For motion/processes use a representative still moment, object, detail or conceptual illustration instead of switching media type. For a website topic illustrate the concept or service context; do not pretend to reproduce a verified website screenshot. The human will choose, reject or skip proposals.
Cover every supplied phrase and word anchor, including both ends of boundary phrases. Do not leave holes within speech. Silence and readOnlySpeechContext do not require scenes. Combine adjacent related phrases into one coherent scene when helpful; split long changing ideas using adjacent supplied word anchors. Do not split by an arbitrary count or force one image per word. Use only supplied segmentIds/word anchors; never invent timestamps.
Image policy ${mode}: auto chooses imageSearch or imageGeneration per scene; search never generates and uses imageSearch only; generate uses imageGeneration only. imageSearch searches an authenticated Pinterest browser and offers up to four previews for human selection. It never automatically falls back to paid generation. Keep concepts visually distinct. Never present generated people, places, historical events, screenshots or interiors as documentary proof or a client's real project; describe them as conceptual illustrations when needed.
Descriptions and reasons must be concise Russian; searchQueries are 1-3 short English photo queries, not website-source queries. sourceQuery is a short concrete Pinterest search phrase for imageSearch, never a URL. No executable code. No images are provided at planning time; do not claim visual verification.`;
}
module.exports = { VERSION, LEGACY_VERSION, TYPES, LEGACY_TYPES, photoPlanSchema, parsePhotoPlan, photoInstructions };
