/* global AIBrollCEP, AIBrollHelper, window, document */
(function () {
    "use strict";

    var state = {
        selection: null,
        selectionKey: "",
        selectionError: "",
        selectionPollBusy: false,
        jobSelection: null,
        resultSelection: null,
        result: null,
        phrases: [],
        jobId: "",
        busy: false,
        phrasesExpanded: false,
        transcriptChanged: false,
        draftSource: "",
        editVersion: 0,
        workspace: null,
        temporaryId: "",
        selectionFailures: 0,
        workspaceBusy: false,
        workspaceRefresh: null,
        actionPending: false,
        timelineChanging: false,
        saveTimer: null,
        saveChain: Promise.resolve()
    };

    function el(id) { return document.getElementById(id); }
    function speechContext(compId, projectFile, layerId) {
        return (AIBrollCEP.getSpeechSourceContext || AIBrollCEP.getBrollContext)(compId, projectFile, layerId);
    }

    function persistenceAvailable() { return typeof AIBrollCEP.getSpeechWorkspaceContext === "function"; }
    function workspaceKey(target) {
        return target && target.projectFile && target.compositionId
            ? String(target.projectFile).replace(/\//g, "\\").toLowerCase() + "|" + target.compositionId : "";
    }
    function workspaceMessage(message, error) {
        var node = el("speechSavedState");
        if (node) { node.textContent = message; node.className = "hint speech-saved-state" + (error ? " warning" : ""); }
    }
    function updateDeleteButton() {
        var control = el("speechDeleteButton");
        if (control) { control.disabled = state.timelineChanging || state.busy || state.actionPending || !!state.jobId || state.workspaceBusy || !state.workspace || state.workspace.active === false ||
            !state.workspace.loaded || (!state.result && !el("speechTranscript").value && !state.workspace.revision); }
        var reload = el("speechReloadWorkspace");
        if (reload) {
            reload.hidden = !(state.workspace && state.workspace.conflict && state.workspace.active !== false);
            reload.disabled = state.busy || state.actionPending || state.workspaceBusy || state.timelineChanging || !!state.jobId;
        }
    }
    async function activeWorkspaceTarget() {
        if (!persistenceAvailable()) { return null; }
        var response = await AIBrollCEP.getSpeechWorkspaceContext();
        return response && response.target || null;
    }
    function markWorkspaceDirty() {
        state.editVersion += 1;
        var work = state.workspace;
        if (work) { work.dirtyVersion = state.editVersion; work.deleted = false; work.staleAudio = null; }
        updateDeleteButton();
        if (!persistenceAvailable()) { return; }
        if (work && work.conflict) { return; }
        workspaceMessage(work && work.target ? "Сохраняем изменения…" : "Сохраните проект AE для автоматического восстановления речи.");
        if (state.saveTimer !== null) { window.clearTimeout(state.saveTimer); }
        state.saveTimer = window.setTimeout(function () {
            state.saveTimer = null;
            void flushWorkspace().catch(function () {});
        }, 400);
    }
    async function flushWorkspace() {
        if (state.saveTimer !== null) { window.clearTimeout(state.saveTimer); state.saveTimer = null; }
        var work = state.workspace;
        if (work && work.conflict) { throw speechError("SPEECH_WORKSPACE_CONFLICT", "Откройте сохранённую речь, чтобы обновить данные композиции."); }
        if (!persistenceAvailable() || !work || !work.loaded || !work.target || !work.dirtyVersion) { return state.saveChain; }
        var version = work.dirtyVersion;
        if (work.queuedVersion >= version) { return state.saveChain; }
        var result = null;
        if (state.result && !state.transcriptChanged) {
            try { result = editedResult(); }
            catch (error) {
                workspaceMessage("Изменения времени ещё не сохранены: исправьте границы фраз.", true);
                throw error;
            }
        }
        var selection = result ? state.resultSelection : null;
        var transcript = el("speechTranscript").value;
        work.queuedVersion = version;
        state.saveChain = state.saveChain.catch(function () {}).then(async function () {
            try {
                if (!AIBrollHelper.isConnected()) { throw speechError("NO_TOKEN", "Нет связи с Helper. Изменения пока не сохранены."); }
                if (work.saveSuspended) {
                    throw speechError("SPEECH_WORKSPACE_CHANGED", "Композиция была изменена во время правки. Несохранённый текст оставлен в поле; загрузите нужный JSON или удалите синхронизацию перед заменой.");
                }
                if (workspaceKey(await activeWorkspaceTarget()) !== work.key) {
                    work.active = false; work.saveSuspended = true;
                    throw speechError("SPEECH_WORKSPACE_CHANGED", "Композиция изменилась во время редактирования речи. Вернитесь к прежней композиции, чтобы сохранить её изменения; другие проекты не перезаписаны.");
                }
                var context = null, binding = result && !result.composition.projectFile;
                if (result) {
                    if (binding && (!work.temporaryId || selection.composition.projectFile ||
                            selection.composition.compId !== work.target.compositionId ||
                            result.composition.itemId !== work.target.compositionId)) {
                        throw speechError("SPEECH_TARGET_CHANGED", "Сохраните речь в JSON и проверьте исходную композицию.");
                    }
                    try {
                        context = await speechContext(work.target.compositionId, work.target.projectFile, result.audio.layerId);
                        if (binding) {
                            selection = {composition:Object.assign({},selection.composition,{projectFile:work.target.projectFile}),layer:selection.layer};
                            if (selectionKey(selection) !== selectionKey(context))
                                throw speechError("STALE_ALIGNMENT", "Исходный слой изменился.");
                            result.composition.projectFile = work.target.projectFile;
                        }
                    } catch (error) {
                        if (!binding || !staleSource(error)) throw error;
                        work.staleAudio = result.audio;
                        work.staleLanguage = result.alignment?.language;
                        forgetStaleTiming(state.resultSelection, version);
                        binding = false; result = null; context = null; selection = null;
                    }
                }
                var body = { target: work.target, expectedRevision: work.revision || 0,
                    result: result, selection: selection, transcript: transcript };
                if (context) { body.aeContext = context; }
                var current = await AIBrollCEP.getSpeechWorkspaceContext();
                if (workspaceKey(current.target) !== work.key || work.temporaryId && current.temporaryId !== work.temporaryId) {
                    work.active = false; work.saveSuspended = true;
                    throw speechError("SPEECH_WORKSPACE_CHANGED", "Композиция изменилась. Изменения речи не сохранены в другой проект.");
                }
                var saved = await AIBrollHelper.requestJson("/speech/workspace/save", { method: "POST", body: body, timeout: 15000 });
                if (!saved.workspace || !saved.workspace.revision) { throw new Error("Helper не подтвердил сохранение синхронизации."); }
                work.revision = saved.workspace.revision;
                work.temporaryId = "";
                if (binding && state.workspace === work && state.result && state.resultSelection) {
                    state.result.composition.projectFile = work.target.projectFile;
                    state.resultSelection = selection;
                    // First Save changes the selection key even when AE keeps
                    // the same layer. Refresh before a synchronous consumer
                    // reads currentAlignment, without assuming it stayed selected.
                    try { showSelection(await AIBrollCEP.getSelectedSpeechLayer()); }
                    catch (error) { showSelectionError(error); }
                }
                work.deleted = false;
                work.error = "";
                if (work.dirtyVersion === version) { work.dirtyVersion = 0; work.queuedVersion = 0; }
                if (state.workspace === work) {
                    workspaceMessage(work.dirtyVersion ? "Сохраняем изменения…" : result
                        ? "Синхронизация сохранена автоматически. Она восстановится при открытии этой композиции."
                        : "Текст сохранён автоматически. Для нового текста нужна синхронизация.");
                }
            } catch (error) {
                work.queuedVersion = 0;
                work.error = error.message || "Не удалось сохранить синхронизацию.";
                if (error.code === "SPEECH_WORKSPACE_CONFLICT") { work.conflict = true; }
                if (error.code === "STALE_ALIGNMENT") forgetStaleTiming(selection, version);
                if (state.workspace === work) { workspaceMessage(work.conflict
                    ? "Сохранённая речь изменилась. Ваши правки остались в панели. Скопируйте их, затем нажмите «Открыть сохранённую речь»."
                    : "Автосохранение не выполнено: " + work.error, true); }
                if (state.workspace === work) { setBusy(state.busy); }
                throw error;
            }
        });
        return state.saveChain;
    }

    async function reloadWorkspace() {
        var work = state.workspace;
        if (!work || !work.conflict || state.busy || state.actionPending || state.workspaceBusy || state.timelineChanging || state.jobId) { return; }
        if ((work.dirtyVersion || work.unsavedResult) && !window.confirm("Открыть последнюю сохранённую речь? Несохранённые правки в панели будут заменены. Сначала можно скопировать текст или экспортировать результат.")) { return; }
        state.actionPending = true;
        setBusy(state.busy);
        try {
            await state.saveChain.catch(function () {});
            if (state.workspace !== work || workspaceKey(await activeWorkspaceTarget()) !== work.key) {
                throw speechError("SPEECH_TARGET_CHANGED", "Откройте композицию, для которой сохранена синхронизация.");
            }
            await refreshWorkspace(true, work);
            if (work.loaded && state.jobId) { await performSynchronize(false); }
        } catch (error) { workspaceMessage(error.message, true); }
        finally { state.actionPending = false; setBusy(state.busy); }
    }

    async function refreshWorkspace(force, reload) {
        if (state.workspaceRefresh) { return state.workspaceRefresh; }
        var pending = performWorkspaceRefresh(force, reload);
        state.workspaceRefresh = pending;
        try { return await pending; }
        finally { state.workspaceRefresh = null; }
    }

    async function performWorkspaceRefresh(force, reload) {
        if (!persistenceAvailable() || state.workspaceBusy || state.busy || state.timelineChanging || state.jobId || !AIBrollHelper.isConnected()) { return; }
        state.workspaceBusy = true;
        setBusy(state.busy);
        var resumeJob = false;
        try {
            var target;
            try {
                var snapshot = await AIBrollCEP.getSpeechWorkspaceContext();
                target = snapshot.target;
                window.AIBrollProfile?.activate(target?.projectFile||"");
            }
            catch (error) {
                if (["NO_COMPOSITION", "NO_ACTIVE_COMPOSITION", "NO_PROJECT"].indexOf(error.code) >= 0) {
                    window.AIBrollProfile?.activate("");
                    if (state.workspace) { state.workspace.active = false; }
                    workspaceMessage("Откройте сохранённую композицию, чтобы восстановить её речь.");
                    return;
                }
                throw error;
            }
            var key = workspaceKey(target);
            var previous = state.workspace;
            if (reload && (!key || reload !== previous || reload.key !== key)) {
                throw speechError("SPEECH_TARGET_CHANGED", "Композиция изменилась. Откройте нужную композицию и повторите действие.");
            }
            if (!key) {
                if (previous && (previous.dirtyVersion || previous.unsavedResult || previous.conflict)) {
                    previous.active = false;
                    workspaceMessage("Вернитесь к прежней композиции, чтобы сохранить правки речи.", true);
                    return;
                }
                if (previous || state.temporaryId && state.temporaryId !== snapshot.temporaryId) {
                    resetWorkspaceEditor();
                    state.workspace = null;
                    state.saveChain = Promise.resolve();
                }
                state.temporaryId = snapshot.temporaryId || "";
                workspaceMessage("Речь пока в панели. Сохраните проект AE, чтобы сохранить её вместе с композицией.");
                return;
            }
            if (previous && previous.key === key && previous.loaded && !reload) {
                // Reopen can reuse both the AEP path and AE item IDs. Recheck
                // persisted speech after losing the comp, preserving unsaved edits.
                if (previous.active || previous.dirtyVersion || previous.unsavedResult || previous.conflict) {
                    previous.active = true;
                    return;
                }
                previous.loaded = false;
            }
            if (previous && previous.key === key && !force && previous.retryAt && Date.now() < previous.retryAt) { return; }
            var firstSave = state.temporaryId && snapshot.temporaryId === state.temporaryId;
            if (previous && previous.key !== key) {
                await flushWorkspace();
                resetWorkspaceEditor();
            } else if (!previous && !firstSave && (state.temporaryId || state.resultSelection && !state.resultSelection.composition.projectFile)) {
                resetWorkspaceEditor();
            }
            var work = previous && previous.key === key ? previous : {
                key: key, target: target, revision: 0, loaded: false, deleted: false, active: true,
                dirtyVersion: !previous && el("speechTranscript").value ? state.editVersion || 1 : 0,
                queuedVersion: 0, failures: 0, error: "", temporaryId: firstSave ? state.temporaryId : ""
            };
            state.temporaryId = "";
            state.workspace = work;
            work.active = true;
            var version = state.editVersion;
            workspaceMessage("Восстанавливаем сохранённую речь…");
            var read = await AIBrollHelper.requestJson("/speech/workspace/read", {
                method: "POST", body: { target: target }, timeout: 15000
            });
            var saved = read.workspace;
            // Only the same live AE composition can acquire a path. Never
            // overwrite a previously saved workspace (including a deletion).
            if (work.temporaryId && work.dirtyVersion && !reload &&
                    (saved || read.job || snapshot.temporaryId !== work.temporaryId)) {
                work.conflict = true;
                throw speechError("SPEECH_WORKSPACE_CONFLICT", "У проекта уже есть сохранённая речь или изменилась композиция. Скопируйте текст или экспортируйте JSON и нажмите «Открыть сохранённую речь».");
            }
            if (!work.dirtyVersion || reload) work.temporaryId = "";
            var result = saved && !saved.deleted && saved.result;
            var context = null;
            var validationError = null;
            if (result) {
                try {
                    context = await speechContext(target.compositionId, target.projectFile, result.audio.layerId);
                    var checked = await AIBrollHelper.requestJson("/speech/import", {
                        method: "POST", body: { result: result, aeContext: context }, timeout: 15000
                    });
                    result = checked.result;
                    if (!result || !Array.isArray(result.phrases) || !Array.isArray(result.words)) {
                        throw new Error("Сохранённая синхронизация имеет неполный формат.");
                    }
                } catch (error) {
                    if (["HOST_TIMEOUT", "HOST_EMPTY_RESPONSE", "EVAL_SCRIPT"].indexOf(error.code) >= 0) { throw error; }
                    validationError = error; result = null;
                }
            }
            if (workspaceKey(await activeWorkspaceTarget()) !== key || state.workspace !== work) { return; }
            if (reload) {
                if (version !== state.editVersion) { return; }
                work.conflict = false;
                work.unsavedResult = false;
                work.dirtyVersion = 0;
                work.queuedVersion = 0;
                state.saveChain = Promise.resolve();
            }
            work.revision = saved && saved.revision || 0;
            work.loaded = true;
            work.deleted = !!(saved && saved.deleted);
            // Failure to validate old timestamps is independent of the current source.
            // Keep persistence, connection and revision failures blocking.
            var stale = staleSource(validationError);
            work.staleAudio = stale ? saved.result.audio : null;
            work.staleLanguage = stale ? saved.result.alignment?.language : "";
            work.error = validationError && !stale ? validationError.message : "";
            work.failures = 0;
            // Typing/importing during the asynchronous read owns the editor.
            if (version !== state.editVersion || work.dirtyVersion) {
                work.dirtyVersion = state.editVersion || 1;
                await flushWorkspace();
                return;
            }
            clearResult();
            state.draftSource = "";
            el("speechTranscript").value = saved && !saved.deleted ? saved.transcript || result && result.sourceText || "" : "";
            el("speechCharCount").textContent = String(el("speechTranscript").value.length) + " символов";
            state.transcriptChanged = !!el("speechTranscript").value && !result;
            if (result) {
                state.result = result;
                state.resultSelection = { composition: context.composition, layer: context.layer };
                state.phrases = result.phrases.map(function (phrase) { return Object.assign({}, phrase); });
                state.transcriptChanged = el("speechTranscript").value.trim() !== result.sourceText.trim();
                renderPhrases(); showResultSource();
                setStatus("Синхронизация восстановлена. Фраз: " + state.phrases.length + ". Повторная обработка аудио не нужна.", "success");
                workspaceMessage("Сохранённая синхронизация проверена для этой композиции и исходного слоя.");
            } else if (validationError) {
                workspaceMessage(work.staleAudio ? "Исходный слой изменился. Текст сохранён. Для нового слоя нужны новые таймкоды."
                    : "Не удалось восстановить речь. " + validationError.message, !work.staleAudio);
                setStatus("Исходный слой или его таймкоды изменились. Сохранённый текст оставлен для новой синхронизации.", "info");
            } else {
                workspaceMessage(work.deleted ? "Сохранённая синхронизация удалена. Можно загрузить JSON или синхронизировать новую речь."
                    : saved ? "Сохранённый текст восстановлен. Выполните синхронизацию для этого текста."
                        : "Текст и синхронизация будут сохраняться автоматически для этой композиции.");
            }
            if (read.job && read.job.jobId && !work.dirtyVersion && !work.deleted) {
                state.jobId = read.job.jobId;
                state.jobSelection = read.job.selection;
                // Resume polling an already running local job; never start audio work automatically.
                resumeJob = true;
            }
        } catch (error) {
            var failed = state.workspace;
            if (failed) {
                failed.error = error.message || "Не удалось восстановить синхронизацию.";
                failed.failures += 1;
                failed.retryAt = Date.now() + Math.min(failed.failures * 5000, 30000);
            }
            workspaceMessage("Не удалось восстановить сохранённую речь: " + (error.message || "нет связи с Helper"), true);
        } finally {
            state.workspaceBusy = false; setBusy(state.busy);
            if (resumeJob) { void synchronize(); }
        }
    }
    async function deleteWorkspace() {
        if (state.busy || state.jobId || state.workspaceBusy || !state.workspace || !state.workspace.loaded) { return; }
        if (!window.confirm("Удалить сохранённую синхронизацию и текст для этой композиции? Видео, экспортированные JSON и монтажные планы останутся без изменений.")) { return; }
        var work = state.workspace;
        state.editVersion += 1;
        if (state.saveTimer !== null) { window.clearTimeout(state.saveTimer); state.saveTimer = null; }
        setBusy(true);
        try {
            await state.saveChain.catch(function () {});
            if (workspaceKey(await activeWorkspaceTarget()) !== work.key) { throw new Error("Активная композиция изменилась. Удаление отменено."); }
            var response = await AIBrollHelper.requestJson("/speech/workspace", {
                method: "DELETE", body: { target: work.target, expectedRevision: work.revision || 0 }, timeout: 15000
            });
            if (!response.workspace || !response.workspace.deleted) { throw new Error("Helper не подтвердил удаление сохранённой синхронизации."); }
            work.revision = response.workspace.revision;
            work.deleted = true; work.staleAudio = null; work.dirtyVersion = 0; work.queuedVersion = 0; work.error = ""; work.saveSuspended = false;
            clearResult(); state.transcriptChanged = false;
            el("speechTranscript").value = ""; el("speechCharCount").textContent = "0 символов";
            setStatus("Синхронизация удалена. Загрузите другой JSON или вставьте текст новой озвучки.", "success");
            workspaceMessage("Синхронизация удалена. После открытия панели прежний результат не восстановится.");
        } catch (error) { setStatus(error.message || "Не удалось удалить синхронизацию.", "error", error.code || "SPEECH_DELETE_FAILED"); }
        finally { setBusy(false); }
    }

    function setPhrasesExpanded(expanded) {
        state.phrasesExpanded = !!expanded && state.phrases.length > 0;
        var toggle = el("speechPhraseToggle");
        toggle.disabled = !state.phrases.length;
        toggle.textContent = state.phrasesExpanded ? "Свернуть" : "Раскрыть";
        toggle.setAttribute("aria-expanded", String(state.phrasesExpanded));
        el("speechPhraseDetails").hidden = !state.phrasesExpanded;
    }

    function setStatus(message, kind, code) {
        var node = el("speechStatus");
        node.textContent = message;
        node.className = "status speech-status " + (kind || "info");
        if (window.AIBrollTopBar) {
            if (kind === "error") { window.AIBrollTopBar.reportError(message, "speechStatus", code); }
            else if (kind === "loading" || kind === "success") { window.AIBrollTopBar.clearError("speech"); }
        }
    }

    function setBusy(busy) {
        state.busy = busy;
        busy = busy || state.timelineChanging;
        var pending = busy || state.workspaceBusy || state.actionPending;
        var locked = pending || !!state.jobId;
        el("speechTranscript").disabled = busy || state.actionPending || !!state.jobId || !!(state.workspace && state.workspace.active === false);
        var online = AIBrollHelper.isConnected();
        var chooser = window.AIBrollSpeechLayer;
        var missing = !state.jobId && chooser && !chooser.ready();
        var blocked = !online || !!missing;
        var hint = el("speechPrerequisite");
        if (hint) {
            hint.hidden = !blocked;
            hint.textContent = !online ? "Ожидаю подключения Helper. Состояние и повторное подключение доступны в разделе «Подключение»."
                : missing ? chooser.problem?.() || "Проверяю источник речи…" : "";
        }
        el("speechSyncButton").disabled = pending || blocked;
        el("speechSyncButton").textContent = state.jobId ? "Проверить статус" : "Синхронизировать по тексту";
        el("speechRecognizeButton").disabled = locked || blocked;
        el("speechRecognitionLanguage").disabled = locked;
        el("speechLoadButton").disabled = locked || blocked;
        el("speechLoadFile").disabled = locked || blocked;
        var phraseInputs = el("speechPhrases").querySelectorAll("input[data-index]");
        for (var i = 0; i < phraseInputs.length; i += 1) { phraseInputs[i].disabled = locked; }
        el("speechSaveButton").disabled = locked || !state.result || !validateEdits(false);
        updateDeleteButton();
    }

    function showProgress(value, label) {
        var wrap = el("speechProgressWrap");
        wrap.hidden = false;
        var bar = el("speechProgress");
        var number = Number(value);
        if (value !== null && value !== undefined && isFinite(number) && number >= 0) {
            bar.value = Math.min(100, Math.max(0, number));
        } else {
            bar.removeAttribute("value");
        }
        el("speechProgressText").textContent = label || "Обработка…";
    }

    function hideProgress() { el("speechProgressWrap").hidden = true; }

    function selectionKey(selection) {
        var comp = selection.composition || {};
        var layer = selection.layer || {};
        return JSON.stringify([
            comp.projectFile, comp.compId, comp.durationSeconds, comp.frameRate,
            layer.id, layer.sourceItemId, layer.sourcePath, layer.sourceVersion, layer.sourceDurationSeconds, layer.startTime,
            layer.inPoint, layer.outPoint, layer.stretch, layer.timeRemapEnabled,
            layer.audioEnabled, layer.useProxy, layer.sourceLoop, layer.alignedAudioPath
        ]);
    }

    function sameProjectFile(first, second) {
        return typeof first === "string" && !!first && typeof second === "string" && !!second &&
            first.replace(/\//g, "\\").toLowerCase() === second.replace(/\//g, "\\").toLowerCase();
    }

    function requireResult() {
        if (state.workspaceBusy) {
            throw speechError("SPEECH_RESTORING", "Дождитесь восстановления сохранённой синхронизации.");
        }
        if (state.workspace && !state.workspace.loaded) {
            throw speechError("SPEECH_RESTORING", "Сохранённая синхронизация ещё не восстановлена. Дождитесь проверки состояния.");
        }
        if (state.busy || state.actionPending || state.timelineChanging || state.jobId) {
            throw speechError("SPEECH_BUSY", "Дождитесь окончания синхронизации речи.");
        }
        if (state.transcriptChanged) {
            throw speechError("SPEECH_TEXT_CHANGED", "Текст изменён. Повторите синхронизацию или загрузите соответствующий JSON.");
        }
        if (!state.result || !state.resultSelection) {
            throw speechError("SPEECH_MISSING", "Загрузите сохранённый JSON или синхронизируйте слой с речью (видео, WAV или MP3).");
        }
    }

    function speechError(code, message) {
        var error = new Error(message);
        error.code = code;
        return error;
    }

    function showResultSource() {
        var node = el("speechResultSource");
        if (!state.result || !state.resultSelection) {
            node.hidden = true;
            return;
        }
        var origin = state.resultSelection;
        var matched = state.selectionKey === selectionKey(origin);
        node.hidden = false;
        node.className = "hint speech-result-source" + (matched ? "" : " warning");
        node.textContent = "Результат для «" + String(origin.layer.name || "Видеослой")
            + "» в композиции «" + String(origin.composition.compName || "Активная композиция") + "»."
            + (matched ? "" : " Слой или его время изменились. «Предпросмотр» предложит подготовить новые таймкоды.");
    }

    function showSelection(selection) {
        state.selectionFailures = 0;
        var key = selectionKey(selection);
        var hadSelection = !!state.selectionKey;
        var recovered = !!state.selectionError;
        state.selection = selection;
        state.selectionKey = key;
        state.selectionError = "";
        var layer = selection.layer;
        el("speechLayerName").textContent = String(layer.name || "Слой " + layer.index);
        el("speechSourceName").textContent = String(layer.sourceName || "Исходный файл");
        el("speechSourceName").title = String(layer.sourcePath || "");
        el("speechSelectionNote").className = "hint speech-selection-note";
        el("speechSelectionNote").textContent = "Композиция: " + String(selection.composition.compName || "Активная композиция")
            + ". Будет обработан используемый участок выбранного слоя.";
        showResultSource();
        if ((recovered || !hadSelection) && !state.busy && !state.result && !state.jobId) {
            if (recovered && window.AIBrollTopBar) window.AIBrollTopBar.clearError("speechStatus");
            setStatus("Слой с речью выбран. Распознайте речь локально или синхронизируйте по готовому тексту.", "info");
        }
    }

    function showSelectionError(error) {
        var message = error && error.message ? error.message : "Добавьте видео с речью, WAV или MP3.";
        // Reading the timeline selection is passive. AE normally selects a newly
        // inserted (often silent) B-roll layer, including after reopening a
        // project. That does not invalidate the alignment saved with its plan.
        // An explicit Synchronize click still reports the same host error.
        var selectionIssue = !!(error && {
            NO_PROJECT: true, NO_COMPOSITION: true, NO_ACTIVE_COMPOSITION: true, SPEECH_CHOICE_REQUIRED: true,
            NO_LAYER_SELECTED: true, MULTIPLE_LAYERS_SELECTED: true,
            UNSUPPORTED_LAYER: true, UNSUPPORTED_SOURCE: true,
            SOURCE_MISSING: true, NO_SOURCE_AUDIO: true,
            LAYER_AUDIO_DISABLED: true, LAYER_AUDIO_INACTIVE: true, SPEED_PAIR_CHANGED: true,
            UNSUPPORTED_PROXY: true, UNSUPPORTED_LOOP: true,
            UNSUPPORTED_TIME_REMAP: true, UNSUPPORTED_STRETCH: true,
            UNSUPPORTED_FRAME_INTERPRETATION: true,
            LAYER_OUTSIDE_COMPOSITION: true
        }[error.code]);
        var changed = state.selectionError !== message || !!state.selection;
        state.selection = null;
        state.selectionKey = "";
        state.selectionError = message;
        el("speechLayerName").textContent = "Нет подходящего слоя";
        el("speechSourceName").textContent = "—";
        el("speechSourceName").title = "";
        el("speechSelectionNote").className = "hint speech-selection-note" + (selectionIssue ? "" : " error");
        el("speechSelectionNote").textContent = selectionIssue
            ? "Для новой синхронизации выберите видео с речью, WAV или MP3. Сохранённый монтажный план можно продолжать без повторной синхронизации."
            : message;
        showResultSource();
        if (changed && !state.busy && !state.result && !selectionIssue) {
            setStatus(message, "error", error?.code || "SPEECH_SELECTION_INVALID");
        }
    }

    async function refreshSelectedLayer() {
        if (state.selectionPollBusy || state.busy || state.actionPending || state.jobId || document.hidden) { return; }
        state.selectionPollBusy = true;
        try {
            var selection = await AIBrollCEP.getSelectedSpeechLayer();
            if (!selection.composition || !selection.layer) {
                throw speechError("SPEECH_SELECTION_INVALID", "After Effects не вернул данные выделенного слоя.");
            }
            if (!state.busy && !state.jobId) { showSelection(selection); }
        } catch (error) {
            // The host cannot answer while an AE/CEP dialog owns the UI.
            // The next poll refreshes the selection without replacing a
            // valid source with a misleading background timeout.
            if (!state.busy && !state.actionPending && !state.jobId && error.code !== "HOST_TIMEOUT") {
                // CEP can still be loading its host bridge on the first poll.
                // Only defer passive reads. Explicit actions always report errors.
                var transient = !error.code || ["HOST_EMPTY_RESPONSE","EVAL_SCRIPT","BAD_HOST_RESPONSE",
                    "HOST_BRIDGE","SPEECH_SELECTION_INVALID","HOST_ERROR","AE_ERROR"].indexOf(error.code) >= 0;
                if (!transient) state.selectionFailures = 0;
                if (!transient || ++state.selectionFailures > 1) showSelectionError(error);
                else window.AIBrollDiagnostics?.write("speech_source","stage",{
                    area:"speech",code:error.code || "SPEECH_SELECTION_INVALID"
                });
            }
        } finally {
            state.selectionPollBusy = false;
        }
        await refreshWorkspace(false);
    }

    function resetWorkspaceEditor() {
        clearResult();
        state.transcriptChanged = false;
        state.draftSource = "";
        el("speechTranscript").value = "";
        el("speechCharCount").textContent = "0 символов";
        state.editVersion += 1;
    }

    function staleSource(error) {
        return error && ["TARGET_LAYER_CHANGED","SPEED_PAIR_CHANGED","STALE_ALIGNMENT",
            "SOURCE_MISSING","NO_SOURCE_AUDIO","LAYER_AUDIO_DISABLED","LAYER_AUDIO_INACTIVE",
            "UNSUPPORTED_LAYER","UNSUPPORTED_SOURCE","UNSUPPORTED_TIME_REMAP","LAYER_OUTSIDE_COMPOSITION"
        ].indexOf(error.code) >= 0;
    }

    function clearResult(message) {
        state.result = null;
        state.resultSelection = null;
        state.phrases = [];
        setPhrasesExpanded(false);
        state.jobId = "";
        el("speechPhraseCount").textContent = "0";
        el("speechPhrases").className = "speech-phrases empty-state";
        el("speechPhrases").textContent = message || "После синхронизации здесь появятся фразы с таймкодами.";
        el("speechEditHint").hidden = true;
        el("speechSaveButton").disabled = true;
        showResultSource();
        hideProgress();
    }

    function forgetStaleTiming(origin, version) {
        if (state.resultSelection !== origin || state.editVersion !== version) { return; }
        var message = "Тайминг исходника изменился. Текст сохранён в поле. Синхронизируйте речь заново.";
        clearResult(message);
        setStatus(message, "info");
        setBusy(state.busy);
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

    function pad2(number) { return String(number).padStart(2, "0"); }

    function formatTime(value) {
        if (value === null || value === undefined || !isFinite(Number(value))) { return ""; }
        var totalMs = Math.max(0, Math.round(Number(value) * 1000));
        var h = Math.floor(totalMs / 3600000);
        var m = Math.floor((totalMs % 3600000) / 60000);
        var s = Math.floor((totalMs % 60000) / 1000);
        var ms = totalMs % 1000;
        var prefix = h ? pad2(h) + ":" + pad2(m) : pad2(Math.floor(totalMs / 60000));
        return prefix + ":" + pad2(s) + "." + String(ms).padStart(3, "0");
    }

    function durationLimit() {
        var source = state.result && state.result.composition;
        var duration = source && Number(source.durationSeconds);
        return isFinite(duration) && duration > 0 ? duration : null;
    }

    function makeInput(phrase, index, side) {
        var label = document.createElement("label");
        label.textContent = side === "start" ? "Начало" : "Конец";
        var input = document.createElement("input");
        input.type = "text";
        input.inputMode = "decimal";
        input.value = formatTime(phrase[side]);
        input.placeholder = "00:00.000";
        input.setAttribute("aria-label", "Фраза " + (index + 1) + ": " + (side === "start" ? "начало" : "конец"));
        input.setAttribute("data-index", String(index));
        input.setAttribute("data-side", side);
        input.addEventListener("input", function () { if (validateEdits(true)) { markWorkspaceDirty(); } });
        label.appendChild(input);
        return label;
    }

    function renderPhrases() {
        var container = el("speechPhrases");
        container.textContent = "";
        el("speechPhraseCount").textContent = String(state.phrases.length);
        setPhrasesExpanded(false);
        if (!state.phrases.length) {
            container.className = "speech-phrases empty-state";
            container.textContent = "Модель не вернула фразы. Проверьте точность текста и наличие речи в выделенном слое.";
            el("speechSaveButton").disabled = true;
            return;
        }
        container.className = "speech-phrases";
        var fragment = document.createDocumentFragment();
        state.phrases.forEach(function (phrase, index) {
            var card = document.createElement("div");
            card.className = "speech-phrase";
            var top = document.createElement("div");
            top.className = "speech-phrase-top";
            var number = document.createElement("span");
            number.textContent = "Фраза " + (index + 1);
            top.appendChild(number);
            if (phrase.reviewRequired || phrase.start === null || phrase.end === null) {
                var review = document.createElement("button");
                review.type = "button";
                review.textContent = "Подтвердить время";
                review.setAttribute("aria-label", "Подтвердить время фразы " + (index + 1));
                review.addEventListener("click", function () {
                    if (state.busy || state.actionPending || state.timelineChanging || state.workspaceBusy || !validateEdits(true)) { return; }
                    phrase.reviewRequired = false;
                    phrase.manualAdjustment = true;
                    review.hidden = true;
                    markWorkspaceDirty();
                });
                top.appendChild(review);
            }
            card.appendChild(top);
            var copy = document.createElement("p");
            copy.className = "speech-phrase-text";
            copy.textContent = String(phrase.text || "");
            card.appendChild(copy);
            var fields = document.createElement("div");
            fields.className = "speech-time-fields";
            fields.appendChild(makeInput(phrase, index, "start"));
            fields.appendChild(makeInput(phrase, index, "end"));
            card.appendChild(fields);
            fragment.appendChild(card);
        });
        container.appendChild(fragment);
        el("speechEditHint").hidden = false;
        validateEdits(true);
    }

    function validateEdits(updateMessage, forPlanning) {
        if (!state.result || !state.phrases.length) { return false; }
        var duration = durationLimit();
        var inputs = el("speechPhrases").querySelectorAll("input[data-index]");
        var parsed = [];
        var valid = true;
        var invalidRows = [];
        var layer = state.resultSelection && state.resultSelection.layer;
        var layerStart = layer && Number.isFinite(layer.inPoint) ? Math.max(0, layer.inPoint) : 0;
        var layerEnd = layer && Number.isFinite(layer.outPoint) ? Math.min(duration === null ? Infinity : duration, layer.outPoint) : duration;
        var previousEnd = layerStart;
        for (var i = 0; i < state.phrases.length; i += 1) {
            var startInput = inputs[i * 2];
            var endInput = inputs[i * 2 + 1];
            if (!startInput || !endInput) { return false; }
            var original = state.result.phrases[i];
            var start = startInput.value.trim() === formatTime(original.start) ? original.start : parseTime(startInput.value);
            var end = endInput.value.trim() === formatTime(original.end) ? original.end : parseTime(endInput.value);
            var rowValid = Number.isFinite(start) && Number.isFinite(end) && start < end
                && (duration === null || end <= duration + 0.001)
                && (!forPlanning || (start >= previousEnd - 0.001 && start >= layerStart - 0.001
                    && (layerEnd === null || end <= layerEnd + 0.001)));
            startInput.classList.toggle("invalid", !rowValid);
            endInput.classList.toggle("invalid", !rowValid);
            parsed.push({ start: start, end: end });
            if (!rowValid) { valid = false; invalidRows.push(i + 1); }
            if (Number.isFinite(end) && start !== null && end > start) { previousEnd = end; }
        }
        if (valid) {
            parsed.forEach(function (times, index) {
                state.phrases[index].start = times.start;
                state.phrases[index].end = times.end;
            });
        }
        el("speechSaveButton").disabled = state.busy || !valid;
        if (updateMessage) {
            el("speechEditHint").textContent = valid
                ? "Время фраз можно изменить перед сохранением. Время отдельных слов останется результатом автоматического выравнивания."
                : "Проверьте время фраз № " + invalidRows.slice(0, 8).join(", ") + ". " + (forPlanning
                    ? "Границы должны идти по порядку, без пересечений и внутри речевого слоя."
                    : "Начало должно быть раньше конца, конец внутри композиции. Формат MM:SS.mmm.");
            if (!valid) { setPhrasesExpanded(true); }
        }
        return valid;
    }

    function editedResult() {
        if (!state.result || !validateEdits(true)) {
            throw speechError("SPEECH_TIMING_INVALID", "В разделе «Речь» исправьте границы отмеченных фраз и повторите действие.");
        }
        var frameDuration = Number(state.result.composition.frameDuration)
            || 1 / Number(state.result.composition.frameRate);
        var copy = JSON.parse(JSON.stringify(state.result));
        copy.phrases = state.phrases.map(function (phrase, index) {
            var updated = Object.assign({}, phrase);
            var original = state.result.phrases[index];
            if (updated.start !== original.start || updated.end !== original.end) {
                updated.manualAdjustment = true;
            }
            updated.startFrame = Math.max(0, Math.floor(updated.start / frameDuration + 1e-9));
            updated.endFrameExclusive = Math.max(updated.startFrame + 1,
                Math.ceil(updated.end / frameDuration - 1e-9));
            return updated;
        });
        return copy;
    }

    function stageLabel(stage, status) {
        if (stage === "extracting" || stage === "audio" || stage === "extract_audio") { return "Получение аудио"; }
        if (stage === "preparing" || stage === "queued") { return "Подготовка"; }
        if (stage === "aligning" || stage === "alignment") { return "Синхронизация"; }
        if (stage === "completed") { return "Готово"; }
        return status === "queued" ? "Подготовка" : "Синхронизация";
    }

    async function waitForJob(jobId) {
        var started = Date.now();
        var maxWait = 45 * 60 * 1000;
        while (state.jobId === jobId) {
            if (Date.now() - started > maxWait) {
                throw new Error("Ожидание превысило 45 минут. Нажмите «Проверить статус», чтобы продолжить ожидание этого задания.");
            }
            var response;
            try {
                response = await AIBrollHelper.requestJson("/speech/jobs/" + encodeURIComponent(jobId), { timeout: 15000 });
            } catch (error) {
                if (error.code === "JOB_NOT_FOUND") {
                    state.jobId = "";
                    state.jobSelection = null;
                    throw speechError("JOB_NOT_FOUND","Локальный помощник больше не хранит это задание. Запустите синхронизацию заново.");
                }
                throw error;
            }
            if (response.status === "failed") {
                state.jobId = "";
                state.jobSelection = null;
                var detail = response.error || {};
                throw speechError(detail.code || "SPEECH_FAILED", detail.message || response.message || "Локальная синхронизация завершилась ошибкой.");
            }
            if (response.status === "completed") {
                state.jobId = "";
                if (!response.result || !Array.isArray(response.result.phrases) || !Array.isArray(response.result.words)) {
                    throw new Error("Помощник вернул неполный результат синхронизации.");
                }
                state.result = response.result;
                var recognized = response.result.alignment && response.result.alignment.source === "recognition";
                if (recognized) {
                    el("speechTranscript").value = response.result.sourceText;
                    el("speechCharCount").textContent = String(response.result.sourceText.length) + " символов";
                }
                state.transcriptChanged = false;
                state.resultSelection = state.jobSelection;
                state.draftSource = "";
                if (state.workspace) state.workspace.staleAudio = null;
                state.jobSelection = null;
                if (state.workspace && response.workspaceRevision) {
                    state.workspace.revision = response.workspaceRevision;
                    state.workspace.deleted = false;
                    state.workspace.dirtyVersion = 0;
                    state.workspace.error = "";
                    workspaceMessage("Синхронизация сохранена автоматически. Она восстановится после открытия проекта.");
                }
                if (response.persistenceWarning) {
                    workspaceMessage("Синхронизация завершена, но автосохранение не выполнено: " + response.persistenceWarning.message + " Сохраните результат в JSON.", true);
                    if (state.workspace && response.persistenceWarning.code === "SPEECH_WORKSPACE_CONFLICT") {
                        state.workspace.conflict = true;
                        state.workspace.unsavedResult = true;
                        state.workspace.error = response.persistenceWarning.message;
                        workspaceMessage("Сохранённая речь изменилась. Новый результат остался в панели. Экспортируйте его в JSON или нажмите «Открыть сохранённую речь».", true);
                    }
                }
                state.phrases = response.result.phrases.map(function (phrase) { return Object.assign({}, phrase); });
                renderPhrases();
                showResultSource();
                hideProgress();
                var untimed = response.result.words.filter(function (word) {
                    return word.start === null || word.end === null;
                }).length;
                var summary = recognized ? "Whisper Turbo распознал речь локально. Проверьте текст перед созданием субтитров." :
                    "Текст синхронизирован. Таймкоды готовы для субтитров и монтажного плана.";
                if (untimed) { summary += " Слов без точного времени: " + untimed + ". Раскройте фразы для проверки."; }
                setStatus(summary, untimed ? "info" : "success");
                return;
            }
            if (response.status !== "queued" && response.status !== "running") {
                throw new Error("Помощник вернул неизвестный статус задания.");
            }
            var stage = stageLabel(response.stage, response.status);
            var detail = response.message && response.message !== stage ? ": " + response.message : "…";
            showProgress(response.progress, stage);
            setStatus(stage + detail, "loading");
            await new Promise(function (resolve) { window.setTimeout(resolve, 1500); });
        }
    }

    async function synchronize(recognize, captionRequest) {
        if (state.busy || state.workspaceBusy || state.actionPending || state.timelineChanging) { return; }
        state.actionPending = true;
        setBusy(state.busy);
        var focusControl;
        try { focusControl = await performSynchronize(recognize === true, captionRequest); }
        catch (error) { setStatus(error.message || "Не удалось подготовить синхронизацию.", "error", error.code); }
        finally {
            state.actionPending = false;
            setBusy(state.busy);
            if (focusControl) { focusControl.focus(); }
            void refreshSelectedLayer();
        }
    }

    async function performSynchronize(recognize, captionRequest) {
        if (!AIBrollHelper || !AIBrollHelper.isConnected()) {
            setStatus("Дождитесь подключения Helper или нажмите «Подключить помощник».", "error", "NO_TOKEN");
            return;
        }
        if (state.jobId) {
            setBusy(true);
            try { await waitForJob(state.jobId); }
            catch (error) {
                hideProgress();
                setStatus(error.message || "Не удалось проверить задание.", "error", error.code);
            }
            finally {
                setBusy(false);
            }
            return;
        }
        // Persist pending text before the worker captures the workspace revision.
        if (persistenceAvailable()) {
            await refreshWorkspace(true);
            if (state.jobId) { await performSynchronize(recognize); return; }
            var activeTarget = await activeWorkspaceTarget();
            if (state.workspace && (!state.workspace.loaded || workspaceKey(activeTarget) !== state.workspace.key)) {
                setStatus("Сначала восстановите речь для текущей композиции. " + (state.workspace.error || ""), "error", "SPEECH_RESTORING"); return;
            }
            try { await flushWorkspace(); }
            catch (error) { setStatus("Сначала сохраните изменения речи: " + error.message, "error", error.code); return; }
        }
        var draft = el("speechTranscript").value.trim();
        var text = recognize ? "" : captionRequest ? captionRequest.text : draft;
        var recognitionLanguage = recognize ? (captionRequest ? captionRequest.language : el("speechRecognitionLanguage").value) : "";
        if (recognize && !/^(ru|en)$/.test(recognitionLanguage)) {
            setStatus("Выберите русский или английский язык речи.", "error", "SPEECH_LANGUAGE_REQUIRED");
            return el("speechRecognitionLanguage");
        }
        if (!recognize && !text) {
            setStatus("Вставьте точную расшифровку или нажмите «Распознать речь локально».", "error", "SPEECH_TEXT_REQUIRED");
            return el("speechTranscript");
        }
        setBusy(true);
        showProgress(null, "Подготовка");
        setStatus("Проверяем слой с речью в After Effects…", "loading");
        try {
            var selection;
            try { selection = await AIBrollCEP.getSelectedSpeechLayer(true); }
            catch (selectionError) {
                showSelectionError(selectionError);
                throw selectionError;
            }
            if (!selection.composition || !selection.layer) {
                throw speechError("SPEECH_SELECTION_INVALID", "After Effects не вернул данные выделенного слоя.");
            }
            showSelection(selection);
            // A helper started before selected-layer audio support expects a
            // manually chosen WAV. Detect it before submitting this request.
            var health = await AIBrollHelper.requestJson("/health", { timeout: 5000 });
            if (health.speechInput !== "selected-layer-v1") {
                throw speechError("SPEECH_HELPER_INCOMPATIBLE", "Запущена старая версия локального помощника. Остановите его (Ctrl+C), запустите start-helper.ps1 заново и подключите панель новым кодом.");
            }
            if (recognize && health.speechRecognition !== "local-whisper-turbo-ru-en") {
                throw speechError("SPEECH_HELPER_INCOMPATIBLE", "Перезапустите обновлённый Helper, чтобы использовать Whisper Turbo.");
            }
            if (captionRequest) {
                captionRequest.check();
                if (selectionKey(selection) !== captionRequest.key || selectionKey(await AIBrollCEP.getSelectedSpeechLayer()) !== captionRequest.key)
                    throw speechError("SPEECH_SELECTION_CHANGED", "Слой изменился во время подготовки субтитров. Проверьте выбор.");
            } else if (recognize && draft) {
                var replace = await window.AIBrollDialog.confirm(
                    "После успешного распознавания текущий текст и его таймкоды заменятся новым результатом.",
                    { title: "Распознать речь заново?", acceptLabel: "Распознать" });
                if (!replace) {
                    hideProgress();
                    setStatus("Текущая расшифровка сохранена.", "info");
                    return;
                }
                if (selectionKey(await AIBrollCEP.getSelectedSpeechLayer()) !== selectionKey(selection)) {
                    throw speechError("SPEECH_SELECTION_CHANGED", "Выбранный слой изменился. Запустите распознавание ещё раз для нужного слоя.");
                }
            }
            if (persistenceAvailable()) {
                var beforeStart = await AIBrollCEP.getSpeechWorkspaceContext();
                var sourceKey = workspaceKey({projectFile:selection.composition.projectFile,compositionId:selection.composition.compId});
                if (workspaceKey(beforeStart.target) !== sourceKey || (state.workspace?.key || "") !== sourceKey ||
                        !sourceKey && (!state.temporaryId || beforeStart.temporaryId !== state.temporaryId ||
                            beforeStart.composition && beforeStart.composition.compId !== selection.composition.compId)) {
                    throw speechError("SPEECH_TARGET_CHANGED", "Проект или композиция изменились. Проверьте выбранный слой и повторите действие.");
                }
            }
            showProgress(null, "Получение аудио");
            setStatus("Получение аудио: обрабатываем выбранный слой локально…", "loading");
            var response = await AIBrollHelper.requestJson("/speech/start", {
                method: "POST",
                body: Object.assign({ text: text, composition: selection.composition, layer: selection.layer },
                    recognize ? { recognitionLanguage: recognitionLanguage } : {},
                    state.workspace && workspaceKey({ projectFile: selection.composition.projectFile,
                        compositionId: selection.composition.compId }) === state.workspace.key
                        ? { workspaceExpectedRevision: state.workspace.revision || 0 } : {}),
                timeout: 15000
            });
            if (!response.jobId) { throw speechError("SPEECH_JOB_MISSING", "Помощник не вернул номер задания."); }
            state.jobSelection = selection;
            state.jobId = String(response.jobId);
            if (captionRequest) captionRequest.started = true;
            showProgress(0, "Подготовка");
            await waitForJob(state.jobId);
        } catch (error) {
            hideProgress();
            if (error.code === "SPEECH_WORKSPACE_CONFLICT" && state.workspace) {
                state.workspace.conflict = true;
                workspaceMessage("Сохранённая речь изменилась. Нажмите «Открыть сохранённую речь», затем повторите запуск.", true);
            }
            setStatus(error.message || "Не удалось синхронизировать речь.", "error", error.code);
        } finally {
            setBusy(false);
        }
    }

    function readAlignmentFile(file) {
        return new Promise(function (resolve, reject) {
            if (file.size > 1024 * 1024) {
                reject(new Error("JSON синхронизации слишком большой: допустимо до 1 МБ."));
                return;
            }
            var reader = new window.FileReader();
            reader.onerror = function () { reject(new Error("Не удалось прочитать выбранный JSON.")); };
            reader.onabort = function () { reject(new Error("Чтение JSON отменено.")); };
            reader.onload = function () {
                try { resolve(JSON.parse(String(reader.result).replace(/^\uFEFF/, ""))); }
                catch (error) { reject(new Error("Файл содержит некорректный JSON. Выберите результат «Сохранить результат в JSON».")); }
            };
            reader.readAsText(file, "UTF-8");
        });
    }

    async function loadResult() {
        var input = el("speechLoadFile");
        var file = input.files && input.files[0];
        input.value = ""; // Allow choosing the same file again after an error.
        if (!file || state.busy || state.actionPending || state.timelineChanging || state.jobId) { return; }
        state.actionPending = true;
        setBusy(state.busy);
        try { await performLoadResult(file); }
        finally { state.actionPending = false; setBusy(state.busy); }
    }

    async function performLoadResult(file) {
        if (!AIBrollHelper.isConnected()) {
            setStatus("Сначала подключите локальный помощник.", "error", "NO_TOKEN");
            return;
        }
        if (persistenceAvailable()) {
            await refreshWorkspace(true);
            if (state.jobId) { await performSynchronize(); return; }
            try { if (!state.workspace || !state.workspace.saveSuspended) { await flushWorkspace(); } }
            catch (error) { setStatus("Не удалось сохранить прежние изменения: " + error.message, "error", error.code); return; }
        }
        if ((state.result || el("speechTranscript").value.trim()) &&
                !window.confirm("Заменить текущий текст и таймкоды данными выбранного JSON? Сохранённый монтажный план не изменится.")) { return; }
        state.editVersion += 1;
        setBusy(true);
        setStatus("Читаем JSON и проверяем соответствие исходному слою…", "loading");
        try {
            var result = await readAlignmentFile(file);
            var selection = await AIBrollCEP.getSelectedSpeechLayer();
            var context = await speechContext(selection.composition.compId,
                selection.composition.projectFile, selection.layer.id);
            var response = await AIBrollHelper.requestJson("/speech/import", {
                method: "POST", body: { result: result, aeContext: context }, timeout: 15000
            });
            var current = await AIBrollCEP.getSelectedSpeechLayer();
            if (selectionKey(current) !== selectionKey(selection)) {
                throw new Error("Во время загрузки изменился выбранный слой или его таймкоды. Выберите исходный файл и загрузите JSON снова.");
            }
            if (!response.result || !Array.isArray(response.result.phrases) || !Array.isArray(response.result.words)) {
                throw new Error("Помощник не вернул проверенную синхронизацию.");
            }
            state.result = response.result;
            state.transcriptChanged = false;
            state.resultSelection = current;
            state.phrases = response.result.phrases.map(function (phrase) { return Object.assign({}, phrase); });
            el("speechTranscript").value = response.result.sourceText;
            el("speechCharCount").textContent = String(response.result.sourceText.length) + " символов";
            showSelection(current);
            renderPhrases();
            hideProgress();
            setStatus("Загружена синхронизация: " + file.name + ". Фраз: " + state.phrases.length
                + ". Можно создавать монтажный план без повторной обработки аудио.", "success");
            if (state.workspace) { state.workspace.saveSuspended = false; }
            markWorkspaceDirty();
            await flushWorkspace();
        } catch (error) {
            setStatus(error.code === "NOT_FOUND"
                ? "Обновите локальный Helper: текущая версия ещё не поддерживает загрузку JSON."
                : error.message || "Не удалось загрузить синхронизацию.", "error", error.code);
        } finally { setBusy(false); }
    }

    async function saveResult() {
        if (state.busy || !state.result) { return; }
        if (!validateEdits(true)) {
            setPhrasesExpanded(true);
            setStatus("Исправьте временные границы фраз перед сохранением.", "error", "SPEECH_TIMING_INVALID");
            return;
        }
        if (typeof AIBrollCEP.chooseSpeechSaveFile !== "function") {
            setStatus("Команда выбора JSON недоступна. Обновите CEP-панель и перезапустите After Effects.", "error", "SPEECH_SAVE_DIALOG_MISSING");
            return;
        }
        setBusy(true);
        try {
            var selection = await AIBrollCEP.chooseSpeechSaveFile();
            if (!selection.path) { return; }
            var payload = editedResult();
            var saved = await AIBrollHelper.requestJson("/speech/save", {
                method: "POST",
                body: { path: selection.path, result: payload },
                timeout: 30000
            });
            setStatus("Результат сохранён: " + String(saved.path || selection.path), "success");
        } catch (error) {
            if (error.code !== "CANCELLED" && error.code !== "FILE_CANCELLED") {
                setStatus(error.message || "Не удалось сохранить JSON.", "error", error.code || "SAVE_FAILED");
            }
        } finally { setBusy(false); }
    }

    function start() {
        setPhrasesExpanded(false);
        el("speechPhraseToggle").addEventListener("click", function () {
            setPhrasesExpanded(!state.phrasesExpanded);
        });
        el("speechSyncButton").addEventListener("click", function () { return synchronize(false); });
        el("speechRecognizeButton").addEventListener("click", function () { return synchronize(true); });
        el("speechSaveButton").addEventListener("click", saveResult);
        el("speechLoadButton").addEventListener("click", function () {
            if (!state.busy && !state.jobId) { el("speechLoadFile").click(); }
        });
        el("speechLoadFile").addEventListener("change", loadResult);
        if (el("speechDeleteButton")) { el("speechDeleteButton").addEventListener("click", deleteWorkspace); }
        if (el("speechReloadWorkspace")) { el("speechReloadWorkspace").addEventListener("click", reloadWorkspace); }
        el("speechTranscript").addEventListener("input", function () {
            state.draftSource = window.AIBrollSpeechLayer?.stamp?.() || "";
            el("speechCharCount").textContent = String(el("speechTranscript").value.length) + " символов";
            state.transcriptChanged = true;
            if (state.result || state.jobId) {
                clearResult("Текст изменён. Повторите синхронизацию.");
                setStatus("Текст изменён. Повторите синхронизацию.", "info");
            }
            markWorkspaceDirty();
        });
        window.addEventListener("aibroll:source", function () { setBusy(state.busy); });
        window.addEventListener("aibroll:connected", function () {
            setBusy(state.busy);
            // A disconnected job can lock the picker even after Helper was
            // restarted. Resume only its GET, never replay /speech/start.
            if (state.jobId) void synchronize();
            else void refreshSelectedLayer();
        });
        window.addEventListener("aibroll:disconnected", function () { setBusy(state.busy); });
        setBusy(false);
        refreshSelectedLayer();
        window.setInterval(refreshSelectedLayer, 2000);
        window.addEventListener("focus", refreshSelectedLayer);
        document.addEventListener("visibilitychange", function () {
            if (!document.hidden) { refreshSelectedLayer(); }
        });
    }

    // Only explicit caption actions may request a fresh alignment. Polling,
    // switching layers and restoring a plan must never launch a speech job.
    async function ensureCaptionSpeech(source, options) {
        options = options || {};
        var check = options.check || function () {};
        await refreshWorkspace(true);
        check();
        var work = state.workspace, key = selectionKey(source);
        if (!work || !work.loaded || work.active===false || workspaceKey({ projectFile:source.composition.projectFile,
                compositionId:source.composition.compId })!==work.key)
            throw Error("Сохраните проект и откройте композицию с выбранным слоем.");
        if (work.conflict || work.saveSuspended || work.unsavedResult || state.busy || state.actionPending || state.jobId || state.timelineChanging)
            throw Error(work.error || "Завершите работу с речью перед созданием титров.");
        var prior = state.result, version = state.editVersion;
        var changed = !!work.staleAudio || !!state.resultSelection && selectionKey(state.resultSelection)!==key ||
            !!state.draftSource && state.draftSource!==window.AIBrollSpeechLayer?.stamp?.();
        var draft = el("speechTranscript").value.trim();
        var text = options.text || (changed ? "" : draft);
        if (prior && !changed && !state.transcriptChanged && (!text || text===prior.sourceText.trim())) return true;
        var language = options.language || el("speechRecognitionLanguage").value || prior?.alignment?.language || work.staleLanguage;
        if (!text && !/^(ru|en)$/.test(language || "")) {
            el("speechRecognitionLanguage").focus();
            throw Error("Выберите язык в разделе «Речь» и повторите предпросмотр.");
        }
        if (!options.automatic || (draft && draft!==text && !options.confirmed)) {
            var prompt = (changed ? "Изменился источник или его время. " : "") +
                (text ? "Синхронизировать текст с «" : "Распознать речь локально для «") + source.layer.name + "»?" +
                (draft && draft!==text ? " После успешной обработки прежний текст и таймкоды будут заменены." : "");
            if (!await window.AIBrollDialog.confirm(prompt,{acceptLabel:text?"Синхронизировать":"Распознать"})) return false;
        }
        function unchanged() {
            check();
            if (state.workspace!==work || state.editVersion!==version || state.result!==prior)
                throw speechError("SPEECH_SELECTION_CHANGED","Речь изменилась. Повторите подготовку титров.");
        }
        unchanged();
        var request={text:text,language:language,key:key,check:unchanged};
        await synchronize(!text,request);
        check();
        if (!request.started || !state.result || state.result===prior || selectionKey(state.resultSelection)!==key)
            throw Error(el("speechStatus").textContent || "Не удалось подготовить таймкоды.");
        if (text && el("speechTranscript").value.trim()!==text) {
            el("speechTranscript").value=text;
            el("speechCharCount").textContent=String(text.length)+" символов";
        }
        return true;
    }

    // Only the local helper receives this copy. The Codex context builder then
    // removes source paths, full transcript and word-level data before a turn.
    window.AIBrollSpeech = {
        ensureCaptionSpeech: ensureCaptionSpeech,
        // Only discard in-memory timing on an explicit build. Stored text and
        // the previous revision survive until a successful synchronization.
        prepareAutoSource: async function (source, text) {
            var work = state.workspace, origin = state.resultSelection;
            var comp = source.composition, key = workspaceKey({projectFile:comp.projectFile,compositionId:comp.compId});
            if (state.busy || state.actionPending || state.workspaceBusy || state.jobId || state.timelineChanging)
                throw Error("Дождитесь окончания работы с речью.");
            if (!work || !work.loaded || !work.active || work.key !== key || work.conflict || work.saveSuspended || work.error)
                throw Error(work && work.error || "Проверьте сохранение речи в полном режиме.");
            if (origin && selectionKey(origin) !== selectionKey(source)) {
                if (work.dirtyVersion || work.unsavedResult) throw Error("Сначала сохраните правки речи в полном режиме.");
                if (origin.layer.id !== source.layer.id) {
                    var live = await AIBrollCEP.getBrollContext(comp.compId,comp.projectFile,source.layer.id,true);
                    if (!live.layers || live.layers.some(function(row){return row.id===origin.layer.id;}))
                        throw Error("В композиции остался слой с синхронизацией. Выберите его или синхронизируйте новый в полном режиме.");
                }
                if (state.workspace!==work || state.resultSelection!==origin || work.dirtyVersion || state.busy || state.jobId)
                    throw Error("Состояние речи изменилось. Повторите сборку.");
                work.staleAudio = state.result.audio;
                forgetStaleTiming(origin,state.editVersion);
            }
            if (work.staleAudio && !text && el("speechTranscript").value.trim() &&
                    !sameProjectFile(work.staleAudio.sourcePath,source.layer.sourcePath))
                throw Error("В этой композиции был другой файл. Вставьте текст новой речи или распознайте её в полном режиме.");
        },
        autoSync: async function (language, text, target) {
            await refreshWorkspace(true);
            if (state.busy || state.actionPending || state.workspaceBusy || state.jobId || state.timelineChanging)
                throw Error("Дождитесь окончания работы с речью.");
            target(await AIBrollCEP.getSpeechSpeedContext());
            var field = el("speechTranscript");
            if (text && text !== field.value.trim()) {
                field.value = text;
                field.dispatchEvent(new Event("input"));
            }
            el("speechRecognitionLanguage").value = language;
            await synchronize(!field.value.trim());
            if (!state.result) throw Error(el("speechStatus").textContent || "Не удалось синхронизировать речь.");
        },
        beginTimelineChange: function () {
            if (state.busy || state.actionPending || state.workspaceBusy || state.timelineChanging || state.jobId) { return false; }
            state.timelineChanging = true;
            setBusy(state.busy);
            return true;
        },
        endTimelineChange: function (change) {
            state.timelineChanging = false;
            var origin = state.resultSelection;
            if (change && origin && sameProjectFile(origin.composition.projectFile, change.projectFile) &&
                    origin.composition.compId === change.compositionId && origin.layer.id === change.layerId) {
                clearResult("Скорость изменилась. Синхронизируйте речь заново.");
                setStatus("Скорость изменилась. Синхронизируйте речь заново.", "info");
            }
            setBusy(state.busy);
            if (change) void refreshSelectedLayer();
        },
        workspaceStatus: function () {
            var work = state.workspace;
            return { target: work && work.target || null, loaded: !!(work && work.loaded), active: !!(work && work.active !== false),
                resultTarget: state.resultSelection ? { projectFile: state.resultSelection.composition.projectFile,
                    compositionId: state.resultSelection.composition.compId, layerId: state.resultSelection.layer.id } : null,
                deleted: !!(work && work.deleted), transcriptChanged: state.transcriptChanged,
                busy: state.busy || state.workspaceBusy || !!state.jobId,
                error: work && work.error || "", dirty: !!(work && work.dirtyVersion) };
        },
        restoredSelection: function () {
            requireResult();
            if (!state.workspace || !state.workspace.loaded || state.workspace.active === false) {
                throw speechError("SPEECH_TARGET_CHANGED", "Откройте композицию сохранённой синхронизации.");
            }
            return JSON.parse(JSON.stringify(state.resultSelection));
        },
        ensureRestored: async function () {
            await refreshWorkspace(true);
            var work=state.workspace;
            if (work?.active && work.loaded && work.dirtyVersion && work.error && !work.conflict && !work.saveSuspended &&
                    !state.busy && !state.actionPending && !state.jobId && AIBrollHelper.isConnected()) await flushWorkspace();
        },
        flush: flushWorkspace,
        planningInputs: async function (speechOnly) {
            await refreshWorkspace(true);
            requireResult();
            var initialVersion = state.editVersion;
            var originalResult = state.result;
            var originalWorkspace = state.workspace;
            var origin = state.resultSelection;
            var target = { projectFile: origin.composition.projectFile, compositionId: origin.composition.compId };
            if (speechOnly === true && selectionKey(await AIBrollCEP.getSelectedSpeechLayer())!==selectionKey(origin))
                throw speechError("SPEECH_SELECTION_CHANGED","Выбран другой слой или изменены его границы. Подготовьте новый предпросмотр титров.");
            var key = workspaceKey(target);
            if (persistenceAvailable() && workspaceKey(await activeWorkspaceTarget()) !== key) {
                throw speechError("SPEECH_TARGET_CHANGED", "Откройте композицию, для которой сохранена синхронизация.");
            }
            var alignment = editedResult();
            if (speechOnly !== true) {
                if (!validateEdits(true, true)) {
                    throw speechError("PLAN_ALIGNMENT_ORDER", "В разделе «Речь» исправьте порядок и границы отмеченных фраз.");
                }
                var reviewRows = alignment.phrases.map(function (phrase, index) { return phrase.reviewRequired ? index + 1 : 0; }).filter(Boolean);
                if (reviewRows.length) {
                    setPhrasesExpanded(true);
                    throw speechError("PLAN_ALIGNMENT_INCOMPLETE", "В разделе «Речь» проверьте и подтвердите время фраз № " + reviewRows.slice(0, 8).join(", ") + ".");
                }
            }
            await flushWorkspace();
            var context = await (speechOnly === true ? speechContext : AIBrollCEP.getBrollContext)(target.compositionId, target.projectFile, alignment.audio.layerId);
            var checked;
            try {
                checked = await AIBrollHelper.requestJson("/speech/import", {
                    method: "POST", body: { result: alignment, aeContext: context }, timeout: 15000
                });
            } catch (error) {
                if (error.code === "STALE_ALIGNMENT") forgetStaleTiming(origin, initialVersion);
                throw error;
            }
            requireResult();
            if (initialVersion !== state.editVersion || state.result !== originalResult || state.workspace !== originalWorkspace) {
                throw speechError("SPEECH_TEXT_CHANGED", "Речь или её таймкоды изменились во время подготовки. Повторите создание плана.");
            }
            if (persistenceAvailable() && workspaceKey(await activeWorkspaceTarget()) !== key) {
                throw speechError("SPEECH_TARGET_CHANGED", "Во время подготовки изменилась активная композиция.");
            }
            if (speechOnly === true && (selectionKey(context)!==selectionKey(origin) ||
                    selectionKey(await AIBrollCEP.getSelectedSpeechLayer())!==selectionKey(origin)))
                throw speechError("SPEECH_SELECTION_CHANGED","Источник субтитров изменился. Подготовьте предпросмотр заново.");
            return { aeContext: context, alignment: checked.result };
        },
        currentAlignment: function () {
            requireResult();
            if (state.selectionKey !== selectionKey(state.resultSelection)) {
                throw speechError("SPEECH_SELECTION_CHANGED", "Синхронизация отсутствует или относится к другому выбранному слою.");
            }
            return editedResult();
        },
        alignmentForTarget: function (target) {
            requireResult();
            var origin = state.resultSelection;
            var comp = origin.composition || {};
            var layer = origin.layer || {};
            var resultComp = state.result.composition || {};
            var resultAudio = state.result.audio || {};
            if (!target || !sameProjectFile(comp.projectFile, target.projectFile) ||
                    comp.compId !== target.compositionId || layer.id !== target.layerId ||
                    resultComp.itemId !== target.compositionId ||
                    resultAudio.layerId !== target.layerId) {
                throw speechError("SPEECH_TARGET_CHANGED", "Сохранённая синхронизация относится к другому проекту, композиции или слою.");
            }
            // Selection and timeline index can change when AE adds the B-roll.
            // The Helper still checks source timing and the full AE snapshot.
            return editedResult();
        }
    };

    document.addEventListener("DOMContentLoaded", start);
}());
