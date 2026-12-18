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
        var blocked = !AIBrollHelper.isConnected() || (window.AIBrollSpeechLayer && (!window.AIBrollSpeechLayer.ready() || window.AIBrollSpeechLayer.audioOnly()));
        el("Rate").disabled = busy;
        el("Preview").disabled = busy || !!blocked;
        el("Apply").disabled = busy || !!blocked || !take;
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
                composition: selected.composition, layer: selected.layer, rate: rate, fitSpeech:selected.canFitSpeech===true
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

    async function readyTake(rate,selected,check) {
        if(!take || take.stamp!==selected.speedStamp || take.rate!==rate || take.expires<=Date.now()){
            el("Rate").value=String(rate);
            await prepare();
        }
        check();
        if(!take)throw Error(el("Status").textContent);
        if(take.stamp!==selected.speedStamp || take.rate!==rate)throw Error("Изменился слой или скорость. Повторите прослушивание.");
    }
    window.AIBrollSpeedPreview={
        listen:async function(rate,check){
            if(busy)throw Error("Идёт подготовка звука.");
            var selected=await context();
            check();
            await readyTake(rate,selected,check);
            var audio=el("Audio");
            audio.currentTime=0;
            try{await audio.play();return true;}catch(_){return false;}
        },
        clear:function(){
            closePreview();
            if(!busy){undoTarget=null;updateControls();status("Подготовьте прослушивание для выбранного слоя.");}
        },
        pause:function(){el("Audio").pause();},
        busy:function(){return busy;}
    };
    window.AIBrollAutoSpeed = async function (rate, target, check) {
        if (busy) throw Error("Идёт подготовка звука.");
        var selected = await AIBrollCEP.getSpeechSpeedContext();
        target(selected);
        if (selected.layer.alignedAudioPath) return;
        if (rate === 1) {
            if (selected.canFitSpeech) {
                check();
                target(await AIBrollCEP.fitAutoSpeech(selected.speedStamp));
            } else if (selected.layer.outPoint > selected.composition.durationSeconds + 0.0001) {
                throw Error("Конец слоя с речью за границей композиции. Увеличьте её длительность до синхронизации.");
            }
            return;
        }
        if (selected.speedBlocked) throw Error(selected.speedBlocked);
        await readyTake(rate,selected,check);
        if (!await apply(check)) throw Error(el("Status").textContent);
        check();
        var after=await AIBrollCEP.getSpeechSpeedContext();
        target(after);
        if(after.canFitSpeech)target(await AIBrollCEP.fitAutoSpeech(after.speedStamp));
    };

    async function apply(check) {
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
            if (typeof check === "function") check();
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
        return applied;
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
        window.addEventListener("aibroll:source", updateControls);
        window.addEventListener("aibroll:connected", updateControls);
        window.addEventListener("aibroll:disconnected", updateControls);
        updateControls();
        window.addEventListener("focus", checkPreview);
        void checkPreview();
        window.setInterval(checkPreview, 2000);
    });
}());
