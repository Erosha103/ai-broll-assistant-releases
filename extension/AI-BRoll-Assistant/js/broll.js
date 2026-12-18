/* global AIBrollCEP, AIBrollHelper, AIBrollSpeech, window, document, URL */
(function () {
    "use strict";

    var SETTINGS_KEY = "ai-broll-plan-settings-v1";
    var PENDING = { preparing_context: true, waiting_codex: true, validating_response: true };
    var state = {
        plan: null, busy: false, searchingAll: false, batchRunning: false,
        cancelRequested: false, batchStopRequested: false, newPlanId: "", pollTimer: null, startedAt: 0,
        restored: false, restoreBusy: false, restoredComposition: null, nextRestoreAt: 0, stockMode: "", stockJobs: false,
        cardErrors: {}, batchAlignment: null, recoveryAlignment: null,
        storedAlignment: null, storedAlignmentPlanId: "",
        batchProgress: null, downloadPercent: null, lastStatusKind: "info", webSupported: false,
        planningRequest: false, completedPhase: "",
        priorBlockersPlanId: "", planningScope: "first_half", scopeTarget: null, scopeAlignment: null,
        localOperation: null, operationTimes: {}, openDetails: {}, pollGeneration: 0,
        previewStages: {}, webOperations: {}, videoOperations: {}, fallbackOperations: {}, photoQueue: null
    };

    function el(id) { return document.getElementById(id); }
    // Local display-only translations never replace original/user-edited text.
    function explanation(record, key) {
        var original = record && typeof record[key] === "string" ? record[key] : "";
        var translated = record && record.displayText && record.displayText[key];
        return translated && translated.source === original && typeof translated.ru === "string" &&
            translated.ru.trim() && translated.ru.length <= 5000 ? translated.ru : original;
    }
    function messageOf(error) { return error && error.message ? String(error.message) : "Неизвестная ошибка."; }
    function safeError(error) {
        return { code: error && typeof error.code === "string" ? error.code.slice(0, 80) : "PANEL_ERROR",
            message: messageOf(error).slice(0, 500) };
    }
    function setStatus(message, kind, targetId, completedPhase, code) {
        var node = el("brollStatus");
        node.textContent = message;
        node.className = "status " + (kind || "info");
        state.lastStatusKind = kind || "info";
        if (completedPhase || kind !== "success") { state.completedPhase = completedPhase || ""; }
        publishProgress();
        if (window.AIBrollTopBar) {
            if (kind === "error") { window.AIBrollTopBar.reportError(message, targetId || "brollStatus", code); }
            else if (kind === "loading" || kind === "success") { window.AIBrollTopBar.clearError(targetId || "broll"); }
        }
    }
    function publishProgress() {
        if (typeof window.dispatchEvent !== "function") { return; }
        var suggestions = state.plan && Array.isArray(state.plan.suggestions)
            ? state.plan.suggestions : [];
        var verified = 0, approved = 0, failed = 0, uncertain = 0;
        suggestions.forEach(function (item) {
            var download = item.download && item.download.status;
            var insertion = item.insertion && item.insertion.status;
            if (insertion === "inserted") { verified += 1; }
            if (item.decision === "approved" && (item.selectedVideoId || webReady(item) || (photoReady(item) && item.photo.selected))) { approved += 1; }
            if (download === "error" || insertion === "error") { failed += 1; }
            if (download === "unknown" || insertion === "unknown" || insertion === "applying") {
                uncertain += 1;
            }
        });
        var active = state.batchProgress;
        var clientWork = suggestions.find(function (item) { return item.clientMedia && ['searching', 'downloading'].indexOf(item.clientMedia.status) >= 0; });
        if (!active && clientWork && clientWork.clientMedia.status === 'downloading') {
            active = { phase: 'downloading', current: 1, total: 1 };
            state.downloadPercent = clientWork.clientMedia.progress && clientWork.clientMedia.progress.percent;
        }
        var queueCard = state.photoQueue && suggestions.find(function (item) { return item.id === state.photoQueue.currentId; });
        var phase = active ? active.phase : clientWork ? 'searching' : fallbackPending() ? "material_alternative" : queueCard && isStock(queueCard) ? "searching" : queueCard && queueCard.materialType === "web" ? "web_preparing" : state.photoQueue || photoPending() || (state.localOperation && state.localOperation.kind === "photo") ? "image_preparing" :
            webPending() || (state.localOperation && state.localOperation.kind === "web") ? "web_preparing" : state.searchingAll || videoPending() || fallbackPending() || state.localOperation && state.localOperation.kind === "search" ? "searching" :
            state.planningRequest || state.plan && PENDING[state.plan.status] ? "planning" :
            state.plan && state.plan.status === "error" ? "error" :
            state.plan && state.plan.status === "cancelled" ? "cancelled" :
            uncertain || failed || state.lastStatusKind === "error" ? "error" :
            verified ? "completed" : "idle";
        var detail = {
            phase: phase,
            completedPhase: phase === "idle" || phase === "completed" ? state.completedPhase : "",
            current: active ? active.current : state.photoQueue ? Math.min(state.photoQueue.completed + 1, state.photoQueue.total) : 0,
            total: active ? active.total : state.photoQueue ? state.photoQueue.total : 0,
            downloadPercent: phase === "downloading" && Number.isFinite(state.downloadPercent)
                ? state.downloadPercent : null,
            verified: verified,
            approved: approved,
            failed: failed,
            uncertain: uncertain
        };
        var event = null;
        if (typeof window.CustomEvent === "function") {
            event = new window.CustomEvent("aibroll:progress", { detail: detail });
        } else if (typeof document.createEvent === "function") {
            event = document.createEvent("CustomEvent");
            event.initCustomEvent("aibroll:progress", false, false, detail);
        }
        if (event) { window.dispatchEvent(event); }
    }
    function batchProgress(phase, current, total) {
        if (phase !== "downloading" || !state.batchProgress ||
                state.batchProgress.current !== current) { state.downloadPercent = null; }
        state.batchProgress = { phase: phase, current: current, total: total };
        publishProgress();
    }
    function watchDownloadProgress(id) {
        var stopped = false;
        var timer = null;
        async function poll() {
            if (stopped) { return; }
            try {
                var response = await AIBrollHelper.requestJson(cardPath(id) + "/download/progress",
                    { timeout: 4000 });
                var progress = response && response.progress;
                if (!stopped && progress && progress.status === "downloading" &&
                        typeof progress.percent === "number" && Number.isFinite(progress.percent) &&
                        progress.percent >= 0 && progress.percent <= 100) {
                    state.downloadPercent = Math.floor(progress.percent);
                    publishProgress();
                }
            } catch (error) {
                // Progress is advisory. A failed read must not repeat or cancel
                // the paid download request, and an old Helper may lack this route.
                if (error && error.status === 404) { stopped = true; }
            }
            if (!stopped) { timer = window.setTimeout(poll, 400); }
        }
        timer = window.setTimeout(poll, 100);
        return function stop() {
            stopped = true;
            if (timer !== null) { window.clearTimeout(timer); }
            state.downloadPercent = null;
            publishProgress();
        };
    }
    function node(tag, className, value) {
        var item = document.createElement(tag);
        if (className) { item.className = className; }
        if (value !== undefined) { item.textContent = String(value); }
        return item;
    }
    function button(value, className, handler, disabled) {
        var item = node("button", "button " + (className || "secondary"), value);
        item.type = "button";
        item.disabled = !!disabled;
        item.addEventListener("click", handler);
        return item;
    }
    function disclosure(item, name, title) {
        var key = String(state.plan && state.plan.id) + ":" + item.id + ":" + name;
        var details = node("details", "broll-card-details");
        details.open = !!state.openDetails[key];
        details.appendChild(node("summary", "", title));
        details.addEventListener("toggle", function () { state.openDetails[key] = details.open; });
        return details;
    }
    function operationFor(item) {
        var local = state.localOperation && state.localOperation.id === item.id ? state.localOperation : videoOperation(item) || fallbackOperation(item);
        var title = local && (local.kind === "search" || local.kind === "fallback") ? local.title : item.clientMedia && ['searching', 'downloading'].indexOf(item.clientMedia.status) >= 0 ? item.clientMedia.stage || 'Готовим материал клиента…' : item.fallback && item.fallback.status === "choosing" ? "Подбираем другой тип материала…" : item.photo && item.photo.status === "preparing" ? item.photo.stage || "Готовим изображение…" :
            item.web && item.web.status === "preparing" ? item.web.stage || "Готовим веб-сцену…" :
            item.search && item.search.status === "searching" ? item.search.message || "Ищем варианты видео…" :
            item.download && item.download.status === "downloading" ? "Скачиваем выбранное видео…" :
            item.insertion && item.insertion.status === "applying" ? "Вставляем и проверяем в After Effects…" : local && local.title;
        if (!title) { return null; }
        var key = String(state.plan && state.plan.id) + ":" + item.id;
        if (!state.operationTimes[key]) { state.operationTimes[key] = local && local.startedAt || Date.now(); }
        return { title: title, startedAt: state.operationTimes[key] };
    }
    function operationBlock(item) {
        var active = operationFor(item);
        if (!active) { return null; }
        var box = node("div", "broll-operation");
        box.setAttribute("role", "status"); box.setAttribute("aria-live", "polite");
        var spinner = node("span", "broll-operation-spinner"); spinner.setAttribute("aria-hidden", "true");
        box.appendChild(spinner);
        var text = node("div", ""); text.appendChild(node("strong", "broll-operation-title", active.title));
        text.appendChild(node("p", "broll-operation-note", "Работа выполняется. Дождитесь результата; повторно нажимать кнопку не нужно."));
        var elapsed = node("span", "broll-operation-elapsed", "Ожидание: " + Math.max(0, Math.floor((Date.now() - active.startedAt) / 1000)) + " с");
        elapsed.setAttribute("data-started-at", String(active.startedAt)); text.appendChild(elapsed);
        box.appendChild(text); return box;
    }
    function safeHttps(value) {
        if (typeof value !== "string") { return ""; }
        try {
            var url = new URL(value);
            return url.protocol === "https:" ? url.href : "";
        } catch (_) { return ""; }
    }
    function pad(number) { return String(number).padStart(2, "0"); }
    function formatTime(seconds) {
        if (typeof seconds !== "number" || !isFinite(seconds)) { return "—"; }
        var milliseconds = Math.max(0, Math.round(seconds * 1000));
        var hours = Math.floor(milliseconds / 3600000);
        var minutes = Math.floor((milliseconds % 3600000) / 60000);
        var sec = Math.floor((milliseconds % 60000) / 1000);
        var ms = milliseconds % 1000;
        var prefix = hours ? pad(hours) + ":" + pad(minutes) : pad(Math.floor(milliseconds / 60000));
        return prefix + ":" + pad(sec) + "." + String(ms).padStart(3, "0");
    }
    function parseTime(value) {
        var match = String(value || "").trim().match(/^(?:(\d{1,3}):)?(\d{1,3}):([0-5]\d)(?:[.,](\d{1,3}))?$/);
        if (!match) { return null; }
        var hours = match[1] ? Number(match[1]) : 0;
        var minutes = Number(match[2]);
        if (match[1] && minutes > 59) { return null; }
        var fraction = match[4] ? Number((match[4] + "000").slice(0, 3)) / 1000 : 0;
        var seconds = hours * 3600 + minutes * 60 + Number(match[3]) + fraction;
        return isFinite(seconds) ? seconds : null;
    }
    function planPath() { return "/broll/plans/" + encodeURIComponent(state.plan.id); }
    function cardPath(id) { return planPath() + "/suggestions/" + encodeURIComponent(id); }
    function request(route, body, timeout) {
        return AIBrollHelper.requestJson(route, { method: "POST", body: body || {}, timeout: timeout || 30000 });
    }
    function settings() {
        return { frequency: el("brollFrequency").value, duration: el("brollDuration").value,
            style: el("brollStyle").value };
    }
    function saveSettings() {
        if (window.AIBrollProfile?.selected()) return;
        try { var value = settings();
            window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(value)); } catch (_) { /* optional */ }
    }
    function loadSettings() {
        try {
            var stored = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || "null");
            if (!stored || typeof stored !== "object") { return; }
            var density = stored.frequency === "minimal" ? "balanced" :
                stored.frequency === "frequent" ? "dense" : stored.frequency;
            if (["balanced", "dense", "maximum"].indexOf(density) >= 0) { el("brollFrequency").value = density; }
            if (["short", "medium", "long"].indexOf(stored.duration) >= 0) { el("brollDuration").value = stored.duration; }
            if (["literal", "dynamic", "cinematic"].indexOf(stored.style) >= 0) { el("brollStyle").value = stored.style; }
        } catch (_) { /* defaults in HTML */ }
    }
    function updateMaterialHint() {
        var hint = el("brollMaterialHint");
        if (!hint) return;
        hint.textContent = "Codex предлагает тип вставки для каждого фрагмента. Если анимация помогает объяснить смысл, карточка Motion Graphics покажет задумку до создания сцены. Тип можно поменять в карточке.";
        if (state.plan && !unifiedPlan(state.plan)) hint.textContent += " Открыт прежний план: сохранённые материалы не изменены. Новый план будет объединённым.";
    }
    function unifiedPlan(plan) { return !!(plan && (plan.schemaVersion === "1.5" || plan.planMode === "unified")); }
    function queuedMaterialPlan(plan) { return unifiedPlan(plan) || imageOnlyPlan(plan); }
    function imageOnlyPlan(plan) { return !!(plan && plan.schemaVersion === "1.4" && plan.photoMode && plan.photoMode !== "off"); }
    function isClientMedia(item) { return item && item.materialType === 'clientMedia'; }
    function isPhoto(item) { return item && (item.materialType === "imageSearch" || item.materialType === "imageGeneration" || isClientMedia(item) && item.clientMedia && item.clientMedia.selectedKind === 'photo'); }
    function isMotion(item) { return item && item.materialType === "motion"; }
    function isStock(item) { return item && item.materialType !== "web" && item.materialType !== "none" && !isMotion(item) && !isPhoto(item) && !isClientMedia(item); }
    function videoOperation(item) { return state.plan && state.videoOperations[state.plan.id + ":" + item.id]; }
    function videoPending() { return !!(state.plan && Object.keys(state.videoOperations).some(function (key) { return key.indexOf(state.plan.id + ":") === 0; })); }
    function fallbackOperation(item) { return state.plan && state.fallbackOperations[state.plan.id + ":" + item.id]; }
    function fallbackPending() { return !!(state.plan && (Object.keys(state.fallbackOperations).some(function (key) { return key.indexOf(state.plan.id + ":") === 0; }) || state.plan.suggestions.some(function (item) { return item.fallback && item.fallback.status === "choosing"; }))); }
    function photoReady(item) { return isPhoto(item) && item.photo && item.photo.status === "ready" && item.photo.asset; }
    function seriesSourceReady(item) {
        return item && item.decision !== "skipped" && !item.generationReferenceId && photoReady(item) && item.photo.selected === true &&
            !(item.insertion && ["applying", "unknown"].indexOf(item.insertion.status) >= 0);
    }
    function seriesFrameReady(item, source) {
        var asset = photoReady(item);
        return seriesSourceReady(source) && asset && asset.generationReference &&
            asset.generationReference.suggestionId === source.id && asset.generationReference.sha256 === source.photo.asset.sha256;
    }
    function needsVisualAcknowledgement(item) {
        if (!unifiedPlan(state.plan) || !isStock(item)) return false;
        var selected = item.search && Array.isArray(item.search.items) && item.search.items.find(function (video) { return Number(video.id) === Number(item.selectedVideoId); });
        return !selected || !selected.visualReview || selected.visualReview.status !== "accepted";
    }
    async function approveVideo(item) {
        if (state.busy || state.searchingAll || state.batchRunning || !state.plan) return;
        var warningAccepted = false, planId = state.plan.id, videoId = item.selectedVideoId;
        if (needsVisualAcknowledgement(item)) {
            state.busy = true; refreshActions();
            try {
                if (!window.AIBrollDialog) throw new Error("Не загрузилось окно подтверждения. Перезапустите панель.");
                warningAccepted = await window.AIBrollDialog.confirm("Автопроверки кадра нет. Вы просмотрели превью и подтверждаете пригодность видео? Скачивание оригинала и вставка подтверждаются отдельно.");
            } catch (error) { setStatus(messageOf(error), "error", "broll-card-" + item.id); }
            finally { state.busy = false; refreshActions(); }
            if (!warningAccepted) return;
        }
        var current = state.plan && state.plan.id === planId && state.plan.suggestions.find(function (entry) { return entry.id === item.id; });
        if (!current || current.selectedVideoId !== videoId) return;
        await mutateCard(item.id, "approve", { approved: true, warningAccepted: warningAccepted }, "Материал одобрен. Для скачивания подтвердите пакетную вставку.");
    }
    function approvedItems() {
        return state.plan && Array.isArray(state.plan.suggestions) ? state.plan.suggestions.filter(function (item) {
            return item.decision === "approved" && (item.selectedVideoId || webReady(item) || (photoReady(item) && item.photo.selected)) &&
                !videoOperation(item) && !(item.search && item.search.status === "searching") &&
                !(item.insertion && ((item.insertion.command && !retryableWeb(item)) ||
                    ["inserted", "applying", "unknown", "removed"].indexOf(item.insertion.status) >= 0)) &&
                !(item.download && item.download.status === "unknown");
        }) : [];
    }
    function retryableWeb(item) {
        var insertion = item.insertion, report = insertion && insertion.report;
        var actual = report && report.actual, observation = actual && actual.observation;
        if (item.materialType !== "web") {
            return insertion && insertion.status === "error" && insertion.command && report &&
                report.status === "error" && report.commandId === insertion.commandId && actual &&
                actual.status === "absent" && (actual.otherInspectedStateUnchanged === true || actual.rejectedBeforeMutation === true);
        }
        return item.materialType === "web" && insertion && insertion.status === "error" && insertion.command &&
            report && report.status === "error" && observation && observation.status === "absent" &&
            observation.commandId === insertion.commandId && (actual.otherInspectedStateUnchanged === true || actual.rejectedBeforeMutation === true);
    }
    function needsDownload(item) {
        if (isClientMedia(item)) return !item.download || item.download.status !== 'downloaded';
        if (!isStock(item)) { return false; }
        return !item.download || item.download.status !== "downloaded";
    }
    function webReady(item) { return item.materialType === "web" && item.web && item.web.status === "ready" && item.web.manifest; }
    function photoPending() {
        return !!(state.plan && state.plan.suggestions.some(function (item) { return item.photo && item.photo.status === "preparing"; }));
    }
    function webPending() {
        // All background material preparation shares cancellation/polling guards.
        return !!(state.plan && state.plan.suggestions.some(function (item) {
            return (item.web && item.web.status === "preparing") || (item.photo && item.photo.status === "preparing") || (item.clientMedia && ['searching', 'downloading'].indexOf(item.clientMedia.status) >= 0) || (item.fallback && item.fallback.status === "choosing"); }));
    }
    function hasUnresolvedInsertion() {
        return !!(state.plan && Array.isArray(state.plan.suggestions) &&
            state.plan.suggestions.some(function (item) {
                return (item.insertion && ["applying", "unknown"].indexOf(item.insertion.status) >= 0) ||
                    (item.seamRepair && ["applying", "unknown"].indexOf(item.seamRepair.status) >= 0);
            }));
    }
    function shortInsertedSeams() {
        var items = state.plan && Array.isArray(state.plan.suggestions) ? state.plan.suggestions : [];
        var seams = [];
        for (var i = 0; i + 1 < items.length; i += 1) {
            var first = items[i]; var next = items[i + 1];
            if (!isStock(first) || !isStock(next)) { continue; }
            var gap = Number(next.startFrame) - Number(first.endFrame);
            if (first.insertion && first.insertion.status === "inserted" &&
                    next.insertion && next.insertion.status === "inserted" &&
                    gap >= 1 && gap <= 3) {
                seams.push({ firstId: first.id, nextId: next.id, gap: gap });
            }
        }
        return seams;
    }
    function planAlignment() {
        if (!state.plan || !state.plan.composition || !state.plan.sourceLayer) {
            throw new Error("Синхронизация для слоя монтажного плана недоступна.");
        }
        if (state.storedAlignmentPlanId === state.plan.id && state.storedAlignment) {
            return state.storedAlignment;
        }
        if (!AIBrollSpeech || typeof AIBrollSpeech.alignmentForTarget !== "function") {
            throw new Error("Синхронизация для слоя монтажного плана недоступна.");
        }
        return AIBrollSpeech.alignmentForTarget({
            projectFile: state.plan.targetProjectFile,
            compositionId: state.plan.composition.id,
            layerId: state.plan.sourceLayer.id
        });
    }
    async function loadStoredAlignment() {
        if (!state.plan) { return null; }
        var id = state.plan.id;
        if (state.storedAlignmentPlanId === id && state.storedAlignment) {
            return state.storedAlignment;
        }
        try {
            var response = await AIBrollHelper.requestJson(
                "/broll/plans/" + encodeURIComponent(id) + "/alignment", { timeout: 15000 });
            if (!response.alignment || !Array.isArray(response.alignment.phrases)) {
                throw new Error("Помощник вернул неполную сохранённую синхронизацию.");
            }
            if (!state.plan || state.plan.id !== id) { return null; }
            state.storedAlignment = response.alignment;
            state.storedAlignmentPlanId = id;
            return response.alignment;
        } catch (error) {
            if (error.code === "ALIGNMENT_NOT_STORED") { return null; }
            throw error;
        }
    }
    async function ensurePlanAlignment() {
        var saved = await loadStoredAlignment();
        if (saved) { return saved; }
        // Plans made before this fix have no durable alignment. After one
        // speech sync, attach only the exact result accepted by the Helper.
        var alignment = planAlignment();
        var id = state.plan.id;
        var response = await request(planPath() + "/alignment", { alignment: alignment }, 30000);
        if (!response.alignment || !state.plan || state.plan.id !== id) {
            throw new Error("Не удалось привязать синхронизацию к монтажному плану.");
        }
        state.storedAlignment = response.alignment;
        state.storedAlignmentPlanId = id;
        return response.alignment;
    }
    function selectableItems() {
        return state.plan && Array.isArray(state.plan.suggestions) ? state.plan.suggestions.filter(function (item) {
            return (item.selectedVideoId || (photoReady(item) && item.photo.selected)) && item.decision === "pending" &&
                !(item.insertion && item.insertion.command) &&
                !(item.search && item.search.status === "searching") &&
                !(item.download && item.download.status === "downloading");
        }) : [];
    }
    function unsearchedItems() {
        return state.plan && Array.isArray(state.plan.suggestions) ? state.plan.suggestions.filter(function (item) {
            return isStock(item) && item.decision !== "skipped" && !item.selectedVideoId &&
                (!item.search || item.search.status === "not_searched");
        }) : [];
    }
    function unpreparedPhotos() {
        return state.plan && Array.isArray(state.plan.suggestions) ? state.plan.suggestions.filter(function (item) {
            return isPhoto(item) && !isClientMedia(item) && !item.photo && !state.cardErrors[item.id] && item.decision !== "skipped" &&
                !(item.insertion && (item.insertion.command || item.insertion.status !== "none"));
        }) : [];
    }
    function fallbackEligible(item) {
        if (!item || item.generationChange || item.decision === "skipped" || item.insertion && (item.insertion.command || item.insertion.status !== "none") ||
                item.fallback && item.fallback.status === "exhausted") return false;
        if (item.fallback && item.fallback.decisionRequested && (!item.fallback.options || !item.fallback.options.length)) return false;
        if (item.materialType === "web") return !!(item.web && !item.web.manifest && item.web.sourceSearchExhausted === true &&
            (item.web.status === "skipped" || item.web.status === "error" && item.web.error &&
                ["WEB_SOURCES_EXHAUSTED", "WEB_SOURCE_NOT_FOUND", "WEB_OTHER_SOURCES_NOT_FOUND"].indexOf(item.web.error.code) >= 0));
        if (!item.fallback || !Array.isArray(item.fallback.attemptedTypes) || item.fallback.attemptedTypes.indexOf(item.materialType) < 0) return false;
        if (isStock(item)) return !!(item.search && item.search.status === "empty" && !item.search.error && !item.selectedVideoId);
        if (isPhoto(item) && item.photo && item.photo.status === "empty") return true;
        return !!(isPhoto(item) && item.photo && item.photo.status === "error" && item.photo.error &&
            (item.materialType === "imageSearch" ? item.photo.error.code === "IMAGE_NO_MATCH" : item.photo.error.code === "IMAGE_GENERATED_REJECTED"));
    }
    function retryableWebPreparation(item) {
        return item.materialType === "web" && item.web && !item.web.manifest && item.web.status === "error" && item.web.error &&
            ["WEB_EVIDENCE_NOT_FOUND", "WEB_RANGE_NOT_FOUND", "WEB_RANGE_CLIPPED", "WEB_STALE_SNAPSHOT", "WEB_UNSTABLE_PAGE",
                "WEB_PAGE_TIMEOUT", "WEB_CAPTURE_FAILED", "WEB_GEOMETRY_INVALID"].indexOf(item.web.error.code) >= 0;
    }
    function unpreparedMaterials(includeFailedWeb) {
        if (!state.plan || !Array.isArray(state.plan.suggestions)) return [];
        return state.plan.suggestions.filter(function (item) {
            if (item.decision === "skipped" ||
                    item.insertion && (item.insertion.command || item.insertion.status !== "none")) return false;
            if (fallbackEligible(item) || includeFailedWeb && retryableWebPreparation(item)) return true;
            if (state.cardErrors[item.id]) return false;
            if (isClientMedia(item)) return !item.clientMedia || item.clientMedia.status === 'idle';
            if (isPhoto(item)) return !item.photo;
            if (item.materialType === "web") return !item.web;
            return isStock(item) && !item.selectedVideoId && (!item.search || item.search.status === "not_searched");
        }).sort(function (a, b) { return Number(isStock(b)) - Number(isStock(a)) || a.startFrame - b.startFrame; });
    }
    function renderMaterialChoices(card, item, disabled) {
        disabled = disabled || !!state.webOperations[state.plan.id + ":" + item.id] || !!(state.photoQueue && state.photoQueue.advancing && state.photoQueue.currentId === item.id);
        var group = node("div", "broll-material-types");
        group.setAttribute("role", "group"); group.setAttribute("aria-label", "Тип материала для этого фрагмента");
        [["video", "Видео"], ["web", "Веб-сцена"], ["imageSearch", "Pinterest"], ["imageGeneration", "AI-изображение"], ['clientMedia', 'Библиотека клиента'], ["motion", "Motion Graphics"]].forEach(function (entry) {
            var chosen = (item.materialType || "video") === entry[0];
            var control = button(entry[1], "secondary", function () { void changeMaterial(item.id, entry[0], entry[1]); }, disabled || chosen);
            control.setAttribute("aria-pressed", chosen ? "true" : "false");
            control.setAttribute("data-material-type", entry[0]);
            group.appendChild(control);
        });
        card.appendChild(group);
        if (fallbackEligible(item)) card.appendChild(button("Подобрать другой тип", "secondary", function () { void prepareFallback(item.id, false); },
            disabled || webPending() || videoPending() || fallbackPending()));
        if (item.fallback && item.fallback.status === "selected") card.appendChild(node("p", "hint", "Источник не подошёл. Подобран другой тип материала; прежние результаты сохранены. Это иллюстрация, а не подтверждение утверждения."));
        if (item.fallback && item.fallback.status === "exhausted") card.appendChild(node("p", "warning", "Подходящие альтернативы закончились. Можно выбрать материал вручную или пропустить фрагмент. Дополнительные запросы не запускаются."));
        if (item.fallback && ["error", "cancelled"].indexOf(item.fallback.status) >= 0 && item.fallback.decisionRequested &&
                (!item.fallback.options || !item.fallback.options.length)) card.appendChild(node("p", "warning", "Выбор альтернативы прервался. Повторного запроса модели не будет; выберите тип материала кнопками выше."));
        if (item.generationReferenceId && !item.generationChange) card.appendChild(node("p", "hint", "Связанный кадр «после»: используем подготовленное изображение предыдущей сцены, чтобы сохранить тот же интерьер или объект."));
    }
    function renderImageSeries(card, item) {
        var cards = state.plan.suggestions;
        var sourceId = item.generationChange ? item.generationReferenceId : item.id;
        var source = cards.find(function (entry) { return entry.id === sourceId; });
        var edits = cards.filter(function (entry) { return entry.generationChange && entry.generationReferenceId === sourceId; });
        if (!source || !edits.length) return;
        var position = item.id === sourceId ? 1 : edits.indexOf(item) + 2;
        var series = node("section", "broll-image-series");
        series.setAttribute("aria-label", "Серия изображений из одного исходника");
        series.appendChild(node("strong", "", "Серия из одного исходника · кадр " + position + " из " + (edits.length + 1)));
        if (position === 1) {
            var list = node("ol", "");
            [source].concat(edits).forEach(function (frame) {
                var ready = frame === source ? seriesSourceReady(source) : seriesFrameReady(frame, source);
                var status = frame.decision === "skipped" ? " · пропущен" : ready ? " · готов" : "";
                list.appendChild(node("li", "", formatTime(frame.startSeconds) + " · " +
                    (frame.generationChange || "Исходник: " + frame.visualDescription) + status));
            });
            series.appendChild(list);
            if (seriesSourceReady(source)) {
                var pending = edits.filter(function (entry) {
                    return entry.decision !== "skipped" && !(entry.insertion && entry.insertion.command) && !seriesFrameReady(entry, source);
                });
                if (pending.length) series.appendChild(button("Подготовить кадры серии (" + pending.length + ")", "primary", function () {
                    void prepareImageSeries(source.id, pending.map(function (entry) { return entry.id; }));
                }, !!state.photoQueue || state.busy || state.searchingAll || state.batchRunning || webPending() || videoPending() || fallbackPending()));
            } else series.appendChild(node("p", "hint", "Выберите первый кадр. Если он из Pinterest, скачайте его в проект. Все изменения будут сделаны из этого файла."));
        } else {
            var sourceNumber = cards.indexOf(source) + 1;
            series.appendChild(node("p", "", "Изменение: " + item.generationChange));
            series.appendChild(node("p", "hint", "Исходник — карточка № " + sourceNumber + ". Остальные детали сохраняются по этому кадру."));
            if (!seriesSourceReady(source)) series.appendChild(node("p", "warning", "Сначала выберите первый кадр серии и подготовьте его файл."));
            else if (photoReady(item) && !seriesFrameReady(item, source))
                series.appendChild(node("p", "warning", "Исходник изменился. Подготовьте этот кадр заново."));
        }
        card.appendChild(series);
    }
    async function changeMaterial(id, type, label) {
        if (!state.plan || state.plan.status !== "ready" || state.busy || state.batchRunning || state.searchingAll) return;
        var item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
        if (!item || videoOperation(item) || fallbackOperation(item) || state.webOperations[state.plan.id + ":" + id] || (state.photoQueue && state.photoQueue.advancing && state.photoQueue.currentId === id) || (item.materialType || "video") === type || item.insertion && item.insertion.command ||
                item.web && item.web.status === "preparing" || item.photo && item.photo.status === "preparing") return;
        var planId = state.plan.id;
        state.busy = true; refreshActions();
        var confirmed = false;
        try {
            if (isMotion(item)) {
                var spec = motionSpec(state.plan, item);
                var active = await window.AIBrollMotion.readContext();
                window.AIBrollMotion.requireTarget(active, spec);
                if (window.AIBrollMotion.sceneIn(active, spec)) throw new Error("Сначала отмените создание анимации в этой карточке.");
            }
            if (!window.AIBrollDialog) throw new Error("Не загрузилось окно подтверждения. Перезапустите панель.");
            confirmed = type === 'clientMedia' ? await chooseLibraryClient(false) : await window.AIBrollDialog.confirm("Выбрать «" + label + "» для этого фрагмента? Прежние материалы сохранятся, одобрение будет снято. Поиск и генерация начнутся только после отдельного нажатия. Уже вставленные слои не меняются.");
        } catch (error) { setStatus(messageOf(error), "error", "broll-card-" + id); }
        finally {
            if (confirmed && state.plan && state.plan.id === planId && state.photoQueue) {
                state.photoQueue.ids = state.photoQueue.ids.filter(function (value) { return value !== id; });
            }
            state.busy = false; refreshActions();
        }
        if (confirmed && state.plan && state.plan.id === planId) {
            // Remove this card from an automatic queue. A user choice must not
            // silently start a different, potentially more expensive operation.
            if (state.photoQueue) state.photoQueue.ids = state.photoQueue.ids.filter(function (value) { return value !== id; });
            await mutateCard(id, "material", { materialType: type, confirmed: true }, "Тип изменён. Подготовьте вариант в этой карточке; новый анализ речи не нужен.");
        }
    }
    function updateButtons() {
        var connected = !!(AIBrollHelper && AIBrollHelper.isConnected());
        var pending = !!(state.plan && PENDING[state.plan.status]);
        var foregroundBlocked = state.busy || state.searchingAll || state.batchRunning || state.restoreBusy;
        var blocked = foregroundBlocked || webPending() || videoPending() || fallbackPending() || !!state.photoQueue;
        updateScopeControls(blocked || pending);
        updateMaterialHint();
        el("brollCreateButton").disabled = !connected || blocked || pending;
        el("brollReplaceButton").hidden = !state.plan;
        el("brollReplaceButton").disabled = !connected || blocked || pending || !state.plan || hasUnresolvedInsertion();
        el("brollCancelButton").disabled = !pending && !state.searchingAll && !state.batchRunning && !webPending() && !videoPending() && !fallbackPending() && !state.photoQueue && !(state.localOperation && state.localOperation.kind === "search");
        var imagePlan = imageOnlyPlan(state.plan), unified = unifiedPlan(state.plan);
        el("brollSearchRemainingButton").textContent = unified ? "Подготовить оставшиеся материалы (" + unpreparedMaterials(true).length + ")" : imagePlan
            ? "Подготовить оставшиеся изображения (" + unpreparedPhotos().length + ")"
            : "Найти варианты для карточек без результатов";
        el("brollSearchRemainingButton").disabled = !connected || blocked || !state.plan ||
            state.plan.status !== "ready" || (unified ? unpreparedMaterials(true) : imagePlan ? unpreparedPhotos() : unsearchedItems()).length === 0;
        el("brollApproveAllButton").disabled = !connected || foregroundBlocked || !state.plan ||
            state.plan.status !== "ready" || selectableItems().length === 0;
        var count = approvedItems().length;
        var downloadCount = approvedItems().filter(needsDownload).length;
        el("brollInsertButton").textContent = (downloadCount
            ? "Скачать и вставить одобренные (" : "Вставить одобренные (") + count + ")";
        el("brollInsertButton").disabled = !connected || foregroundBlocked || !state.plan ||
            state.plan.status !== "ready" || count === 0 || state.stockMode !== "live" ||
            state.plan.mode !== "live" || hasUnresolvedInsertion();
        var seamCount = shortInsertedSeams().length;
        el("brollPriorCheckButton").hidden = !state.plan || state.priorBlockersPlanId !== state.plan.id;
        el("brollPriorCheckButton").disabled = !connected || blocked || !state.plan || state.plan.status !== "ready";
        el("brollCloseGapsButton").textContent = "Сомкнуть короткие разрывы (" + seamCount + ")";
        el("brollCloseGapsButton").disabled = !connected || blocked || !state.plan ||
            state.plan.status !== "ready" || seamCount === 0 ||
            state.plan.mode !== "live";
    }
    function updateScopeControls(blocked) {
        [["brollFullButton","full"], ["brollFirstHalfButton", "first_half"], ["brollSecondHalfButton", "second_half"]].forEach(function (entry) {
            var control = el(entry[0]);
            if (control) { control.disabled = !!blocked; control.setAttribute("aria-pressed", state.planningScope === entry[1] ? "true" : "false"); }
        });
        el("brollCreateButton").textContent = state.planningScope === "full" ? "Создать план всего ролика" : state.planningScope === "second_half" ? "Создать план второй половины" : "Создать план первой половины";
        var hint = el("brollRangeHint");
        if (hint) {
            var part = state.planningScope === "full" ? "Весь ролик" : state.planningScope === "second_half" ? "Вторая половина" : "Первая половина";
            var range = state.plan && state.plan.speechCoverage;
            hint.textContent = part + (range && typeof range.startSeconds === "number" && typeof range.endSeconds === "number"
                ? ": " + formatTime(range.startSeconds) + " – " + formatTime(range.endSeconds) : " речи выбранного слоя") +
                ". Планы и выборы для каждой половины сохраняются отдельно. Переключение не вызывает Codex.";
        }
    }
    function targetOf(plan) {
        return plan && plan.composition && plan.sourceLayer ? {
            projectFile: plan.targetProjectFile, compositionId: plan.composition.id, layerId: plan.sourceLayer.id
        } : null;
    }
    function compositionKey(target) {
        return target && target.projectFile && target.compositionId
            ? String(target.projectFile).replace(/\//g, "\\").toLowerCase() + "|" + target.compositionId : "";
    }
    async function switchScope(scope) {
        if (scope === state.planningScope || state.busy || state.searchingAll || state.batchRunning || state.restoreBusy ||
                webPending() || videoPending() || fallbackPending() || (state.plan && PENDING[state.plan.status])) { return; }
        var oldScope = state.planningScope;
        var target = targetOf(state.plan) || state.scopeTarget;
        clearPoll();
        state.busy = true; updateButtons();
        try {
            if (!target) {
                var current = await AIBrollCEP.getCodexContext();
                target = { projectFile: current.composition.projectFile, compositionId: current.composition.compId, layerId: current.layer.id };
            }
            if (!target || !target.projectFile || !target.compositionId || !target.layerId) {
                throw new Error("Выделите исходный MP4 в сохранённой композиции, чтобы выбрать часть ролика.");
            }
            if (state.plan) {
                try { state.scopeAlignment = await loadStoredAlignment() || planAlignment(); } catch (_) { /* Creating still requires a valid alignment. */ }
            }
            var route = "/broll/current?planningScope=" + encodeURIComponent(scope) +
                "&projectFile=" + encodeURIComponent(target.projectFile) + "&compositionId=" + encodeURIComponent(target.compositionId) +
                "&layerId=" + encodeURIComponent(target.layerId);
            var response = await AIBrollHelper.requestJson(route, { timeout: 10000 });
            clearPoll(); state.newPlanId = ""; state.cardErrors = {}; state.priorBlockersPlanId = "";
            state.planningScope = scope; state.scopeTarget = target; state.restored = true;
            renderPlan(response.plan || null);
            if (response.plan) {
                try { await loadStoredAlignment(); } catch (_) { /* A read failure must not switch the selected half back. */ }
                if (PENDING[response.plan.status] || webPending()) { schedulePoll(); }
                else if (response.plan.status === "ready") {
                    setStatus("Открыт сохранённый план " + (scope === "full" ? "всего ролика" : scope === "second_half" ? "второй половины" : "первой половины") + ". Новый анализ не выполнялся.", "success");
                }
            } else {
                setStatus("Для " + (scope === "full" ? "всего ролика" : scope === "second_half" ? "второй половины" : "первой половины") + " пока нет плана. Нажмите «Создать план». Остальные планы сохранены.", "info");
            }
            void refreshSource();
        } catch (error) {
            state.planningScope = oldScope;
            setStatus("Не удалось открыть часть ролика: " + messageOf(error), "error");
        } finally { state.busy = false; refreshActions(); }
    }
    // Plain input drafts survive polling and actions on other cards. Their
    // baseline is scoped to the saved plan/field; changed saved data wins.
    var cardFieldDrafts = {}, cardFieldBindings = [];
    function rememberCardFields() {
        cardFieldBindings.forEach(function (binding) {
            if (binding.input.value !== binding.base) {
                cardFieldDrafts[binding.key] = { value: binding.input.value, revision: binding.revision };
            } else { delete cardFieldDrafts[binding.key]; }
        });
    }
    function bindCardField(item, field, input, revision) {
        input.setAttribute("data-card-control", field);
        var key = JSON.stringify([state.plan.id, item.id, field]);
        var base = input.value;
        var draft = cardFieldDrafts[key];
        revision = revision === undefined ? base : String(revision);
        if (draft && draft.revision === revision) { input.value = draft.value; }
        else { delete cardFieldDrafts[key]; }
        cardFieldBindings.push({ key: key, input: input, base: base, revision: revision });
        input.addEventListener("input", rememberCardFields);
    }
    function clearCardFields(id, fields) {
        rememberCardFields();
        fields.forEach(function (field) {
            var key = JSON.stringify([state.plan.id, id, field]);
            delete cardFieldDrafts[key];
            cardFieldBindings = cardFieldBindings.filter(function (binding) { return binding.key !== key; });
        });
    }
    var renderedCards = {}, renderedPlanId = null;
    var motionCards = {};
    // Derive the rhythm from timeline order, not the order of clicks or retries.
    function splitSlide(plan,item) {
        if(!plan.sourceLayer?.id || !plan.targetProjectFile || plan.composition.height<=plan.composition.width)return false;
        // One timeline rhythm across sources, including each frame of an image
        // series. Speaker-only intervals and skipped cards are not cutaways.
        if(!item || item.materialType==="none" || item.decision==="skipped")return false;
        var actual=item.insertion?.report?.actual;
        if(item.insertion?.status==="inserted" && actual && !isMotion(item))
            return !!(actual.observation?.split || actual.layer?.split);
        var before=plan.suggestions.filter(r=>r.materialType!=="none" && r.decision!=="skipped" && r.startFrame<item.startFrame);
        return before.length%2===0;
    }
    function motionSpec(plan, item) {
        return {
            split:splitSlide(plan,item),
            planStyle: plan.editingProfile?.style,
            film: function () {
                if (!plan.sourceLayer?.id || !plan.targetProjectFile) return null;
                var rows = plan.suggestions.filter(function(row){return isMotion(row) || row.id===item.id;});
                var index = rows.indexOf(item);
                var story = rows.filter(function(row,i){
                    return i===0 || i===rows.length-1 || Math.abs(i-index)<=3;
                }).map(function(row){
                    return [row.startFrame,row.endFrame,String(row.spokenText||"").slice(0,150),
                        String(row.visualDescription||"").slice(0,160)];
                });
                return {plan:plan.id,layer:plan.sourceLayer.id,client:window.AIBrollProfile?.client()||plan.editingProfile?.client||"",story:story};
            },
            sceneId: "motion-" + plan.id + "-" + item.id,
            target: { compId: plan.composition.id, projectFile: plan.targetProjectFile },
            width: plan.composition.width, height: plan.composition.height, frameDuration: plan.composition.frameDuration,
            startFrame: item.startFrame, endFrame: item.endFrame,
            speech: String(item.spokenText || "").slice(0, 2300),
            goal: (item.materialTypeOverride && isMotion(item) ? "Создай самостоятельную графическую иллюстрацию по смыслу речи. Не имитируй скриншот, документ или доказательство. " : "") + explanation(item, "reason"),
            initialIdea: !item.materialTypeOverride || item.materialVariants && item.materialVariants.motion
                ? explanation(item, "visualDescription") : "",
            begin: function () {
                if (state.busy || state.batchRunning || state.searchingAll || !state.plan || state.plan.id !== plan.id) return false;
                state.busy = true; refreshActions(); return true;
            },
            end: function () { state.busy = false; refreshActions(); }
        };
    }
    function renderMotionContent(card, item, disabled) {
        var spec = motionSpec(state.plan, item), motion = motionCards[item.id];
        spec.disabled = disabled;
        if (!motion) {
            var root = el("brollMotionTemplate").content.firstElementChild.cloneNode(true);
            motion = { root: root, controller: window.AIBrollMotion.mount(root, spec, refreshActions) };
            motionCards[item.id] = motion;
        } else motion.controller.update(spec);
        card.appendChild(motion.root);
    }
    function motionInserted(item) {
        return isMotion(item) && !!(motionCards[item.id] && motionCards[item.id].controller.hasScene());
    }
    function refreshMotionCards() {
        Object.keys(motionCards).forEach(function (id) {
            if (motionCards[id].root.isConnected) void motionCards[id].controller.refresh();
        });
    }
    function renderCards() {
        var focused = document.activeElement;
        var focusedCard = focused && focused.closest ? focused.closest(".broll-card") : null;
        var focusKey = focused && focused.getAttribute ? focused.getAttribute("data-card-control") : null;
        var selectionStart = focused && focused.selectionStart, selectionEnd = focused && focused.selectionEnd;
        rememberCardFields(); cardFieldBindings = [];
        var plan = state.plan;
        var cards = el("brollCards");
        if (!plan || renderedPlanId !== plan.id) {
            Object.keys(renderedCards).forEach(function (id) { stopCardPreviews(renderedCards[id]); });
            cards.textContent = ""; renderedCards = {}; motionCards = {}; renderedPlanId = plan && plan.id;
        }
        if (!plan || !Array.isArray(plan.suggestions) || !plan.suggestions.length) {
            renderedCards = {};
            cards.className = "broll-cards empty-state";
            cards.textContent = plan && plan.status === "ready"
                ? "Codex не предложил осмысленных вставок для этого текста."
                : "Предложения появятся после анализа.";
        } else {
            cards.className = "broll-cards";
            if (!Object.keys(renderedCards).length) { cards.textContent = ""; }
            var next = {};
            var seriesKeys = {};
            plan.suggestions.forEach(function (item) {
                if (!item.generationChange) return;
                var sourceId = item.generationReferenceId;
                if (!seriesKeys[sourceId]) {
                    var source = plan.suggestions.find(function (entry) { return entry.id === sourceId; });
                    seriesKeys[sourceId] = [seriesSourceReady(source) ? source.photo.asset.sha256 : null, !!state.photoQueue];
                }
                var asset = photoReady(item);
                seriesKeys[sourceId].push([item.id, item.startSeconds, item.generationChange, item.decision,
                    asset && asset.generationReference && asset.generationReference.sha256, !!(item.insertion && item.insertion.command)]);
            });
            plan.suggestions.forEach(function (item, index) {
                var signature = JSON.stringify([item, index, state.busy, state.searchingAll, state.batchRunning,
                    webPending(), state.cardErrors[item.id], state.localOperation, videoOperation(item), fallbackOperation(item),
                    !!state.webOperations[state.plan.id + ":" + item.id], !!(state.photoQueue && state.photoQueue.advancing && state.photoQueue.currentId === item.id),
                    state.webSupported, seriesKeys[item.generationReferenceId || item.id], motionInserted(item), splitSlide(plan,item)]);
                var previous = renderedCards[item.id];
                // Keep untouched cards mounted during polling, including focus,
                // selected frames, open controls and pending image requests.
                if (previous && previous.signature === signature) {
                    cardFieldBindings = cardFieldBindings.concat(previous.bindings);
                    next[item.id] = previous;
                } else {
                    var bindingStart = cardFieldBindings.length;
                    var previews = new Map();
                    var element = renderCard(item, index, previews, previous && previous.previews);
                    next[item.id] = { element: element, signature: signature, bindings: cardFieldBindings.slice(bindingStart), previews: previews };
                    stopCardPreviews(previous, previews);
                    if (previous) { cards.replaceChild(element, previous.element); }
                    else { cards.appendChild(element); }
                }
            });
            Object.keys(renderedCards).forEach(function (id) {
                if (!next[id]) { stopCardPreviews(renderedCards[id]); cards.removeChild(renderedCards[id].element); }
            });
            renderedCards = next;
            if (focusedCard && focusKey && document.activeElement !== focused) {
                var replacement = document.getElementById(focusedCard.id);
                var control = replacement && replacement.querySelector('[data-card-control="' + focusKey + '"]');
                if (control && !control.disabled) {
                    control.focus({ preventScroll: true });
                    if (typeof selectionStart === "number" && control.setSelectionRange) {
                        control.setSelectionRange(selectionStart, selectionEnd);
                    }
                }
            }
        }
    }
    function refreshActions() {
        // Buttons inside cards are created with a disabled snapshot. Rebuild
        // them whenever busy/search/batch flags change; keep the status text.
        renderCards();
        updateButtons();
        publishProgress();
        void advancePhotoQueue();
    }
    function stopCardPreviews(previous, next) {
        if (!previous || !previous.previews) return;
        previous.previews.forEach(function (entry, key) {
            var media = entry.media || entry.element;
            var retained = next && next.get(key);
            if (retained && (retained.media || retained.element) === media) return;
            if (media && typeof media.pause === 'function') { media.pause(); media.removeAttribute('src'); media.load(); }
        });
    }
    function stageMessage(plan) {
        if (!plan) { return "Синхронизируйте речь выбранного MP4, затем создайте план."; }
        if (plan.status === "preparing_context") { return "Подготовка контекста композиции…"; }
        if (plan.status === "waiting_codex") { return "Codex анализирует синхронизированную речь…"; }
        if (plan.status === "validating_response") { return "Проверка монтажного плана…"; }
        if (plan.status === "ready") { return "Монтажный план готов. Проверьте идеи и реальные результаты поиска."; }
        if (plan.status === "cancelled") { return "Анализ отменён. Композиция не менялась."; }
        return plan.error && plan.error.message ? String(plan.error.message) : "Не удалось создать монтажный план.";
    }
    function coveragePercent(value) {
        var percent = value && typeof value.percent === "number" ? value.percent : NaN;
        return isFinite(percent) && percent >= 0 && percent <= 100
            ? String(Math.round(percent * 10) / 10) + "%" : "—";
    }
    function uncoveredText(value) {
        var intervals = value && Array.isArray(value.uncoveredIntervals) ? value.uncoveredIntervals : [];
        if (!intervals.length) { return "нет"; }
        return intervals.map(function (interval) {
            return formatTime(Number(interval.startSeconds)) + "–" + formatTime(Number(interval.endSeconds));
        }).join(", ");
    }
    function renderCoverage(plan) {
        var coverage = plan && plan.coverage;
        var wrap = el("brollCoverage");
        wrap.hidden = !coverage;
        if (!coverage) { return; }
        el("brollPlannedCoverage").textContent = coveragePercent(coverage.planned);
        el("brollActualCoverage").textContent = coveragePercent(coverage.actual);
        el("brollPlannedGaps").textContent = "Без запланированного B-roll: " + uncoveredText(coverage.planned) + ".";
        el("brollActualGaps").textContent = "Без подтверждённого B-roll: " + uncoveredText(coverage.actual) + ".";
        var warnings = [];
        if (Array.isArray(coverage.overlaps) && coverage.overlaps.length) {
            warnings.push("Пересечения вставок: " + coverage.overlaps.map(function (item) {
                return String(item.firstId) + " / " + String(item.secondId) +
                    " (кадры " + String(item.startFrame) + "–" + String(item.endFrame) + ")";
            }).join(", "));
        }
        if (Array.isArray(coverage.longShots) && coverage.longShots.length) {
            warnings.push("Длинные одиночные вставки: " + coverage.longShots.map(function (item) {
                return String(item.suggestionId) + " (" + String(item.durationSeconds) +
                    " с; ориентир до " + String(item.preferredMaximumSeconds) + " с)";
            }).join(", "));
        }
        var warningNode = el("brollCoverageWarnings");
        warningNode.hidden = warnings.length === 0;
        warningNode.textContent = warnings.join(". ");
    }
    function renderPlan(plan, background) {
        window.AIBrollProfile?.currentPlan(plan);
        var previous = state.plan;
        if (!plan || !previous || previous.id !== plan.id) { state.completedPhase = ""; }
        var finishedPlanning = plan && previous && previous.id === plan.id &&
            PENDING[previous.status] && plan.status === "ready";
        pruneWebDrafts(plan);
        if (state.photoQueue && (!plan || plan.id !== state.photoQueue.planId)) { state.photoQueue = null; }
        if (!plan || state.storedAlignmentPlanId !== plan.id) {
            state.storedAlignment = null;
            state.storedAlignmentPlanId = "";
        }
        if (state.recoveryAlignment && (!plan || state.recoveryAlignment.planId !== plan.id)) {
            state.recoveryAlignment = null;
        }
        state.plan = plan || null;
        if (plan) {
            var nextTarget = targetOf(plan);
            if (state.scopeTarget && nextTarget && (state.scopeTarget.projectFile !== nextTarget.projectFile ||
                    state.scopeTarget.compositionId !== nextTarget.compositionId || state.scopeTarget.layerId !== nextTarget.layerId)) {
                state.scopeAlignment = null;
            }
            state.scopeTarget = nextTarget;
            if (plan.planningScope === "full" || plan.planningScope === "first_half" || plan.planningScope === "second_half") { state.planningScope = plan.planningScope; }
        }
        var badge = el("brollModeBadge");
        badge.textContent = "ПЛАН МОНТАЖА";
        if (plan && plan.composition) {
            el("brollComposition").textContent = String(plan.composition.name || "Композиция");
            el("brollCompositionDuration").textContent = formatTime(Number(plan.composition.durationSeconds));
            el("brollSourceLayer").textContent = plan.sourceLayer ? String(plan.sourceLayer.name || "MP4") : "—";
        }
        var summary = el("brollSummary");
        summary.hidden = !plan || !plan.summary;
        summary.textContent = explanation(plan, "summary");
        renderCoverage(plan);
        var usage = el("brollUsage");
        usage.hidden = !plan || !plan.usage;
        usage.textContent = plan && plan.usage ? "Использование Codex: " + JSON.stringify(plan.usage) : "";
        renderCards();
        if (!background || !previous || !plan || previous.id !== plan.id || previous.status !== plan.status) {
            setStatus(stageMessage(plan), plan && plan.status === "error" ? "error" :
                plan && plan.status === "ready" ? "success" : plan && PENDING[plan.status] ? "loading" : "info",
                null, finishedPlanning ? "planning" : "", plan && plan.error && plan.error.code);
        }
        updateButtons();
        publishProgress();
    }

    function cardState(item) {
        if (isMotion(item)) return motionInserted(item) ? "Анимация в AE" : "Задумка анимации";
        if (state.localOperation && state.localOperation.id === item.id) { return state.localOperation.title; }
        if (item.materialType === "web" && item.insertion && item.insertion.status === "inserted") {
            return "Web-сцена создана по последней проверке AE; после изменений проверьте сцену";
        }
        if (item.insertion && item.insertion.status === "inserted") { return "Вставлено по последней проверке AE"; }
        if (item.insertion && item.insertion.status === "removed") { return "Слой удалён вручную; повторная вставка заблокирована"; }
        if (item.insertion && item.insertion.status === "applying") { return "Применение в AE — требуется проверка"; }
        if (item.insertion && item.insertion.status === "unknown") { return "Вставка требует проверки в After Effects"; }
        if (item.insertion && item.insertion.status === "error") { return "Ошибка вставки"; }
        if (item.insertion && item.insertion.status === "modified") { return "Слой изменён вручную"; }
        if (item.materialType === "none") { return "Дополнительный материал не нужен"; }
        if (isClientMedia(item)) {
            if (item.clientMedia && ['searching', 'downloading'].indexOf(item.clientMedia.status) >= 0) return item.clientMedia.stage || 'Готовим материал клиента…';
            if (item.clientMedia && item.clientMedia.error) return item.clientMedia.error.message;
            if (item.decision === 'approved') return 'Материал клиента одобрен';
            return item.clientMedia && item.clientMedia.selectedId ? 'Выбран файл клиента' : 'Библиотека клиента';
        }
        if (isPhoto(item)) {
            if (item.photo && item.photo.status === "preparing") return item.photo.stage || "Готовим изображение";
            if (item.photo && item.photo.status === "error") return "Ошибка подготовки изображения";
            if (item.photo && item.photo.status === "empty") return "Подходящих вариантов пока нет";
            if (item.photo && item.photo.status === "cancelled") return "Подготовка отменена";
            if (item.photo && item.photo.status === "candidates") return item.photo.selected ? "Выбрано превью Pinterest" : "Варианты Pinterest готовы";
            if (item.decision === "skipped") return "Изображение отклонено";
            if (item.decision === "approved") return "Изображение одобрено";
            if (photoReady(item)) return item.photo.selected ? "Изображение выбрано" : "Изображение готово к просмотру";
            return "Изображение ещё не подготовлено";
        }
        if (item.materialType === "web") {
            if (item.decision === "approved") { return "Web-сцена одобрена"; }
            if (item.web && item.web.status === "preparing") { return item.web.stage || "Подготовка web-сцены"; }
            if (webReady(item)) { return "Web-сцена готова к просмотру"; }
            if (item.web && item.web.status === "skipped") { return "Источник не подходит — сцену можно заменить"; }
            if (item.web && item.web.status === "stale") { return "Параметры изменены — обновите предпросмотр"; }
            if (item.web && item.web.status === "cancelled") { return "Подготовка отменена"; }
            return item.web && item.web.error ? "Ошибка подготовки источника" : "Web-источник ещё не подготовлен";
        }
        if (item.download && item.download.status === "unknown") { return "Итог скачивания неизвестен — повтор заблокирован"; }
        if (item.download && item.download.status === "error") { return "Ошибка скачивания · выбор сохранён"; }
        if (item.download && item.download.status === "downloading") { return "Скачивание"; }
        if (item.download && item.download.status === "downloaded") { return "Скачано, ожидает вставки"; }
        if (item.decision === "approved") { return "Одобрено"; }
        if (item.decision === "skipped") { return "Пропущено"; }
        if (item.selectedVideoId) { return "Выбрано видео"; }
        if (item.search && item.search.status === "searching") { return "Поиск выполняется"; }
        if (item.search && Array.isArray(item.search.items) && item.search.items.length) { return "Найдены варианты · проверьте превью"; }
        if (item.search && item.search.status === "empty") { return "Ничего не найдено"; }
        if (item.search && item.search.status === "error") { return "Ошибка поиска"; }
        return "Поиск ещё не выполнен";
    }
    function renderCard(item, index, previews, previousPreviews) {
        var inserted = item.insertion && item.insertion.status === "inserted" || motionInserted(item);
        var disabled = state.busy || state.searchingAll || state.batchRunning || !!videoOperation(item) || !!fallbackOperation(item) ||
            !!(item.web && item.web.status === "preparing") ||
            !!(item.photo && item.photo.status === "preparing") || !!(item.clientMedia && ['searching', 'downloading'].indexOf(item.clientMedia.status) >= 0) || !!(item.fallback && item.fallback.status === "choosing") ||
            !!(item.insertion && item.insertion.command);
        var card = node("article", "broll-card" + (inserted ? " inserted" :
            item.decision === "approved" ? " approved" : item.decision === "skipped" ? " skipped" : ""));
        card.id = "broll-card-" + String(item.id);
        card.tabIndex = -1;
        card.setAttribute("data-suggestion-id", String(item.id));
        var header = node("div", "broll-card-heading");
        header.appendChild(node("strong", "", "№ " + (index + 1) + " · " + formatTime(item.startSeconds) + " – " + formatTime(item.endSeconds)));
        header.appendChild(node("span", "broll-card-badge", cardState(item)));
        card.appendChild(header);
        if (item.insertion && item.insertion.command) {
            var removeActions = node('div', 'photo-material-actions');
            var removing = item.removal && ['applying', 'unknown'].indexOf(item.removal.status) >= 0;
            if (removing || ['inserted', 'modified', 'removed'].indexOf(item.insertion.status) >= 0) removeActions.appendChild(button(removing ? 'Проверить удаление' : 'Удалить B-roll', 'secondary', function () { void removeInserted(item, removing); }, state.busy || state.searchingAll || state.batchRunning));
            else removeActions.appendChild(button('Проверить вставку', 'secondary', function () { void checkInserted(item); }, state.busy || state.batchRunning));
            if (item.removal && item.removal.error) removeActions.appendChild(node('p', 'warning', item.removal.error.message));
            card.appendChild(removeActions);
        }
        var operation = operationBlock(item);
        card.setAttribute("aria-busy", operation ? "true" : "false");
        if (operation) { card.appendChild(operation); }
        if (!isMotion(item)) card.appendChild(node("p", "broll-idea", "Идея: " + (explanation(item, "visualDescription") || "—")));
        renderImageSeries(card, item);
        renderMaterialChoices(card, item, disabled || motionInserted(item));
        if (item.materialType === "none") {
            card.appendChild(node("p", "hint", explanation(item, "reason") || "На этом фрагменте сохраняем исходный кадр."));
            return card;
        }
        if(!isMotion(item) && item.decision!=="skipped" && state.plan.composition.height>state.plan.composition.width){
            var layoutHint=node("p","hint",splitSlide(state.plan,item) ? "50/50 · вставка сверху, спикер снизу" : "Вставка на весь экран");
            layoutHint.setAttribute("data-broll-layout",splitSlide(state.plan,item)?"split":"full");
            card.appendChild(layoutHint);
        }
        var metadata = disclosure(item, "context", "Текст, обоснование и время");
        metadata.appendChild(node("p", "broll-speech", "Речь: " + String(item.spokenText || "—")));
        var priorityLabels = { high: "высокий", medium: "средний", low: "низкий" };
        if (Object.prototype.hasOwnProperty.call(priorityLabels, item.priority)) {
            metadata.appendChild(node("p", "broll-priority", "Приоритет: " + priorityLabels[item.priority]));
        }
        if (!isMotion(item)) metadata.appendChild(node("p", "broll-reason", "Зачем: " + (explanation(item, "reason") || "—")));
        if (!isMotion(item)) metadata.appendChild(node("p", "broll-card-status", "Запрос: " + String(item.customQuery || (item.search && item.search.queryUsed) ||
            (item.searchQueries && item.searchQueries[0]) || "—")));
        if (item.search && item.search.reviewUsage) metadata.appendChild(node("p", "hint", "Использование Codex для проверки кадров: " + JSON.stringify(item.search.reviewUsage)));
        card.appendChild(metadata);
        var error = state.cardErrors[item.id] || (item.search && item.search.error && item.search.error.message) ||
            (item.download && item.download.error && item.download.error.message) ||
            (item.insertion && item.insertion.error && item.insertion.error.message) ||
            (item.web && item.web.status !== "cancelled" && item.web.error && item.web.error.message) ||
            (item.photo && item.photo.error && item.photo.error.message) ||
            (item.fallback && item.fallback.error && item.fallback.error.message) ||
            (item.seamRepair && item.seamRepair.error && item.seamRepair.error.message);
        if (error && !operation) { card.appendChild(node("p", "broll-card-error", String(error))); }
        if (item.download && item.download.status === "error" && item.selectedVideoId) {
            card.appendChild(node("p", "broll-card-status",
                "Файл не скачан. Выбор сохранён для явного повтора; его можно снять кнопкой под видео."));
        }
        if (state.stockJobs && isStock(item) && item.download && item.download.status === "unknown" &&
                !(item.insertion && item.insertion.command)) {
            card.appendChild(button("Разобрать скачивание", "secondary", async function () {
                var planId = state.plan && state.plan.id;
                var confirmed = await window.AIBrollDialog.confirm(
                    "Проверьте папку B-roll проекта. Если файла нет, сбросьте состояние загрузки. " +
                    "Magnific мог учесть прошлую попытку в лимите. После сброса можно снять выбор или снова одобрить видео.",
                    { title: "Проверка загрузки Magnific", acceptLabel: "Сбросить состояние" });
                if (confirmed && state.plan && state.plan.id === planId) {
                    void mutateCard(item.id, "download/reset", { confirmed: true }, "Состояние сброшено. Выбор видео сохранён.");
                }
            }, disabled));
        }

        var frameDuration = state.plan && state.plan.composition && Number(state.plan.composition.frameDuration);
        var timeRow = node("div", "broll-time-fields");
        var startLabel = node("label", "", "Начало");
        var startInput = node("input", "");
        startInput.type = "text"; startInput.inputMode = "decimal";
        startInput.value = formatTime(item.startSeconds); startInput.disabled = disabled || motionInserted(item);
        bindCardField(item, "start", startInput, JSON.stringify([item.startFrame, item.endFrame]));
        startInput.setAttribute("aria-label", "Вставка " + (index + 1) + ": начало");
        startLabel.appendChild(startInput);
        var endLabel = node("label", "", "Конец");
        var endInput = node("input", "");
        endInput.type = "text"; endInput.inputMode = "decimal";
        endInput.value = formatTime(item.endSeconds); endInput.disabled = disabled || motionInserted(item);
        bindCardField(item, "end", endInput, JSON.stringify([item.startFrame, item.endFrame]));
        endInput.setAttribute("aria-label", "Вставка " + (index + 1) + ": конец");
        endLabel.appendChild(endInput);
        timeRow.appendChild(startLabel); timeRow.appendChild(endLabel);
        timeRow.appendChild(button("Сохранить время", "secondary", function () {
            if (motionInserted(item)) return;
            var start = parseTime(startInput.value); var end = parseTime(endInput.value);
            if (start === null || end === null || !isFinite(frameDuration) || frameDuration <= 0) {
                setStatus("Укажите время в формате MM:SS.mmm или HH:MM:SS.mmm.", "error", card.id); return;
            }
            var startFrame = Math.round(start / frameDuration);
            var endFrame = Math.round(end / frameDuration);
            if (startFrame < 0 || endFrame <= startFrame ||
                    endFrame * frameDuration > Number(state.plan.composition.durationSeconds) + 1e-7) {
                setStatus("Конец должен быть позже начала и не выходить за композицию.", "error", card.id); return;
            }
            void mutateCard(item.id, "timing", { startFrame: startFrame, endFrame: endFrame }, "Время вставки сохранено.");
        }, disabled || motionInserted(item)));
        metadata.appendChild(timeRow);
        if (isMotion(item)) { renderMotionContent(card, item, disabled); return card; }
        if (item.materialType === "web") {
            renderWebContent(card, item, disabled);
            return card;
        }
        if (isClientMedia(item)) { renderLibraryContent(card, item, disabled, previews, previousPreviews); return card; }
        if (isPhoto(item)) { renderPhotoContent(card, item, disabled); return card; }

        var queryRow = node("div", "broll-query-row");
        var queryInput = node("input", "");
        queryInput.type = "search"; queryInput.maxLength = 200;
        queryInput.value = String(item.customQuery || (item.search && item.search.queryUsed) ||
            (item.searchQueries && item.searchQueries[0]) || "");
        queryInput.disabled = disabled;
        bindCardField(item, "query", queryInput);
        queryInput.setAttribute("aria-label", "Вставка " + (index + 1) + ": поисковый запрос");
        queryRow.appendChild(queryInput);
        queryRow.appendChild(button("Найти другие", "secondary", function () {
            var query = queryInput.value.trim();
            if (!query || query.length > 200) { setStatus("Введите поисковый запрос до 200 символов.", "error", card.id); return; }
            void mutateCard(item.id, "search", { query: query }, "Поиск завершён. Просмотрите реальные варианты.", unifiedPlan(state.plan) ? 240000 : 90000);
        }, disabled || (unifiedPlan(state.plan) && (videoPending() || webPending() || fallbackPending()))));
        card.appendChild(queryRow);

        var results = node("div", "broll-video-list");
        if (item.search && Array.isArray(item.search.items)) {
            var visibleVideos = item.search.items.slice(0, 4);
            var selectedVideo = item.search.items.find(function (video) {
                return Number(video.id) === Number(item.selectedVideoId);
            });
            if (selectedVideo && visibleVideos.length === 4 &&
                    !visibleVideos.some(function (video) { return Number(video.id) === Number(selectedVideo.id); })) {
                visibleVideos[3] = selectedVideo;
            }
            visibleVideos.forEach(function (video) {
                results.appendChild(renderVideo(item, video, disabled, previews, previousPreviews));
            });
        }
        card.appendChild(results);
        var actions = node("div", "broll-card-controls");
        actions.appendChild(button("К началу", "secondary", function () { void seek(item); }, false));
        actions.appendChild(button("Одобрить", "secondary", function () {
            void approveVideo(item);
        }, disabled || !item.selectedVideoId || item.decision === "approved"));
        actions.appendChild(button("Пропустить", "secondary", function () {
            void mutateCard(item.id, "approve", { approved: false }, "Предложение пропущено.");
        }, disabled || item.decision === "skipped"));
        if (inserted || (item.insertion && item.insertion.command)) {
            var needsRecovery = item.insertion && ["applying", "unknown"].indexOf(item.insertion.status) >= 0;
            actions.appendChild(button(needsRecovery ? "Уточнить результат" : "Проверить слой", "secondary", function () { void checkInserted(item); },
                state.busy || state.searchingAll || state.batchRunning));
        }
        card.appendChild(actions);
        return card;
    }

    var photoPreviewCache = {};
    var libraryThumbs = {};
    async function chooseLibraryClient(force) {
        var planId = state.plan.id;
        if (state.plan.clientBinding && !force && (!window.AIBrollProfile || window.AIBrollProfile.matches(state.plan.targetProjectFile,state.plan.clientBinding))) return true;
        var health = await AIBrollHelper.requestJson('/health', { timeout: 5000 });
        if (!health || health.clientMedia !== 'trends-library-v1') throw new Error('Обновите и перезапустите Helper: нужен модуль библиотеки клиента.');
        var context = await AIBrollHelper.requestJson(planPath() + '/library/client', { timeout: 60000 });
        if (!state.plan || state.plan.id !== planId) return false;
        if (context.binding && !force && (!window.AIBrollProfile || window.AIBrollProfile.matches(state.plan.targetProjectFile,context.binding))) { state.plan.clientBinding = context.binding; return true; }
        if (!window.AIBrollDialog || typeof window.AIBrollDialog.chooseClient !== 'function') throw new Error('Перезагрузите панель: окно выбора клиента не загрузилось.');
        var client = await window.AIBrollDialog.chooseClient(context.clients || [], context.binding && context.binding.clientId);
        if (!client || !state.plan || state.plan.id !== planId) return false;
        var response = await request(planPath() + '/library/client', { clientId: client.clientId, confirmed: true }, 60000);
        if (!state.plan || state.plan.id !== planId) return false;
        window.AIBrollProfile?.rememberLibrary(response.plan.targetProjectFile,response.plan.clientBinding);
        renderPlan(response.plan); return true;
    }
    async function changeLibraryClient(id) {
        if (state.busy || state.batchRunning || webPending()) return;
        state.busy = true; refreshActions();
        try { if (await chooseLibraryClient(true)) setStatus('Клиент выбран. Уточните запрос и нажмите «Найти в библиотеке».', 'info', 'broll-card-' + id); }
        catch (error) { setStatus(messageOf(error), 'error', 'broll-card-' + id); }
        finally { state.busy = false; refreshActions(); }
    }
    async function prepareLibraryCard(id, replaceId, query, filter) {
        if (!state.plan || state.busy || state.batchRunning || state.searchingAll || webPending()) return { deferred: true };
        var planId = state.plan.id, accepted = false;
        state.cancelRequested = false;
        state.busy = true; state.localOperation = { id: id, kind: 'search', startedAt: Date.now(), title: 'Подбираем вставки клиента…' }; refreshActions();
        try {
            if (!await chooseLibraryClient(false)) return { deferred: true };
            if (!state.plan || state.plan.id !== planId) return { stale: true };
            var body = { confirmed: true, filter: filter || 'all' };
            if (query !== undefined) body.query = query;
            if (replaceId) body.replaceId = replaceId;
            var response = await request(cardPath(id) + '/library/prepare', body, 20000);
            if (!state.plan || state.plan.id !== planId) return { stale: true };
            if (state.cancelRequested) response = await request(planPath() + '/cancel', {}, 15000);
            renderPlan(response.plan); accepted = true; delete state.cardErrors[id]; return { accepted: true };
        } catch (error) { state.cardErrors[id] = messageOf(error); setStatus(messageOf(error), 'error', 'broll-card-' + id); return { error: error }; }
        finally { state.busy = false; state.localOperation = null; refreshActions(); if (accepted) schedulePoll(); }
    }
    var libraryPlayers = {};
    function inlineLibraryPlayer(item, file, previews, previousPreviews) {
        var key = 'client:' + file.clientId + ':' + file.id, previous = previousPreviews && previousPreviews.get(key);
        if (previous) { previews.set(key, previous); return previous.element; }
        var frame = node('div', 'client-inline-frame'), media = node(file.kind === 'video' ? 'video' : 'img', 'photo-material-image client-inline-media');
        var hint = node('p', 'hint', 'Подключаем сетевое превью…'), retry = button('Обновить превью', 'secondary', function () { load(true); }, false);
        retry.hidden = true;
        if (file.kind === 'video') { media.controls = true; media.preload = 'none'; media.muted = true; media.setAttribute('playsinline', ''); media.setAttribute('aria-label', 'Превью видео ' + file.name); }
        else media.alt = 'Превью фото ' + file.name;
        media.addEventListener('error', function () { hint.hidden = false; hint.textContent = 'Превью недоступно или формат не поддерживается плеером. Повторите подключение вручную.'; retry.hidden = false; });
        if (file.kind === 'video') media.addEventListener('play', function () {
            if (typeof document.querySelectorAll === 'function') Array.prototype.forEach.call(document.querySelectorAll('video.client-inline-media'), function (other) { if (other !== media) other.pause(); });
        });
        function load(refresh) {
            hint.hidden = false; retry.hidden = true; hint.textContent = 'Подключаем сетевое превью…';
            if (refresh) { delete libraryPlayers[key]; delete libraryThumbs[key]; }
            if (!libraryPlayers[key]) libraryPlayers[key] = request(cardPath(item.id) + '/library/preview', { fileId: file.id, refresh: refresh === true }, 30000).then(function (result) {
                if (!/^http:\/\/127\.0\.0\.1:49361\/library\/play\/[A-Za-z0-9_-]{32}$/.test(result.playUrl || '')) throw new Error('Helper не вернул безопасный адрес просмотра.'); return result.playUrl;
            });
            libraryPlayers[key].then(function (url) { media.src = url; hint.hidden = true; }, function (error) { hint.textContent = messageOf(error); retry.hidden = false; });
            if (file.kind === 'video') {
                if (!libraryThumbs[key]) libraryThumbs[key] = AIBrollHelper.requestJson(cardPath(item.id) + '/library/thumb?fileId=' + encodeURIComponent(file.id), { timeout: 15000 }).then(function (result) {
                    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(result.dataUrl || '')) throw new Error('Обложка недоступна'); return result.dataUrl;
                });
                libraryThumbs[key].then(function (data) { media.poster = data; }, function () {});
            }
        }
        frame.appendChild(media); frame.appendChild(hint); frame.appendChild(retry); load(false);
        previews.set(key, { element: frame, media: media }); return frame;
    }
    function renderLibraryContent(card, item, disabled, previews, previousPreviews) {
        var cm = item.clientMedia || {}, binding = state.plan.clientBinding;
        var previousClient = cm.clientId && cm.clientId !== (binding && binding.clientId);
        var heading = node('div', 'photo-material-actions'); heading.appendChild(node('strong', '', previousClient ? 'Материал прежнего клиента' : binding ? 'Клиент: ' + binding.name : 'Клиент проекта ещё не выбран'));
        heading.appendChild(button(binding ? 'Сменить клиента' : 'Выбрать клиента', 'secondary', function () { void changeLibraryClient(item.id); }, disabled || webPending())); card.appendChild(heading);
        if (previousClient) card.appendChild(node('p', 'hint', (binding ? 'Текущий клиент проекта: ' + binding.name + '. ' : 'Клиент проекта не выбран. ') + 'Ранее вставленный материал сохранён и относится к прежнему клиенту.'));
        var query = node('input', 'input'); query.type = 'search'; query.maxLength = 240; query.value = cm.queryMode === 'context' ? '' : cm.query || '';
        query.placeholder = 'Оставьте пустым для подбора по смыслу фрагмента';
        query.setAttribute('aria-label', 'Запрос в библиотеке клиента'); query.disabled = disabled; bindCardField(item, 'library-query', query); card.appendChild(query);
        card.appendChild(node('p', 'hint', 'Свой запрос имеет приоритет. Поиск запускается кнопкой.'));
        var filter = node('select', 'input'); filter.setAttribute('aria-label', 'Тип файлов клиента');
        [['all', 'Видео и фото'], ['video', 'Только видео'], ['photo', 'Только фото']].forEach(function (value) { var option = node('option', '', value[1]); option.value = value[0]; filter.appendChild(option); });
        filter.value = cm.filter || 'all'; filter.disabled = disabled; bindCardField(item, 'library-filter', filter); card.appendChild(filter);
        if (cm.message) card.appendChild(node('p', 'hint', cm.message));
        if (cm.error) card.appendChild(node('p', 'warning', cm.error.message));
        var grid = node('div', 'photo-options');
        (cm.variants || []).forEach(function (file, index) {
            var chosen = cm.selectedId === file.id, option = node('div', 'photo-material photo-option' + (chosen ? ' selected' : ''));
            option.appendChild(inlineLibraryPlayer(item, file, previews, previousPreviews));
            var copy = node('div', 'photo-material-copy'); copy.appendChild(node('strong', '', 'Вариант ' + (index + 1) + ' · ' + (file.kind === 'video' ? 'Видео' : 'Фото')));
            copy.appendChild(node('p', '', file.name)); copy.appendChild(node('p', '', file.reason || file.description));
            copy.appendChild(node('p', 'hint', (file.width && file.height ? file.width + ' × ' + file.height : '') + (file.kind === 'video' && file.durationSeconds ? ' · ' + file.durationSeconds + ' с' : ''))); option.appendChild(copy);
            var actions = node('div', 'photo-material-actions');
            actions.appendChild(button(chosen ? 'Снять выбор' : 'Выбрать', 'secondary', function () { void mutateCard(item.id, 'library/select', { fileId: file.id, selected: !chosen }, chosen ? 'Выбор снят.' : 'Файл клиента выбран. Одобрите его перед вставкой.'); }, disabled));
            actions.appendChild(button('Заменить этот вариант', 'secondary', function () { void prepareLibraryCard(item.id, file.id, query.value.trim(), filter.value); }, disabled || webPending()));
            option.appendChild(actions); grid.appendChild(option);
        });
        if (grid.children.length) card.appendChild(grid);
        else card.appendChild(node('p', 'hint', 'Codex подберёт до четырёх подходящих вертикальных файлов из актуальной библиотеки клиента.'));
        var actions = node('div', 'photo-material-actions');
        actions.appendChild(button(cm.variants && cm.variants.length ? 'Заменить все варианты' : 'Найти в библиотеке', 'primary', function () { void prepareLibraryCard(item.id, null, query.value.trim(), filter.value); }, disabled || webPending()));
        actions.appendChild(button('Одобрить выбранное', 'secondary', function () { void mutateCard(item.id, 'approve', { approved: true }, 'Материал клиента одобрен. Подтвердите вставку внизу панели.'); }, disabled || !cm.selectedId || item.decision === 'approved'));
        actions.appendChild(button('К началу', 'secondary', function () { void seek(item); }, false)); card.appendChild(actions);
    }
    function renderPhotoContent(card, item, disabled) {
        var photo = item.photo || {}, asset = photoReady(item) && photo.asset;
        var variants = Array.isArray(photo.variants) ? photo.variants : asset ? [asset] : [];
        var source = item.generationChange && state.plan.suggestions.find(function (entry) { return entry.id === item.generationReferenceId; });
        var staleEdit = !!item.generationChange && !!asset && !seriesFrameReady(item, source);
        var pinterest = item.materialType === "imageSearch" && state.plan.photoMode !== "generate";
        var pinterestQuery = null;
        if (pinterest) {
            var queryRow = node("div", "broll-query");
            pinterestQuery = node("input", "input"); pinterestQuery.type = "search"; pinterestQuery.maxLength = 240;
            pinterestQuery.value = photo.query || item.sourceQuery || item.searchQueries && item.searchQueries[0] || "";
            pinterestQuery.disabled = disabled;
            pinterestQuery.setAttribute("aria-label", "Запрос Pinterest");
            bindCardField(item, "pinterest-query", pinterestQuery);
            queryRow.appendChild(pinterestQuery);
            queryRow.appendChild(button("Войти в Pinterest", "secondary", function () {
                void request("/pinterest/connect", {}, 30000).then(function (response) {
                    setStatus(response.message, "info", card.id);
                }, function (error) { setStatus(messageOf(error), "error", card.id, "", error.code); });
            }, disabled));
            card.appendChild(queryRow);
        }
        if (photo.message) card.appendChild(node("p", "hint", String(photo.message)));
        if (photo.warning) card.appendChild(node("p", "warning", String(photo.warning)));
        var grid = node("div", "photo-options");
        variants.forEach(function (variant, index) {
            var optionId = variant.variantId || variant.sha256;
            var selected = photo.selected && photo.asset && photo.asset.sha256 === variant.sha256;
            var rejected = (photo.rejectedVariantIds || []).indexOf(optionId) >= 0;
            var preview = node("div", "photo-material photo-option" + (selected ? " selected" : "") + (rejected ? " rejected" : ""));
            var candidate = variant.kind === "pinterest-preview";
            var image = node("img", "photo-material-image"); image.alt = candidate ? variant.title || "Превью Pinterest" : "Подготовленное вертикальное изображение";
            var previewStatus = node("p", "hint", "Загружаем превью…");
            preview.appendChild(image); preview.appendChild(previewStatus);
            var planId = state.plan.id, key = planId + ":" + item.id + ":" + String(variant.sha256);
            var previewRoute = cardPath(item.id) + "/photo/preview?variantId=" + encodeURIComponent(optionId);
            if (!photoPreviewCache[key]) {
                photoPreviewCache[key] = AIBrollHelper.requestJson(previewRoute, { timeout: 15000 }).then(function (response) {
                    if (!response || typeof response.dataUrl !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(response.dataUrl) ||
                            (candidate ? response.width !== variant.width || response.height !== variant.height : response.width !== 1080 || response.height !== 1920)) throw new Error("Помощник не вернул корректное превью изображения.");
                    return response.dataUrl;
                });
            }
            photoPreviewCache[key].then(function (value) { image.src = value; previewStatus.hidden = true; }, function (error) {
                delete photoPreviewCache[key]; previewStatus.textContent = "Превью недоступно: " + messageOf(error);
            });
            image.addEventListener("error", function () { previewStatus.hidden = false; previewStatus.textContent = "Не удалось отобразить превью изображения."; });
            var copy = node("div", "photo-material-copy");
            copy.appendChild(node("strong", "", "Вариант " + (index + 1) + " · " + (variant.generated ? "AI-иллюстрация" : candidate ? "Pinterest · превью" : "Фотография")));
            copy.appendChild(node("p", "", String(variant.reason || explanation(item, "reason") || "Просмотрите изображение перед выбором.")));
            if (variant.warning) copy.appendChild(node("p", "warning", String(variant.warning)));
            if (variant.generated) copy.appendChild(node("p", "hint", "Сгенерированная иллюстрация, не реальный проект клиента."));
            else {
                copy.appendChild(node("p", "hint", String(variant.sourceLabel || "Источник фотографии")));
                var url = safeHttps(variant.sourceUrl);
                if (url) copy.appendChild(button("Открыть источник", "secondary", function () { AIBrollCEP.openExternal(url); }, false));
            }
            preview.appendChild(copy);
            var choose = node("div", "photo-material-actions");
            choose.appendChild(button(selected ? "Снять выбор" : "Выбрать", "secondary", function () {
                void mutateCard(item.id, "photo/select", { selected: !selected, variantId: optionId }, selected ? "Выбор изображения снят." : candidate ? "Превью выбрано. Скачайте изображение в проект." : "Изображение выбрано. Одобрите его перед вставкой.");
            }, disabled || rejected || staleEdit));
            choose.appendChild(button(rejected ? "Вернуть вариант" : "Отклонить", "secondary", function () {
                void mutateCard(item.id, "photo/select", { rejected: !rejected, variantId: optionId }, rejected ? "Вариант снова доступен для выбора." : "Вариант отклонён. Остальные варианты сохранены.");
            }, disabled));
            preview.appendChild(choose); grid.appendChild(preview);
        });
        if (variants.length) card.appendChild(grid);
        else {
            card.appendChild(node("p", "hint", item.generationChange ? "Подготовим один кадр с указанным изменением." : (item.materialType === "imageGeneration" || state.plan.photoMode === "generate")
                ? "Подготовим до четырёх разных AI-изображений для вашего выбора."
                : "Ищем четыре разных вертикальных изображения Pinterest. Если подходящих пока мало, просматриваем выдачу дальше. В проект скачивается только выбранное изображение."));
        }
        var actions = node("div", "photo-material-actions");
        var willGenerate = item.materialType === "imageGeneration" || state.plan.photoMode === "generate";
        var prepareLabel = item.generationChange ? (variants.length ? "Переделать этот кадр" : "Подготовить этот кадр") :
            variants.length ? willGenerate ? "Сгенерировать 4 других" : "Заменить варианты" : willGenerate ? "Подготовить 4 варианта" : "Найти в Pinterest";
        actions.appendChild(button(prepareLabel, "primary", function () {
            void preparePhotoCard(item.id, false, false, pinterestQuery && pinterestQuery.value.trim());
        }, disabled || webPending() || videoPending() || fallbackPending() || !!item.generationChange && !seriesSourceReady(source)));
        if (pinterest && photo.asset && photo.asset.kind === "pinterest-preview") {
            actions.appendChild(button("Скачать выбранное в проект", "primary", function () {
                void mutateCard(item.id, "photo/download", { confirmed: true, variantId: photo.asset.variantId }, "Скачиваем выбранное изображение…").then(function () { schedulePoll(); });
            }, disabled || !photo.selected || photo.status === "preparing"));
        }
        if (!willGenerate) actions.appendChild(button("Сгенерировать 4 других", "secondary", function () { void preparePhotoCard(item.id, true, false); }, disabled || webPending() || videoPending() || fallbackPending()));
        actions.appendChild(button("Одобрить изображение", "secondary", function () {
            void mutateCard(item.id, "approve", { approved: true }, "Изображение одобрено. Подтвердите вставку внизу панели.");
        }, disabled || staleEdit || !asset || !photo.selected || item.decision === "approved"));
        actions.appendChild(button("К началу", "secondary", function () { void seek(item); }, false));
        if (item.insertion && item.insertion.command) actions.appendChild(button(
            ["applying", "unknown"].indexOf(item.insertion.status) >= 0 ? "Уточнить результат" : "Проверить слой", "secondary",
            function () { void checkInserted(item); }, state.busy || state.searchingAll || state.batchRunning));
        card.appendChild(actions);
    }
    async function preparePhotoCard(id, generate, automatic, pinterestQuery) {
        if (!state.plan || state.plan.status !== "ready" || state.busy || state.searchingAll || state.batchRunning || webPending() || videoPending() || fallbackPending()) return { deferred: true };
        var item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
        if (!isPhoto(item) || isClientMedia(item) || item.insertion && item.insertion.command) return { deferred: true };
        var planId = state.plan.id, accepted = false;
        state.busy = true; refreshActions();
        try {
            if (!generate && item.materialType === "imageSearch" && state.plan.photoMode !== "generate") {
                var photoHealth = await AIBrollHelper.requestJson("/health", { timeout: 5000 });
                if (!photoHealth || photoHealth.photoSearch !== "pinterest-browser-v2-portrait") {
                    throw new Error("Запущен старый Helper без поиска вертикальных изображений Pinterest. Обновите и перезапустите Helper, затем подключите панель заново.");
                }
            }
            if (!automatic && (generate || item.materialType === "imageGeneration" || state.plan.photoMode === "generate")) {
                if (!window.AIBrollDialog) throw new Error("Не загрузилось окно подтверждения. Перезапустите панель.");
                var prompt = item.generationChange ? "Подготовить один кадр серии из выбранного исходника? Изменение: " + item.generationChange + ". Это одна генерация Codex. Вставка выполняется отдельно." :
                    "Создать четыре разных AI-изображения через вашу авторизацию Codex? Это четыре генерации и расход лимита. Подходящих результатов может быть меньше. Текущее одобрение будет снято; вставка выполняется отдельно после выбора и подтверждения.";
                if (!await window.AIBrollDialog.confirm(prompt)) return;
            }
            if (!state.plan || state.plan.id !== planId) return { stale: true };
            if (!automatic) state.cancelRequested = false;
            if (generate && item.materialType === "imageSearch" && (unifiedPlan(state.plan) || item.materialTypeOverride === true)) {
                var changed = await request(cardPath(id) + "/material", { materialType: "imageGeneration", confirmed: true });
                if (!state.plan || state.plan.id !== planId) return { stale: true };
                if (!changed.plan || changed.plan.id !== planId) throw new Error("Не удалось переключить карточку на AI-изображение.");
                renderPlan(changed.plan);
                item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
                if (!item || item.materialType !== "imageGeneration") throw new Error("Помощник не подтвердил тип изображения.");
            }
            state.localOperation = { id: id, kind: "photo", startedAt: Date.now(), title: generate ? "Начинаем генерацию изображения…" : "Готовим изображение…" };
            refreshActions(); setStatus(state.localOperation.title, "loading", "broll-card-" + id);
            var photoRequest = { confirmed: true, generate: generate === true };
            if (pinterestQuery !== undefined && pinterestQuery !== null) photoRequest.query = pinterestQuery;
            var response = await request(cardPath(id) + "/photo/prepare", photoRequest, 20000);
            if (!state.plan || state.plan.id !== planId) return { stale: true };
            if (!response.plan || response.plan.id !== planId) throw new Error("Помощник не вернул задачу подготовки изображения.");
            renderPlan(response.plan, true); accepted = true;
            if (automatic && state.cancelRequested) {
                // A cancellation can arrive while the initial POST is still in
                // flight. Cancel the accepted job instead of starting its sibling.
                var stopped = await request("/broll/plans/" + encodeURIComponent(planId) + "/cancel", {}, 15000);
                if (state.plan && state.plan.id === planId && stopped.plan) renderPlan(stopped.plan);
            }
            return { accepted: true };
        } catch (error) {
            if (state.plan && state.plan.id === planId) {
                state.cardErrors[id] = messageOf(error); setStatus(messageOf(error), "error", "broll-card-" + id, "", error.code);
            }
            return { error: safeError(error) };
        } finally {
            state.localOperation = null; state.busy = false;
            if (accepted) { delete state.cardErrors[id]; schedulePoll(); }
            refreshActions();
        }
    }

    var webPreviewCache = {};
    function webHighlightChoice(web) {
        var chosen = web.decision.highlight || (web.originalDecision && web.originalDecision.highlight);
        if (chosen) { return { highlight: chosen, derived: false }; }
        var quote = web.decision.evidenceText;
        if (typeof quote !== "string" || !quote.trim()) {
            return { reason: "Для этой сцены Codex не выбрал подтверждённый текст акцента. Нажмите «Обновить источник», чтобы заново подобрать короткий текст на снимке." };
        }
        if (quote.length > 100) {
            return { reason: "В этой сцене найдена длинная цитата, но короткий акцент не выбран. Нажмите «Обновить источник», чтобы подобрать короткий текст для выделения." };
        }
        function normalized(value) { return String(value).replace(/\s+/g, " ").trim(); }
        var selected = web.decision.blockIds || [];
        var block = (web.snapshot.blocks || []).find(function (entry) {
            return selected.indexOf(entry.id) >= 0 && typeof entry.text === "string" &&
                normalized(entry.text).indexOf(normalized(quote)) >= 0;
        });
        if (!block) {
            return { reason: "Короткая цитата не найдена целиком в выбранном блоке снимка. Нажмите «Обновить источник», чтобы проверить текст заново." };
        }
        // This is an exact, already validated evidence quote, not a truncated
        // paragraph. The Helper measures its DOM Range before saving the scene.
        return { derived: true, highlight: { blockId: block.id, text: quote, occurrence: 0,
            style: "underline", wordIndex: null } };
    }
    // Drafts are tied to the exact saved scene. A new manifest must never
    // inherit adjustments made for older pixels or geometry.
    var webAdjustmentDrafts = {};
    function webDraftKey(planId, itemId) { return String(planId) + ":" + String(itemId); }
    function pruneWebDrafts(plan) {
        Object.keys(webAdjustmentDrafts).forEach(function (key) {
            var draft = webAdjustmentDrafts[key];
            var item = plan && plan.id === draft.planId && Array.isArray(plan.suggestions) && plan.suggestions.find(function (entry) { return entry.id === draft.itemId; });
            if (!item || !item.web || !item.web.manifest || item.web.manifest.fingerprint !== draft.fingerprint) {
                delete webAdjustmentDrafts[key];
            }
        });
    }
    function renderWebContent(card, item, disabled) {
        var web = item.web || {}, manifest = web.manifest;
        var sourceRow = node("div", "broll-query-row");
        var source = node("input", ""); source.type = "url"; source.maxLength = 2048;
        source.placeholder = "URL для уточнения (необязательно: источник найдёт Codex)";
        source.value = manifest && manifest.source ? manifest.source.url : "";
        bindCardField(item, "url", source, JSON.stringify([source.value, manifest && manifest.fingerprint]));
        source.disabled = disabled; source.setAttribute("aria-label", "Публичный URL web-источника");
        sourceRow.appendChild(source);
        var preparing = !!operationFor(item);
        sourceRow.appendChild(button(preparing ? "Подготовка источника…" : manifest ? "Обновить источник" : "Подготовить источник", "secondary", function () {
            void prepareWebCard(item.id, source.value.trim(), null, false);
        }, disabled || webPending() || videoPending() || fallbackPending()));
        card.appendChild(sourceRow);
        card.appendChild(button("Найти 5 других источников", "secondary", function () {
            void prepareWebCard(item.id, "", null, false, undefined, true);
        }, disabled || webPending() || videoPending() || fallbackPending()));
        if (web.sourceSearchNotice) { card.appendChild(node("p", "hint web-source-notice", web.sourceSearchNotice)); }
        if (manifest) {
            var sourceDetails = disclosure(item, "source", "Источник, цитата и подробности");
            sourceDetails.appendChild(node("p", "", manifest.source.title + " · " + manifest.source.url));
            card.appendChild(button("Открыть источник", "secondary", function () {
                try { var sourceUrl = new URL(manifest.source.url); if (sourceUrl.protocol === "http:" || sourceUrl.protocol === "https:") { AIBrollCEP.openExternal(sourceUrl.href); } }
                catch (_) { setStatus("Адрес источника некорректен.", "error", card.id); }
            }, false));
            var evidenceLabels = { supported: "Подтверждено источником", partial: "Подтверждено частично",
                contradicted: "Источник противоречит фразе", not_found: "Подтверждение не найдено", unavailable: "Источник недоступен",
                not_applicable: "Показ ресурса без проверки утверждения" };
            card.appendChild(node("strong", manifest.evidenceStatus === "partial" ? "broll-card-error" : "",
                evidenceLabels[manifest.evidenceStatus] || manifest.evidenceStatus));
            sourceDetails.appendChild(node("p", "", manifest.evidenceExplanation || ""));
            sourceDetails.appendChild(node("blockquote", "web-evidence", manifest.evidenceText || ""));
            card.appendChild(sourceDetails);
            var actionNames = { scroll: "Прокрутка", hold: "Пауза", zoom: "Приближение", highlight: "Выделение" };
            sourceDetails.appendChild(node("p", "", "Показ: " + (manifest.actions || []).map(function (action) {
                return (actionNames[action.type] || action.type) + " · " +
                    ((action.endFrame - action.startFrame) * manifest.frameDuration).toFixed(1) + " с";
            }).join(" → ")));
            if (manifest.motion && manifest.motion.kind === "captured_region_scroll") {
                card.appendChild(node("p", "hint", manifest.motion.version === "2.0"
                    ? "Прокрутка и приближение к выделенному фрагменту с паузой для чтения. Движение ограничено сохранённым PNG."
                    : "Плавная прокрутка сохранённого изображения с небольшим увеличением. Содержимое сайта за пределами PNG не показывается."));
            }
            if (web.usage) { sourceDetails.appendChild(node("p", "hint", "Использование Codex для страницы: " + JSON.stringify(web.usage))); }
            if (manifest.warnings && manifest.warnings.length) { card.appendChild(node("p", "hint web-geometry-warning", "Ограничения кадра: " + manifest.warnings.join(" "))); }
            var previews = node("div", "web-scene-preview");
            var figure = node("figure", "");
            var image = node("img", "web-preview-image");
            var caption = node("figcaption", "hint");
            var previewError = node("p", "broll-card-error");
            var stages = node("div", "web-preview-stages");
            var choices = [];
            var selectedPreview = 0;
            var previewKey = state.plan.id + ":" + item.id;
            ["start", "target", "end"].forEach(function (name, index) {
                var metadata = web.previews && web.previews[name];
                var digest = metadata && metadata.sha256;
                var existing = typeof digest === "string" && /^[a-f0-9]{64}$/i.test(digest)
                    ? choices.find(function (choice) { return choice.digest === digest; }) : null;
                var label = ["Начало", "Целевой фрагмент", "Финал"][index];
                if (existing) { existing.label += " / " + label; }
                else { choices.push({ name: name, label: label, digest: digest }); }
            });
            stages.appendChild(node("strong", "", "Одна Web-сцена"));
            stages.appendChild(node("p", "hint", "Контрольные кадры показывают этапы одной вставки. Переключение не запускает новый поиск или анализ."));
            if (choices.length < 3) {
                stages.appendChild(node("p", "hint", "Одинаковые кадры объединены: во время паузы изображение и выделение остаются на экране."));
            }
            var controls = node("div", "web-preview-controls");
            function showPreview(choice) {
                state.previewStages[previewKey] = { fingerprint: manifest.fingerprint, name: choice.name };
                var requestNumber = ++selectedPreview;
                choices.forEach(function (entry) {
                    entry.control.setAttribute("aria-pressed", entry === choice ? "true" : "false");
                });
                image.alt = choice.label;
                image.hidden = true;
                caption.textContent = choice.label + " · загрузка сохранённого кадра…";
                previewError.textContent = "";
                var cacheKey = manifest.fingerprint + ":" + choice.name;
                function show(data) {
                    if (requestNumber !== selectedPreview) { return; }
                    image.src = data; image.hidden = false; caption.textContent = choice.label;
                }
                if (webPreviewCache[cacheKey]) { show(webPreviewCache[cacheKey]); return; }
                AIBrollHelper.requestJson(cardPath(item.id) + "/web/preview/" + choice.name, { timeout: 20000 }).then(function (result) {
                    if (typeof result.image !== "string" || result.image.indexOf("data:image/png;base64,") !== 0) { throw new Error("Некорректный PNG"); }
                    if (Object.keys(webPreviewCache).length > 30) { webPreviewCache = {}; }
                    webPreviewCache[cacheKey] = result.image; show(result.image);
                }).catch(function (error) {
                    if (requestNumber !== selectedPreview) { return; }
                    caption.textContent = choice.label;
                    previewError.textContent = "Не удалось показать сохранённый кадр: " + messageOf(error);
                });
            }
            choices.forEach(function (choice) {
                choice.control = button(choice.label, "secondary", function () { showPreview(choice); }, false);
                controls.appendChild(choice.control);
            });
            figure.appendChild(image); figure.appendChild(caption); figure.appendChild(previewError);
            stages.appendChild(controls); previews.appendChild(figure); previews.appendChild(stages);
            card.appendChild(previews);
            var savedStage = state.previewStages[previewKey];
            showPreview(choices.find(function (choice) {
                return savedStage && savedStage.fingerprint === manifest.fingerprint && savedStage.name === choice.name;
            }) || choices[0]);
            card.appendChild(node("p", "hint", "Это локальный предпросмотр геометрии. Совпадение с рендером After Effects ещё требует визуальной проверки."));
            if (web.decision && web.snapshot) {
                var details = disclosure(item, "web-adjustments", "Оформление и движение (без нового анализа Codex)");
                details.className = "web-adjustments";
                var draftKey = webDraftKey(state.plan.id, item.id);
                var draft = webAdjustmentDrafts[draftKey];
                if (draft && draft.fingerprint !== manifest.fingerprint) { delete webAdjustmentDrafts[draftKey]; draft = null; }
                var pendingNotice = node("p", "hint web-adjustments-pending");
                pendingNotice.setAttribute("aria-live", "polite"); details.appendChild(pendingNotice);
                if (item.insertion && item.insertion.command) {
                    details.appendChild(node("p", "hint", "Сцена уже вставлена. Эти настройки меняют подготовленный предпросмотр; для существующей сцены измените движение в After Effects. Автоматическая замена отключена."));
                }
                function field(label, value, min, max, step, container) {
                    var control = node("input", ""); control.type = "number"; control.value = String(value); control.min = String(min); control.max = String(max); control.step = String(step || 1); control.disabled = disabled;
                    var wrapper = node("label", "", label); wrapper.appendChild(control); (container || details).appendChild(wrapper); return control;
                }
                details.appendChild(node("p", "hint", "Начало прокрутки и её длительность подбираются автоматически. Выбранный Codex текст акцента сохраняется."));
                if (manifest.automaticMotion && manifest.automaticMotion.leadInDirection === "from_below") {
                    details.appendChild(node("p", "hint", "Текст находится у начала страницы: кадр расширен вниз, прокрутка идёт снизу вверх к тексту, затем выполняется приближение."));
                }
                var firstWindow = manifest.windows && manifest.windows.start;
                var availableHeight = web.snapshot.captureScope === "viewport" && web.snapshot.viewport ? web.snapshot.viewport.height : web.snapshot.page && web.snapshot.page.height;
                if (!webHasMotion(manifest) && firstWindow && typeof availableHeight === "number" &&
                        typeof firstWindow.height === "number" && availableHeight <= firstWindow.height + 1) {
                    details.appendChild(node("p", "hint web-geometry-warning", "Статичный кадр занимает всю доступную высоту страницы: вертикального запаса для прокрутки нет."));
                }
                var targetActions = web.decision.actions.filter(function (a) { return !!a.targetBlockId; });
                var initialTargetBlock = web.decision.highlight ? web.decision.highlight.blockId :
                    (targetActions.length ? targetActions[targetActions.length - 1].targetBlockId : web.decision.blockIds[0]);
                // A disabled accent can be re-enabled from the original verified
                // decision; never invent text or substitute a different block.
                var highlightChoice = webHighlightChoice(web);
                var savedHighlight = highlightChoice.highlight;
                var accentToggle = node("input", ""); accentToggle.type = "checkbox"; accentToggle.checked = !!web.decision.highlight; accentToggle.disabled = disabled || !savedHighlight;
                var accentLabel = node("label", "web-accent-toggle"); accentLabel.appendChild(accentToggle);
                accentLabel.appendChild(node("span", "", "Выделить короткий текст")); details.appendChild(accentLabel);
                var accentHint = "";
                if (item.insertion && item.insertion.command) {
                    accentHint = "Сцена уже вставлена. Изменяйте выделение в After Effects; панель не перезаписывает существующую сцену.";
                } else if (!savedHighlight) { accentHint = highlightChoice.reason; }
                else if (disabled) { accentHint = "Дождитесь завершения текущей операции, чтобы изменить выделение."; }
                else { accentHint = "Будет выделено: «" + savedHighlight.text + "»." + (highlightChoice.derived ? " Положение текста проверится при сохранении." : ""); }
                details.appendChild(node("p", "hint web-accent-hint", accentHint));
                var accentFields = node("div", "web-accent-fields"); accentFields.hidden = !accentToggle.checked; details.appendChild(accentFields);
                accentToggle.addEventListener("change", function () { accentFields.hidden = !accentToggle.checked; });
                var style = node("select", "");
                [["underline", "Подчёркивание"], ["box", "Рамка"], ["translucent", "Полупрозрачная заливка"]].forEach(function (entry) {
                    var option = node("option", "", entry[1]); option.value = entry[0]; style.appendChild(option);
                });
                style.value = savedHighlight ? savedHighlight.style : "underline"; style.disabled = disabled; style.setAttribute("aria-label", "Стиль выделения"); accentFields.appendChild(style);
                var color = node("input", ""); color.type = "color"; color.disabled = disabled;
                var appearance = (web.presentation && web.presentation.appearance) || manifest.highlight || { color: [1, 0.72, 0.08], strokeWidth: 12, fillOpacity: 18 };
                var initialColor = "#" + appearance.color.map(function (v) { return Math.round(v * 255).toString(16).padStart(2, "0"); }).join("");
                color.value = initialColor; color.setAttribute("aria-label", "Цвет выделения"); accentFields.appendChild(color);
                var thickness = field("Толщина выделения", appearance.strokeWidth, 2, 20, 0.5, accentFields);
                var opacity = field("Прозрачная заливка: непрозрачность, %", appearance.fillOpacity, 1, 35, 1, accentFields);
                var movement = node("select", "");
                [["original", "Сохранить последовательность Codex"], ["hold", "Статичный показ и пауза"], ["scroll", "Прокрутка к цели и пауза"], ["zoom", "Мягкое приближение и пауза"], ["scroll_zoom", "Прокрутка, приближение и пауза"]].forEach(function (entry) {
                    var option = node("option", "", entry[1]); option.value = entry[0]; movement.appendChild(option);
                });
                movement.value = "original"; movement.disabled = disabled; details.appendChild(movement);
                var zoom = field("Масштаб приближения", (web.decision.actions.find(function (a) { return a.type === "zoom"; }) || {}).zoom ||
                    (manifest.automaticMotion && manifest.automaticMotion.requestedZoom) || 1.2, 1, 1.5, 0.05);
                var initialZoom = Number(zoom.value);
                var moveWeight = (web.decision.actions.find(function (a) { return a.type === "scroll" || a.type === "zoom"; }) || {}).weight || 2;
                var margin = node("select", "");
                [["small", "Небольшой запас"], ["medium", "Средний запас"], ["large", "Большой запас"]].forEach(function (entry) { var option = node("option", "", entry[1]); option.value = entry[0]; margin.appendChild(option); });
                margin.value = web.presentation ? web.presentation.margin : "medium"; margin.disabled = disabled; details.appendChild(margin);
                var area = manifest.placement || { x: 0, y: 0, width: state.plan.composition.width, height: state.plan.composition.height };
                var adjustmentFields = { accentToggle: accentToggle, style: style, color: color, thickness: thickness, opacity: opacity,
                    movement: movement, zoom: zoom, margin: margin };
                function rememberDraft() {
                    if (disabled || typeof manifest.fingerprint !== "string" || !manifest.fingerprint) { return; }
                    var values = {};
                    Object.keys(adjustmentFields).forEach(function (name) {
                        var input = adjustmentFields[name]; values[name] = input.type === "checkbox" ? input.checked : input.value;
                    });
                    draft = { planId: state.plan.id, itemId: item.id, fingerprint: manifest.fingerprint, values: values };
                    webAdjustmentDrafts[draftKey] = draft;
                    details.open = true;
                    pendingNotice.hidden = false;
                    pendingNotice.textContent = "Изменения не применены — нажмите «Сохранить движение и обновить кадры».";
                }
                if (draft) {
                    Object.keys(adjustmentFields).forEach(function (name) {
                        if (!Object.prototype.hasOwnProperty.call(draft.values, name)) { return; }
                        var input = adjustmentFields[name];
                        if (input.type === "checkbox") { input.checked = draft.values[name]; }
                        else { input.value = draft.values[name]; }
                    });
                    details.open = true;
                }
                accentFields.hidden = !accentToggle.checked;
                pendingNotice.hidden = !draft;
                pendingNotice.textContent = draft ? "Изменения не применены — нажмите «Сохранить движение и обновить кадры»." : "";
                Object.keys(adjustmentFields).forEach(function (name) {
                    adjustmentFields[name].setAttribute("data-card-control", "web-" + name);
                    adjustmentFields[name].addEventListener("change", rememberDraft);
                    adjustmentFields[name].addEventListener("input", rememberDraft);
                });
                details.appendChild(button("Сохранить движение и обновить кадры", "secondary", function () {
                    rememberDraft();
                    var decision = JSON.parse(JSON.stringify(web.decision));
                    decision.highlight = accentToggle.checked && savedHighlight ? JSON.parse(JSON.stringify(savedHighlight)) : null;
                    if (decision.highlight) { decision.highlight.style = style.value; }
                    if (movement.value !== "original") {
                        decision.actions = [];
                        if (movement.value.indexOf("scroll") >= 0) { decision.actions.push({ type: "scroll", targetBlockId: initialTargetBlock, weight: moveWeight, zoom: null }); }
                        if (movement.value.indexOf("zoom") >= 0) { decision.actions.push({ type: "zoom", targetBlockId: initialTargetBlock, weight: moveWeight, zoom: Number(zoom.value) }); }
                        if (decision.highlight) { decision.actions.push({ type: "highlight", targetBlockId: decision.highlight.blockId, weight: 1, zoom: null }); }
                        decision.actions.push({ type: "hold", targetBlockId: null, weight: 3, zoom: null });
                    } else {
                        decision.actions = decision.actions.filter(function (a) { return a.type !== "highlight" || decision.highlight; });
                        decision.actions.forEach(function (a) {
                            if (a.type === "zoom" && Number(zoom.value) !== initialZoom) { a.zoom = Number(zoom.value); }
                        });
                        if (Number(zoom.value) !== initialZoom && !decision.actions.some(function (a) { return a.type === "zoom"; })) {
                            var zoomIndex = decision.actions.findIndex(function (a) { return a.type === "highlight" || a.type === "hold"; });
                            decision.actions.splice(zoomIndex < 0 ? decision.actions.length : zoomIndex, 0,
                                { type: "zoom", targetBlockId: initialTargetBlock, weight: moveWeight, zoom: Number(zoom.value) });
                        }
                        if (decision.highlight && !decision.actions.some(function (a) { return a.type === "highlight"; })) { decision.actions.push({ type: "highlight", targetBlockId: decision.highlight.blockId, weight: 1, zoom: null }); }
                    }
                    var rgb = color.value === initialColor ? appearance.color : (/^#[0-9a-f]{6}$/i.test(color.value) ? [1, 3, 5].map(function (i) { return parseInt(color.value.slice(i, i + 2), 16) / 255; }) : null);
                    void prepareWebCard(item.id, manifest.source.url, decision, false, {
                        motionMode: movement.value === "original"
                            ? ((web.presentation && web.presentation.motionMode) || (manifest.automaticMotion ? "automatic" : "manual")) : "manual",
                        margin: margin.value, placement: JSON.parse(JSON.stringify(area)),
                        appearance: { color: rgb, strokeWidth: Number(thickness.value), fillOpacity: Number(opacity.value) }
                    });
                }, disabled)); card.appendChild(details);
                details.appendChild(button("Вернуть предложение Codex", "secondary", function () {
                    void prepareWebCard(item.id, manifest.source.url, web.originalDecision || web.decision, false, web.originalPresentation);
                }, disabled));
            }
        } else if (web.decision) {
            card.appendChild(node("p", "broll-card-error", web.decision.evidenceExplanation || web.decision.summary));
        }
        var actions = node("div", "broll-card-controls");
        actions.appendChild(button("К началу", "secondary", function () { void seek(item); }, false));
        actions.appendChild(button("Одобрить web-сцену", "secondary", function () {
            var accepted = !manifest.requiresWarningConfirmation || window.confirm("Источник подтверждает речь только частично. " + manifest.evidenceExplanation + "\nИспользовать эту сцену с указанным ограничением?");
            if (accepted) { void mutateCard(item.id, "approve", { approved: true, warningAccepted: manifest.requiresWarningConfirmation }, "Web-сцена одобрена. Вставка начнётся только после подтверждения пакета."); }
        }, disabled || !webReady(item) || !manifest.approvable || item.decision === "approved"));
        actions.appendChild(button("Пропустить", "secondary", function () { void mutateCard(item.id, "approve", { approved: false }, "Предложение пропущено."); }, disabled));
        var previousMotion = manifest && manifest.motion && manifest.motion.kind === "captured_region_scroll" && manifest.motion.version === "1.0";
        if (item.insertion.status === "inserted" && manifest && (!webHasMotion(manifest) || previousMotion)) {
            actions.appendChild(button(previousMotion ? "Усилить движение и акцент" : "Добавить прокрутку", "secondary", function () { void addWebMotion(item); },
                state.busy || state.searchingAll || state.batchRunning || webPending()));
        }
        if (item.insertion.command) { actions.appendChild(button("Проверить сцену", "secondary", function () { void checkInserted(item); }, state.busy || state.batchRunning)); }
        card.appendChild(actions);
    }
    function webHasMotion(manifest) {
        var keys = manifest && manifest.motionKeys;
        if (!Array.isArray(keys) || !keys.length) { return false; }
        var first = keys[0];
        return keys.some(function (key) {
            return key.position && first.position && key.scale && first.scale &&
                (Math.abs(key.position[0] - first.position[0]) > 0.5 || Math.abs(key.position[1] - first.position[1]) > 0.5 ||
                 Math.abs(key.scale[0] - first.scale[0]) > 0.01);
        });
    }
    async function reportWebMotion(id, operation, problem) {
        var observation = null, previousObservation = null, after = null;
        var command = operation.nextCommand || operation.command;
        try { observation = await AIBrollCEP.readWebScene(command); }
        catch (error) { if (!problem) { problem = safeError(error); } }
        if (!observation || observation.status !== "present") {
            try { previousObservation = await AIBrollCEP.readWebScene(operation.previousCommand); }
            catch (error) { if (!problem) { problem = safeError(error); } }
        }
        try { after = await AIBrollCEP.getBrollContext(command.targetCompId, command.targetProjectFile, command.targetLayerId); }
        catch (error) { if (!problem) { problem = safeError(error); } }
        var response = await request(cardPath(id) + "/web/motion/report", {
            operationId: operation.operationId, observation: observation, previousObservation: previousObservation,
            aeContextAfter: after, error: problem
        }, 30000);
        if (!response.plan) { throw new Error("Помощник не сохранил проверку движения web-сцены."); }
        renderPlan(response.plan);
        var updated = response.plan.suggestions.find(function (entry) { return entry.id === id; });
        if (!updated || !updated.motionUpdate || updated.motionUpdate.status !== "completed") {
            throw new Error(updated && updated.motionUpdate && updated.motionUpdate.error && updated.motionUpdate.error.message ||
                "Движение не подтверждено. Нажмите «Проверить сцену»; повторное изменение не запускается автоматически.");
        }
        delete state.cardErrors[id];
        setStatus("Прокрутка добавлена: движение, приближение и выделение существующей web-сцены проверены в AE.", "success", "broll-card-" + id);
    }
    async function addWebMotion(item) {
        if (!state.plan || state.busy || state.searchingAll || state.batchRunning || webPending()) { return; }
        if (!window.confirm("Добавить заметную прокрутку и приближение к акценту, усилить толщину подчёркивания? Изменятся движение и толщина линии существующей web-сцены. Текст, момент выделения, таймкоды и исходный ролик сохранятся. Запрос Codex и новый захват сайта не нужны.")) { return; }
        state.busy = true; refreshActions();
        try {
            setStatus("Проверяю web-сцену и готовлю прокрутку…", "loading", "broll-card-" + item.id);
            var observation = await AIBrollCEP.readWebScene(item.insertion.command);
            var after = await AIBrollCEP.getBrollContext(state.plan.composition.id, state.plan.targetProjectFile, state.plan.sourceLayer.id);
            var begin = await request(cardPath(item.id) + "/web/motion/begin", { confirmed: true, aeContext: after, observation: observation }, 60000);
            if (begin.plan) { renderPlan(begin.plan); }
            if (begin.unchanged) { setStatus("В этой web-сцене уже есть движение. Повторное изменение не требуется.", "info", "broll-card-" + item.id); return; }
            if (!begin.command || !begin.previousCommand || !begin.operationId) { throw new Error("Помощник не вернул проверенное изменение движения."); }
            var problem = null;
            if (!begin.alreadyStarted) {
                try { await AIBrollCEP.updateWebSceneMotion(begin.previousCommand, begin.command); }
                catch (error) { problem = safeError(error); }
            }
            await reportWebMotion(item.id, begin, problem);
        } catch (error) {
            state.cardErrors[item.id] = messageOf(error);
            setStatus(messageOf(error), "error", "broll-card-" + item.id);
        } finally { state.busy = false; refreshActions(); }
    }
    async function prepareWebCard(id, url, decisionOverride, automatic, presentation, findOtherSources) {
        if (!state.plan || state.busy || (!decisionOverride && (webPending() || videoPending() || fallbackPending())) || state.batchRunning || state.localOperation) { return; }
        if (!state.webSupported) { setStatus("Запущен прежний Helper без Web B-roll. Сохраните проект и перезапустите Helper; новый анализ не отправлялся.", "error", "broll-card-" + id); return; }
        var item = state.plan.suggestions.find(function (s) { return s.id === id; });
        if (!item || item.web && item.web.status === "preparing") { return; }
        var planId = state.plan.id;
        var operationKey = planId + ":" + id;
        if (state.webOperations[operationKey]) { return; }
        if (!automatic && !window.confirm(findOtherSources
                ? "Найти до 5 других реальных источников без ссылок из предыдущей подборки? Один запрос поиска и до пяти проверок страниц; полное подтверждение остановит перебор сразу. Прежняя сцена сохранится, если новая не найдётся. Одобрение потребуется заново. AE не изменяется."
                : decisionOverride
                ? "Пересобрать сцену из того же источника без запроса модели? Текущее одобрение будет отменено."
                : "Открыть публичный источник и отправить его текст и статичные кадры в Codex? Без URL: один запрос поиска до 5 источников и последовательная проверка до первого полного подтверждения. С URL: одна проверка страницы. AE не изменяется.")) { return; }
        state.localOperation = { id: id, kind: "web", startedAt: Date.now(), title: decisionOverride ? "Обновляем оформление сцены…" : "Начинаем подготовку сайта…" };
        state.webOperations[operationKey] = true;
        var ownsForeground = true;
        state.operationTimes[String(state.plan.id) + ":" + id] = state.localOperation.startedAt;
        state.busy = true; refreshActions();
        setStatus(state.localOperation.title + " Дождитесь результата.", "loading", "broll-card-" + id);
        try {
            var source = await inputs(false);
            // Build the site camera path for the visible area, including the
            // highlight and its safety margins. Retain explicit editor settings.
            if(!presentation && state.plan.composition.height>state.plan.composition.width){
                var frame=state.plan.composition,upper=splitSlide(state.plan,item),area=item.web?.presentation?.placement;
                if(upper || (area && area.width===frame.width && area.height===Math.floor(frame.height/2)))
                    presentation=Object.assign({},item.web?.presentation,{placement:{
                        x:0,y:0,width:frame.width,height:upper?Math.floor(frame.height/2):frame.height
                    }});
            }
            var response = await request(cardPath(id) + "/web/prepare", { url: url || undefined,
                findOtherSources: findOtherSources === true,
                confirmed: true, replaceConfirmed: !!(item.web && item.web.manifest), decisionOverride: decisionOverride || undefined,
                presentation: presentation,
                aeContext: source.aeContext, alignment: source.alignment }, 20000);
            renderPlan(response.plan, true);
            // The accepted job now owns only its card. Foreground actions on
            // other ready cards may proceed while its search keeps running.
            state.localOperation = null; state.busy = false; ownsForeground = false;
            refreshActions();
            while (state.plan && state.plan.id === planId &&
                    (state.busy || state.batchRunning || state.plan.suggestions.some(function (s) { return s.id === id && s.web && s.web.status === "preparing"; }))) {
                if(automatic?.progress){
                    const stage=state.plan.suggestions.find(s=>s.id===id)?.web?.stage;
                    if(stage)automatic.progress(stage);
                }
                await new Promise(function (resolve) { window.setTimeout(resolve, 1500); });
                if (state.busy || state.batchRunning) { continue; }
                var beforeRead = state.plan;
                var fresh = await AIBrollHelper.requestJson(planPath(), { timeout: 15000 });
                if (!state.plan || state.plan.id !== planId) { return; }
                if (state.busy || state.batchRunning || state.plan !== beforeRead) { continue; }
                if (!fresh.plan || fresh.plan.id !== planId) { throw new Error("Получен другой монтажный план."); }
                renderPlan(fresh.plan, true);
            }
            if (!state.plan || state.plan.id !== planId) { return; }
            var done = state.plan.suggestions.find(function (s) { return s.id === id; });
            if (done.web && done.web.status === "cancelled") {
                setStatus("Подготовка web-сцены отменена. Готовые материалы сохранены.", "info", "broll-card-" + id);
                return;
            }
            if (done.web && done.web.error) { throw new Error(done.web.error.message); }
            if (done.web && (done.web.sourceSearchNotice || done.web.status === "skipped")) {
                setStatus(done.web.sourceSearchNotice || (done.web.decision && done.web.decision.evidenceExplanation) || "Подходящий источник не найден. Укажите URL вручную.", "warning", "broll-card-" + id);
                return;
            }
            if (!done.web || done.web.status !== "ready" || !done.web.manifest) {
                setStatus("Web-сцена не подготовлена. Проверьте состояние карточки.", "warning", "broll-card-" + id);
                return;
            }
            clearCardFields(id, ["url"]);
            if (decisionOverride && done.web && done.web.status === "ready" && done.web.manifest) {
                delete webAdjustmentDrafts[webDraftKey(state.plan.id, id)];
                if (renderedCards[id]) { renderedCards[id].signature = null; }
                delete state.cardErrors[id];
                setStatus("Движение сохранено, контрольные кадры обновлены. Codex не вызывался. Проверьте кадры и заново одобрите сцену.", "success", "broll-card-" + id, "web_preparing");
            } else {
                setStatus("Web-сцена подготовлена. Проверьте источник, пояснение и контрольные кадры перед одобрением.", "success", "broll-card-" + id, "web_preparing");
            }
        } catch (error) {
            setStatus(messageOf(error), "error", "broll-card-" + id);
            if (webPending()) schedulePoll(5000);
            if (automatic?.progress && !state.plan?.suggestions.find(row=>row.id===id)?.web?.sourceSearchExhausted) throw error;
        }
        finally {
            delete state.webOperations[operationKey];
            if (ownsForeground) { state.localOperation = null; state.busy = false; }
            refreshActions();
        }
    }
    async function preparePlanMaterials() {
        if (queuedMaterialPlan(state.plan)) {
            preparePhotoBatch(true);
            return;
        }
        await searchAll(true);
        if (state.cancelRequested || !state.plan) { return; }
        var photo = state.plan.suggestions.find(function (item) { return isPhoto(item) && !isClientMedia(item) && !item.photo && item.decision !== "skipped"; });
        if (photo) { await preparePhotoCard(photo.id, false, true); }
        // Bound external source work. Further web cards remain explicitly actionable.
        var ids = state.plan.suggestions.filter(function (item) { return item.materialType === "web" && !item.web; }).slice(0, 3).map(function (item) { return item.id; });
        for (var i = 0; i < ids.length; i += 1) {
            while (!state.cancelRequested && (state.busy || state.batchRunning || webPending())) {
                await new Promise(function (resolve) { window.setTimeout(resolve, 1500); });
            }
            if (state.cancelRequested) { break; }
            await prepareWebCard(ids[i], "", null, true);
        }
    }
    function preparePhotoBatch(initial) {
        if (!queuedMaterialPlan(state.plan) || state.plan.status !== "ready" || state.photoQueue ||
                state.searchingAll || state.batchRunning || (!initial && (state.busy || webPending() || videoPending() || fallbackPending()))) return;
        var ids = (unifiedPlan(state.plan) ? unpreparedMaterials(!initial) : unpreparedPhotos()).filter(function (item) { return !initial || !isClientMedia(item); }).map(function (item) { return item.id; });
        if (!ids.length) return;
        startPhotoQueue(ids, !initial, null);
    }
    function startPhotoQueue(ids, retryWeb, seriesSource) {
        // This queue is in-memory only. Reopening a saved plan never spends
        // credits; resume is an explicit click and excludes failed/ready cards.
        state.cancelRequested = false;
        state.photoQueue = { planId: state.plan.id, unified: unifiedPlan(state.plan), retryWeb: retryWeb, seriesSource: seriesSource,
            fallbackSteps: {}, ids: ids, total: ids.length, completed: 0,
            currentId: null, advancing: false, failures: 0 };
        refreshActions();
    }
    async function prepareImageSeries(sourceId, ids) {
        if (!state.plan || !ids.length || state.photoQueue || state.busy || state.searchingAll || state.batchRunning ||
                webPending() || videoPending() || fallbackPending()) return;
        var planId = state.plan.id;
        var source = state.plan.suggestions.find(function (item) { return item.id === sourceId; });
        if (!seriesSourceReady(source)) return;
        var seriesSource = { id: sourceId, sha256: source.photo.asset.sha256 };
        var confirmed = false;
        state.busy = true; refreshActions();
        try {
            if (!window.AIBrollDialog) throw new Error("Не загрузилось окно подтверждения. Перезапустите панель.");
            confirmed = await window.AIBrollDialog.confirm("Подготовить кадры серии из выбранного исходника? Генераций Codex: " + ids.length + ". После проверки кадры можно выбрать и вставить отдельно.");
        } catch (error) { setStatus(messageOf(error), "error", "broll-card-" + sourceId); }
        finally { state.busy = false; }
        if (confirmed && state.plan && state.plan.id === planId && !state.photoQueue) startPhotoQueue(ids, false, seriesSource);
        else refreshActions();
    }
    function stopPhotoQueue(message, kind, id, code) {
        state.photoQueue = null;
        setStatus(message, kind || "info", id ? "broll-card-" + id : "brollStatus", kind === "success" ? "materials" : "", code);
        updateButtons();
    }
    async function prepareFallback(id, automatic) {
        if (!state.plan || state.plan.status !== "ready" || state.busy || state.batchRunning || state.searchingAll ||
                webPending() || videoPending() || fallbackPending()) return { deferred: true };
        var item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
        if (!fallbackEligible(item)) return { deferred: true };
        var planId = state.plan.id, materialType = item.materialType, key = planId + ":" + id;
        if (!automatic) {
            state.busy = true; refreshActions();
            var accepted = false;
            try {
                if (!window.AIBrollDialog) throw new Error("Не загрузилось окно подтверждения. Перезапустите панель.");
                accepted = await window.AIBrollDialog.confirm("Подобрать другой тип для этого фрагмента? После исчерпания веб-источников Codex один раз предложит до трёх альтернатив: видео, фото или AI-иллюстрацию. Подготовка остановится на первом подходящем варианте. Это расходует лимит; вставка и скачивание оригиналов по-прежнему требуют одобрения.");
            } catch (error) { setStatus(messageOf(error), "error", "broll-card-" + id); }
            finally { state.busy = false; }
            if (!accepted || !state.plan || state.plan.id !== planId) { refreshActions(); return { cancelled: true }; }
            state.cancelRequested = false;
        }
        var operation = { id: id, kind: "fallback", startedAt: Date.now(), title: "Источник не подошёл. Подбираем другой тип материала…" };
        state.fallbackOperations[key] = operation; refreshActions(); setStatus(operation.title, "loading", "broll-card-" + id);
        var result;
        try {
            var response = await request("/broll/plans/" + encodeURIComponent(planId) + "/suggestions/" + encodeURIComponent(id) + "/fallback",
                { confirmed: true, expectedMaterialType: materialType }, 180000);
            if (!state.plan || state.plan.id !== planId) return { stale: true };
            if (!response.plan || response.plan.id !== planId || typeof response.changed !== "boolean") throw new Error("Helper не подтвердил выбор альтернативы.");
            var updated = response.plan.suggestions && response.plan.suggestions.find(function (entry) { return entry.id === id; });
            if (!updated) throw new Error("Helper не вернул карточку альтернативы.");
            while (state.plan && state.plan.id === planId && (state.busy || state.batchRunning)) {
                await new Promise(function (resolve) { window.setTimeout(resolve, 250); });
            }
            if (!state.plan || state.plan.id !== planId) return { stale: true };
            state.plan.suggestions = state.plan.suggestions.map(function (entry) { return entry.id === id ? updated : entry; });
            delete state.cardErrors[id]; renderPlan(state.plan);
            result = { changed: response.changed, exhausted: response.exhausted === true, item: updated };
            if (result.exhausted) setStatus("Подходящие альтернативы закончились. Выберите материал вручную или пропустите фрагмент.", "warning", "broll-card-" + id);
            else if (result.changed) setStatus(state.cancelRequested ? "Тип материала выбран. Дальнейшая подготовка отменена; изменения AE не выполнялись." : "Подобран другой тип материала. Готовим вариант; одобрение потребуется заново.", state.cancelRequested ? "info" : "loading", "broll-card-" + id);
            else throw new Error("Тип материала не изменился; автоматический повтор остановлен.");
        } catch (error) {
            if (state.plan && state.plan.id === planId) {
                state.cardErrors[id] = messageOf(error); setStatus(messageOf(error), state.cancelRequested ? "info" : "error", "broll-card-" + id);
                // A lost POST does not prove that the model stopped. Recover
                // only persisted status, never repeat the fallback decision.
                try {
                    var beforeRecovery = state.plan;
                    var recovery = await AIBrollHelper.requestJson("/broll/plans/" + encodeURIComponent(planId), { timeout: 15000 });
                    if (state.plan === beforeRecovery && !state.busy && !state.batchRunning && recovery.plan && recovery.plan.id === planId) {
                        var recovered = recovery.plan.suggestions.find(function (entry) { return entry.id === id; });
                        if (recovered) {
                            state.plan.suggestions = state.plan.suggestions.map(function (entry) { return entry.id === id ? recovered : entry; });
                            renderPlan(state.plan); if (webPending()) schedulePoll();
                        }
                    }
                } catch (_) { /* The explicit error remains; no model replay. */ }
            }
            result = { error: safeError(error) };
        } finally { delete state.fallbackOperations[key]; refreshActions(); }
        if (!automatic && result && result.changed && !state.cancelRequested && state.plan && state.plan.id === planId && !state.photoQueue) {
            state.photoQueue = { planId: planId, unified: true, retryWeb: false, fallbackSteps: {}, ids: [id], total: 1,
                completed: 0, currentId: null, advancing: false, failures: 0 };
            refreshActions();
        }
        return result;
    }
    async function advanceFallback(queue, current) {
        if (state.busy || state.searchingAll || state.batchRunning || state.restoreBusy || webPending() || videoPending() || fallbackPending()) return false;
        queue.fallbackSteps = queue.fallbackSteps || {};
        var count = queue.fallbackSteps[current.id] || 0;
        if (count >= 4) { stopPhotoQueue("Предел альтернатив достигнут. Автоматические повторы остановлены.", "error", current.id); return false; }
        queue.fallbackSteps[current.id] = count + 1;
        queue.advancing = true;
        var result = await prepareFallback(current.id, true);
        queue.advancing = false;
        if (state.photoQueue !== queue || !state.plan || state.plan.id !== queue.planId || state.cancelRequested) return false;
        if (result && result.changed) {
            queue.currentId = null;
            if (unpreparedMaterials(false).some(function (item) { return item.id === current.id; })) queue.ids.unshift(current.id);
            else queue.completed += 1;
            return true;
        }
        if (result && result.exhausted) { queue.currentId = null; queue.completed += 1; queue.failures += 1; return true; }
        stopPhotoQueue((result && result.error && result.error.message || "Выбор альтернативы не подтверждён.") +
            " Следующие материалы не запрашивались.", "error", current.id); return false;
    }
    async function advanceUnifiedQueue(queue) {
        var seriesSource = queue.seriesSource && state.plan.suggestions.find(function (item) { return item.id === queue.seriesSource.id; });
        if (queue.currentId) {
            var current = state.plan.suggestions.find(function (item) { return item.id === queue.currentId; });
            if (!current) { stopPhotoQueue("Карточка очереди изменилась. Продолжите подготовку вручную.", "error"); return; }
            if (fallbackEligible(current)) {
                if (await advanceFallback(queue, current)) void advancePhotoQueue();
                return;
            }
            var outcome = isClientMedia(current) ? current.clientMedia : isPhoto(current) ? current.photo : current.materialType === "web" ? current.web : current.search;
            if (!outcome || ["preparing", "searching"].indexOf(outcome.status) >= 0) return;
            if (outcome.status === "cancelled") { stopPhotoQueue("Подготовка отменена. Готовые материалы сохранены."); return; }
            if (outcome.error || outcome.status === "error") {
                var failure = outcome.error || {};
                if (["IMAGE_NO_MATCH", "IMAGE_GENERATED_REJECTED", "PHOTO_REFERENCE_NOT_READY", "PHOTO_REFERENCE_CHANGED", "WEB_SOURCE_NOT_FOUND", "WEB_OTHER_SOURCES_NOT_FOUND", "WEB_SOURCES_EXHAUSTED", "WEB_EVIDENCE_NOT_FOUND"].indexOf(failure.code) < 0) {
                    stopPhotoQueue((failure.message || "Не удалось подготовить материал.") + " Следующие материалы не запрашивались.", "error", current.id, failure.code); return;
                }
                queue.failures += 1;
            } else if (["ready", "candidates", "found", "empty", "skipped"].indexOf(outcome.status) < 0) {
                stopPhotoQueue("Результат подготовки не подтверждён. Проверьте карточку перед продолжением.", "error", current.id); return;
            } else if (outcome.status === "empty" || outcome.status === "skipped") queue.failures += 1;
            queue.currentId = null; queue.completed += 1;
        }
        if (state.busy || state.searchingAll || state.batchRunning || state.restoreBusy || webPending() || videoPending() || fallbackPending()) return;
        if (queue.seriesSource && (!seriesSourceReady(seriesSource) || seriesSource.photo.asset.sha256 !== queue.seriesSource.sha256)) {
            stopPhotoQueue("Исходник серии изменился. Подготовьте оставшиеся кадры из актуального исходника.", "info", queue.seriesSource.id);
            return;
        }
        var next = null;
        while (queue.ids.length && !next) {
            var id = queue.ids.shift();
            var eligible = queue.seriesSource ? state.plan.suggestions.filter(function (item) {
                return item.generationChange && item.generationReferenceId === seriesSource.id && item.decision !== "skipped" &&
                    !(item.insertion && item.insertion.command) && !seriesFrameReady(item, seriesSource);
            }) : unpreparedMaterials(queue.retryWeb);
            next = eligible.find(function (item) { return item.id === id; }) || null;
            if (next && next.generationReferenceId) {
                var reference = state.plan.suggestions.find(function (item) { return item.id === next.generationReferenceId; });
                if (next.generationChange ? !seriesSourceReady(reference) : !photoReady(reference)) {
                    state.cardErrors[next.id] = "Сначала подготовьте связанное изображение «до». Затем нажмите «Подготовить изображение» в этой карточке.";
                    queue.failures += 1; next = null;
                }
            }
        }
        if (!next) {
            stopPhotoQueue(queue.failures ? "Подготовка завершена. Для части сцен нужен другой вариант; готовые материалы можно одобрить."
                : "Материалы подготовлены. Проверьте и одобрите нужные варианты; в AE ничего не вставлено.", queue.failures ? "info" : "success");
            renderCards(); return;
        }
        queue.currentId = next.id;
        if (fallbackEligible(next)) { if (await advanceFallback(queue, next)) void advancePhotoQueue(); return; }
        queue.advancing = true;
        var result;
        if (isClientMedia(next)) result = await prepareLibraryCard(next.id);
        else if (isPhoto(next)) result = await preparePhotoCard(next.id, false, true);
        else if (next.materialType === "web") {
            await prepareWebCard(next.id, "", null, true);
            result = { accepted: !!(state.plan && state.plan.id === queue.planId && state.plan.suggestions.some(function (item) { return item.id === next.id && item.web; })) };
        } else {
            await mutateCard(next.id, "search", {}, "Варианты видео найдены. Просмотрите превью перед выбором.", 240000);
            result = { accepted: !!(state.plan && state.plan.id === queue.planId && state.plan.suggestions.some(function (item) {
                return item.id === next.id && item.search && item.search.status !== "not_searched";
            })) };
        }
        queue.advancing = false;
        if (state.photoQueue !== queue || !state.plan || state.plan.id !== queue.planId) return;
        if (!result || !result.accepted) {
            stopPhotoQueue((result && result.error && result.error.message || state.cardErrors[next.id] || "Запуск подготовки не подтверждён.") +
                " Следующие материалы не запрашивались.", "error", next.id); return;
        }
        void advancePhotoQueue();
    }
    async function advancePhotoQueue() {
        var queue = state.photoQueue;
        if (!queue || queue.advancing) return;
        if (!state.plan || state.plan.id !== queue.planId) { state.photoQueue = null; return; }
        if (state.cancelRequested) {
            stopPhotoQueue("Подготовка изображений остановлена. Готовые варианты сохранены."); return;
        }
        if (!AIBrollHelper.isConnected()) {
            stopPhotoQueue("Нет связи с Helper. Новые изображения не запрашиваются; после подключения продолжите кнопкой подготовки оставшихся.", "error"); return;
        }
        if (queue.unified) { await advanceUnifiedQueue(queue); return; }
        if (queue.currentId) {
            var current = state.plan.suggestions.find(function (item) { return item.id === queue.currentId; });
            if (!current || !current.photo || current.photo.status === "preparing") return;
            if (current.photo.status === "cancelled") {
                stopPhotoQueue("Подготовка изображений отменена. Готовые варианты сохранены."); return;
            }
            if (current.photo.status === "error" || current.photo.error) {
                var failure = current.photo.error || {};
                // Only a genuine unsuitable/no-match result is card-local.
                // Auth, quota, network, timeout, save and protocol failures stop
                // the queue before another model request is issued.
                if (["IMAGE_NO_MATCH", "IMAGE_GENERATED_REJECTED"].indexOf(failure.code) < 0) {
                    stopPhotoQueue((failure.message || "Не удалось подготовить изображение.") +
                        " Следующие изображения не запрашивались. Готовые варианты сохранены.", "error", current.id, failure.code); return;
                }
                queue.failures += 1;
            } else if (current.photo.status === "empty") {
                queue.failures += 1;
            } else if (current.photo.status !== "ready" && current.photo.status !== "candidates") {
                stopPhotoQueue("Состояние подготовки изображения не подтверждено. Проверьте карточку перед продолжением.", "error", current.id); return;
            }
            queue.currentId = null; queue.completed += 1;
        }
        if (state.busy || state.searchingAll || state.batchRunning || state.restoreBusy || webPending() || videoPending() || fallbackPending()) return;
        var next = null;
        while (queue.ids.length && !next) {
            var id = queue.ids.shift();
            next = unpreparedPhotos().find(function (item) { return item.id === id; }) || null;
        }
        if (!next) {
            stopPhotoQueue(queue.failures
                ? "Подготовка завершена. Для " + queue.failures + " сцен подходящий вариант не получен; остальные можно выбрать и одобрить."
                : "Изображения подготовлены. Выберите и одобрите подходящие варианты; в AE ничего не вставлено.", queue.failures ? "info" : "success");
            return;
        }
        queue.currentId = next.id; queue.advancing = true;
        var result = await preparePhotoCard(next.id, false, true);
        queue.advancing = false;
        if (state.photoQueue !== queue || !state.plan || state.plan.id !== queue.planId) return;
        if (!result || !result.accepted) {
            stopPhotoQueue((result && result.error && result.error.message || "Запуск подготовки не подтверждён.") +
                " Следующие изображения не запрашивались.", "error", next.id); return;
        }
        // Handles already-cached completion; live work advances from pollPlan.
        void advancePhotoQueue();
    }
    function renderVideo(item, video, disabled, previews, previousPreviews) {
        var selected = Number(video.id) === Number(item.selectedVideoId);
        var container = node("div", "broll-video" + (selected ? " selected" : ""));
        var preview = safeHttps(video.previewUrl);
        var thumbnail = safeHttps(video.thumbnailUrl);
        var media;
        if (preview) {
            var previous = previousPreviews && previousPreviews.get(video.id);
            if (previous && previous.url === preview) {
                // Keep the active media element when selection, approval or
                // another card's progress changes the surrounding controls.
                media = previous.element;
            } else {
                media = node("video", "broll-media");
                media.src = preview; media.controls = true; media.preload = "none";
            }
            media.setAttribute("aria-label", "Превью видео " + String(video.name || video.id));
            if (thumbnail && media.poster !== thumbnail) { media.poster = thumbnail; }
            previews.set(video.id, { url: preview, element: media });
        } else if (thumbnail) {
            media = node("img", "broll-media"); media.src = thumbnail;
            media.alt = "Превью видео " + String(video.name || video.id);
        } else {
            media = node("div", "broll-media result-thumb placeholder", "Нет превью");
        }
        var mediaColumn = node("div", "broll-media-column");
        var mediaFrame = node("div", "broll-media-frame");
        mediaFrame.appendChild(media);
        mediaColumn.appendChild(mediaFrame);
        container.appendChild(mediaColumn);
        var copy = node("div", "broll-video-copy");
        var title = node("strong", "", String(video.name || "Видео " + video.id));
        title.title = title.textContent;
        copy.appendChild(title);
        var meta = [];
        if (video.duration !== null && video.duration !== undefined) { meta.push(String(video.duration)); }
        if (video.quality) { meta.push(String(video.quality)); }
        var previewWidth = Number(video.previewWidth);
        var previewHeight = Number(video.previewHeight);
        if (previewWidth > 0 && previewHeight > 0) {
            meta.push("Превью " + previewWidth + "×" + previewHeight);
            var comp = state.plan && state.plan.composition || {};
            var compRatio = Number(comp.width) / Number(comp.height);
            var previewRatio = previewWidth / previewHeight;
            if (isFinite(compRatio) && compRatio > 0 &&
                    Math.abs(Math.log(previewRatio / compRatio)) > 0.2) {
                meta.push("Потребуется обрезка краёв");
            }
        }
        if (typeof video.durationSeconds === "number" &&
                video.durationSeconds < item.endSeconds - item.startSeconds - 0.001) {
            meta.push("Короче интервала");
        }
        if (video.premium) { meta.push("Премиум"); }
        if (!preview) { meta.push("Видео-превью недоступно"); }
        var details = node("p", "", meta.join(" · "));
        details.title = details.textContent;
        copy.appendChild(details);
        if (unifiedPlan(state.plan)) {
            var review = video.visualReview;
            copy.appendChild(node("p", "hint", review && review.status === "accepted"
                ? "Кадр проверен. " + String(review.reason || "Оценён один кадр превью; перед одобрением просмотрите движение.")
                : "Нужен ваш просмотр: автопроверка кадра не подтверждена. Одобрите видео отдельно в этой карточке."));
            if (review && review.status === "accepted" && review.reason) copy.appendChild(node("p", "hint", "Проверен один кадр, а не весь ролик."));
        }
        var actions = node("div", "broll-video-actions");
        actions.appendChild(button(selected ? "Выбрано" : "Выбрать", "secondary", function () {
            void mutateCard(item.id, "select", { videoId: Number(video.id) }, "Видео выбрано.");
        }, disabled || selected));
        if (selected) {
            var downloadStatus = item.download && item.download.status;
            var insertionStatus = item.insertion && item.insertion.status;
            var cannotDeselect = disabled ||
                ["downloading", "downloaded", "unknown"].indexOf(downloadStatus) >= 0 ||
                ["applying", "unknown", "inserted", "removed"].indexOf(insertionStatus) >= 0;
            actions.appendChild(button("Снять выбор", "secondary", function () {
                void mutateCard(item.id, "deselect", {}, "Выбор видео снят.");
            }, cannotDeselect));
        }
        var source = safeHttps(video.sourceUrl);
        if (source) {
            actions.appendChild(button("Страница видео", "secondary", function () {
                AIBrollCEP.openExternal(source);
            }, false));
        }
        copy.appendChild(actions);
        container.appendChild(copy);
        return container;
    }

    async function refreshSource() {
        if (!AIBrollCEP || typeof AIBrollCEP.getSelectedSpeechLayer !== "function") { return; }
        var workspace = AIBrollSpeech && typeof AIBrollSpeech.workspaceStatus === "function"
            ? AIBrollSpeech.workspaceStatus() : null;
        var current = workspace && workspace.active ? compositionKey(workspace.target) : "";
        if (current && state.restored && current !== state.restoredComposition &&
                !state.busy && !state.restoreBusy && !state.batchRunning && !state.searchingAll &&
                !webPending() && !videoPending() && !fallbackPending() && !(state.plan && PENDING[state.plan.status])) {
            state.restored = false;
            void restoreCurrent();
            return;
        }
        var selection = null;
        try {
            selection = await AIBrollCEP.getSelectedSpeechLayer();
            if (!state.plan && selection && selection.composition && selection.layer) {
                el("brollComposition").textContent = String(selection.composition.compName || "Композиция");
                el("brollCompositionDuration").textContent = formatTime(Number(selection.composition.durationSeconds));
                el("brollSourceLayer").textContent = String(selection.layer.name || "MP4");
            }
        } catch (_) {
            if (!state.plan) {
                el("brollComposition").textContent = "Нет подходящей композиции";
                el("brollSourceLayer").textContent = "Выделите один MP4 с речью";
            }
        }
        try {
            if (!AIBrollSpeech) { throw new Error(); }
            var alignment;
            if (!state.plan && typeof AIBrollSpeech.restoredSelection === "function") {
                var restored = AIBrollSpeech.restoredSelection();
                alignment = AIBrollSpeech.alignmentForTarget({ projectFile: restored.composition.projectFile,
                    compositionId: restored.composition.compId, layerId: restored.layer.id });
                el("brollComposition").textContent = String(restored.composition.compName || "Композиция");
                el("brollCompositionDuration").textContent = formatTime(Number(restored.composition.durationSeconds));
                el("brollSourceLayer").textContent = String(restored.layer.name || "MP4");
            } else { alignment = state.plan ? planAlignment() : AIBrollSpeech.currentAlignment(); }
            if (state.plan) {
                el("brollAlignmentState").textContent = "Для слоя плана · " + alignment.phrases.length +
                    " фраз; актуальность проверит Helper";
            } else {
                el("brollAlignmentState").textContent = "Готова · " + alignment.phrases.length + " фраз";
            }
        } catch (_) {
            el("brollAlignmentState").textContent = state.batchAlignment
                ? "Доступна для текущей вставки" : "Нет актуальной синхронизации";
        }
    }
    async function inputs(forCreate, activeOnly) {
        if (!AIBrollSpeech || typeof AIBrollSpeech.currentAlignment !== "function") {
            throw new Error("Сначала синхронизируйте речь выбранного MP4.");
        }
        // New planning uses the active composition's durable speech workspace.
        // An old plan may retain its own alignment for safe continuation, but
        // must not resurrect speech explicitly cleared/replaced by the editor.
        if (forCreate && typeof AIBrollSpeech.planningInputs === "function") {
            return AIBrollSpeech.planningInputs();
        }
        var alignment = state.batchAlignment;
        var savedTarget = false;
        if (!alignment) {
            if (forCreate) {
                try { alignment = AIBrollSpeech.currentAlignment(); }
                catch (error) {
                    // A saved plan may supply a result after restart or a B-roll
                    // selection, but must never hide edits or an active speech job.
                    if (error.code !== "SPEECH_MISSING" && error.code !== "SPEECH_SELECTION_CHANGED") { throw error; }
                    alignment = error.code === "SPEECH_SELECTION_CHANGED" && state.scopeTarget
                        ? AIBrollSpeech.alignmentForTarget(state.scopeTarget)
                        : state.storedAlignment || state.scopeAlignment;
                    if (!alignment || !state.scopeTarget) { throw error; }
                    savedTarget = true;
                }
            } else { alignment = planAlignment(); }
        }
        var aeContext;
        if (forCreate) {
            aeContext = savedTarget ? await AIBrollCEP.getBrollContext(state.scopeTarget.compositionId,
                state.scopeTarget.projectFile, state.scopeTarget.layerId) : await AIBrollCEP.getCodexContext();
        } else {
            if (!state.plan || !state.plan.composition || !state.plan.sourceLayer) {
                throw new Error("Монтажный план не содержит привязки к композиции.");
            }
            aeContext = await AIBrollCEP.getBrollContext(
                state.plan.composition.id, state.plan.targetProjectFile, state.plan.sourceLayer.id, activeOnly === true);
        }
        return { aeContext: aeContext, alignment: alignment };
    }
    function clearPoll() {
        // A cancelled timer may already have an HTTP read in flight. Invalidate
        // its response as well, so it cannot restore a cancelled/previous plan.
        state.pollGeneration += 1;
        if (state.pollTimer) { window.clearTimeout(state.pollTimer); state.pollTimer = null; }
    }
    function schedulePoll(delayMs) {
        clearPoll();
        if (state.plan && (PENDING[state.plan.status] || webPending())) {
            state.pollTimer = window.setTimeout(function () { void pollPlan(); }, delayMs || 1500);
        }
    }
    async function pollPlan() {
        state.pollTimer = null;
        if (!state.plan || (!PENDING[state.plan.status] && !webPending()) || !AIBrollHelper.isConnected()) { return; }
        if (state.busy || state.batchRunning) { schedulePoll(); return; }
        var beforeRead = state.plan;
        var id = state.plan.id;
        var generation = state.pollGeneration;
        function currentPoll() {
            return generation === state.pollGeneration && state.plan && state.plan.id === id;
        }
        try {
            var response = await AIBrollHelper.requestJson("/broll/plans/" + encodeURIComponent(id), { timeout: 15000 });
            if (!currentPoll()) { return; }
            if (state.busy || state.batchRunning || state.plan !== beforeRead) { schedulePoll(); return; }
            if (!response.plan || response.plan.id !== id) { throw new Error("Помощник вернул другую задачу."); }
            var wasWebPending = webPending();
            renderPlan(response.plan, true);
            if (wasWebPending && !webPending()) {
                // Only report a new failure of the active card. The queue
                // reports its own stop below with the same provider code.
                function materialOf(item) { return isClientMedia(item) ? item.clientMedia : isPhoto(item) ? item.photo : item.web; }
                var materialFailure = response.plan.suggestions.find(function (item) {
                    var material = materialOf(item);
                    if (!material || material.status !== "error" || !material.error) return false;
                    var prior = beforeRead.suggestions.find(function (old) { return old.id === item.id; });
                    return prior && ["preparing","searching","downloading"].includes(materialOf(prior)?.status);
                });
                if (materialFailure && state.photoQueue?.currentId !== materialFailure.id) {
                    var detail = materialOf(materialFailure).error;
                    setStatus(detail.message, "error", "broll-card-" + materialFailure.id, "", detail.code);
                }
            }
            if (PENDING[response.plan.status] || webPending()) { schedulePoll(); }
            else if (response.plan.status === "ready" && state.newPlanId === id) {
                state.newPlanId = "";
                void preparePlanMaterials();
            }
            void advancePhotoQueue();
        } catch (error) {
            if (!currentPoll()) { return; }
            if (state.busy || state.batchRunning || state.plan !== beforeRead) { schedulePoll(5000); return; }
            // A status read cannot prove whether the current model job finished.
            // Keep recovering it read-only, but require an explicit continuation
            // before spending on any sibling card after a lost connection.
            var stoppedPhotoQueue = !!state.photoQueue;
            if (stoppedPhotoQueue) state.photoQueue = null;
            setStatus("Не удалось прочитать состояние плана: " + messageOf(error) +
                " Повторяем только чтение состояния; запрос Codex не повторяется." +
                (stoppedPhotoQueue ? " Очередь изображений остановлена; продолжение — кнопкой подготовки оставшихся." : ""), "error");
            if (stoppedPhotoQueue) updateButtons();
            if (state.plan && state.plan.id === id && (PENDING[state.plan.status] || webPending()) && AIBrollHelper.isConnected()) {
                schedulePoll(5000);
            }
        }
    }
    async function restoreCurrent() {
        if (state.restoreBusy || state.restored || !AIBrollHelper || !AIBrollHelper.isConnected() ||
                Date.now() < state.nextRestoreAt) { return; }
        state.restoreBusy = true;
        try {
            var health = await AIBrollHelper.requestJson("/health", { timeout: 5000 });
            state.webSupported = health.webBroll === "source-png-scene-v1";
            state.stockJobs = health.stockDownloadJobs === "background-v1";
            state.stockMode = health.mode === "live" ? "live" : "unavailable";
            el("brollStockMode").textContent = state.stockMode === "live"
                ? "Готов к поиску" : "Недоступен: перезапустите помощник";
            var route = "/broll/current";
            var composition = null;
            if (typeof AIBrollCEP.getSpeechWorkspaceContext === "function") {
                var context;
                try { context = await AIBrollCEP.getSpeechWorkspaceContext(); }
                catch (error) {
                    if (["NO_COMPOSITION", "NO_ACTIVE_COMPOSITION", "NO_PROJECT"].indexOf(error.code) < 0) throw error;
                }
                composition = context && context.target;
                if (compositionKey(composition)) {
                    route += "?projectFile=" + encodeURIComponent(composition.projectFile) +
                        "&compositionId=" + encodeURIComponent(composition.compositionId);
                }
            }
            var response = typeof AIBrollCEP.getSpeechWorkspaceContext === "function" && !compositionKey(composition)
                ? { plan: null } : await AIBrollHelper.requestJson(route, { timeout: 10000 });
            if (composition) {
                var latest = await AIBrollCEP.getSpeechWorkspaceContext();
                if (compositionKey(latest && latest.target) !== compositionKey(composition)) return;
            }
            state.restored = true;
            state.restoredComposition = compositionKey(composition);
            if (!response.plan) {
                state.scopeTarget = null;
                state.scopeAlignment = null;
            }
            renderPlan(response.plan || null);
            if (response.plan) {
                try {
                    var savedId = response.plan.id;
                    var previous = await AIBrollHelper.requestJson("/broll/plans/" + encodeURIComponent(savedId) + "/blockers", { timeout: 10000 });
                    if (state.plan && state.plan.id === savedId) {
                        state.priorBlockersPlanId = previous.blockers && previous.blockers.length ? savedId : "";
                        updateButtons();
                    }
                } catch (_) { /* Preflight repeats this check before any download or AE change. */ }
                try {
                    await loadStoredAlignment();
                    void refreshSource();
                } catch (error) {
                    setStatus("План восстановлен, но синхронизацию загрузить не удалось: " +
                        messageOf(error), "error");
                }
            }
            if (response.plan && (PENDING[response.plan.status] || webPending())) { schedulePoll(); }
            // Restoring a saved plan is read-only. Never start Codex or stock
            // searches simply because the panel has opened.
        } catch (error) {
            state.nextRestoreAt = Date.now() + 30000;
            setStatus("Не удалось восстановить план: " + messageOf(error), "error");
        } finally {
            state.restoreBusy = false;
            updateButtons();
        }
    }
    async function createPlan(replaceCurrent, automatic) {
        if (state.busy || state.searchingAll || state.batchRunning || state.restoreBusy || webPending() || videoPending() || fallbackPending() ||
                (state.plan && PENDING[state.plan.status]) ||
                !AIBrollHelper || !AIBrollHelper.isConnected()) { return; }
        if (replaceCurrent && (!state.plan || hasUnresolvedInsertion())) { return; }
        var replacedId = replaceCurrent ? state.plan.id : null;
        var existing = state.plan && (!state.plan.planningScope || state.plan.planningScope === state.planningScope) && Array.isArray(state.plan.suggestions) && state.plan.suggestions.some(function (item) {
            return item.selectedVideoId || (item.photo && item.photo.selected) || item.decision !== "pending" ||
                (item.insertion && item.insertion.command);
        });
        var replaceConfirmed = false;
        if (replaceCurrent) {
            state.busy = true; updateButtons();
            try {
                if (!window.AIBrollDialog) { throw new Error("Не загрузилось окно подтверждения. Перезапустите панель."); }
                replaceConfirmed = await window.AIBrollDialog.confirm("Удалить текущий план из активных и создать новый для выбранной части ролика? Codex выполнит новый анализ и потратит лимит. Выборы материалов, правки и ошибки старого плана не переносятся. Слои AE, скачанные файлы и синхронизация сохраняются. Старый план остаётся резервной записью; при ошибке анализа он не удаляется.");
            } catch (error) { setStatus(messageOf(error), "error"); }
            finally { state.busy = false; updateButtons(); }
            if (!replaceConfirmed) { return; }
        } else if (existing && !automatic) {
            replaceConfirmed = window.confirm("У текущего плана есть выборы или изменения. Запросить новый анализ Codex? Это расходует лимит модели. Старый план останется сохранённым, существующие слои AE не удаляются.");
            if (!replaceConfirmed) { return; }
        }
        state.busy = true;
        state.planningRequest = true;
        state.cancelRequested = false;
        saveSettings();
        refreshActions();
        setStatus("Подготовка синхронизированных фраз и снимка композиции…", "loading");
        try {
            var source = await inputs(true);
            var model = el("codexModel") ? el("codexModel").value.trim() : "";
            var effort = el("codexEffort") ? el("codexEffort").value.trim() : "";
            var editingProfile=await window.AIBrollProfile?.forPlan(source.aeContext.composition.projectFile);
            if (state.cancelRequested) { setStatus("Создание плана отменено.","info"); return; }
            if(automatic){
                automatic.check();automatic.target(source.aeContext);
                if(!editingProfile || editingProfile.client!==automatic.client)throw Error("Изменился профиль клиента.");
            }
            var body = { aeContext: source.aeContext, alignment: source.alignment,
                ...(editingProfile ? {editingProfile:editingProfile} : {}),
                settings: settings(), model: model || null, effort: effort || null,
                replaceConfirmed: replaceConfirmed, planningScope: state.planningScope, planMode: "unified" };
            if (replacedId) { body.replacePlanId = replacedId; }
            if (automatic?.token) body.assemblyToken=automatic.token;
            var response;
            try {
                response = await request("/broll/plans", body, 15000);
            } catch (error) {
                if (automatic || error.code !== "PLAN_HAS_MANUAL_EDITS" ||
                        replaceConfirmed || !window.confirm("Есть изменённый монтажный план. Заменить его новым анализом?")) {
                    throw error;
                }
                body.replaceConfirmed = true;
                response = await request("/broll/plans", body, 15000);
            }
            if (!response.plan || !response.plan.id) { throw new Error("Помощник не вернул номер монтажного плана."); }
            state.planningRequest = false;
            state.newPlanId = automatic ? "" : response.plan.id;
            state.startedAt = Date.now();
            state.cardErrors = {};
            renderPlan(response.plan);
            try { await loadStoredAlignment(); }
            catch (error) {
                setStatus("План создан, но синхронизацию пока не удалось сохранить: " +
                    messageOf(error), "error");
            }
            if (response.reused) {
                state.newPlanId = "";
                setStatus("Открыт сохранённый план. Новый запрос Codex не выполнялся. Для нового анализа нажмите «Удалить план и создать новый».", "info");
            } else if (PENDING[response.plan.status]) { schedulePoll(); }
            else if (response.plan.status === "ready") {
                state.newPlanId = "";
                if(!automatic) void preparePlanMaterials();
            }
        } catch (error) {
            if(automatic)throw error;
            state.newPlanId = "";
            setStatus((state.plan ? "Новый план не создан; показан прежний. " : "") + messageOf(error), "error", undefined, undefined, error.code);
        } finally {
            state.planningRequest = false;
            state.busy = false;
            refreshActions();
        }
    }
    async function cancel() {
        if (state.batchRunning) {
            state.batchStopRequested = true;
            setStatus("Остановимся после текущей вставки. Уже выполненные действия останутся в AE; фоновый поиск продолжится.", "info");
            return;
        }
        var queuedImages = !!state.photoQueue;
        var queuedVideoSearch = !!(state.photoQueue && state.photoQueue.unified && state.localOperation && state.localOperation.kind === "search");
        if (queuedImages) { state.photoQueue = null; state.cancelRequested = true; updateButtons(); }
        if (webPending()) {
            state.cancelRequested = true;
            try {
                var cancelledWeb = await request(planPath() + "/cancel", {}, 15000);
                clearPoll();
                if (cancelledWeb.plan) { renderPlan(cancelledWeb.plan); }
                schedulePoll();
            } catch (error) { setStatus(messageOf(error), "error"); }
            return;
        }
        if (state.searchingAll || videoPending() || fallbackPending() || queuedVideoSearch || state.localOperation && state.localOperation.kind === "search") {
            state.cancelRequested = true;
            setStatus("Отменяем текущий поиск и не начинаем следующие карточки…", "info");
            try { await request(planPath() + "/cancel", {}, 15000); }
            catch (error) { setStatus("Не удалось прервать текущий поиск: " + messageOf(error) +
                " Следующие карточки не запускаются.", "error"); }
            return;
        }
        if (queuedImages) {
            setStatus("Подготовка изображений остановлена. Готовые варианты сохранены.", "info");
            return;
        }
        if (!state.plan || !PENDING[state.plan.status] || state.busy) { return; }
        state.busy = true;
        refreshActions();
        try {
            var response = await request(planPath() + "/cancel", {});
            state.newPlanId = "";
            clearPoll();
            if (response.plan) { renderPlan(response.plan); }
        } catch (error) {
            setStatus("Не удалось подтвердить отмену: " + messageOf(error) +
                " Проверьте состояние задачи перед новым запросом.", "error");
        } finally { state.busy = false; refreshActions(); }
    }
    async function searchUnifiedCard(id, body, success) {
        if (!state.plan || state.plan.status !== "ready" || state.busy || state.batchRunning || state.searchingAll || videoPending() || webPending() || fallbackPending()) return;
        var item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
        if (!isStock(item) || item.insertion && item.insertion.command) return;
        var planId = state.plan.id, key = planId + ":" + id;
        var operation = { id: id, kind: "search", startedAt: Date.now(), title: "Ищем варианты видео и проверяем кадры…" };
        state.videoOperations[key] = operation;
        refreshActions(); setStatus(operation.title, "loading", "broll-card-" + id);
        var stopProgress = monitorSearchProgress(planId, id, operation);
        try {
            var response = await request("/broll/plans/" + encodeURIComponent(planId) + "/suggestions/" + encodeURIComponent(id) + "/search", body, 240000);
            if (!state.plan || state.plan.id !== planId) return;
            if (!response.plan || response.plan.id !== planId || !Array.isArray(response.plan.suggestions)) throw new Error("Помощник не вернул результат поиска.");
            var updated = response.plan.suggestions.find(function (entry) { return entry.id === id; });
            if (!updated) throw new Error("Помощник не вернул обновлённую карточку видео.");
            // A different card can be approved or inserted while this POST is
            // pending. Wait for that foreground transaction, then merge only
            // the searched card so its older plan snapshot cannot undo edits.
            while (state.plan && state.plan.id === planId && (state.busy || state.batchRunning)) {
                await new Promise(function (resolve) { window.setTimeout(resolve, 250); });
            }
            if (!state.plan || state.plan.id !== planId) return;
            state.plan.suggestions = state.plan.suggestions.map(function (entry) { return entry.id === id ? updated : entry; });
            delete state.cardErrors[id];
            if (updated.search && ["error", "cancelled"].indexOf(updated.search.status) < 0) clearCardFields(id, ["query"]);
            renderPlan(state.plan, true);
            if (updated.search && updated.search.error) setStatus(updated.search.error.message, "error", "broll-card-" + id);
            else if (updated.search && updated.search.status === "cancelled") setStatus("Поиск видео отменён. Готовые материалы сохранены.", "info");
            else setStatus(success, "success", "broll-card-" + id, "searching");
        } catch (error) {
            if (state.plan && state.plan.id === planId) {
                state.cardErrors[id] = messageOf(error); setStatus(messageOf(error), "error", "broll-card-" + id);
            }
        } finally { stopProgress(); delete state.videoOperations[key]; refreshActions(); }
    }
    async function mutateCard(id, action, body, success, timeout) {
        if (action === "search" && unifiedPlan(state.plan)) return searchUnifiedCard(id, body, success);
        if (!state.plan || state.plan.status !== "ready" || state.busy ||
                state.searchingAll || state.batchRunning) { return; }
        state.busy = true;
        var stopSearchProgress = null;
        if (action === "search") {
            state.localOperation = { id: id, kind: "search", startedAt: Date.now(), title: "Ищем другие варианты видео…" };
            state.operationTimes[String(state.plan.id) + ":" + id] = state.localOperation.startedAt;
            setStatus("Ищем другие варианты в Magnific. Дождитесь результатов.", "loading", "broll-card-" + id);
        }
        refreshActions();
        if (action === "search" && unifiedPlan(state.plan)) stopSearchProgress = monitorSearchProgress(state.plan.id, id, state.localOperation);
        try {
            var response = await request(cardPath(id) + "/" + action, body, timeout);
            if (!response.plan) { throw new Error("Помощник не вернул обновлённый план."); }
            var updated = response.plan.suggestions && response.plan.suggestions.find(function (item) {
                return item.id === id;
            });
            delete state.cardErrors[id];
            if (action === "timing") { clearCardFields(id, ["start", "end"]); }
            if (action === "material") { clearCardFields(id, ["query", "web-url"]); }
            if (action === "search" && updated && updated.search && updated.search.status !== "error" && updated.search.status !== "cancelled") {
                clearCardFields(id, ["query"]);
            }
            renderPlan(response.plan);
            if (action === "search" && updated && updated.search && updated.search.status === "error") {
                setStatus(updated.search.error && updated.search.error.message || "Не удалось выполнить поиск Magnific.",
                    "error", "broll-card-" + id);
            } else if (action === "search" && updated && updated.search && updated.search.status === "cancelled") {
                setStatus("Поиск Magnific отменён.", "info");
            } else { setStatus(success, "success", null, action === "search" ? "searching" : ""); }
        } catch (error) {
            state.cardErrors[id] = messageOf(error);
            renderPlan(state.plan);
            setStatus("Карточка " + id + ": " + messageOf(error), "error", "broll-card-" + id);
        } finally { if (stopSearchProgress) stopSearchProgress(); state.localOperation = null; state.busy = false; refreshActions(); }
    }
    function monitorSearchProgress(planId, id, operation) {
        var stopped = false, timer = null;
        async function read() {
            if (stopped || !state.plan || state.plan.id !== planId || (state.localOperation !== operation && state.videoOperations[planId + ":" + id] !== operation)) return;
            try {
                var response = await AIBrollHelper.requestJson("/broll/plans/" + encodeURIComponent(planId), { timeout: 5000 });
                if (stopped || !state.plan || state.plan.id !== planId || (state.localOperation !== operation && state.videoOperations[planId + ":" + id] !== operation)) return;
                var remote = response.plan && response.plan.id === planId && response.plan.suggestions.find(function (item) { return item.id === id; });
                if (remote && remote.search && remote.search.status === "searching" && remote.search.message) {
                    operation.title = String(remote.search.message); renderCards();
                    if (!state.busy && !state.batchRunning) setStatus(operation.title, "loading", "broll-card-" + id);
                }
            } catch (_) { /* Status reads never replay the search or discard current choices. */ }
            if (!stopped) timer = window.setTimeout(read, 1000);
        }
        timer = window.setTimeout(read, 1000);
        return function () { stopped = true; if (timer !== null) window.clearTimeout(timer); };
    }
    async function searchAll(initial) {
        if (queuedMaterialPlan(state.plan)) { preparePhotoBatch(initial); return; }
        if (!state.plan || state.plan.status !== "ready" || state.searchingAll || state.batchRunning ||
                state.stockMode === "") { return; }
        // One card per pass releases the editor promptly; the next card is explicit.
        var ids = unsearchedItems().slice(0, 1).map(function (item) { return item.id; });
        if (!ids.length) { return; }
        state.searchingAll = true;
        state.cancelRequested = false;
        refreshActions();
        var failures = 0;
        var firstFailure = "";
        var firstFailureId = "";
        var searchCancelled = false;
        try {
            for (var i = 0; i < ids.length; i += 1) {
                if (state.cancelRequested) { break; }
                state.localOperation = { id: ids[i], startedAt: Date.now(), title: "Ищем варианты в Magnific…" };
                state.operationTimes[String(state.plan.id) + ":" + ids[i]] = state.localOperation.startedAt;
                refreshActions();
                setStatus("Поиск Magnific: " + (i + 1) + " из " + ids.length +
                    ". Оригиналы не скачиваются.", "loading");
                try {
                    var response = await request(cardPath(ids[i]) + "/search", {}, 90000);
                    if (!response.plan) { throw new Error("Помощник не вернул результаты поиска."); }
                    delete state.cardErrors[ids[i]];
                    renderPlan(response.plan);
                    var updated = response.plan.suggestions && response.plan.suggestions.find(function (item) {
                        return item.id === ids[i];
                    });
                    if (updated && updated.search && updated.search.status === "error") {
                        failures += 1;
                        if (!firstFailure) {
                            firstFailure = updated.search.error && updated.search.error.message || "Не удалось выполнить поиск Magnific.";
                            firstFailureId = ids[i];
                        }
                    } else if (updated && updated.search && updated.search.status === "cancelled") {
                        searchCancelled = true;
                        break;
                    }
                } catch (error) {
                    failures += 1;
                    state.cardErrors[ids[i]] = messageOf(error);
                    if (!firstFailure) { firstFailure = messageOf(error); firstFailureId = ids[i]; }
                    renderPlan(state.plan);
                }
            }
        } finally {
            state.localOperation = null;
            state.searchingAll = false;
            setStatus(state.cancelRequested || searchCancelled ? "Поиск остановлен. Готовые результаты сохранены." :
                failures ? "Поиск завершён с ошибками в " + failures + " карточках: " + firstFailure :
                    initial ? "Первая карточка готова. Можно выбрать и вставить её; остальные ищутся кнопкой ниже." :
                        "Поиск дополнительных вариантов завершён.", failures ? "error" : state.cancelRequested || searchCancelled ? "info" : "success",
                failures && firstFailureId ? "broll-card-" + firstFailureId : "brollStatus",
                !failures && !state.cancelRequested && !searchCancelled ? "searching" : "");
            refreshActions();
        }
    }
    async function approveAll() {
        if (!state.plan || state.busy || state.searchingAll || state.batchRunning || !selectableItems().length) { return; }
        state.busy = true; refreshActions();
        try {
            var manualCount = selectableItems().filter(needsVisualAcknowledgement).length;
            var response = await request(planPath() + "/approve-all", {});
            if (response.plan) { renderPlan(response.plan); }
            setStatus((response.count > 0
                ? "Одобрено предложений: " + response.count + ". Перед вставкой будет отдельное подтверждение."
                : "Нет новых предложений для массового одобрения.") + (manualCount
                    ? " Видео без автопроверки: " + manualCount + ". Просмотрите и одобрите их отдельно в карточках." : ""), response.count > 0 ? "success" : "info");
        } catch (error) { setStatus(messageOf(error), "error"); }
        finally { state.busy = false; refreshActions(); }
    }
    async function seek(item) {
        if (!state.plan || !AIBrollCEP || typeof AIBrollCEP.seekBroll !== "function") { return; }
        try {
            await AIBrollCEP.seekBroll(state.plan.composition.id, state.plan.targetProjectFile, item.startFrame);
        } catch (error) { setStatus("Не удалось перейти к таймкоду: " + messageOf(error), "error"); }
    }

    function applyCommand(command,id) {
        var item=state.plan.suggestions.find(row=>row.id===id);
        if(splitSlide(state.plan,item))command=Object.assign({},command,{split:true});
        if (command.type === "web_scene"){
            // A skip upstream can promote a prepared half-height site to full.
            var area=command.manifest?.placement,frame=state.plan.composition;
            if(!command.split && area && !area.x && !area.y && area.width===frame.width && area.height===Math.floor(frame.height/2))
                command=Object.assign({},command,{expand:true});
            return AIBrollCEP.applyWebScene(command);
        }
        if (command.type === "image") return AIBrollCEP.applyPlannedImage(command);
        return AIBrollCEP.applyPlannedVideo(command);
    }
    function readCommand(command) {
        if (command.type === "web_scene") return AIBrollCEP.readWebScene(command);
        if (command.type === "image") return AIBrollCEP.readPlannedImage(command);
        return AIBrollCEP.readPlannedVideo(command);
    }
    async function reportApplied(id, command, alreadyStarted, alignment) {
        var problem = null;
        if (!alreadyStarted) {
            try { await applyCommand(command,id); }
            catch (error) { problem = safeError(error); }
        }
        var observation = null;
        var after = null;
        try { observation = await readCommand(command); }
        catch (error) { if (!problem) { problem = safeError(error); } }
        try {
            after = await AIBrollCEP.getBrollContext(state.plan.composition.id,
                state.plan.targetProjectFile, state.plan.sourceLayer.id);
        } catch (error) { if (!problem) { problem = safeError(error); } }
        var response = await request(cardPath(id) + "/apply/report", {
            observation: observation, aeContextAfter: after, alignment: alignment,
            error: problem, attemptId: command.attemptId
        }, 30000);
        if (!response.plan) { throw new Error("Помощник не вернул отчёт о фактической вставке."); }
        renderPlan(response.plan);
        var updated = response.plan.suggestions && response.plan.suggestions.find(function (item) { return item.id === id; });
        if (!updated || !updated.insertion || updated.insertion.status !== "inserted") {
            var failure = updated && updated.insertion && updated.insertion.error;
            var error = new Error(failure && failure.message || "Вставка не подтверждена повторным чтением After Effects.");
            error.code = failure && failure.code;
            throw error;
        }
        delete state.cardErrors[id];
    }
    async function waitForStockDownload(planId, route) {
        var deadline = Date.now() + 13 * 60 * 1000;
        while (Date.now() < deadline && state.plan && state.plan.id === planId) {
            try {
                var response = await AIBrollHelper.requestJson(route + "/progress", { timeout: 5000 });
                var progress = response.progress || {};
                if (progress.status === "downloading" && Number.isFinite(progress.percent)) {
                    state.downloadPercent = progress.percent;
                    publishProgress();
                } else if (progress.status !== "downloading" && progress.status !== "preparing") {
                    if (progress.status === "error" && progress.error) {
                        // A rejected preflight may leave the card unchanged.
                        var detail = progress.error;
                        if (detail.status) {
                            var failure = new Error(detail.message);
                            failure.code = detail.code;
                            throw failure;
                        }
                    }
                    return await AIBrollHelper.requestJson("/broll/plans/" + encodeURIComponent(planId), { timeout: 10000 });
                }
            } catch (error) {
                if (["TIMEOUT", "NETWORK_ERROR", "INVALID_TOKEN", "NO_TOKEN", "SESSION_CHANGED"].indexOf(error.code) < 0) throw error;
            }
            await new Promise(function (resolve) { window.setTimeout(resolve, 1000); });
        }
        var unknown = new Error("Итог скачивания пока недоступен. Откройте тот же план и проверьте состояние карточки.");
        unknown.code = "DOWNLOAD_OUTCOME_UNKNOWN";
        throw unknown;
    }
    async function downloadOne(id, alignment) {
        var source = await inputs(false, true);
        batchProgress("downloading", state.batchProgress.current, state.batchProgress.total);
        var item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
        var background = state.stockJobs && isStock(item);
        var route = cardPath(id) + "/download", planId = state.plan.id;
        var stopProgress = background ? function () { state.downloadPercent = null; publishProgress(); } : watchDownloadProgress(id);
        var downloaded;
        try {
            var payload = { aeContext: source.aeContext, alignment: alignment, confirmed: true };
            if (background) { payload.background = true; }
            try { downloaded = await request(route, payload, background ? 15000 : 660000); }
            catch (error) {
                if (!background || ["TIMEOUT", "NETWORK_ERROR", "INVALID_TOKEN"].indexOf(error.code) < 0) throw error;
                // A lost acknowledgement is recovered by reading, never by posting another ticket request.
            }
            if (background && (!downloaded || downloaded.accepted)) {
                downloaded = await waitForStockDownload(planId, route);
            }
        } finally { stopProgress(); }
        if (!state.plan || state.plan.id !== planId) {
            var changed = new Error("Активный план изменился во время загрузки. Вернитесь к исходному плану.");
            changed.code = "STALE_PLAN";
            throw changed;
        }
        if (!downloaded.plan) { throw new Error("Помощник не подтвердил скачивание видео."); }
        renderPlan(downloaded.plan);
        var downloadedItem = downloaded.plan.suggestions && downloaded.plan.suggestions.find(function (item) {
            return item.id === id;
        });
        if (!downloadedItem || !downloadedItem.download || downloadedItem.download.status !== "downloaded") {
            var downloadError = downloadedItem && downloadedItem.download && downloadedItem.download.error;
            var failedDownload = new Error(downloadError && downloadError.message || "Видео не скачано. Вставка не начиналась.");
            failedDownload.code = downloadError && downloadError.code || "DOWNLOAD_FAILED";
            if (downloadedItem && downloadedItem.download && downloadedItem.download.status === "unknown") {
                failedDownload.code = "DOWNLOAD_OUTCOME_UNKNOWN";
            }
            throw failedDownload;
        }
    }
    async function insertOne(id, alignment) {
        // Each operation gets a fresh AE snapshot. The cached alignment is the
        // same verified result captured before earlier inserts shifted indices.
        var source = await inputs(false, true);
        batchProgress("applying", state.batchProgress.current, state.batchProgress.total);
        var item = state.plan.suggestions.find(function (entry) { return entry.id === id; });
        var payload = { aeContext: source.aeContext, alignment: alignment };
        if (retryableWeb(item)) {
            // The batch confirmation authorizes a new attempt only after a
            // failed attempt was verified absent. Never retry an unknown result.
            payload.retryObservation = await readCommand(item.insertion.command);
            payload.retryConfirmed = true;
        }
        var begin = await request(cardPath(id) + "/apply/begin", payload, 30000);
        if (begin.plan) { renderPlan(begin.plan); }
        if (!begin.command) { throw new Error("Помощник не вернул проверенную команду вставки."); }
        // A repeated click or a lost response may have already started this
        // command. Never invoke the JSX edit again in that case.
        batchProgress("verifying", state.batchProgress.current, state.batchProgress.total);
        await reportApplied(id, begin.command, begin.alreadyStarted === true, alignment);
    }
    async function reconcilePriorInsertions() {
        var base = "/broll/plans/" + encodeURIComponent(state.plan.id) + "/blockers";
        var response = await AIBrollHelper.requestJson(base, { timeout: 10000 });
        if (!response || !Array.isArray(response.blockers)) { throw new Error("Помощник не вернул состояние предыдущих вставок."); }
        state.priorBlockersPlanId = response.blockers.length ? state.plan.id : "";
        updateButtons();
        if (!response.blockers.length) { return 0; }
        if (response.blockers.some(function (entry) { return entry.status !== "unknown" || entry.kind !== "insertion"; })) {
            throw new Error("Незавершённая операция предыдущего плана требует отдельной проверки. Новые скачивания и вставки не начаты.");
        }
        setStatus("Проверяю незавершённые вставки предыдущего плана в AE. Слои не изменяются…", "loading");
        var target = state.plan;
        var context = await AIBrollCEP.getBrollContext(target.composition.id, target.targetProjectFile, target.sourceLayer.id);
        var observation = await AIBrollCEP.readPriorBrollCommands(target.composition.id,
            target.targetProjectFile, target.sourceLayer.id,
            response.blockers.map(function (entry) { return entry.command; }));
        var reconciled = await request(base + "/reconcile", { aeContext: context, observation: observation }, 30000);
        if (!reconciled || !Array.isArray(reconciled.blockers)) { throw new Error("Не получен результат проверки предыдущих вставок."); }
        if (reconciled.blockers.length) {
            throw new Error("В AE найдены слои или материалы незавершённой вставки предыдущего плана. Проверьте их перед продолжением. Повторная вставка автоматически не выполнялась.");
        }
        state.priorBlockersPlanId = "";
        return reconciled.resolved ? reconciled.resolved.length : response.blockers.length;
    }
    async function checkPriorInsertions() {
        if (!state.plan || state.busy || state.searchingAll || state.batchRunning || webPending()) { return; }
        state.busy = true; refreshActions();
        try {
            var count = await reconcilePriorInsertions();
            setStatus(count ? "Прежние слои отсутствуют в AE; устаревшая блокировка снята. Композиция не изменялась. Можно вставить одобренные материалы." :
                "Незавершённых вставок прежних планов нет. Композиция не изменялась.", "success");
        } catch (error) { setStatus(messageOf(error), "error", "brollPriorCheckButton"); }
        finally { state.busy = false; refreshActions(); }
    }
    async function insertApproved(automatic) {
        if (state.stockMode !== "live" || state.plan && state.plan.mode !== "live") {
            setStatus("Этот план или подключение создано старым тестовым режимом. Вставка заблокирована; перезапустите актуальный Helper.", "error");
            return;
        }
        if (!state.plan || state.plan.status !== "ready" || state.busy ||
                state.searchingAll || state.batchRunning) { return; }
        if (hasUnresolvedInsertion()) {
            setStatus("Сначала нажмите «Уточнить результат» у предыдущей вставки. Остальные видео пока не скачиваются.", "error");
            return;
        }
        var ids = approvedItems().map(function (item) { return item.id; });
        if (!ids.length) { return; }
        var downloadCount = approvedItems().filter(needsDownload).length;
        var retryCount = approvedItems().filter(function (item) {
            return item.download && item.download.status === "error";
        }).length;
        var confirmation = "Вставить " + ids.length + " одобренных B-roll в выбранную композицию? ";
        if (downloadCount) {
            confirmation += "Перед вставкой " + downloadCount + " недостающих видео будут скачаны через Magnific; это может расходовать кредиты. ";
        } else {
            confirmation += "Файлы уже скачаны; повторная загрузка не требуется. ";
        }
        confirmation += "Если интервал уже занят ручной вставкой, новый слой появится выше неё на том же таймкоде. " +
            "Изображение автоматически заполнит кадр без искажения пропорций. Каждая вставка будет проверена повторным чтением After Effects.";
        if (retryCount) {
            confirmation += " Для " + retryCount + " роликов это будет повторная попытка после ошибки скачивания.";
        }
        var applyRetryCount = approvedItems().filter(retryableWeb).length;
        if (applyRetryCount) {
            confirmation += " Повторных попыток вставки: " + applyRetryCount +
                ". Перед повтором будет снова проверено отсутствие слоя в AE.";
        }
        var confirmedPlanId = state.plan.id;
        state.busy = true; refreshActions();
        try {
            if (!window.AIBrollDialog) { throw new Error("Не загрузилось окно подтверждения. Перезапустите панель."); }
            var needsConsent=approvedItems().some(function(r){return isStock(r) && needsDownload(r) || retryableWeb(r) || r.download?.status==="error";});
            if ((!automatic || needsConsent) && !await window.AIBrollDialog.confirm(confirmation)) { return; }
            if(automatic)automatic.check();
            if (!state.plan || state.plan.id !== confirmedPlanId ||
                    JSON.stringify(approvedItems().map(function (item) { return item.id; })) !== JSON.stringify(ids)) {
                throw new Error("План или одобренные материалы изменились. Проверьте выбор и подтвердите вставку заново.");
            }
        } catch (error) { setStatus(messageOf(error), "error"); return; }
        finally { state.busy = false; refreshActions(); }
        var alignment;
        state.busy = true; refreshActions();
        try {
            await reconcilePriorInsertions();
            try { alignment = await ensurePlanAlignment(); }
            catch (alignmentError) {
                throw new Error("Синхронизация недоступна или устарела: " + messageOf(alignmentError) +
                    " Сохранённый план можно просматривать, но для вставки повторите синхронизацию речи.");
            }
        }
        catch (error) {
            setStatus(messageOf(error), "error");
            return;
        } finally { state.busy = false; refreshActions(); }
        state.batchAlignment = alignment;
        state.recoveryAlignment = { planId: state.plan.id, alignment: alignment };
        state.batchRunning = true;
        state.batchStopRequested = false;
        batchProgress(downloadCount ? "downloading" : "applying", 1, ids.length);
        refreshActions();
        var completed = 0;
        var failed = 0;
        var uncertain = false;
        var staleMessage = "";
        var pausedMessage = "";
        var speechChanged = false;
        var firstFailureMessage = "";
        var firstFailureId = "";
        try {
            for (var i = 0; i < ids.length; i += 1) {
                if (state.batchStopRequested) { break; }
                if(automatic)automatic.check();
                var id = ids[i];
                var current = state.plan.suggestions.find(function (item) { return item.id === id; });
                batchProgress(current && needsDownload(current) ? "downloading" : "applying", i + 1, ids.length);
                setStatus("Загрузка и вставка " + (i + 1) + " из " + ids.length + ".", "loading");
                try {
                    if (current && needsDownload(current)) { await downloadOne(id, alignment); }
                    if(automatic)automatic.check();
                    await insertOne(id, alignment);
                    completed += 1;
                } catch (error) {
                    failed += 1;
                    state.cardErrors[id] = messageOf(error);
                    if (!firstFailureMessage) { firstFailureMessage = messageOf(error); firstFailureId = id; }
                    renderPlan(state.plan);
                    if (["STALE_PLAN", "STALE_ALIGNMENT", "TARGET_LAYER_CHANGED"].indexOf(error.code) >= 0) {
                        staleMessage = messageOf(error);
                        speechChanged = error.code !== "STALE_PLAN";
                        break;
                    }
                    if (["TARGET_PROJECT_CHANGED", "TARGET_COMPOSITION_CHANGED", "NO_COMPOSITION", "STALE_CONTEXT"].indexOf(error.code) >= 0 &&
                            !hasUnresolvedInsertion()) {
                        pausedMessage = messageOf(error);
                        break;
                    }
                    // If the Helper or AE connection is lost after apply/begin,
                    // the result must be read before any further AE mutation.
                    if (["TIMEOUT", "NETWORK_ERROR", "AE_RESULT_UNKNOWN", "STALE_SNAPSHOT",
                            "STALE_COMPOSITION", "DOWNLOAD_OUTCOME_UNKNOWN"].indexOf(error.code) >= 0 ||
                            (state.plan.suggestions || []).some(function (item) {
                                return item.id === id && item.insertion &&
                                    ["applying", "unknown"].indexOf(item.insertion.status) >= 0;
                            })) {
                        uncertain = true;
                        break;
                    }
                }
            }
        } finally {
            state.batchRunning = false;
            state.batchAlignment = null;
            state.batchProgress = null;
            refreshActions();
            if (staleMessage) {
                setStatus("План устарел; новые скачивания остановлены. " + staleMessage + (speechChanged
                    ? " Верните прежний монтаж речи или заново синхронизируйте изменённый слой и создайте новый план."
                    : " Верните прежнее состояние AE либо выделите исходный MP4 с речью и создайте новый план.") +
                    " Прежние выборы сохранены.", "error", "broll-card-" + firstFailureId);
            } else if (pausedMessage) {
                setStatus(pausedMessage + " Откройте целевую композицию и снова подтвердите вставку. Выбор и скачанные файлы сохранены.",
                    "error", "broll-card-" + firstFailureId);
            } else if (uncertain) {
                setStatus("Итог последнего скачивания или вставки неизвестен. Проверьте папку B-roll и слой в AE перед повтором; команда автоматически не повторялась.", "error");
                if (window.AIBrollTopBar && firstFailureMessage) {
                    window.AIBrollTopBar.reportError(firstFailureMessage, "broll-card-" + firstFailureId);
                }
            } else if (state.batchStopRequested) {
                setStatus("Пакет остановлен. Вставлено и проверено: " + completed +
                    ". Уже добавленные слои можно отменить через Undo в AE.", "info");
            } else if (failed) {
                setStatus("Вставлено и проверено: " + completed + ". Ошибок: " + failed +
                    ". Остальные одобренные предложения сохранены.", "info");
                if (window.AIBrollTopBar && firstFailureMessage) {
                    window.AIBrollTopBar.reportError(firstFailureMessage, "broll-card-" + firstFailureId);
                }
            } else {
                setStatus("Вставлено и проверено в AE: " + completed + ".", "success", null, "applying");
            }
            void refreshSource();
        }
    }
    async function closeShortGaps() {
        if (!state.plan || state.plan.status !== "ready" || state.busy ||
                state.searchingAll || state.batchRunning || !shortInsertedSeams().length) { return; }
        try {
            var health = await AIBrollHelper.requestJson("/health", { timeout: 5000 });
            if (health.brollBridge !== "plan-search-apply-seam-v2") {
                setStatus("Запущен старый Helper без исправления разрывов. Сохраните проект и перезапустите After Effects, затем откройте панель снова.", "error");
                return;
            }
        } catch (healthError) {
            setStatus("Не удалось проверить версию Helper: " + messageOf(healthError), "error");
            return;
        }
        var seams = shortInsertedSeams();
        if (!window.confirm("Сомкнуть короткие разрывы между уже вставленными B-roll (" + seams.length + ")? " +
                "Проверенный предыдущий слой будет продлён на 1–3 кадра до следующего. " +
                "Исходный MP4 и синхронизация речи не меняются. Каждое изменение можно отменить через Undo в After Effects.")) {
            return;
        }
        state.busy = true;
        refreshActions();
        var completed = 0;
        var failed = 0;
        try {
            var alignment = await ensurePlanAlignment();
            for (var i = 0; i < seams.length; i += 1) {
                var pair = seams[i];
                setStatus("Смыкание разрыва " + (i + 1) + " из " + seams.length + "…", "loading");
                var aeContext = await AIBrollCEP.getBrollContext(
                    state.plan.composition.id, state.plan.targetProjectFile, state.plan.sourceLayer.id);
                var begin = await request(cardPath(pair.firstId) + "/seam/begin", {
                    aeContext: aeContext, alignment: alignment, confirmed: true
                }, 30000);
                if (!begin.plan || !begin.command) {
                    throw new Error("Помощник не сохранил команду исправления разрыва.");
                }
                renderPlan(begin.plan);
                if (begin.completed === true) { completed += 1; continue; }
                var command = begin.command;
                var problem = null;
                if (!begin.alreadyStarted) {
                    try { await AIBrollCEP.extendPlannedVideo(command); }
                    catch (error) { problem = safeError(error); }
                }
                var oldObservation = null;
                var newObservation = null;
                var after = null;
                var observedCommand = {
                    targetCompId: command.targetCompId,
                    targetProjectFile: command.targetProjectFile,
                    targetLayerId: command.targetLayerId,
                    path: command.path,
                    startFrame: command.startFrame,
                    commandId: command.commandId,
                    endFrame: command.newEndFrame
                };
                try { newObservation = await AIBrollCEP.readPlannedVideo(observedCommand); }
                catch (error) { if (!problem) { problem = safeError(error); } }
                observedCommand.endFrame = command.oldEndFrame;
                try { oldObservation = await AIBrollCEP.readPlannedVideo(observedCommand); }
                catch (error) { if (!problem) { problem = safeError(error); } }
                try {
                    after = await AIBrollCEP.getBrollContext(
                        command.targetCompId, command.targetProjectFile, command.targetLayerId);
                } catch (error) { if (!problem) { problem = safeError(error); } }
                var response = await request(cardPath(pair.firstId) + "/seam/report", {
                    newObservation: newObservation, oldObservation: oldObservation,
                    aeContextAfter: after, alignment: alignment, error: problem
                }, 30000);
                if (!response.plan) { throw new Error("Помощник не сохранил проверку разрыва."); }
                renderPlan(response.plan);
                var updated = response.plan.suggestions.find(function (item) { return item.id === pair.firstId; });
                if (updated && updated.seamRepair && updated.seamRepair.status === "completed") {
                    completed += 1;
                } else if (updated && updated.seamRepair && updated.seamRepair.status === "error") {
                    failed += 1;
                    state.cardErrors[pair.firstId] = updated.seamRepair.error && updated.seamRepair.error.message ||
                        "Разрыв не исправлен; состояние AE не изменилось.";
                } else {
                    throw new Error(updated && updated.seamRepair && updated.seamRepair.error &&
                        updated.seamRepair.error.message ||
                        "Результат изменения неясен. Проверьте AE перед повтором; команда не будет запущена повторно автоматически.");
                }
            }
            setStatus("Сомкнуто разрывов: " + completed + (failed ? ". Не удалось: " + failed +
                ". Остальные вставки сохранены." : ". Слои и план повторно проверены."),
            failed ? "info" : "success");
        } catch (error) {
            setStatus("Смыкание остановлено после " + completed + " разрывов: " + messageOf(error) +
                " Проверьте текущий план и слои AE перед повтором.", "error");
        } finally { state.busy = false; refreshActions(); }
    }
    async function checkInserted(item) {
        if (item.removal && ['applying', 'unknown'].indexOf(item.removal.status) >= 0) return removeInserted(item, true);
        if (!state.plan || state.busy || state.searchingAll || state.batchRunning ||
                !item.insertion || !item.insertion.command) { return; }
        state.busy = true; refreshActions();
        try {
            if (item.motionUpdate && ["applying", "unknown"].indexOf(item.motionUpdate.status) >= 0) {
                await reportWebMotion(item.id, item.motionUpdate, null);
                return;
            }
            if (["applying", "unknown"].indexOf(item.insertion.status) >= 0) {
                var alignment;
                try {
                    alignment = state.recoveryAlignment && state.recoveryAlignment.planId === state.plan.id
                        ? state.recoveryAlignment.alignment : await ensurePlanAlignment();
                } catch (_) {
                    throw new Error("Для уточнения результата нужна синхронизация исходного речевого MP4 из этого плана.");
                }
                await reportApplied(item.id, item.insertion.command, true, alignment);
                setStatus("Состояние вставки повторно прочитано в AE и сохранено в отчёте.", "success");
                return;
            }
            var observation = await readCommand(item.insertion.command);
            var response = await request(cardPath(item.id) + "/removed", { observation: observation });
            if (response.plan) { renderPlan(response.plan); }
            setStatus(observation.status === "present" ? "Слой найден в AE." :
                "Слой не найден или изменён. Автоматически он не восстанавливается.",
                observation.status === "present" ? "success" : "info");
        } catch (error) {
            setStatus("Не удалось проверить слой: " + messageOf(error), "error");
        } finally { state.busy = false; refreshActions(); }
    }
    async function removeInserted(item, verifyOnly) {
        if (!state.plan || state.busy || state.batchRunning || state.searchingAll) return;
        state.busy = true; refreshActions();
        try {
            if (!verifyOnly && !await window.AIBrollDialog.confirm('Удалить только этот B-roll из композиции AE и снова открыть выбор материалов? Другие вставки сохранятся. Файл на диске останется для повторного использования.', { title: 'Удаление B-roll', acceptLabel: 'Удалить B-roll' })) return;
            var alignment = await ensurePlanAlignment(), source = await inputs(false, true), begin;
            if (verifyOnly) begin = { command: item.removal.command, alreadyStarted: true };
            else begin = await request(cardPath(item.id) + '/remove/begin', { confirmed: true, aeContext: source.aeContext, alignment: alignment }, 30000);
            if (begin.plan) renderPlan(begin.plan);
            var command = begin.command, problem = null;
            if (!command) throw new Error('Helper не вернул команду удаления.');
            if (!begin.alreadyStarted) try { await AIBrollCEP.removePlannedBroll(command); } catch (error) { problem = safeError(error); }
            var observation = null, after = null;
            try { observation = await readCommand(command); } catch (error) { problem = problem || safeError(error); }
            try { after = await AIBrollCEP.getBrollContext(command.targetCompId, command.targetProjectFile, command.targetLayerId); } catch (error) { problem = problem || safeError(error); }
            var response = await request(cardPath(item.id) + '/remove/report', { removalId: command.removalId, observation: observation, aeContextAfter: after, alignment: alignment, error: problem }, 30000);
            renderPlan(response.plan);
            var updated = response.plan.suggestions.find(function (s) { return s.id === item.id; });
            if (updated.insertion.command) throw new Error(updated.removal && updated.removal.error && updated.removal.error.message || 'Удаление не подтверждено.');
            delete state.cardErrors[item.id]; setStatus('B-roll удалён из AE. Можно выбрать другой вариант или выполнить новый поиск.', 'success', 'broll-card-' + item.id);
        } catch (error) { setStatus(messageOf(error), 'error', 'broll-card-' + item.id); }
        finally { state.busy = false; refreshActions(); }
    }
    function updateElapsed() {
        if (typeof document.querySelectorAll === "function") {
            Array.prototype.forEach.call(document.querySelectorAll(".broll-operation-elapsed"), function (label) {
                var startedAt = Number(label.getAttribute("data-started-at"));
                if (startedAt > 0) { label.textContent = "Ожидание: " + Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) + " с"; }
            });
        }
        var pending = state.plan && PENDING[state.plan.status];
        var target = el("brollElapsed");
        target.hidden = !pending;
        if (pending) {
            if (!state.startedAt) { state.startedAt = Date.now(); }
            target.textContent = "Ожидание: " + Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000)) + " с";
        } else { state.startedAt = 0; }
    }
    // Auto mode owns only plans explicitly started in this view. Existing manual plans
    // remain available in Full and must never be silently approved or superseded.
    var autoMotion = null;
    function assertIdle() {
        if (state.busy || state.restoreBusy || state.searchingAll || state.batchRunning || state.photoQueue ||
            webPending() || videoPending() || fallbackPending() || PENDING[state.plan?.status] || hasUnresolvedInsertion())
            throw Error("Проверьте незавершённую операцию в полном режиме.");
    }
    async function previous(target) {
        assertIdle();
        var route="/broll/current?projectFile="+encodeURIComponent(target.projectFile)+"&compositionId="+target.compositionId;
        var plan=(await AIBrollHelper.requestJson(route,{timeout:15000})).plan;
        if (plan && !["error","cancelled"].includes(plan.status)) {
            // Re-importing footage creates a new layer. A historical plan must
            // never resume against it. Allow the verified speech pair and panel captions.
            if(plan.status==="ready" && plan.sourceLayer?.id && plan.sourceLayer.id!==target.layerId &&
               plan.suggestions.every(row=>!["unknown","applying"].includes(row.insertion?.status) &&
                   !["unknown","applying"].includes(row.removal?.status) &&
                   !["unknown","applying"].includes(row.motionUpdate?.status) &&
                   !["unknown","applying"].includes(row.seamRepair?.status))){
                const live=await AIBrollCEP.getBrollContext(target.compositionId,target.projectFile,target.layerId,true);
                const layers=live.layers||[];
                const linkedWav=live.layer.alignedAudioPath;
                // A stopped build may already have applied speed. AE verifies
                // the one linked WAV before reporting alignedAudioPath.
                const others=layers.filter(l=>l.id!==target.layerId && !l.managedCaption);
                const speechOnly=linkedWav ? others.length===1 && others[0].hasAudio && !others[0].hasVideo
                    : others.length===0;
                if(speechOnly && layers.some(l=>l.id===target.layerId) &&
                   !layers.some(l=>l.id===plan.sourceLayer.id) && live.layer.id===target.layerId &&
                   live.composition.compId===target.compositionId && live.composition.projectFile===target.projectFile)
                    return "";
            }
            if(plan.id!==target.saved || plan.planningScope!=="full" || plan.sourceLayer?.id!==target.layerId ||
               plan.editingProfile?.client!==target.client || plan.status!=="ready")
                throw Error("В композиции уже есть другой план. Откройте «Полный» или начните в новой композиции.");
            for(var row of plan.suggestions){
                if(row.insertion?.status==="inserted" && (!row.insertion.command ||
                   (await readCommand(row.insertion.command)).status!=="present"))
                    throw Error("Ранее вставленный слой изменён или отсутствует. Проверьте план в полном режиме.");
            }
            renderPlan(plan);
            assertIdle();
            return plan.id;
        }
        if(target.saved)throw Error("Сохранённый план недоступен. Проверьте проект в полном режиме.");
        return "";
    }
    async function waitAuto(check) {
        var until=Date.now()+30*60000;
        while(PENDING[state.plan?.status] || webPending() || videoPending() || fallbackPending()) {
            check();
            if(!AIBrollHelper.isConnected() || Date.now()>until)throw Error("Проверьте состояние задачи в полном режиме. Запрос не повторялся.");
            await new Promise(function(resolve){setTimeout(resolve,500);});
        }
        check();
    }
    async function autoMaterial(id,check,progress) {
        function read(){
            check();
            var row=state.plan.suggestions.find(function(r){return r.id===id;});
            if(!row)throw Error("Карточка исчезла.");
            return row;
        }
        async function change(action,body) {
            var planId=state.plan.id;
            check();
            var reply=await request(cardPath(id)+"/"+action,body,30000);
            if(reply.plan?.id!==planId || state.plan?.id!==planId)throw Error("Не подтверждён план.");
            renderPlan(reply.plan);
            if(webPending()){schedulePoll();await waitAuto(check);}
            return read();
        }
        var item=read();
        if(item.insertion?.command || item.insertion?.status==="removed" || item.decision==="approved")return;
        if(isClientMedia(item)){
            var filePath=state.plan.targetProjectFile;
            var library=await AIBrollHelper.requestJson("/broll/project-library",{method:"POST",body:{projectFile:filePath,action:"read"},timeout:15000});
            check();
            if(!library.binding || !window.AIBrollProfile.matches(filePath,library.binding))
                throw Error("Привяжите библиотеку Trends в профиле клиента.");
            state.plan.clientBinding=library.binding;
        }
        if(unpreparedMaterials(false).some(function(row){return row.id===id;})){
            if(isClientMedia(item))await prepareLibraryCard(id);
            else if(isPhoto(item))await preparePhotoCard(id,false,true);
            else if(item.materialType==="web")await prepareWebCard(id,"",null,{progress});
            else if(isStock(item))await mutateCard(id,"search",{automatic:true},"Поиск завершён.",240000);
            await waitAuto(check);
            item=read();
        }
        if(state.cardErrors[id])throw Error(state.cardErrors[id]);
        function usableVideo(row){
            var required=(row.endFrame-row.startFrame)*state.plan.composition.frameDuration;
            return row.search?.items?.find(v=>v.visualReview?.status==="accepted" &&
                Number.isFinite(v.durationSeconds) && v.durationSeconds+0.0001*state.plan.composition.frameDuration>=required);
        }
        function weakSource(row){
            return row.materialType==="web" && (row.web?.manifest?.requiresWarningConfirmation || row.web?.sourceSearchExhausted);
        }
        // Never replace a selection, retry an uncertain operation or spend credits during discovery.
        if(item.decision==="pending" && !item.selectedVideoId && !item.insertion?.command &&
           (!item.download || item.download.status==="none") && !item.generationChange && unifiedPlan(state.plan)){
            if(weakSource(item) && item.web.manifest?.requiresWarningConfirmation && !item.web.error){
                progress("Ищу другие источники без повторов");
                await prepareWebCard(id,"",null,{progress},undefined,true);
                await waitAuto(check);
                item=read();
            }
            if(isStock(item)){
                for(var round=0;round<2 && !usableVideo(item) && !item.search?.alternativeTried;round++){
                    if(item.search?.error || !["found","empty"].includes(item.search?.status))break;
                    progress(!item.search.autoReviewed && item.search.items?.length ? "Проверяю оставшиеся превью" : "Ищу другие видео");
                    await mutateCard(id,"search",{automatic:true,alternative:true},"Повторный поиск завершён.");
                    await waitAuto(check);
                    item=read();
                    if(state.cardErrors[id])throw Error(state.cardErrors[id]);
                }
            }
            var noVideo=isStock(item) && item.search?.alternativeTried && !item.search.error &&
                ["found","empty"].includes(item.search.status) && !usableVideo(item);
            if((noVideo || (weakSource(item) && (!item.web.error || item.web.sourceSearchExhausted))) &&
               state.plan.editingProfile?.sources?.motion!=="off" && item.decision==="pending" &&
               !item.selectedVideoId && !item.insertion?.command && !item.materialVariants?.motion){
                progress("Подходящего материала нет. Готовлю Motion по смыслу реплики");
                item=await change("material",{materialType:"motion",confirmed:true});
                if(!isMotion(item))throw Error("Helper не подтвердил замену на Motion.");
                return;
            }
        }
        if(isClientMedia(item)){
            var cm=item.clientMedia, file=cm?.variants?.[0];
            if(cm?.clientId!==library.binding.clientId || !file)throw Error(cm?.error?.message||"Нет материала клиента.");
            if(!cm.selectedId)item=await change("library/select",{fileId:file.id,selected:true});
        }else if(isPhoto(item)){
            var p=item.photo,variant=(p?.variants || [p?.asset]).find(function(v){
                return v && !(p.rejectedVariantIds||[]).includes(v.variantId||v.sha256);
            });
            if(!variant)throw Error(p?.error?.message||"Нет доступного изображения.");
            if(!p.selected)item=await change("photo/select",{selected:true,variantId:variant.variantId||variant.sha256});
            if(item.photo?.asset?.kind==="pinterest-preview")
                item=await change("photo/download",{confirmed:true,variantId:item.photo.asset.variantId});
            if(!photoReady(item))throw Error(item.photo?.error?.message||"Изображение не готово.");
        }else if(isStock(item)){
            if(!item.selectedVideoId){
                var video=usableVideo(item);
                if(!video)throw Error(item.search?.error?.message||"Выберите видео вручную. Ни одно превью не получило одобрения.");
                item=await change("select",{videoId:Number(video.id)});
            }
            if(needsVisualAcknowledgement(item))throw Error("Нужен просмотр видео.");
        }else if(!webReady(item) || item.web.manifest.requiresWarningConfirmation){
            throw Error(item.web?.error?.message || (item.web?.manifest?.requiresWarningConfirmation ?
                "Источник подтверждает речь частично. Просмотрите веб-сцену в «Полном» режиме." : "Проверьте веб-сцену."));
        }
        if(item.decision!=="approved")await change("approve",{approved:true});
    }
    async function assemble(job) {
        var id=job.previous;
        function check(){
            job.check();
            if(id && state.plan?.id!==id)throw Error("Сменился план монтажа.");
            if(hasUnresolvedInsertion())throw Error("Уточните результат вставки в полном режиме.");
        }
        check();assertIdle();
        if(!id){
            state.planningScope="full";
            await createPlan(false,job);
            id=state.plan?.id;
            if(!id || state.plan.planningScope!=="full" || state.plan.editingProfile?.client!==job.client)throw Error("Проверьте активный план и выбранного клиента.");
            await waitAuto(check);
            if(state.plan.status!=="ready")throw Error(state.plan.error?.message||el("brollStatus").textContent);
            job.save(id);
        }
        var issues=new Map(),rows=state.plan.suggestions.filter(function(row){return row.materialType!=="none" && row.decision!=="skipped";});
        for(var i=0;i<rows.length;i++){
            var row=rows[i];
            check();
            if(isMotion(row))continue;
            await job.advance("materials");check();
            const label="Материалы · "+(i+1)+" из "+rows.length,percent=60+20*i/rows.length;
            job.status(label,percent);
            try{await autoMaterial(row.id,check,stage=>job.status(label+" · "+stage,percent));}
            catch(e){
                check();
                if(["TIMEOUT","NETWORK_ERROR","INVALID_TOKEN","STALE_PLAN","STALE_ALIGNMENT"].includes(e.code) || webPending())throw e;
                issues.set(row.id,messageOf(e));
            }
        }
        check();
        if(approvedItems().length){
            await job.advance("insert");check();
            job.status("Скачиваю и проверяю вставки в AE",82);
            await insertApproved(job);
            check();
        }
        // A failed search may have changed the card type. Read the new controllers.
        var motions=state.plan.suggestions.filter(r=>isMotion(r) && r.decision!=="skipped");
        for(var m=0;m<motions.length;m++){
            await job.advance("motion");
            check();
            const label="Motion · "+(m+1)+" из "+motions.length+(splitSlide(state.plan,motions[m])?" · 50/50":" · Весь экран"),percent=85+14*m/motions.length;
            job.status(label,percent);
            autoMotion=motionCards[motions[m].id]?.controller;
            if(!autoMotion)throw Error("Откройте карточку Motion в полном режиме.");
            try{
                var warning=await autoMotion.auto({check:check,advance:job.advance,progress:stage=>job.status(label+" · "+stage,percent)});
                if(warning)issues.set(motions[m].id,warning);
            }catch(error){
                check();
                var number=state.plan.suggestions.findIndex(r=>r.id===motions[m].id)+1;
                var resume=["CODEX_OUTCOME_UNKNOWN","TIMEOUT","NETWORK_ERROR","CODEX_CLOSED"].includes(error.code);
                throw Error("Motion №"+number+". "+messageOf(error)+(resume ?
                    " После восстановления связи нажмите «Собрать ролик». Панель проверит слои в AE и пропустит готовые сцены." : ""));
            }finally{autoMotion=null;}
        }
        var remaining=state.plan.suggestions.filter(function(r){return r.decision!=="skipped" && r.materialType!=="none" &&
            !isMotion(r) && r.insertion?.status!=="inserted";});
        var notes=new Map();
        remaining.forEach(function(r){
            if(!issues.has(r.id))issues.set(r.id,r.insertion?.status==="removed" ?
                "Слой удалён вручную." : "Проверьте состояние вставки.");
        });
        // Match the numbers shown in the full plan, including skipped cards.
        state.plan.suggestions.forEach(function(r,index){
            var reason=issues.get(r.id);
            if(!reason)return;
            if(!notes.has(reason))notes.set(reason,[]);
            notes.get(reason).push(index+1);
        });
        var details=[];
        notes.forEach(function(numbers,reason){details.push("№"+numbers.join(", ")+" — "+reason);});
        return {inserted:rows.length-remaining.length,total:rows.length,notes:details.join(" ")};
    }
    function chatCards(target){
        if(!state.plan || compositionKey(targetOf(state.plan))!==compositionKey(target) ||
            state.plan.editingProfile?.client && state.plan.editingProfile.client!==target.client)return [];
        return state.plan.suggestions.map(function(item,i){
            var node=renderedCards[item.id]?.element,buttons=new Map();
            for(const button of node?.querySelectorAll("button")||[]){
                if(button.disabled || button.closest("[hidden]"))continue;
                var label=(button.getAttribute("aria-label")||button.title||button.textContent).trim();
                if(!label || label.length>105)continue;
                buttons.set(label,buttons.has(label)?null:button);
            }
            return {card:i+1,id:item.id,plan:state.plan.id,buttons:buttons,
                actions:Array.from(buttons.keys()).filter(k=>buttons.get(k))};
        });
    }
    window.AIBrollAutoPlan={
        activity:function(){return state.plan && PENDING[state.plan.status]?state.plan.status:"";},
        chatCards:chatCards,
        speaker:function(t){
            var target=targetOf(state.plan);
            return target && compositionKey(target)===compositionKey(t) &&
                (!state.plan.editingProfile?.client || state.plan.editingProfile.client===t.client)?target.layerId:0;
        },
        previous:previous,assemble:assemble,assertIdle:assertIdle,
        refreshScenes:refreshMotionCards,
        stop:function(){if(autoMotion)void autoMotion.stop();else if(state.batchRunning || webPending() || videoPending() || PENDING[state.plan?.status])void cancel();},
        context:function(target){
            assertIdle();
            if(!state.plan || compositionKey(targetOf(state.plan))!==compositionKey(target) ||
                state.plan.editingProfile?.client && state.plan.editingProfile.client!==target.client)return [];
            return state.plan.suggestions.map(function(r,i){
                return isMotion(r) && {card:i+1,idea:motionCards[r.id]?.controller.description()||"",id:r.id,plan:state.plan.id};
            }).filter(Boolean);
        },
        revise:async function(row,idea,check,settings){
            assertIdle();check();
            if(state.plan?.id!==row.plan || !motionCards[row.id])throw Error("Сменился план.");
            autoMotion=motionCards[row.id].controller;
            try{
                var warning=await autoMotion.auto({check:check,replace:row.idea,idea:idea,settings:settings});
                if(warning)throw Error(warning);
            }finally{autoMotion=null;}
        }
    };
    function start() {
        loadSettings();
        window.addEventListener("aibroll:library",async function(event){
            if(!state.plan || event.detail.projectFile!==state.plan.targetProjectFile)return;
            var id=state.plan.id;
            try{
                var result=await AIBrollHelper.requestJson(planPath(),{timeout:15000});
                if(state.plan?.id===id && result.plan)renderPlan(result.plan);
            }catch(err){setStatus(messageOf(err),"error");}
        });
        ["brollFrequency", "brollDuration", "brollStyle"].forEach(function (id) {
            el(id).addEventListener("change", saveSettings);
        });
        el("brollCreateButton").addEventListener("click", function () { void createPlan(); });
        el("brollReplaceButton").addEventListener("click", function () { void createPlan(true); });
        el("brollFullButton")?.addEventListener("click",function(){ void switchScope("full"); });
        el("brollFirstHalfButton").addEventListener("click", function () { void switchScope("first_half"); });
        el("brollSecondHalfButton").addEventListener("click", function () { void switchScope("second_half"); });
        el("brollCancelButton").addEventListener("click", function () { void cancel(); });
        el("brollSearchRemainingButton").addEventListener("click", function () { void searchAll(false); });
        el("brollApproveAllButton").addEventListener("click", function () { void approveAll(); });
        el("brollInsertButton").addEventListener("click", function () { void insertApproved(); });
        el("brollPriorCheckButton").addEventListener("click", function () { void checkPriorInsertions(); });
        el("brollCloseGapsButton").addEventListener("click", function () { void closeShortGaps(); });
        var connectButton = el("connectButton");
        if (connectButton) {
            connectButton.addEventListener("click", function () {
                // The existing connection handler runs independently. Refresh
                // the saved plan after it has accepted the new session code.
                state.restored = false;
                window.setTimeout(function () { void restoreCurrent(); }, 1000);
            });
        }
        renderPlan(null);
        window.addEventListener("aibroll:connected", function () {
            refreshMotionCards();
            if (!state.restored && !state.busy && !state.batchRunning) {
                state.nextRestoreAt = 0;
                void restoreCurrent();
            }
        });
        window.addEventListener("aibroll:disconnected", refreshMotionCards);
        void refreshSource();
        void restoreCurrent();
        window.setInterval(function () {
            if (!AIBrollHelper || !AIBrollHelper.isConnected()) {
                state.restored = false;
                if (state.photoQueue) stopPhotoQueue("Связь с Helper потеряна. Очередь изображений остановлена; после подключения проверьте текущую карточку и продолжите подготовку явно.", "error");
                updateButtons(); return;
            }
            if (!state.restored) { void restoreCurrent(); }
            if (!state.batchRunning && !state.searchingAll) { void refreshSource(); }
            updateElapsed();
        }, 3000);
        window.addEventListener("focus", function () {
            refreshMotionCards();
            void refreshSource();
            if (!state.restored) { void restoreCurrent(); }
        });
    }
    document.addEventListener("DOMContentLoaded", start);
}());
