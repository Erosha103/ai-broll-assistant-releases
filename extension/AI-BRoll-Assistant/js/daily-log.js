"use strict";

// CommonJS so the CEP panel and Helper use the same format and date rules.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const files = ["panel.ndjson", "helper.ndjson"];
const MAX_BYTES = 700 * 1024; // Two files × seven calendar days < 10 MiB.
const operations = new Set(("panel_open helper_start helper_connect helper_disconnect speech_start speech_import speech_delete speech_export plan_create plan_restore plan_cancel stock_search material_switch material_fallback material_select material_deselect material_approve photo_prepare web_prepare stock_download stock_download_reset ae_apply ae_verify panel_error host_error workspace_save").split(" "));
const stages = new Set(("extracting preparing alignment aligning cleaning result waiting_codex validating_response preparing_source searching_source capturing_page validating_scene preparing_assets").split(" "));
const outcomes = new Set(["started", "stage", "accepted", "completed", "restored", "cancelled", "unknown", "error"]);
const codes = new Set(("OTHER_ERROR MODULE_NOT_FOUND ENOENT EACCES EPERM ENOSPC EADDRINUSE HELPER_EXIT SESSION_FILE_MISSING SESSION_FILE_UNREADABLE SESSION_FILE_JSON SESSION_FILE_INVALID INVALID_TOKEN NETWORK_ERROR TIMEOUT HOST_TIMEOUT HOST_BRIDGE EVAL_SCRIPT BAD_HOST_RESPONSE NO_CEP NO_TOKEN SESSION_CHANGED BAD_RESPONSE LOCAL_TRANSPORT_UNAVAILABLE SOURCE_MISSING NO_SOURCE_AUDIO NO_COMPOSITION NO_ACTIVE_COMPOSITION NO_PROJECT NO_LAYER_SELECTED MULTIPLE_LAYERS_SELECTED INVALID_RESULT STALE_ALIGNMENT STALE_PLAN SPEECH_MISSING SPEECH_FAILED AUDIO_EXTRACT_FAILED AUDIO_DURATION_MISMATCH ALIGNMENT_BUSY FFMPEG_NOT_FOUND PYTHON_NOT_FOUND ALIGNMENT_FAILED ALIGNMENT_PROCESS_EXIT NLTK_DATA_MISSING ALIGNMENT_MODEL_MISSING SPEECH_WORKSPACE_SAVE_FAILED CODEX_NOT_FOUND CODEX_TIMEOUT CODEX_AUTH_REQUIRED CODEX_CHATGPT_AUTH_REQUIRED CODEX_APP_SERVER_UNAVAILABLE CODEX_CONFIG_UNTRUSTED CODEX_RUNTIME_UNSAFE CODEX_NOT_READY CODEX_SANDBOX_UNVERIFIED CODEX_PROCESS_EXITED CODEX_OUTCOME_UNKNOWN CODEX_RPC_ERROR CODEX_TURN_FAILED CODEX_CONFIG_READ_UNVERIFIED CODEX_TOOLS_UNVERIFIED CODEX_PERMISSION_PROFILE_UNVERIFIED CODEX_HOME_MISMATCH CODEX_DIAGNOSTIC_FAILED TASK_BUSY PLAN_FAILED PLAN_STATE_UNSAVED WEB_PREPARE_FAILED WEB_EVIDENCE_NOT_FOUND WEB_SOURCES_EXHAUSTED WEB_SOURCE_NOT_FOUND WEB_STATE_UNSAVED WEB_INTERRUPTED WEB_HISTORY_SAVE_FAILED WEB_SEARCH_UNAVAILABLE PHOTO_FAILED PHOTO_SAVE_FAILED PHOTO_INTERRUPTED MAGNIFIC_AUTH MAGNIFIC_TIMEOUT HTTP_ERROR DOWNLOAD_BUSY AE_RESULT_UNKNOWN AE_RESULT_UNVERIFIED BROLL_LAYER_CONFLICT INVALID_INPUT NOT_FOUND INTERNAL_ERROR DAILY_LIMIT").split(" "));
for (const code of ["MAGNIFIC_HTTP_ERROR", "ALIGNMENT_WORKER_EXITED", "PYTHON_NOT_READY", "PYTHON_START_FAILED",
  "CODEX_MCP_ENABLED", "CODEX_PROCESS_ACCESS_DENIED", "CODEX_PROCESS_ERROR", "SPEECH_WORKSPACE_CONFLICT",
  "AUDIO_EXTRACT_TIMEOUT", "AUDIO_DECODER_UNAVAILABLE", "SPEECH_TIMING_INVALID"]) codes.add(code);
for (const code of ["STALE_CONTEXT", "TARGET_COMPOSITION_CHANGED", "TARGET_PROJECT_CHANGED", "TARGET_LAYER_CHANGED",
  "STALE_APPLY_REPORT", "BROLL_LAYER_MODIFIED", "BROLL_SOLO_CONFLICT"]) codes.add(code);
for (const code of (
  "PANEL_STATUS_ERROR PANEL_JS_ERROR PANEL_REJECTION HOST_EMPTY_RESPONSE EBUSY ENOTDIR SOURCE_NOT_FOUND SOURCE_PROBE_FAILED " +
  "WHISPER_MODEL_MISSING WHISPER_RUNTIME_UNAVAILABLE WHISPER_NO_WORDS SPEECH_NOT_DETECTED " +
  "PYTHON_WORKER_IMPORT_ERROR PYTHON_WORKER_IO_ERROR SPEECH_WORKSPACE_INVALID SPEECH_WORKSPACE_TARGET SPEECH_WORKSPACE_MISMATCH " +
  "SPEECH_WORKSPACE_TOO_LARGE SPEECH_WORKSPACE_READ_FAILED SPEECH_WORKSPACE_CORRUPT SPEECH_WORKSPACE_REVISION " +
  "PLAN_ALIGNMENT_INCOMPLETE PLAN_ALIGNMENT_ORDER PLAN_SCOPE_EMPTY INVALID_CONTEXT INVALID_PLAN_SETTINGS INVALID_PLAN_SCOPE " +
  "NO_TIMED_SEGMENTS TOO_MANY_SEGMENTS CONTEXT_TOO_LARGE INVALID_PLAN_CONTEXT INVALID_PLAN_VERSION PLAN_NOT_FOUND " +
  "CONFIRM_REQUIRED DOWNLOAD_OUTCOME_UNKNOWN DOWNLOAD_RESET_UNAVAILABLE DOWNLOAD_TIMEOUT DOWNLOAD_INCOMPLETE DOWNLOAD_NETWORK " +
  "DOWNLOAD_FAILED DOWNLOAD_HTTP_ERROR INVALID_DOWNLOADED_VIDEO UNSAFE_URL UNSUPPORTED_FILE FILE_TOO_LARGE FILE_EXISTS " +
  "MAGNIFIC_DOWNLOAD_FAILED MAGNIFIC_AUTH_REQUIRED MAGNIFIC_RATE_LIMIT INVALID_DIRECTORY EMPTY_FILE " +
  "AUTH_ERROR PAYMENT_REQUIRED RATE_LIMIT MISSING_API_KEY " +
  "PHOTO_INVALID PHOTO_NOT_READY PHOTO_VARIANT_NOT_FOUND PHOTO_REFERENCE_CHANGED PHOTO_DOWNLOAD_FAILED " +
  "PINTEREST_AUTH_REQUIRED PINTEREST_VERIFICATION_REQUIRED PINTEREST_BROWSER_FAILED PINTEREST_PAGE_FAILED " +
  "PINTEREST_CHROME_MISSING PINTEREST_TEMPORARY_UNAVAILABLE PINTEREST_FFMPEG_MISSING PINTEREST_IMAGE_INVALID PINTEREST_CACHE_INVALID " +
  "IMAGE_NO_MATCH IMAGE_NETWORK_ERROR IMAGE_TIMEOUT IMAGE_SEARCH_UNAVAILABLE IMAGE_GENERATION_INCOMPLETE IMAGE_GENERATED_REJECTED " +
  "WEB_TIMEOUT WEB_PAGE_TIMEOUT WEB_SEARCH_EVIDENCE_MISSING WEB_SOURCE_INVALID CODEX_PROTOCOL_ERROR " +
  "CODEX_PERMISSION_PROFILE_UNSUPPORTED CODEX_EXEC_ENVIRONMENT_UNVERIFIED"
).split(" ")) codes.add(code);
for (const code of ("MOTION_INPUT MOTION_INVALID MOTION_INVALID_PLAN MOTION_TARGET_CHANGED MOTION_CHANGED " +
  "MOTION_AE_PROPERTY MOTION_BUILD_ROLLED_BACK MOTION_HOST_MISSING MOTION_HOST_LOAD MOTION_CODEX_UNAVAILABLE " +
  "MOTION_CAPTURE_EXPIRED MOTION_CAPTURES_BUSY MOTION_REVIEW_FORMAT MOTION_INCOMPLETE MOTION_CANCELLED MOTION_BUSY " +
  "MOTION_IDEA_FORMAT MOTION_IDEA_REPEAT MOTION_REPLACEMENT_BLOCKED MOTION_MANUAL_CONFIRM").split(" ")) codes.add(code);
operations.add("motion_plan");
operations.add("motion_review");
operations.add("motion_self_check");
operations.add("motion_idea");
for (const name of ["reference_analysis","reference_reconstruct","reference_compare","reference_decision","reference_import","reference_export"])
  operations.add(name);
for (const code of ["REFERENCE_INPUT","REFERENCE_STORAGE","REFERENCE_MEDIA","REFERENCE_VIDEO","REFERENCE_CHANGED","REFERENCE_FORMAT",
  "REFERENCE_FAILED","REFERENCE_MISSING","REFERENCE_BUSY","REFERENCE_CANCELLED","REFERENCE_COVERAGE","REFERENCE_CAPTURE"]) codes.add(code);
for (const code of ["MOTION_AUDIT_FAILED","MOTION_CHECK_EVIDENCE","MOTION_CHECK_SESSION","MOTION_CHECK_EXPIRED",
  "MOTION_ROLLBACK_FAILED","MOTION_SCENE_MISSING"]) codes.add(code);
codes.add("MOTION_KNOWLEDGE_INVALID");
for (const code of (
  "AE_ERROR HOST_ERROR INVALID_COMPOSITION INVALID_TARGET TARGET_LAYER_CHANGED SPEECH_TARGET_CHANGED " +
  "SPEECH_WORKSPACE_CHANGED SPEECH_RESTORING SPEECH_SELECTION_CHANGED SPEECH_CHOICE_REQUIRED " +
  "SPEECH_DELETE_FAILED SPEECH_SAVE_DIALOG_MISSING SAVE_FAILED INVALID_SAVE_PATH " +
  "SPEECH_TEXT_CHANGED SPEECH_BUSY SPEECH_LANGUAGE_REQUIRED SPEECH_TEXT_REQUIRED SPEECH_HELPER_INCOMPATIBLE " +
  "SPEECH_SELECTION_INVALID SPEECH_JOB_MISSING JOB_NOT_FOUND SPEED_PAIR_CHANGED UNSUPPORTED_LAYER UNSUPPORTED_SOURCE " +
  "LAYER_AUDIO_DISABLED LAYER_AUDIO_INACTIVE LAYER_OUTSIDE_COMPOSITION UNSUPPORTED_PROXY UNSUPPORTED_LOOP " +
  "UNSUPPORTED_TIME_REMAP UNSUPPORTED_STRETCH UNSUPPORTED_FRAME_INTERPRETATION " +
  "SESSION_PATH_UNAVAILABLE SESSION_FILE_SIZE CONNECTION_ERROR NO_AUDIO_STREAM NO_VIDEO_STREAM SOURCE_RANGE " +
  "NO_LAYER_AUDIO INVALID_SOURCE_PATH INVALID_SOURCE INVALID_LAYER_TIME LAYER_OUTSIDE_COMP STREAM_OFFSET COMPLEX_SOURCE"
).split(" ")) codes.add(code);
operations.add("speech_source");
stages.add("session_discovery");
stages.add("session_owner");
stages.add("session_launch");
stages.add("attaching_knowledge");
const motionSkills = new Set(["ae-shot-direction", "ae-frame-composition", "ae-information-design", "ae-native", "motion-timing"]);
const areas = new Set(["speech", "broll", "connection", "codex", "runtime", "motion"]);
const scriptNames = new Set(["index.html", "broll.js", "speech.js", "speech-speed.js", "captions.js", "cep-bridge.js", "panel.js", "launcher.js", "diagnostics.js"]);
const rpcMethods = new Set(["initialize", "account/read", "config/read", "thread/start", "thread/read", "turn/start", "turn/interrupt", "model/list", "environment/list"]);
scriptNames.add("motion.js");
scriptNames.add("speech-layer.js");
scriptNames.add("reference-learning.js");

function localDay(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, "0")).join("-");
}
function validDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T12:00:00");
  return Number.isFinite(date.getTime()) && localDay(date) === value;
}
function operationId() { return crypto.randomBytes(16).toString("hex"); }
function validId(value) { return typeof value === "string" && /^[a-f0-9]{32}$/.test(value); }
function classifyRequest(method, route) {
  if (typeof route !== "string") return null;
  if (method === "GET" && /^\/broll\/current(?:\?|$)/.test(route)) return "plan_restore";
  if (method === "DELETE" && route === "/speech/workspace") return "speech_delete";
  if (method !== "POST") return null;
  const fixed = { "/speech/start": "speech_start", "/speech/import": "speech_import", "/speech/save": "speech_export",
    "/speech/workspace/save": "workspace_save", "/broll/plans": "plan_create",
    "/motion/plan": "motion_plan", "/motion/idea": "motion_idea", "/motion/review": "motion_review",
    "/motion/self-check": "motion_self_check", "/motion/learning/analyze":"reference_analysis",
    "/motion/learning/reconstruct":"reference_reconstruct", "/motion/learning/compare":"reference_compare",
    "/motion/learning/decision":"reference_decision", "/motion/learning/import":"reference_import",
    "/motion/learning/export":"reference_export" };
  if (Object.prototype.hasOwnProperty.call(fixed, route)) return fixed[route];
  const action = /^\/broll\/plans\/[0-9a-f-]{36}(?:\/suggestions\/broll_[0-9]{3})?\/(.+)$/.exec(route)?.[1];
  const mapped = { cancel: "plan_cancel", search: "stock_search", material: "material_switch",
    fallback: "material_fallback", select: "material_select", deselect: "material_deselect",
    "photo/select": "material_select", approve: "material_approve", "approve-all": "material_approve",
    "photo/prepare": "photo_prepare", "web/prepare": "web_prepare", download: "stock_download",
    "download/reset": "stock_download_reset",
    "apply/begin": "ae_apply", "apply/report": "ae_verify" };
  return Object.prototype.hasOwnProperty.call(mapped, action) ? mapped[action] : null;
}

function createDailyLog({ localAppData, source, version, now = () => new Date(), maxBytes = MAX_BYTES } = {}) {
  if (!localAppData || !path.isAbsolute(localAppData) || !["panel", "helper"].includes(source)) throw new TypeError("Invalid journal location");
  const base = path.join(localAppData, "AI-BRoll-Assistant");
  const root = path.join(base, "diagnostics", "events");
  const runId = operationId();
  let sequence = 0, lastDay = "", limitedDay = "", limitedSize = 0, lastFailure = 0;
  const build = typeof version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? version : null;

  function info(target) {
    try { return fs.lstatSync(target); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  function directory(target, create) {
    if (create && !info(target)) {
      try { fs.mkdirSync(target); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const stat = info(target);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error("Unsafe journal directory");
    return !!stat;
  }
  function ensureRoot(create) {
    return directory(base, create) && directory(path.dirname(root), create) && directory(root, create);
  }
  function ensureFolder() {
    if (!ensureRoot(true)) throw new Error("Journal directory unavailable");
    return root;
  }
  function listDays() {
    if (!ensureRoot(false)) return [];
    return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() &&
      !entry.isSymbolicLink() && validDay(entry.name)).map(entry => entry.name).sort();
  }
  function daysInRange(from, to) {
    if (!validDay(from) || !validDay(to) || from > to) throw new Error("Укажите корректный диапазон дат.");
    return listDays().filter(day => day >= from && day <= to);
  }
  async function readRange(from, to) {
    const entries = [];
    for (const day of daysInRange(from, to)) {
      const folder = path.join(root, day);
      if (!directory(folder, false)) continue;
      for (const name of files) {
        const file = path.join(folder, name);
        const expected = info(file);
        if (!expected || !expected.isFile() || expected.isSymbolicLink() || expected.nlink !== 1) continue;
        let handle;
        try {
          handle = await fs.promises.open(file, "r");
          const stat = await handle.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== expected.dev || stat.ino !== expected.ino) continue;
          if (stat.size > MAX_BYTES) throw new Error("Journal exceeds the supported size");
          const buffer = Buffer.alloc(stat.size);
          // Read only the snapshot size. A concurrent append can be exported next time.
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
          if (end) entries.push({ day, name, content: buffer.subarray(0, end) });
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        } finally {
          if (handle) await handle.close();
        }
      }
    }
    return entries;
  }
  function clearDates(from, to) {
    const today = localDay(now());
    let removed = 0, failed = 0;
    for (const day of daysInRange(from, to)) {
      const folder = path.join(root, day);
      if (!directory(folder, false)) continue;
      for (const name of files) {
        const file = path.join(folder, name);
        try {
          const stat = info(file);
          if (!stat) continue;
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) { failed++; continue; }
          fs.unlinkSync(file); removed++;
        } catch (_) { failed++; }
      }
      // Writers open and close each append. Keep today's folder so a live
      // writer can continue, including when deletion raced with an append.
      if (day !== today) {
        try { fs.rmdirSync(folder); } catch (_) { /* Leave anything this journal did not create. */ }
      }
    }
    return { removed, failed };
  }
  function write(operation, outcome, fields = {}) {
    if (!operations.has(operation) || !outcomes.has(outcome)) return false;
    const date = now(), day = localDay(date);
    if (Date.now() < lastFailure) return false;
    try {
      if (!ensureRoot(true)) return false;
      if (lastDay !== day) {
        lastDay = day;
        const cutoff = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 7);
        try { clearDates("2000-01-01", localDay(cutoff)); } catch (_) { /* Retry on next launch/date. */ }
      }
      const folder = path.join(root, day);
      directory(folder, true);
      const file = path.join(folder, source + ".ndjson");
      const stat = info(file);
      if (limitedDay === day && stat && stat.size >= limitedSize) return false;
      limitedDay = "";
      if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new Error("Unsafe journal file");
      const event = { schemaVersion: 1, at: date.toISOString(), source, version: build, runId,
        sequence: ++sequence, operation, outcome };
      if (validId(fields.operationId)) event.operationId = fields.operationId;
      if (stages.has(fields.stage)) event.stage = fields.stage;
      if (operation === "motion_self_check" && ["review","verify"].includes(fields.stage) &&
          ["fast","extended"].includes(fields.mode) && ["pass","warning","fix"].includes(fields.status)) {
        event.stage = fields.stage;
        event.mode = fields.mode;
        event.result = fields.status;
        event.sameThread = fields.sameThread === true;
        if (typeof fields.imageSubmitted === "boolean") event.imageSubmitted = fields.imageSubmitted;
        for (const key of ["frames","images","imageBytes","bundleMs","codexMs","promptChars"]) {
          if (Number.isSafeInteger(fields[key]) && fields[key] >= 0 && fields[key] <= 16777216) event[key] = fields[key];
        }
        for (const key of ["inputTokens","cachedInputTokens","outputTokens","totalTokens"]) {
          const value = fields.usage && fields.usage[key];
          if (Number.isSafeInteger(value) && value >= 0 && value <= 10000000) event[key] = value;
        }
        if (/^[a-f0-9]{16}$/.test(fields.threadDigest || "")) event.threadDigest = fields.threadDigest;
        const pack = fields.knowledge;
        if (pack && /^[a-f0-9]{16}$/.test(pack.knowledgeDigest || "") &&
            Array.isArray(pack.knowledgeSkills) && pack.knowledgeSkills.length <= motionSkills.size &&
            pack.knowledgeSkills.every(id => motionSkills.has(id))) {
          event.knowledgeDigest = pack.knowledgeDigest;
          event.knowledgeSkills = pack.knowledgeSkills;
        }
      }
      if (event.stage === "attaching_knowledge" && ["plan_create", "motion_plan", "motion_idea"].includes(operation) &&
          ["planner", "idea", "alternative", "implementation"].includes(fields.knowledgeStage) &&
          /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(fields.knowledgeVersion) &&
          /^[a-f0-9]{16}$/.test(fields.knowledgeDigest) &&
          Array.isArray(fields.knowledgeSkills) && fields.knowledgeSkills.length <= motionSkills.size &&
          fields.knowledgeSkills.every(id => motionSkills.has(id)) &&
          ["private-files", "bundled"].includes(fields.knowledgeDelivery) &&
          Number.isSafeInteger(fields.knowledgeChars) && fields.knowledgeChars > 0 && fields.knowledgeChars <= 32768) {
        for (const key of ["knowledgeStage", "knowledgeVersion", "knowledgeDigest", "knowledgeSkills", "knowledgeDelivery", "knowledgeChars"])
          event[key] = fields[key];
        if (Array.isArray(fields.principleIds) && fields.principleIds.length <= 2 &&
            fields.principleIds.every(id=>typeof id==="string" && /^[a-f0-9]{64}$/.test(id))) event.principleIds = fields.principleIds;
        if (/^[a-f0-9-]{36}$/i.test(fields.styleId || "") && Number.isSafeInteger(fields.styleVersion) &&
            fields.styleVersion>0 && fields.styleVersion<=10000 && Array.isArray(fields.styleRuleIds) &&
            fields.styleRuleIds.length<=80 && fields.styleRuleIds.every(id=>/^[a-f0-9-]{36}$/i.test(id))) {
          event.styleId=fields.styleId;
          event.styleVersion=fields.styleVersion;
          event.styleRuleIds=fields.styleRuleIds;
        }
      }
      if (fields.code) event.code = codes.has(fields.code) ? fields.code : "OTHER_ERROR";
      if (areas.has(fields.area)) event.area = fields.area;
      if (scriptNames.has(fields.script)) event.script = fields.script;
      if (rpcMethods.has(fields.rpcMethod)) event.rpcMethod = fields.rpcMethod;
      if (typeof fields.hostVersion === "string" && /^\d{1,3}(?:\.[0-9]{1,5}){1,3}$/.test(fields.hostVersion)) event.hostVersion = fields.hostVersion;
      for (const [key, min, max] of [["durationMs", 0, 86400000], ["count", 0, 10000], ["httpStatus", 100, 599],
        ["exitCode", -2147483648, 4294967295], ["rpcCode", -99999, 99999], ["line", 1, 100000]]) {
        if (Number.isSafeInteger(fields[key]) && fields[key] >= min && fields[key] <= max) event[key] = fields[key];
      }
      let line = JSON.stringify(event) + "\n";
      const size = stat ? stat.size : 0;
      if (size + Buffer.byteLength(line) > maxBytes - Math.min(512, Math.floor(maxBytes / 2))) {
        line = JSON.stringify({ ...event, outcome: "error", code: "DAILY_LIMIT" }) + "\n";
        limitedDay = day;
        limitedSize = Math.min(maxBytes, size + Buffer.byteLength(line));
      }
      if (size + Buffer.byteLength(line) > maxBytes) { limitedSize = size; return false; }
      fs.appendFileSync(file, line, { encoding: "utf8", mode: 0o600 });
      return true;
    } catch (_) {
      // Diagnostics cannot prevent an edit, a connection or an AE launch.
      lastFailure = Date.now() + 30000;
      return false;
    }
  }
  return { root, write, listDays, clearDates, ensureFolder, readRange };
}

module.exports = { createDailyLog, classifyRequest, localDay, operationId, validId };
