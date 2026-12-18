/* global window, document, fetch, AbortController */
(function () {
    "use strict";

    var HELPER = "http://127.0.0.1:49361";
    var token = "";
    var authenticated = false;
    var connecting = false;
    var connectionAttempt = 0;
    var needsWorker;

    // AE 24 can retain a stalled Node nextTick queue after CEP reload. Select
    // the transport before sending anything, including non-idempotent POSTs.
    function checkQueue(load) {
        if (!needsWorker) {
            needsWorker = new Promise(function (resolve) {
                var proc = load("process");
                if (typeof proc.nextTick !== "function") { resolve(false); return; }
                var timer = window.setTimeout(function () { resolve(true); }, 200);
                proc.nextTick(function () { window.clearTimeout(timer); resolve(false); });
            });
        }
        return needsWorker;
    }

    function timedOut() {
        var error = new Error("Timeout");
        error.name = "AbortError";
        return error;
    }

    function localResponse(status, body) {
        return { ok: status >= 200 && status < 300, status: status,
            json: function () { return Promise.resolve().then(function () { return JSON.parse(body); }); } };
    }

    function workerFetch(load, params, options) {
        return new Promise(function (resolve, reject) {
            var path = load("path");
            var dir = path.dirname(load("url").fileURLToPath(window.location.href));
            var worker = new (load("worker_threads").Worker)(path.join(dir, "js", "helper-http-worker.js"),
                { workerData: { params: params, body: options.body } });
            function abort() { reject(timedOut()); worker.terminate(); }
            function failed(code) {
                var error = new TypeError("Local Helper connection failed");
                error.refused = code === "ECONNREFUSED";
                reject(error);
            }
            options.signal.addEventListener("abort", abort);
            worker.once("message", function (reply) {
                if (reply.error) { failed(reply.error); return; }
                resolve(localResponse(reply.status, reply.body));
            });
            worker.once("error", function () { failed(); });
            worker.once("exit", function () {
                options.signal.removeEventListener("abort", abort);
                failed(); // No effect if the worker already delivered its reply.
            });
        });
    }

    // CEP's browser networking may retain an obsolete loopback response or use
    // a proxy. Node connects directly to the same fixed local Helper address.
    async function localFetch(url, options) {
        var load = window.cep_node && typeof window.cep_node.require === "function"
            ? function (name) { return window.cep_node.require(name); }
            : typeof window.require === "function" ? function (name) { return window.require(name); } : null;
        if (!load) { return fetch(url, options); }
        var params = { hostname: "127.0.0.1", port: 49361,
            path: url.slice(HELPER.length), method: options.method, headers: options.headers, agent: false };
        var isolated = await checkQueue(load);
        if (options.signal.aborted) { throw timedOut(); }
        if (isolated) { return workerFetch(load, params, options); }
        var http;
        try { http = load("http"); }
        catch (_) { return Promise.reject(apiError("CEP не смог открыть прямое локальное соединение. Перезапустите панель.", "LOCAL_TRANSPORT_UNAVAILABLE")); }
        return new Promise(function (resolve, reject) {
            // One options object avoids URL/options overload differences in
            // CEP's bundled Node. Never route authenticated traffic via CEF.
            var request = http.request(params, function (response) {
                var chunks = [], size = 0;
                response.on("data", function (chunk) {
                    size += chunk.length;
                    if (size > 16 * 1024 * 1024) { request.destroy(new Error("Ответ Helper слишком большой.")); return; }
                    chunks.push(chunk);
                });
                response.on("error", reject);
                response.on("end", function () {
                    var BufferType = load("buffer").Buffer;
                    var body = BufferType.concat(chunks).toString("utf8");
                    resolve(localResponse(response.statusCode, body));
                });
            });
            function abort() {
                var error = timedOut();
                reject(error);
                request.destroy(error);
            }
            options.signal.addEventListener("abort", abort);
            request.on("close", function () { options.signal.removeEventListener("abort", abort); });
            request.on("error", function (error) {
                if (error.name === "AbortError") { reject(error); return; }
                var failure = new TypeError("Local Helper connection failed");
                failure.refused = error.code === "ECONNREFUSED";
                reject(failure);
            });
            if (options.signal.aborted) { abort(); return; }
            request.end(options.body);
        });
    }

    function element(id) { return document.getElementById(id); }

    function setConnection(message, connected) {
        var indicator = element("connectionState");
        indicator.textContent = message;
        indicator.className = "connection-state" + (connected ? " connected" : "");
    }

    function apiError(message, code, status) {
        var error = new Error(message);
        error.code = code || "API_ERROR";
        error.status = status || 0;
        return error;
    }

    async function requestJson(route, options, candidateToken) {
        var finish=window.AIBrollActivity && window.AIBrollActivity.request(route,options);
        if(!finish)return trackedRequest(route,options,candidateToken);
        try{
            var reply=await trackedRequest(route,options,candidateToken);
            finish(true);return reply;
        }catch(error){finish(false);throw error;}
    }
    async function trackedRequest(route, options, candidateToken) {
        var diagnostics = window.AIBrollDiagnostics;
        var operation = diagnostics && diagnostics.classifyRequest(options && options.method || "GET", route);
        if (!operation) return sendJson(route, options, candidateToken);
        var id = diagnostics.operationId();
        var start = Date.now();
        diagnostics.write(operation, "started", { operationId: id });
        try {
            var result = await sendJson(route, options, candidateToken, id);
            var accepted = ["speech_start", "web_prepare", "photo_prepare"].indexOf(operation) >= 0 ||
                (operation === "stock_download" && result.accepted === true) ||
                (operation === "plan_create" && !result.reused);
            var restored = result.reused || (operation === "plan_restore" && result.plan);
            var outcome = accepted ? "accepted" : restored ? "restored" : "completed";
            diagnostics.write(operation, outcome, { operationId: id, durationMs: Date.now() - start });
            return result;
        } catch (error) {
            diagnostics.write(operation, error.code === "TIMEOUT" || error.code === "NETWORK_ERROR" ? "unknown" : "error",
                { operationId: id, durationMs: Date.now() - start, code: error.code || "OTHER_ERROR", httpStatus: error.status });
            throw error;
        }
    }

    async function sendJson(route, options, candidateToken, id) {
        options = options || {};
        var requestToken = candidateToken === undefined ? token : candidateToken;
        var requestAttempt = connectionAttempt;
        var headers = {};
        if (!options.anonymous) {
            if (!requestToken) { throw apiError("Подключение к Helper восстанавливается. Дождитесь статуса «Подключено».", "NO_TOKEN"); }
            headers["X-Broll-Token"] = requestToken;
        }
        if (options.body) { headers["Content-Type"] = "application/json"; }
        if (id) { headers["X-Broll-Operation"] = id; }
        var controller = new AbortController();
        var timer;
        function renew() {
            window.clearTimeout(timer);
            timer = window.setTimeout(function () { controller.abort(); }, options.timeout || 30000);
        }
        renew();
        if (options.monitor) options.monitor.renew = renew;
        try {
            var response = await localFetch(HELPER + route, {
                method: options.method || "GET",
                headers: headers,
                body: options.body ? JSON.stringify(options.body) : undefined,
                signal: controller.signal,
                cache: "no-store"
            });
            var data;
            try { data = await response.json(); }
            catch (_) { throw apiError("Локальный помощник вернул ответ не в формате JSON.", "BAD_RESPONSE", response.status); }
            if (!response.ok || !data || data.ok !== true) {
                var detail = data && data.error ? data.error : {};
                throw apiError(detail.message || "Ошибка локального помощника.", detail.code || "HTTP_ERROR", response.status);
            }
            return data;
        } catch (error) {
            if (!options.anonymous && candidateToken === undefined && requestToken === token &&
                    requestAttempt === connectionAttempt &&
                    ((error.status === 401 && error.code === "INVALID_TOKEN") || error instanceof TypeError)) {
                authenticated = false;
                if (window.AIBrollDiagnostics) window.AIBrollDiagnostics.write("helper_disconnect", "error", { code: error.code || "NETWORK_ERROR" });
                setConnection("Связь с Helper потеряна · восстанавливаем автоматически…", false);
                if (typeof window.dispatchEvent === "function" && typeof window.Event === "function") {
                    window.dispatchEvent(new window.Event("aibroll:disconnected"));
                }
            }
            if (error.name === "AbortError") {
                throw apiError("Время ожидания ответа истекло. Проверьте локальный помощник.", "TIMEOUT");
            }
            if (error instanceof TypeError) {
                var failure = apiError("Нет связи с локальным помощником. Панель восстановит подключение автоматически; текущая операция не повторяется.", "NETWORK_ERROR");
                failure.refused = error.refused === true;
                throw failure;
            }
            throw error;
        } finally {
            if (options.monitor) delete options.monitor.renew;
            window.clearTimeout(timer);
        }
    }

    // Speech and AI B-Roll share this authenticated local session. The token
    // stays in this module's memory and is never sent to ExtendScript.
    window.AIBrollHelper = {
        requestJson: requestJson,
        isConnected: function () { return authenticated; },
        connectToken: connectToken,
        refreshSession: refreshSession,
        setConnectionStatus: setConnection
    };

    function connected(health) {
        authenticated = true;
        if (window.AIBrollDiagnostics) window.AIBrollDiagnostics.write("helper_connect", "completed");
        setConnection(health.keyConfigured ? "Подключено" : "Подключено · нужен ключ Magnific", true);
        if (typeof window.dispatchEvent === "function" && typeof window.Event === "function") {
            window.dispatchEvent(new window.Event("aibroll:connected"));
        }
        return health;
    }

    // A newly published session file can race the heartbeat. Check only
    // health and keep the old session until the replacement authenticates.
    async function refreshSession(candidate) {
        if (!authenticated || !candidate || candidate === token) return false;
        var attempt = connectionAttempt, health;
        try { health = await requestJson("/health", {timeout:3000}, candidate); }
        catch (_) { return false; }
        if (!authenticated || attempt !== connectionAttempt) return false;
        connectionAttempt += 1;
        token = candidate;
        connected(health);
        return true;
    }
    async function connectToken(candidate) {
        if (!candidate) { throw apiError("Не найден временный код Helper.", "NO_TOKEN"); }
        var attempt = ++connectionAttempt;
        authenticated = false;
        token = String(candidate).trim();
        try {
            var health = await requestJson("/health", { timeout: 5000 }, token);
            if (attempt !== connectionAttempt) { throw apiError("Сеанс подключения уже сменился.", "SESSION_CHANGED"); }
            return connected(health);
        } catch (error) {
            if (attempt !== connectionAttempt) { throw error; }
            token = "";
            authenticated = false;
            setConnection(error && error.message ? error.message : "Не удалось подключиться", false);
            throw error;
        }
    }

    async function connect() {
        if (connecting) { return; }
        var entered = element("sessionCode").value.trim();
        if (!entered) {
            setConnection("Введите код помощника", false);
            return;
        }
        connecting = true;
        element("connectButton").disabled = true;
        setConnection("Проверяем связь…", false);
        try {
            await connectToken(entered);
            element("sessionCode").value = "";
        } catch (error) {
            // connectToken already cleared the failed session and displayed it.
            if (window.AIBrollTopBar) {
                window.AIBrollTopBar.reportError(error && error.message ? error.message : "Не удалось подключиться.", "connectionTitle");
            }
        } finally {
            connecting = false;
            element("connectButton").disabled = false;
        }
    }

    function start() {
        element("connectButton").addEventListener("click", connect);
        element("sessionCode").addEventListener("keydown", function (event) {
            if (event.key === "Enter") { connect(); }
        });
        requestJson("/health", { anonymous: true, timeout: 5000 }).then(function () {
            if (connectionAttempt || authenticated) { return; }
            setConnection("Помощник запущен · введите код", false);
        }).catch(function () {
            if (connectionAttempt || authenticated) { return; }
            setConnection("Подключаем локальный помощник…", false);
        });
    }

    document.addEventListener("DOMContentLoaded", start);
}());
