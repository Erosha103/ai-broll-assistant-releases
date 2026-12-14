"use strict";

// Model decisions contain IDs and semantic choices; executable geometry is local.
const VERSION = "1.0";
const STATUSES = ["supported", "partial", "contradicted", "not_found", "unavailable", "not_applicable"];
const ACTIONS = ["scroll", "hold", "zoom", "highlight"];
class WebSceneError extends Error {
  constructor(code, message) { super(message); this.name = "WebSceneError"; this.code = code; this.status = 400; }
}
function fail(code, message) { throw new WebSceneError(code, message); }
function object(v) { return v && typeof v === "object" && !Array.isArray(v); }
function exact(v, keys) {
  if (!object(v) || Object.keys(v).length !== keys.length || Object.keys(v).some(k => !keys.includes(k)))
    fail("INVALID_WEB_DECISION", "Ответ web-сцены содержит неизвестные или отсутствующие поля.");
}
function text(v, max, empty = false) { return typeof v === "string" && v.length <= max && (empty || v.trim()) && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v); }
const string = maxLength => ({ type: "string", maxLength });
const nullableString = maxLength => ({ type: ["string", "null"], maxLength });
const closed = properties => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
function sceneOutputSchema() {
  return closed({
    schemaVersion: { type: "string", enum: [VERSION] }, decision: { type: "string", enum: ["use", "skip"] },
    summary: string(500), blockIds: { type: "array", maxItems: 8, items: string(80) },
    evidenceStatus: { type: "string", enum: STATUSES }, evidenceText: string(2000), evidenceExplanation: string(700),
    highlight: { anyOf: [{ type: "null" }, closed({ blockId: string(80), text: string(100),
      occurrence: { type: "integer", minimum: 0, maximum: 20 },
      style: { type: "string", enum: ["underline", "box", "translucent"] },
      wordIndex: { type: ["integer", "null"], minimum: 0 } })] },
    actions: { type: "array", maxItems: 6, items: closed({ type: { type: "string", enum: ACTIONS },
      targetBlockId: nullableString(80), weight: { type: "number", minimum: 0.1, maximum: 10 },
      zoom: { type: ["number", "null"], minimum: 1, maximum: 1.5 } }) }
  });
}
function validateSceneDecision(raw, snapshot, { wordIndices = [] } = {}) {
  let value = raw;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > 32768) fail("INVALID_WEB_DECISION", "Ответ web-сцены слишком большой.");
    try { value = JSON.parse(raw); } catch (_) { fail("INVALID_WEB_DECISION", "Ответ web-сцены не является JSON."); }
  }
  exact(value, ["schemaVersion", "decision", "summary", "blockIds", "evidenceStatus", "evidenceText", "evidenceExplanation", "highlight", "actions"]);
  if (!snapshot || !Array.isArray(snapshot.blocks)) fail("INVALID_WEB_SNAPSHOT", "Нет измеренного снимка страницы.");
  const ids = new Set(snapshot.blocks.map(block => block.id));
  if (value.schemaVersion !== VERSION || !["use", "skip"].includes(value.decision) ||
      !text(value.summary, 500) || !STATUSES.includes(value.evidenceStatus) ||
      !text(value.evidenceText, 2000, true) || !text(value.evidenceExplanation, 700, true) ||
      !Array.isArray(value.blockIds) || value.blockIds.length > 8 ||
      new Set(value.blockIds).size !== value.blockIds.length || value.blockIds.some(id => !ids.has(id)) ||
      !Array.isArray(value.actions) || value.actions.length > 6)
    fail("INVALID_WEB_DECISION", "Web-сцена содержит неизвестные блоки или некорректные параметры.");
  if (value.decision === "use" && (!value.blockIds.length || !value.actions.length)) fail("INVALID_WEB_DECISION", "Для web-сцены нужны измеренные блоки и действия.");
  if (value.decision === "skip" && (value.actions.length || value.highlight !== null)) fail("INVALID_WEB_DECISION", "Отклонённая сцена не должна содержать действия.");
  if (value.evidenceStatus === "partial" && !value.evidenceExplanation.trim()) fail("INVALID_WEB_DECISION", "Частичное подтверждение требует пояснения.");
  if (["supported", "partial", "contradicted"].includes(value.evidenceStatus) && !value.evidenceText.trim()) fail("INVALID_WEB_DECISION", "Не указан подтверждающий контекст.");
  const normalized = s => s.replace(/\s+/g, " ").trim();
  // A quote must be contiguous in one measured block. Joining distant blocks
  // could silently remove a qualification between them and change the claim.
  const evidenceBlocks = snapshot.blocks.filter(b => value.blockIds.includes(b.id));
  if (value.evidenceText && !evidenceBlocks.some(b => normalized(b.text).includes(normalized(value.evidenceText)))) fail("WEB_EVIDENCE_NOT_FOUND", "Подтверждающий текст должен целиком присутствовать в одном выбранном блоке страницы.");
  if (value.highlight !== null) {
    exact(value.highlight, ["blockId", "text", "occurrence", "style", "wordIndex"]);
    const h = value.highlight, block = snapshot.blocks.find(b => b.id === h.blockId);
    if (!block || !value.blockIds.includes(h.blockId) || !text(h.text, 100) || !Number.isInteger(h.occurrence) || h.occurrence < 0 || h.occurrence > 20 ||
        !["underline", "box", "translucent"].includes(h.style) || (h.wordIndex !== null && !wordIndices.includes(h.wordIndex))) fail("INVALID_WEB_HIGHLIGHT", "Некорректный акцент или идентификатор слова речи.");
    const matches = normalized(block.text).split(normalized(h.text)).length - 1;
    if (matches <= h.occurrence) fail("WEB_HIGHLIGHT_NOT_FOUND", "Точный короткий акцент не найден в выбранном блоке.");
  }
  let highlightActions = 0;
  for (const a of value.actions) {
    exact(a, ["type", "targetBlockId", "weight", "zoom"]);
    if (!ACTIONS.includes(a.type) || typeof a.weight !== "number" || !Number.isFinite(a.weight) || a.weight < 0.1 || a.weight > 10 ||
        (a.targetBlockId !== null && !value.blockIds.includes(a.targetBlockId)) ||
        (["scroll", "zoom"].includes(a.type) && a.targetBlockId === null) ||
        (a.type === "zoom" ? typeof a.zoom !== "number" || !Number.isFinite(a.zoom) || a.zoom < 1 || a.zoom > 1.5 : a.zoom !== null))
      fail("INVALID_WEB_ACTION", "Некорректное действие web-сцены.");
    if (a.type === "highlight") highlightActions += 1;
  }
  if ((value.highlight === null && highlightActions) || (value.highlight !== null && highlightActions !== 1)) fail("INVALID_WEB_ACTION", "Действие выделения должно соответствовать измеренному короткому акценту.");
  return JSON.parse(JSON.stringify(value));
}
module.exports = { VERSION, WebSceneError, sceneOutputSchema, validateSceneDecision };
