/* global AIBrollCEP, AIBrollHelper */
(function () {
    "use strict";

    var modelTimeout = 10 * 60 * 1000;
    var pendingContext;
    var fontInventory, fontInventoryTime = 0;
    async function freshContext() { return (await AIBrollCEP.motionContext({compact:true})).context; }
    function readFonts() {
        if (!fontInventory || Date.now() - fontInventoryTime > 60000) {
            fontInventoryTime = Date.now();
            fontInventory = AIBrollCEP.captionFonts();
        }
        return fontInventory.then(function (value) { return value.fonts; });
    }
    async function fontCandidates(brief, context) {
        if (!AIBrollCEP.captionFonts) return [];
        try {
            var rows = await readFonts();
            if (!Array.isArray(rows)) return [];
            var wording = brief.toLowerCase().replace(/[\s_-]/g, "");
            var used = (context.layers || []).map(function (layer) { return layer.font; });
            var faces = [];
            rows.forEach(function (row) {
                if (!row || typeof row.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,95}$/.test(row.name)) return;
                var family = String(row.family || row.name).toLowerCase();
                var name = row.name.toLowerCase().replace(/[\s_-]/g, "");
                var familyTerm = family.replace(/[\s_-]/g, "");
                var named = name.length > 2 && wording.indexOf(name) >= 0;
                var requested = familyTerm.length > 2 && wording.indexOf(familyTerm) >= 0;
                if (!named && !requested && /dingbat|webdings|wingdings|symbol|emoji|barcode|icon|ornament/i.test(family)) return;
                var weight = named ? 4 : requested ? 3 : used.indexOf(row.name) >= 0 ? 2 : 0;
                faces.push({name:row.name, family:family, weight:weight, regular:/regular|normal|book|roman|обычн/i.test(row.face || ""),
                    bold:/bold|demi|жирн/i.test(row.name + " " + (row.face || ""))});
            });
            faces.sort(function (a,b) {
                return b.weight - a.weight || (a.weight === 4 && b.name.length - a.name.length) ||
                    Number(b.regular) - Number(a.regular) || a.name.localeCompare(b.name);
            });
            var chosen = [], families = new Set();
            function add(face) {
                if (chosen.length < 8 && chosen.indexOf(face.name) < 0) {
                    chosen.push(face.name); families.add(face.family);
                }
            }
            faces.forEach(function (face) { if (face.weight && (face.weight === 4 || !families.has(face.family))) add(face); });
            // Sample across installed families instead of spending every slot on the first names alphabetically.
            var distinct = new Map();
            faces.forEach(function (face) {
                if (!families.has(face.family) && !distinct.has(face.family)) distinct.set(face.family, face);
            });
            var available = Array.from(distinct.values()), count = Math.min(available.length, Math.max(0, 6 - chosen.length));
            for (var i = 0; i < count; i++) add(available[Math.floor(i * available.length / count)]);
            faces.forEach(function (face) { if (face.bold && families.has(face.family)) add(face); });
            faces.forEach(function (face) { if (chosen.length < 4) add(face); });
            return chosen;
        } catch (_) { fontInventory = null; return []; }
    }
    function readContext() {
        if (!pendingContext) {
            pendingContext = freshContext().finally(function () { pendingContext = null; });
        }
        return pendingContext;
    }
    function api(action, body) {
        return AIBrollHelper.requestJson("/motion/" + action, { method: "POST", body: body,
            timeout: ["plan", "idea", "review", "self-check"].indexOf(action) < 0 ? 10000 : modelTimeout });
    }
    function matches(context, target) {
        return context && context.compId === target.compId && context.projectFile === target.projectFile;
    }
    function requireTarget(context, spec) {
        if (!matches(context, spec.target)) throw new Error("Откройте композицию, для которой создан этот план B-roll.");
        if (Math.abs(1 / context.frameRate - spec.frameDuration) > 1e-7 ||
                context.width !== spec.width || context.height !== spec.height) {
            throw new Error("Параметры композиции изменились. Обновите план B-roll.");
        }
    }
    function sceneIn(context, spec) {
        return matches(context, spec.target) && context.scenes.find(function (scene) { return scene.sceneId === spec.sceneId; });
    }
    function jobId() {
        var bytes = window.crypto.getRandomValues(new Uint8Array(16));
        var hex = Array.prototype.map.call(bytes, function (n) { return ("0" + n.toString(16)).slice(-2); }).join("");
        return hex.replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
    }
    function checkStopped(job) {
        if (job.stopped) throw Object.assign(new Error("Задача остановлена."), {code: "MOTION_CANCELLED"});
    }
    function handoff(reply) {
        var seconds = Number(reply.elapsedMs) / 1000;
        return Number.isFinite(seconds) ? " (" + seconds.toFixed(1).replace(".", ",") + " с)" : "";
    }
    function mount(root, spec, stateChanged) {
        var job = null, scene = null, statusKind = "", ideas = [], hydrated = false;
        var storageKey = "aibroll-motion-ideas:" + spec.sceneId;
        function field(name) { return root.querySelector('[data-motion="' + name + '"]'); }
        var input = field("prompt");
        var styleControl = window.AIBrollStyles && window.AIBrollStyles.selector(root,spec,controls);
        function selectedStyle() { return styleControl ? styleControl.current() : spec.style; }
        function sameStyle(scene) {
            var picked=selectedStyle();
            return !scene?.style && !picked || scene?.style?.id===picked?.id && scene?.style?.version===picked?.version;
        }
        var modeField = field("checkMode"), modeKey = "aibroll-motion-self-check-mode";
        function readMode() {
            try {
                var mode = window.localStorage.getItem(modeKey);
                return ["off", "extended"].indexOf(mode) >= 0 ? mode : "fast";
            } catch (_) { return modeField.value || "fast"; }
        }
        modeField.value = readMode();
        modeField.addEventListener("change", function () {
            try { window.localStorage.setItem(modeKey, modeField.value); } catch (_) {}
        });
        input.value = spec.initialIdea || "";
        try {
            var saved = JSON.parse(window.localStorage.getItem(storageKey));
            if (saved && typeof saved.draft === "string") {
                input.value = saved.draft;
                ideas = Array.isArray(saved.ideas) ? saved.ideas.slice(-10) : [];
                hydrated = true;
            }
        } catch (_) { /* The draft remains available in this panel session. */ }
        function saveDraft() {
            hydrated = true;
            try { window.localStorage.setItem(storageKey, JSON.stringify({draft: input.value, ideas: ideas})); }
            catch (_) { /* Generation and the AE undo history do not depend on local storage. */ }
        }
        function status(message, kind) {
            field("status").textContent = message;
            field("status").className = "status " + (kind || "info");
            statusKind = kind || "";
        }
        function hideReview() {
            field("reviewDetails").hidden = true;
            field("reviewDetails").open = false;
            field("reviewBody").textContent = "";
        }
        function controls() {
            var online = AIBrollHelper.isConnected(), disabled = !!job || spec.disabled, hasIdea = !!input.value.trim();
            field("active").hidden = !scene;
            field("active").textContent = scene ? "На таймлайне: «" + scene.name + "» · версия " + scene.revision : "";
            if (scene?.style) field("active").textContent += " · стиль «"+scene.style.title+"» v"+scene.style.version;
            input.disabled = disabled;
            modeField.disabled = disabled;
            if(styleControl)styleControl.disable(disabled);
            field("idea").textContent = scene || hasIdea ? "Другая идея" : "Придумать идею";
            field("idea").disabled = disabled || !online;
            field("create").disabled = disabled || !online || !hasIdea || !!(scene && scene.idea === input.value.trim() && sameStyle(scene));
            field("create").textContent = scene ? "Утвердить и заменить" : "Утвердить и создать";
            field("stop").hidden = !job || !(job.remote || job.reviewing);
            field("stop").disabled = !job || job.stopped;
            field("review").hidden = field("undo").hidden = !scene;
            field("review").disabled = disabled || !scene || !online;
            field("undo").disabled = disabled || !scene;
            field("undo").textContent = scene && scene.revision > 1 ? "Вернуть предыдущую вставку" : "Отменить создание сцены";
        }
        function setScene(next) {
            var previous = scene;
            scene = next || null;
            if (!scene || previous && previous.revision !== scene.revision) hideReview();
            if (!hydrated && scene && scene.idea) input.value = scene.idea;
            controls();
            if (Boolean(previous) !== Boolean(scene)) stateChanged();
        }
        async function refresh() {
            controls();
            if (job) return;
            modeField.value = readMode();
            try {
                var context = await readContext();
                if (job || !matches(context, spec.target)) return;
                setScene(sceneIn(context, spec));
                if (scene && !statusKind) status("Сцена уже в композиции After Effects.", "success");
            } catch (_) { /* The action reports a readable error if AE is unavailable. */ }
        }
        function remembered(description, approach) {
            if (!description) return;
            if (!ideas.some(function (entry) { return entry.description === description; })) {
                ideas.push({description: description, approach: approach || null});
                ideas = ideas.slice(-10);
            }
        }
        function task(spec) { return "Реплика: " + spec.speech + "\nЗадача вставки: " + (spec.goal || "Показать смысл этой реплики."); }
        async function remote(active, action, request) {
            checkStopped(active);
            active.remote = true;
            controls();
            try {
                request.jobId = active.id;
                request.cardId = active.cardId;
                var reply = await api(action, request);
                if (action === "plan" && reply.selfCheck) active.checkId = reply.selfCheck.checkId;
                checkStopped(active);
                return reply;
            } finally {
                active.remote = false;
                controls();
            }
        }
        async function stop() {
            if (!job || !(job.remote || job.reviewing) || job.stopped) return;
            job.stopped = true;
            status("Останавливаем запрос Codex…", "loading");
            controls();
            await api("cancel", {jobId: job.id}).catch(function () {});
        }
        async function captureFrames(scope, capture, times, active) {
            var requireModule = window.cep_node ? window.cep_node.require.bind(window.cep_node) : window.require;
            if (!requireModule) throw new Error("Панель не может прочитать временные кадры After Effects.");
            var fs = requireModule("fs").promises, path = requireModule("path"), Buffer = requireModule("buffer").Buffer;
            for (var index = 0; index < times.length; index++) {
                checkStopped(active);
                await AIBrollCEP.motionFrames(Object.assign({}, scope, {
                    times:[times[index]], firstIndex:index + 1, directory:capture.directory
                }));
                // AE can finish writing the PNG only after it returns from evalScript.
                var file = path.join(capture.directory, "frame-" + (index + 1) + ".png");
                var deadline = Date.now() + 15000, complete = false;
                while (!complete && Date.now() < deadline) {
                    var info = await fs.lstat(file).catch(function (error) {
                        if (error.code !== "ENOENT") throw error;
                        return null;
                    });
                    if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error("AE вернул недопустимый файл кадра.");
                    if (info && info.size >= 57) {
                        var handle = await fs.open(file, "r"), trailer = Buffer.alloc(12);
                        try {
                            var result = await handle.read(trailer, 0, 12, info.size - 12);
                            complete = result.bytesRead === 12 && trailer.toString("hex") === "0000000049454e44ae426082";
                        } finally { await handle.close(); }
                    }
                    if (!complete) await new Promise(function (resolve) { setTimeout(resolve, 80); });
                }
                if (!complete) throw new Error("After Effects не завершил запись кадра " + (index + 1) + ".");
            }
        }
        async function review(scene, spec, active) {
            var count = Math.max(1, Math.round(scene.duration / spec.frameDuration));
            var times = [0.16, 0.52, 0.90].map(function (fraction) {
                return Math.round((count - 1) * fraction) * spec.frameDuration;
            });
            var capture = await api("frames", {});
            try {
                await captureFrames({ target: spec.target, sceneId: scene.sceneId,
                    expectedRevision: scene.revision }, capture, times, active);
                status("Codex проверяет кадры из After Effects…", "loading");
                var reply = await remote(active, "review", { captureId: capture.captureId,
                    prompt: scene.idea || task(spec), times: times });
                field("reviewBody").textContent = [reply.review.summary].concat(reply.review.observations || [],
                    reply.review.suggestedEdit ? ["Возможная ручная правка: " + reply.review.suggestedEdit] : []).join("\n");
                field("reviewDetails").hidden = false;
                return reply;
            } catch (error) {
                await api("frames/discard", { captureId: capture.captureId }).catch(function () {});
                throw error;
            }
        }

        function showCheck(audit, reviews) {
            var lines = ["AE проверил слои (" + audit.checkedLayers + ") и ключевые кадры (" + audit.checkedKeys + ")."];
            (audit.nativeFixes || []).forEach(function (item) { if (item.detail) lines.push(item.detail); });
            (audit.issues || []).forEach(function (issue) { lines.push(issue.detail || issue.code); });
            reviews.forEach(function (item) {
                lines.push(item.summary);
                (item.observations || []).forEach(function (observation) { lines.push(observation); });
            });
            field("reviewBody").textContent = lines.join("\n");
            field("reviewDetails").hidden = false;
        }
        async function checkFrames(active, phase, audit) {
            var ticket = {checkId:active.checkId, cardId:active.cardId, jobId:active.id, phase:phase};
            checkStopped(active);
            status("AE снимает кадры вставки…", "loading");
            var capture = await api("frames", ticket);
            try {
                checkStopped(active);
                await captureFrames(active.scope, capture, capture.times, active);
                checkStopped(active);
                status(phase === "verify" ? "Codex проверяет результат исправления…" : "Codex проверяет кадры и движение…", "loading");
                var reply = await remote(active, "self-check", Object.assign({}, ticket, {captureId:capture.captureId, audit:audit}));
                return reply.review;
            } catch (error) {
                await api("frames/discard", Object.assign({}, ticket, {captureId:capture.captureId})).catch(function () {});
                throw error;
            }
        }
        async function finishGeneration(active, applied, actionText) {
            if (!applied.audit) throw new Error("AE не вернул технический отчёт. Обновите панель и проверьте вставку на таймлайне.");
            var audit = applied.audit, reviews = [], repaired = false;
            showCheck(audit, reviews);
            if (active.mode !== "off") {
                if (!active.scope || !active.checkId) throw new Error("Недоступна проверка этой версии вставки.");
                active.reviewing = true;
                controls();
                var result = await checkFrames(active, "review", audit);
                reviews.push(result);
                showCheck(audit, reviews);
                if (result.status === "fix") {
                    checkStopped(active);
                    status("AE исправляет элементы вставки…", "loading");
                    var edited = await AIBrollCEP.motionRepair(Object.assign({}, active.scope, {patches:result.patches}));
                    if (!edited.audit) throw new Error("AE не подтвердил проверку исправления.");
                    audit = edited.audit;
                    if (edited.reviewScope) active.scope.reviewScope = edited.reviewScope;
                    repaired = true;
                    result = await checkFrames(active, "verify", audit);
                    reviews.push(result);
                    showCheck(audit, reviews);
                }
                checkStopped(active);
                await AIBrollCEP.motionAudit(Object.assign({}, active.scope, {scopeOnly:true}));
                checkStopped(active);
                if (result.status !== "pass") {
                    field("reviewDetails").open = true;
                    status(actionText + ". Остались замечания. " + result.summary, "info");
                    return;
                }
            }
            if (audit.issues && audit.issues.length) {
                field("reviewDetails").open = true;
                status(actionText + ". Проверьте замечания AE.", "info");
            } else {
                status(actionText + ". " + (active.mode === "off" ? "Техническая проверка пройдена." :
                    repaired ? "Исправление проверено по кадрам." : "Кадры проверены."), "success");
            }
        }
        async function run(mode) {
            if (job || spec.disabled || mode !== "undo" && !AIBrollHelper.isConnected()) return;
            var draft = input.value.trim(), currentSpec = spec;
            if (mode === "create" && !draft) return;
            if (!currentSpec.begin()) return;
            var active = job = { id: jobId(), cardId: currentSpec.sceneId, mode:modeField.value, remote: false, stopped: false };
            controls();
            try {
                if (mode === "idea") {
                    status("Codex придумывает визуальный подход…", "loading");
                    var history = ideas.slice();
                    if (draft && !history.some(function (entry) { return entry.description === draft; })) history.push({description:draft});
                    var answer = await remote(active, "idea", { prompt: task(currentSpec), previous: history, style:selectedStyle(),
                        frame: {width:currentSpec.width, height:currentSpec.height,
                            duration:(currentSpec.endFrame-currentSpec.startFrame)*currentSpec.frameDuration},
                        editorNote: draft && !ideas.some(function (entry) { return entry.description === draft; }) ? draft : "" });
                    remembered(draft);
                    remembered(answer.idea.description, answer.idea.approach);
                    input.value = answer.idea.description;
                    saveDraft();
                    status("Идея готова" + (answer.style?" · "+answer.style.title+" v"+answer.style.version:"") +
                        handoff(answer) + ". Её можно отредактировать и утвердить.", "success");
                    return;
                }
                var current = await freshContext();
                requireTarget(current, currentSpec);
                var existing = sceneIn(current, currentSpec);
                setScene(existing);
                var payload = { target: Object.assign({}, currentSpec.target, {width: current.width, height: current.height,
                    frameRate: current.frameRate, duration: current.duration}), sceneId: currentSpec.sceneId,
                    expectedRevision: existing ? existing.revision : undefined };
                if (mode === "undo" || mode === "review") {
                    if (!existing) throw new Error("Сцена отсутствует в активной композиции.");
                    if (mode === "review") {
                        hideReview();
                        var checked = await review(existing, currentSpec, active);
                        status("Кадры проверены" + handoff(checked) + ".", "success");
                    } else {
                        var undone = await AIBrollCEP.motionUndo(payload);
                        setScene(undone.removed ? null : undone);
                        if (undone.idea) { input.value = undone.idea; saveDraft(); }
                        status(undone.removed ? "Сцена удалена из композиции." : "Предыдущая вставка восстановлена.", "success");
                    }
                    return;
                }

                if (existing) {
                    if (existing.idea === draft && sameStyle(existing)) {
                        status("Эта идея уже реализована. Измените текст или нажмите «Другая идея».", "info");
                        return;
                    }
                    var scope = await AIBrollCEP.motionInspect(payload);
                    payload.token = scope.token;
                    if (scope.manual) {
                        var confirmed = await window.AIBrollDialog.confirm("В сцене «" + scope.name +
                            "» есть ручные изменения. Новая анимация займёт её место на таймлайне. Прежняя прекомпозиция целиком останется в проекте и будет доступна через «Вернуть предыдущую вставку».",
                            { title: "Заменить вставку с ручными правками", acceptLabel: "Сохранить прежнюю и заменить" });
                        if (!confirmed) { status("Продолжайте работу с текущей вставкой.", "info"); return; }
                        payload.preserveManual = true;
                    }
                }
                payload.startTime = currentSpec.startFrame * currentSpec.frameDuration;
                payload.idea = draft;
                var duration = (currentSpec.endFrame - currentSpec.startFrame) * currentSpec.frameDuration;
                var format = {width:current.width, height:current.height, frameRate:current.frameRate, duration:current.duration,
                    pixelAspect:current.pixelAspect, backgroundColor:current.backgroundColor, time:payload.startTime};
                var availableFonts = await fontCandidates(draft, current);
                if (availableFonts.length) format.fontCandidates = availableFonts;
                var style=selectedStyle(), installedStyleFonts;
                if (style) {
                    try {
                        installedStyleFonts=(await readFonts()).map(function (font) {return font.name;}).filter(Boolean);
                    } catch (_) { throw new Error("Не удалось проверить установленные шрифты для выбранного стиля."); }
                }
                status("Codex готовит техническую реализацию утверждённой идеи…", "loading");
                var planned = await remote(active, "plan", { prompt: task(currentSpec) + "\nУтверждённая идея: " + draft,
                    context:format, clipDuration:duration, checkMode:active.mode, style:style, installedStyleFonts:installedStyleFonts });
                payload.style=planned.style;
                if (active.mode !== "off" && !active.checkId)
                    throw new Error("Helper не подготовил сеанс самопроверки. Обновите Helper для этой панели.");
                requireTarget(await freshContext(), currentSpec);
                checkStopped(active);
                payload.scene = planned.scene;
                if (active.mode !== "off") payload.reviewKey = active.id;
                status(existing ? "Собираем замену в After Effects…" : "Создаём редактируемые слои в After Effects…", "loading");
                var applied = await (existing ? AIBrollCEP.motionReplace(payload) : AIBrollCEP.motionApply(payload));
                active.actionText = existing ? "Вставка заменена" : "Анимация создана";
                if (applied.reviewScope) active.scope = {target:payload.target, sceneId:applied.sceneId,
                    expectedRevision:applied.revision, reviewScope:applied.reviewScope};
                hideReview();
                setScene(applied);
                remembered(draft);
                saveDraft();
                await finishGeneration(active, applied, active.actionText+
                    (planned.styleWarnings?.length?" · "+planned.styleWarnings.join(" "):""));
                await AIBrollCEP.seekBroll(currentSpec.target.compId, currentSpec.target.projectFile, currentSpec.startFrame).catch(function () {});
            } catch (error) {
                var detail = active.stopped ? "Задача остановлена." : error.message;
                status((active.actionText ? active.actionText + ". " : "") + detail, active.stopped ? "info" : "error");
            } finally {
                if (active.scope) {
                    try { await AIBrollCEP.motionFinishReview(active.scope); } catch (_) { /* A scope expires if AE disconnects. */ }
                }
                if (active.checkId) await api("check/close", {checkId:active.checkId, cardId:active.cardId, jobId:active.id}).catch(function () {});
                try {
                    var latest = await freshContext();
                    if (matches(latest, currentSpec.target)) setScene(sceneIn(latest, currentSpec));
                } catch (_) { /* Leave last confirmed AE state visible. */ }
                job = null;
                controls();
                currentSpec.end();
            }
        }
        ["create", "idea", "review", "undo"].forEach(function (action) {
            field(action).addEventListener("click", function () { return run(action); });
        });
        field("stop").addEventListener("click", stop);
        input.addEventListener("input", function () { saveDraft(); controls(); });
        root.addEventListener("focusin", refresh);
        root.addEventListener("mouseenter", refresh);
        controls();
        void refresh();
        return {
            hasScene: function () { return !!scene; },
            update: function (next) { spec = next; controls(); },
            refresh: refresh
        };
    }

    window.AIBrollMotion = { mount: mount, readContext: readContext, sceneIn: sceneIn, requireTarget: requireTarget };
}());
