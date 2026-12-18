/* global window */
(function (global) {
    "use strict";

    var HOST_METHODS = {
        getSpeechLayers: true,
        getSelectedSpeechLayer: true,
        getSpeechWorkspaceContext: true,
        getSpeechSourceContext: true,
        getSpeechSpeedContext: true,
        fitAutoSpeech: true,
        getSpeechSpeedUndoContext: true,
        applySpeechSpeed: true,
        undoSpeechSpeed: true,
        captionInventory: true,
        chatLayouts: true,
        chatPosition: true,
        chatUndo: true,
        verifyChatCaptions: true,
        captionFonts: true,
        captionLetterStyle: true,
        captionBatch: true,
        motionContext: true,
        motionApply: true,
        motionInspect: true,
        motionReplace: true,
        motionUndo: true,
        motionFrames: true,
        motionAudit: true,
        motionRepair: true,
        motionFinishReview: true,
        referenceReconstruct: true,
        referenceFrame: true,
        motionStyleTestTarget: true,
        referenceFileDialog: true,
        getCodexContext: true,
        getBrollContext: true,
        readPriorBrollCommands: true,
        readPlannedVideo: true,
        applyPlannedVideo: true,
        readPlannedImage: true,
        applyPlannedImage: true,
        removePlannedBroll: true,
        applyWebScene: true,
        readWebScene: true,
        updateWebSceneMotion: true,
        extendPlannedVideo: true,
        seekBroll: true,
        chooseSpeechSaveFile: true
    };

    function quoteArgument(value) {
        // JSON strings are valid ExtendScript string literals. Escape line separators
        // as well because older ExtendScript parsers treat them as line endings.
        return JSON.stringify(String(value))
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029");
    }

    function hostError(message, code) {
        var error = new Error(message);
        error.code = code || "HOST_ERROR";
        return error;
    }

    var RETRY_EMPTY_READ = {
        getSpeechLayers: true, getSelectedSpeechLayer: true, getSpeechWorkspaceContext: true,
        getSpeechSourceContext: true, getBrollContext: true
    };

    var edit=null;
    function call(method, args, timeoutMs, retried) {
        if (!HOST_METHODS[method]) {
            return Promise.reject(hostError("Неизвестная команда After Effects.", "BAD_METHOD"));
        }
        if (!global.__adobe_cep__ || typeof global.__adobe_cep__.evalScript !== "function") {
            return Promise.reject(hostError("Панель не подключена к After Effects. Откройте её через Window → Extensions.", "NO_CEP"));
        }

        var values = args || [];
        var script = "$.aiBroll." + method + "(" + values.map(quoteArgument).join(",") + ")";
        var transaction=edit,group="";
        if(transaction && (/^(captionBatch|motionReplace|motionApply|motionRepair|motionUndo)$/.test(method) ||
            method==="chatLayouts" && !/^(inspect|audit)$/.test(values[3]) ||
            method==="chatPosition" && values[7])){
            group=transaction.prefix+"-"+(++transaction.index);
            script="$.aiBroll.chatGroup("+[transaction.comp,transaction.file,group].map(quoteArgument).join(",")+
                ",function(){return "+script+";})";
        }

        return new Promise(function (resolve, reject) {
            var finished = false;
            var timer = global.setTimeout(function () {
                if (!finished) {
                    finished = true;
                    if (global.AIBrollDiagnostics && method !== "getSpeechLayers" && method !== "getSelectedSpeechLayer" && method !== "getSpeechWorkspaceContext" &&
                            method !== "getSpeechSpeedContext" && method !== "getSpeechSpeedUndoContext") {
                        global.AIBrollDiagnostics.write("host_error", "unknown", { code: "HOST_TIMEOUT" });
                    }
                    reject(hostError("After Effects не ответил на команду. Проверьте активную композицию.", "HOST_TIMEOUT"));
                }
            }, timeoutMs || 30000);

            try {
                global.__adobe_cep__.evalScript(script, function (raw) {
                    if (finished) { return; }
                    finished = true;
                    global.clearTimeout(timer);
                    if (!raw || (typeof raw === "string" && !raw.trim())) {
                        if (!retried && RETRY_EMPTY_READ[method]) {
                            global.setTimeout(function () { call(method, args, timeoutMs, true).then(resolve, reject); }, 150);
                            return;
                        }
                        if (global.AIBrollDiagnostics) global.AIBrollDiagnostics.write("host_error", "unknown", { code: "HOST_EMPTY_RESPONSE" });
                        reject(hostError(RETRY_EMPTY_READ[method]
                            ? "After Effects не вернул данные композиции. Проверьте, что она открыта, и повторите чтение."
                            : "AE вернул пустой ответ CEP. Проверьте результат команды в композиции перед повтором.", "HOST_EMPTY_RESPONSE"));
                        return;
                    }
                    if (raw === "EvalScript error." || raw === "undefined") {
                        reject(hostError("After Effects не смог выполнить команду панели. Проверьте host.jsx и журнал CEP.", "EVAL_SCRIPT"));
                        return;
                    }
                    try {
                        var response = JSON.parse(raw);
                        if(group && response?.ok && typeof response.reply==="string"){
                            var inner=JSON.parse(response.reply);
                            if(response.changed || inner.changed>0)transaction.labels.push(group);
                            response=inner;
                        }
                        if (!response || response.ok !== true) {
                            var detail = response && response.error;
                            reject(hostError(
                                detail && detail.message ? detail.message : "Команда After Effects завершилась с ошибкой.",
                                detail && detail.code ? detail.code : "HOST_ERROR"
                            ));
                            return;
                        }
                        resolve(response);
                    } catch (error) {
                        reject(hostError("Непонятный ответ от After Effects: " + String(raw).slice(0, 120), "BAD_HOST_RESPONSE"));
                    }
                });
            } catch (error) {
                if (!finished) {
                    finished = true;
                    global.clearTimeout(timer);
                    reject(hostError("Не удалось обратиться к After Effects: " + error.message, "HOST_BRIDGE"));
                }
            }
        });
    }

    function webArguments(command) {
        var m = command.manifest;
        var h = m.highlight;
        var nativeMotion = m.nativeMotion && m.nativeMotion.version === "1.0" && m.nativeMotion.interpolation === "smoothstep";
        var keys = nativeMotion ? m.nativeMotion.keys : m.motionKeys;
        var args = [command.targetCompId, command.targetProjectFile, command.targetLayerId,
            command.expectedStateToken || "", m.asset.path, m.startFrame, m.endFrame,
            m.commandId, m.sceneId, m.asset.width, m.asset.height,
            m.placement.x, m.placement.y, m.placement.width, m.placement.height,
            keys.map(function (key) { return [key.frame, key.position[0], key.position[1], key.scale[0], key.scale[1]].join(","); }).join(";"),
            h ? h.style : "none", h ? h.frame : 0,
            h ? h.rects.map(function (r) { return [r.x, r.y, r.width, r.height].join(","); }).join(";") : "",
            h ? h.color.join(",") : "1,0.72,0.08", h ? h.strokeWidth : 2, h ? h.fillOpacity : 18];
        if (nativeMotion || (h && h.animation && h.animation.kind === "native_reveal")) {
            args.push(h && h.animation && h.animation.kind === "native_reveal" ? h.animation.durationFrames : 0);
            args.push(nativeMotion ? "smoothstep" : "linear");
        }
        return args;
    }

    async function speechCall(method,values,timeout,pin){
        var args=[];
        if(global.AIBrollSpeechLayer){
            try{args=await global.AIBrollSpeechLayer.args(method==="getSpeechSpeedContext" || pin);}
            catch(e){
                // Keep native undo available for an explicitly selected damaged speed pair.
                if((!e.missingChoice && e.code!=="NO_LAYER_SELECTED") || (method!=="getSpeechSpeedUndoContext" && method!=="undoSpeechSpeed"))throw e;
            }
        }
        return call(method,(values||[]).concat(args),timeout);
    }
    global.AIBrollCEP = {
        beginChatEdit:function(t){
            if(edit)throw Error("Дождитесь завершения текущей правки.");
            const bytes=window.crypto.getRandomValues(new Uint8Array(6));
            const prefix="BR-"+Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
            edit={prefix,index:0,labels:[],comp:t.compositionId,file:t.projectFile};
            return edit.labels;
        },
        endChatEdit:function(){edit=null;},
        undoChatEdit:function(t,label,single){return call("chatUndo",[t.compositionId,t.projectFile,label,single?1:0],120000);},
        getSpeechLayers: function(){return call("getSpeechLayers",[]);},
        available: function () {
            return !!(global.__adobe_cep__ && typeof global.__adobe_cep__.evalScript === "function");
        },
        getSelectedSpeechLayer: function (pin) { return speechCall("getSelectedSpeechLayer", [], undefined, pin===true); },
        fitAutoSpeech: function (stamp) { return speechCall("fitAutoSpeech",[stamp]); },
        getSpeechSpeedContext: function () { return speechCall("getSpeechSpeedContext", []); },
        getSpeechSpeedUndoContext: function () { return speechCall("getSpeechSpeedUndoContext", []); },
        applySpeechSpeed: function (stamp, take) {
            return speechCall("applySpeechSpeed", [stamp, take.rate, take.path, take.id, take.duration], 60000);
        },
        undoSpeechSpeed: function (stamp) { return speechCall("undoSpeechSpeed", [stamp], 60000); },
        getSpeechWorkspaceContext: function () { return call("getSpeechWorkspaceContext", []); },
        getSpeechSourceContext: function (compId, projectFile, layerId) {
            return call("getSpeechSourceContext", [compId, projectFile, layerId]);
        },
        captionInventory: function () { return call("captionInventory", []); },
        chatLayouts: function (c, speaker, mode, selection, token) {
            return call("chatLayouts",[c.compId,c.projectFile,speaker,mode,selection||"all",token||""],180000);
        },
        chatPosition: function(c,speaker,scope,y,layoutToken,setToken,expected){
            return call("chatPosition",[c.compId,c.projectFile,speaker,scope,y,layoutToken||"",setToken,expected||""],120000);
        },
        verifyChatCaptions: function (c,s,spec) {
            return call("verifyChatCaptions",[c.compId,c.projectFile,s.Font,s.Box?s.Background:"",s.Roundness,
                spec?.selected?1:0,spec?.decorate===false?0:1],90000);
        },
        motionContext: function (options) { return call("motionContext", options ? [JSON.stringify(options)] : []); },
        motionApply: function (payload) { return call("motionApply", [JSON.stringify(payload)], 180000); },
        motionInspect: function (payload) { return call("motionInspect", [JSON.stringify(payload)]); },
        motionReplace: function (payload) { return call("motionReplace", [JSON.stringify(payload)], 180000); },
        motionUndo: function (payload) { return call("motionUndo", [JSON.stringify(payload)], 120000); },
        motionFrames: function (payload) { return call("motionFrames", [JSON.stringify(payload)], 180000); },
        motionAudit: function (payload) { return call("motionAudit", [JSON.stringify(payload)], 120000); },
        motionRepair: function (payload) { return call("motionRepair", [JSON.stringify(payload)], 120000); },
        motionFinishReview: function (payload) { return call("motionFinishReview", [JSON.stringify(payload)]); },
        referenceFrame: function(payload) { return call("referenceFrame", [JSON.stringify(payload)], 30000); },
        referenceReconstruct: function (payload) { return call("referenceReconstruct", [JSON.stringify(payload)], 180000); },
        captionFonts: function () { return call("captionFonts", []); },
        captionLetterStyle: function () { return call("captionLetterStyle", []); },
        captionBatch: function (args) { return call("captionBatch", args, args && args[2]==="replace" ? 300000 : 90000); },
        getCodexContext: function () { return call("getCodexContext", []); },
        getBrollContext: function (targetCompId, targetProjectFile, targetLayerId, activeOnly) {
            return call("getBrollContext", [targetCompId, targetProjectFile, targetLayerId, activeOnly === true]);
        },
        readPriorBrollCommands: function (targetCompId, targetProjectFile, targetLayerId, commands) {
            // Separate escaped string arguments, never executable JSON/eval in JSX.
            if (!Array.isArray(commands) || !commands.length || commands.length > 100) {
                return Promise.reject(hostError("Некорректный список прежних команд.", "INVALID_PRIOR_COMMANDS"));
            }
            var ids = [], paths = [];
            for (var i = 0; i < commands.length; i += 1) {
                var command = commands[i];
                var file = command && command.type === "web_scene"
                    ? command.manifest && command.manifest.asset && command.manifest.asset.path
                    : command && command.path;
                if (!command || !/^[A-Za-z0-9_-]{8,80}$/.test(command.commandId || "") ||
                        typeof file !== "string" || /[\x00-\x1f\x7f]/.test(file)) {
                    return Promise.reject(hostError("Некорректная прежняя команда вставки.", "INVALID_PRIOR_COMMANDS"));
                }
                ids.push(command.commandId); paths.push(file);
            }
            return call("readPriorBrollCommands", [targetCompId, targetProjectFile, targetLayerId,
                ids.join("\n"), paths.join("\n")], 60000);
        },
        readPlannedVideo: function (command) {
            return call("readPlannedVideo", [
                command.targetCompId, command.targetProjectFile, command.targetLayerId,
                command.path, command.startFrame, command.endFrame, command.commandId
            ]);
        },
        removePlannedBroll: function (command) {
            return call('removePlannedBroll', [command.targetCompId, command.targetProjectFile, command.targetLayerId,
                command.expectedStateToken, command.commandId, command.removeLayerId, command.removeSourceItemId,
                command.type || 'video', command.path || command.manifest && command.manifest.asset.path || '', command.removalId], 60000);
        },
        applyPlannedVideo: function (command) {
            return call("applyPlannedVideo", [
                command.targetCompId, command.targetProjectFile, command.targetLayerId,
                command.expectedStateToken, command.path,
                command.startFrame, command.endFrame, command.commandId,
                command.focusX === undefined ? 0.5 : command.focusX,
                command.focusY === undefined ? 0.5 : command.focusY
            ].concat(command.split===true ? ["split"] : []), 120000);
        },
        applyWebScene: function (command) { return call("applyWebScene", webArguments(command).concat(command.split===true ? ["split"] : command.expand===true ? ["expand"] : []), 120000); },
        readPlannedImage: function (command) {
            return call("readPlannedImage", [command.targetCompId, command.targetProjectFile,
                command.targetLayerId, command.path, command.startFrame, command.endFrame,
                command.commandId, command.expectedWidth === undefined ? 1080 : command.expectedWidth,
                command.expectedHeight === undefined ? 1920 : command.expectedHeight]);
        },
        applyPlannedImage: function (command) {
            return call("applyPlannedImage", [command.targetCompId, command.targetProjectFile,
                command.targetLayerId, command.expectedStateToken, command.path,
                command.startFrame, command.endFrame, command.commandId,
                command.expectedWidth === undefined ? 1080 : command.expectedWidth,
                command.expectedHeight === undefined ? 1920 : command.expectedHeight].concat(command.split===true ? ["split"] : []), 120000);
        },
        readWebScene: function (command) { return call("readWebScene", webArguments(command), 60000); },
        updateWebSceneMotion: function (previousCommand, nextCommand) {
            var previous = webArguments(previousCommand), next = webArguments(nextCommand);
            if (previous.length !== next.length) {
                if (previous.length === 22) previous.push(0, "linear");
                if (next.length === 22) next.push(0, "linear");
            }
            return call("updateWebSceneMotion", previous.concat(next), 120000);
        },
        extendPlannedVideo: function (command) {
            return call("extendPlannedVideo", [
                command.targetCompId, command.targetProjectFile, command.targetLayerId,
                command.expectedStateToken, command.path, command.startFrame,
                command.oldEndFrame, command.newEndFrame, command.commandId,
                command.nextPath, command.nextStartFrame, command.nextEndFrame,
                command.nextCommandId
            ], 30000);
        },
        seekBroll: function (targetCompId, targetProjectFile, frame) {
            return call("seekBroll", [targetCompId, targetProjectFile, frame]);
        },
        chooseSpeechSaveFile: function () { return call("chooseSpeechSaveFile", []); },
        referenceFileDialog: function (kind) { return call("referenceFileDialog", [kind], 600000); },
        motionStyleTestTarget: function (payload) { return call("motionStyleTestTarget", [JSON.stringify(payload)]); },
        openExternal: function (url) {
            if (global.cep && global.cep.util && typeof global.cep.util.openURLInDefaultBrowser === "function") {
                global.cep.util.openURLInDefaultBrowser(url);
            } else {
                global.open(url, "_blank");
            }
        }
    };
}(window));
