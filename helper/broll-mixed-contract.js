"use strict";

// Backward-compatible adapter: all timing still comes from the stock planner's
// tested alignment contract. The model chooses a source category, never a URL.
const { parsePlan, DURATION_RANGES } = require("./broll-plan-contract");
const baseSchema = require("./codex-schemas/broll-plan.schema.json");
const VERSION = "1.2";
function mixedPlanSchema(settings) {
  const schema = structuredClone(baseSchema);
  schema.$id = "https://ai-broll-assistant.local/schemas/broll-plan-1.2.json";
  schema.title = "AI B-Roll stock and web plan 1.2";
  schema.properties.schemaVersion = { type: "string", enum: [VERSION] };
  const item = schema.properties.suggestions.items;
  item.required.push("materialType", "sourceQuery");
  item.properties.materialType = { type: "string", enum: ["stock", "web"] };
  item.properties.sourceQuery = { type: "string", maxLength: 200 };
  const range = DURATION_RANGES[settings.duration];
  Object.assign(item.properties.durationPreferenceSeconds, { minimum: range[0], maximum: range[1] });
  return schema;
}
function parseMixedPlan(raw, snapshot, settings, context) {
  const error = message => Object.assign(new Error(message), { code: "INVALID_MIXED_PLAN", status: 400 });
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 512 * 1024) throw error("Некорректный размер монтажного плана.");
  let value;
  try { value = JSON.parse(raw); } catch (_) { throw error("Монтажный план не является JSON."); }
  if (!value || value.schemaVersion !== VERSION || !Array.isArray(value.suggestions)) throw error("Неверная версия смешанного монтажного плана.");
  const choices = [];
  const stripped = value.suggestions.map(item => {
    if (!item || !["stock", "web"].includes(item.materialType) || typeof item.sourceQuery !== "string" ||
        item.sourceQuery.length > 200 || /[\x00-\x1f\x7f]|https?:\/\/|[A-Za-z]:[\\/]/.test(item.sourceQuery) ||
        (item.materialType === "web" && !item.sourceQuery.trim()) || (item.materialType === "stock" && item.sourceQuery !== ""))
      throw error("Web-предложению нужен поисковый запрос источника, а не придуманный URL или путь.");
    choices.push({ materialType: item.materialType, sourceQuery: item.sourceQuery });
    const copy = { ...item }; delete copy.materialType; delete copy.sourceQuery;
    return copy;
  });
  const checked = parsePlan(JSON.stringify({ ...value, schemaVersion: "1.1", suggestions: stripped }), snapshot, settings, context);
  return { ...checked, schemaVersion: VERSION, suggestions: checked.suggestions.map((item, index) => ({ ...item, ...choices[index] })) };
}
function mixedInstructions() {
  return [
    "Return schemaVersion 1.2. Decide materialType stock or web from the meaning of ALL speech. These are not mandatory user modes.",
    "Use web when a real source, article, product page, interface or published evidence is more useful than illustrative stock footage. Do not force a web scene where stock explains better.",
    "For web, sourceQuery is one concise source-search query favouring original official publications. For stock, sourceQuery is empty. Never invent URLs or claim a page supports a statement before it has been opened and checked.",
    "Keep searchQueries as alternative stock queries even for a web suggestion. They are a user-controlled fallback, never an automatic substitution for unavailable evidence.",
    "At this planning step you have no page snapshot. Do not select text to highlight yet. The local browser will measure actual page blocks; a separate explicit preparation step checks evidence and selects movement from those blocks."
  ].join("\n");
}
module.exports = { VERSION, mixedPlanSchema, parseMixedPlan, mixedInstructions };
