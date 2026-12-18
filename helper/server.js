"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const { AsyncLocalStorage } = require("node:async_hooks");
const { createDailyLog, classifyRequest, operationId, validId } = require("../extension/AI-BRoll-Assistant/js/daily-log");
const { createMagnificClient, MagnificApiError } = require("./magnific-client");
const { createMagnificSecretStore, MagnificSecretError, validateKey } = require("./magnific-secret-store");
const { createHelperSessionStore } = require("./helper-session-store");
const { downloadVideo, DownloadError, prepareOutputDirectory } = require("./download");
const { createSpeechService, SpeechError } = require("./speech-service");
const { createSpeechSpeedService } = require("./speech-speed-service");
const { createPinterestPhotoService } = require("./pinterest-photo-service");
const { PinterestError } = require("./pinterest-browser");
const { createSpeechWorkspaceStore, SpeechWorkspaceError } = require("./speech-workspace-store");
const { ContractError } = require("./codex-contract");
const { EDITING_MODEL, diagnoseCodex, CodexAppServer } = require("./codex-app-server");
const { codexReadinessFailure } = require("./codex-readiness");
const { createBrollPlanService, BrollPlanError } = require("./broll-plan-service");
const { createMotionService } = require("./motion-service");
const { createReferenceService } = require("./reference-service");
const { createStyleStore, invalid: invalidStyle } = require("./client-style-store");
const { createStyleGuidance } = require("./client-style-guidance");
const { MotionError } = require("./motion-contract");
const { BrollPlanError: BrollContractError } = require("./broll-plan-contract");
const { createWebBrollService } = require("./web-broll-service");
const { createPhotoService } = require("./photo-service");
const { createVideoVisualReview } = require("./video-visual-review");
const { createClientMediaService } = require('./client-media-service');
const { TrendsError } = require('./trends-mcp');
const { PhotoPlanError } = require("./photo-plan-operations");
const { WebPlanError } = require("./web-plan-operations");

const HOST = "127.0.0.1";
const PORT = 49361;
const diagnosticScope = new AsyncLocalStorage();
let journal;
function recordDiagnostic(operation, outcome, fields = {}) {
  if (journal) journal.write(operation, outcome, { operationId: diagnosticScope.getStore()?.id, ...fields });
}
const SESSION_TOKEN = crypto.randomBytes(32).toString("hex");
const secretStore = createMagnificSecretStore();
const sessionStore = createHelperSessionStore({ token: SESSION_TOKEN, port: PORT });
let magnificApiKey = process.env.MAGNIFIC_API_KEY || "";
let keySaveQueue = Promise.resolve();
// Diagnostic count only. Approval and explicit batch confirmation are checked
// by brollService.downloadOne before reaching the provider ticket request.
let aiTicketAttempts = 0;
let downloadBusy = false;
const downloadProgressScope = new AsyncLocalStorage();
const downloadProgressByCard = new Map();
let codexDiagnosticPending = null;
function runCodexDiagnostic() {
  // The check runs in the same process environment as real plugin requests.
  // Concurrent callers share a check, never a model turn or an old success.
  if (!codexDiagnosticPending) {
    codexDiagnosticPending = diagnoseCodex().finally(() => { codexDiagnosticPending = null; });
  }
  return codexDiagnosticPending;
}
function publicCodexDiagnostic(result) {
  result = result || {};
  const value = {};
  for (const key of ["available", "appServerAvailable", "runtimeSafe", "isolatedHome",
    "disabledFeaturesVerified", "profileConfigVerified", "permissionProfileVerified",
    "sandboxProbeVerified", "executionEnvironmentDisabled", "configIntegrityVerified", "authenticatedWithChatGPT"]) value[key] = result[key] === true;
  value.windowsSandboxSupported = typeof result.windowsSandboxSupported === "boolean" ? result.windowsSandboxSupported : null;
  value.backend = ["wsl2", "native-no-environment"].includes(result.backend) ? result.backend : "native";
  value.authMode = ["chatgpt", "apikey"].includes(result.authMode) ? result.authMode : null;
  value.mcpServerCount = Number.isSafeInteger(result.mcpServerCount) ? result.mcpServerCount : null;
  value.code = typeof result.code === "string" && /^[A-Z0-9_]{1,80}$/.test(result.code) ? result.code : null;
  for (const key of ["version", "path", "launcherPath", "launcherKind"]) {
    value[key] = typeof result[key] === "string" ? result[key].slice(0, 4096) : null;
  }
  if (result.editingModel === EDITING_MODEL) {
    value.editingModel = EDITING_MODEL;
    value.editingModelAvailable = result.editingModelAvailable === true;
  }
  value.failure = codexReadinessFailure(result);
  // Raw stderr, account fields, environment, RPC payloads and exec errors are
  // deliberately excluded; the panel receives controlled readiness messages.
  return value;
}
const speechService = createSpeechService({
  recordDiagnostic,
  workspaceStore: createSpeechWorkspaceStore(),
  recoverAlignment: async target => {
    const candidates = [];
    for (const planningScope of ["full", "first_half", "second_half"]) {
      const plan = await brollService.current({ planningScope, ...target });
      if (plan) candidates.push(plan);
    }
    candidates.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    for (const plan of candidates) {
      try { return await brollService.getAlignment(plan.id); }
      catch (error) { if (error.code !== "ALIGNMENT_NOT_STORED" && error.code !== "STALE_ALIGNMENT") throw error; }
    }
    return null;
  }
});
const photoService = createPinterestPhotoService({ generatedService: createPhotoService() });
const speechSpeed = createSpeechSpeedService();
const libraryService = createClientMediaService();
const styleService = createStyleStore();
const motionService = createMotionService({ recordDiagnostic,styleGuidance:createStyleGuidance(styleService) });
const referenceService = createReferenceService({ recordDiagnostic });
const brollService = createBrollPlanService({
  recordDiagnostic,
  webService: createWebBrollService(),
  photoService,
  libraryService,
  styleGuidance:createStyleGuidance(styleService),
  videoReview: createVideoVisualReview(),
  diagnose: runCodexDiagnostic,
  runtimeFactory: async () => {
    const runtime = new CodexAppServer();
    await runtime.start();
    return runtime;
  },
  search: async (term, signal) => {
    const result = await magnificClient().search(term, { signal });
    return { items: result.data.map(normalizeItem).filter(Boolean) };
  },
  download: async (id, directory) => stockDownload(id, directory)
});

async function stockDownload(id, directory, operations = {}) {
  if (downloadBusy) throw new MagnificApiError("DOWNLOAD_BUSY",
    "Дождитесь завершения другого скачивания.", 409);
  downloadBusy = true;
  let ticketRequested = false;
  const progress = downloadProgressScope.getStore();
  const reportProgress = typeof operations.onProgress === "function" ? operations.onProgress : update => {
    if (!progress) return;
    progress.status = "downloading";
    progress.bytesReceived = update.bytesReceived;
    progress.totalBytes = update.totalBytes;
    progress.percent = update.percent;
  };
  try {
    await (operations.prepareOutputDirectory || prepareOutputDirectory)(directory, { verifyWrite: true });
    const client = (operations.magnificClient || magnificClient)();
    const detail = await client.getVideo(id);
    const mp4Option = Array.isArray(detail.options)
      ? detail.options.find(option => option && String(option.container).toLowerCase() === "mp4" &&
        (option.active === true || option.active === 1) &&
        Number.isSafeInteger(Number(option.id)) && Number(option.id) > 0)
      : null;
    aiTicketAttempts += 1;
    ticketRequested = true;
    const ticket = await client.getDownloadTicket(id, mp4Option ? mp4Option.id : undefined);
    return await (operations.downloadVideo || downloadVideo)(ticket, id, directory,
      { onProgress: reportProgress });
  } catch (error) {
    error.ticketRequested = ticketRequested;
    throw error;
  } finally {
    downloadBusy = false;
  }
}

function writeJson(response, status, body) {
  const scope = diagnosticScope.getStore();
  if (scope?.response === response && scope.operation) {
    const item = scope.card && body.plan?.suggestions?.find(value => value.id === scope.card);
    const result = scope.operation === "stock_download" ? item?.download :
      scope.operation === "stock_search" ? item?.search :
      scope.operation === "material_fallback" ? item?.fallback :
      scope.operation === "ae_verify" ? item?.insertion : null;
    const resultStatus = result?.status;
    let outcome = "completed";
    if (status >= 400 || resultStatus === "error") outcome = "error";
    else if (resultStatus === "cancelled" || body.plan?.status === "cancelled") outcome = "cancelled";
    else if (resultStatus === "unknown") outcome = "unknown";
    else if (status === 202 || scope.operation === "speech_start") outcome = "accepted";
    else if (body.reused || (scope.operation === "plan_restore" && body.plan)) outcome = "restored";
    recordDiagnostic(scope.operation, outcome, { code: body.error?.code || result?.error?.code,
      durationMs: Date.now() - scope.startedAt, httpStatus: status,
      count: scope.operation === "stock_search" ? result?.items?.length : undefined });
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "X-Broll-Token, X-Broll-Operation, Content-Type",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(body));
}

function tokenMatches(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return false;
  const candidate = Buffer.from(value, "hex");
  const expected = Buffer.from(SESSION_TOKEN, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function firstHttpsUrl(entries, videoOnly) {
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!entry || typeof entry.url !== "string") continue;
    try {
      const url = new URL(entry.url);
      if (url.protocol !== "https:") continue;
      if (videoOnly && !/\.(mp4|webm|ogv|ogg)$/i.test(url.pathname)) continue;
      return url.toString();
    } catch (_) { /* skip malformed provider URL */ }
  }
  return null;
}

function safeHttpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch (_) { return null; }
}

function durationSeconds(value) {
  if (typeof value !== "string") return null;
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):([0-5]\d)$/.exec(value.trim());
  if (!match || (match[1] && Number(match[2]) > 59)) return null;
  return (match[1] ? Number(match[1]) * 3600 : 0) +
    Number(match[2]) * 60 + Number(match[3]);
}

function previewDimensions(entries, previewUrl) {
  if (!Array.isArray(entries) || !previewUrl) return { width: null, height: null };
  for (const entry of entries) {
    if (!entry || safeHttpsUrl(entry.url) !== previewUrl) continue;
    const width = Number(entry.width);
    const height = Number(entry.height);
    if (Number.isSafeInteger(width) && width > 0 &&
        Number.isSafeInteger(height) && height > 0) return { width, height };
  }
  return { width: null, height: null };
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const previews = raw.previews;
  const previewUrl = firstHttpsUrl(previews, true);
  const previewSize = previewDimensions(previews, previewUrl);
  return {
    id,
    name: typeof raw.name === "string" && raw.name ? raw.name : `Видео ${id}`,
    duration: typeof raw.duration === "string" ? raw.duration : null,
    durationSeconds: durationSeconds(raw.duration),
    previewWidth: previewSize.width,
    previewHeight: previewSize.height,
    quality: typeof raw.quality === "string" ? raw.quality : null,
    premium: raw.premium === true || raw.premium === 1,
    thumbnailUrl: firstHttpsUrl(raw.thumbnails, false) || firstHttpsUrl(previews, false),
    previewUrl,
    sourceUrl: safeHttpsUrl(raw.url)
  };
}

function magnificClient() {
  return createMagnificClient({ apiKey: magnificApiKey });
}

async function loadSavedMagnificKey() {
  if (magnificApiKey) return;
  try { magnificApiKey = await secretStore.load() || ""; }
  catch (_) {
    // Corrupt or inaccessible saved credentials do not prevent speech analysis.
    process.stderr.write("Сохранённый ключ Magnific недоступен. Введите ключ в панели заново.\n");
  }
}

async function saveMagnificKey(rawKey) {
  const key = validateKey(rawKey);
  const operation = keySaveQueue.then(async () => {
    await secretStore.save(key);
    magnificApiKey = key;
  });
  keySaveQueue = operation.catch(() => {});
  await operation;
}

async function readJsonBody(request, maxBytes = 8192) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new MagnificApiError("INVALID_INPUT", "Слишком большой запрос к помощнику.", 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {
    throw new MagnificApiError("INVALID_INPUT", "Ожидается корректный JSON-запрос.", 400);
  }
}

function publicError(error) {
  const status = Number.isInteger(error && error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  const code = error && typeof error.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = error && (error instanceof MagnificApiError || error instanceof DownloadError || error instanceof SpeechError || error instanceof SpeechWorkspaceError ||
    error instanceof MagnificSecretError || error instanceof PinterestError || error instanceof TrendsError ||
    error instanceof ContractError || error instanceof MotionError ||
    error instanceof BrollPlanError || error instanceof BrollContractError || error instanceof WebPlanError || error instanceof PhotoPlanError)
    ? error.message
    : "Непредвиденная ошибка локального помощника.";
  return { code, message, status };
}

function errorResponse(response, error) {
  const detail = publicError(error);
  writeJson(response, detail.status, { ok: false, error: detail });
}

async function handleRequest(request, response, operations = {}) {
  const matchesToken = operations.tokenMatches || tokenMatches;
  // Reject DNS-rebinding hostnames. The panel uses the literal loopback IP.
  if (request.headers.host !== `${HOST}:${PORT}`) {
    writeJson(response, 403, { ok: false, error: { code: "INVALID_HOST", message: "Используйте 127.0.0.1 для локального помощника.", status: 403 } });
    return;
  }
  if (request.method === "OPTIONS") {
    writeJson(response, 200, { ok: true });
    return;
  }
  let url;
  try { url = new URL(request.url, `http://${HOST}:${PORT}`); } catch (_) {
    writeJson(response, 400, { ok: false, error: { code: "INVALID_PATH", message: "Неверный адрес запроса.", status: 400 } });
    return;
  }
  // CEP uses a local/file origin. A public web page must not invoke the
  // command workflow even when it can reach loopback. The session token is
  // still required for every plan endpoint below.
  if ((url.pathname.startsWith("/auto/") || url.pathname.startsWith("/broll/") || url.pathname.startsWith("/speech/") || url.pathname.startsWith("/motion/") ||
       url.pathname.startsWith("/settings/") || url.pathname.startsWith("/codex/") || url.pathname.startsWith("/pinterest/") || url.pathname.startsWith('/library/')) && request.headers.origin &&
      !["null", "file://", `http://${HOST}:${PORT}`].includes(request.headers.origin)) {
    writeJson(response, 403, { ok: false, error: {
      code: "INVALID_ORIGIN", message: "Эта команда доступна только панели After Effects.", status: 403
    } });
    return;
  }
  if (request.method === "GET" && url.pathname === "/health") {
    if (request.headers["x-broll-token"] !== undefined && !matchesToken(request.headers["x-broll-token"])) {
      writeJson(response, 401, { ok: false, error: { code: "INVALID_TOKEN", message: "Введите токен текущего запуска помощника.", status: 401 } });
      return;
    }
    writeJson(response, 200, {
      ok: true,
      mode: "live",
      helperPid: process.pid,
      assemblyScheduler: 1,
      sessionDiscovery: "process-file-v1",
      version: require("./package.json").version,
      keyConfigured: Boolean(magnificApiKey),
      speechInput: "selected-layer-v1",
      speechSpeed: "selected-layer-v1",
      speechRecognition: "local-whisper-turbo-ru-en",
      speechWorkspace: "composition-workspace-v1",
      brollBridge: "plan-search-apply-seam-v2",
      stockDownloadJobs: "background-v1",
      materialPlanning: "unified-materials-1.5",
      autoStudio: "v2",
      chatCommands: "edit-batch-v1",
      dictation: "pcm-180-codex-v1",
      editingProfile: "client-v1",
      editingModel: EDITING_MODEL,
      photoVariants: "four-options-v1",
      photoSearch: "pinterest-browser-v2-portrait",
      pinterestNavigation: "recovery-v3",
      imageSeries: "reference-edits-v1",
      visualStatePlanning: "additive-word-anchors-v1",
      clientMedia: 'trends-library-v1',
      webBroll: "source-png-scene-v1",
      webSourceProtocol: "search-code-host-v1",
      motionGraphics: "native-scene-v2",
      motionKnowledge: "selective-local-v1",
      motionSelfCheck: "native-audit-visual-v1",
      referenceLearning: "selected-frames-v1",
      clientMotionStyles: "versioned-v1",
      aiDownloadsUsed: aiTicketAttempts
    });
    return;
  }
  const references = operations.referenceService || referenceService;
  const referenceVideo = /^\/motion\/learning\/play\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
  if (["GET","HEAD"].includes(request.method) && referenceVideo) {
    try { await references.serve(referenceVideo[1], request, response); }
    catch (error) { if (response.headersSent || response.destroyed || request.aborted) response.destroy(); else errorResponse(response,error); }
    return;
  }
  const speed = operations.speechSpeed || speechSpeed;
  const listenMatch = /^\/speech\/speed\/listen\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
  if (["GET", "HEAD"].includes(request.method) && listenMatch) {
    try { await speed.serve(listenMatch[1], request, response); }
    catch (error) { if (response.headersSent || response.destroyed || request.aborted) response.destroy(); else errorResponse(response, error); }
    return;
  }
  const playMatch = /^\/library\/play\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
  if (['GET', 'HEAD'].includes(request.method) && playMatch) {
    try { await (operations.clientLibrary || libraryService).serve(playMatch[1], request, response); }
    catch (error) { if (response.headersSent || response.destroyed || request.aborted) response.destroy(); else errorResponse(response, error); }
    return;
  }
  if (!matchesToken(request.headers["x-broll-token"])) {
    writeJson(response, 401, { ok: false, error: { code: "INVALID_TOKEN", message: "Введите токен текущего запуска помощника.", status: 401 } });
    return;
  }

  const scope = diagnosticScope.getStore();
  if (scope && journal) {
    scope.operation = classifyRequest(request.method, url.pathname);
    scope.card = /\/suggestions\/(broll_[0-9]{3})(?:\/|$)/.exec(url.pathname)?.[1];
    if (scope.operation) recordDiagnostic(scope.operation, "started");
  }
  try {
    if(request.method==="POST" && url.pathname==="/auto/schedule"){
      const body=await readJsonBody(request,24*1024);
      writeJson(response,200,{ok:true,...require("./assembly-scheduler").scheduler.update(body)});return;
    }
    if(request.method==="POST" && url.pathname==="/auto/learn"){
      const body=await readJsonBody(request,512*1024);
      const result=await require("./auto-studio").learn(body,operations.brollService||brollService);
      writeJson(response,200,{ok:true,...result});return;
    }
    if(request.method==="GET" && url.pathname==="/auto/models"){
      writeJson(response,200,{ok:true,models:await require("./edit-models").catalog()});return;
    }
    if(request.method==="POST" && ["/auto/command","/auto/voice"].includes(url.pathname)){
      const action=url.pathname.slice(6);
      const body=await readJsonBody(request,action==="voice"?require("./dictation-audio").MAX_BASE64+128:512000);
      const result=await require("./auto-studio").handle(action,body);
      writeJson(response,200,{ok:true,...result});return;
    }
    const stylePath = /^\/motion\/styles\/(list|get|create|update|publish|restore|duplicate|archive|remove|clearDraft|receive|report|resolve|import|export)$/.exec(url.pathname);
    if (stylePath && request.method==="POST") {
      const action=stylePath[1], styles=operations.styleService || styleService;
      const body=await readJsonBody(request,action==="import"?2*1024*1024+256:384*1024);
      if (!body || Array.isArray(body) || typeof body!=="object") invalidStyle("Ожидается запрос редактора стиля.");
      let result;
      if (action==="receive") {
        if (!Array.isArray(body.reports) || !body.reports.length || body.reports.length>150 || new Set(body.reports).size!==body.reports.length)
          invalidStyle("Выберите готовые разборы роликов для этого стиля.");
        const analyses=body.reports.map(id=>references.get({id}).analysis);
        result={...styles.receive(body,analyses),montage:require("./client-style-analysis").montageSummary(analyses)};
      } else if (action==="report") {
        const {profile}=styles.get({id:body.id});
        if (!profile.research.some(r=>r.reportId===body.reportId)) invalidStyle("Такого разбора нет у этого стиля.");
        const {analysis}=references.get({id:body.reportId});
        result={name:analysis.name,start:analysis.start,stop:analysis.stop,processed:analysis.frameCount,visual:analysis.visualCount,
          reports:analysis.reports.map(({summary,styleScenes,styleFindings,uncertainties})=>({summary,styleScenes,styleFindings,uncertainties}))};
      } else result=styles[action](body);
      writeJson(response,200,{ok:true,...result});
      return;
    }
    const learning = /^\/motion\/learning\/(open|frame|proxy|analyze|analyzeStyle|checkpoint|progress|cancel|get|list|decision|export|import|reconstruct|compare|discard)$/.exec(url.pathname);
    if (learning && request.method === "POST") {
      const action=learning[1];
      const body=await readJsonBody(request,action==="import"?2*1024*1024+256:256*1024);
      if (!body || Array.isArray(body) || typeof body!=="object") throw new MotionError("REFERENCE_INPUT","Ожидается запрос панели обучения.",400);
      writeJson(response,200,{ok:true,...await references[action](body)});
      return;
    }
    const motionAction = new Map([["/motion/plan", "plan"], ["/motion/idea", "idea"], ["/motion/cancel", "cancel"], ["/motion/frames", "frames"],
      ["/motion/review", "review"], ["/motion/self-check", "selfCheck"], ["/motion/check/close", "closeCheck"],
      ["/motion/frames/discard", "discard"]]).get(url.pathname);
    if (motionAction && request.method === "POST") {
      const body = await readJsonBody(request, motionAction === "plan" ? 512 * 1024 : ["selfCheck","idea"].includes(motionAction) ? 96 * 1024 : 32768);
      const result = await (operations.motionService || motionService)[motionAction](body);
      writeJson(response, 200, { ok: true, ...result });
      return;
    }
    const clientPlans = operations.clientPlans || brollService;
    const clientMatch = /^\/broll\/plans\/([0-9a-f-]{36})\/library\/client$/.exec(url.pathname);
    if (clientMatch && request.method === 'GET') {
      writeJson(response, 200, { ok: true, ...await clientPlans.libraryClients(clientMatch[1]) }); return;
    }
    if (clientMatch && request.method === 'POST') {
      writeJson(response, 200, { ok: true, plan: await clientPlans.setLibraryClient(clientMatch[1], await readJsonBody(request, 4096)) }); return;
    }
    const libraryThumb = /^\/broll\/plans\/([0-9a-f-]{36})\/suggestions\/(broll_[0-9]{3})\/library\/thumb$/.exec(url.pathname);
    if (libraryThumb && request.method === 'GET') {
      writeJson(response, 200, { ok: true, ...await clientPlans.libraryThumb(libraryThumb[1], libraryThumb[2], url.searchParams.get('fileId')) }); return;
    }
    if (request.method === "POST" && url.pathname === "/pinterest/connect") {
      await readJsonBody(request, 1024);
      writeJson(response, 200, { ok: true, ...await (operations.connectPinterest || (() => photoService.connect()))() });
      return;
    }
    if (request.method === "GET" && url.pathname === "/codex/diagnostics") {
      const result = await (operations.diagnoseCodex || runCodexDiagnostic)();
      writeJson(response, 200, { ok: true, diagnostic: publicCodexDiagnostic(result) });
      return;
    }
    if (request.method === "POST" && url.pathname === "/settings/magnific-key") {
      const body = await readJsonBody(request, 8192);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !Object.prototype.hasOwnProperty.call(body, "apiKey")) {
        throw new MagnificSecretError("INVALID_API_KEY", "Введите API-ключ Magnific.", 400);
      }
      await (operations.saveMagnificKey || saveMagnificKey)(body.apiKey);
      writeJson(response, 200, { ok: true, keyConfigured: true });
      return;
    }
    if (request.method === "GET" && url.pathname === "/broll/current") {
      const selection = {
        ...(url.searchParams.has("planningScope") ? { planningScope: url.searchParams.get("planningScope") } : {}),
        ...(url.searchParams.has("projectFile") ? { projectFile: url.searchParams.get("projectFile") } : {}),
        ...(url.searchParams.has("compositionId") ? { compositionId: Number(url.searchParams.get("compositionId")) } : {}),
        ...(url.searchParams.has("layerId") ? { layerId: Number(url.searchParams.get("layerId")) } : {})
      };
      writeJson(response, 200, { ok: true, plan: await brollService.current(selection) });
      return;
    }
    if (request.method === "POST" && url.pathname === "/broll/project-library") {
      const body=await readJsonBody(request,8192);
      writeJson(response,200,{ok:true,...await brollService.projectLibrary(body)});
      return;
    }
    if (request.method === "POST" && url.pathname === "/broll/plans") {
      const body = await readJsonBody(request, 1024 * 1024);
      const result = await brollService.start(body);
      writeJson(response, result.reused ? 200 : 202, { ok: true, ...result });
      return;
    }
    const brollPlanMatch = /^\/broll\/plans\/([0-9a-f-]{36})(?:\/(cancel|approve-all|alignment|blockers|blockers\/reconcile))?$/.exec(url.pathname);
    if (brollPlanMatch) {
      const id = brollPlanMatch[1];
      const action = brollPlanMatch[2];
      if (request.method === "GET" && action === "blockers") {
        writeJson(response, 200, { ok: true, blockers: await brollService.getApplyBlockers(id) });
        return;
      }
      if (request.method === "POST" && action === "blockers/reconcile") {
        const body = await readJsonBody(request, 1024 * 1024);
        writeJson(response, 200, { ok: true, ...await brollService.reconcileApplyBlockers(id, body) });
        return;
      }
      if (request.method === "GET" && !action) {
        writeJson(response, 200, { ok: true, plan: await brollService.get(id) });
        return;
      }
      if (request.method === "GET" && action === "alignment") {
        writeJson(response, 200, { ok: true, alignment: await brollService.getAlignment(id) });
        return;
      }
      if (request.method === "POST" && action === "alignment") {
        const body = await readJsonBody(request, 1024 * 1024);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== 1 || !Object.prototype.hasOwnProperty.call(body, "alignment")) {
          throw new BrollPlanError("INVALID_ALIGNMENT", "Передайте результат синхронизации для выбранного плана.");
        }
        writeJson(response, 200, { ok: true, alignment: await brollService.saveAlignment(id, body.alignment) });
        return;
      }
      if (request.method === "POST" && action === "cancel") {
        writeJson(response, 200, { ok: true, plan: await brollService.cancel(id) });
        return;
      }
      if (request.method === "POST" && action === "approve-all") {
        const result = await brollService.approveAll(id);
        writeJson(response, 200, { ok: true, ...result });
        return;
      }
    }
    const downloadProgressMatch = /^\/broll\/plans\/([0-9a-f-]{36})\/suggestions\/(broll_[0-9]{3})\/download\/progress$/.exec(url.pathname);
    if (request.method === "GET" && downloadProgressMatch) {
      const key = `${downloadProgressMatch[1]}:${downloadProgressMatch[2]}`;
      const progress = await clientPlans.libraryProgress(downloadProgressMatch[1], downloadProgressMatch[2]) || downloadProgressByCard.get(key);
      writeJson(response, 200, { ok: true, progress: progress ? {
        status: progress.status,
        bytesReceived: progress.bytesReceived,
        totalBytes: progress.totalBytes,
        percent: progress.percent,
        ...(progress.error ? { error: progress.error } : {})
      } : { status: "idle", bytesReceived: 0, totalBytes: null, percent: null } });
      return;
    }
    const webAssetMatch = /^\/broll\/plans\/([0-9a-f-]{36})\/suggestions\/(broll_[0-9]{3})\/web\/preview\/(start|target|end)$/.exec(url.pathname);
    if (request.method === "GET" && webAssetMatch) {
      writeJson(response, 200, { ok: true, ...await brollService.webAsset(webAssetMatch[1], webAssetMatch[2], webAssetMatch[3]) });
      return;
    }
    const photoAssetMatch = /^\/broll\/plans\/([0-9a-f-]{36})\/suggestions\/(broll_[0-9]{3})\/photo\/preview$/.exec(url.pathname);
    if (request.method === "GET" && photoAssetMatch) {
      writeJson(response, 200, { ok: true, ...await brollService.photoAsset(photoAssetMatch[1], photoAssetMatch[2], url.searchParams.get("variantId")) });
      return;
    }
    const brollCardMatch = /^\/broll\/plans\/([0-9a-f-]{36})\/suggestions\/(broll_[0-9]{3})(?:\/(fallback|material|search|select|deselect|timing|approve|download|download\/reset|library\/prepare|library\/select|library\/preview|library\/download|photo\/prepare|photo\/select|photo\/download|web\/prepare|web\/stock|web\/motion\/begin|web\/motion\/report|crop\/preview|apply\/begin|apply\/report|remove\/begin|remove\/report|seam\/begin|seam\/report|removed))?$/.exec(url.pathname);
    if (request.method === "POST" && brollCardMatch) {
      const id = brollCardMatch[1];
      const suggestionId = brollCardMatch[2];
      const action = brollCardMatch[3];
      const maxBytes = action === "apply/report" || action === "remove/report" || action === "remove/begin" || action === "seam/report" || action === "web/motion/report" ? 1024 * 1024 : 512 * 1024;
      const body = await readJsonBody(request, maxBytes);
      if (action === 'remove/begin' || action === 'remove/report') {
        const result = action === 'remove/begin' ? await (operations.removePlans || brollService).beginRemove(id, suggestionId, body) : { plan: await (operations.removePlans || brollService).reportRemove(id, suggestionId, body) };
        writeJson(response, 200, { ok: true, ...result }); return;
      }
      if (action === 'library/prepare' || action === 'library/select' || action === 'library/download') {
        const method = action === 'library/prepare' ? 'prepareLibrary' : action === 'library/select' ? 'selectLibrary' : 'downloadLibrary';
        writeJson(response, action === 'library/select' ? 200 : 202, { ok: true, plan: await clientPlans[method](id, suggestionId, body) }); return;
      }
      if (action === 'library/preview') {
        writeJson(response, 200, { ok: true, ...await clientPlans.libraryPreview(id, suggestionId, body) }); return;
      }
      if (action === "fallback") {
        writeJson(response, 200, { ok: true, ...await brollService.fallbackMaterial(id, suggestionId, body) });
        return;
      }
      if (action === "material") {
        writeJson(response, 200, { ok: true, plan: await brollService.switchMaterial(id, suggestionId, body) });
        return;
      }
      if (action === "photo/prepare") {
        writeJson(response, 202, { ok: true, plan: await brollService.preparePhoto(id, suggestionId, body) });
        return;
      }
      if (action === "photo/select") {
        writeJson(response, 200, { ok: true, plan: await brollService.selectPhoto(id, suggestionId, body) });
        return;
      }
      if (action === "photo/download") {
        writeJson(response, 202, { ok: true, plan: await brollService.downloadPhoto(id, suggestionId, body) });
        return;
      }
      if (action === "web/motion/begin") {
        writeJson(response, 200, { ok: true, ...await brollService.beginWebMotion(id, suggestionId, body) });
        return;
      }
      if (action === "web/motion/report") {
        writeJson(response, 200, { ok: true, plan: await brollService.reportWebMotion(id, suggestionId, body) });
        return;
      }
      if (action === "web/stock") {
        writeJson(response, 200, { ok: true, plan: await brollService.useStock(id, suggestionId, body) });
        return;
      }
      if (action === "web/prepare") {
        writeJson(response, 202, { ok: true, plan: await brollService.prepareWeb(id, suggestionId, body) });
        return;
      }
      if (action === "search") {
        writeJson(response, 200, { ok: true, plan: await brollService.searchOne(id, suggestionId, body) });
        return;
      }
      if (action === "select") {
        writeJson(response, 200, { ok: true, plan: await brollService.selectVideo(id, suggestionId, body.videoId) });
        return;
      }
      if (action === "deselect") {
        writeJson(response, 200, { ok: true, plan: await brollService.deselectVideo(id, suggestionId) });
        return;
      }
      if (action === "timing") {
        writeJson(response, 200, { ok: true, plan: await brollService.updateTiming(id, suggestionId, body) });
        return;
      }
      if (action === "approve") {
        writeJson(response, 200, { ok: true, plan: await brollService.approve(id, suggestionId, body.approved === true, body.warningAccepted === true) });
        return;
      }
      if (action === "download/reset") {
        const stock = operations.stockPlans || brollService;
        writeJson(response, 200, { ok: true, plan: await stock.resetStockDownload(id, suggestionId, body) });
        return;
      }
      if (action === "download") {
        const key = `${id}:${suggestionId}`;
        const stock = operations.stockPlans || brollService;
        const background = body.background === true;
        const active = downloadProgressByCard.get(key);
        if (active && (active.status === "preparing" || active.status === "downloading")) {
          if (background) { writeJson(response, 202, { ok: true, accepted: true }); return; }
          throw new BrollPlanError("TASK_BUSY", "Скачивание этого видео уже выполняется.", 409);
        }
        const progress = { status: "preparing", bytesReceived: 0, totalBytes: null, percent: null };
        downloadProgressByCard.set(key, progress);
        for (const [oldKey, old] of downloadProgressByCard) {
          if (downloadProgressByCard.size <= 64) break;
          if (!["preparing", "downloading"].includes(old.status)) downloadProgressByCard.delete(oldKey);
        }
        const job = Promise.resolve().then(async () => {
          const result = await downloadProgressScope.run(progress, () => stock.downloadOne(id, suggestionId, body));
          const item = result.plan && result.plan.suggestions &&
            result.plan.suggestions.find(entry => entry.id === suggestionId);
          progress.status = item?.download?.status === "downloaded" ? "completed" :
            item?.download?.status === "unknown" ? "unknown" : "error";
          if (progress.status !== "completed") {
            progress.error = item?.download?.error || {
              code: progress.status === "unknown" ? "DOWNLOAD_OUTCOME_UNKNOWN" : "DOWNLOAD_FAILED",
              message: "Helper не получил подтверждение скачивания. Проверьте папку B-roll и состояние карточки."
            };
          }
          return result;
        }).catch(error => {
          progress.status = "error";
          progress.error = publicError(error);
          throw error;
        });
        if (background) {
          writeJson(response, 202, { ok: true, accepted: true });
          const started = Date.now();
          void job.then(() => recordDiagnostic("stock_download", progress.status,
            { code: progress.error?.code, durationMs: Date.now() - started }),
          () => recordDiagnostic("stock_download", "error", { code: progress.error?.code, durationMs: Date.now() - started }));
        } else {
          writeJson(response, 200, { ok: true, ...await job });
        }
        return;
      }
      if (action === "crop/preview") {
        const result = await brollService.previewCrop(id, suggestionId, body);
        writeJson(response, 200, { ok: true, ...result });
        return;
      }
      if (action === "apply/begin") {
        const result = await brollService.beginApply(id, suggestionId, body);
        writeJson(response, 200, { ok: true, ...result });
        return;
      }
      if (action === "apply/report") {
        writeJson(response, 200, { ok: true, plan: await brollService.reportApply(id, suggestionId, body) });
        return;
      }
      if (action === "seam/begin") {
        const result = await brollService.beginSeamRepair(id, suggestionId, body);
        writeJson(response, 200, { ok: true, ...result });
        return;
      }
      if (action === "seam/report") {
        writeJson(response, 200, { ok: true, plan: await brollService.reportSeamRepair(id, suggestionId, body) });
        return;
      }
      if (action === "removed") {
        writeJson(response, 200, { ok: true, plan: await brollService.markRemoved(id, suggestionId, body.observation) });
        return;
      }
    }

    if (request.method === "POST" && url.pathname === "/speech/speed/prepare") {
      writeJson(response, 200, { ok: true, ...await speed.prepare(await readJsonBody(request, 32768)) });
      return;
    }
    if (request.method === "POST" && url.pathname === "/speech/speed/publish") {
      const { id } = await readJsonBody(request, 2048);
      writeJson(response, 200, { ok: true, ...await speed.publish(id) });
      return;
    }
    if (request.method === "DELETE" && url.pathname === "/speech/speed/preview") {
      const { id } = await readJsonBody(request, 2048);
      await speed.discard(id);
      writeJson(response, 200, { ok: true });
      return;
    }
    if ((request.method === "POST" && ["/speech/workspace/read", "/speech/workspace/save"].includes(url.pathname)) ||
        (request.method === "DELETE" && url.pathname === "/speech/workspace")) {
      const body = await readJsonBody(request, 2 * 1024 * 1024);
      const speech = operations.speechService || speechService;
      const result = request.method === "DELETE" ? await speech.removeWorkspace(body)
        : url.pathname.endsWith("/read") ? await speech.readWorkspace(body) : await speech.saveWorkspace(body);
      writeJson(response, 200, { ok: true, ...result });
      return;
    }

    if (request.method === "POST" && url.pathname === "/speech/start") {
      const body = await readJsonBody(request, 512 * 1024);
      const job = await speechService.start(body);
      writeJson(response, 200, { ok: true, ...job });
      return;
    }

    const speechJobMatch = /^\/speech\/jobs\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (request.method === "GET" && speechJobMatch) {
      const job = await speechService.getJob(speechJobMatch[1]);
      writeJson(response, 200, { ok: true, ...job });
      return;
    }

    if (request.method === "POST" && url.pathname === "/speech/import") {
      const body = await readJsonBody(request, 2 * 1024 * 1024);
      writeJson(response, 200, { ok: true, ...speechService.importResult(body) });
      return;
    }

    if (request.method === "POST" && url.pathname === "/speech/save") {
      const body = await readJsonBody(request, 1024 * 1024);
      const saved = await speechService.save(body);
      writeJson(response, 200, { ok: true, ...saved });
      return;
    }

    writeJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Маршрут локального помощника не найден.", status: 404 } });
  } catch (error) {
    errorResponse(response, error);
  }
}

if (require.main === module) {
  try { journal = createDailyLog({ localAppData: process.env.LOCALAPPDATA, source: "helper", version: require("./package.json").version }); }
  catch (_) { /* The journal is optional for normal work. */ }
  recordDiagnostic("helper_start", "started");
  if (process.argv.some(arg => arg.startsWith("--"))) {
    process.stderr.write("Неизвестный параметр запуска помощника.\n");
    process.exit(2);
  }
  const server = http.createServer((request, response) => {
    const suppliedId = request.headers["x-broll-operation"];
    diagnosticScope.run({ id: validId(suppliedId) ? suppliedId : operationId(), startedAt: Date.now(), response },
      () => handleRequest(request, response).catch(error => errorResponse(response, error)));
  });
  server.on("error", error => {
    recordDiagnostic("helper_start", "error", { code: error.code });
    process.stderr.write(`Не удалось запустить помощник на ${HOST}:${PORT}: ${error.message}\n`);
    process.exitCode = 1;
  });
  let stopping = false;
  let sessionTimer = null;
  let sessionRefresh = null;
  let sessionWarning = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    if (sessionTimer) clearInterval(sessionTimer);
    server.close(async () => {
      await photoService.close().catch(() => {});
      if (sessionRefresh) await sessionRefresh;
      await sessionStore.removeIfMine().catch(() => {});
      process.exit(0);
    });
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  loadSavedMagnificKey().then(() => {
    server.listen(PORT, HOST, async () => {
      try { await sessionStore.write(); }
      catch (_) {
        recordDiagnostic("helper_start", "error", { code: "SESSION_FILE_UNREADABLE" });
        process.stderr.write("Не удалось создать защищённую локальную сессию помощника.\n");
        server.close();
        process.exitCode = 1;
        return;
      }
      // Start only after successful listen/write: a losing launch must never
      // overwrite the session of the process which owns this port.
      sessionTimer = setInterval(() => {
        if (stopping || !server.listening || sessionRefresh) return;
        sessionRefresh = sessionStore.ensure().then(() => { sessionWarning = false; }).catch(() => {
          if (!sessionWarning) process.stderr.write("Не удалось восстановить файл сеанса Helper. Проверьте доступ к локальной папке приложения.\n");
          sessionWarning = true;
        }).finally(() => { sessionRefresh = null; });
      }, 2000);
      sessionTimer.unref();
      recordDiagnostic("helper_start", "completed");
      process.stdout.write("AI B-Roll Assistant helper: Magnific API\n");
      process.stdout.write(`Адрес: http://${HOST}:${PORT}\n`);
      process.stdout.write(`Токен панели: ${SESSION_TOKEN}\n`);
      process.stdout.write("Codex: LIVE — модель вызывается только кнопкой панели после проверки изоляции и входа ChatGPT\n");
      if (!magnificApiKey) {
        process.stdout.write("Ключ Magnific не задан. Введите его в панели для поиска и скачивания.\n");
      }
      process.stdout.write("Оставьте это окно открытым на время работы панели. Ctrl+C останавливает помощник.\n");
    });
  }).catch(() => {
    recordDiagnostic("helper_start", "error", { code: "INTERNAL_ERROR" });
    process.stderr.write("Не удалось подготовить локальный помощник.\n");
    process.exitCode = 1;
  });
}

module.exports = { handleRequest, normalizeItem, tokenMatches, stockDownload };
