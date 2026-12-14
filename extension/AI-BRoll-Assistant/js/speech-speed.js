/* global AIBrollCEP, AIBrollHelper, AIBrollSpeech */
(function () {
    "use strict";

    var take = null;
    var undoTarget = null;
    var busy = false;
    var checking = false;
    var lifetime = 30 * 60 * 1000;
    function el(id) { return document.getElementById("speechSpeed" + id); }
    function request(action, method, body, timeout) {
        return AIBrollHelper.requestJson("/speech/speed/" + action, { method: method, body: body, timeout: timeout });
    }

    function status(message, kind) {
        var node = el("Status");
        node.textContent = message;
        node.className = kind ? "status " + kind : "hint";
    }

    function updateControls() {
        el("Rate").disabled = busy;
        el("Preview").disabled = busy;
        el("Apply").disabled = busy || !take;
        el("Undo").disabled = busy || !undoTarget;
        el("Undo").title = undoTarget ? undoTarget.blocked || undoTarget.layerName : "";
    }

    function discard(id) {
        void request("preview", "DELETE", { id: id }, 5000).catch(function () {});
    }

    function closePreview() {
        if (!take) { return; }
        var audio = el("Audio"), old = take;
        take = null;
        audio.hidden = true;
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        discard(old.id);
        updateControls();
    }

    async function context() {
        var selected = await AIBrollCEP.getSpeechSpeedContext();
        if (selected.speedBlocked) { throw new Error(selected.speedBlocked); }
        return selected;
    }

    async function prepare() {
        if (busy) { return; }
        var input = el("Rate"), rate = Number(input.value);
        if (!input.value || !input.validity.valid || rate < 1 || rate > 2) {
            status("Введите скорость от 1× до 2× с шагом 0,01.", "error");
            return;
        }
        closePreview();
        busy = true;
        updateControls();
        var result;
        try {
            if (!AIBrollHelper.isConnected()) { throw new Error("Подключите локальный Helper."); }
            var selected = await context();
            status("Готовим звук для «" + selected.layer.name + "»…", "loading");
            result = await request("prepare", "POST", {
                composition: selected.composition, layer: selected.layer, rate: rate
            }, 21 * 60 * 1000);
            var current = await context();
            if (selected.speedStamp !== current.speedStamp) {
                throw new Error("Выбранный слой или его тайминг изменился. Подготовьте прослушивание заново.");
            }
            if (!/^[A-Za-z0-9_-]{32}$/.test(result.id)) { throw new Error("Helper не вернул ссылку для прослушивания."); }
            take = { id: result.id, rate: rate, duration: result.duration, stamp: selected.speedStamp, expires: Date.now() + lifetime };
            var audio = el("Audio");
            audio.src = "http://127.0.0.1:49361/speech/speed/listen/" + result.id;
            audio.hidden = false;
            status("«" + selected.layer.name + "» · " + rate.toLocaleString("ru") + "× · "
                + result.duration.toLocaleString("ru", { maximumFractionDigits: 2 }) + " с. Нажмите Play для прослушивания.");
        } catch (error) {
            if (result && result.id) { discard(result.id); }
            status(error.code === "NOT_FOUND" ? "Перезапустите Helper с обновлённой версией плагина." : error.message, "error");
        } finally {
            busy = false;
            updateControls();
        }
    }

    async function apply() {
        if (busy || !take) { return; }
        if (!AIBrollSpeech.beginTimelineChange()) {
            status("Дождитесь окончания операции с речью, затем повторите применение.", "warning");
            return;
        }
        var selectedTake = take, applied;
        busy = true;
        updateControls();
        el("Audio").pause();
        status("Сохраняем WAV в проект и меняем скорость слоя…", "loading");
        try {
            var selected = await context();
            if (selected.speedStamp !== selectedTake.stamp) {
                closePreview();
                throw new Error("Выбор или тайминг слоя изменился. Подготовьте прослушивание заново.");
            }
            var asset = await request("publish", "POST", { id: selectedTake.id }, 120000);
            applied = await AIBrollCEP.applySpeechSpeed(selectedTake.stamp, {
                id: selectedTake.id, rate: selectedTake.rate, duration: asset.duration, path: asset.path
            });
            closePreview();
            status("Видео и голос ускорены. Теперь синхронизируйте речь, затем создайте субтитры.", "success");
        } catch (error) {
            if (["SPEED_PREVIEW_EXPIRED", "SPEED_SOURCE_CHANGED", "SPEED_LAYER_CHANGED"].indexOf(error.code) >= 0) { closePreview(); }
            status(error.message, "error");
        } finally {
            busy = false;
            updateControls();
            AIBrollSpeech.endTimelineChange(applied);
            void checkPreview();
        }
    }

    async function undo() {
        if (busy || !undoTarget) { return; }
        if (undoTarget.blocked) { status(undoTarget.blocked, "warning"); return; }
        if (!AIBrollSpeech.beginTimelineChange()) {
            status("Дождитесь окончания операции с речью, затем повторите отмену.", "warning");
            return;
        }
        var target = undoTarget, restored;
        closePreview();
        busy = true;
        updateControls();
        try {
            restored = await AIBrollCEP.undoSpeechSpeed(target.stamp);
            undoTarget = null;
            status(restored.legacy ? "Восстановлены видимый участок на скорости 1× и исходный звук." :
                "Исходные скорость, границы видео и звук восстановлены.", "success");
        } catch (error) {
            status(error.message, "error");
        } finally {
            busy = false;
            updateControls();
            AIBrollSpeech.endTimelineChange(restored);
            void checkPreview();
        }
    }

    async function checkPreview() {
        if (busy || checking || document.hidden) { return; }
        var current = take;
        checking = true;
        try {
            try {
                var state = await AIBrollCEP.getSpeechSpeedUndoContext();
                if (!busy) { undoTarget = state.undo; updateControls(); }
            } catch (_) {
                if (!busy) { undoTarget = null; updateControls(); }
            }
            if (current && !busy && (Date.now() >= current.expires || (await context()).speedStamp !== current.stamp)) {
                throw new Error("Выбор слоя изменился или предпросмотр истёк. Подготовьте прослушивание заново.");
            }
        } catch (error) {
            if (take === current && !busy && error.code !== "HOST_TIMEOUT") {
                closePreview();
                status(error.message, "warning");
            }
        } finally { checking = false; }
    }

    document.addEventListener("DOMContentLoaded", function () {
        el("Preview").addEventListener("click", prepare);
        el("Apply").addEventListener("click", apply);
        el("Undo").addEventListener("click", undo);
        el("Rate").addEventListener("input", function () {
            if (take) {
                closePreview();
                status("Подготовьте прослушивание для новой скорости.");
            }
        });
        el("Audio").addEventListener("error", function () {
            if (take) {
                closePreview();
                status("Не удалось проиграть WAV. Подготовьте прослушивание заново.", "error");
            }
        });
        window.addEventListener("focus", checkPreview);
        void checkPreview();
        window.setInterval(checkPreview, 2000);
    });
}());
