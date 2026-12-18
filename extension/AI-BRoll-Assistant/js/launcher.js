/* global window, document, AIBrollHelper */
(function () {
    "use strict";

    var starting = false;
    var keySaving = false;
    var codexChecking = false;
    var currentError = null;
    var lastProgress = null;
    var checkingConnection = false;
    var nextAutomaticAttempt = 0;
    var waitingForOwner = null;

    function el(id) { return document.getElementById(id); }
    function connection(message, connected) {
        AIBrollHelper.setConnectionStatus(message, !!connected);
    }
    function providerStatus(message, kind, title) {
        var target = el("topBarConnection");
        if (!target) { return; }
        target.textContent = message;
        target.className = "quickbar-connection" + (kind ? " " + kind : "");
        target.title = title || "";
    }
    function formatError(error) {
        return error && error.message ? String(error.message) : "Неизвестная ошибка.";
    }
    function showTopError() {
        if (!currentError) { return false; }
        var target = el("topBarProgress");
        target.textContent = currentError.message;
        target.className = "quickbar-progress error";
        target.setAttribute("aria-disabled", "false");
        target.setAttribute("aria-label", "Ошибка: " + currentError.message + ". Нажмите для перехода к месту ошибки.");
        target.title = "Перейти к месту ошибки";
        return true;
    }
    function reportError(message, targetId, code) {
        var detail = String(message || "Неизвестная ошибка.").trim();
        var target = targetId || "brollStatus";
        if (window.AIBrollDiagnostics && (!currentError || currentError.message !== detail || currentError.targetId !== target)) {
            var area = /^(speech|broll|connection|codex|motion)/.exec(target);
            window.AIBrollDiagnostics.write("panel_error", "error", {
                area: area && area[1], code: code || "PANEL_STATUS_ERROR"
            });
        }
        currentError = { message: detail || "Неизвестная ошибка.", targetId: target };
        showTopError();
    }
    function clearError(source) {
        if (!currentError || (source && currentError.targetId.indexOf(source) !== 0)) { return; }
        currentError = null;
        updateProgress(lastProgress);
    }
    function goToError() {
        if (!currentError) { return; }
        var target = el(currentError.targetId) || el("brollStatus");
        if (!target || typeof target.scrollIntoView !== "function") { return; }
        var bar = el("topBarProgress").parentNode;
        if (target.style && bar && Number.isFinite(bar.offsetHeight)) {
            target.style.scrollMarginTop = (bar.offsetHeight + 12) + "px";
        }
        try { target.scrollIntoView({ behavior: "smooth", block: "start" }); }
        catch (_) { target.scrollIntoView(true); }
        if (typeof target.focus === "function") {
            try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
        }
    }
    window.AIBrollTopBar = { reportError: reportError, clearError: clearError };
    function delay(ms) {
        return new Promise(function (resolve) { window.setTimeout(resolve, ms); });
    }
    function nodeModules() {
        var load = window.cep_node && typeof window.cep_node.require === "function"
            ? function (name) { return window.cep_node.require(name); }
            : typeof window.require === "function" ? function (name) { return window.require(name); } : null;
        if (!load) { throw new Error("CEP не предоставил Node.js. Установите новую панель и перезапустите After Effects."); }
        return { fs: load("fs"), path: load("path"), url: load("url"),
            childProcess: load("child_process"), process: load("process") };
    }
    function extensionDirectory(modules) {
        return modules.path.dirname(modules.url.fileURLToPath(window.location.href));
    }
    function findNodeOnPath(modules) {
        var env = modules.process.env;
        var search = String(env.Path || env.PATH || "").split(modules.path.delimiter);
        for (var i = 0; i < search.length; i += 1) {
            var candidate = modules.path.join(search[i], "node.exe");
            if (modules.fs.existsSync(candidate)) { return candidate; }
        }
        return "";
    }
    function launcherConfig(modules) {
        var extension = extensionDirectory(modules);
        var configFile = modules.path.join(extension, "launcher-config.json");
        var config = null;
        if (modules.fs.existsSync(configFile)) {
            config = JSON.parse(modules.fs.readFileSync(configFile, "utf8"));
        } else {
            // Running the panel directly from this repository needs no install file.
            var sourceHelper = modules.path.resolve(extension, "..", "..", "helper", "server.js");
            if (modules.fs.existsSync(sourceHelper)) {
                config = { schemaVersion: 1, nodePath: findNodeOnPath(modules), helperScriptPath: sourceHelper };
            }
        }
        if (!config || config.schemaVersion !== 1 ||
                !modules.path.isAbsolute(config.nodePath || "") ||
                !modules.path.isAbsolute(config.helperScriptPath || "") ||
                modules.path.basename(config.nodePath).toLowerCase() !== "node.exe" ||
                modules.path.basename(config.helperScriptPath).toLowerCase() !== "server.js" ||
                !modules.fs.existsSync(config.nodePath) || !modules.fs.existsSync(config.helperScriptPath)) {
            throw new Error("Не настроен автозапуск Helper. Один раз запустите helper/install-panel.ps1 из папки проекта.");
        }
        return config;
    }
    function sessionFile(modules, pid) {
        var local = modules.process.env.LOCALAPPDATA;
        if (!local) { throw new Error("Windows не предоставил путь LOCALAPPDATA для сеанса Helper."); }
        return modules.path.join(local, "AI-BRoll-Assistant", pid ? "helper-session-" + pid + ".json" : "helper-session.json");
    }
    function readSession(modules, pid) {
        var file;
        try { file = sessionFile(modules, pid); }
        catch (_) { return { code: "SESSION_PATH_UNAVAILABLE", error: "Windows не предоставил LOCALAPPDATA для чтения сеанса Helper." }; }
        var body;
        try { body = modules.fs.readFileSync(file, "utf8"); }
        catch (error) {
            return { code: error && error.code === "ENOENT" ? "SESSION_FILE_MISSING" : "SESSION_FILE_UNREADABLE",
                error: error && error.code === "ENOENT"
                ? "Файл сеанса Helper ещё не создан."
                : "Не удалось прочитать файл сеанса Helper. Проверьте доступ к локальной папке приложения." };
        }
        if (body.length > 1024) { return { code: "SESSION_FILE_SIZE", error: "Файл сеанса Helper имеет неверный размер." }; }
        try {
            var session = JSON.parse(body);
            if (session && session.port === 49361 && Number.isSafeInteger(session.pid) && session.pid > 0 && (!pid || session.pid === pid) &&
                    typeof session.token === "string" && /^[0-9a-f]{64}$/.test(session.token)) {
                return { session: session };
            }
        } catch (_) { return { code: "SESSION_FILE_JSON", error: "Файл сеанса Helper содержит некорректный JSON." }; }
        return { code: "SESSION_FILE_INVALID", error: "Файл сеанса Helper содержит некорректные параметры подключения." };
    }
    function childEnvironment(modules, config) {
        var source = modules.process.env;
        var names = ["SystemRoot", "WINDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
            "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "ComSpec", "PATHEXT",
            "PROCESSOR_ARCHITECTURE"];
        var result = {};
        names.forEach(function (name) { if (source[name]) { result[name] = source[name]; } });
        if (source.Path || source.PATH) { result.Path = source.Path || source.PATH; }
        if (config && modules.path.isAbsolute(config.codexPath || "") &&
                /\.(exe|cmd)$/i.test(config.codexPath) &&
                (modules.fs.existsSync(config.codexPath) || window.AIBrollDesktopCli.isDesktop(config.codexPath))) {
            result.AIBROLL_CODEX_PATH = config.codexPath;
        }
        return result;
    }
    // Keep microphone activation in the local CEP UI. There is deliberately
    // no HTTP endpoint that can turn on the editor's microphone.
    window.AIBrollWindowsAudio = {
        available: function () {
            try { return nodeModules().process.platform === "win32"; }
            catch (_) { return false; }
        },
        open: function (probe) {
            var modules = nodeModules();
            var root = modules.path.dirname(launcherConfig(modules).helperScriptPath);
            var python = modules.path.join(root, ".venv", "Scripts", "python.exe");
            var recorder = modules.path.join(root, "speech", "microphone.py");
            if (!modules.fs.existsSync(python) || !modules.fs.existsSync(recorder)) {
                throw new Error("Обновите Helper и установите локальное распознавание речи для диктовки.");
            }
            return modules.childProcess.spawn(python, ["-I", "-B", "-S", recorder, probe === true ? "--probe" : "--dictate"], {
                cwd: root, windowsHide: true, shell: false, env: childEnvironment(modules),
                stdio: ["pipe", "pipe", "ignore"]
            });
        },
        settings: function (sound, failure) {
            try {
                var modules = nodeModules();
                var explorer = modules.path.join(modules.process.env.SystemRoot, "explorer.exe");
                modules.childProcess.spawn(explorer, [sound ? "ms-settings:sound" : "ms-settings:privacy-microphone"],
                    { shell: false, stdio: "ignore", windowsHide: true }).on("error", failure);
            } catch (_) { failure(); }
        }
    };
    async function connectSession(session) {
        var health = await AIBrollHelper.connectToken(session.token);
        showKeyState(health.keyConfigured === true);
        return health;
    }
    function showKeyState(configured) {
        el("saveMagnificKeyButton").disabled = !AIBrollHelper.isConnected();
        var status = el("magnificKeyState");
        status.textContent = configured === true ? "Сохранён" : configured === false ? "Нужен ключ" : "Не удалось проверить";
        status.className = "connection-state" + (configured === true ? " connected" : "");
        if (configured === true) {
            providerStatus("Helper: подключён · Magnific: ключ сохранён, API не проверен", "ready",
                "Наличие ключа проверено локально. Доступность Magnific проверяется при поиске видео.");
        } else if (configured === false) {
            providerStatus("Helper: подключён · Magnific: нужен ключ", "attention");
        } else {
            providerStatus("Helper: подключён · Magnific: состояние ключа неизвестно", "attention");
        }
    }
    function sessionConnectionError(error) {
        // Never display an arbitrary server response or a session file in diagnostics.
        var code = error && error.code;
        if (code === "INVALID_TOKEN" || (error && error.status === 401)) {
            return "Код в файле сеанса не соответствует текущему запуску Helper.";
        }
        if (code === "TIMEOUT") { return "Helper не ответил на проверку подключения за отведённое время."; }
        if (code === "NETWORK_ERROR") { return "Не удалось связаться с Helper на порту 49361."; }
        if (code === "BAD_RESPONSE") { return "Helper вернул некорректный ответ при проверке подключения."; }
        return "Helper отклонил проверку подключения. Повторите подключение или используйте временный код.";
    }
    async function trySession(modules, pid) {
        var result = readSession(modules, pid);
        // The socket owner publishes two records. Either may be replaced first.
        // A shared pointer for a different PID is never a fallback.
        if (pid && result.code === "SESSION_FILE_MISSING") {
            var pointer = readSession(modules);
            if (pointer.session && pointer.session.pid === pid) { result = pointer; pid = null; }
        }
        if (!result.session) { return result; }
        try {
            await connectSession(result.session);
            recordConnection(modules, result.session, "connected", pid);
            return { connected: true };
        } catch (error) {
            var code = error && error.status === 401 ? "INVALID_TOKEN" : error && error.code;
            if (["INVALID_TOKEN", "TIMEOUT", "NETWORK_ERROR", "BAD_RESPONSE"].indexOf(code) < 0) code = "CONNECTION_ERROR";
            // A bounded retry may read the same error forty times. Persist only
            // its final outcome below, never arbitrary response codes or text.
            return { code: code, error: sessionConnectionError(error), session: result.session };
        }
    }
    function recordConnection(modules, session, status, pid, stage) {
        if (status !== "connected" && window.AIBrollDiagnostics) {
            window.AIBrollDiagnostics.write("helper_connect", "error", { code: status, stage: stage });
        }
        // No credentials, response bodies or project data. This makes a CEP-only
        // mismatch diagnosable without exposing the local session token.
        try {
            var file = modules.path.join(modules.path.dirname(sessionFile(modules)), "connection-diagnostic.json");
            modules.fs.writeFileSync(file, JSON.stringify({ time: new Date().toISOString(),
                build: "autoconnect-2026-11-10", status: status, sessionPid: session ? session.pid : null,
                expectedPid: pid || null, readCode: status.indexOf("SESSION_") === 0 ? status : null,
                nodeVersion: modules.process.version || "unknown", sessionFile: sessionFile(modules, pid),
                transport: "direct-node-http" }), "utf8");
        } catch (_) { /* Diagnostics must not prevent connecting. */ }
    }
    function discoveryPid(health) {
        return health && health.sessionDiscovery === "process-file-v1" &&
            Number.isSafeInteger(health.helperPid) && health.helperPid > 0 && health.helperPid <= 4294967295
            ? health.helperPid : null;
    }
    async function waitForSession(modules, occupied, pid) {
        var deadline = Date.now() + 10000;
        var refused = 0;
        var lastError = "Файл сеанса Helper ещё не создан.";
        var lastResult = null;
        for (var i = 0; i < 40; i += 1) {
            if (AIBrollHelper.isConnected()) { return; }
            var result = await trySession(modules, pid);
            if (result.connected) { return; }
            lastResult = result;
            lastError = result.error;
            if (Date.now() >= deadline || i === 39) { break; }
            if (i % 4 === 0) {
                try {
                    var owner = discoveryPid(await AIBrollHelper.requestJson("/health", { anonymous: true, timeout: 1500 }));
                    pid = owner;
                    refused = 0;
                } catch (error) {
                    // A previous Helper can exit during discovery. Only two
                    // explicit loopback refusals allow a launch in this attempt.
                    refused = error.refused ? refused + 1 : 0;
                    if (occupied && refused >= 2) { return "released"; }
                }
            }
            await delay(250);
        }
        // Record the missing/unreadable process-specific file too. Otherwise a
        // stale diagnostic from the shared pointer hides the actual failure.
        recordConnection(modules, lastResult && lastResult.session,
            lastResult && lastResult.code || "CONNECTION_ERROR", pid,
            !occupied ? "session_launch" : pid ? "session_owner" : "session_discovery");
        if (occupied && lastResult && lastResult.code === "SESSION_FILE_MISSING") {
            waitingForOwner = { pid: pid };
            lastError += " " + (pid ? "Helper (PID " + pid + ") отвечает" : "Порт 49361 занят, версия Helper не подтверждена") +
                ". Проверьте, что AE и Helper запущены в одном профиле Windows. Если у вас открыт Helper, введите его временный код в разделе «Подключение».";
        }
        var failure = new Error((occupied ? "Подключение не установлено: "
            : "Не удалось подключиться после запуска Helper: ") + lastError);
        failure.code = lastResult && lastResult.code;
        throw failure;
    }
    async function watchConnection() {
        if (starting || checkingConnection || document.hidden || Date.now() < nextAutomaticAttempt) { return; }
        checkingConnection = true;
        try {
            if (AIBrollHelper.isConnected()) {
                var published;
                try { published = readSession(nodeModules()).session; } catch (_) {}
                if (published && await AIBrollHelper.refreshSession(published.token)) return;
                await AIBrollHelper.requestJson("/health", { timeout: 3000 });
            } else {
                // Keep watching a live owner without starting another 40-read
                // loop or overwriting the actionable message every few seconds.
                if (waitingForOwner) {
                    var modules = nodeModules(), pid = waitingForOwner.pid;
                    var health = await AIBrollHelper.requestJson("/health", { anonymous: true, timeout: 1500 });
                    if (pid === discoveryPid(health) && readSession(modules, pid).code === "SESSION_FILE_MISSING") {
                        var shared = pid && readSession(modules).session;
                        if (!shared || shared.pid !== pid) { return; }
                    }
                }
                await autoConnect();
            }
        } catch (_) {
            // Restore the session only; never replay a download, model request
            // or an AE command whose outcome may be unknown after a restart.
            await autoConnect();
        } finally { checkingConnection = false; }
    }
    async function autoConnect() {
        if (starting) { return; }
        waitingForOwner = null;
        starting = true;
        el("autoConnectButton").disabled = true;
        connection("Подключаем Helper…", false);
        providerStatus("Helper: подключение · Magnific: ожидает", "attention");
        try {
            var modules = nodeModules();
            var existing = await trySession(modules);
            if (existing.connected) { return; }
            var occupied = false, pid = null;
            try {
                var health = await AIBrollHelper.requestJson("/health", { anonymous: true, timeout: 1500 });
                pid = discoveryPid(health);
                occupied = true;
            } catch (probe) {
                if (!probe.refused) { throw probe; }
            }
            if (occupied) {
                // listen() can answer before the atomic session write finishes.
                // Re-read the file without starting or stopping another process.
                if (await waitForSession(modules, true, pid) !== "released") { return; }
                pid = null;
            }
            if (AIBrollHelper.isConnected()) { return; }
            var config = launcherConfig(modules);
            config.codexPath = await window.AIBrollDesktopCli.resolve(modules, config.codexPath);
            var journal = window.AIBrollDiagnostics;
            var launchId = journal && journal.operationId();
            if (journal) journal.write("helper_start", "started", { operationId: launchId });
            var child = modules.childProcess.spawn(config.nodePath, [config.helperScriptPath], {
                cwd: modules.path.dirname(config.helperScriptPath),
                env: childEnvironment(modules, config),
                windowsHide: true,
                detached: true,
                stdio: "ignore",
                shell: false
            });
            var spawnFailure = null;
            child.on("error", function (error) {
                spawnFailure = error;
                if (journal) journal.write("helper_start", "error", { operationId: launchId, code: error.code || "HELPER_EXIT" });
            });
            if (journal) child.on("exit", function (code) {
                journal.write("helper_start", code === 0 ? "completed" : "error",
                    { operationId: launchId, code: code === 0 ? undefined : "HELPER_EXIT", exitCode: code });
            });
            child.unref();
            await delay(100);
            if (spawnFailure) { throw spawnFailure; }
            // Another panel may have won the launch race. Accept its authenticated
            // session too; our child's PID or exit code does not prove availability.
            // Discover the actual socket owner, including a concurrent launch
            // by another panel. Its PID is public; credentials remain in files.
            try { pid = discoveryPid(await AIBrollHelper.requestJson("/health", { anonymous: true, timeout: 1500 })); }
            catch (_) { /* The startup wait below also handles late publication. */ }
            await waitForSession(modules, false, pid);
        } catch (error) {
            nextAutomaticAttempt = waitingForOwner ? 0 : Date.now() + 10000;
            connection(formatError(error), false);
            providerStatus("Helper: ошибка подключения · Magnific: ожидает", "error");
            reportError(formatError(error), "connectionTitle", error.code);
        } finally {
            if (AIBrollHelper.isConnected()) { nextAutomaticAttempt = 0; clearError("connection"); }
            starting = false;
            el("autoConnectButton").disabled = false;
        }
    }
    async function saveKey() {
        if (keySaving || !AIBrollHelper.isConnected()) { return; }
        var input = el("magnificApiKey");
        var apiKey = input.value.trim();
        if (!apiKey || apiKey.length > 512 || /[\x00-\x1f\x7f]/.test(apiKey)) {
            connection("Проверьте ключ Magnific: поле должно быть заполнено и не содержать управляющих символов.", true);
            reportError("Проверьте ключ Magnific: поле должно быть заполнено и не содержать управляющих символов.", "connectionTitle");
            return;
        }
        keySaving = true;
        el("saveMagnificKeyButton").disabled = true;
        providerStatus("Helper: подключён · Magnific: сохраняем ключ…", "attention");
        try {
            await AIBrollHelper.requestJson("/settings/magnific-key", {
                method: "POST", body: { apiKey: apiKey }, timeout: 15000
            });
            showKeyState(true);
            connection("Подключено · ключ Magnific сохранён", true);
            clearError("connection");
        } catch (error) {
            connection("Не удалось сохранить ключ: " + formatError(error), true);
            providerStatus("Helper: подключён · Magnific: сохранение ключа не подтверждено", "error");
            reportError("Не удалось сохранить ключ: " + formatError(error), "connectionTitle", error.code);
        } finally {
            input.value = "";
            apiKey = "";
            keySaving = false;
            el("saveMagnificKeyButton").disabled = !AIBrollHelper.isConnected();
        }
    }
    function updateProgress(detail) {
        detail = detail || {};
        lastProgress = detail;
        var current = Number(detail.current) || 0;
        var total = Number(detail.total) || 0;
        var verified = Number(detail.verified) || 0;
        var phase = String(detail.phase || "idle");
        var phaseLabels = { downloading: "Скачивание", applying: "Вставка в AE",
            verifying: "Проверка в AE", searching: "Поиск видео", planning: "Создание плана",
            web_preparing: "Подготовка веб-сцены · дождитесь результата",
            image_preparing: "Подготовка изображения · дождитесь результата",
            material_alternative: "Подбор другого типа материала · дождитесь результата" };
        var completionLabels = { searching: "Поиск видео завершён", web_preparing: "Веб-сцена подготовлена",
            image_preparing: "Подготовка изображений завершена", planning: "Монтажный план готов",
            material_alternative: "Подбор материала завершён", materials: "Материалы подготовлены" };
        var batchCompleted = detail.completedPhase === "applying";
        var completedLabel = completionLabels[detail.completedPhase] || "";
        var downloadPercent = detail.downloadPercent;
        var knownDownload = phase === "downloading" && Number.isFinite(downloadPercent) && downloadPercent >= 0 && downloadPercent <= 100;
        var track = el("topBarProgressTrack");
        if (track) {
            track.hidden = !phaseLabels[phase] && !batchCompleted && !completedLabel;
            track.setAttribute("aria-label", phaseLabels[phase] || completedLabel || "Работа завершена");
            if (phaseLabels[phase] && total > 1) {
                // Across a batch the bar counts finished cards. The label can
                // separately show the exact byte progress of the current file.
                track.setAttribute("value", String(100 * Math.max(0, Math.min(total, current - 1)) / total));
            } else if (knownDownload) { track.setAttribute("value", String(downloadPercent)); }
            else if (phaseLabels[phase]) { track.removeAttribute("value"); }
            else { track.setAttribute("value", track.hidden ? "0" : "100"); }
        }
        if (showTopError()) { return; }
        var target = el("topBarProgress");
        target.setAttribute("aria-disabled", "true");
        target.removeAttribute("aria-label");
        target.title = "";
        if (phaseLabels[phase]) {
            var percentLabel = knownDownload ? " · файл: " + Math.floor(downloadPercent) + "%" : "";
            target.textContent = phaseLabels[phase] + (total ? " · " + current + " из " + total : "") +
                percentLabel + (verified ? " · проверено: " + verified : "");
            target.className = "quickbar-progress active";
        } else if (Number(detail.uncertain) > 0) {
            target.textContent = "Требуется проверка результата" + (verified ? " · вставлено: " + verified : "");
            target.className = "quickbar-progress error";
        } else if (phase === "error") {
            target.textContent = Number(detail.failed) ? "Ошибок загрузки или вставки: " + Number(detail.failed) :
                "Операция остановлена · подробности ниже";
            if (verified) { target.textContent += " · вставлено: " + verified; }
            target.className = "quickbar-progress error";
        } else if (completedLabel) {
            target.textContent = completedLabel;
            target.className = "quickbar-progress";
        } else if (phase === "completed" || verified) {
            target.textContent = "По последней проверке AE вставлено: " + verified +
                (Number(detail.failed) ? " · ошибок: " + Number(detail.failed) : "");
            target.title = "Сохранённый результат. После ручных изменений или открытия проекта нажмите «Проверить сцену» / «Проверить слой» в карточке.";
            target.className = "quickbar-progress";
        } else {
            target.textContent = "Загрузки не запущены";
            target.className = "quickbar-progress";
        }
    }
    async function checkCodexConnection() {
        if (codexChecking) { return; }
        codexChecking = true;
        var button = el("checkCodexConnection"), status = el("codexConnectionStatus");
        button.disabled = true;
        status.textContent = "Проверяем Codex, вход ChatGPT и ограничения запуска…";
        try {
            var result = await AIBrollHelper.requestJson("/codex/diagnostics", { timeout: 120000 });
            var diagnostic = result && result.diagnostic;
            if (!diagnostic) { throw new Error("Помощник не вернул результат проверки Codex."); }
            var version = diagnostic.version ? String(diagnostic.version).slice(0, 100) + ". " : "";
            if (diagnostic.backend === "wsl2") { version = "Codex через WSL2. " + version; }
            var auth = diagnostic.authMode === "chatgpt" ? "Вход ChatGPT подтверждён. " : "";
            var model = diagnostic.editingModelAvailable && diagnostic.editingModel === "gpt-6.3-astra" ? "GPT-6.3 Astra доступна. " : "";
            status.textContent = version + auth + model + (diagnostic.failure ? diagnostic.failure.message :
                "Безопасный запуск подтверждён. Можно создать монтажный план.");
            if (diagnostic.failure) { reportError(diagnostic.failure.message, "codexConnectionStatus", diagnostic.failure.code); }
            else { clearError("codexConnection"); }
        } catch (error) {
            status.textContent = formatError(error);
            reportError(status.textContent, "codexConnectionStatus", error.code);
        } finally {
            codexChecking = false;
            button.disabled = false;
        }
    }
    function start() {
        el("autoConnectButton").addEventListener("click", function () { nextAutomaticAttempt = 0; void autoConnect(); });
        el("saveMagnificKeyButton").addEventListener("click", function () { void saveKey(); });
        el("checkCodexConnection").addEventListener("click", function () { void checkCodexConnection(); });
        el("magnificApiKey").addEventListener("keydown", function (event) {
            if (event.key === "Enter") { event.preventDefault(); void saveKey(); }
        });
        el("topBarProgress").addEventListener("click", goToError);
        window.addEventListener("aibroll:connected", function () {
            waitingForOwner = null;
            el("checkCodexConnection").disabled = codexChecking;
            clearError("connection");
            providerStatus("Helper: подключён · Magnific: проверяем сохранённый ключ…", "attention");
            void AIBrollHelper.requestJson("/health", { timeout: 5000 }).then(function (health) {
                showKeyState(health.keyConfigured === true);
            }).catch(function () { showKeyState(null); });
        });
        window.addEventListener("aibroll:progress", function (event) { updateProgress(event.detail); });
        window.addEventListener("aibroll:disconnected", function () {
            el("checkCodexConnection").disabled = true;
            void watchConnection();
        });
        void autoConnect();
        if (typeof window.setInterval === "function") { window.setInterval(watchConnection, 5000); }
        window.addEventListener("focus", watchConnection);
        window.addEventListener("pageshow", watchConnection);
        document.addEventListener("visibilitychange", function () {
            if (!document.hidden) { nextAutomaticAttempt = 0; void watchConnection(); }
        });
    }
    document.addEventListener("DOMContentLoaded", start);
}());
