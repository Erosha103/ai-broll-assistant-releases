/*
 * AI B-Roll Assistant CEP host bridge.
 * Each public method returns a JSON string for CSInterface.evalScript().
 * This file is intentionally self-contained and uses ExtendScript-compatible ES3.
 */
(function () {
    if (!$.aiBroll) {
        $.aiBroll = {};
    }

    function quoteJSON(value) {
        var source = String(value);
        var result = '"';
        var character;
        var code;
        var hex;
        for (var i = 0; i < source.length; i++) {
            character = source.charAt(i);
            code = source.charCodeAt(i);
            if (character === '"') {
                result += '\\"';
            } else if (character === "\\") {
                result += "\\\\";
            } else if (character === "\b") {
                result += "\\b";
            } else if (character === "\f") {
                result += "\\f";
            } else if (character === "\n") {
                result += "\\n";
            } else if (character === "\r") {
                result += "\\r";
            } else if (character === "\t") {
                result += "\\t";
            } else if (code < 32 || code === 0x2028 || code === 0x2029) {
                hex = code.toString(16);
                while (hex.length < 4) {
                    hex = "0" + hex;
                }
                result += "\\u" + hex;
            } else {
                result += character;
            }
        }
        return result + '"';
    }

    function toJSON(value) {
        var kind = typeof value;
        var parts = [];
        var key;
        var i;
        if (value === null || kind === "undefined") {
            return "null";
        }
        if (kind === "string") {
            return quoteJSON(value);
        }
        if (kind === "number") {
            return isFinite(value) ? String(value) : "null";
        }
        if (kind === "boolean") {
            return value ? "true" : "false";
        }
        if (value instanceof Array) {
            for (i = 0; i < value.length; i++) {
                parts.push(toJSON(value[i]));
            }
            return "[" + parts.join(",") + "]";
        }
        for (key in value) {
            if (value.hasOwnProperty(key)) {
                parts.push(quoteJSON(key) + ":" + toJSON(value[key]));
            }
        }
        return "{" + parts.join(",") + "}";
    }

    function fail(code, message) {
        throw { code: code, message: message };
    }

    function messageOf(error) {
        return error && error.message ? String(error.message) : String(error);
    }

    function respond(action) {
        try {
            return toJSON(action());
        } catch (error) {
            return toJSON({
                ok: false,
                error: {
                    code: error && error.code ? String(error.code) : "AE_ERROR",
                    message: messageOf(error)
                }
            });
        }
    }

    function positiveFinite(value) {
        return typeof value === "number" && isFinite(value) && value > 0;
    }

    function activeComp() {
        if (!app.project) {
            fail("NO_PROJECT", "Сначала откройте проект After Effects.");
        }
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) {
            fail("NO_COMPOSITION", "Откройте и выберите композицию After Effects.");
        }
        if (!positiveFinite(comp.duration) || !positiveFinite(comp.width) ||
                !positiveFinite(comp.height) || !positiveFinite(comp.pixelAspect) ||
                !positiveFinite(comp.frameDuration)) {
            fail("INVALID_COMPOSITION", "У активной композиции некорректные размеры, длительность или частота кадров.");
        }
        return comp;
    }

    function firstFrameAtOrAfter(timeSeconds, frameDuration) {
        // The tolerance compensates for frameDuration's floating-point reciprocal.
        var frameNumber = Math.ceil(timeSeconds / frameDuration - 0.0000001);
        return Math.max(0, frameNumber) * frameDuration;
    }

    function hasVisibleFrame(comp, startSeconds, endSeconds) {
        var epsilon = comp.frameDuration * 0.0000001;
        var frameTime = firstFrameAtOrAfter(startSeconds, comp.frameDuration);
        return frameTime < endSeconds - epsilon;
    }

    function videoFile(path) {
        if (typeof path !== "string" || path === "") {
            fail("INVALID_FILE", "Не указан путь к видеофайлу MP4, MOV или M4V.");
        }
        var file = new File(path);
        if (!file.exists || !/\.(mp4|mov|m4v)$/i.test(file.name)) {
            fail("INVALID_FILE", "Видеофайл не найден или его расширение не .mp4, .mov или .m4v.");
        }
        if (file.length <= 0) {
            fail("INVALID_FILE", "Выбранный видеофайл пуст.");
        }
        return file;
    }

    function validateFootage(footage) {
        if (!(footage instanceof FootageItem) || footage.footageMissing ||
                !footage.hasVideo || !positiveFinite(footage.duration) ||
                !positiveFinite(footage.width) || !positiveFinite(footage.height) ||
                !positiveFinite(footage.pixelAspect)) {
            fail("INVALID_FOOTAGE", "After Effects не распознал файл как видео с корректными размерами и длительностью.");
        }
    }

    function cropFocus(value) {
        if (value === undefined) { return 0.5; }
        var focus = Number(value);
        if (!isFinite(focus) || focus < 0 || focus > 1) {
            fail("INVALID_CROP_FOCUS", "Положение кадрирования должно быть от 0 до 1.");
        }
        return focus;
    }

    function fitCover(layer, footage, comp, focusX, focusY) {
        var scale = 100 * Math.max(
            comp.width * comp.pixelAspect / (footage.width * footage.pixelAspect),
            comp.height / footage.height
        );
        if (!positiveFinite(scale)) {
            fail("INVALID_SCALE", "Не удалось вычислить масштаб видео.");
        }
        var transform = layer.property("ADBE Transform Group");
        var anchor = transform && transform.property("ADBE Anchor Point");
        var position = transform && transform.property("ADBE Position");
        var scaleProperty = transform && transform.property("ADBE Scale");
        if (!anchor || !position || !scaleProperty) {
            fail("INVALID_TRANSFORM", "У нового слоя отсутствуют свойства Transform.");
        }
        anchor.setValue([footage.width / 2, footage.height / 2]);
        // Position is in composition pixels; account for both pixel aspect ratios.
        var renderedWidth = footage.width * footage.pixelAspect * scale / 100 / comp.pixelAspect;
        var renderedHeight = footage.height * scale / 100;
        // focus=0 shows the left/top edge, focus=1 the right/bottom edge.
        // This matches the FFmpeg source-frame preview's crop offset.
        var x = renderedWidth / 2 - (renderedWidth - comp.width) * focusX;
        var y = renderedHeight / 2 - (renderedHeight - comp.height) * focusY;
        x = Math.max(comp.width - renderedWidth / 2, Math.min(renderedWidth / 2, x));
        y = Math.max(comp.height - renderedHeight / 2, Math.min(renderedHeight / 2, y));
        position.setValue([x, y]);
        scaleProperty.setValue([scale, scale]);
        return { position: [x, y], scale: [scale, scale] };
    }

    function removeNewObjects(layer, footage, box) {
        var problems = [];
        var layerRemoved = layer === null;
        if (layer !== null) {
            try {
                layer.remove();
                layerRemoved = true;
            } catch (layerError) {
                problems.push("не удалось удалить новый слой: " + messageOf(layerError));
            }
        }
        if(box && layerRemoved){
            try{box.remove();}catch(e){problems.push("не удалось удалить раскладку 50/50");layerRemoved=false;}
        }
        if (footage !== null && layerRemoved) {
            try {
                footage.remove();
            } catch (footageError) {
                problems.push("не удалось удалить импортированный элемент: " + messageOf(footageError));
            }
        }
        return problems;
    }

    function compositionContext(comp) {
        var projectFile = app.project.file;
        return {
            ok: true,
            compName: comp.name,
            compId: comp.id,
            timeSeconds: comp.time,
            durationSeconds: comp.duration,
            width: comp.width,
            height: comp.height,
            frameRate: comp.frameRate,
            frameDuration: comp.frameDuration,
            pixelAspect: comp.pixelAspect,
            workAreaStart: comp.workAreaStart,
            workAreaDuration: comp.workAreaDuration,
            displayStartTime: comp.displayStartTime,
            displayStartFrame: comp.displayStartFrame,
            dropFrame: comp.dropFrame,
            projectFile: projectFile ? projectFile.fsName : null
        };
    }

    function closeSpeechTime(first, second) { return Math.abs(first - second) < 0.00025; }

    function speedAudioTag(audio) {
        return /^AI-BRoll\/SpeechSpeed\/([12])\/(\d+)\/(\d+)\/([A-Za-z0-9_-]{32})(?:\/(.+))?$/
            .exec(String(audio.comment || ""));
    }

    function nativeSpeechTiming(layer) {
        return { start: layer.startTime, from: layer.inPoint, to: layer.outPoint,
            stretch: layer.stretch, audible: layer.audioEnabled };
    }

    function readSpeedBaseline(raw) {
        var values = String(raw || "").split(",");
        if (values.length !== 5 || !/^[01]$/.test(values[4])) return null;
        for (var i = 0; i < 4; i++) {
            if (!/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(values[i]) || !isFinite(Number(values[i]))) return null;
        }
        if (Number(values[1]) >= Number(values[2]) || !positiveFinite(Number(values[3]))) return null;
        return { start: Number(values[0]), from: Number(values[1]), to: Number(values[2]),
            stretch: Number(values[3]), audible: values[4] === "1" };
    }

    function speechSpeedTagData(video, take, baseline) {
        return video.id + "/" + video.source.id + "/" + take + "/" +
            [baseline.start, baseline.from, baseline.to, baseline.stretch, baseline.audible ? 1 : 0].join(",");
    }

    var speedVideoPrefix = "AI-BRoll/SpeechSpeedVideo/2/";

    function speedVideoSnapshot(video) {
        var comment = String(video.comment || "");
        var end = comment.indexOf("\n");
        if (end < 0 || comment.indexOf(speedVideoPrefix) !== 0) return null;
        var line = comment.substring(0, end);
        var tag = /^(\d+)\/(\d+)\/([A-Za-z0-9_-]{32})\/(.+)$/.exec(line.substr(speedVideoPrefix.length));
        var baseline = tag && readSpeedBaseline(tag[4]);
        if (!baseline || Number(tag[1]) !== video.id || !video.source || Number(tag[2]) !== video.source.id) return null;
        return { baseline: baseline, comment: comment.substring(end + 1), line: line };
    }

    function speedPair(comp, video) {
        var pair = null;
        for (var i = 1; i <= comp.numLayers; i++) {
            var candidate = comp.layer(i);
            var tag = speedAudioTag(candidate);
            if (!tag || Number(tag[2]) !== video.id) continue;
            var baseline = tag[1] === "2" ? readSpeedBaseline(tag[5]) : null;
            if (pair || !(candidate instanceof AVLayer) || !video.source || Number(tag[3]) !== video.source.id ||
                    (tag[1] === "2" && !baseline) || (tag[1] === "1" && tag[5])) {
                fail("SPEED_PAIR_CHANGED", "Не удалось однозначно связать видео и дорожку ускоренной речи.");
            }
            pair = { audio: candidate, take: tag[4], baseline: baseline, managedRemap: tag[1] === "2" };
        }
        return pair;
    }

    function speedRemap(layer) {
        var remap = layer.timeRemapEnabled && layer.property("ADBE Time Remapping");
        if (!remap || remap.numKeys !== 2 || remap.expressionEnabled ||
                remap.keyOutInterpolationType(1) !== KeyframeInterpolationType.LINEAR ||
                remap.keyInInterpolationType(2) !== KeyframeInterpolationType.LINEAR) return null;
        return { from: remap.keyTime(1), to: remap.keyTime(2),
            sourceFrom: remap.keyValue(1), sourceTo: remap.keyValue(2) };
    }

    function checkedSpeedAudio(comp, video, pair) {
        var audio = pair.audio, item = audio.source;
        var file = item instanceof FootageItem ? item.file : null;
        var map = pair.managedRemap ? speedRemap(video) : null;
        if (!file || !file.exists || file.name !== "speech-speed-" + pair.take + ".wav" || !item.hasAudio ||
                item.hasVideo || item.useProxy || item.mainSource.loop !== 1 || audio.stretch !== 100 ||
                audio.timeRemapEnabled || !audio.audioEnabled || video.audioEnabled ||
                !closeSpeechTime(audio.inPoint, video.inPoint) || !closeSpeechTime(audio.startTime, video.inPoint) ||
                !closeSpeechTime(audio.outPoint, video.outPoint) ||
                !closeSpeechTime(item.duration, video.outPoint - video.inPoint) || audio.inPoint < 0 ||
                audio.outPoint > comp.duration + 0.00025 || (pair.managedRemap &&
                (!map || !closeSpeechTime(map.from, video.inPoint) || !closeSpeechTime(map.to, video.outPoint) ||
                 map.sourceFrom < -1e-6 || map.sourceTo > video.source.duration + 1e-6 || map.sourceTo <= map.sourceFrom))) {
            fail("SPEED_PAIR_CHANGED", "Видео или дорожка ускоренной речи изменены. Отмените ускорение и примените его заново.");
        }
        return map;
    }

    // Validate a file-backed speech layer without depending on timeline selection.
    // The existing selected-layer workflow and planned insertions use the same rules.
    function standaloneSpeechAudio(layer) {
        var src=layer.source;
        return src instanceof FootageItem && !src.hasVideo && src.hasAudio && src.file &&
            /\.(wav|mp3)$/i.test(src.file.name) && !speedAudioTag(layer);
    }
    function speechLayerDetails(comp, layer) {
            if (!(layer instanceof AVLayer) || !(layer.source instanceof FootageItem)) {
                fail("UNSUPPORTED_LAYER", "Выберите слой локального видео, WAV или MP3.");
            }
            var source = layer.source;
            if (source.footageMissing) {
                fail("SOURCE_MISSING", "Исходный файл выбранного слоя отсутствует. Восстановите связь с файлом в проекте After Effects.");
            }
            // FootageItem.file is documented to be null unless mainSource is a FileSource.
            // Checking this property avoids depending on ExtendScript's instanceof
            // behavior for host objects while still excluding solids and placeholders.
            var sourceFile = source.file;
            var audioOnly=standaloneSpeechAudio(layer);
            if (!sourceFile || !source.mainSource || (!audioOnly && (source.mainSource.isStill || !source.hasVideo)) ||
                    !positiveFinite(source.duration)) {
                fail("UNSUPPORTED_SOURCE", "Для анализа нужен слой MP4, MOV, M4V, WAV или MP3.");
            }
            if (!(sourceFile instanceof File) || !sourceFile.exists || sourceFile.length <= 0) {
                fail("SOURCE_MISSING", "Исходный файл выбранного слоя отсутствует или пуст.");
            }
            if (!audioOnly && !/\.(mp4|mov|m4v)$/i.test(sourceFile.name)) {
                fail("UNSUPPORTED_SOURCE", "Поддерживаются локальные файлы MP4, MOV, M4V, WAV и MP3.");
            }
            if (!source.hasAudio || !layer.hasAudio) {
                fail("NO_SOURCE_AUDIO", "В выбранном файле нет звуковой дорожки. Выберите слой с речью, WAV или MP3.");
            }
            var pair = speedPair(comp, layer);
            var map = pair ? checkedSpeedAudio(comp, layer, pair) : null;
            if (!pair && speedVideoSnapshot(layer)) {
                fail("SPEED_PAIR_CHANGED", "Дорожка ускоренной речи удалена. Отмените ускорение, чтобы вернуть исходный звук.");
            }
            if (!layer.audioEnabled && !pair) {
                fail("LAYER_AUDIO_DISABLED", "Звук выбранного слоя выключен в композиции. Выделите слой с активной речью.");
            }
            if (source.useProxy) {
                fail("UNSUPPORTED_PROXY", "Для выбранного исходника включён прокси. Отключите прокси перед синхронизацией, чтобы таймкоды соответствовали исходному файлу.");
            }
            if (source.mainSource.loop !== 1) {
                fail("UNSUPPORTED_LOOP", "Повторение исходного файла пока не поддерживается. Используйте слой без Loop.");
            }
            if (layer.timeRemapEnabled && !map) {
                fail("UNSUPPORTED_TIME_REMAP", "На слое включён Time Remapping. Для точных таймкодов проанализируйте линейный рендер этого участка со звуком как обычный видеослой.");
            }
            if (typeof layer.stretch !== "number" || !isFinite(layer.stretch) || layer.stretch <= 0) {
                fail("UNSUPPORTED_STRETCH", "Обратное или некорректное воспроизведение слоя пока не поддерживается.");
            }
            if (!audioOnly && typeof source.mainSource.conformFrameRate === "number" &&
                    source.mainSource.conformFrameRate > 0 &&
                    Math.abs(source.mainSource.conformFrameRate - source.mainSource.nativeFrameRate) > 0.001) {
                fail("UNSUPPORTED_FRAME_INTERPRETATION", "Частота кадров исходника изменена через Interpret Footage. Для точных таймкодов используйте исходник без такого изменения.");
            }

            var visibleStart = Math.max(0, layer.inPoint);
            var visibleEnd = Math.min(comp.duration, layer.outPoint);
            if (!(visibleEnd > visibleStart)) {
                fail("LAYER_OUTSIDE_COMPOSITION", "Выбранный слой не содержит используемого участка внутри композиции.");
            }
            var audibleLayer = pair ? pair.audio : layer;
            if (!audibleLayer.audioActiveAtTime((visibleStart + visibleEnd) / 2)) {
                fail("LAYER_AUDIO_INACTIVE", "Звук выбранного слоя неактивен в композиции. Проверьте Solo и переключатель звука.");
            }

            // The rest of the plugin uses a linear source clock. Translate the two
            // verified keyframes into the same clock used for normal footage.
            var stretch = map ? (map.to - map.from) * 100 / (map.sourceTo - map.sourceFrom) : layer.stretch;
            var startTime = map ? map.from - map.sourceFrom * stretch / 100 : layer.startTime;
            var sourceVersion=String(sourceFile.length)+"/"+(sourceFile.modified ? sourceFile.modified.getTime() : 0);
            return {
                ok: true,
                composition: compositionContext(comp),
                speechStamp:toJSON([layer.id,source.id,sourceFile.fsName,sourceVersion,source.duration,startTime,
                    layer.inPoint,layer.outPoint,stretch,pair ? pair.audio.id : 0,pair ? pair.take : ""]),
                layer: {
                    index: layer.index,
                    id: layer.id,
                    name: layer.name,
                    sourceItemId: source.id,
                    sourceName: source.name,
                    sourcePath: sourceFile.fsName,
                    sourceVersion:sourceVersion,
                    sourceDurationSeconds: source.duration,
                    startTime: startTime,
                    inPoint: layer.inPoint,
                    outPoint: layer.outPoint,
                    stretch: stretch,
                    hasAudio: layer.hasAudio,
                    audioEnabled: audibleLayer.audioEnabled,
                    alignedAudioPath: pair ? pair.audio.source.file.fsName : null,
                    timeRemapEnabled: false,
                    sourceHasVideo: source.hasVideo,
                    sourceHasAudio: source.hasAudio,
                    sourceType: "FileSource",
                    useProxy: source.useProxy,
                    sourceLoop: source.mainSource.loop
                }
            };
    }

    // Read only: a selected file-backed footage layer can be mapped to source time
    // when it has a linear, forward time stretch and no active proxy or loop.
    function selectedSpeechLayer(comp) {
        var selected = comp.selectedLayers;
        if (selected.length === 0) {
            fail("NO_LAYER_SELECTED", "Выделите на таймлайне один слой с речью.");
        }
        if (selected.length !== 1) {
            fail("MULTIPLE_LAYERS_SELECTED", "Для анализа речи выделите только один слой.");
        }
        return speechLayerDetails(comp, selected[0]);
    }

    // Resolve by native layer and source IDs. Selection in AE stays independent.
    function pinnedSpeech(comp, compId, project, id, sourceId) {
        if (String(comp.id)!==String(compId) || (app.project.file ? app.project.file.fsName : "")!==project)
            fail("SPEECH_TARGET_CHANGED", "Сменилась композиция. Проверьте слой речи.");
        var layer=layerWithId(comp,codexPositiveId(id,"слоя"));
        if(!layer || !layer.source || String(layer.source.id)!==String(sourceId) || /^AI_BROLL_COMMAND_ID:/.test(String(layer.comment||"")))
            fail("SPEECH_TARGET_CHANGED","Изменился источник. Выберите слой речи заново.");
        return layer;
    }
    $.aiBroll.getSpeechLayers = function () {
        return respond(function () {
            var comp=activeComp(), rows=[],reason="",reasonCode="";
            for(var i=1;i<=comp.numLayers;i++){
                var l=comp.layer(i);
                if(!(l instanceof AVLayer) || !(l.source instanceof FootageItem) ||
                        ((!l.source.hasVideo || l.source.mainSource.isStill) && !standaloneSpeechAudio(l)) ||
                        /^AI_BROLL_COMMAND_ID:/.test(String(l.comment||""))) continue;
                try{
                    var info=speechLayerDetails(comp,l), d=info.layer;
                    rows.push({id:d.id,index:i,name:d.name,sourceId:d.sourceItemId,source:d.sourceName,
                        selected:l.selected===true,audioOnly:!d.sourceHasVideo,
                        timing:[info.speechStamp,comp.duration,comp.frameDuration]});
                }catch(e){
                    // Prefer an actionable issue on a video with audio over a silent clip.
                    if(!reason || (reasonCode==="NO_SOURCE_AUDIO" && l.source.hasAudio)){
                        reason=e.message || "";
                        reasonCode=e.code || "AE_ERROR";
                    }
                }
            }
            return {ok:true,compId:comp.id,projectFile:app.project.file?app.project.file.fsName:"",rows:rows,reason:reason,reasonCode:reasonCode};
        });
    };
    $.aiBroll.getSelectedSpeechLayer = function (compId,project,id,sourceId) {
        return respond(function () {
            var comp=activeComp();
            return id ? speechLayerDetails(comp,pinnedSpeech(comp,compId,project,id,sourceId)) : selectedSpeechLayer(comp);
        });
    };

    // Read only. Restoring speech belongs to the active saved composition,
    // independent of whichever layer AE selected after a B-roll insertion.
    // An unsaved project has no durable identity and must not share a cache.
    // Item IDs can repeat across projects. Keep a live reference only for
    // the transition from an untitled project to its first saved file.
    var temporaryComp = null, temporaryId = "", firstFile = "";
    function sameTemporaryComp(comp) {
        // AE can throw even on equality checks against a closed project's item.
        try {
            return (typeof isValid !== "function" || isValid(temporaryComp)) && temporaryComp === comp;
        } catch (_) { return false; }
    }
    $.aiBroll.getSpeechWorkspaceContext = function () {
        return respond(function () {
            var comp = activeComp(), composition = compositionContext(comp);
            if (temporaryId && ((firstFile && firstFile !== composition.projectFile) || !sameTemporaryComp(comp))) {
                temporaryComp = null; temporaryId = ""; firstFile = "";
            }
            if (!composition.projectFile && !temporaryId) {
                temporaryComp = comp;
                temporaryId = String(new Date().getTime()) + "-" + String(Math.random());
            }
            if (temporaryId && composition.projectFile) firstFile = composition.projectFile;
            return {
                ok: true,
                temporaryId: temporaryId,
                target: composition.projectFile ? {
                    projectFile: composition.projectFile,
                    compositionId: composition.compId
                } : null,
                composition: composition
            };
        });
    };

    // Codex sees only a compact subset assembled by the local helper. The full
    // snapshot remains in the trusted CEP/helper boundary for freshness checks.
    function codexLayerSummaries(comp) {
        if (comp.numLayers > 512) {
            fail("CONTEXT_TOO_LARGE", "В композиции больше 512 слоёв. Для монтажного плана выберите более простую композицию.");
        }
        var result = [];
        var layer;
        var source;
        var isAV;
        for (var i = 1; i <= comp.numLayers; i++) {
            layer = comp.layer(i);
            isAV = layer instanceof AVLayer;
            source = isAV ? layer.source : null;
            result.push({
                id: layer.id,
                index: layer.index,
                name: layer.name,
                sourceItemId: source ? source.id : null,
                sourceName: source ? source.name : null,
                inPoint: layer.inPoint,
                outPoint: layer.outPoint,
                startTime: layer.startTime,
                stretch: layer.stretch,
                enabled: layer.enabled,
                solo: layer.solo,
                locked: layer.locked,
                hasVideo: isAV ? layer.hasVideo : false,
                hasAudio: isAV ? layer.hasAudio : false,
                audioEnabled: isAV ? layer.audioEnabled : false,
                timeRemapEnabled: isAV ? layer.timeRemapEnabled : false
            });
            if (/^(root|overlay|(?:bg-)?(?:w\d+-\d+|s\d+-\d+-\d+|f\d+))$/.test(capTag(layer))) {
                result[result.length - 1].managedCaption = true;
            }
        }
        return result;
    }

    function markerCommandId(value) {
        try {
            var params = value.getParameters();
            if (params && params.aiBrollCommandId !== undefined &&
                    params.aiBrollCommandId !== null) {
                return String(params.aiBrollCommandId);
            }
        } catch (ignored) {
            // Older or damaged marker metadata cannot establish ownership.
        }
        return null;
    }

    function markerFrame(time, frameDuration) {
        return Math.round(time / frameDuration);
    }

    function markerComment(value) {
        return value && value.comment !== null && value.comment !== undefined ?
            String(value.comment) : "";
    }

    function codexMarkerSummaries(comp) {
        var property = comp.markerProperty;
        if (!property) {
            fail("MARKERS_UNAVAILABLE", "After Effects не предоставил маркеры композиции через ExtendScript.");
        }
        if (property.numKeys > 1024) {
            fail("CONTEXT_TOO_LARGE", "В композиции больше 1024 маркеров. Для монтажного плана выберите более простую композицию.");
        }
        var result = [];
        var time;
        var value;
        for (var i = 1; i <= property.numKeys; i++) {
            time = property.keyTime(i);
            value = property.keyValue(i);
            result.push({
                frame: markerFrame(time, comp.frameDuration),
                timeSeconds: time,
                comment: markerComment(value),
                durationSeconds: Number(value.duration),
                commandId: markerCommandId(value)
            });
        }
        return result;
    }

    function hex32(value) {
        var result = (value >>> 0).toString(16);
        while (result.length < 8) {
            result = "0" + result;
        }
        return result;
    }

    function codexStateToken(comp, selection, layers, markers) {
        // Two independent 32-bit checksums make a short, deterministic token.
        // This is a stale-state detector, not a security signature.
        var source = toJSON([
            1,
            selection.composition.projectFile,
            comp.id, comp.name, comp.width, comp.height, comp.pixelAspect,
            comp.duration, comp.frameDuration, comp.displayStartTime,
            comp.displayStartFrame, comp.dropFrame,
            comp.workAreaStart, comp.workAreaDuration,
            selection.layer, layers, markers
        ]);
        if (source.length > 262144) {
            fail("CONTEXT_TOO_LARGE", "Состояние композиции слишком велико для безопасной проверки. Выберите более простую композицию.");
        }
        var first = 2166136261;
        var second = 5381;
        var code;
        for (var i = 0; i < source.length; i++) {
            code = source.charCodeAt(i);
            first ^= code;
            first += (first << 1) + (first << 4) + (first << 7) +
                (first << 8) + (first << 24);
            first >>>= 0;
            second = (((second << 5) + second) ^ code) >>> 0;
        }
        return "v2:" + hex32(first) + hex32(second) + ":" + source.length;
    }

    function codexContext(comp) {
        if (!app.project.file) {
            fail("UNSAVED_PROJECT", "Сохраните проект After Effects перед созданием монтажного плана.");
        }
        var selection = selectedSpeechLayer(comp);
        var layers = codexLayerSummaries(comp);
        var markers = codexMarkerSummaries(comp);
        return {
            ok: true,
            composition: selection.composition,
            layer: selection.layer,
            layers: layers,
            markers: markers,
            stateToken: codexStateToken(comp, selection, layers, markers)
        };
    }

    $.aiBroll.getCodexContext = function () {
        return respond(function () {
            return codexContext(activeComp());
        });
    };

    function codexPositiveId(value, name) {
        var textValue = String(value);
        if (!/^[1-9][0-9]*$/.test(textValue) || Number(textValue) > 9007199254740991) {
            fail("INVALID_TARGET", "Некорректный идентификатор " + name + ".");
        }
        return Number(textValue);
    }

    function codexFrame(value) {
        var textValue = String(value);
        if (!/^(0|[1-9][0-9]*)$/.test(textValue) || Number(textValue) > 10000000) {
            fail("INVALID_FRAME", "Некорректный номер кадра.");
        }
        return Number(textValue);
    }

    function codexCommandId(value) {
        if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(value)) {
            fail("INVALID_COMMAND_ID", "Некорректный идентификатор команды вставки.");
        }
        return value;
    }

    function codexProject(targetProjectFile) {
        var projectFile = app.project && app.project.file;
        if (!projectFile || typeof targetProjectFile !== "string" ||
                projectFile.fsName !== targetProjectFile) {
            fail("TARGET_PROJECT_CHANGED", "Проект After Effects изменился. Обновите монтажный план.");
        }
    }

    function codexTargetComp(targetCompId, targetProjectFile, requireActive) {
        codexProject(targetProjectFile);
        var compId = codexPositiveId(targetCompId, "композиции");
        var comp = requireActive ? activeComp() : app.project.itemByID(compId);
        if (!(comp instanceof CompItem) || comp.id !== compId) {
            fail("TARGET_COMPOSITION_CHANGED", "Целевая композиция больше не открыта или изменилась. Обновите монтажный план.");
        }
        if (!positiveFinite(comp.duration) || !positiveFinite(comp.frameDuration)) {
            fail("INVALID_COMPOSITION", "У целевой композиции некорректная длительность или частота кадров.");
        }
        return comp;
    }

    // Planned B-roll uses an explicit composition/layer target. Reading a plan
    // after import must not depend on which layer AE happens to select.
    function layerWithId(comp, layerId) {
        for (var i = 1; i <= comp.numLayers; i++) {
            if (comp.layer(i).id === layerId) {
                return comp.layer(i);
            }
        }
        fail("TARGET_LAYER_CHANGED", "Исходный слой с речью больше не найден в целевой композиции.");
    }

    function speedLevels(layer) {
        var property = layer.property("ADBE Audio Group").property("ADBE Audio Levels");
        if (property.numKeys || property.expressionEnabled) {
            fail("SPEED_AUDIO_ANIMATED", "Уровень звука меняется по ключам или выражению. Для ускорения используйте слой с постоянным уровнем.");
        }
        return property;
    }

    function speedSelectedVideo(comp, allowUnselected) {
        var selected = comp.selectedLayers;
        if (selected.length === 1) {
            var tag = speedAudioTag(selected[0]);
            return tag ? layerWithId(comp, Number(tag[2])) : selected[0];
        }
        if (allowUnselected && !selected.length) {
            var found = null;
            for (var i = 1; i <= comp.numLayers; i++) {
                var item = comp.layer(i), candidate = speedAudioTag(item);
                var id = candidate ? Number(candidate[2]) : speedVideoSnapshot(item) ? item.id : null;
                if (id === null) continue;
                if (found !== null && found !== id) return null;
                found = id;
            }
            if (found !== null) return layerWithId(comp, found);
        }
        return null;
    }

    function speechSpeedContext(comp, pinned) {
        var layer = pinned || speedSelectedVideo(comp, false);
        if (!layer) fail("NO_LAYER_SELECTED", "Выделите один видеослой с речью.");
        var selection = speechLayerDetails(comp, layer);
        if(!selection.layer.sourceHasVideo) fail("UNSUPPORTED_SOURCE","WAV и MP3 доступны для речи и субтитров. Для ускорения выберите видео.");
        var pair = speedPair(comp, layer);
        var blocked = "";
        if (!selection.composition.projectFile) blocked = "Сохраните проект After Effects.";
        if (layer.locked || (pair && pair.audio.locked)) blocked = "Разблокируйте слой с речью и связанный WAV.";
        if (!layer.enabled || !layer.canSetTimeRemapEnabled) blocked = "Включите видеослой с речью, поддерживающий Time Remapping.";
        for (var i = 1; i <= comp.numLayers && !blocked; i++) {
            var candidate = comp.layer(i);
            if (capTag(candidate) || /^AI_BROLL_COMMAND_ID:/.test(String(candidate.comment || ""))) {
                blocked = "В композиции уже есть вставки или субтитры панели. Меняйте скорость до их создания.";
            }
            if (candidate.id !== layer.id && candidate instanceof AVLayer && candidate.enabled &&
                    candidate.source instanceof FootageItem && candidate.source.file &&
                    sameWindowsPath(candidate.source.file.fsName, selection.layer.sourcePath)) {
                var overlapStart = Math.max(0, layer.inPoint, candidate.inPoint);
                var overlapEnd = Math.min(comp.duration, layer.outPoint, candidate.outPoint);
                if (overlapEnd - overlapStart >= comp.frameDuration && candidate.activeAtTime((overlapStart + overlapEnd) / 2)) {
                    blocked = "На этом участке виден второй слой с тем же видео. Отключите «" + candidate.name + "» перед ускорением.";
                }
            }
        }
        var audible = pair ? pair.audio : layer;
        var levels = blocked ? [] : speedLevels(audible).value;
        var data = selection.layer;
        selection.canFitSpeech = !blocked && comp.numLayers === (pair ? 2 : 1) && !layer.locked &&
            !comp.usedIn.length && comp.workAreaStart === 0 && Math.abs(comp.workAreaDuration-comp.duration)<0.0001;
        selection.speedBlocked = blocked;
        selection.speedStamp = toJSON([selection.composition.projectFile, comp.id, comp.duration, comp.frameDuration,
            data.id, data.sourceItemId, data.sourcePath, data.sourceDurationSeconds, data.startTime, data.inPoint,
            data.outPoint, data.stretch, layer.solo, audible.solo, pair ? pair.audio.id : 0, data.alignedAudioPath, levels]);
        return selection;
    }

    // Keep the user's custom work range and any other layers intact. A clean
    // auto composition previews and exports through the last frame of speech.
    $.aiBroll.fitAutoSpeech = function(stamp,compId,project,id,sourceId){
        return respond(function(){
            var comp=activeComp(),layer=pinnedSpeech(comp,compId,project,id,sourceId);
            var current=speechSpeedContext(comp,layer),before=comp.duration,area=comp.workAreaDuration;
            if(!current.canFitSpeech || current.speedStamp!==stamp)fail("SPEED_LAYER_CHANGED","Композиция изменилась. Проверьте рабочую область.");
            var end=Math.ceil(layer.outPoint/comp.frameDuration-0.000001)*comp.frameDuration;
            if(!positiveFinite(end) || end>10800)fail("SPEED_TIMELINE_RANGE","Проверьте конец слоя с речью.");
            if(Math.abs(end-area)<0.0001)return current;
            app.beginUndoGroup("AI B-Roll: рабочая область до конца речи");
            try{
                if(end>before)comp.duration=end;
                comp.workAreaDuration=end;
                if(Math.abs(comp.workAreaDuration-end)>0.0001)fail("SPEED_TIMELINE_RANGE","Не удалось выставить конец рабочей области.");
                return speechSpeedContext(comp,layer);
            }catch(error){
                comp.workAreaDuration=area;
                if(comp.duration!==before)comp.duration=before;
                throw error;
            }finally{app.endUndoGroup();}
        });
    };

    $.aiBroll.getSpeechSpeedContext = function (compId,project,id,sourceId) {
        return respond(function () {
            var comp=activeComp();
            return speechSpeedContext(comp,id && pinnedSpeech(comp,compId,project,id,sourceId));
        });
    };

    function setSpeechSpeedTiming(layer, start, from, to, stretch) {
        if (!closeSpeechTime(layer.stretch, stretch)) layer.stretch = stretch;
        if (!closeSpeechTime(layer.startTime, start)) layer.startTime = start;
        // Extend the out point first when the layer is moving beyond it.
        if (from >= layer.outPoint) layer.outPoint = to;
        layer.inPoint = from;
        layer.outPoint = to;
    }

    function restoreSpeechTiming(layer, timing, map) {
        if (map) {
            setSpeedRemap(layer, map);
        } else {
            if (layer.timeRemapEnabled) layer.timeRemapEnabled = false;
            setSpeechSpeedTiming(layer, timing.start, timing.from, timing.to, timing.stretch);
        }
        layer.audioEnabled = timing.audible;
    }

    function setSpeedRemap(layer, map) {
        if (!layer.timeRemapEnabled) layer.timeRemapEnabled = true;
        var p = layer.property("ADBE Time Remapping");
        p.setValueAtTime(map.from, map.sourceFrom);
        p.setValueAtTime(map.to, map.sourceTo);
        var first = p.nearestKeyIndex(map.from), last = p.nearestKeyIndex(map.to);
        for (var i = p.numKeys; i > 0; i--) {
            if (i !== first && i !== last) p.removeKey(i);
        }
        p.setInterpolationTypeAtKey(1, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);
        p.setInterpolationTypeAtKey(2, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);
        setSpeechSpeedTiming(layer, layer.startTime, map.from, map.to, layer.stretch);
        var actual = speedRemap(layer);
        if (!actual || !closeSpeechTime(actual.from, map.from) || !closeSpeechTime(actual.to, map.to) ||
                !closeSpeechTime(actual.sourceFrom, map.sourceFrom) || !closeSpeechTime(actual.sourceTo, map.sourceTo) ||
                !closeSpeechTime(layer.inPoint, map.from) || !closeSpeechTime(layer.outPoint, map.to)) {
            fail("SPEED_AE_TIMING", "After Effects не подтвердил переход между нужными кадрами видео.");
        }
    }

    function originalSpeechTiming(layer, pair) {
        if (!pair) return nativeSpeechTiming(layer);
        if (pair.baseline) return pair.baseline;
        // Version 1 stored neither the original stretch nor the hidden trim.
        // Recover the same visible source range at source speed.
        var from = layer.inPoint, scale = 100 / layer.stretch;
        return { start: from - (from - layer.startTime) * scale,
            from: from, to: from + (layer.outPoint - from) * scale, stretch: 100, audible: true };
    }

    function speechSpeedUndoTarget(comp,pinned) {
        var video = pinned || speedSelectedVideo(comp, true);
        if (!(video instanceof AVLayer) || !(video.source instanceof FootageItem)) return null;
        var pair = speedPair(comp, video);
        var snapshot = speedVideoSnapshot(video);
        if (!pair && !snapshot) return null;
        var blocked = "";
        if (video.locked || (pair && pair.audio.locked)) blocked = "Разблокируйте видео и дорожку речи, чтобы отменить ускорение.";
        if (video.timeRemapEnabled && ((!snapshot && !pair.managedRemap) || !speedRemap(video))) {
            blocked = "Ключи Time Remapping были изменены вручную. Проверьте их перед отменой.";
        }
        return { video: video, pair: pair, snapshot: snapshot, blocked: blocked, stamp: toJSON([
            app.project.file && app.project.file.fsName, comp.id, video.id,
            pair ? pair.audio.id : null, pair ? pair.audio.comment : null, snapshot ? snapshot.line : null
        ]) };
    }

    $.aiBroll.getSpeechSpeedUndoContext = function (compId,project,id,sourceId) {
        return respond(function () {
            var comp=activeComp(),target = speechSpeedUndoTarget(comp,id && pinnedSpeech(comp,compId,project,id,sourceId));
            return { ok: true, undo: target ? { stamp: target.stamp, blocked: target.blocked, layerName: target.video.name } : null };
        });
    };

    $.aiBroll.undoSpeechSpeed = function (stamp,compId,project,id,sourceId) {
        return respond(function () {
            var comp = activeComp(), target = speechSpeedUndoTarget(comp,id && pinnedSpeech(comp,compId,project,id,sourceId));
            if (!target || stamp !== target.stamp) fail("SPEED_LAYER_CHANGED", "Выберите видео или WAV, для которого нужно отменить ускорение.");
            if (target.blocked) fail("SPEED_BLOCKED", target.blocked);
            var layer = target.video, audio = target.pair ? target.pair.audio : null;
            var before = nativeSpeechTiming(layer), map = speedRemap(layer);
            var original = target.snapshot ? target.snapshot.baseline : originalSpeechTiming(layer, target.pair);
            var oldComment = layer.comment;
            app.beginUndoGroup("AI B-Roll: отменить ускорение речи");
            try {
                restoreSpeechTiming(layer, original, null);
                if (!closeSpeechTime(layer.startTime, original.start) || !closeSpeechTime(layer.inPoint, original.from) ||
                        !closeSpeechTime(layer.outPoint, original.to) || !closeSpeechTime(layer.stretch, original.stretch) ||
                        layer.timeRemapEnabled || layer.audioEnabled !== original.audible) {
                    fail("SPEED_AE_TIMING", "After Effects не подтвердил восстановление исходного видео.");
                }
                var selected = comp.selectedLayers;
                for (var i = 0; i < selected.length; i++) selected[i].selected = false;
                layer.selected = true;
                if (target.snapshot) layer.comment = target.snapshot.comment;
                if (audio) audio.remove();
                return { ok: true, legacy: !target.snapshot && !target.pair.baseline, layerId: layer.id, compositionId: comp.id,
                    projectFile: app.project.file ? app.project.file.fsName : null };
            } catch (error) {
                restoreSpeechTiming(layer, before, map);
                if (target.snapshot) layer.comment = oldComment;
                throw error;
            } finally { app.endUndoGroup(); }
        });
    };

    $.aiBroll.applySpeechSpeed = function (stamp, rateValue, filePath, takeId, durationValue,compId,project,id,sourceId) {
        return respond(function () {
            var comp = activeComp(), pinned=id && pinnedSpeech(comp,compId,project,id,sourceId), current = speechSpeedContext(comp,pinned);
            if (current.speedBlocked) fail("SPEED_BLOCKED", current.speedBlocked);
            if (current.speedStamp !== stamp) {
                fail("SPEED_LAYER_CHANGED", "Выбор или тайминг слоя изменился. Подготовьте предпросмотр заново.");
            }
            var rate = Number(rateValue), duration = Number(durationValue);
            if (!isFinite(rate) || rate < 1 || rate > 2 || !/^[A-Za-z0-9_-]{32}$/.test(takeId)) {
                fail("SPEED_RANGE", "Задайте скорость от 1× до 2× и подготовьте предпросмотр.");
            }
            var layer = pinned || speedSelectedVideo(comp, false), pair = speedPair(comp, layer), old = current.layer;
            var oldAudio = pair ? pair.audio : null;
            var original = originalSpeechTiming(layer, pair), before = nativeSpeechTiming(layer), priorMap = speedRemap(layer);
            var savedComment = layer.comment, snapshot = speedVideoSnapshot(layer);
            var from = Math.max(0, old.inPoint);
            var sourceFrom = (from - old.startTime) * 100 / old.stretch;
            var sourceTo = (old.outPoint - old.startTime) * 100 / old.stretch;
            var to = from + (sourceTo - sourceFrom) / rate;
            if (!isFinite(duration) || to > (current.canFitSpeech ? 10800 : comp.duration) + 1e-6 || sourceFrom < -1e-6 ||
                    sourceTo > old.sourceDurationSeconds + 1e-6 || to - from < Math.max(0.1, comp.frameDuration) ||
                    !closeSpeechTime(to - from, duration)) {
                fail("SPEED_TIMELINE_RANGE", "Длительность предпросмотра не совпадает с выбранным участком.");
            }
            var file = new File(filePath);
            var expected = new File(app.project.file.parent.fsName + "/B-roll/speech/speech-speed-" + takeId + ".wav");
            if (!sameWindowsPath(file.fsName, expected.fsName) || !file.exists || file.length <= 44) {
                fail("SPEED_WAV_MISSING", "WAV отсутствует в папке B-roll/speech этого проекта.");
            }
            var sourceAudio = oldAudio || layer;
            var levels = speedLevels(sourceAudio).value;
            var imported = null, audio = null, timingStarted = false, originalDuration=comp.duration;
            app.beginUndoGroup("AI B-Roll: скорость речи");
            try {
                imported = app.project.importFile(new ImportOptions(file));
                if (!imported.hasAudio || imported.hasVideo || !closeSpeechTime(imported.duration, duration)) {
                    fail("SPEED_WAV_DURATION", "After Effects прочитал WAV с другой длительностью.");
                }
                if(to>originalDuration+1e-6){
                    comp.duration=Math.ceil(to/comp.frameDuration-0.000001)*comp.frameDuration;
                    comp.workAreaDuration=comp.duration;
                }
                audio = comp.layers.add(imported);
                audio.name = "Речь " + Number(rate.toFixed(3)) + "× · " + layer.name;
                audio.moveAfter(layer);
                setSpeechSpeedTiming(audio, from, from, to, 100);
                speedLevels(audio).setValue(levels);
                audio.solo = sourceAudio.solo;
                audio.audioEnabled = true;
                timingStarted = true;
                setSpeedRemap(layer, { from: from, to: to, sourceFrom: sourceFrom, sourceTo: sourceTo });
                layer.audioEnabled = false;
                if (!closeSpeechTime(audio.startTime, from) || !closeSpeechTime(audio.inPoint, from) ||
                        !closeSpeechTime(audio.outPoint, to) || !audio.audioActiveAtTime((from + to) / 2)) {
                    fail("SPEED_AE_TIMING", "After Effects не подтвердил совпадение границ аудио и видео.");
                }
                var tag = speechSpeedTagData(layer, takeId, original);
                audio.comment = "AI-BRoll/SpeechSpeed/2/" + tag;
                layer.comment = speedVideoPrefix + tag + "\n" + (snapshot ? snapshot.comment : savedComment);
                audio.selected = false;
                if (oldAudio) oldAudio.selected = false;
                layer.selected = true;
                if (oldAudio) oldAudio.remove();
                return { ok: true, rate: rate, duration: to - from, layerId: layer.id,
                    compositionId: comp.id, projectFile: current.composition.projectFile };
            } catch (error) {
                try {
                    if (timingStarted) {
                        restoreSpeechTiming(layer, before, priorMap);
                        layer.comment = savedComment;
                    }
                    if (audio) audio.remove();
                    if (imported) imported.remove();
                    if(comp.duration!==originalDuration){comp.workAreaDuration=originalDuration;comp.duration=originalDuration;}
                    layer.selected = true;
                } catch (_) {
                    fail("SPEED_ROLLBACK", "Не удалось восстановить исходное состояние. Используйте «Отменить» в After Effects.");
                }
                throw error;
            } finally { app.endUndoGroup(); }
        });
    };

    $.aiBroll.getSpeechSourceContext = function (compId, projectFile, layerId) {
        return respond(function () {
            var comp = codexTargetComp(compId, projectFile, false);
            return speechLayerDetails(comp, layerWithId(comp, codexPositiveId(layerId, "слоя")));
        });
    };

    function plannedContext(comp, speechLayer) {
        var selection = speechLayerDetails(comp, speechLayer);
        if(!selection.layer.sourceHasVideo) fail("UNSUPPORTED_SOURCE","Для плана B-roll выберите видеослой. Для WAV и MP3 доступны речь и субтитры.");
        var layers = codexLayerSummaries(comp);
        var markers = codexMarkerSummaries(comp);
        return {
            ok: true,
            composition: selection.composition,
            layer: selection.layer,
            layers: layers,
            markers: markers,
            stateToken: codexStateToken(comp, selection, layers, markers)
        };
    }

    $.aiBroll.getBrollContext = function (targetCompId, targetProjectFile, targetLayerId, activeOnly) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, activeOnly === "true");
            var speechLayer = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            return plannedContext(comp, speechLayer);
        });
    };

    // Read only. A previous plan can outlive its original speech layer and its
    // timing. Scan ownership and media references without replaying that command.
    $.aiBroll.readPriorBrollCommands = function (targetCompId, targetProjectFile,
            targetLayerId, commandIdsValue, pathsValue) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, false);
            var speech = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            if (typeof commandIdsValue !== "string" || typeof pathsValue !== "string" ||
                    commandIdsValue.length > 8100 || pathsValue.length > 409700) {
                fail("INVALID_PRIOR_COMMANDS", "Некорректный список прежних команд.");
            }
            var ids = commandIdsValue.split("\n"), paths = pathsValue.split("\n");
            var commands = [], seenIds = {}, scanned = [], i;
            if (!ids.length || ids.length > 100 || ids.length !== paths.length) {
                fail("INVALID_PRIOR_COMMANDS", "Некорректный список прежних команд.");
            }
            function fileKey(value) {
                return new File(value).fsName.replace(/\//g, "\\").toLowerCase();
            }
            for (i = 0; i < ids.length; i++) {
                var id = codexCommandId(ids[i]);
                if (seenIds["id:" + id] || !paths[i] || paths[i].length > 4096 ||
                        /[\x00-\x1f\x7f]/.test(paths[i]) ||
                        (!/^[A-Za-z]:[\\\/]/.test(paths[i]) && !/^\\\\[^\\]+\\[^\\]+\\/.test(paths[i]))) {
                    fail("INVALID_PRIOR_COMMANDS", "Некорректный путь или повтор прежней команды.");
                }
                seenIds["id:" + id] = true;
                commands.push({ commandId: id, pathKey: fileKey(paths[i]),
                    status: "absent", matchedLayerIds: [], matchingSourceLayerIds: [] });
            }
            var visitedLayers = 0;
            function inspect(layer, command, ancestors, depth, match) {
                visitedLayers++;
                if (visitedLayers > 100000 || depth > 32) {
                    fail("PRIOR_SCAN_INCOMPLETE", "Композиция слишком сложна для полной проверки прежней вставки.");
                }
                var tag = "AI_BROLL_COMMAND_ID:" + command.commandId;
                var comment = String(layer.comment || "");
                if (comment === tag || comment.indexOf(tag + "\n") === 0 || comment.indexOf(tag + "\r") === 0) {
                    match.owned = true;
                }
                if (!(layer instanceof AVLayer) || !layer.source) { return; }
                var source = layer.source;
                if (String(source.comment || "").indexOf("AI_WEB_SCENE:" + command.commandId + ":") === 0) {
                    match.owned = true;
                }
                // Both FootageItem and CompItem inherit proxy support from AVItem.
                if (source.useProxy && source.proxySource && source.proxySource.file &&
                        fileKey(source.proxySource.file.fsName) === command.pathKey) { match.file = true; }
                if (source instanceof FootageItem) {
                    if (source.file && fileKey(source.file.fsName) === command.pathKey) { match.file = true; }
                } else if (source instanceof CompItem) {
                    var key = "comp:" + source.id;
                    if (ancestors[key]) {
                        fail("PRIOR_SCAN_INCOMPLETE", "Не удалось полностью проверить вложенные композиции.");
                    }
                    ancestors[key] = true;
                    for (var j = 1; j <= source.numLayers; j++) {
                        inspect(source.layer(j), command, ancestors, depth + 1, match);
                    }
                    delete ancestors[key];
                }
            }
            var before = plannedContext(comp, speech);
            var seenLayers = {};
            for (i = 1; i <= comp.numLayers; i++) {
                var layer = comp.layer(i);
                var layerId = codexPositiveId(layer.id, "слоя");
                if (seenLayers["layer:" + layerId]) {
                    fail("PRIOR_SCAN_INCOMPLETE", "Невозможно однозначно перечислить слои композиции.");
                }
                seenLayers["layer:" + layerId] = true;
                scanned.push(layerId);
                for (var c = 0; c < commands.length; c++) {
                    var found = { owned: false, file: false }, ancestry = {};
                    ancestry["comp:" + comp.id] = true;
                    inspect(layer, commands[c], ancestry, 0, found);
                    if (found.owned) { commands[c].matchedLayerIds.push(layerId); }
                    if (found.file) { commands[c].matchingSourceLayerIds.push(layerId); }
                }
            }
            for (i = 0; i < commands.length; i++) {
                commands[i].status = commands[i].matchedLayerIds.length === 1 ? "present" :
                    commands[i].matchedLayerIds.length || commands[i].matchingSourceLayerIds.length ? "conflict" : "absent";
                delete commands[i].pathKey;
            }
            var after = plannedContext(comp, speech);
            if (before.stateToken !== after.stateToken || scanned.length !== after.layers.length) {
                fail("PRIOR_SCAN_CHANGED", "Композиция изменилась во время проверки прежней вставки.");
            }
            return { ok: true, schemaVersion: "1.0", targetProjectFile: targetProjectFile,
                targetCompId: comp.id, stateToken: after.stateToken, complete: true,
                scannedLayerIds: scanned, commands: commands };
        });
    };

    function plannedFrames(comp, startValue, endValue) {
        var startFrame = codexFrame(startValue);
        var endFrame = codexFrame(endValue);
        var startSeconds = startFrame * comp.frameDuration;
        var endSeconds = endFrame * comp.frameDuration;
        var epsilon = comp.frameDuration * 0.000001;
        if (endFrame <= startFrame || startSeconds >= comp.duration - epsilon ||
                endSeconds > comp.duration + epsilon ||
                !hasVisibleFrame(comp, startSeconds, endSeconds)) {
            fail("INVALID_BROLL_INTERVAL", "Утверждённый интервал B-roll выходит за границы композиции или не содержит кадра.");
        }
        return {
            startFrame: startFrame, endFrame: endFrame,
            startSeconds: startSeconds, endSeconds: endSeconds,
            durationSeconds: endSeconds - startSeconds
        };
    }

    function plannedFile(path) {
        if (typeof path !== "string" || path.length > 4096 ||
                /[\x00-\x1f\x7f]/.test(path) ||
                (!/^[A-Za-z]:[\\\/]/.test(path) && !/^\\\\[^\\]+\\[^\\]+\\/.test(path))) {
            fail("INVALID_FILE", "Нужен абсолютный путь Windows к скачанному видео.");
        }
        var file = new File(path);
        if (!/\.(mp4|mov|m4v)$/i.test(file.name)) {
            fail("INVALID_FILE", "Нужен файл MP4, MOV или M4V.");
        }
        return file;
    }

    function plannedComment(commandId) {
        return "AI_BROLL_COMMAND_ID:" + commandId;
    }

    function sameWindowsPath(first, second) {
        return typeof first === "string" && typeof second === "string" &&
            first.replace(/\//g, "\\").toLowerCase() === second.replace(/\//g, "\\").toLowerCase();
    }

    // A split is a single managed timeline layer. Its two sources stay editable
    // and can be identified after reload without trusting layer names or indices.
    function splitTag(id) { return "AI_BROLL_SPLIT:1:"+id; }
    function upperFrame(comp) {
        return {width:comp.width,height:Math.floor(comp.height/2),pixelAspect:comp.pixelAspect};
    }
    function splitSource(source,id) {
        return source instanceof CompItem && source.comment===splitTag(id);
    }
    function splitMedia(source,id) {
        if(!splitSource(source,id) || source.numLayers<2)return null;
        var media=source.layer(2);
        return media.comment===splitTag(id)+":media" ? media : null;
    }
    function makeSplit(comp,speech,timing,id,mode,video) {
        if(mode!=="split" || comp.height<=comp.width)return null;
        var length=timing.durationSeconds, stamp;
        // Preserve the small handles used by the existing seam repair.
        if(video){
            var spare=Math.min(video.duration-length,speech.outPoint-timing.endSeconds,comp.duration-timing.endSeconds);
            length+=Math.max(0,Math.min(3,Math.floor(spare/comp.frameDuration+.0001)))*comp.frameDuration;
        }
        stamp=filmPresenter(comp,speech.id,null,timing.startSeconds,length);
        if(!stamp)return null;
        var box=app.project.items.addComp("50-50 · "+id,comp.width,comp.height,comp.pixelAspect,length,comp.frameRate);
        try{
            box.comment=splitTag(id);
            var view=filmPresenter(comp,speech.id,box,timing.startSeconds,length,stamp);
            if(!view)fail("BROLL_LAYOUT_CHANGED","Изменился слой спикера. Повторите вставку.");
            view.comment=box.comment+":speaker:"+stamp;
            return box;
        }catch(e){box.remove();throw e;}
    }
    function addSplitMedia(box,source) {
        var media=box.layers.add(source);
        media.moveToEnd();media.startTime=0;media.inPoint=0;media.outPoint=box.duration;
        media.comment=box.comment+":media";
        if(media.hasAudio)media.audioEnabled=false;
        return media;
    }
    function validSplit(comp,outer,speech,id,timing) {
        var box=outer.source,media=splitMedia(box,id);
        if(!media || box.width!==comp.width || box.height!==comp.height || box.pixelAspect!==comp.pixelAspect ||
            box.useProxy || Math.abs(box.frameDuration-comp.frameDuration)>.000001 ||
            box.duration<timing.durationSeconds-.0001 || box.duration>timing.durationSeconds+3*comp.frameDuration+.0001 ||
            !webCleanLayer(outer) || !webStaticTransform(outer,[0,0],[0,0],[100,100]) ||
            !media.enabled || !webCleanLayer(media) || media.stretch!==100 || (media.hasAudio && media.audioEnabled) ||
            Math.abs(media.startTime)>.0001 || Math.abs(media.inPoint)>.0001 || Math.abs(media.outPoint-box.duration)>.0001)return false;
        var view=box.layer(1),map=speedRemap(view),masks=view.property("ADBE Mask Parade");
        if(!view.enabled || view.source!==speech.source || view.audioEnabled || view.parent || view.guideLayer ||
            !map || !masks || masks.numProperties!==1 || Math.abs(view.inPoint)>.0001 ||
            Math.abs(view.outPoint-box.duration)>.0001 || Math.abs(map.from)>.0001 || Math.abs(map.to-box.duration)>.0001)return false;
        var stamp=filmPresenter(comp,speech.id,null,timing.startSeconds,box.duration);
        if(!stamp || view.comment!==box.comment+":speaker:"+stamp)return false;
        var data=speechLayerDetails(comp,speech).layer,from=(timing.startSeconds-data.startTime)*100/data.stretch;
        return closeSpeechTime(map.sourceFrom,from) && closeSpeechTime(map.sourceTo,from+box.duration*100/data.stretch);
    }
    function setSplitLayer(layer,timing) {
        layer.startTime=timing.startSeconds;layer.inPoint=timing.startSeconds;layer.outPoint=timing.endSeconds;
        if(layer.hasAudio)layer.audioEnabled=false;
        webTransform(layer,[0,0],[0,0],[100,100]);
    }

    // A presentation comp leaves the original scene, animation, timing and command ID intact.
    var chatTag="AI-BRoll/ChatLayout/1/";
    function chatMaster(id,file){
        var comp=activeComp();
        if(!app.project.file || app.project.file.fsName!==file || comp.id!==Number(id))
            fail("CHAT_CHANGED","Вернитесь к исходной композиции.");
        return comp;
    }
    // Each CEP evaluation creates its own undo entry, even for a single
    // Apply click. Name each outer group and only undo a matching menu item.
    var chatLabel="",lastPlacement=null;
    $.aiBroll.chatGroup=function(id,file,label,run){
        return respond(function(){
            chatMaster(id,file);
            if(!/^BR-[a-z0-9]{12}-[0-9]+$/.test(label))fail("CHAT_GROUP","Неизвестная группа правок.");
            var result,prior=app.project.revision;
            app.beginUndoGroup(label);
            chatLabel=label;
            try{result=run();}finally{chatLabel="";app.endUndoGroup();}
            return {ok:true,reply:result,changed:app.project.revision!==prior || !!(lastPlacement && lastPlacement.label===label)};
        });
    };
    function chatUndoCommand(label){
        var prefixes=["Undo ","Undo: ","Undo Script: ","Отменить ","Отменить: ","Отменить действие «"];
        for(var i=0;i<prefixes.length;i++){
            var cmd=app.findMenuCommandId(prefixes[i]+label+(i===5?"»":""));
            if(cmd>0)return cmd;
        }
        return 0;
    }
    $.aiBroll.chatUndo=function(id,file,label,single){
        return respond(function(){
            var master=chatMaster(id,file);
            if(!/^BR-[a-z0-9]{12}-[0-9]+$/.test(label))fail("CHAT_GROUP","Неизвестная группа правок.");
            if(single==="1" && lastPlacement && lastPlacement.label===label && lastPlacement.master===master)
                return restorePlacement(master,lastPlacement);
            var cmd=chatUndoCommand(label);
            if(!cmd)fail("CHAT_UNDO_CHANGED","В истории AE поверх правки есть другое действие или запись недоступна. Проверьте Edit → Undo. Чужие действия не отменены.");
            app.executeCommand(cmd);
            if(chatUndoCommand(label))fail("CHAT_UNDO_UNKNOWN","Проверьте результат отмены в AE.");
            return {ok:true};
        });
    };
    function chatScan(comp,speaker){
        var overlays={},list=[],rows=[],i,l,source,tag,cmd,kind,media,split,overlay,r;
        var stamp=[comp.id,comp.width,comp.height,comp.duration,comp.frameDuration,comp.pixelAspect];
        for(i=1;i<=comp.numLayers;i++){
            l=comp.layer(i);source=l.source;tag=String(l.comment||"");
            if(l.id===speaker && source)stamp.push([l.id,source.id,l.inPoint,l.outPoint,l.startTime,l.stretch,l.enabled]);
            if(tag.indexOf(chatTag)===0 && source instanceof CompItem && source.comment===tag){
                var key=tag.substring(chatTag.length);
                if(overlays[key])fail("CHAT_CHANGED","В композиции дубли раскладки. Проверьте слои 50/50.");
                overlays[key]=l;continue;
            }
            if(!source || !l.enabled)continue;
            cmd=/^AI_BROLL_COMMAND_ID:([A-Za-z0-9_-]{8,80})$/.exec(tag);
            if(cmd)kind="media";
            else if(tag.indexOf("AI-BRoll/Motion/1/overlay/")===0 && source instanceof CompItem &&
                String(source.comment).indexOf("AI-BRoll/Motion/1/scene/")===0)kind="motion";
            else continue;
            media=cmd && splitMedia(source,cmd[1]);
            split=!!media || (kind==="motion" && source.numLayers>0 && source.layer(1).comment==="AI-BRoll/Motion/1/presenter");
            list.push({layer:l,media:media,nativeSplit:split,kind:kind});
        }
        list.sort(function(a,b){return a.layer.inPoint-b.layer.inPoint || a.layer.id-b.layer.id;});
        for(i=0;i<list.length;i++){
            r=list[i];l=r.layer;overlay=overlays[l.id];r.overlay=overlay;
            r.split=overlay && overlay.enabled?!r.nativeSplit:r.nativeSplit;
            stamp.push([l.id,l.source.id,l.startTime,l.inPoint,l.outPoint,l.stretch,l.locked,r.nativeSplit,
                overlay?[overlay.id,overlay.enabled,overlay.source.id,overlay.inPoint,overlay.outPoint,overlay.locked]:0]);
            rows.push({card:i+1,id:l.id,kind:r.kind,split:r.split,start:l.inPoint,end:l.outPoint,
                width:l.source.width,height:l.source.height,legacy:!!(r.split && chatLegacy(r))});
        }
        return {list:list,data:{ok:true,rows:rows,token:toJSON(stamp)}};
    }
    // Measure the visible parts of a native scene at several instants, keeping
    // every animated parent and its descendants together. The full-frame base
    // is independent of the foreground and must never dictate its scale.
    var chatFitTag="AI-BRoll/ChatFit/2/";
    function chatMeasure(scene,area){
        var w=scene.width,groups={},rows=[],i,j,root,layer,b,t,g,small=0,clipped=0,texts=0,span=0;
        var times=[0,.08,.18,.27,.36,.45,.54,.63,.72,.81,.9,1],last=Math.max(0,scene.duration-scene.frameDuration);
        var frames=[],heights=0;
        for(j=0;j<times.length;j++)frames.push({time:last*times[j],top:area,bottom:0});
        for(i=1;i<=scene.numLayers;i++){
            layer=scene.layer(i);
            if(!layer.enabled || layer.guideLayer || !(layer instanceof TextLayer || layer instanceof ShapeLayer))continue;
            root=layer;
            while(root.parent)root=root.parent;
            var isText=layer instanceof TextLayer,readable=0,partial=0,tiny=0;
            for(j=0;j<times.length;j++){
                t=last*times[j];
                if(t<layer.inPoint || t>=layer.outPoint || layer.transform.opacity.valueAtTime(t,false)<12)continue;
                b=chatMotion.bounds(layer,t);
                if(b[2]<=0 || b[0]>=w || b[3]<=0 || b[1]>=area || b[2]<=b[0] || b[3]<=b[1])continue;
                if(!isText && b[0]<=1 && b[1]<=1 && b[2]>=w-1 && b[3]>=area-1)continue;
                if(isText && j>0 && j<times.length-1 && layer.transform.opacity.valueAtTime(t,false)>70){
                    texts++;
                    if(b[3]-b[1]<w*.024)tiny++;
                    else if(b[0]<-2 || b[1]<-2 || b[2]>w+2 || b[3]>area+2)partial++;
                    else readable++;
                }
                frames[j].top=Math.min(frames[j].top,Math.max(0,b[1]));
                frames[j].bottom=Math.max(frames[j].bottom,Math.min(area,b[3]));
                heights=Math.max(heights,frames[j].bottom-frames[j].top);
                g=groups[root.index];
                if(!g){
                    g={root:root,x:w,y:area,right:0,bottom:0};groups[root.index]=g;rows.push(g);
                }
                g.x=Math.min(g.x,Math.max(0,b[0]));g.y=Math.min(g.y,Math.max(0,b[1]));
                g.right=Math.max(g.right,Math.min(w,b[2]));g.bottom=Math.max(g.bottom,Math.min(area,b[3]));
            }
            if(!readable && tiny)small++;
            if(!readable && partial)clipped++;
        }
        rows.sort(function(a,b){return a.y-b.y;});
        var bands=[];
        for(i=0;i<rows.length;i++){
            g=rows[i];
            var tail=bands[bands.length-1];
            if(!tail || g.y>tail.bottom+area*.01){
                tail={top:g.y,bottom:g.bottom,roots:[]};bands.push(tail);
            }
            tail.bottom=Math.max(g.bottom,tail.bottom);tail.roots.push(g.root);
        }
        if(rows.length){
            var left=w,right=0;
            for(i=0;i<rows.length;i++){left=Math.min(left,rows[i].x);right=Math.max(right,rows[i].right);}
            span=(right-left)/w;
        }
        return {bands:bands,span:span,small:small,clipped:clipped,texts:texts,frames:frames,maxHeight:heights};
    }
    function chatReframe(scene,area){
        var originalHeight=scene.height,w=scene.width,analysis=chatMeasure(scene,originalHeight),bands=analysis.bands;
        if(!bands.length)fail("CHAT_EMPTY","В Motion нет видимых элементов для адаптации. Проверьте исходную сцену.");
        var i,j,g,occupied=0,gap=Math.min(area*.038,area*.16/bands.length);
        for(i=0;i<bands.length;i++)occupied+=bands[i].bottom-bands[i].top;
        var zoom=Math.min(.975,(area*.93-gap*(bands.length-1))/occupied);
        var y=(area-occupied*zoom-gap*(bands.length-1))/2;
        scene.height=area;
        for(i=0;i<bands.length;i++){
            g=bands[i];
            var move=scene.layers.addShape();
            move.name="Адаптация · группа "+(i+1);
            move.comment=chatFitTag+"group";
            move.moveToEnd();
            webTransform(move,[w/2,g.top],[w/2,y],[zoom*100,zoom*100]);
            if(bands.length===1 && zoom<.83 && analysis.maxHeight>0){
                // A scrolling page needs a travelling viewport. For other
                // moving groups follow only when a static fit wastes space.
                var track=g.roots[0].transform.position,end=scene.duration-scene.frameDuration;
                var from=track.valueAtTime(0,false)[1],travel=track.valueAtTime(end,false)[1]-from;
                var scrolling=g.roots.length===1 && Math.abs(travel)>originalHeight*.28 &&
                    analysis.maxHeight>originalHeight*.9 && g.roots[0].comment.indexOf("/null")>0;
                var fit=scrolling ? .88:Math.min(.95,area*.916/analysis.maxHeight);
                if(fit>zoom*1.07){
                    move.transform.scale.setValue(webNativeVector(move.transform.scale,[fit*100,fit*100],100));
                    var pos=move.transform.position;
                    for(var f=0;f<analysis.frames.length;f++){
                        var frame=analysis.frames[f],dy;
                        if(scrolling){
                            var progress=Math.max(0,Math.min(1,(track.valueAtTime(frame.time,false)[1]-from)/travel));
                            // Keep the opening heading readable, then follow
                            // the page. Leave the last row above the seam.
                            var u=Math.max(0,Math.min(1,(progress-.13)/.87));
                            var shift=area-fit*originalHeight;
                            dy=(travel<0?u:1-u)*shift+(travel<0?1:-1)*area*.072;
                        }else{
                            var low=area*.04-(frame.top-g.top)*fit,high=area*.96-(frame.bottom-g.top)*fit;
                            dy=Math.max(low,Math.min(high,(area-occupied*fit)/2));
                        }
                        pos.setValueAtTime(frame.time,webNativeVector(pos,[w/2,dy],0));
                        pos.setSpatialAutoBezierAtKey(pos.numKeys,false);
                        var tangent=webNativeVector(pos,[0,0],0);
                        pos.setSpatialTangentsAtKey(pos.numKeys,tangent,tangent);
                    }
                }
            }
            for(j=0;j<g.roots.length;j++)g.roots[j].setParentWithJump(move);
            y+=(g.bottom-g.top)*zoom+gap;
        }
        return zoom;
    }
    function chatFitSource(r,source){
        return r.kind==="motion" && !r.nativeSplit && source instanceof CompItem &&
            source.comment===chatFitTag+r.layer.source.id;
    }
    function chatAdapt(comp,r,media,created,edits){
        var source=r.layer.source,w=comp.width,area=Math.floor(comp.height/2);
        var old=media.transform,backup={layer:media,source:media.source,anchor:old.anchorPoint.value,
            position:old.position.value,scale:old.scale.value};
        if(edits)edits.push(backup);
        if(r.kind==="motion"){
            var fitted=source.duplicate();created.push(fitted);
            fitted.comment=chatFitTag+source.id;fitted.name="50/50 · "+source.name;
            chatReframe(fitted,area);
            media.replaceSource(fitted,false);
            webTransform(media,[0,0],[0,0],[100,100]);
        }else{
            // Preserve the site's camera path and its focal centre. The lower
            // part is covered by the masked presenter above the media layer.
            var k=Math.max(w*comp.pixelAspect/(source.width*source.pixelAspect),area/source.height);
            webTransform(media,[source.width/2,source.height/2],[w/2,area/2],[100*k,100*k]);
        }
    }
    function chatLegacy(r){
        if(!r.overlay || r.nativeSplit)return false;
        if(r.overlay.source.numLayers!==3 || r.overlay.source.usedIn.length!==1)return false;
        var media=r.overlay.source.layer(2),source=r.layer.source;
        if(!(source instanceof CompItem) || media.source!==source)return false;
        var w=r.overlay.source.width,h=Math.floor(r.overlay.source.height/2);
        var zoom=100*Math.min(w*r.overlay.source.pixelAspect/(source.width*source.pixelAspect),h/source.height);
        return media.comment===chatTag+r.layer.id+":media" && !media.locked && webCleanLayer(media) &&
            webStaticTransform(media,[source.width/2,source.height/2],[w/2,h/2],[zoom,zoom]);
    }
    function chatAudit(comp,scan,items,speaker){
        var report={checked:0,split:0,adapted:0,review:[],small:[],clipped:[]};
        for(var i=0;i<items.length;i++){
            var n=Number(items[i]),r=scan.list[n-1],l=r.layer,o=r.overlay;
            if(r.split)report.split++;
            if(r.nativeSplit && r.split){
                var presenter=l.source.layer(1);
                if(!presenter.enabled || presenter.audioEnabled || !presenter.source ||
                    (speaker>0 && presenter.source!==layerWithId(comp,speaker).source) ||
                    (r.media && (!r.media.enabled || (r.media.hasAudio && r.media.audioEnabled))))
                    report.review.push(n);
                if(r.kind==="motion"){
                    var original=chatMeasure(l.source,Math.floor(comp.height/2));
                    if(original.small)report.small.push(n);
                    if(original.clipped)report.clipped.push(n);
                    if((!original.bands.length || original.small || original.clipped) &&
                        report.review[report.review.length-1]!==n)report.review.push(n);
                }
            }
            if(o && o.enabled){
                var box=o.source,media=box.layer(r.nativeSplit?1:2);
                if(!media.enabled || (media.hasAudio && media.audioEnabled) ||
                    (media.source!==(r.media?r.media.source:l.source) && !chatFitSource(r,media.source)) ||
                    o.transform.opacity.valueAtTime((l.inPoint+l.outPoint)/2,false)<99 ||
                    o.transform.opacity.expressionError || Math.abs(o.inPoint-l.inPoint)>.0001 || Math.abs(o.outPoint-l.outPoint)>.0001 ||
                    (r.split && !validSplitSpeaker(box,speaker,comp,l.inPoint,l.outPoint-l.inPoint)))
                    fail("CHAT_CHANGED","Не прошла проверку видимость или синхронизация вставки №"+n+".");
                if(chatFitSource(r,media.source)){
                    if(media.source.height!==Math.floor(comp.height/2) || media.source.width!==comp.width)
                        fail("CHAT_CHANGED","Неверный размер графики во вставке №"+n+".");
                    var a=chatMeasure(media.source,media.source.height);
                    if(!a.bands.length)fail("CHAT_EMPTY","После адаптации сцена №"+n+" пуста.");
                    if(a.small)report.small.push(n);
                    if(a.clipped)report.clipped.push(n);
                    if(a.small || a.clipped || a.span<.57)report.review.push(n);
                    report.adapted++;
                }else if(r.split && media.source.width*media.transform.scale.value[0]/100*media.source.pixelAspect/comp.pixelAspect<comp.width-.5)
                    report.review.push(n);
            }
            report.checked++;
        }
        return report;
    }
    function chatBox(comp,r,speaker,created){
        var l=r.layer,start=l.inPoint,d=l.outPoint-start,w=comp.width,h=comp.height,cut=Math.floor(h/2);
        var timing={startSeconds:start,endSeconds:l.outPoint,durationSeconds:d};
        var tag=chatTag+l.id,box=r.nativeSplit ?
            app.project.items.addComp("Полный кадр · "+l.id,w,h,comp.pixelAspect,d,comp.frameRate):
            makeSplit(comp,layerWithId(comp,speaker),timing,"chat-"+l.id,"split",null);
        if(!box)fail("CHAT_SPEAKER","Не удалось разместить спикера. Проверьте слой и его границы.");
        created.push(box);box.comment=tag;
        var source=r.media?r.media.source:l.source,media=addSplitMedia(box,source);
        media.startTime=l.startTime-start;media.inPoint=0;media.outPoint=d;
        var area=r.nativeSplit?h:cut,sw=source.width,sh=r.nativeSplit&&!r.media?cut:source.height;
        var zoom=100*(source instanceof CompItem ? Math.min : Math.max)(w*comp.pixelAspect/(sw*source.pixelAspect),area/sh);
        webTransform(media,[sw/2,sh/2],[w/2,area/2],[zoom,zoom]);
        if(!r.nativeSplit && source instanceof CompItem)chatAdapt(comp,r,media,created,null);
        if(r.nativeSplit&&!r.media){
            // Keep only the original upper graphic, without the embedded presenter.
            var mask=media.property("ADBE Mask Parade").addProperty("ADBE Mask Atom"),shape=new Shape();
            shape.vertices=[[0,0],[sw,0],[sw,sh],[0,sh]];shape.closed=true;
            mask.property("ADBE Mask Shape").setValue(shape);
        }
        var bg=box.layers.addShape(),shapes=bg.property("ADBE Root Vectors Group");
        shapes.addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([w,h]);
        shapes.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue([.06,.065,.075]);
        bg.moveToEnd();
        var outer=comp.layers.add(box);created.push(outer);outer.comment=tag;
        setSplitLayer(outer,timing);outer.moveBefore(l);
        // AE maintains this layer reference across reordering and clears it on deletion.
        var control=outer.property("ADBE Effect Parade").addProperty("ADBE Layer Control");
        control.name="AI B-roll source";control.property(1).setValue(l.index);
        outer.property("ADBE Transform Group").property("ADBE Opacity").expression=
            'var src=effect("AI B-roll source")(1);src && src.active ? 100 : 0';
        if(!r.nativeSplit && !validSplitSpeaker(box,speaker,comp,start,d))
            fail("CHAT_CHANGED","Не удалось проверить спикера в 50/50.");
        return outer;
    }
    function validSplitSpeaker(box,speaker,comp,start,d){
        var view=box.layer(1),stamp=filmPresenter(comp,speaker,null,start,d);
        return !!stamp && view.enabled && view.source===layerWithId(comp,speaker).source && !view.audioEnabled &&
            view.comment===splitTag("chat-"+box.comment.substring(chatTag.length))+":speaker:"+stamp;
    }
    $.aiBroll.chatLayouts=function(id,file,speechId,mode,selection,token){
        return respond(function(){
            var comp=chatMaster(id,file),speaker=Number(speechId),scan=chatScan(comp,speaker);
            if(mode==="inspect")return scan.data;
            if(!scan.list.length || token!==scan.data.token || !/^(alternate|alternateFull|full|split|audit)$/.test(mode))
                fail("CHAT_CHANGED","Набор вставок изменился. Повторите запрос.");
            var jobs=[],i,j,l,r,split,seen={},items=selection==="all"?[]:selection.split(",");
            if(selection==="all")for(i=0;i<scan.list.length;i++)items.push(i+1);
            items.sort(function(a,b){return Number(a)-Number(b);});
            for(i=0;i<items.length;i++){
                j=Number(items[i])-1;r=scan.list[j];
                if(!r || seen[j])fail("CHAT_SELECTION","Проверьте номера вставок.");
                seen[j]=true;l=r.layer;
                if(mode==="audit")continue;
                split=mode==="split" || (mode==="alternate" && i%2===0) || (mode==="alternateFull" && i%2===1);
                var upgrade=split && chatLegacy(r);
                if(split===r.split && !upgrade)continue;
                if(l.locked || !webCleanLayer(l) || l.isTrackMatte || l.stretch!==100 || l.id===speaker)
                    fail("CHAT_CHANGED","Проверьте блокировку, эффекты и маски вставки №"+(j+1)+".");
                var o=r.overlay,d=l.outPoint-l.inPoint;
                if(split && !filmPresenter(comp,speaker,null,l.inPoint,d))
                    fail("CHAT_SPEAKER","Для 50/50 нужен видеослой спикера, перекрывающий вставку №"+(j+1)+".");
                if(o && (o.locked || o.index!==l.index-1 || Math.abs(o.inPoint-l.inPoint)>.0001 || Math.abs(o.outPoint-l.outPoint)>.0001 ||
                    !o.source.numLayers || (o.source.layer(r.nativeSplit?1:2).source!==(r.media?r.media.source:l.source) &&
                    !chatFitSource(r,o.source.layer(r.nativeSplit?1:2).source)) ||
                    (split&&!validSplitSpeaker(o.source,speaker,comp,l.inPoint,d))))
                    fail("CHAT_CHANGED","Раскладка №"+(j+1)+" изменена вручную или устарела. Проверьте её в AE.");
                jobs.push({index:j,row:r,split:split,upgrade:upgrade});
            }
            if(!jobs.length){scan.data.audit=chatAudit(comp,scan,items,speaker);return scan.data;}
            var created=[],changed=[],edits=[];
            app.beginUndoGroup("AI B-roll · раскладки");
            try{
                for(i=0;i<jobs.length;i++){
                    r=jobs[i].row;
                    if(r.overlay){
                        if(jobs[i].upgrade)chatAdapt(comp,r,r.overlay.source.layer(2),created,edits);
                        if(r.split!==jobs[i].split){changed.push(r.overlay);r.overlay.enabled=!r.overlay.enabled;}
                    }
                    else chatBox(comp,r,speaker,created);
                }
                var snapshot=chatScan(comp,speaker),after=snapshot.data;
                for(i=0;i<jobs.length;i++){
                    var row=after.rows[jobs[i].index];
                    if(!row || row.id!==jobs[i].row.layer.id || row.split!==jobs[i].split)
                        fail("CHAT_CHANGED","AE не подтвердил раскладку.");
                }
                after.audit=chatAudit(comp,snapshot,items,speaker);
                return after;
            }catch(e){
                for(i=edits.length-1;i>=0;i--)try{
                    var edit=edits[i];
                    if(edit.layer.source!==edit.source)edit.layer.replaceSource(edit.source,false);
                    webTransform(edit.layer,edit.anchor,edit.position,edit.scale);
                }catch(ignoreEdit){}
                for(i=created.length-1;i>=0;i--)try{created[i].remove();}catch(ignore){}
                for(i=changed.length-1;i>=0;i--)try{changed[i].enabled=!changed[i].enabled;}catch(ignore2){}
                throw e;
            }finally{app.endUndoGroup();}
        });
    };
    function plannedLayerInfo(layer, frameDuration) {
        var source = layer instanceof AVLayer ? layer.source : null;
        var file = source instanceof FootageItem ? source.file : null;
        var comment = typeof layer.comment === "string" ? layer.comment : "";
        var signature = /^AI_BROLL_COMMAND_ID:([A-Za-z0-9_-]{8,80})$/.exec(comment);
        var media=signature && splitMedia(source,signature[1]);
        var asset=media ? media.source : source;
        if(media && asset instanceof FootageItem)file=asset.file;
        var transform = layer instanceof AVLayer ? (media || layer).property("ADBE Transform Group") : null;
        var position = transform && transform.property("ADBE Position");
        var scale = transform && transform.property("ADBE Scale");
        return {
            id: layer.id,
            index: layer.index,
            name: layer.name,
            sourceItemId: source ? source.id : null,
            path: file ? file.fsName : null,
            sourcePath: file ? file.fsName : null,
            comment: comment,
            commandId: signature ? signature[1] : null,
            startFrame: Math.round(layer.inPoint / frameDuration),
            endFrame: Math.round(layer.outPoint / frameDuration),
            startTime: layer.startTime,
            inPoint: layer.inPoint,
            outPoint: layer.outPoint,
            stretch: layer.stretch,
            hasVideo: layer instanceof AVLayer ? layer.hasVideo : false,
            hasAudio: layer instanceof AVLayer ? layer.hasAudio : false,
            audioEnabled: layer instanceof AVLayer ? layer.audioEnabled : false,
            enabled: layer.enabled,
            split: !!media,
            sourceWidth: asset instanceof FootageItem ? asset.width : null,
            sourceHeight: asset instanceof FootageItem ? asset.height : null,
            sourcePixelAspect: asset instanceof FootageItem ? asset.pixelAspect : null,
            position: position && position.value ? [position.value[0], position.value[1]] : null,
            scale: scale && scale.value ? [scale.value[0], scale.value[1]] : null
        };
    }

    function inspectPlannedVideo(comp, speechLayer, file, timing, commandId) {
        var found = null;
        var signature = plannedComment(commandId);
        for (var i = 1; i <= comp.numLayers; i++) {
            var candidate = comp.layer(i);
            if (candidate.comment === signature) {
                if (found !== null) {
                    return { status: "conflict", reason: "DUPLICATE_COMMAND_ID", layer: plannedLayerInfo(candidate, comp.frameDuration) };
                }
                found = candidate;
            }
        }
        if (found === null) {
            // If the ownership comment was removed but the same video still
            // occupies this interval, do not misreport a manually deleted layer.
            for (var j = 1; j <= comp.numLayers; j++) {
                var possible = comp.layer(j);
                var possibleSource = possible instanceof AVLayer ? possible.source : null;
                if(splitSource(possibleSource,commandId))return {status:"conflict",reason:"SPLIT_OWNERSHIP_CHANGED",layer:plannedLayerInfo(possible,comp.frameDuration)};
                var possibleFile = possibleSource instanceof FootageItem ? possibleSource.file : null;
                if (possibleFile && sameWindowsPath(possibleFile.fsName, file.fsName) &&
                        Math.round(possible.inPoint / comp.frameDuration) === timing.startFrame &&
                        Math.round(possible.outPoint / comp.frameDuration) === timing.endFrame) {
                    return { status: "conflict", reason: "MATCHING_LAYER_WITHOUT_COMMAND_ID",
                        layer: plannedLayerInfo(possible, comp.frameDuration) };
                }
            }
            return { status: "absent", reason: null, layer: null };
        }
        var source = found instanceof AVLayer ? found.source : null;
        if(splitSource(source,commandId)){
            if(source.numLayers!==2 || !validSplit(comp,found,speechLayer,commandId,timing))
                return {status:"conflict",reason:"SPLIT_CHANGED",layer:plannedLayerInfo(found,comp.frameDuration)};
            source=splitMedia(source,commandId).source;
        }
        var sourceFile = source instanceof FootageItem ? source.file : null;
        var tolerance = comp.frameDuration * 0.0001;
        if (!(found instanceof AVLayer) || !(source instanceof FootageItem) ||
                source.footageMissing || !source.hasVideo || !sourceFile ||
                !sameWindowsPath(sourceFile.fsName, file.fsName) ||
                found.index >= speechLayer.index || !found.enabled ||
                found.timeRemapEnabled || found.stretch !== 100 ||
                (found.hasAudio && found.audioEnabled) ||
                Math.abs(found.startTime - timing.startSeconds) > tolerance ||
                Math.abs(found.inPoint - timing.startSeconds) > tolerance ||
                Math.abs(found.outPoint - timing.endSeconds) > tolerance) {
            return { status: "conflict", reason: "MANAGED_LAYER_CHANGED", layer: plannedLayerInfo(found, comp.frameDuration) };
        }
        return { status: "present", reason: null, layer: plannedLayerInfo(found, comp.frameDuration) };
    }

    function plannedObservation(comp, speechLayer, file, timing, commandId) {
        var inspected = inspectPlannedVideo(comp, speechLayer, file, timing, commandId);
        return {
            ok: true,
            status: inspected.status,
            reason: inspected.reason,
            targetCompId: comp.id,
            targetLayerId: speechLayer.id,
            startFrame: timing.startFrame,
            endFrame: timing.endFrame,
            startSeconds: timing.startSeconds,
            endSeconds: timing.endSeconds,
            commandId: commandId,
            layer: inspected.layer
        };
    }

    $.aiBroll.readPlannedVideo = function (targetCompId, targetProjectFile, targetLayerId,
            path, startFrame, endFrame, commandIdValue) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, false);
            var speechLayer = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            var timing = plannedFrames(comp, startFrame, endFrame);
            var file = plannedFile(path);
            var commandId = codexCommandId(commandIdValue);
            return plannedObservation(comp, speechLayer, file, timing, commandId);
        });
    };

    $.aiBroll.removePlannedBroll = function (targetCompId, targetProjectFile, targetLayerId,
            expectedStateToken, commandIdValue, managedLayerId, sourceItemId, typeValue, pathValue, removalIdValue) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, true);
            var speech = layerWithId(comp, codexPositiveId(targetLayerId, "речевого слоя"));
            var commandId = codexCommandId(commandIdValue), removalId = codexCommandId(removalIdValue);
            var layerId = codexPositiveId(managedLayerId, "B-roll слоя"), sourceId = codexPositiveId(sourceItemId, "материала");
            var signature = plannedComment(commandId), layer = null, owners = 0, i;
            for (i = 1; i <= comp.numLayers; i++) {
                var candidate = comp.layer(i);
                if (candidate.comment === signature) owners++;
                if (candidate.id === layerId) layer = candidate;
            }
            if (owners > 1 || !layer && owners) fail("BROLL_REMOVE_CONFLICT", "Идентификатор B-roll продублирован или слой заменён. Удаление остановлено.");
            if (plannedContext(comp, speech).stateToken !== String(expectedStateToken)) fail("STALE_CONTEXT", "Композиция изменилась перед удалением B-roll.");
            if (!layer) return { ok: true, status: "absent", commandId: commandId, removalId: removalId };
            if (layer.id === speech.id || layer.locked || layer.comment !== signature || !(layer instanceof AVLayer) || !layer.source || layer.source.id !== sourceId)
                fail("BROLL_REMOVE_CONFLICT", "Не подтверждена принадлежность слоя этому B-roll.");
            var owner=layer.source,source=owner;
            if(splitSource(owner,commandId)){
                var nested=splitMedia(owner,commandId);
                if(!nested || !nested.source)fail("BROLL_REMOVE_CONFLICT","Изменён источник раскладки 50/50.");
                source=nested.source;
            }
            if (String(typeValue) === "web_scene") {
                if (!(source instanceof CompItem) || source.comment !== "AI_WEB_SCENE:" + commandId + ":scene") fail("BROLL_REMOVE_CONFLICT", "Не подтверждена принадлежность web-сцены.");
            } else if (!(source instanceof FootageItem) || !source.file || !sameWindowsPath(source.file.fsName, String(pathValue))) {
                fail("BROLL_REMOVE_CONFLICT", "Источник B-roll изменился. Удаление остановлено.");
            }
            for (i = 1; i <= comp.numLayers; i++) if (comp.layer(i).parent === layer) fail("BROLL_HAS_DEPENDENTS", "К B-roll привязаны другие слои. Сначала отсоедините их в AE.");
            var undoOpen = false;
            try {
                app.beginUndoGroup("Удалить B-roll"); undoOpen = true;
                layer.remove();
                // Keep shared footage and all files on disk. An unused imported
                // item may be removed without affecting any other composition.
                try { if (owner===source && source instanceof FootageItem && source.usedIn && source.usedIn.length === 0) source.remove(); } catch (_) {}
                return { ok: true, status: "absent", commandId: commandId, removalId: removalId, removedLayerId: layerId };
            } finally { if (undoOpen) app.endUndoGroup(); }
        });
    };

    function overlappingVideoAboveSpeech(comp, speechLayer, timing) {
        var epsilon = comp.frameDuration * 0.000001;
        for (var i = 1; i < speechLayer.index; i++) {
            var layer = comp.layer(i);
            if (layer instanceof AVLayer && !capTag(layer) &&
                    (layer.source instanceof FootageItem || layer.source instanceof CompItem) &&
                    layer.hasVideo && layer.enabled && !layer.adjustmentLayer && !layer.guideLayer &&
                    layer.inPoint < timing.endSeconds - epsilon &&
                    layer.outPoint > timing.startSeconds + epsilon) {
                return layer;
            }
        }
        return null;
    }

    function placePlannedLayer(layer, anchor) {
        layer.moveBefore(anchor);
        if (layer.index + 1 !== anchor.index) {
            fail("BROLL_LAYER_ORDER", "After Effects не подтвердил порядок слоёв. Вставка отменена.");
        }
    }

    $.aiBroll.applyPlannedVideo = function (targetCompId, targetProjectFile, targetLayerId,
            expectedStateToken, path, startFrame, endFrame, commandIdValue, focusXValue, focusYValue, layoutMode) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, true);
            var speechLayer = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            var timing = plannedFrames(comp, startFrame, endFrame);
            var file = plannedFile(path);
            var commandId = codexCommandId(commandIdValue);
            var focusX = cropFocus(focusXValue);
            var focusY = cropFocus(focusYValue);
            var existing = plannedObservation(comp, speechLayer, file, timing, commandId);
            if (existing.status === "present") {
                existing.status = "already_applied";
                return existing;
            }
            if (existing.status === "conflict") {
                fail("BROLL_COMMAND_CONFLICT", "Ранее вставленный B-roll с этим ID изменился или продублирован. Повторная вставка остановлена.");
            }
            var context = plannedContext(comp, speechLayer);
            if (typeof expectedStateToken !== "string" ||
                    context.stateToken !== expectedStateToken) {
                fail("STALE_CONTEXT", "Композиция или исходный слой изменились. Обновите монтажный план перед вставкой.");
            }
            for (var i = 1; i <= comp.numLayers; i++) {
                if (comp.layer(i).solo) {
                    fail("BROLL_SOLO_CONFLICT", "В композиции включён Solo. Отключите его и проверьте видимость B-roll перед вставкой.");
                }
            }
            var anchor = overlappingVideoAboveSpeech(comp, speechLayer, timing) || speechLayer;
            file = videoFile(file.fsName);
            var options = new ImportOptions(file);
            options.sequence = false;
            if (!options.canImportAs(ImportAsType.FOOTAGE)) {
                fail("IMPORT_UNSUPPORTED", "After Effects не может импортировать скачанное видео как видеоматериал.");
            }
            options.importAs = ImportAsType.FOOTAGE;
            var footage = null;
            var layer = null;
            var undoOpen = false;
            var result = null;
            try {
                app.beginUndoGroup("AI B-Roll Assistant: planned video");
                undoOpen = true;
                footage = app.project.importFile(options);
                validateFootage(footage);
                if (footage.duration + comp.frameDuration * 0.0001 < timing.durationSeconds) {
                    fail("VIDEO_TOO_SHORT", "Скачанное видео короче утверждённого интервала. Оно не будет растянуто или зациклено.");
                }
                var box=makeSplit(comp,speechLayer,timing,commandId,layoutMode,footage);
                var inside=box ? addSplitMedia(box,footage) : null;
                layer = comp.layers.add(box || footage);
                if (!layer) {
                    fail("LAYER_CREATE_FAILED", "After Effects не смог создать слой B-roll.");
                }
                layer.startTime = timing.startSeconds;
                layer.inPoint = timing.startSeconds;
                layer.outPoint = timing.endSeconds;
                if(box)setSplitLayer(layer,timing);
                var framing = fitCover(inside || layer, footage, box ? upperFrame(comp) : comp, focusX, focusY);
                var appliedTransform = (inside || layer).property("ADBE Transform Group");
                var appliedPosition = appliedTransform && appliedTransform.property("ADBE Position");
                var appliedScale = appliedTransform && appliedTransform.property("ADBE Scale");
                if (!appliedPosition || !appliedScale || !appliedPosition.value || !appliedScale.value ||
                        Math.abs(appliedPosition.value[0] - framing.position[0]) > 0.01 ||
                        Math.abs(appliedPosition.value[1] - framing.position[1]) > 0.01 ||
                        Math.abs(appliedScale.value[0] - framing.scale[0]) > 0.01 ||
                        Math.abs(appliedScale.value[1] - framing.scale[1]) > 0.01) {
                    fail("CROP_VERIFY_FAILED", "After Effects не подтвердил масштаб и положение B-roll.");
                }
                if (layer.hasAudio) {
                    layer.audioEnabled = false;
                    if (layer.audioEnabled) {
                        fail("AUDIO_DISABLE_FAILED", "Не удалось выключить звук нового B-roll.");
                    }
                }
                placePlannedLayer(layer, anchor);
                layer.name = "AI B-roll: " + footage.name;
                layer.comment = plannedComment(commandId);
                result = plannedObservation(comp, speechLayer, file, timing, commandId);
                if (result.status !== "present") {
                    fail("BROLL_VERIFY_FAILED", "After Effects не подтвердил параметры нового слоя. Проверьте композицию и Undo.");
                }
            } catch (insertError) {
                var cleanupProblems = removeNewObjects(layer, footage, box);
                var detail = messageOf(insertError);
                if (cleanupProblems.length > 0) {
                    detail += " Часть изменений осталась в проекте (" + cleanupProblems.join("; ") + "). Используйте Undo для отката.";
                }
                fail(insertError && insertError.code ? insertError.code : "INSERT_FAILED", detail);
            } finally {
                if (undoOpen) {
                    app.endUndoGroup();
                }
            }
            result.status = "applied";
            return result;
        });
    };

    function plannedImageFile(path, widthValue, heightValue) {
        if (typeof path !== "string" || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path) ||
                (!/^[A-Za-z]:[\\\/]/.test(path) && !/^\\\\[^\\]+\\[^\\]+\\/.test(path))) {
            fail("INVALID_IMAGE_FILE", "Нужен абсолютный путь к подготовленному PNG.");
        }
        var file = new File(path);
        if (!/\.png$/i.test(file.name) || String(widthValue) !== "1080" || String(heightValue) !== "1920") {
            fail("INVALID_IMAGE_FILE", "Нужен подготовленный PNG размером 1080×1920.");
        }
        return file;
    }

    function plannedImageObservation(comp, speech, file, timing, commandId) {
        var result = plannedObservation(comp, speech, file, timing, commandId);
        result.materialType = "image";
        result.expectedWidth = 1080; result.expectedHeight = 1920;
        if (result.status !== "present") { return result; }
        var outer=layerWithId(comp,result.layer.id);
        var layer=splitMedia(outer.source,commandId) || outer,footage=layer.source;
        if(result.layer.split)comp=upperFrame(comp);
        var transform = layer.property("ADBE Transform Group");
        var anchor = transform.property("ADBE Anchor Point"), position = transform.property("ADBE Position");
        var scale = transform.property("ADBE Scale"), rotation = transform.property("ADBE Rotate Z");
        var opacity = transform.property("ADBE Opacity");
        var ratio = Math.max(comp.width * comp.pixelAspect / footage.width, comp.height / footage.height);
        var properties = [anchor, position, scale, rotation, opacity], staticTransform = true;
        for (var i = 0; i < properties.length; i++) {
            if (!properties[i] || properties[i].numKeys !== 0 || properties[i].expressionEnabled) staticTransform = false;
        }
        result.layer.sourceIsStill = !!(footage.mainSource && footage.mainSource.isStill);
        result.layer.staticTransform = staticTransform;
        if (!result.layer.sourceIsStill || footage.width !== 1080 || footage.height !== 1920 ||
                footage.pixelAspect !== 1 || footage.useProxy || layer.threeDLayer || layer.parent ||
                !staticTransform || !anchor.value || !position.value || !scale.value ||
                Math.abs(anchor.value[0] - 540) > 0.01 || Math.abs(anchor.value[1] - 960) > 0.01 ||
                Math.abs(position.value[0] - comp.width / 2) > 0.01 ||
                Math.abs(position.value[1] - comp.height / 2) > 0.01 ||
                Math.abs(scale.value[0] - ratio * 100) > 0.01 ||
                Math.abs(scale.value[1] - ratio * 100) > 0.01 ||
                Math.abs(rotation.value) > 0.001 || Math.abs(opacity.value - 100) > 0.001) {
            result.status = "conflict"; result.reason = "IMAGE_LAYER_CHANGED";
        }
        return result;
    }

    $.aiBroll.readPlannedImage = function (targetCompId, targetProjectFile, targetLayerId,
            path, startFrame, endFrame, commandIdValue, widthValue, heightValue) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, false);
            var speech = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            return plannedImageObservation(comp, speech, plannedImageFile(path, widthValue, heightValue),
                plannedFrames(comp, startFrame, endFrame), codexCommandId(commandIdValue));
        });
    };

    $.aiBroll.applyPlannedImage = function (targetCompId, targetProjectFile, targetLayerId,
            expectedStateToken, path, startFrame, endFrame, commandIdValue, widthValue, heightValue, layoutMode) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, true);
            var speech = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            var timing = plannedFrames(comp, startFrame, endFrame);
            var file = plannedImageFile(path, widthValue, heightValue), commandId = codexCommandId(commandIdValue);
            var existing = plannedImageObservation(comp, speech, file, timing, commandId);
            if (existing.status === "present") { existing.status = "already_applied"; return existing; }
            if (existing.status === "conflict") fail("IMAGE_COMMAND_CONFLICT", "Ранее вставленное изображение изменилось. Повторная вставка остановлена.");
            if (typeof expectedStateToken !== "string" || plannedContext(comp, speech).stateToken !== expectedStateToken)
                fail("STALE_CONTEXT", "Композиция или исходный слой изменились. Обновите план перед вставкой.");
            for (var i = 1; i <= comp.numLayers; i++) if (comp.layer(i).solo)
                fail("BROLL_SOLO_CONFLICT", "В композиции включён Solo. Проверьте видимость изображения перед вставкой.");
            var anchor = overlappingVideoAboveSpeech(comp, speech, timing) || speech;
            if (!file.exists || file.length < 24) fail("IMAGE_FILE_MISSING", "Подготовленный PNG не найден или повреждён.");
            var options = new ImportOptions(file); options.sequence = false;
            if (!options.canImportAs(ImportAsType.FOOTAGE)) fail("IMPORT_UNSUPPORTED", "After Effects не может импортировать PNG.");
            options.importAs = ImportAsType.FOOTAGE;
            var footage = null, layer = null, undoOpen = false, result = null;
            try {
                app.beginUndoGroup("AI B-Roll Assistant: static image"); undoOpen = true;
                footage = app.project.importFile(options);
                if (!(footage instanceof FootageItem) || footage.footageMissing || !footage.hasVideo ||
                        !footage.mainSource || !footage.mainSource.isStill || footage.width !== 1080 ||
                        footage.height !== 1920 || footage.pixelAspect !== 1 || footage.useProxy)
                    fail("IMAGE_IMPORT_MISMATCH", "After Effects не подтвердил неподвижный PNG 1080×1920.");
                var box=makeSplit(comp,speech,timing,commandId,layoutMode,null);
                var inside=box ? addSplitMedia(box,footage) : null;
                layer=box ? comp.layers.add(box) : comp.layers.add(footage, comp.duration);
                if (!layer) fail("LAYER_CREATE_FAILED", "After Effects не смог создать слой изображения.");
                layer.startTime = timing.startSeconds; layer.inPoint = timing.startSeconds; layer.outPoint = timing.endSeconds;
                if(box)setSplitLayer(layer,timing);
                fitCover(inside || layer, footage, box ? upperFrame(comp) : comp, 0.5, 0.5);
                if (layer.hasAudio) layer.audioEnabled = false;
                placePlannedLayer(layer, anchor);
                layer.name = "AI Image: " + footage.name;
                layer.comment = plannedComment(commandId);
                result = plannedImageObservation(comp, speech, file, timing, commandId);
                if (result.status !== "present") fail("IMAGE_VERIFY_FAILED", "After Effects не подтвердил параметры изображения.");
            } catch (error) {
                var cleanup = removeNewObjects(layer, footage, box), detail = messageOf(error);
                if (cleanup.length) detail += " Часть изменений осталась в проекте. Используйте Undo: " + cleanup.join("; ");
                fail(error && error.code ? error.code : "IMAGE_INSERT_FAILED", detail);
            } finally { if (undoOpen) app.endUndoGroup(); }
            result.status = "applied"; return result;
        });
    };

    // Close a short gap between two already verified, adjacent managed layers.
    // Speech alignment and the next layer stay untouched. The Helper updates
    // its saved plan only after reading this layer and the composition again.
    $.aiBroll.extendPlannedVideo = function (targetCompId, targetProjectFile, targetLayerId,
            expectedStateToken, path, startFrame, oldEndFrame, newEndFrame,
            commandIdValue, nextPath, nextStartFrame, nextEndFrame, nextCommandIdValue) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, true);
            var speechLayer = layerWithId(comp, codexPositiveId(targetLayerId, "слоя"));
            var oldTiming = plannedFrames(comp, startFrame, oldEndFrame);
            var newTiming = plannedFrames(comp, startFrame, newEndFrame);
            var nextTiming = plannedFrames(comp, nextStartFrame, nextEndFrame);
            var file = plannedFile(path);
            var followingFile = plannedFile(nextPath);
            var commandId = codexCommandId(commandIdValue);
            var followingId = codexCommandId(nextCommandIdValue);
            if (newTiming.endFrame !== nextTiming.startFrame ||
                    newTiming.endFrame - oldTiming.endFrame > 3 ||
                    newTiming.endFrame <= oldTiming.endFrame ||
                    commandId === followingId) {
                fail("INVALID_SEAM", "Можно сомкнуть только соседние B-roll с разрывом не больше трёх кадров.");
            }
            var next = inspectPlannedVideo(comp, speechLayer, followingFile, nextTiming, followingId);
            if (next.status !== "present") {
                fail("NEXT_BROLL_CHANGED", "Следующий B-roll отсутствует или изменён. Разрыв не исправлен.");
            }
            var already = plannedObservation(comp, speechLayer, file, newTiming, commandId);
            if (already.status === "present") {
                already.status = "already_applied";
                return already;
            }
            var previous = inspectPlannedVideo(comp, speechLayer, file, oldTiming, commandId);
            if (previous.status !== "present" || already.status !== "conflict" ||
                    !already.layer || already.layer.id !== previous.layer.id) {
                fail("BROLL_COMMAND_CONFLICT", "Предыдущий B-roll изменился или продублирован. Разрыв не исправлен.");
            }
            var context = plannedContext(comp, speechLayer);
            if (typeof expectedStateToken !== "string" || context.stateToken !== expectedStateToken) {
                fail("STALE_CONTEXT", "Композиция изменилась после проверки. Разрыв не исправлен.");
            }
            var layer = layerWithId(comp, previous.layer.id);
            var media=splitMedia(layer.source,commandId);
            var footage = layer instanceof AVLayer ? (media || layer).source : null;
            if (!(footage instanceof FootageItem) || layer.locked || (media && layer.source.duration+0.0001<newTiming.durationSeconds) ||
                    footage.duration + comp.frameDuration * 0.0001 < newTiming.durationSeconds) {
                fail("VIDEO_TOO_SHORT", "Предыдущий B-roll нельзя продлить: файл слишком короткий или слой заблокирован.");
            }
            var epsilon = comp.frameDuration * 0.000001;
            for (var i = 1; i < speechLayer.index; i++) {
                var other = comp.layer(i);
                if (other !== layer && other instanceof AVLayer && other.hasVideo && other.enabled &&
                        (other.source instanceof FootageItem || other.source instanceof CompItem) &&
                        other.inPoint < newTiming.endSeconds - epsilon &&
                        other.outPoint > oldTiming.endSeconds + epsilon) {
                    fail("BROLL_LAYER_CONFLICT", "На пропущенном интервале уже есть другой видеослой. Разрыв не исправлен.");
                }
            }
            var undoOpen = false;
            try {
                app.beginUndoGroup("AI B-Roll Assistant: close short gap");
                undoOpen = true;
                layer.outPoint = newTiming.endSeconds;
                var result = plannedObservation(comp, speechLayer, file, newTiming, commandId);
                if (result.status !== "present" ||
                        Math.abs(layer.outPoint - newTiming.endSeconds) > comp.frameDuration * 0.0001) {
                    fail("SEAM_VERIFY_FAILED", "After Effects не подтвердил новую границу B-roll.");
                }
                result.status = "applied";
                return result;
            } catch (repairError) {
                var rollbackFailed = false;
                try { layer.outPoint = oldTiming.endSeconds; }
                catch (_) { rollbackFailed = true; }
                var detail = messageOf(repairError);
                if (rollbackFailed) {
                    detail += " Откат границы не подтверждён; проверьте слой и Undo в After Effects.";
                }
                fail(repairError && repairError.code ? repairError.code : "SEAM_REPAIR_FAILED", detail);
            } finally {
                if (undoOpen) app.endUndoGroup();
            }
        });
    };

    $.aiBroll.seekBroll = function (targetCompId, targetProjectFile, frameValue) {
        return respond(function () {
            var comp = codexTargetComp(targetCompId, targetProjectFile, true);
            var frame = codexFrame(frameValue);
            var seconds = frame * comp.frameDuration;
            if (seconds >= comp.duration) {
                fail("OUT_OF_RANGE", "Кадр находится за пределами композиции.");
            }
            comp.time = seconds;
            return { ok: true, targetCompId: comp.id, frame: frame, timeSeconds: comp.time };
        });
    };

    // Web scenes use only trusted numeric tables and ordinary string arguments.
    // No model JSON, browser JavaScript or expressions are evaluated here.
    function webNumber(value, minimum, maximum) {
        var raw = String(value);
        if (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) fail("INVALID_WEB_COMMAND", "Некорректное число web-сцены.");
        var n = Number(raw);
        if (!isFinite(n) || n < minimum || n > maximum) fail("INVALID_WEB_COMMAND", "Параметр web-сцены вне допустимого диапазона.");
        return n;
    }
    function webRows(value, count, maximum) {
        var raw = String(value), result = [];
        if (raw.length > 500000) fail("INVALID_WEB_COMMAND", "Слишком большая команда web-сцены.");
        if (!raw) return result;
        var rows = raw.split(";");
        if (rows.length > maximum) fail("INVALID_WEB_COMMAND", "Слишком много ключей или областей web-сцены.");
        for (var i = 0; i < rows.length; i++) {
            var cells = rows[i].split(","), values = [];
            if (cells.length !== count) fail("INVALID_WEB_COMMAND", "Некорректная таблица web-сцены.");
            for (var j = 0; j < count; j++) values.push(webNumber(cells[j], -100000, 100000));
            result.push(values);
        }
        return result;
    }
    function webSpec(args, active) {
        if (args.length !== 22 && args.length !== 24) fail("INVALID_WEB_COMMAND", "Неполная команда web-сцены.");
        var comp = codexTargetComp(args[0], args[1], active);
        if (Math.abs(comp.pixelAspect-1)>0.0001) fail("WEB_PIXEL_ASPECT_UNSUPPORTED", "Web-сцены пока поддерживают композиции с квадратным пикселем.");
        var speech = layerWithId(comp, codexPositiveId(args[2], "слоя"));
        var timing = plannedFrames(comp, args[5], args[6]);
        var commandId = codexCommandId(args[7]);
        var file = new File(String(args[4]));
        if (!/^[A-Za-z]:[\\\/]/.test(String(args[4])) || /[\x00-\x1f]/.test(String(args[4])) || !/\.png$/i.test(file.name)) fail("INVALID_WEB_FILE", "Нужен локальный PNG web-сцены.");
        var width = webNumber(args[9], 1, 16384), height = webNumber(args[10], 1, 16384);
        var x = webNumber(args[11], 0, comp.width), y = webNumber(args[12], 0, comp.height);
        var w = webNumber(args[13], 1, comp.width), h = webNumber(args[14], 1, comp.height);
        if (width !== Math.floor(width) || height !== Math.floor(height) || w !== Math.floor(w) || h !== Math.floor(h) ||
                width * height > 33554432 || x + w > comp.width || y + h > comp.height) fail("INVALID_WEB_COMMAND", "Неверные размеры web-сцены.");
        var keys = webRows(args[15], 5, 3601), total = timing.endFrame - timing.startFrame;
        var motionMode = args.length === 24 ? String(args[23]) : "linear";
        if (motionMode !== "linear" && motionMode !== "smoothstep") fail("INVALID_WEB_COMMAND", "Неизвестный способ движения web-сцены.");
        if ((motionMode === "linear" ? keys.length !== total + 1 : keys.length < 2 || keys.length > total + 1) || total * comp.frameDuration > 30 || keys[0][0] !== 0 || keys[keys.length-1][0] !== total) fail("INVALID_WEB_COMMAND", "Неверное число кадров web-сцены.");
        for (var k = 0; k < keys.length; k++) {
            var row = keys[k], scale = row[3] / 100;
            if (row[0] !== Math.floor(row[0]) || row[0] < 0 || row[0] > total || (k > 0 && row[0] <= keys[k-1][0]) || (motionMode === "linear" && row[0] !== k) || scale <= 0 || scale > 1.001 || Math.abs(row[3] - row[4]) > 0.001 ||
                    row[1] > 0.01 || row[2] > 0.01 || row[1] + width * scale < w - 0.01 || row[2] + height * scale < h - 0.01)
                fail("WEB_EMPTY_EDGE", "Преобразования web-сцены оставляют пустой край или искажают PNG.");
        }
        var style = String(args[16]), accentFrame = webNumber(args[17], 0, total - 1), rects = webRows(args[18], 4, 12);
        if ((style !== "none" && style !== "underline" && style !== "box" && style !== "translucent") ||
                (style === "none" ? rects.length !== 0 : rects.length === 0) || accentFrame !== Math.floor(accentFrame)) fail("INVALID_WEB_COMMAND", "Некорректное выделение web-сцены.");
        var revealFrames = args.length === 24 ? webNumber(args[22], 0, total-1-accentFrame) : 0;
        if (revealFrames !== Math.floor(revealFrames) || (style === "none" && revealFrames !== 0)) fail("INVALID_WEB_COMMAND", "Некорректная длительность появления выделения.");
        for (var r = 0; r < rects.length; r++) {
            var rr = rects[r];
            if (rr[0] < 0 || rr[1] < 0 || rr[2] <= 0 || rr[3] <= 0 || rr[0] + rr[2] > width || rr[1] + rr[3] > height) fail("INVALID_WEB_COMMAND", "Выделение выходит за PNG.");
        }
        var colors = webRows(args[19], 3, 1);
        if (colors.length !== 1) fail("INVALID_WEB_COMMAND", "Некорректный цвет выделения.");
        for (var c = 0; c < 3; c++) if (colors[0][c] < 0 || colors[0][c] > 1) fail("INVALID_WEB_COMMAND", "Некорректный цвет выделения.");
        return { comp: comp, speech: speech, timing: timing, expected: String(args[3]), file: file, commandId: commandId,
            width: width, height: height, x: x, y: y, w: w, h: h, keys: keys, style: style,
            accentFrame: accentFrame, revealFrames: revealFrames, motionMode: motionMode, rects: rects, color: colors[0], stroke: webNumber(args[20], 1, 40), opacity: webNumber(args[21], 1, 35) };
    }
    function webTag(id, role) { return "AI_WEB_SCENE:" + id + ":" + role; }
    function webNativeVector(property, value, third) {
        var result = [value[0], value[1]];
        if (property.value && property.value.length === 3) result.push(third);
        return result;
    }
    function webNativeColor(property, value) {
        var result = [value[0], value[1], value[2]];
        if (property.value && property.value.length === 4) result.push(1);
        return result;
    }
    function webTransform(layer, anchor, position, scale) {
        var t = layer.property("ADBE Transform Group");
        t.property("ADBE Anchor Point").setValue(webNativeVector(t.property("ADBE Anchor Point"),anchor,0));
        t.property("ADBE Position").setValue(webNativeVector(t.property("ADBE Position"),position,0));
        t.property("ADBE Scale").setValue(webNativeVector(t.property("ADBE Scale"),scale,100));
    }
    function webEqual(a, b, tolerance) {
        if (!a || a.length !== b.length) return false;
        for (var i = 0; i < b.length; i++) if (Math.abs(a[i] - b[i]) > tolerance) return false;
        return true;
    }
    function webVertices(spec, rectangle) {
        var x = rectangle[0], y = rectangle[1], w = rectangle[2], h = rectangle[3];
        return spec.style === "underline" ? [[x, y + h], [x + w, y + h]] : [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
    }
    function webStaticVector(property, value, third) {
        return property && property.numKeys === 0 && !property.expressionEnabled && webEqual(property.value,webNativeVector(property,value,third),0.001);
    }
    function webStaticNumber(property, value, tolerance) {
        return property && property.numKeys===0 && !property.expressionEnabled && typeof property.value==="number" && isFinite(property.value) && Math.abs(property.value-value)<(tolerance||0.001);
    }
    function webStaticColor(property, value) {
        return property && property.numKeys===0 && !property.expressionEnabled && webEqual(property.value,webNativeColor(property,value),0.001);
    }
    function webRevealKeys(property, spec, epsilon) {
        return property && !property.expressionEnabled && property.numKeys === 2 &&
            Math.abs(property.keyTime(1)-spec.accentFrame*spec.comp.frameDuration)<epsilon &&
            Math.abs(property.keyTime(2)-(spec.accentFrame+spec.revealFrames)*spec.comp.frameDuration)<epsilon &&
            property.keyValue(1) === 0 && property.keyValue(2) === 100 &&
            property.keyInInterpolationType(1) === KeyframeInterpolationType.LINEAR && property.keyOutInterpolationType(1) === KeyframeInterpolationType.LINEAR &&
            property.keyInInterpolationType(2) === KeyframeInterpolationType.LINEAR && property.keyOutInterpolationType(2) === KeyframeInterpolationType.LINEAR;
    }
    function webSetReveal(property, spec) {
        property.setValueAtTime(spec.accentFrame*spec.comp.frameDuration,0);
        property.setValueAtTime((spec.accentFrame+spec.revealFrames)*spec.comp.frameDuration,100);
        for (var i=1;i<=2;i++) property.setInterpolationTypeAtKey(i,KeyframeInterpolationType.LINEAR,KeyframeInterpolationType.LINEAR);
    }
    function webMotionInterpolation(property, index, mode, spatial) {
        if (mode === "smoothstep") {
            property.setInterpolationTypeAtKey(index,KeyframeInterpolationType.BEZIER,KeyframeInterpolationType.BEZIER);
            property.setTemporalAutoBezierAtKey(index,false);property.setTemporalContinuousAtKey(index,false);
            var ease=[], count=spatial?1:property.value.length;
            for(var i=0;i<count;i++)ease.push(new KeyframeEase(0,100/3));
            property.setTemporalEaseAtKey(index,ease,ease);
        } else property.setInterpolationTypeAtKey(index,KeyframeInterpolationType.LINEAR,KeyframeInterpolationType.LINEAR);
        if(spatial){property.setSpatialAutoBezierAtKey(index,false);property.setSpatialContinuousAtKey(index,false);property.setSpatialTangentsAtKey(index,webNativeVector(property,[0,0],0),webNativeVector(property,[0,0],0));}
    }
    function webMotionInterpolationMatches(property, index, mode, spatial) {
        var type=mode==="smoothstep"?KeyframeInterpolationType.BEZIER:KeyframeInterpolationType.LINEAR;
        if(property.keyInInterpolationType(index)!==type || property.keyOutInterpolationType(index)!==type)return false;
        if(mode==="smoothstep") {
            if(property.keyTemporalAutoBezier(index) || property.keyTemporalContinuous(index))return false;
            var incoming=property.keyInTemporalEase(index),outgoing=property.keyOutTemporalEase(index),count=spatial?1:property.value.length;
            if(incoming.length!==count || outgoing.length!==count)return false;
            for(var i=0;i<count;i++)if(Math.abs(incoming[i].speed)>0.001 || Math.abs(outgoing[i].speed)>0.001 || Math.abs(incoming[i].influence-100/3)>0.001 || Math.abs(outgoing[i].influence-100/3)>0.001)return false;
        }
        return !spatial || (webEqual(property.keyInSpatialTangent(index),webNativeVector(property,[0,0],0),0.001) && webEqual(property.keyOutSpatialTangent(index),webNativeVector(property,[0,0],0),0.001));
    }
    function webNoAnimation(group) {
        if (!group) return false;
        if (group.expressionEnabled || (typeof group.numKeys==="number" && group.numKeys!==0)) return false;
        if(typeof group.numProperties==="number")for(var i=1;i<=group.numProperties;i++)if(!webNoAnimation(group.property(i)))return false;
        return true;
    }
    function webPlainPaint(paint, filled) {
        if (!paint || !webNoAnimation(paint) || !webStaticNumber(paint.property("ADBE Vector Blend Mode"),1) || !webStaticNumber(paint.property("ADBE Vector Composite Order"),1)) return false;
        if(filled)return webStaticNumber(paint.property("ADBE Vector Fill Rule"),1);
        var dashes=paint.property("ADBE Vector Stroke Dashes"), taper=paint.property("ADBE Vector Stroke Taper"), wave=paint.property("ADBE Vector Stroke Wave");
        // Some AE versions enumerate hidden default dash properties. Their mere
        // presence is not an enabled dash. Reject edits and animation instead.
        if(dashes) {
            if(dashes.isModified || !webNoAnimation(dashes))return false;
            for(var i=1;i<=dashes.numProperties;i++)if(dashes.property(i).isModified)return false;
        }
        if(taper && (!webStaticNumber(taper.property("ADBE Vector Taper Start Length"),0) || !webStaticNumber(taper.property("ADBE Vector Taper End Length"),0) || !webNoAnimation(taper)))return false;
        if(wave && (!webStaticNumber(wave.property("ADBE Vector Taper Wave Amount"),0) || !webNoAnimation(wave)))return false;
        return webStaticNumber(paint.property("ADBE Vector Stroke Line Cap"),1) && webStaticNumber(paint.property("ADBE Vector Stroke Line Join"),1) && webStaticNumber(paint.property("ADBE Vector Stroke Miter Limit"),4) && webStaticNumber(paint.property("ADBE Vector Stroke Opacity"),100);
    }
    function webStaticTransform(layer, anchor, position, scale) {
        var t=layer.property("ADBE Transform Group"), rotation=t.property("ADBE Rotate Z"), opacity=t.property("ADBE Opacity");
        return webStaticVector(t.property("ADBE Anchor Point"),anchor,0) && webStaticVector(t.property("ADBE Position"),position,0) &&
            webStaticVector(t.property("ADBE Scale"),scale,100) && webStaticNumber(rotation,0) && webStaticNumber(opacity,100);
    }
    function webCleanLayer(layer, allowNativeShape) {
        var effects=layer.property("ADBE Effect Parade"), masks=layer.property("ADBE Mask Parade");
        // AE always continuously rasterizes ShapeLayer. The same API flag on a
        // precomp changes rendering order and must remain forbidden there.
        var nativeShape = allowNativeShape === true && typeof ShapeLayer !== "undefined" && layer instanceof ShapeLayer;
        return typeof BlendingMode!=="undefined" && layer.blendingMode===BlendingMode.NORMAL && !layer.threeDLayer && !layer.parent && !layer.solo && !layer.guideLayer && !layer.adjustmentLayer && !layer.timeRemapEnabled && (!layer.collapseTransformation || nativeShape) && !layer.hasTrackMatte && !layer.preserveTransparency &&
            (!effects || effects.numProperties===0) && (!masks || masks.numProperties===0);
    }
    function webOtherState(comp, excludedId) {
        var layers=codexLayerSummaries(comp), kept=[];
        for(var i=0;i<layers.length;i++)if(layers[i].id!==excludedId){delete layers[i].index;kept.push(layers[i]);}
        return toJSON([comp.id,comp.width,comp.height,comp.duration,comp.frameDuration,comp.displayStartTime,comp.workAreaStart,comp.workAreaDuration,kept,codexMarkerSummaries(comp)]);
    }
    // Web placement is planned at the upper viewport size. Fit older approved
    // captures as a whole so their highlights and camera keys remain intact.
    function upperWeb(spec){
        return spec.comp.height>spec.comp.width && !spec.x && !spec.y && spec.w===spec.comp.width && spec.h===Math.floor(spec.comp.height/2);
    }
    function webSplitFit(spec){
        var frame=upperFrame(spec.comp),k=Math.min(frame.width/spec.w,frame.height/spec.h);
        return {anchor:[spec.w/2,spec.h/2],position:[frame.width/2,frame.height/2],scale:[k*100,k*100],
            pad:Math.abs(spec.w*k-frame.width)>.01 || Math.abs(spec.h*k-frame.height)>.01};
    }
    function webSplitBackdrop(box){
        var bg=box.layers.addShape();
        bg.name="Фон сайта";bg.comment=box.comment+":backdrop";bg.moveToEnd();
        var root=bg.property("ADBE Root Vectors Group");
        root.addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([box.width,box.height]);
        var fill=root.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color");
        fill.setValue(webNativeColor(fill,[.965,.965,.965]));
        webTransform(bg,[0,0],[box.width/2,box.height/2],[100,100]);
    }
    function webViewport(layer,id){
        var media=splitMedia(layer.source,id);
        return media ? media.source : layer.source;
    }
    function inspectWebScene(spec) {
        var layer = null, signature = plannedComment(spec.commandId), i;
        for (i = 1; i <= spec.comp.numLayers; i++) {
            var l = spec.comp.layer(i);
            if (l.comment === signature) {
                if (layer) return { ok: true, status: "conflict", reason: "DUPLICATE_COMMAND_ID" };
                layer = l;
            } else if (l instanceof AVLayer && l.source instanceof CompItem && (l.source.comment === webTag(spec.commandId, "scene") || splitSource(l.source,spec.commandId))) {
                return { ok: true, status: "conflict", reason: "WEB_OWNERSHIP_CHANGED" };
            }
        }
        if (!layer) return { ok: true, status: "absent", commandId: spec.commandId };
        var result = { ok: true, status: "conflict", reason: "WEB_SCENE_CHANGED", commandId: spec.commandId, layerId: layer.id, visualVerified: false };
        result.reason = "WEB_OUTER_STRUCTURE";
        var scene = layer instanceof AVLayer ? layer.source : null, epsilon = spec.comp.frameDuration * 0.0001;
        if(splitSource(scene,spec.commandId)){
            var fit=webSplitFit(spec),media=splitMedia(scene,spec.commandId);
            if(!media || scene.numLayers!==(fit.pad?3:2) || (fit.pad && scene.layer(3).comment!==scene.comment+":backdrop") ||
                !validSplit(spec.comp,layer,spec.speech,spec.commandId,spec.timing) ||
                !webStaticTransform(media,fit.anchor,fit.position,fit.scale))return result;
            result.split=true;
            scene=media.source;
        }
        var expanded=!result.split && upperWeb(spec) && scene instanceof CompItem && scene.numLayers===2 &&
            scene.layer(2).comment===scene.comment+":backdrop" && scene.layer(2).enabled;
        if (!(scene instanceof CompItem) || scene.comment !== webTag(spec.commandId,"scene") || scene.numLayers !== (expanded?2:1) ||
                scene.width !== spec.w || scene.height !== (expanded?spec.comp.height:spec.h) || scene.pixelAspect!==1 || Math.abs(scene.duration-spec.timing.durationSeconds)>epsilon || Math.abs(scene.frameDuration-spec.comp.frameDuration)>epsilon ||
                layer.index >= spec.speech.index || !layer.enabled || layer.stretch !== 100 || !webCleanLayer(layer) ||
                Math.abs(layer.inPoint-spec.timing.startSeconds)>epsilon || Math.abs(layer.outPoint-spec.timing.endSeconds)>epsilon ||
                Math.abs(layer.startTime-spec.timing.startSeconds)>epsilon) return result;
        result.reason = "WEB_OUTER_TRANSFORM";
        if (!result.split && !webStaticTransform(layer,[0,0],[spec.x,spec.y],[100,100])) return result;
        var moving = scene.layer(1), content = moving.source;
        result.reason = "WEB_CONTENT_STRUCTURE";
        if (!(content instanceof CompItem) || content.comment !== webTag(spec.commandId,"content") || content.width !== spec.width || content.height !== spec.height || content.pixelAspect!==1 || Math.abs(content.frameDuration-spec.comp.frameDuration)>epsilon || content.numLayers !== spec.rects.length + 1 || !moving.enabled || moving.stretch !== 100 || !webCleanLayer(moving) || Math.abs(content.duration-spec.timing.durationSeconds)>epsilon || Math.abs(moving.inPoint)>epsilon || Math.abs(moving.startTime)>epsilon || Math.abs(moving.outPoint-spec.timing.durationSeconds)>epsilon) return result;
        var mt = moving.property("ADBE Transform Group"), p = mt.property("ADBE Position"), s = mt.property("ADBE Scale");
        result.reason = "WEB_MOTION_PROPERTIES";
        if (!webStaticVector(mt.property("ADBE Anchor Point"),[0,0],0) || p.expressionEnabled || s.expressionEnabled || p.numKeys !== spec.keys.length || s.numKeys !== spec.keys.length || !webStaticNumber(mt.property("ADBE Rotate Z"),0) || !webStaticNumber(mt.property("ADBE Opacity"),100)) return result;
        for (i = 0; i < spec.keys.length; i++) {
            result.reason = "WEB_MOTION_KEY_" + (i + 1);
            var key = spec.keys[i], time = key[0] * spec.comp.frameDuration;
            if (Math.abs(p.keyTime(i+1)-time)>epsilon || Math.abs(s.keyTime(i+1)-time)>epsilon ||
                    !webEqual(p.keyValue(i+1),webNativeVector(p,[key[1],key[2]],0),0.01) || !webEqual(s.keyValue(i+1),webNativeVector(s,[key[3],key[4]],100),0.001) ||
                    !webMotionInterpolationMatches(p,i+1,spec.motionMode,true) || !webMotionInterpolationMatches(s,i+1,spec.motionMode,false)) return result;
        }
        if(spec.motionMode==="smoothstep") {
            // Native easing is checked against the manifest at every rendered
            // frame. The interval inequalities are convex in Position/Scale.
            var interval=0;
            for(var frame=0;frame<=spec.timing.endFrame-spec.timing.startFrame;frame++){
                while(interval<spec.keys.length-2 && frame>spec.keys[interval+1][0])interval++;
                var left=spec.keys[interval],right=spec.keys[interval+1],u=(frame-left[0])/(right[0]-left[0]);u=u*u*(3-2*u);
                var px=left[1]+(right[1]-left[1])*u,py=left[2]+(right[2]-left[2])*u,sx=left[3]+(right[3]-left[3])*u,sy=left[4]+(right[4]-left[4])*u;
                result.reason="WEB_MOTION_SAMPLE_"+frame;
                if(!webEqual(p.valueAtTime(frame*spec.comp.frameDuration,false),webNativeVector(p,[px,py],0),0.03) || !webEqual(s.valueAtTime(frame*spec.comp.frameDuration,false),webNativeVector(s,[sx,sy],100),0.003))return result;
            }
        }
        var image = content.layer(content.numLayers), footage = image.source;
        result.reason = "WEB_IMAGE_STRUCTURE";
        if (!(footage instanceof FootageItem) || !footage.file || footage.footageMissing || footage.useProxy || !sameWindowsPath(footage.file.fsName,spec.file.fsName) || footage.width !== spec.width || footage.height !== spec.height || !image.enabled || !webCleanLayer(image) || image.stretch!==100 || Math.abs(image.startTime)>epsilon || Math.abs(image.inPoint)>epsilon || Math.abs(image.outPoint-spec.timing.durationSeconds)>epsilon) return result;
        result.reason = "WEB_IMAGE_TRANSFORM";
        if (!webStaticTransform(image,[0,0],[0,0],[100,100])) return result;
        for (i = 0; i < spec.rects.length; i++) {
            var shapeLayer = content.layer(spec.rects.length - i), vectors = shapeLayer.property("ADBE Root Vectors Group");
            result.reason = "WEB_ACCENT_LAYER_" + (i + 1) + " (collapse=" + String(shapeLayer.collapseTransformation) +
                ", shape=" + String(typeof ShapeLayer !== "undefined" && shapeLayer instanceof ShapeLayer) + ")";
            if (typeof ShapeLayer === "undefined" || !(shapeLayer instanceof ShapeLayer) || !shapeLayer.enabled || !webCleanLayer(shapeLayer, true) || shapeLayer.stretch!==100 || Math.abs(shapeLayer.startTime)>epsilon || Math.abs(shapeLayer.inPoint)>epsilon || Math.abs(shapeLayer.outPoint-spec.timing.durationSeconds)>epsilon || !vectors || vectors.numProperties !== 1) return result;
            var st = shapeLayer.property("ADBE Transform Group");
            result.reason = "WEB_ACCENT_TRANSFORM_" + (i + 1);
            if (!webStaticVector(st.property("ADBE Anchor Point"),[0,0],0) || !webStaticVector(st.property("ADBE Position"),[0,0],0) || !webStaticVector(st.property("ADBE Scale"),[100,100],100) || !webStaticNumber(st.property("ADBE Rotate Z"),0)) return result;
            var gt=vectors.property(1).property("ADBE Vector Transform Group");
            result.reason = "WEB_ACCENT_GROUP_" + (i + 1);
            if (!webStaticVector(gt.property("ADBE Vector Anchor"),[0,0],0) || !webStaticVector(gt.property("ADBE Vector Position"),[0,0],0) || !webStaticVector(gt.property("ADBE Vector Scale"),[100,100],100) || !webStaticNumber(gt.property("ADBE Vector Rotation"),0) || !webStaticNumber(gt.property("ADBE Vector Skew"),0) || !webStaticNumber(gt.property("ADBE Vector Skew Axis"),0) || !webStaticNumber(gt.property("ADBE Vector Group Opacity"),100) || !webStaticNumber(vectors.property(1).property("ADBE Vector Blend Mode"),1)) return result;
            var vg = vectors.property(1).property("ADBE Vectors Group");
            result.reason = "WEB_ACCENT_PATH_" + (i + 1);
            var drawReveal=spec.revealFrames>0 && spec.style!=="translucent";
            if(vg.numProperties!==(drawReveal?3:2))return result;
            var pathProperty=vg.property(1).property("ADBE Vector Shape"),pathValue=pathProperty.value;
            if(pathProperty.numKeys!==0 || pathProperty.expressionEnabled)return result;
            var vertices = webVertices(spec,spec.rects[i]);
            if (pathValue.vertices.length !== vertices.length || pathValue.closed !== (spec.style !== "underline")) return result;
            for (var v = 0; v < vertices.length; v++) if (!webEqual(pathValue.vertices[v],vertices[v],0.01) || !webEqual(pathValue.inTangents[v],[0,0],0.001) || !webEqual(pathValue.outTangents[v],[0,0],0.001)) return result;
            var paint = vg.property(2);
            result.reason = "WEB_ACCENT_PAINT_" + (i + 1);
            if(!webPlainPaint(paint,spec.style==="translucent"))return result;
            if (spec.style === "translucent") {
                var fillColor=paint.property("ADBE Vector Fill Color");
                if (!webStaticColor(fillColor,spec.color) || !webStaticNumber(paint.property("ADBE Vector Fill Opacity"),spec.opacity,0.01)) return result;
            } else {var strokeColor=paint.property("ADBE Vector Stroke Color");if (!webStaticColor(strokeColor,spec.color) || !webStaticNumber(paint.property("ADBE Vector Stroke Width"),spec.stroke,0.01)) return result;}
            var opacity = shapeLayer.property("ADBE Transform Group").property("ADBE Opacity");
            result.reason="WEB_ACCENT_REVEAL_"+(i+1);
            if(spec.revealFrames>0){
                if(drawReveal){var trim=vg.property(3);
                    if(trim.matchName!=="ADBE Vector Filter - Trim" || trim.numProperties!==4 || !webStaticNumber(trim.property("ADBE Vector Trim Start"),0) || !webStaticNumber(trim.property("ADBE Vector Trim Offset"),0) || !webStaticNumber(trim.property("ADBE Vector Trim Type"),1) || !webRevealKeys(trim.property("ADBE Vector Trim End"),spec,epsilon) || !webStaticNumber(opacity,100))return result;
                }else if(!webRevealKeys(opacity,spec,epsilon))return result;
            }else{
            if (opacity.expressionEnabled || opacity.numKeys!==(spec.accentFrame>0?2:0) || Math.abs(opacity.valueAtTime(spec.accentFrame*spec.comp.frameDuration,false)-100)>0.01 ||
                    (spec.accentFrame > 0 && Math.abs(opacity.valueAtTime(0,false))>0.01)) return result;
            if(spec.accentFrame>0 && (Math.abs(opacity.keyTime(1))>epsilon || Math.abs(opacity.keyTime(2)-spec.accentFrame*spec.comp.frameDuration)>epsilon || opacity.keyValue(1)!==0 || opacity.keyValue(2)!==100 || opacity.keyOutInterpolationType(1)!==KeyframeInterpolationType.HOLD))return result;
            }
        }
        result.status = "present"; result.reason = null; result.sceneItemId = scene.id; result.contentItemId = content.id; result.assetItemId = footage.id;
        result.startFrame = spec.timing.startFrame; result.endFrame = spec.timing.endFrame;
        result.checked = { source: true, timing: true, placement: true, motionKeys: true, highlights: true };
        return result;
    }
    $.aiBroll.readWebScene = function () {
        var args = arguments;
        return respond(function () { return inspectWebScene(webSpec(args, false)); });
    };
    function webExclusiveMotionOwner(spec, layer) {
        var scene=webViewport(layer,spec.commandId),moving=scene.layer(1),content=moving.source;
        var box=scene===layer.source ? null : layer.source;
        if(box && (box.layer(2).locked || box.layer(1).locked))return false;
        var sceneUses = 0, contentUses = 0;
        // Updating a shared precomp would also modify unrelated compositions.
        // Inspect references across the project, not only the active timeline.
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (!(item instanceof CompItem)) continue;
            for (var j = 1; j <= item.numLayers; j++) {
                var candidate = item.layer(j);
                if (!(candidate instanceof AVLayer)) continue;
                if(box && candidate.source && candidate.source.id===box.id && (item.id!==spec.comp.id || candidate.id!==layer.id))return false;
                if (candidate.source && candidate.source.id === scene.id) {
                    sceneUses++;
                    if (item.id !== (box?box.id:spec.comp.id) || candidate.id !== (box?box.layer(2).id:layer.id)) return false;
                }
                if (candidate.source && candidate.source.id === content.id) {
                    contentUses++;
                    if (item.id !== scene.id || candidate.id !== moving.id) return false;
                }
            }
        }
        return sceneUses === 1 && contentUses === 1;
    }
    function webWriteMotionKeys(moving, keys, mode, frameDuration) {
        var transform = moving.property("ADBE Transform Group");
        var position = transform.property("ADBE Position"), scale = transform.property("ADBE Scale");
        var sameTimes=position.numKeys===keys.length && scale.numKeys===keys.length;
        for(var t=0;sameTimes && t<keys.length;t++)if(Math.abs(position.keyTime(t+1)-keys[t][0]*frameDuration)>0.000001 || Math.abs(scale.keyTime(t+1)-keys[t][0]*frameDuration)>0.000001)sameTimes=false;
        if(!sameTimes){while(position.numKeys)position.removeKey(position.numKeys);while(scale.numKeys)scale.removeKey(scale.numKeys);}
        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            // Keep the native key times and key count exactly as read. Writing
            // by key index avoids adding keys because of floating-point times.
            if(sameTimes){position.setValueAtKey(i + 1, webNativeVector(position, [key[1], key[2]], 0));scale.setValueAtKey(i + 1, webNativeVector(scale, [key[3], key[4]], 100));}
            else {position.setValueAtTime(key[0]*frameDuration,webNativeVector(position,[key[1],key[2]],0));scale.setValueAtTime(key[0]*frameDuration,webNativeVector(scale,[key[3],key[4]],100));}
            webMotionInterpolation(position,i+1,mode,true);webMotionInterpolation(scale,i+1,mode,false);
        }
    }
    $.aiBroll.updateWebSceneMotion = function () {
        var args = arguments;
        return respond(function () {
            if (args.length !== 44 && args.length !== 48) fail("INVALID_WEB_MOTION_COMMAND", "Нужны прежние и новые параметры движения web-сцены.");
            var previousArgs = [], nextArgs = [], i, argumentCount=args.length/2;
            for (i = 0; i < argumentCount; i++) {
                previousArgs.push(args[i]); nextArgs.push(args[i + argumentCount]);
                if (i !== 3 && i !== 15 && i !== 20 && i !== 23 && String(args[i]) !== String(args[i + argumentCount]))
                    fail("INVALID_WEB_MOTION_COMMAND", "Обновление движения может менять только ключи и толщину контура выделения, сохраняя источник, тайминг, размещение и геометрию.");
            }
            var previous = webSpec(previousArgs, true), next = webSpec(nextArgs, true);
            var strokeChanged = previous.stroke !== next.stroke;
            if (strokeChanged && next.style !== "underline" && next.style !== "box")
                fail("INVALID_WEB_MOTION_COMMAND", "Толщину можно изменить только у существующего подчёркивания или рамки.");
            if (!next.file.exists) fail("WEB_FILE_MISSING", "PNG web-сцены не найден.");
            if (plannedContext(next.comp, next.speech).stateToken !== next.expected)
                fail("STALE_CONTEXT", "Композиция изменилась после подготовки движения web-сцены.");
            var present = inspectWebScene(next), before = inspectWebScene(previous);
            if (present.status !== "present" && before.status !== "present")
                fail("WEB_MOTION_CONFLICT", "Web-сцена изменена вручную или отсутствует. Обновление движения остановлено.");
            var layer = layerWithId(next.comp, present.status === "present" ? present.layerId : before.layerId);
            if (!webExclusiveMotionOwner(next, layer))
                fail("WEB_MOTION_SHARED", "Внутренние композиции web-сцены используются другими слоями. Обновление движения остановлено.");
            if (present.status === "present") {
                present.status = "already_applied";
                present.checked.otherInspectedStateUnchanged = true;
                return present;
            }
            var otherState = webOtherState(next.comp, null), moving = webViewport(layer,next.commandId).layer(1), undo = false;
            if (layer.locked || moving.locked) fail("WEB_MOTION_LOCKED", "Web-сцена заблокирована в AE. Обновление движения остановлено.");
            var transform = moving.property("ADBE Transform Group"), savedKeys = [], savedStrokes = [];
            for (i = 1; i <= previous.keys.length; i++) {
                var oldPosition = transform.property("ADBE Position").keyValue(i);
                var oldScale = transform.property("ADBE Scale").keyValue(i);
                savedKeys.push([previous.keys[i-1][0], oldPosition[0], oldPosition[1], oldScale[0], oldScale[1]]);
            }
            if (strokeChanged) {
                var content = moving.source;
                for (i = 0; i < previous.rects.length; i++) {
                    var accent = content.layer(previous.rects.length - i);
                    if (accent.locked) fail("WEB_MOTION_LOCKED", "Слой выделения заблокирован в AE. Изменение толщины остановлено.");
                    // inspectWebScene(previous) has already verified the exact
                    // existing shape path, paint type and static width.
                    var paint = accent.property("ADBE Root Vectors Group").property(1).property("ADBE Vectors Group").property(2);
                    var widthProperty = paint.property("ADBE Vector Stroke Width");
                    savedStrokes.push({ property: widthProperty, value: widthProperty.value });
                }
            }
            try {
                app.beginUndoGroup("AI B-roll: прокрутка web-сцены"); undo = true;
                webWriteMotionKeys(moving, next.keys, next.motionMode, next.comp.frameDuration);
                for (i = 0; i < savedStrokes.length; i++) savedStrokes[i].property.setValue(next.stroke);
                var checked = inspectWebScene(next);
                if (checked.status !== "present") fail("WEB_MOTION_VERIFY_FAILED", "AE не подтвердил движение web-сцены. Проверка: " + checked.reason + ".");
                if (webOtherState(next.comp, null) !== otherState)
                    fail("WEB_OTHER_STATE_CHANGED", "Во время обновления движения изменились проверяемые параметры слоёв.");
                checked.checked.otherInspectedStateUnchanged = true;
                checked.motionUpdated = true;
                checked.accentThicknessUpdated = strokeChanged;
                return checked;
            } catch (error) {
                var restored = false;
                try {
                    webWriteMotionKeys(moving, savedKeys, previous.motionMode, previous.comp.frameDuration);
                    for (i = 0; i < savedStrokes.length; i++) savedStrokes[i].property.setValue(savedStrokes[i].value);
                    restored = inspectWebScene(previous).status === "present" && webOtherState(previous.comp, null) === otherState;
                } catch (restoreError) {}
                if (!restored) fail("WEB_MOTION_RESULT_UNKNOWN", "Не удалось подтвердить восстановление прежнего движения. Проверьте сцену и Undo перед повтором.");
                fail(error.code || "WEB_MOTION_FAILED", messageOf(error) + " Прежнее движение восстановлено и проверено.");
            } finally { if (undo) app.endUndoGroup(); }
        });
    };
    $.aiBroll.applyWebScene = function () {
        var args=[],layoutMode=null;
        for(var p=0;p<arguments.length;p++)args.push(arguments[p]);
        if(args[args.length-1]==="split" || args[args.length-1]==="expand")layoutMode=args.pop();
        return respond(function () {
            var spec = webSpec(args,true), existing = inspectWebScene(spec);
            if (existing.status === "present") { existing.status = "already_applied"; return existing; }
            if (existing.status !== "absent") fail("WEB_COMMAND_CONFLICT", "Web-сцена изменена или продублирована. Автоматический повтор остановлен.");
            if (plannedContext(spec.comp,spec.speech).stateToken !== spec.expected) fail("STALE_CONTEXT", "Композиция изменилась после подготовки web-сцены.");
            for (var i=1; i<=spec.comp.numLayers; i++) if (spec.comp.layer(i).solo) fail("BROLL_SOLO_CONFLICT", "В композиции включён Solo.");
            var anchor = overlappingVideoAboveSpeech(spec.comp, spec.speech, spec.timing) || spec.speech;
            if (!spec.file.exists) fail("WEB_FILE_MISSING", "PNG web-сцены не найден.");
            for (i=1; i<=app.project.numItems; i++) if (String(app.project.item(i).comment || "").indexOf("AI_WEB_SCENE:"+spec.commandId+":") === 0) fail("WEB_RESULT_UNKNOWN", "Материалы этой команды уже существуют. Сначала проверьте результат в AE.");
            var created=[], outer=null, undo=false, otherState=webOtherState(spec.comp,null);
            try {
                app.beginUndoGroup("AI B-Roll Assistant: web scene"); undo=true;
                var options=new ImportOptions(spec.file); options.sequence=false; options.importAs=ImportAsType.FOOTAGE;
                var footage=app.project.importFile(options); created.push(footage);
                if (!(footage instanceof FootageItem) || footage.width!==spec.width || footage.height!==spec.height) fail("WEB_PNG_CHANGED", "Размер импортированного PNG отличается от manifest.");
                footage.comment=webTag(spec.commandId,"asset");
                var fps=1/spec.comp.frameDuration;
                var content=app.project.items.addComp("WEB_CONTENT "+spec.commandId,spec.width,spec.height,1,spec.timing.durationSeconds,fps); created.push(content); content.comment=webTag(spec.commandId,"content");
                var image=content.layers.add(footage); image.name="WEB_IMAGE"; webTransform(image,[0,0],[0,0],[100,100]); image.outPoint=spec.timing.durationSeconds;
                for (i=0;i<spec.rects.length;i++) {
                    var accent=content.layers.addShape(); accent.name="WEB_ACCENT "+(i+1); webTransform(accent,[0,0],[0,0],[100,100]);
                    var group=accent.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
                    group.property("ADBE Vector Blend Mode").setValue(1);
                    var groupTransform=group.property("ADBE Vector Transform Group");
                    groupTransform.property("ADBE Vector Anchor").setValue([0,0]);groupTransform.property("ADBE Vector Position").setValue([0,0]);groupTransform.property("ADBE Vector Scale").setValue([100,100]);groupTransform.property("ADBE Vector Rotation").setValue(0);groupTransform.property("ADBE Vector Skew").setValue(0);groupTransform.property("ADBE Vector Skew Axis").setValue(0);groupTransform.property("ADBE Vector Group Opacity").setValue(100);
                    var vectors=group.property("ADBE Vectors Group"), pathGroup=vectors.addProperty("ADBE Vector Shape - Group");
                    var shape=new Shape(); shape.vertices=webVertices(spec,spec.rects[i]); shape.closed=spec.style!=="underline";
                    var tangents=[];
                    for (var j=0;j<shape.vertices.length;j++)tangents.push([0,0]);
                    shape.inTangents=tangents; shape.outTangents=tangents;
                    pathGroup.property("ADBE Vector Shape").setValue(shape);
                    if(spec.style==="translucent") {var fill=vectors.addProperty("ADBE Vector Graphic - Fill");fill.property("ADBE Vector Fill Color").setValue(webNativeColor(fill.property("ADBE Vector Fill Color"),spec.color));fill.property("ADBE Vector Fill Opacity").setValue(spec.opacity);fill.property("ADBE Vector Blend Mode").setValue(1);fill.property("ADBE Vector Composite Order").setValue(1);fill.property("ADBE Vector Fill Rule").setValue(1);}
                    else {var stroke=vectors.addProperty("ADBE Vector Graphic - Stroke");stroke.property("ADBE Vector Stroke Color").setValue(webNativeColor(stroke.property("ADBE Vector Stroke Color"),spec.color));stroke.property("ADBE Vector Stroke Width").setValue(spec.stroke);stroke.property("ADBE Vector Stroke Opacity").setValue(100);stroke.property("ADBE Vector Blend Mode").setValue(1);stroke.property("ADBE Vector Composite Order").setValue(1);stroke.property("ADBE Vector Stroke Line Cap").setValue(1);stroke.property("ADBE Vector Stroke Line Join").setValue(1);stroke.property("ADBE Vector Stroke Miter Limit").setValue(4);}
                    var opacity=accent.property("ADBE Transform Group").property("ADBE Opacity");
                    if(spec.revealFrames>0){
                        if(spec.style==="translucent")webSetReveal(opacity,spec);
                        else {opacity.setValue(100);var trim=vectors.addProperty("ADBE Vector Filter - Trim");trim.name="Reveal highlight";
                            trim.property("ADBE Vector Trim Start").setValue(0);trim.property("ADBE Vector Trim Offset").setValue(0);trim.property("ADBE Vector Trim Type").setValue(1);webSetReveal(trim.property("ADBE Vector Trim End"),spec);}
                    }
                    else if(spec.accentFrame===0) opacity.setValue(100);
                    else {opacity.setValueAtTime(0,0);opacity.setValueAtTime(spec.accentFrame*spec.comp.frameDuration,100);opacity.setInterpolationTypeAtKey(1,KeyframeInterpolationType.HOLD,KeyframeInterpolationType.HOLD);}
                }
                var scene=app.project.items.addComp("WEB_SCENE "+spec.commandId,spec.w,spec.h,1,spec.timing.durationSeconds,fps);created.push(scene);scene.comment=webTag(spec.commandId,"scene");
                var moving=scene.layers.add(content); moving.name="WEB_CONTENT"; webTransform(moving,[0,0],[0,0],[100,100]);
                webWriteMotionKeys(moving,spec.keys,spec.motionMode,spec.comp.frameDuration);
                var box=makeSplit(spec.comp,spec.speech,spec.timing,spec.commandId,layoutMode,null);
                if(box){
                    created.push(box);
                    var viewport=addSplitMedia(box,scene),fit=webSplitFit(spec);
                    webTransform(viewport,fit.anchor,fit.position,fit.scale);
                    if(fit.pad)webSplitBackdrop(box);
                }
                // Keep the original camera path. Show more page below it when
                // a prepared upper viewport is now assigned a full frame.
                else if(layoutMode && upperWeb(spec)){
                    scene.height=spec.comp.height;
                    webSplitBackdrop(scene);
                }
                outer=spec.comp.layers.add(box || scene);
                outer.name="AI B-roll Web: "+spec.file.name;outer.comment=plannedComment(spec.commandId);
                if(box)setSplitLayer(outer,spec.timing);
                else{
                    outer.startTime=spec.timing.startSeconds;outer.inPoint=spec.timing.startSeconds;outer.outPoint=spec.timing.endSeconds;
                    webTransform(outer,[0,0],[spec.x,spec.y],[100,100]);if(outer.hasAudio)outer.audioEnabled=false;
                }
                placePlannedLayer(outer, anchor);
                var checked=inspectWebScene(spec); if(checked.status!=="present")fail("WEB_VERIFY_FAILED","AE не подтвердил параметры новой web-сцены. Проверка: " + checked.reason + ".");
                if(webOtherState(spec.comp,outer.id)!==otherState)fail("WEB_OTHER_STATE_CHANGED","Изменились проверяемые данные других слоёв; web-сцена отменена.");
                checked.checked.otherInspectedStateUnchanged=true;
                return checked;
            } catch(error) {
                var cleanup=[];
                try {if(outer)outer.remove();}catch(e){cleanup.push("слой");}
                for(var k=created.length-1;k>=0;k--)try{created[k].remove();}catch(e2){cleanup.push("материал");}
                fail(error.code||"WEB_INSERT_FAILED",messageOf(error)+(cleanup.length?" Остались объекты текущей команды; проверьте Undo.":""));
            } finally {if(undo)app.endUndoGroup();}
        });
    };

    // A composition owns one caption set. Metadata survives renaming, Save As and Undo.
    var capPrefix = "AI-BRoll/Captions/1/";
    function capFail(message) { fail("CAPTIONS", message); }
    function capTag(layer) {
        var comment = String(layer.comment || "");
        return comment.indexOf(capPrefix) === 0 ? comment.substring(capPrefix.length) : "";
    }
    function capMap(comp) {
        var map = {}, tag;
        for (var i = 1; i <= comp.numLayers; i++) {
            var layer = comp.layer(i);
            tag = capTag(layer);
            if (!/^(root|overlay|(?:bg-)?(?:w\d+-\d+|s\d+-\d+-\d+|f\d+))$/.test(tag)) continue;
            if (map[tag]) capFail("В композиции дублируется метка субтитра " + tag + ". Проверьте копии слоёв.");
            map[tag] = layer;
        }
        return map;
    }
    function capState(master) {
        var outer = capMap(master), overlay = outer.overlay, comp = master;
        if (overlay) {
            comp = overlay.source;
            if (!(comp instanceof CompItem) || comp.comment !== capPrefix+"container" ||
                    comp.usedIn.length !== 1 || comp.usedIn[0].id !== master.id)
                capFail("Прекомп субтитров используется в нескольких местах или изменён.");
            for (var i=1; i<=master.numLayers; i++) {
                if (master.layer(i).id !== overlay.id && master.layer(i).source === comp)
                    capFail("В композиции несколько экземпляров прекомпа субтитров.");
            }
            if (overlay.startTime<0 || overlay.stretch !== 100 || overlay.timeRemapEnabled ||
                    Math.abs(comp.frameDuration-master.frameDuration)>0.000001 ||
                    comp.duration+overlay.startTime>master.duration+master.frameDuration ||
                    overlay.inPoint<overlay.startTime-0.00025 || overlay.outPoint>overlay.startTime+comp.duration+0.00025 ||
                    comp.width !== master.width || comp.height !== master.height)
                capFail("Изменились время или размеры прекомпа. Верните исходные границы перед обновлением.");
        }
        return {comp:comp, map:overlay ? capMap(comp) : outer, overlay:overlay, origin:overlay ? overlay.startTime : 0};
    }
    function capSource(layer) { return layer.property("ADBE Text Properties").property("ADBE Text Document"); }
    var capLetterName="AI · Появление по буквам";
    function capAnimators(layer) { return layer.property("ADBE Text Properties").property("ADBE Text Animators"); }
    // Some AE versions reject property(name) beyond 39 encoded bytes.
    function capAnimator(group, name) {
        for (var i=1; i<=group.numProperties; i++) {
            var animator=group.property(i);
            if (animator && animator.name===name) return animator;
        }
        return null;
    }
    function capStaticValue(property, value) {
        return property && !property.numKeys && !property.expressionEnabled && property.value===value;
    }
    function capLetterKeys(layer, animator) {
        var props=animator.property("ADBE Text Animator Properties");
        if (!capStaticValue(props.property("ADBE Text Opacity"),0)) return null;
        var selectors=animator.property("ADBE Text Selectors");
        if (selectors.numProperties!==1) return null;
        var selector=selectors.property(1);
        if (selector.matchName!=="ADBE Text Selector") return null;
        var options=selector.property("ADBE Text Range Advanced");
        if (!capStaticValue(selector.property("ADBE Text Percent End"),100) ||
                !capStaticValue(selector.property("ADBE Text Percent Offset"),0) ||
                !capStaticValue(options.property("ADBE Text Range Units"),1) ||
                !capStaticValue(options.property("ADBE Text Range Type2"),1) ||
                !capStaticValue(options.property("ADBE Text Selector Mode"),1) ||
                !capStaticValue(options.property("ADBE Text Range Shape"),1) ||
                !capStaticValue(options.property("ADBE Text Selector Max Amount"),100) ||
                !capStaticValue(options.property("ADBE Text Selector Smoothness"),0) ||
                !capStaticValue(options.property("ADBE Text Randomize Order"),0)) return null;
        var start=selector.property("ADBE Text Percent Start"), keys=[];
        if (start.numKeys<2 || start.numKeys>32 || start.expressionEnabled) return null;
        for (var i=1;i<=start.numKeys;i++) {
            var out=start.keyOutInterpolationType(i), incoming=start.keyInInterpolationType(i);
            if ((out!==KeyframeInterpolationType.LINEAR && out!==KeyframeInterpolationType.HOLD) ||
                    (incoming!==KeyframeInterpolationType.LINEAR && incoming!==KeyframeInterpolationType.HOLD)) return null;
            keys.push([start.keyTime(i)-layer.inPoint,start.keyValue(i),out===KeyframeInterpolationType.HOLD ? 1 : 0]);
        }
        if (keys[0][0]<-0.00001 || keys[keys.length-1][0]>layer.outPoint-layer.inPoint+0.00001) return null;
        keys[0][0]=Math.max(0,keys[0][0]);
        return capValidateLetterKeys(keys) ? keys : null;
    }
    function capValidateLetterKeys(keys) {
        if (keys.length<2 || keys.length>32 || keys[0][1]!==0 || keys[keys.length-1][1]!==100) return false;
        for (var i=0;i<keys.length;i++) {
            var k=keys[i], previous=keys[i-1];
            if (k.length!==3 || !isFinite(k[0]) || k[0]<0 || k[0]>60 ||
                    !isFinite(k[1]) || k[1]<0 || k[1]>100 || (k[2]!==0 && k[2]!==1) ||
                    (previous && (k[0]<=previous[0] || k[1]<previous[1]))) return false;
        }
        return true;
    }
    $.aiBroll.captionLetterStyle = function () {
        return respond(function () {
            var selected=activeComp().selectedLayers;
            if (selected.length!==1 || !(selected[0] instanceof TextLayer))
                capFail("Выделите один текстовый слой с анимацией букв в AE.");
            var layer=selected[0], group=capAnimators(layer), matches=[];
            for (var i=1;i<=group.numProperties;i++) {
                var keys=capLetterKeys(layer,group.property(i));
                if (keys) matches.push(keys);
            }
            if (matches.length!==1)
                capFail("Нужен один аниматор Opacity 0% с Range Selector по символам, Smoothness 0% и ключами Start от 0% до 100% (Linear или Hold).");
            return {ok:true,letterKeys:matches[0]};
        });
    };
    function capLetterStyle(layer, keys) {
        var group=capAnimators(layer), old=capAnimator(group,capLetterName);
        if (old) old.remove();
        var span=layer.outPoint-layer.inPoint-layer.containingComp.frameDuration;
        if (!keys.length || span<=0.000001) return;
        var animator=group.addProperty("ADBE Text Animator");
        animator.name=capLetterName;
        animator.property("ADBE Text Animator Properties").addProperty("ADBE Text Opacity").setValue(0);
        var selector=animator.property("ADBE Text Selectors").addProperty("ADBE Text Selector");
        selector.property("ADBE Text Range Advanced").property("ADBE Text Selector Smoothness").setValue(0);
        var start=selector.property("ADBE Text Percent Start");
        var speed=Math.min(1,span/keys[keys.length-1][0]);
        for (var i=0;i<keys.length;i++) {
            start.setValueAtTime(layer.inPoint+keys[i][0]*speed,keys[i][1]);
            var outgoing=keys[i][2] ? KeyframeInterpolationType.HOLD : KeyframeInterpolationType.LINEAR;
            start.setInterpolationTypeAtKey(i+1,KeyframeInterpolationType.LINEAR,outgoing);
        }
    }
    function capHex(rgb) {
        var result = "#";
        for (var i=0;i<3;i++) { var h = Math.round(rgb[i]*255).toString(16); result += h.length<2 ? "0"+h : h; }
        return result;
    }
    function capColor(hex) {
        if (!/^#[a-fA-F0-9]{6}$/.test(hex)) capFail("Некорректный цвет субтитров.");
        return [parseInt(hex.substr(1,2),16)/255, parseInt(hex.substr(3,2),16)/255, parseInt(hex.substr(5,2),16)/255];
    }
    function capNum(value, min, max) {
        var n=Number(value);
        if (String(value)==="" || !isFinite(n) || n<min || n>max) capFail("Параметр субтитров вне диапазона.");
        return n;
    }
    $.aiBroll.captionFonts = function () {
        return respond(function () {
            if (!app.fonts) capFail("Эта версия After Effects не предоставляет список шрифтов.");
            var groups=app.fonts.allFonts, fonts=[], seen={};
            for (var i=0;i<groups.length;i++) {
                for (var j=0;j<groups[i].length;j++) {
                    var font=groups[i][j], name=font.postScriptName;
                    if (!name || font.isSubstitute || seen["$"+name]) continue;
                    seen["$"+name]=true;
                    fonts.push({name:name,family:font.nativeFamilyName||font.familyName,face:font.nativeStyleName||font.styleName,
                        fullName:font.fullName||name});
                }
            }
            return {ok:true,fonts:fonts};
        });
    };
    function capRequireInstalledFont(name) {
        var catalogue=app.fonts;
        if (!catalogue) return;
        var matches=catalogue.getFontsByPostScriptName(name);
        for (var i=0;i<matches.length;i++) if (!matches[i].isSubstitute) return;
        capFail("В After Effects отсутствует шрифт "+name+". Выберите установленный шрифт.");
    }
    function capFontStyle(layer, map) {
        if (!layer || !(layer instanceof TextLayer)) return null;
        var d=capSource(layer).value, tag=capTag(layer), bg=map["bg-"+tag], background=null;
        if (bg && bg.parent===layer) {
            var fill=bg.property("ADBE Root Vectors Group").property("ADBE Vector Graphic - Fill");
            if (fill) background=capHex(fill.property("ADBE Vector Fill Color").value);
        }
        var effects=layer.property("ADBE Effect Parade");
        var shadow=effects.property("AI · Тень субтитра") || effects.property("ADBE Drop Shadow");
        var accent=capAccentProperty(layer);
        return {font:d.font, size:d.fontSize, fill:d.applyFill ? capHex(d.fillColor) : "#ffffff",
            stroke:d.applyStroke ? capHex(d.strokeColor) : "#000000", outline:d.applyStroke ? d.strokeWidth : 0,
            accent:accent ? capHex(accent.value) : null,background:background,shadow:!!(shadow && shadow.enabled)};
    }
    function capRows(state) {
        var rows=[];
        for (var k in state.map) if (state.map.hasOwnProperty(k) && /^(w\d+-\d+|s\d+-\d+-\d+|f\d+)$/.test(k)) {
            var l=state.map[k],doc=l instanceof TextLayer ? capSource(l).value : null;
            rows.push({id:k, nativeId:l.id, a:Math.round((l.inPoint+state.origin)/state.comp.frameDuration),
                b:Math.round((l.outPoint+state.origin)/state.comp.frameDuration), selected:l.selected,
                text:doc ? doc.text.replace(/\r/g,"\n") : " ",font:doc ? doc.font : "",
                template:l.source instanceof CompItem ? l.source.id : 0});
        }
        return rows;
    }
    function capSetToken(state, rows) {
        var ids=[];
        for(var i=0;i<rows.length;i++) ids.push([rows[i].id,rows[i].nativeId,rows[i].a,rows[i].b].join(","));
        return [state.overlay ? state.overlay.id : 0,state.map.root ? state.map.root.id : 0,ids.sort().join(";")].join("|");
    }
    function capVideoRange(comp, layer) {
        if(!layer || !(layer instanceof AVLayer) || !layer.source || capTag(layer) ||
                (!standaloneSpeechAudio(layer) && (!layer.hasVideo || (layer.source instanceof FootageItem && layer.source.mainSource.isStill)))) return null;
        var start=Math.max(0,layer.inPoint), end=Math.min(comp.duration,layer.outPoint);
        return end>start ? {start:start,end:end,layerId:layer.id} : null;
    }
    function capRange(comp, spec) {
        var fields=spec.split("\t");
        if(fields.length!==3 && fields.length!==5) capFail("Некорректный диапазон ролика.");
        var start=capNum(fields[0],0,comp.duration), end=capNum(fields[1],start,comp.duration);
        if(end<=start) capFail("У ролика нет используемого диапазона.");
        var id=capNum(fields[2],0,2147483647);
        if(id) {
            var live=capVideoRange(comp,layerWithId(comp,id));
            if(!live || !closeSpeechTime(live.start,start) || !closeSpeechTime(live.end,end))
                capFail("Границы ролика в AE изменились. Подготовьте предпросмотр заново.");
        }
        var from=start,to=end,fd=comp.frameDuration;
        if(fields.length===5) {
            if(!closeSpeechTime(comp.workAreaStart,Number(fields[3])) || !closeSpeechTime(comp.workAreaDuration,Number(fields[4])))
                capFail("Рабочая область AE изменилась. Подготовьте предпросмотр заново.");
            from=Math.max(from,comp.workAreaStart);
            to=Math.min(to,comp.workAreaStart+comp.workAreaDuration);
        }
        return {start:start,end:end,first:Math.ceil(from/fd-1e-6),last:Math.ceil(to/fd-1e-6)};
    }
    function capTrim(layer, start, end) {
        if(start>=layer.outPoint) layer.outPoint=end;
        layer.inPoint=start;
        layer.outPoint=end;
        if(!closeSpeechTime(layer.inPoint,start) || !closeSpeechTime(layer.outPoint,end))
            capFail("AE не подтвердил длительность слоя субтитров.");
    }
    function capApplyRange(layer, range, snapshots) {
        if(closeSpeechTime(layer.inPoint,range.start) && closeSpeechTime(layer.outPoint,range.end)) return;
        if(layer.locked) capFail("Прекомп или контроллер субтитров заблокирован.");
        snapshots.push({layer:layer,start:layer.inPoint,end:layer.outPoint});
        capTrim(layer,range.start,range.end);
    }
    function capLocalCue(cue, origin, fd) {
        if(!origin) return cue;
        var local={}, frame=origin/fd;
        for(var key in cue) if(cue.hasOwnProperty(key)) local[key]=cue[key];
        local.a=cue.a-frame; local.b=cue.b-frame;
        local.spans=[];
        for(var i=0;i<cue.spans.length;i++) {
            var span=cue.spans[i];
            local.spans.push([span[0]-origin,span[1]-origin,span[2],span[3]]);
        }
        return local;
    }
    function capCheckChildren(comp, parent, allowed, children) {
        if(children) {
            var ids=children[parent.id];
            if(ids && (ids.length!==1 || !allowed || ids[0]!==allowed.id))
                capFail("К слою субтитров привязан другой слой. Сначала проверьте привязку в AE.");
            return;
        }
        for (var i=1;i<=comp.numLayers;i++) {
            var child=comp.layer(i);
            if (child.parent===parent && (!allowed || child.id!==allowed.id))
                capFail("К слою субтитров привязан другой слой. Сначала проверьте привязку в AE.");
        }
    }
    function capRemovalLayers(comp, map, id, children) {
        var layer=map[id], bg=map["bg-"+id];
        if(layer.locked) capFail("Реплика заблокирована. Снимите блокировку в AE.");
        capCheckChildren(comp,layer,bg,children);
        if(!bg) return [layer];
        if(bg.locked || bg.parent!==layer) capFail("Подложка заблокирована или её привязка изменилась.");
        capCheckChildren(comp,bg,null,children);
        return [bg,layer];
    }
    function capWordFamily(id) {
        var match=/^(s\d+-\d+-)/.exec(id);
        return match ? match[1] : "";
    }
    function capCheckSetIntervals(rows) {
        var ordered=rows.slice(0).sort(function(a,b){return a.a-b.a;}), last=null;
        for(var i=0;i<ordered.length;i++) {
            var cue=ordered[i], family=capWordFamily(cue.id);
            if(last && cue.a<last.b && (!family || family!==capWordFamily(last.id)))
                capFail("Реплики нового набора пересекаются.");
            if(!last || cue.b>last.b) last=cue;
        }
    }
    function captionMaster() {
        var active=activeComp();
        if (active.comment!==capPrefix+"container") return active;
        if (active.usedIn.length!==1) capFail("Откройте основную композицию монтажа.");
        var master=active.usedIn[0];
        if (capState(master).comp.id!==active.id) capFail("Не найден владелец прекомпа субтитров.");
        return master;
    }
    $.aiBroll.verifyChatCaptions=function(id,file,font,background,radius,selected,decorate){
        return respond(function(){
            var state=capState(chatMaster(id,file)),rows=capRows(state),count=0;
            for(var i=0;i<rows.length;i++){
                if(selected==="1" && !rows[i].selected)continue;
                var key=rows[i].id,style=capFontStyle(state.map[key],state.map);
                if(!style)continue;
                count++;
                if(style.font!==font || decorate!=="0" && String(style.background||"").toLowerCase()!==background.toLowerCase())
                    capFail("AE не подтвердил шрифт или фон реплики "+key+". Проверьте результат.");
                if(background && decorate!=="0"){
                    var rect=state.map["bg-"+key].property("ADBE Root Vectors Group").property("ADBE Vector Shape - Rect");
                    if(!rect || Math.abs(rect.property("ADBE Vector Rect Roundness").value-Number(radius))>.01)
                        capFail("AE не подтвердил скругление у реплики "+key+".");
                }
            }
            if(!count)capFail("В AE отсутствуют текстовые реплики.");
            return {ok:true,count:count};
        });
    };
    $.aiBroll.captionInventory = function () {
        return respond(function () {
            var master=captionMaster();
            if (!app.project.file) capFail("Сохраните проект AE перед подготовкой субтитров.");
            if (master.comment === capPrefix+"container") capFail("Откройте основную композицию монтажа.");
            var state=capState(master), templates=[], source=null;
            for (var i=1;i<=app.project.numItems;i++) {
                var t=app.project.item(i);
                if (!(t instanceof CompItem) || t.id===master.id || t.id===state.comp.id || !t.motionGraphicsTemplateControllerCount) continue;
                var fields=[];
                for (var j=1;j<=t.motionGraphicsTemplateControllerCount;j++) fields.push(t.getMotionGraphicsTemplateControllerName(j));
                templates.push({id:t.id,name:t.name,fields:fields});
            }
            var selected=activeComp().selectedLayers, rows=capRows(state);
            if (selected.length===1) source=capFontStyle(selected[0],state.map);
            return {ok:true, composition:compositionContext(master), nested:!!state.overlay, root:!!state.map.root,
                rows:rows,setToken:capSetToken(state,rows),templates:templates,selectedStyle:source,
                selectedVideo:activeComp().id===master.id && selected.length===1 ? capVideoRange(master,selected[0]) : null};
        });
    };
    // Work in the time and coordinate space of the caption container. Only
    // Position is touched. In particular, a cue spanning a cut keeps its
    // original placement during the full-frame part of the cue.
    var capMoveTag="// AI-BRoll caption placement 1\n";
    function capMoveAxis(layer){
        if(!layer)return [1,0];
        if(layer.threeDLayer || layer.parent)capFail("Для перемещения нужен плоский контроллер без родителя.");
        function fixed(name){
            var p=capTransform(layer,"ADBE "+name);
            // One key fixes the value across the timeline (common after enabling Scale).
            if(p.numKeys>1 || p.expressionEnabled || (name==="Position" && p.dimensionsSeparated))capFail("Контроллер титров анимирован. Положение оставлено без изменений.");
            return p.value;
        }
        var scale=fixed("Scale")[1]/100;
        if(!(scale>0) || fixed("Rotate Z")!==0)capFail("Проверьте масштаб и поворот контроллера титров.");
        return [scale,fixed("Position")[1]-fixed("Anchor Point")[1]*scale];
    }
    function capMoveIntervals(master,state,layer,scope,layouts){
        var spans=[],fd=master.frameDuration;
        var a=Math.max(0,layer.inPoint+state.origin,state.overlay?state.overlay.inPoint:0);
        var b=Math.min(master.duration,layer.outPoint+state.origin,state.overlay?state.overlay.outPoint:master.duration);
        function add(start,end){
            start=firstFrameAtOrAfter(Math.max(a,start),fd);
            end=firstFrameAtOrAfter(Math.min(b,end),fd);
            if(end-start<fd/2)return;
            var tail=spans[spans.length-1];
            if(tail && start-state.origin<=tail[1]+fd*.01)tail[1]=Math.max(tail[1],end-state.origin);
            else spans.push([start-state.origin,end-state.origin]);
        }
        if(scope==="split"){
            for(var i=0;i<layouts.length;i++)if(layouts[i].split)add(layouts[i].start,layouts[i].end);
        }else if(scope==="all" || layer.selected)add(a,b);
        return spans;
    }
    function capExpression(p){return (p.expression||"").replace(/\r\n?/g,"\n");}
    // Keep expressions inside the host. Never accept expression source from chat or the panel.
    function restorePlacement(master,snapshot){
        var state=capState(master),edits=snapshot.edits,props=[],i;
        if(capSetToken(state,capRows(state))!==snapshot.token)capFail("Тайминг или набор титров изменился. Откат остановлен.");
        for(i=0;i<edits.length;i++){
            var layer=state.map[edits[i].id],p=capTransform(layer,"ADBE Position");
            if(layer.locked || !p.expressionEnabled || capExpression(p)!==edits[i].expr)
                capFail("Положение титров изменено вручную или слой заблокирован. Откат остановлен.");
            props.push(p);
        }
        app.beginUndoGroup("AI B-Roll · Вернуть положение титров");
        try{
            for(i=0;i<props.length;i++){
                props[i].expression=edits[i].before;
                if(capExpression(props[i])!==edits[i].before || (edits[i].before && props[i].expressionError))
                    capFail("AE не подтвердил восстановление положения.");
            }
            lastPlacement=null;
            return {ok:true};
        }catch(error){
            for(;i>=0;i--)props[i].expression=edits[i].expr;
            throw error;
        }finally{app.endUndoGroup();}
    }
    $.aiBroll.chatPosition=function(id,file,speaker,scope,percent,layoutToken,setToken,expected){
        return respond(function(){
            var master=chatMaster(id,file),state=capState(master),rows=capRows(state),layouts=[];
            if(!/^(split|all|selected)$/.test(scope) || capSetToken(state,rows)!==setToken)
                capFail("Состав или тайминг титров изменился. Повторите запрос.");
            if(scope==="split"){
                var scan=chatScan(master,Number(speaker)).data;
                if(scan.token!==layoutToken)capFail("Изменились вставки 50/50. Повторите запрос.");
                layouts=scan.rows;
            }
            var axis=capMoveAxis(state.overlay),target=master.height*capNum(percent,5,95)/100;
            var edits=[],stamp=[],i,j,fd=master.frameDuration;
            for(i=0;i<rows.length;i++){
                var row=rows[i],l=state.map[row.id],spans=capMoveIntervals(master,state,l,scope,layouts);
                if(!spans.length)continue;
                var p=capTransform(l,"ADBE Position"),before=capExpression(p);
                if(row.template || l.locked || l.threeDLayer || p.dimensionsSeparated || !p.canSetExpression ||
                    (before && (before.indexOf(capMoveTag)!==0 || !p.expressionEnabled)) ||
                    (l.parent && l.parent!==state.map.root) || capTransform(l,"ADBE Rotate Z").value!==0)
                    capFail("Проверьте блокировку, шаблон, привязку и ручную анимацию реплики «"+row.text.slice(0,32)+"».");
                var bg=state.map["bg-"+row.id];
                if(bg && bg.parent!==l)capFail("Фон отсоединён от титров. Проверьте привязку.");
                var parent=capMoveAxis(l.parent),time=l.outPoint-fd/2;
                var rest=p.valueAtTime(time,true)[1],rect=l.sourceRectAtTime(time,false);
                var anchor=capTransform(l,"ADBE Anchor Point").valueAtTime(time,false);
                var scale=capTransform(l,"ADBE Scale").valueAtTime(time,false);
                var center=(rect.top+rect.height/2-anchor[1])*scale[1]/100;
                var local=((target-axis[1])/axis[0]-parent[1])/parent[0]-center;
                if(!isFinite(local) || !isFinite(rest))capFail("Не удалось измерить титры.");
                var tests=[];
                for(j=0;j<spans.length;j++)tests.push("(time>="+(spans[j][0]-fd*.0001)+" && time<"+(spans[j][1]-fd*.0001)+")");
                var expr=capMoveTag+"("+tests.join(" || ")+") ? [value[0],value[1]+("+(local-rest)+")] : value;";
                stamp.push([l.id,before,expr,row.text]);
                edits.push({id:row.id,prop:p,before:before,expr:expr,spans:spans,rest:rest,center:center,parent:parent});
            }
            if(!edits.length)capFail(scope==="split"?"Нет титров, пересекающихся со вставками 50/50.":"Не найдены титры в выбранной области.");
            var token=toJSON(stamp);
            if(!expected)return {ok:true,count:edits.length,token:token};
            if(expected!==token)capFail("Положение или текст изменились после предпросмотра. Повторите запрос.");
            var changed=[];
            app.beginUndoGroup("AI B-Roll · Положение титров");
            try{
                for(i=0;i<edits.length;i++){
                    var e=edits[i];
                    if(e.before!==e.expr){changed.push(e);e.prop.expression=e.expr;}
                    for(j=0;j<e.spans.length;j++){
                        var at=(e.spans[j][0]+e.spans[j][1])/2;
                        var y=e.prop.valueAtTime(at,false)[1]-(e.prop.valueAtTime(at,true)[1]-e.rest);
                        var measured=((y+e.center)*e.parent[0]+e.parent[1])*axis[0]+axis[1];
                        if(e.prop.expressionError || !e.prop.expressionEnabled || !(Math.abs(measured-target)<.5))
                            capFail("AE не подтвердил положение титров. Изменения отменены.");
                    }
                }
                if(chatLabel && changed.length)lastPlacement={master:master,label:chatLabel,token:setToken,edits:changed};
                return {ok:true,count:edits.length,changed:changed.length,y:target};
            }catch(error){
                for(i=changed.length-1;i>=0;i--)changed[i].prop.expression=changed[i].before;
                throw error;
            }finally{app.endUndoGroup();}
        });
    };
    function capDecodeRows(payload, comp, wholeSet) {
        var lines=payload ? payload.split("\n") : [], result=[], seen={};
        if (!wholeSet && (lines.length>30 || payload.length>500000)) capFail("Слишком большая партия субтитров.");
        for (var i=0;i<lines.length;i++) {
            var r=lines[i].split("\t"), id=r[0];
            if ((r.length!==7 && r.length!==9 && r.length!==11) || !/^(w\d+-\d+|s\d+-\d+-\d+|f\d+)$/.test(id) || seen[id]) capFail("Некорректный ID реплики.");
            seen[id]=true;
            var a=capNum(r[1],0,Math.round(comp.duration/comp.frameDuration)), b=capNum(r[2],1,Math.round(comp.duration/comp.frameDuration));
            var text=decodeURIComponent(r[3]).replace(/\n/g,"\r");
            if (a!==Math.floor(a) || b!==Math.floor(b) || b<=a || !text || text.length>4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text))
                capFail("Некорректные границы или текст реплики.");
            var spans=[], specs=r[4] ? r[4].split(";") : [];
            for (var j=0;j<specs.length;j++) {
                var v=specs[j].split(",");
                if (v.length!==4) capFail("Некорректная подсветка слова.");
                var left=capNum(v[0],0,comp.duration+0.001), right=capNum(v[1],left,comp.duration+0.001);
                spans.push([left,right,capNum(v[2],0,text.length),capNum(v[3],1,text.length)]);
            }
            var layout=decodeURIComponent(r[7]||""), offset=capNum(r[8]||"0",0,layout.length);
            if (layout && (layout.length>4000 || layout.substr(offset,text.length)!==text)) capFail("Некорректное положение слова.");
            var accents=[], accentsRaw=r[9] ? r[9].split(";") : [], lastAccent=0;
            if(accentsRaw.length>2) capFail("Слишком много акцентов в одной реплике.");
            for(var k=0;k<accentsRaw.length;k++) {
                var bounds=accentsRaw[k].split(",");
                if(bounds.length!==2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) capFail("Некорректный диапазон акцента.");
                var start=capNum(bounds[0],lastAccent,text.length-1), end=capNum(bounds[1],start+1,text.length);
                accents.push([start,end]); lastAccent=end;
            }
            var previousText=r[10] ? decodeURIComponent(r[10]).replace(/\n/g,"\r") : null;
            if(previousText && previousText.length>4000) capFail("Прежний текст реплики слишком длинный.");
            result.push({id:id,a:a,b:b,text:text,spans:spans,nativeId:capNum(r[5],0,2147483647),
                template:capNum(r[6],0,2147483647),layout:layout,offset:offset,accents:accents,previousText:previousText});
        }
        return result;
    }
    var capLookAnimator="AI · Буквы по референсу";
    var capLookExpression="// AI-BRoll caption look\n";
    function capLook(animation) { return animation==="elena" || animation==="alla"; }
    function capStyle(layer, style, create, accents) {
        var prop=capSource(layer);
        if (prop.numKeys || prop.expressionEnabled) capFail("У Source Text есть ручные ключи или выражение. Слой сохранён.");
        var d=prop.value;
        d.font=style.font; d.fontSize=style.size; d.applyFill=true; d.fillColor=style.fill;
        d.applyStroke=style.outline>0;
        if (d.applyStroke) { d.strokeColor=style.stroke; d.strokeWidth=style.outline; d.strokeOverFill=false; }
        var reference=capLook(style.animation), previous=!!capAnimator(capAnimators(layer),capLookAnimator);
        if (typeof FontCapsOption!=="undefined") d.fontCapsOption=FontCapsOption.FONT_NORMAL_CAPS;
        if (create || reference || previous) d.justification=style.animation==="alla" ? ParagraphJustification.LEFT_JUSTIFY : ParagraphJustification.CENTER_JUSTIFY;
        if (reference || previous) {
            var alla=style.animation==="alla", montserrat=alla && style.font==="Montserrat-MediumItalic";
            d.fauxItalic=alla && !montserrat;
            d.fauxBold=false;
            if (alla) {
                d.autoLeading=false;
                d.leading=style.size*1.04;
                if (accents && typeof d.characterRange==="function") {
                    for(var i=0;i<accents.length;i++) {
                        var range=d.characterRange(accents[i][0],accents[i][1]);
                        range.fauxItalic=false;
                        range.fauxBold=!montserrat;
                        if (montserrat) range.font="Montserrat-SemiBold";
                        range.fontSize=Math.max(4,style.size*.96);
                        range.fillColor=style.accent;
                        if (typeof FontCapsOption!=="undefined") range.fontCapsOption=FontCapsOption.FONT_ALL_CAPS;
                    }
                }
            }
        }
        prop.setValue(d);
    }
    function capTransform(layer, prop) { return layer.property("ADBE Transform Group").property(prop); }
    function capAccentProperty(layer) {
        var animators=layer.property("ADBE Text Properties").property("ADBE Text Animators");
        var active=animators.property("AI · Активное слово");
        return active && active.property("ADBE Text Animator Properties").property("ADBE Text Fill Color");
    }
    function capBackground(comp, layer, cue, style) {
        var bg=comp.layers.addShape();
        try {
            bg.comment=capPrefix+"bg-"+cue.id; bg.name="Фон · "+cue.id; bg.moveAfter(layer);
            bg.setParentWithJump(layer);
            capTransform(bg,"ADBE Position").setValue([0,0]);
            var shapes=bg.property("ADBE Root Vectors Group");
            var rect=shapes.addProperty("ADBE Vector Shape - Rect");
            var bounds="var r=parent.sourceRectAtTime(parent.sourceTime(time),false); ";
            rect.property("ADBE Vector Rect Size").expression=bounds+"[r.width+28,r.height+18]";
            rect.property("ADBE Vector Rect Position").expression=bounds+"[r.left+r.width/2,r.top+r.height/2]";
            rect.property("ADBE Vector Rect Roundness").setValue(style.roundness);
            shapes.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue(style.background);
            capTransform(bg,"ADBE Opacity").expression="parent.transform.opacity";
            bg.inPoint=layer.inPoint; bg.outPoint=layer.outPoint;
        } catch(e) { bg.remove(); throw e; }
        return bg;
    }
    function capHighlight(layer, spans, color) {
        var animators=layer.property("ADBE Text Properties").property("ADBE Text Animators");
        for (var i=animators.numProperties;i>=1;i--) if (animators.property(i).name==="AI · Активное слово") animators.property(i).remove();
        if (!spans.length) return;
        var animator=animators.addProperty("ADBE Text Animator"); animator.name="AI · Активное слово";
        animator.property("ADBE Text Animator Properties").addProperty("ADBE Text Fill Color").setValue(color);
        var selector=animator.property("ADBE Text Selectors").addProperty("ADBE Text Selector");
        selector.property("ADBE Text Range Advanced").property("ADBE Text Range Units").setValue(2);
        var start=selector.property("ADBE Text Index Start"), end=selector.property("ADBE Text Index End");
        function hold(prop,t,v) {
            prop.setValueAtTime(t,v);
            var key=prop.nearestKeyIndex(t);
            prop.setInterpolationTypeAtKey(key,KeyframeInterpolationType.HOLD,KeyframeInterpolationType.HOLD);
        }
        hold(start,layer.inPoint,0); hold(end,layer.inPoint,0);
        for (i=0;i<spans.length;i++) {
            var s=spans[i], a=Math.max(layer.inPoint,s[0]), b=Math.min(layer.outPoint,s[1]);
            if (a>=b) continue;
            hold(start,a,s[2]); hold(end,a,s[3]);
            hold(start,b,0); hold(end,b,0);
        }
    }
    function capCheckDecoration(comp, layer, style, bg) {
        if (bg && (bg.parent!==layer || bg.locked)) capFail("Подложка изменена или заблокирована.");
        if (bg && !style.box) capCheckChildren(comp,bg,null);
        if (bg && style.box && !bg.property("ADBE Root Vectors Group").property("ADBE Vector Graphic - Fill"))
            capFail("В подложке отсутствует исходная заливка.");
        var shadow=layer.property("ADBE Effect Parade").property("AI · Тень субтитра");
        if (shadow && shadow.matchName!=="ADBE Drop Shadow") capFail("У слоя есть другой эффект с именем тени субтитров.");
    }
    function capDecorate(comp, layer, cue, style, bg) {
        if (bg && style.box) {
            var fill=bg.property("ADBE Root Vectors Group").property("ADBE Vector Graphic - Fill");
            fill.property("ADBE Vector Fill Color").setValue(style.background);
            bg.property("ADBE Root Vectors Group").property("ADBE Vector Shape - Rect").property("ADBE Vector Rect Roundness").setValue(style.roundness);
        } else if (bg) bg.remove();
        else if (style.box) bg=capBackground(comp,layer,cue,style);
        var effects=layer.property("ADBE Effect Parade"), shadow=effects.property("AI · Тень субтитра");
        if (style.shadow) {
            if (!shadow) { shadow=effects.addProperty("ADBE Drop Shadow"); shadow.name="AI · Тень субтитра"; }
            shadow.enabled=true;
            if (capLook(style.animation)) {
                var alla=style.animation==="alla";
                var shadowColor=shadow.property(1);
                var color=alla ? [32/255,26/255,18/255] : [18/255,16/255,15/255];
                if (shadowColor.value.length===4) color.push(1);
                shadowColor.setValue(color);
                shadow.property(2).setValue(alla ? 62 : 68);
                shadow.property(3).setValue(180);
                shadow.property(4).setValue(style.size*0.075);
                shadow.property(5).setValue(style.size*(alla ? 0.31 : 0.26));
            }
        }
        if (!style.shadow && shadow) shadow.remove();
        return bg;
    }
    function capAnimate(layer, style, fd, baseScale) {
        var start=layer.inPoint, end=layer.outPoint, duration=end-start;
        var frames=Math.round(duration/fd);
        if (frames<2 || style.animation==="static") return;
        var transition=Math.min(0.18,duration/2);
        // Each AE property must receive its native shape: scalar Opacity,
        // two-component Scale or two-component Position on our 2D layers.
        if (style.animation==="fade") {
            var opacity=capTransform(layer,"ADBE Opacity");
            opacity.setValueAtTime(start,0);
            opacity.setValueAtTime(start+transition,100);
            if (frames>=4) {
                if (duration-2*transition>fd*0.0001) opacity.setValueAtTime(end-transition,100);
                opacity.setValueAtTime(end,0);
            }
            return;
        }
        if (style.animation==="pop") {
            var scale=capTransform(layer,"ADBE Scale");
            scale.setValueAtTime(start,[baseScale*0.86,baseScale*0.86]);
            scale.setValueAtTime(start+transition,[baseScale,baseScale]);
            return;
        }
        var position=capTransform(layer,"ADBE Position");
        var base=position.value;
        position.setValueAtTime(start,[base[0],base[1]+style.size*0.45]);
        position.setValueAtTime(start+transition,[base[0],base[1]]);
    }
    function capReferenceLayout(layer, comp, root, style) {
        var alla=style.animation==="alla", x=comp.width*(alla ? .091 : .5), y=comp.height*style.y;
        var position=capTransform(layer,"ADBE Position"), anchor=capTransform(layer,"ADBE Anchor Point"), scale=capTransform(layer,"ADBE Scale");
        if (root) {
            var parentPos=capTransform(root,"ADBE Position").value;
            x-=parentPos[0]; y-=parentPos[1];
        }
        position.setValue([x,y]);
        anchor.expression=capLookExpression+"var r=sourceRectAtTime(outPoint-startTime,false); [r.left"+
            (alla ? ",r.top]" : "+r.width/2,r.top+r.height/2]");
        scale.expression=capLookExpression+"var w=sourceRectAtTime(outPoint-startTime,false).width; value*Math.min(1,thisComp.width*"+
            (alla ? style.columnWidth : ".88")+"/Math.max(w,1))";
    }
    function capWordReveal(cue, fd) {
        var all=[], visible=[], word=0;
        for(var i=0;i<cue.text.length;i++) {
            while(word+1<cue.spans.length && i>=cue.spans[word][3]) word++;
            var frame=Math.max(0,Math.round(cue.spans[word][0]/fd-cue.a));
            all.push(frame);
            if(cue.text.charAt(i)!=="\r") visible.push(frame);
        }
        return "var all=["+all.join(",")+"], plain=["+visible.join(",")+"]; var f=textTotal===all.length ? all : plain; "+
            "var fd=thisComp.frameDuration; var delay=(f[Math.min(f.length-1,textIndex-1)]||0)*fd; "+
            "var dt=time-inPoint-delay; var ramp=Math.min(.12,outPoint-inPoint-fd-delay); "+
            "var t=ramp>0.000001 ? Math.max(0,Math.min(1,dt/ramp)) : 1; "+
            "dt < -0.000001 ? 100 : 88*(1-t*t*(3-2*t));";
    }
    function capReferenceMotion(layer, style, cue) {
        var group=capAnimators(layer), old=capAnimator(group,capLookAnimator);
        if (old) old.remove();
        var opacity=capTransform(layer,"ADBE Opacity");
        if (opacity.expression.indexOf(capLookExpression)===0) opacity.expression="";
        if (!capLook(style.animation)) return;
        var alla=style.animation==="alla", timed=alla && cue && cue.spans.length;
        var animator=group.addProperty("ADBE Text Animator");
        animator.name=capLookAnimator;
        var props=animator.property("ADBE Text Animator Properties");
        props.addProperty("ADBE Text Opacity").setValue(0);
        var position=props.addProperty("ADBE Text Position 3D");
        var rise=style.size*(timed ? .055 : alla ? .13 : .12);
        position.setValue(position.value.length===3 ? [0,rise,0] : [0,rise]);
        var scale=props.addProperty("ADBE Text Scale 3D");
        var initialScale=timed ? 94 : 78;
        scale.setValue(scale.value.length===3 ? [initialScale,initialScale,100] : [initialScale,initialScale]);
        var selectors=animator.property("ADBE Text Selectors");
        var expression=selectors.addProperty("ADBE Text Expressible Selector").property("ADBE Text Expressible Amount");
        if(timed) {
            expression.expression=capLookExpression+capWordReveal(cue,layer.containingComp.frameDuration);
            return;
        }
        var span="var d=outPoint-inPoint; var span=Math.max(0,d-thisComp.frameDuration); var fade=Math.min("+(alla ? ".10" : ".18")+",span*.28); ";
        expression.expression=capLookExpression+span+"var r=Math.min("+(alla ? "Math.max(.26,Math.min(2.10,textTotal*.032))" : ".31")+
            ",span-fade); var s=Math.min("+(alla ? ".12" : ".09")+",r); var delay=(r-s)*(textIndex-1)/Math.max(1,textTotal-1); "+
            "var p=s>0 ? Math.min(1,Math.max(0,(time-inPoint-delay)/s)) : 1; 100*(1-p)*(1-p);";
        opacity.expression=capLookExpression+span+"fade>0 ? value*Math.min(1,Math.max(0,(outPoint-time)/fade)) : value;";
    }
    function capFields(layer, first, second) {
        var ep=layer.essentialProperty, fields=[];
        var indices=second ? [first,second] : [first];
        for (var i=0;i<indices.length;i++) {
            var p=ep && ep.property(indices[i]);
            if (!p || p.propertyValueType!==PropertyValueType.TEXT_DOCUMENT || p.numKeys ||
                    (p.expressionEnabled && !capLiteralOverride(p)))
                capFail("Выбранный вход шаблона должен быть опубликованным Source Text без ключей.");
            fields.push(p);
        }
        return fields;
    }
    function capLiteralOverride(p) {
        return /^\/\/ AI-BRoll caption\s*\n"(?:[^"\\\r\n]|\\.)*"$/.test(p.expression.replace(/\r\n?/g,"\n"));
    }
    function capWriteText(layer, cue, style) {
        var props, values;
        if (layer instanceof TextLayer) { props=[capSource(layer)]; values=[cue.text]; }
        else {
            props=capFields(layer,style.first,style.second);
            var lines=cue.text.split("\r"); values=props.length===1 ? [cue.text] : [lines.shift(),lines.join("\r")];
        }
        for (var i=0;i<props.length;i++) {
            var prop=props[i];
            if (layer instanceof TextLayer) {
                if (prop.numKeys || prop.expressionEnabled) capFail("У текста есть ручные ключи или выражение.");
                var d=prop.value;
                if (d.text!==values[i]) { d.text=values[i]; prop.setValue(d); }
                if (prop.value.text!==values[i]) capFail("AE не подтвердил текст реплики.");
            } else {
                // Source Text overrides on AE24 require a literal expression. Only
                // our own quoted literal is replaceable; no input is executable.
                var literal="// AI-BRoll caption\n"+quoteJSON(values[i]);
                prop.expression=literal;
                // AE24's scripting valueAtTime returns the template default even
                // for a rendered override. Verify the actual instance override.
                if (!prop.expressionEnabled || prop.expressionError ||
                        prop.expression.replace(/\r\n?/g,"\n")!==literal)
                    capFail("AE не применил текстовый вход шаблона.");
            }
        }
    }
    function capPlaceWord(comp, layer, cue, pos, style) {
        var prop=capSource(layer), doc=prop.value;
        function measure(text) {
            doc.text=text; prop.setValue(doc);
            return layer.sourceRectAtTime(0,false).width;
        }
        var lines=cue.layout.split("\n"), row=cue.layout.substring(0,cue.offset).split("\n").length-1;
        var longest=0, lineWidth=0, before=0;
        for(var i=0;i<lines.length;i++) {
            var width=measure(lines[i]); longest=Math.max(longest,width);
            if(i<row) before+=lines[i].length+1;
            if(i===row) lineWidth=width;
        }
        var prefixEnd=cue.offset-before+cue.text.length;
        var right=measure(lines[row].substring(0,prefixEnd)), wordWidth=measure(cue.text);
        var rect=layer.sourceRectAtTime(0,false), scale=Math.min(1,comp.width*.88/Math.max(longest,1));
        capTransform(layer,"ADBE Anchor Point").setValue([rect.left,0]);
        capTransform(layer,"ADBE Scale").setValue([scale*100,scale*100]);
        capTransform(layer,"ADBE Position").setValue([pos[0]+scale*(right-wordWidth-lineWidth/2),
            pos[1]+scale*style.size*((row-(lines.length-1)/2)*1.2+0.32)]);
        return scale*100;
    }
    function capMake(comp, root, cue, style) {
        var layer=null, bg=null, fd=comp.frameDuration, baseScale=100;
        try {
            layer=style.template ? comp.layers.add(style.template) : comp.layers.addText(cue.text);
            layer.comment=capPrefix+cue.id; layer.name="Субтитр · "+cue.text.replace(/\r/g," ").substr(0,55);
            if (root) layer.setParentWithJump(root);
            var pos=root ? [0,0] : [comp.width/2,comp.height*(style.template ? 0.5 : style.y)];
            capTransform(layer,"ADBE Position").setValue(pos);
            if (style.template) {
                layer.audioEnabled=false;
                layer.startTime=cue.a*fd;
                if ((cue.b-cue.a)*fd>style.template.duration+0.0001) capFail("Шаблон короче реплики. Увеличьте длительность шаблона.");
                baseScale=100*Math.min(comp.width*comp.pixelAspect/(style.template.width*style.template.pixelAspect),comp.height/style.template.height);
                capTransform(layer,"ADBE Scale").setValue([baseScale,baseScale]);
            } else {
                capStyle(layer,style,true,cue.accents);
                if (cue.layout) baseScale=capPlaceWord(comp,layer,cue,pos,style);
                else {
                    capTransform(layer,"ADBE Anchor Point").expression="var r=sourceRectAtTime(time-startTime,false); [r.left+r.width/2,r.top+r.height/2]";
                    capTransform(layer,"ADBE Scale").expression="var w=sourceRectAtTime(time-startTime,false).width; value*Math.min(1,thisComp.width*0.88/Math.max(w,1))";
                }
                if (style.shadow && !capLook(style.animation)) layer.property("ADBE Effect Parade").addProperty("ADBE Drop Shadow").name="AI · Тень субтитра";
            }
            layer.inPoint=cue.a*fd; layer.outPoint=cue.b*fd;
            capWriteText(layer,cue,style);
            if (!style.template) {
                if (capLook(style.animation)) {
                    capReferenceLayout(layer,comp,root,style);
                    if(style.box) bg=capBackground(comp,layer,cue,style);
                    capDecorate(comp,layer,cue,style,bg);
                    capReferenceMotion(layer,style,cue);
                } else {
                    capHighlight(layer,cue.spans,style.accent);
                    if (style.box) bg=capBackground(comp,layer,cue,style);
                }
            }
            if (!capLook(style.animation)) {
                if (!style.template && style.letterKeys.length) capLetterStyle(layer,style.letterKeys);
                capAnimate(layer,style,fd,baseScale);
            }
            if (Math.abs(layer.inPoint-cue.a*fd)>0.001 || Math.abs(layer.outPoint-cue.b*fd)>0.001)
                capFail("AE не подтвердил границы реплики.");
            return {layer:layer,bg:bg};
        } catch(e) { if(bg)bg.remove(); if(layer)layer.remove(); throw e; }
    }
    $.aiBroll.captionBatch = function (compId,file,operation,layout,rootFlag,font,size,fill,stroke,outline,y,animation,
            accent,box,background,shadow,templateId,first,second,duration,fd,width,height,payload,decorate,letterRecipe,columnWidth,rangeSpec,setToken,speechStamp,roundness) {
        return respond(function () {
            var master=captionMaster();
            codexProject(file);
            if (master.id!==codexPositiveId(compId,"композиции")) capFail("Активная композиция изменилась.");
            if (master.comment===capPrefix+"container" || Math.abs(master.duration-Number(duration))>0.0001 ||
                    Math.abs(master.frameDuration-Number(fd))>0.000001 || master.width!==Number(width) || master.height!==Number(height))
                capFail("Композиция изменилась. Подготовьте предпросмотр заново.");
            if (!/^(create|replace|text|style|remove|finish)$/.test(operation) || !/^(flat|nested)$/.test(layout) ||
                    !/^(static|fade|pop|slide|elena|alla)$/.test(animation) || !font || font.length>128) capFail("Некорректные настройки субтитров.");
            var replacing=operation==="replace", creating=operation==="create" || replacing;
            var range=creating && rangeSpec ? capRange(master,rangeSpec) : null;
            if(creating && speechStamp){
                var speechId=codexPositiveId(rangeSpec.split("\t")[2],"слоя");
                if(speechLayerDetails(master,layerWithId(master,speechId)).speechStamp!==speechStamp)
                    capFail("Источник речи изменился. Подготовьте новый предпросмотр.");
            }
            var style={font:font,size:capNum(size,4,800),fill:capColor(fill),stroke:capColor(stroke),outline:capNum(outline,0,50),
                y:capNum(y,0.05,0.95),animation:animation,accent:capColor(accent),box:box==="1",background:capColor(background),
                shadow:shadow==="1",first:capNum(first,1,999),second:capNum(second,0,999),roundness:roundness===undefined?8:capNum(roundness,0,200)};
            if (animation==="alla") style.columnWidth=columnWidth===undefined ? .48 : capNum(columnWidth,25,75)/100;
            style.letterKeys=[];
            if (letterRecipe) {
                if (letterRecipe.length>3000) capFail("Слишком много ключей анимации букв.");
                var rawKeys=letterRecipe.split(";");
                for(var letterIndex=0;letterIndex<rawKeys.length;letterIndex++){
                    var fields=rawKeys[letterIndex].split(",");
                    if(fields.length!==3) capFail("Некорректный ключ анимации букв.");
                    style.letterKeys.push([capNum(fields[0],0,60),capNum(fields[1],0,100),capNum(fields[2],0,1)]);
                }
                if (!capValidateLetterKeys(style.letterKeys)) capFail("Некорректные ключи анимации букв.");
            }
            if (operation==="style" || ((creating || operation==="text" && animation==="alla") && !Number(templateId))) {
                capRequireInstalledFont(font);
                if (animation==="alla" && font==="Montserrat-MediumItalic") capRequireInstalledFont("Montserrat-SemiBold");
            }
            var state=capState(master), comp=state.comp, map=state.map, existing=capRows(state);
            var intervals=existing.slice(0), retiring=[];
            var chatBatch=!!setToken && (operation==="style" || operation==="text");
            if((replacing || chatBatch) && setToken!==capSetToken(state,existing)) capFail("Набор титров изменился. Повторите правку.");
            if (creating && Number(templateId)) {
                style.template=app.project.itemByID(capNum(templateId,1,2147483647));
                if (!(style.template instanceof CompItem) || style.template===master || style.template===comp ||
                    !style.template.motionGraphicsTemplateControllerCount || style.first===style.second)
                    capFail("Выберите подходящий шаблон и разные текстовые входы.");
            }
            var rows=capDecodeRows(payload,master,replacing || chatBatch), changed=0, i, cue, layer, root=map.root;
            var origin=state.origin, originalDuration=comp.duration, targetDuration=originalDuration;
            var moveOverlay=null;
            if(creating && range && layout==="nested") {
                if(state.overlay && replacing && range.start<origin-0.00025){
                    if(state.overlay.locked || state.overlay.parent || (root && root.locked))
                        capFail("Проверьте блокировку и связи прекомпа перед переносом титров.");
                    moveOverlay={start:state.overlay.inPoint,end:state.overlay.outPoint};
                }
                if(!state.overlay || moveOverlay) origin=Math.floor(range.start/master.frameDuration+1e-6)*master.frameDuration;
                if(range.start<origin-0.00025) capFail("Начало ролика теперь раньше начала прекомпа. Снимите старый набор перед пересозданием.");
                targetDuration=Math.ceil((range.end-origin)/master.frameDuration-1e-6)*master.frameDuration;
            }
            if(replacing) {
                if(!rows.length || !range) capFail("Подготовьте новый набор титров в предпросмотре.");
                capCheckSetIntervals(rows);
                var children={};
                for(i=1;i<=comp.numLayers;i++) {
                    var entry=comp.layer(i), parent=entry.parent;
                    if(parent) {
                        if(!children[parent.id]) children[parent.id]=[];
                        children[parent.id].push(entry.id);
                    }
                }
                for(i=0;i<existing.length;i++) retiring.push.apply(retiring,capRemovalLayers(comp,map,existing[i].id,children));
            }
            if(creating && range && state.overlay) {
                for(i=1;i<=comp.numLayers;i++) {
                    var child=comp.layer(i), tag=capTag(child);
                    if(tag && map[tag]===child) continue;
                    if(moveOverlay) capFail("В прекомпе есть сторонний слой. Проверьте его перед переносом титров.");
                    var visibleFrom=Math.max(child.inPoint+origin,state.overlay.inPoint);
                    var visibleTo=Math.min(child.outPoint+origin,state.overlay.outPoint);
                    if(visibleFrom<visibleTo && (visibleFrom<range.start-0.00025 || visibleTo>range.end+0.00025))
                        capFail("В прекомпе субтитров есть сторонний слой за границами ролика. Проверьте его перед обрезкой.");
                }
            }
            if(operation==="create" && range) {
                var firstClipFrame=Math.ceil(range.start/master.frameDuration-1e-6);
                var lastClipFrame=Math.ceil(range.end/master.frameDuration-1e-6);
                for(i=0;i<existing.length;i++) if(existing[i].a<firstClipFrame || existing[i].b>lastClipFrame)
                    capFail("Старые титры выходят за границы ролика. Нажмите «Заменить титры».");
            }
            if ((style.letterKeys.length || capLook(style.animation)) && style.template) capFail("Для анимации букв выберите текстовые слои.");
            for (i=0;i<rows.length;i++) {
                cue=rows[i]; layer=map[cue.id];
                if ((style.letterKeys.length || capLook(style.animation)) && /^s/.test(cue.id) && (creating || operation==="style"))
                    capFail("Для появления по буквам используйте титры без разделения на отдельные слои слов.");
                if (operation==="create" && layer) capFail("Реплика уже существует. Обновите список перед продолжением.");
                if (!creating && (!layer || layer.id!==cue.nativeId || layer.locked))
                    capFail("Реплика заблокирована, удалена или заменена. Обновите список.");
                if(range && (cue.a<range.first || cue.b>range.last)) capFail("Реплика выходит за границы выбранного диапазона.");
                if (operation==="style") {
                    if (!(layer instanceof TextLayer)) capFail("Оформление шаблона меняется в исходном прекомпе.");
                    var textProperty=capSource(layer);
                    if (textProperty.numKeys || textProperty.expressionEnabled) capFail("У Source Text есть ручные ключи или выражение. Слой сохранён.");
                    if (style.animation==="alla" && cue.previousText!==null && textProperty.value.text!==cue.previousText)
                        capFail("Текст слоя изменился. Повторно откройте оформление для этой реплики.");
                    if (decorate==="1" || capLook(style.animation)) capCheckDecoration(comp,layer,style,map["bg-"+cue.id]);
                    if (capLook(style.animation) || capAnimator(capAnimators(layer),capLookAnimator)) {
                        var position=capTransform(layer,"ADBE Position"), opacity=capTransform(layer,"ADBE Opacity");
                        if (layer.threeDLayer || position.numKeys || position.expressionEnabled ||
                                (opacity.expressionEnabled && opacity.expression.indexOf(capLookExpression)!==0))
                            capFail("У слоя есть ручная анимация размещения или прозрачности. Выберите слой без этих изменений.");
                    }
                }
                if (operation==="remove") capRemovalLayers(comp,map,cue.id);
                if (layer && operation==="text" && !(layer instanceof TextLayer) && (!layer.source || layer.source.id!==Number(templateId)))
                    capFail("Для обновления выберите исходный шаблон этой реплики.");
                if (operation==="create") {
                    var family=capWordFamily(cue.id);
                    for (var k=0;k<intervals.length;k++) if (cue.a<intervals[k].b && cue.b>intervals[k].a &&
                            !(family && capWordFamily(intervals[k].id)===family))
                        capFail("Здесь уже есть субтитры с другой разбивкой. Проверьте набор перед заменой.");
                    intervals.push(cue);
                }
            }
            app.beginUndoGroup(replacing ? "AI B-Roll · Заменить титры" : "AI B-Roll · Субтитры");
            var newContainer=null,newOverlay=null,newRoot=null, staged=[], rangeSnapshots=[], retired=[], committing=false;
            try {
                if (creating && rows.length) {
                    if ((state.overlay || root || existing.length) && (layout==="nested")!==!!state.overlay)
                        capFail("Набор уже создан с другим способом размещения.");
                    if (layout==="nested" && !state.overlay) {
                        newContainer=app.project.items.addComp("Субтитры · "+master.name,master.width,master.height,master.pixelAspect,targetDuration,master.frameRate);
                        comp=newContainer; comp.comment=capPrefix+"container";
                        newOverlay=master.layers.add(comp); newOverlay.comment=capPrefix+"overlay";
                        newOverlay.startTime=origin;
                    }
                    if(moveOverlay) state.overlay.startTime=origin;
                    if(state.overlay && comp.duration<targetDuration-0.00025) comp.duration=targetDuration;
                    if (rootFlag==="1" && !root && !existing.length) {
                        newRoot=comp.layers.addNull(); root=newRoot; root.name="Субтитры · Контроллер"; root.comment=capPrefix+"root";
                        capTransform(root,"ADBE Anchor Point").setValue([0,0]);
                        capTransform(root,"ADBE Position").setValue([comp.width/2,comp.height*(style.template ? 0.5 : style.y)]);
                    }
                    if(range) {
                        if(state.overlay) capApplyRange(state.overlay,range,rangeSnapshots);
                        else if(newOverlay) capApplyRange(newOverlay,range,rangeSnapshots);
                        if(root) capApplyRange(root,{start:range.start-origin,end:range.end-origin},rangeSnapshots);
                    }
                }
                for (i=0;i<rows.length;i++) {
                    cue=rows[i]; layer=map[cue.id];
                    if (creating) {
                        var ready=capMake(comp,root,capLocalCue(cue,origin,comp.frameDuration),style);
                        if(replacing) staged.push(ready);
                    }
                    else if (operation==="text") {
                        capWriteText(layer,cue,style);
                        if (layer instanceof TextLayer) {
                            if (capLook(style.animation) && capAnimator(capAnimators(layer),capLookAnimator)) {
                                capStyle(layer,style,false,cue.accents);
                                if (style.animation==="alla") {
                                    capReferenceLayout(layer,comp,root,style);
                                    capReferenceMotion(layer,style,capLocalCue(cue,origin,comp.frameDuration));
                                }
                            }
                            else if (!capAnimator(capAnimators(layer),capLookAnimator))
                                capHighlight(layer,capLocalCue(cue,origin,comp.frameDuration).spans,style.accent);
                        }
                    }
                    else if (operation==="style") {
                        var wasReference=!!capAnimator(capAnimators(layer),capLookAnimator), isReference=capLook(style.animation);
                        if (style.animation==="alla" && cue.previousText!==null) capWriteText(layer,cue,style);
                        capStyle(layer,style,false,style.animation==="alla" ? cue.accents : null);
                        var accentProperty=capAccentProperty(layer);
                        if (accentProperty && !accentProperty.numKeys && !accentProperty.expressionEnabled)
                            accentProperty.setValue(style.accent);
                        if (isReference) {
                            capHighlight(layer,[],style.accent);
                            capLetterStyle(layer,[]);
                        } else if (letterRecipe!==undefined) capLetterStyle(layer,style.letterKeys);
                        if (isReference || wasReference) {
                            capReferenceLayout(layer,comp,root,style);
                            capReferenceMotion(layer,style,capLocalCue(cue,origin,comp.frameDuration));
                        }
                        if (decorate==="1" || isReference || wasReference) capDecorate(comp,layer,cue,style,map["bg-"+cue.id]);
                    }
                    else if (operation==="remove") {
                        var bg=map["bg-"+cue.id];
                        if (bg && bg.parent===layer) bg.remove();
                        layer.remove();
                    }
                    changed++;
                }
                if(creating && range && (newOverlay || state.overlay) && comp.duration>targetDuration+0.00025)
                    comp.duration=targetDuration;
                if(replacing) {
                    for(i=0;i<retiring.length;i++) {
                        layer=retiring[i];
                        retired.push({layer:layer,enabled:layer.enabled,comment:layer.comment});
                        layer.enabled=false;layer.comment="";
                    }
                    committing=true;
                    for(i=0;i<retiring.length;i++) retiring[i].remove();
                } else if(operation==="finish" && existing.length===0) {
                    // Keep any manually added children and project items intact.
                    if (root) {
                        for(i=1;i<=comp.numLayers;i++) if(comp.layer(i).parent===root) capFail("У контроллера остались дочерние слои.");
                        root.remove();
                    }
                    if(state.overlay && comp.numLayers===0) {
                        capCheckChildren(master,state.overlay,null); state.overlay.remove(); comp.remove();
                    }
                }
                return {ok:true,changed:changed};
            } catch(e) {
                if(committing) capFail("Новые титры созданы, но AE не удалил часть выключенных старых слоёв. Команду можно отменить через Undo.");
                if(replacing) {
                    for(i=retired.length-1;i>=0;i--) {
                        retired[i].layer.comment=retired[i].comment;retired[i].layer.enabled=retired[i].enabled;
                    }
                    for(i=staged.length-1;i>=0;i--) {
                        if(staged[i].bg) staged[i].bg.remove();
                        staged[i].layer.remove();
                    }
                }
                if(replacing || !changed) {
                    if(state.overlay && comp.duration!==originalDuration) comp.duration=originalDuration;
                    for(i=rangeSnapshots.length-1;i>=0;i--) capTrim(rangeSnapshots[i].layer,rangeSnapshots[i].start,rangeSnapshots[i].end);
                    if(moveOverlay){
                        state.overlay.startTime=state.origin;
                        capTrim(state.overlay,moveOverlay.start,moveOverlay.end);
                    }
                    if(newRoot)newRoot.remove(); if(newOverlay)newOverlay.remove(); if(newContainer)newContainer.remove();
                }
                throw e;
            } finally { app.endUndoGroup(); }
        });
    };

    $.aiBroll.referenceFileDialog = function (kind) {
        return respond(function () {
            var file;
            if (kind === "video") {
                file = File.openDialog("Выберите видеореференс", "Video:*.mp4;*.mov;*.m4v;*.mkv;*.webm;*.avi;*.mxf;*.mts;*.m2ts", false);
            } else if (kind === "import" || kind === "style-import") {
                file = File.openDialog(kind==="style-import" ? "Выберите пакет клиентских стилей" : "Выберите пакет знаний", "JSON:*.json", false);
            } else if (kind === "export" || kind === "style-export") {
                var project = app.project && app.project.file;
                var folder = project ? project.parent : Folder.myDocuments;
                var name = kind==="export" ? "Motion-Knowledge.json" : "Motion-Client-Styles.json";
                file = new File(folder.fsName + "/" + name).saveDlg(kind==="style-export" ? "Экспорт клиентских стилей" : "Экспорт утверждённых знаний", "JSON:*.json");
            } else {
                fail("REFERENCE_INPUT", "Неизвестный тип файлового диалога.");
            }
            return {ok:true,path:file instanceof File ? file.fsName : ""};
        });
    };

    $.aiBroll.chooseSpeechSaveFile = function () {
        return respond(function () {
            var comp = activeComp();
            var projectFile = app.project.file;
            var parent = projectFile ? projectFile.parent : Folder.myDocuments;
            var baseName = comp.name.replace(/[<>:\"\/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "");
            var proposed = new File(parent.fsName + "/" + (baseName || "composition") + "-speech.json");
            var file = proposed.saveDlg("Сохранить синхронизацию речи", "JSON:*.json");
            if (file === null) {
                fail("CANCELLED", "Сохранение результата отменено.");
            }
            if (!(file instanceof File) || !/\.json$/i.test(file.name)) {
                fail("INVALID_JSON_PATH", "Укажите имя файла с расширением .json.");
            }
            return { ok: true, path: file.fsName };
        });
    };

    // A read-only probe first, then a new, silent view of the verified source
    // inside the staged Motion comp. Never move, split or retime the master.
    function filmPresenter(comp,id,inner,start,duration,expected) {
        if(comp.height<=comp.width || !(id>0) || !(duration>0))return null;
        var l=layerWithId(comp,id);
        if(!l || !l.enabled || l.guideLayer || l.parent || l.threeDLayer ||
            l.property("ADBE Mask Parade").numProperties || l.property("ADBE Effect Parade").numProperties)return null;
        var data=speechLayerDetails(comp,l).layer,src=l.source,epsilon=comp.frameDuration*.51;
        var from=(start-data.startTime)*100/data.stretch,to=from+duration*100/data.stretch;
        if(start<l.inPoint-epsilon || start+duration>l.outPoint+epsilon ||
            from < -epsilon || to>src.duration+epsilon*100/data.stretch)return null;
        var stamp=[l.id,src.id,src.width,src.height,src.pixelAspect,l.inPoint,l.outPoint,
            data.startTime,data.stretch,src.duration].join("/");
        if(!inner)return stamp;
        if(stamp!==expected)return null;
        var w=inner.width,cut=Math.floor(inner.height/2),h=inner.height-cut,aspect=src.pixelAspect/inner.pixelAspect;
        var zoom=Math.max(w/(src.width*aspect),h/src.height),boxW=w/(zoom*aspect),boxH=h/zoom;
        // Keep headroom and reserve the lower part for the caption baseline.
        var x=(src.width-boxW)/2,y=(src.height-boxH)*.51;
        var p=inner.layers.add(src);
        p.name="Спикер · нижняя половина";
        p.audioEnabled=false;
        setSpeedRemap(p,{from:0,to:inner.duration,sourceFrom:from,sourceTo:to});
        webTransform(p,[src.width/2,y+boxH/2],[w/2,cut+h/2],[zoom*100,zoom*100]);
        var mask=p.property("ADBE Mask Parade").addProperty("ADBE Mask Atom"),shape=new Shape();
        shape.vertices=[[x,y],[x+boxW,y],[x+boxW,y+boxH],[x,y+boxH]];
        shape.inTangents=[[0,0],[0,0],[0,0],[0,0]];
        shape.outTangents=[[0,0],[0,0],[0,0],[0,0]];
        shape.closed=true;
        mask.property("ADBE Mask Shape").setValue(shape);
        if(p.audioEnabled || !p.enabled || p.source.id!==src.id)return null;
        return p;
    }
    // Only move the new film graphic. Never reorder the editor's layers or split a matte.
    function placeFilmGraphic(master, graphic) {
        if (graphic.index !== 1 || master.numLayers < 2 || capTag(master.layer(2)) !== "overlay") return;
        var overlay = capState(master).overlay;
        if (overlay.hasTrackMatte || overlay.isTrackMatte) capFail("Проверьте маску слоя субтитров перед вставкой Motion.");
        graphic.moveAfter(overlay);
        if (graphic.index !== overlay.index + 1) capFail("Не удалось расположить Motion под субтитрами.");
    }

    // Resolve the sibling once: $.fileName during a later CEP call need not be host.jsx.
    if (typeof aiBrollMotionFactory === "function") {
        var chatMotion=aiBrollMotionFactory($.aiBroll, respond, fail, activeComp, toJSON, webNativeVector, webNativeColor, placeFilmGraphic, filmPresenter);
    } else if (!$.aiBroll.motionApply && typeof $.evalFile === "function" && $.fileName) {
        var motionPath = new File(new File($.fileName).parent.fsName + "/motion.jsx");
        function loadMotion(method) {
            return function (argument) {
                var loaded = respond(function () {
                    if (!motionPath.exists) fail("MOTION_HOST_MISSING", "Переустановите панель: отсутствует motion.jsx.");
                    var install = $.evalFile(motionPath);
                    if (typeof install !== "function") fail("MOTION_HOST_LOAD", "AE не смог загрузить модуль Motion Graphics.");
                    install($.aiBroll, respond, fail, activeComp, toJSON, webNativeVector, webNativeColor, placeFilmGraphic, filmPresenter);
                    return null;
                });
                return loaded === "null" ? $.aiBroll[method](argument) : loaded;
            };
        }
        var motionMethods = ["motionContext", "motionApply", "motionInspect", "motionReplace", "motionUndo", "motionFrames",
            "motionAudit", "motionRepair", "motionFinishReview", "referenceReconstruct", "motionStyleTestTarget"];
        for (var motionIndex = 0; motionIndex < motionMethods.length; motionIndex++)
            $.aiBroll[motionMethods[motionIndex]] = loadMotion(motionMethods[motionIndex]);
    }
}());
