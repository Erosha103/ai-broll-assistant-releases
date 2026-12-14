"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { addReadableScroll } = require("./web-motion");
const { renderManifestPreviews } = require("./web-preview");
const { publicUrl } = require("./web-network-guard");
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
class WebPlanError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
function failure(code, message, status = 409) { return new WebPlanError(code, message, status); }
const SOURCE_HISTORY_LIMIT = 100;
function sourceHistoryUrl(value) {
  if (typeof value !== "string" || value.length > 3000) return null;
  try {
    const url = publicUrl(value); url.hash = "";
    for (const key of [...url.searchParams.keys()]) if (/^(utm_.+|trk|fbclid|gclid|token|access_token|api[_-]?key|auth|authorization|password|secret|signature|sig|session|sessionid|jwt|code|x-amz-.+)$/i.test(key)) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.href.replace(/\/$/, "");
  } catch (_) { return null; }
}
function knownSourceUrls(web) {
  if (!web || typeof web !== "object") return [];
  return [web.manifest?.source?.url, web.snapshot?.url, web.sourceResearch?.url,
    ...(Array.isArray(web.lastSourceBatch) ? web.lastSourceBatch : []),
    ...(Array.isArray(web.sourceResearch?.candidates) ? web.sourceResearch.candidates.map(item => item?.url) : []),
    ...(Array.isArray(web.sourceAttempts) ? web.sourceAttempts.flatMap(item => [item?.url, item?.finalUrl]) : [])];
}
function sourceHistory(previous) {
  const stored = previous?.searchHistory;
  const values = [...(Array.isArray(stored?.urls) ? stored.urls : []),
    ...knownSourceUrls(previous), ...knownSourceUrls(previous?.lastSourceSearch)];
  const urls = [...new Set(values.map(sourceHistoryUrl).filter(Boolean))];
  return { version: 1, urls: urls.slice(0, SOURCE_HISTORY_LIMIT),
    complete: stored?.complete !== false && urls.length <= SOURCE_HISTORY_LIMIT };
}
function isWeb(item) { return item && item.materialType === "web"; }
function prepared(item) { return isWeb(item) && item.web && item.web.status === "ready" && item.web.manifest; }
function canApproveWeb(item, warningAccepted = false) {
  const m = prepared(item);
  if (!m || m.approvable !== true) throw failure("WEB_NOT_APPROVABLE", "Сначала подготовьте доступный источник и проверьте его содержание.");
  if (m.requiresWarningConfirmation && warningAccepted !== true)
    throw failure("WEB_PARTIAL_CONFIRMATION", "Источник подтверждает утверждение лишь частично. Прочитайте пояснение и подтвердите это отдельно.");
  if (m.startFrame !== item.startFrame || m.endFrame !== item.endFrame)
    throw failure("WEB_TIMING_CHANGED", "Тайминг изменён. Пересоберите предпросмотр перед одобрением.");
  return m;
}
async function verifyWebAsset(manifest, projectFile) {
  if (!manifest || !manifest.asset || !path.isAbsolute(manifest.asset.path || "")) throw failure("WEB_ASSET_MISSING", "Не найден PNG web-сцены.");
  const manifestData = { ...manifest }; delete manifestData.fingerprint;
  if (hash(JSON.stringify(manifestData)) !== manifest.fingerprint)
    throw failure("WEB_MANIFEST_CHANGED", "Параметры web-сцены изменены вне подготовки. Повторно проверьте и одобрите сцену.");
  const root = path.resolve(path.dirname(projectFile), "B-roll", "web");
  const file = path.resolve(manifest.asset.path), relative = path.relative(root, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || path.extname(file).toLowerCase() !== ".png")
    throw failure("WEB_ASSET_OUTSIDE_PROJECT", "PNG web-сцены находится вне папки материалов проекта.");
  let current = root;
  for (const part of ["", ...relative.split(path.sep)]) {
    current = part ? path.join(current, part) : current;
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw failure("WEB_ASSET_LINK", "Web-материал не должен быть символической ссылкой.");
  }
  const actualRoot = await fs.realpath(root), actualFile = await fs.realpath(file);
  if (path.relative(actualRoot, actualFile).startsWith("..")) throw failure("WEB_ASSET_OUTSIDE_PROJECT", "Web-материал вышел за папку проекта.");
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size < 57 || stat.size > 32 * 1024 * 1024) throw failure("WEB_ASSET_INVALID", "Размер PNG web-сцены недопустим.");
  const bytes = await fs.readFile(file);
  if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a" || hash(bytes) !== manifest.asset.sha256 ||
      bytes.readUInt32BE(16) !== manifest.asset.width || bytes.readUInt32BE(20) !== manifest.asset.height)
    throw failure("WEB_ASSET_CHANGED", "PNG изменён или повреждён. Подготовьте и одобрите web-сцену снова.");
  return true;
}

// Shares the current plan store, task guards and execution ledger. There is no
// independent server or alternate command path for web scenes.
function createWebPlanOperations({ service, ensureLoaded, getPlan, card, persist, view,
  assertReady, assertCardIdle, assertNoUnresolvedInsertion, assertFresh, saveRecoveredState,
  assertPlacementReady, assertNonoverlap, buildContextSnapshot, samePlanTarget, provenApplyRejection, onlyManualVisualsChanged, assertApplySlot,
  busyCards, backgroundWebCards, hasBlockingCardWork, hasActiveApply,
  liveAbort, safeMessage, now = Date.now, renderPreviews = renderManifestPreviews, recordDiagnostic = () => {} }) {
  const jobs = new Map();
  async function prepare(id, suggestionId, options = {}) {
    await ensureLoaded();
    const plan = getPlan(id), item = card(plan, suggestionId);
    assertReady(plan); assertCardIdle(plan, item);
    if (!isWeb(item) || !service) throw failure("WEB_UNAVAILABLE", "Подготовка web-сцены недоступна.");
    if (options.confirmed !== true) throw failure("WEB_CONFIRM_REQUIRED", "Подтвердите открытие публичного сайта и передачу текста/снимка в Codex.");
    if (item.insertion.command) throw failure("WEB_ALREADY_APPLIED", "Сцена уже применялась. Изменяйте её в AE; автоматическая замена отключена.");
    if (hasActiveApply() || (options.decisionOverride ? hasBlockingCardWork() : busyCards.size))
      throw failure("TASK_BUSY", "Дождитесь текущей подготовки материала или изменения AE.");
    const freshness = assertFresh(plan, options.aeContext, options.alignment || plan.alignment, { allowManualVisuals: true });
    if (freshness.recovered) saveRecoveredState(plan, freshness.current, freshness.removedIds);
    if (item.web && item.web.manifest && options.replaceConfirmed !== true)
      throw failure("WEB_REPLACE_CONFIRM_REQUIRED", "Новый захват заменит предпросмотр и отменит одобрение. Подтвердите замену.");
    if (options.url !== undefined && (typeof options.url !== "string" || options.url.length > 2048)) throw failure("WEB_URL", "Некорректный адрес источника.");
    const key = id + ":" + suggestionId, controller = new AbortController();
    const previous = item.web || null;
    const previousDecision = item.decision;
    const override = options.decisionOverride;
    const findOtherSources = options.findOtherSources === true;
    if (findOtherSources && override) throw failure("WEB_SOURCE_MODE", "Поиск других источников нельзя совмещать с изменением оформления.");
    // Exclusions come only from the saved card, never arbitrary HTTP input.
    const lastBatch = previous && (previous.lastSourceBatch || (previous.sourceResearch?.candidates || []).map(s => s.url)) || [];
    let history = sourceHistory(previous);
    const automaticSources = !override && (findOtherSources || !options.url);
    if (automaticSources && (!history.complete || history.urls.length >= SOURCE_HISTORY_LIMIT))
      throw failure("WEB_SOURCE_HISTORY_LIMIT", "Для этой карточки уже сохранено 100 источников. Новый автоматический поиск остановлен; укажите источник вручную или выберите другой тип материала.");
    const excludedUrls = findOtherSources ? history.urls.slice() : [];
    let attemptedBatch = [...new Set(lastBatch.map(sourceHistoryUrl).filter(Boolean))].slice(0, 5);
    const preserveReady = previous?.status === "ready" && previous.manifest &&
      previous.manifest.startFrame === item.startFrame && previous.manifest.endFrame === item.endFrame &&
      previous.manifest.alignmentFingerprint === plan.snapshot.alignmentFingerprint &&
      previous.manifest.compositionId === plan.snapshot.target.compositionId &&
      previous.manifest.commandId === item.insertion.commandId;
    if (override && (!previous || !previous.snapshot)) throw failure("WEB_NO_SNAPSHOT", "Нет снимка для ручной корректировки.");
    // Only this stored, asset-verified material may be reused. Never forward
    // an arbitrary previousWeb received in an HTTP body.
    let previousWeb;
    // Durable status is written before starting any external operation.
    item.web = { ...previous, searchHistory: history, sourceSearchExhausted: false,
      status: "preparing", stage: "Подготовка публичного источника", error: null };
    item.decision = "pending";
    busyCards.add(key); backgroundWebCards.add(key); liveAbort.set(key, controller);
    try {
      if (preserveReady) await verifyWebAsset(previous.manifest, plan.snapshot.target.projectFile);
      if (override && previous.manifest) {
        await verifyWebAsset(previous.manifest, plan.snapshot.target.projectFile);
        previousWeb = structuredClone(previous);
      }
      await persist(plan);
    } catch (e) {
      busyCards.delete(key); backgroundWebCards.delete(key); liveAbort.delete(key);
      item.web = previous; item.decision = previousDecision;
      throw e;
    }
    let historyWrites = Promise.resolve(), historyFailure = null, currentJobId = null;
    const rememberSources = (urls, force = false) => {
      const known = new Set(history.urls);
      for (const value of urls) { const url = sourceHistoryUrl(value); if (url) known.add(url); }
      const all = [...known], overflow = all.length > SOURCE_HISTORY_LIMIT;
      const changed = all.length !== history.urls.length || overflow;
      history = { version: 1, urls: all.slice(0, SOURCE_HISTORY_LIMIT), complete: history.complete && !overflow };
      item.web.searchHistory = history;
      if (!changed && !force) return historyWrites.then(() => { if (historyFailure) throw historyFailure; });
      const write = historyWrites.then(async () => {
        if (historyFailure) throw historyFailure;
        try { await persist(plan); }
        catch (_) { throw failure("WEB_HISTORY_SAVE_FAILED", "Не удалось сохранить историю источников. Подготовка остановлена; повторный поиск автоматически не запускается."); }
        if (overflow && automaticSources) throw failure("WEB_SOURCE_HISTORY_LIMIT", "Достигнут предел истории источников. Автоматический поиск остановлен; укажите URL вручную или выберите другой материал.");
      });
      // Keep an observed rejection even for an older provider which forgets to
      // await the callback. Modern preparation awaits it before opening a page.
      historyWrites = write.catch(error => { historyFailure = error; });
      return write;
    };
    const work = async () => {
      const startedAt = now();
      let previousStage;
      try {
        if (!findOtherSources && options.url) await rememberSources([options.url]);
        const wordAnchors = (plan.alignment.words || []).filter(w => w.start >= item.startSeconds && w.start < item.endSeconds)
          .map(w => ({ wordIndex: w.index, text: w.text, startSeconds: w.start, endSeconds: w.end }));
        const result = await service.prepare({
          url: findOtherSources ? null : options.url || null, sourceQuery: item.sourceQuery || item.visualDescription,
          excludedUrls,
          onSourceCandidates: urls => {
            attemptedBatch = [...new Set((Array.isArray(urls) ? urls : []).map(sourceHistoryUrl).filter(Boolean))].slice(0, 5);
            item.web.lastSourceBatch = attemptedBatch;
            return rememberSources(attemptedBatch, true);
          },
          onSourceAttempt: attempt => rememberSources([attempt?.url, attempt?.finalUrl]),
          projectFile: plan.snapshot.target.projectFile,
          composition: { ...plan.snapshot.composition, id: plan.snapshot.target.compositionId },
          suggestion: { ...item, commandId: item.insertion.commandId },
          alignmentFingerprint: plan.snapshot.alignmentFingerprint,
          model: plan.model, effort: plan.effort,
          segments: plan.snapshot.segments.filter(s => item.segmentIds.includes(s.segmentId)), wordAnchors,
          signal: controller.signal, decisionOverride: override,
          previousWeb,
          presentation: options.presentation === undefined && previous ? previous.presentation : options.presentation,
          expectedSnapshotId: override ? previous.snapshot.snapshotId : undefined,
          onProgress: update => {
            if (/^[a-f0-9-]{36}$/i.test(update?.jobId || "") && currentJobId !== update.jobId) {
              currentJobId = update.jobId; item.web.jobId = currentJobId;
              void rememberSources([], true).catch(() => {});
            }
            const stage = typeof update === "string" ? update : update && update.status;
            if (stage !== previousStage) {
              previousStage = stage;
              recordDiagnostic("web_prepare", "stage", { stage });
            }
            const labels = { preparing_source: "Подготовка источника", searching_source: "Codex ищет первоисточник",
              capturing_page: "Открытие и измерение страницы", waiting_codex: "Codex проверяет текст и кадры",
              validating_scene: "Проверка решения", preparing_assets: "Подготовка PNG и контрольных кадров",
              ready: "Предпросмотр готов", skipped: "Источник не подходит", error: "Ошибка подготовки" };
            item.web.stage = (update && update.candidateCount > 1 ? "Источник " + update.candidateIndex + " из " + update.candidateCount + " · " : "") +
              (labels[stage] || "Подготовка web-сцены");
          }
        });
        await rememberSources(knownSourceUrls(result));
        await historyWrites; if (historyFailure) throw historyFailure;
        if (controller.signal.aborted) throw failure("WEB_CANCELLED", "Подготовка отменена. Композиция не изменена.");
        if (result.manifest) await verifyWebAsset(result.manifest, plan.snapshot.target.projectFile);
        const { geometry, asset, ...durable } = result;
        if (preserveReady && !result.manifest) {
          item.web = { ...previous, status: "ready", error: null, stage: "Прежняя сцена сохранена",
            lastSourceBatch: attemptedBatch, searchHistory: history, jobId: currentJobId || result.jobId || previous.jobId,
            sourceSearchExhausted: result.sourceSearchExhausted === true,
            lastSourceSearch: durable,
            sourceSearchNotice: "Новая подборка не дала подходящей сцены. Прежний предпросмотр сохранён. " + (result.decision?.evidenceExplanation || "Укажите источник вручную.") };
        } else item.web = { ...durable, lastSourceBatch: attemptedBatch, searchHistory: history,
          jobId: currentJobId || result.jobId || null,
          originalDecision: override ? previous.originalDecision || previous.decision : result.decision,
          originalPresentation: override ? previous.originalPresentation || previous.presentation : result.presentation,
          status: result.manifest ? "ready" : "skipped", stage: "Подготовка завершена", error: null };
        plan.manualChanges += 1;
      } catch (error) {
        try { await rememberSources(knownSourceUrls({ sourceAttempts: error.sourceAttempts, sourceResearch: error.sourceResearch })); } catch (_) {}
        await historyWrites;
        if (historyFailure) error = historyFailure;
        const cancelled = controller.signal.aborted && !historyFailure;
        item.web = { ...previous, lastSourceBatch: attemptedBatch, searchHistory: history, jobId: currentJobId || previous?.jobId || null,
          sourceSearchExhausted: !controller.signal.aborted && error.sourceSearchExhausted === true &&
            ["WEB_SOURCES_EXHAUSTED", "WEB_SOURCE_NOT_FOUND", "WEB_OTHER_SOURCES_NOT_FOUND"].includes(error.code),
          status: preserveReady ? "ready" : cancelled ? "cancelled" : "error",
          sourceSearchNotice: preserveReady ? "Новая подборка остановлена. Прежний предпросмотр сохранён; можно заново одобрить его или указать URL вручную." : undefined,
          stage: "Подготовка остановлена", error: cancelled ? null :
            { code: error.code || "WEB_PREPARE_FAILED", message: safeMessage(error, "Не удалось подготовить web-сцену.") } };
        // A preserved previous asset is inspectable, but never silently approved.
      } finally {
        busyCards.delete(key); backgroundWebCards.delete(key); liveAbort.delete(key); jobs.delete(key);
        await persist(plan);
        recordDiagnostic("web_prepare", controller.signal.aborted && !item.web.error ? "cancelled" :
          item.web.error ? "error" : "completed", { code: item.web.error?.code, durationMs: now() - startedAt });
      }
    };
    const task = new Promise(resolve => setImmediate(resolve)).then(work);
    jobs.set(key, task);
    task.catch(() => {
      item.web.status = "error"; item.web.error = { code: "WEB_STATE_UNSAVED", message: "Не удалось сохранить состояние web-сцены. Автоматического повтора не будет." };
      recordDiagnostic("web_prepare", "error", { code: item.web.error.code });
    });
    return view(plan);
  }
  async function approve(plan, item, warningAccepted) {
    const manifest = canApproveWeb(item, warningAccepted);
    await verifyWebAsset(manifest, plan.snapshot.target.projectFile);
    assertNonoverlap(plan, item, item.startFrame, item.endFrame);
    item.web.approvedFingerprint = manifest.fingerprint;
    item.web.warningAccepted = warningAccepted === true;
    if (item.web.error) {
      item.web.lastSourceError = item.web.error;
      item.web.error = null;
      item.web.sourceSearchNotice = "Одобрен сохранённый предпросмотр. Предыдущая попытка обновления не изменила эту сцену.";
    }
    item.web.stage = "Сцена одобрена";
    item.decision = "approved";
  }
  async function begin(id, suggestionId, { aeContext, alignment, retryConfirmed, retryObservation } = {}) {
    const plan = getPlan(id), item = card(plan, suggestionId);
    const retrying = !!item.insertion.command && retryConfirmed === true;
    if (item.insertion.command && !retrying) return { plan: view(plan), command: item.insertion.command, alreadyStarted: true };
    if (retrying) {
      const insertion = item.insertion, report = insertion.report, observed = report && report.actual && report.actual.observation;
      if (insertion.status !== "error" || !report || report.status !== "error" ||
          report.commandId !== insertion.commandId || !observed || observed.status !== "absent" ||
          observed.commandId !== insertion.commandId ||
          (report.actual.otherInspectedStateUnchanged !== true && report.actual.rejectedBeforeMutation !== true) ||
          !retryObservation || retryObservation.status !== "absent" || retryObservation.commandId !== insertion.commandId ||
          (retryObservation.layerId !== undefined && retryObservation.layerId !== null)) {
        throw failure("WEB_RETRY_UNSAFE", "Повтор разрешён только после подтверждённого отката и нового чтения AE: web-сцена должна отсутствовать, другие слои — оставаться без изменений.");
      }
    }
    assertReady(plan); assertCardIdle(plan, item); assertNoUnresolvedInsertion(plan, item);
    assertApplySlot(plan);
    const key = id + ":" + suggestionId;
    busyCards.add(key);
    try {
    const manifest = canApproveWeb(item, item.web && item.web.warningAccepted);
    if (item.decision !== "approved" || item.web.approvedFingerprint !== manifest.fingerprint)
      throw failure("WEB_APPROVAL_STALE", "Подтвердите текущую версию web-сцены перед вставкой.");
    if (manifest.alignmentFingerprint !== plan.snapshot.alignmentFingerprint ||
        manifest.compositionId !== plan.snapshot.target.compositionId ||
        manifest.commandId !== item.insertion.commandId ||
        manifest.frameDuration !== plan.snapshot.composition.frameDuration)
      throw failure("WEB_CONTEXT_CHANGED", "Web-сцена относится к другому состоянию синхронизации или композиции.");
    await verifyWebAsset(manifest, plan.snapshot.target.projectFile);
    const fresh = assertFresh(plan, aeContext, alignment || plan.alignment, { allowManualVisuals: true }), current = fresh.current;
    assertPlacementReady(current);
    if (retrying) {
      const previous = item.insertion, command = previous.command, withoutIndex = l => { const copy = { ...l }; delete copy.index; return copy; };
      if (!previous.before || !Array.isArray(previous.before.layers) || !Array.isArray(previous.before.markers) ||
          command.commandId !== item.insertion.commandId || command.type !== "web_scene" ||
          command.targetCompId !== plan.snapshot.target.compositionId ||
          command.targetProjectFile !== plan.snapshot.target.projectFile || command.targetLayerId !== plan.snapshot.target.layerId ||
          command.startFrame !== item.startFrame || command.endFrame !== item.endFrame ||
          !command.manifest || command.manifest.fingerprint !== manifest.fingerprint ||
          (previous.report.actual.rejectedBeforeMutation !== true &&
            (command.expectedStateToken !== current.stateToken ||
            JSON.stringify(previous.before.layers.map(withoutIndex)) !== JSON.stringify(current.layers.map(withoutIndex)) ||
            JSON.stringify(previous.before.markers) !== JSON.stringify(current.markers)))) {
        throw failure("WEB_RETRY_CONTEXT_CHANGED", "После неудачной вставки композиция или одобренная web-сцена изменилась. Повтор остановлен; проверьте состояние AE.");
      }
    }
    if (fresh.recovered) saveRecoveredState(plan, current, fresh.removedIds);
    assertNonoverlap(plan, item, item.startFrame, item.endFrame);
    const command = { type: "web_scene", commandId: item.insertion.commandId,
      targetCompId: plan.snapshot.target.compositionId, targetProjectFile: plan.snapshot.target.projectFile,
      targetLayerId: plan.snapshot.target.layerId, expectedStateToken: current.stateToken,
      startFrame: item.startFrame, endFrame: item.endFrame, manifest };
    if (retrying) command.attemptId = crypto.randomUUID();
    const previous = item.insertion;
    const failedAttempts = retrying ? (Array.isArray(previous.failedAttempts) ? previous.failedAttempts : []).concat({
      startedAt: previous.startedAt, report: previous.report, error: previous.error
    }).slice(-3) : previous.failedAttempts;
    item.insertion = { ...previous, status: "applying", command, startedAt: new Date(now()).toISOString(),
      report: null, error: null, ...(retrying ? { failedAttempts } : {}),
      before: motionState(current) };
    try { await persist(plan); } catch (error) { item.insertion = previous; throw error; }
    return { plan: view(plan), command, alreadyStarted: false };
    } finally { busyCards.delete(key); }
  }
  async function report(id, suggestionId, { observation, aeContextAfter, alignment, error, attemptId } = {}) {
    const plan = getPlan(id), item = card(plan, suggestionId), insertion = item.insertion;
    if (item.motionUpdate && ["applying", "unknown"].includes(item.motionUpdate.status))
      throw failure("WEB_MOTION_RESULT_PENDING", "Сначала проверьте результат обновления движения web-сцены.");
    if (!insertion.command) throw failure("WEB_NOT_STARTED", "Вставка web-сцены не начиналась.");
    if (insertion.command.attemptId && attemptId !== insertion.command.attemptId)
      throw failure("WEB_STALE_ATTEMPT", "Отчёт относится к прежней попытке. Текущее состояние вставки не изменено.");
    if (insertion.report && insertion.status !== "unknown") return view(plan);
    const expected = insertion.command;
    const rejected = provenApplyRejection(plan, insertion, aeContextAfter, observation, error);
    let actual = null;
    try {
      const current = buildContextSnapshot({ aeContext: aeContextAfter, alignment: alignment || plan.alignment, jobId: id });
      if (!samePlanTarget(plan, current)) throw failure("STALE_PLAN", "После вставки прочитана другая композиция или изменён исходный слой.");
      const layer = observation && current.layers.find(l => l.id === observation.layerId);
      const withoutIndex = l => { const c = { ...l }; delete c.index; return c; };
      const afterOther = current.layers.filter(l => !layer || l.id !== layer.id);
      const unchanged = (!insertion.before.composition || JSON.stringify(insertion.before.composition) === JSON.stringify(current.composition)) &&
        JSON.stringify(insertion.before.layers.map(withoutIndex)) ===
        JSON.stringify(afterOther.map(withoutIndex)) &&
        JSON.stringify(insertion.before.markers) === JSON.stringify(current.markers);
      const manualEdits = !unchanged && insertion.before.composition && insertion.before.selectedLayer &&
        onlyManualVisualsChanged(plan, insertion.before, { ...current, layers: afterOther.map((entry, index) => ({ ...entry, index: index + 1 })) });
      const checks = observation && observation.checked;
      const present = observation && observation.status === "present" && observation.commandId === expected.commandId && layer &&
        layer.enabled && layer.index < current.selectedLayer.index && (!layer.hasAudio || !layer.audioEnabled) &&
        observation.startFrame === expected.startFrame && observation.endFrame === expected.endFrame &&
        checks && ["source", "timing", "placement", "motionKeys", "highlights"].every(k => checks[k] === true) &&
        Math.abs(layer.inPoint - expected.startFrame * current.composition.frameDuration) < 0.001 &&
        Math.abs(layer.outPoint - expected.endFrame * current.composition.frameDuration) < 0.001;
      actual = { layer: layer || null, observation, onlyExpectedLayerAdded: !!(present && unchanged),
        otherInspectedStateUnchanged: unchanged, visualVerified: false,
        ...(present && manualEdits ? { concurrentManualVisuals: true } : {}), ...(rejected ? { rejectedBeforeMutation: true } : {}) };
      if (present && (unchanged || manualEdits)) {
        insertion.status = "inserted"; insertion.error = null;
        plan.expectedStateToken = current.stateToken;
        plan.expectedAeState = { composition: current.composition, selectedLayer: current.selectedLayer,
          layers: current.layers, markers: current.markers };
      } else {
        insertion.status = observation && observation.status === "absent" && (unchanged || rejected) ? "error" : "unknown";
        insertion.error = { code: "WEB_AE_UNVERIFIED", message: "Не удалось однозначно проверить структуру web-сцены. Повторная вставка заблокирована до чтения AE." };
      }
    } catch (e) {
      insertion.status = rejected ? "error" : "unknown";
      if (rejected) actual = { layer: null, observation, onlyExpectedLayerAdded: false,
        otherInspectedStateUnchanged: false, rejectedBeforeMutation: true, visualVerified: false };
      insertion.error = { code: e.code || "WEB_READ_FAILED", message: safeMessage(e, "Не удалось проверить web-сцену.") };
    }
    if (rejected && !error) error = insertion.report.error;
    if (error && insertion.status !== "inserted") insertion.error = { code: error.code || "WEB_AE_ERROR", message: safeMessage(error, "Ошибка создания web-сцены.") };
    insertion.report = { planId: id, suggestionId, commandId: expected.commandId, status: insertion.status,
      ...(expected.attemptId ? { attemptId: expected.attemptId } : {}),
      expected: { compositionId: expected.targetCompId, startFrame: expected.startFrame, endFrame: expected.endFrame,
        assetHash: expected.manifest.asset.sha256 }, actual, error: insertion.error,
      visualVerification: "pending_ae_frames", durationMs: Math.max(0, now() - Date.parse(insertion.startedAt)) };
    await persist(plan); return view(plan);
  }
  function motionObserved(observation, command, layerId) {
    return observation && observation.status === "present" && observation.commandId === command.commandId &&
      observation.layerId === layerId && observation.startFrame === command.startFrame && observation.endFrame === command.endFrame &&
      observation.checked && ["source", "timing", "placement", "motionKeys", "highlights"].every(key => observation.checked[key] === true);
  }
  function motionState(current) {
    return { composition: current.composition, selectedLayer: current.selectedLayer, layers: current.layers, markers: current.markers };
  }
  // This changes only the camera keys of a verified existing scene. The old
  // manifest and previews remain authoritative until AE confirms the new keys.
  async function beginMotion(id, suggestionId, { confirmed, aeContext, alignment, observation } = {}) {
    await ensureLoaded();
    const plan = getPlan(id), item = card(plan, suggestionId);
    if (confirmed !== true) throw failure("WEB_MOTION_CONFIRM_REQUIRED", "Подтвердите добавление движения к существующей web-сцене.");
    const pending = item.motionUpdate;
    if (pending && ["applying", "unknown"].includes(pending.status)) return {
      plan: view(plan), previousCommand: pending.previousCommand, command: pending.nextCommand,
      operationId: pending.operationId, alreadyStarted: true
    };
    assertReady(plan); assertCardIdle(plan, item); assertNoUnresolvedInsertion(plan, item); assertApplySlot(plan);
    if (!isWeb(item) || item.insertion.status !== "inserted" || !item.insertion.command || !prepared(item))
      throw failure("WEB_MOTION_NOT_INSERTED", "Прокрутку можно добавить только к проверенной вставленной web-сцене.");
    const previousCommand = item.insertion.command, manifest = item.web.manifest;
    const layerId = item.insertion.report && item.insertion.report.actual && item.insertion.report.actual.layer && item.insertion.report.actual.layer.id;
    if (!Number.isSafeInteger(layerId) || !motionObserved(observation, previousCommand, layerId) ||
        previousCommand.manifest.fingerprint !== manifest.fingerprint || item.web.approvedFingerprint !== manifest.fingerprint)
      throw failure("WEB_MOTION_STALE_SCENE", "Сцена изменена или не подтверждена свежим чтением AE. Ручные правки не будут перезаписаны.");
    const fresh = assertFresh(plan, aeContext, alignment || plan.alignment), current = fresh.current;
    if (fresh.recovered) throw failure("WEB_MOTION_CONTEXT_REFRESH", "После удаления прежних вставок сначала обновите состояние плана. Движение пока не изменялось.");
    if (!current.layers.some(layer => layer.id === layerId)) throw failure("WEB_MOTION_STALE_SCENE", "Исходная web-сцена отсутствует в целевой композиции.");
    const key = id + ":" + suggestionId;
    busyCards.add(key);
    try {
      await verifyWebAsset(manifest, plan.snapshot.target.projectFile);
      const changed = addReadableScroll(item.web);
      if (!changed.changed) return { plan: view(plan), command: null, alreadyStarted: true, unchanged: true };
      const candidate = changed.web, operationId = crypto.randomUUID();
      candidate.previews = await renderPreviews(candidate.manifest, { prefix: "motion-" + operationId });
      candidate.approvedFingerprint = candidate.manifest.fingerprint;
      candidate.error = null;
      await verifyWebAsset(candidate.manifest, plan.snapshot.target.projectFile);
      const nextCommand = { ...previousCommand, expectedStateToken: current.stateToken, manifest: candidate.manifest, attemptId: operationId };
      const previousInsertion = structuredClone(item.insertion), previousMotion = item.motionUpdate;
      item.motionUpdate = { operationId, status: "applying", startedAt: new Date(now()).toISOString(),
        previousCommand: structuredClone(previousCommand), nextCommand,
        previousWeb: structuredClone(item.web), candidateWeb: candidate, previousInsertion,
        before: structuredClone(motionState(current)), layerId, report: null, error: null };
      item.insertion = { ...item.insertion, status: "applying", command: nextCommand, report: null, error: null };
      try { await persist(plan); } catch (error) { item.insertion = previousInsertion; item.motionUpdate = previousMotion; throw error; }
      return { plan: view(plan), previousCommand: item.motionUpdate.previousCommand, command: nextCommand, operationId, alreadyStarted: false };
    } finally { busyCards.delete(key); }
  }
  async function reportMotion(id, suggestionId, { operationId, observation, previousObservation, aeContextAfter, alignment, error } = {}) {
    await ensureLoaded();
    const plan = getPlan(id), item = card(plan, suggestionId), operation = item.motionUpdate;
    if (!operation || operation.operationId !== operationId)
      throw failure("WEB_MOTION_STALE_OPERATION", "Отчёт относится к другой попытке изменения движения.");
    if (!["applying", "unknown"].includes(operation.status)) return view(plan);
    const saved = { web: item.web, insertion: item.insertion, motionUpdate: structuredClone(operation),
      expectedStateToken: plan.expectedStateToken, expectedAeState: plan.expectedAeState, manualChanges: plan.manualChanges };
    let outcome = "unknown", actual = null, problem = null, current = null;
    try {
      current = buildContextSnapshot({ aeContext: aeContextAfter, alignment: alignment || plan.alignment, jobId: id });
      if (!samePlanTarget(plan, current)) throw failure("STALE_PLAN", "После обновления прочитана другая композиция или изменён речевой слой.");
      const unchanged = JSON.stringify(operation.before) === JSON.stringify(motionState(current));
      const layer = current.layers.find(entry => entry.id === operation.layerId);
      actual = { layer: layer || null, observation, previousObservation: previousObservation || null,
        outerStateUnchanged: unchanged, noLayersAdded: unchanged, otherInspectedStateUnchanged: unchanged, visualVerified: false };
      if (unchanged && layer && motionObserved(observation, operation.nextCommand, operation.layerId)) outcome = "completed";
      else if (unchanged && layer && motionObserved(previousObservation, operation.previousCommand, operation.layerId)) outcome = "rolled_back";
      else problem = { code: "WEB_MOTION_UNVERIFIED", message: "Движение web-сцены не подтверждено. Автоматический повтор заблокирован; нажмите «Проверить сцену»." };
    } catch (cause) { problem = { code: cause.code || "WEB_MOTION_READ_FAILED", message: safeMessage(cause, "Не удалось проверить движение web-сцены.") }; }
    if (outcome !== "completed" && error) problem = { code: error.code || "WEB_MOTION_FAILED", message: safeMessage(error, "Не удалось добавить прокрутку.") };
    if (outcome === "rolled_back" && !problem) problem = { code: "WEB_MOTION_ROLLED_BACK", message: "Движение не применено; исходная web-сцена подтверждена и сохранена." };
    const report = { planId: id, suggestionId, commandId: operation.nextCommand.commandId, operationId,
      status: outcome, expected: { type: "update_web_motion", compositionId: operation.nextCommand.targetCompId,
        layerId: operation.layerId, startFrame: operation.nextCommand.startFrame, endFrame: operation.nextCommand.endFrame,
        manifestFingerprint: operation.nextCommand.manifest.fingerprint }, actual, error: problem,
      visualVerification: "pending_ae_frames", durationMs: Math.max(0, now() - Date.parse(operation.startedAt)) };
    operation.status = outcome; operation.report = report; operation.error = problem;
    if (outcome === "completed") {
      item.web = operation.candidateWeb;
      // Keep the original insertion's before/token/report provenance: removal
      // recovery relies on that exact state. Motion has its own separate report.
      const originalReport = operation.previousInsertion.report;
      item.insertion = { ...operation.previousInsertion, status: "inserted",
        command: { ...operation.nextCommand, expectedStateToken: operation.previousCommand.expectedStateToken },
        report: { ...originalReport, actual: { ...originalReport.actual, layer: actual.layer, observation },
          motionOperationId: operationId, latestManifestFingerprint: operation.nextCommand.manifest.fingerprint }, error: null };
      plan.expectedStateToken = current.stateToken; plan.expectedAeState = motionState(current);
      plan.manualChanges = (plan.manualChanges || 0) + 1;
    } else if (outcome === "rolled_back") {
      item.web = operation.previousWeb; item.insertion = structuredClone(operation.previousInsertion);
    } else {
      item.insertion = { ...item.insertion, status: "unknown", command: operation.nextCommand, error: problem, report: null };
    }
    try { await persist(plan); } catch (cause) { Object.assign(item, { web: saved.web, insertion: saved.insertion, motionUpdate: saved.motionUpdate });
      plan.expectedStateToken = saved.expectedStateToken; plan.expectedAeState = saved.expectedAeState; plan.manualChanges = saved.manualChanges; throw cause; }
    return view(plan);
  }
  async function asset(id, suggestionId, name) {
    await ensureLoaded(); const plan = getPlan(id), item = card(plan, suggestionId);
    const manifest = item.web && item.web.manifest;
    if (!manifest) throw failure("WEB_ASSET_MISSING", "Предпросмотр ещё не подготовлен.", 404);
    await verifyWebAsset(manifest, plan.snapshot.target.projectFile);
    const preview = item.web.previews && item.web.previews[name];
    const file = preview && (preview.path || preview);
    if (!["start", "target", "end"].includes(name) || typeof file !== "string" ||
        path.dirname(path.resolve(file)) !== path.dirname(path.resolve(manifest.asset.path)))
      throw failure("WEB_PREVIEW_MISSING", "Контрольный кадр недоступен.", 404);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) throw failure("WEB_PREVIEW_INVALID", "Некорректный файл предпросмотра.");
    const bytes = await fs.readFile(file);
    if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
        hash(bytes) !== preview.sha256 || preview.sourceHash !== manifest.asset.sha256 ||
        preview.manifestFingerprint !== manifest.fingerprint)
      throw failure("WEB_PREVIEW_INVALID", "Предпросмотр изменён или относится к другой версии web-сцены.");
    return { image: "data:image/png;base64," + bytes.toString("base64") };
  }
  async function useStock(id, suggestionId, { confirmed } = {}) {
    await ensureLoaded(); const plan = getPlan(id), item = card(plan, suggestionId);
    assertReady(plan); assertCardIdle(plan, item);
    if (!isWeb(item) || confirmed !== true || item.insertion.command)
      throw failure("WEB_REPLACE_REQUIRED", "Явно подтвердите замену ещё не применённой web-сцены стоковым материалом.");
    item.archivedWeb = item.web || null; item.web = null;
    item.materialType = "stock"; item.sourceQuery = ""; item.decision = "pending";
    plan.manualChanges += 1; await persist(plan); return view(plan);
  }
  return { prepare, approve, begin, report, beginMotion, reportMotion, asset, useStock };
}
module.exports = { WebPlanError, isWeb, prepared, canApproveWeb, verifyWebAsset, createWebPlanOperations, sourceHistoryUrl, SOURCE_HISTORY_LIMIT };
