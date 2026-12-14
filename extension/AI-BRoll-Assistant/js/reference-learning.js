/* global AIBrollCEP, AIBrollHelper */
(function () {
    "use strict";
    var videoTypes = ["mp4", "mov", "m4v", "mkv", "webm", "avi", "mxf", "mts", "m2ts"];
    var labels = {draft:"Черновик", approved:"Утверждено", rejected:"Отклонено"};
    var focusWarning = "Опишите элемент, который нужно изучить.";
    var categories = {meaning:"Смысл", design:"Дизайн", motion:"Движение", technical:"Реализация",
        technique:"Приём", choice:"Выбор визуализации", limits:"Ограничения"};
    var certainty = {low:"низкая", medium:"средняя", high:"высокая"};
    var curves = {unknown:"мало данных", hold:"без заметного сдвига", complex:"сложное движение",
        "spring-like":"похоже на пружину", overshoot:"перелёт", linear:"равномерно",
        easeIn:"разгон", easeOut:"замедление", easeInOut:"разгон и замедление"};
    var load = window.cep_node && typeof window.cep_node.require === "function"
        ? function (name) { return window.cep_node.require(name); } : window.require;
    var source, result, resultPath, current = 0, first = 0, last = 0, job, changed = false;
    var player, animation, historyRequest = 0;
    var styleSession = null;

    function el(name) { return document.getElementById("ref" + name); }
    function append(parent, tag, value, className) {
        var node = document.createElement(tag);
        if (value !== undefined) node.textContent = value;
        if (className) node.className = className;
        parent.appendChild(node);
        return node;
    }
    function api(action, body, timeout) {
        return AIBrollHelper.requestJson("/motion/learning/" + action, {
            method:"POST", body:body || {}, timeout:timeout || 30000
        });
    }
    function status(message, kind) {
        el("Status").textContent = message;
        el("Status").className = "status " + (kind || "info");
        el("Status").hidden = !message;
    }
    function time(seconds) {
        var ms = Math.round(seconds * 1000);
        function pad(n, width) { return String(n).padStart(width, "0"); }
        return pad(Math.floor(ms / 60000), 2) + ":" + pad(Math.floor(ms / 1000) % 60, 2) + "." + pad(ms % 1000, 3);
    }
    function percent(value) { return (value * 100).toFixed(1).replace(".", ",") + "%"; }
    function uuid() {
        var bytes = window.crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        return Array.from(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("")
            .replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
    }
    function check(active) {
        if (active.stopped) throw new Error("Остановлено.");
    }
    function controls() {
        var busy = Boolean(job);
        ["Browse", "History", "Export", "Import", "Editor", "Result"].forEach(function (name) {
            el(name).disabled = busy;
        });
        el("ProgressBox").hidden = !busy || !job.cancellable;
        el("Stop").disabled = !busy || job.stopped || job.writing;
        if (el("StyleBox") && styleSession) {
            el("StyleExclude").disabled = el("StyleQueue").disabled = busy || !source;
            el("StyleTrain").disabled = busy || !styleSession.items.length;
            el("StyleClose").disabled = busy;
        }
    }
    async function progress(active) {
        if (job !== active || active.stopped || active.writing) return;
        try {
            var update = await api("progress", {jobId:active.id}, 5000);
            if (job !== active || active.stopped || active.writing) return;
            if (update.total > 0) {
                el("Progress").max = update.total;
                el("Progress").value = update.done;
            } else el("Progress").removeAttribute("value");
            if (update.stage) status(update.stage, "loading");
        } catch (_) { /* The main request reports final network errors. */ }
        if (job === active) active.timer = window.setTimeout(function () { void progress(active); }, 900);
    }
    async function run(message, operation, cancellable) {
        if (job) return;
        if (!AIBrollHelper.isConnected()) { status("Дождитесь подключения Helper.", "error"); return; }
        var active = job = {id:uuid(), cancellable:cancellable, stopped:false, writing:false};
        controls();
        player.pause();
        status(message, "loading");
        el("Progress").removeAttribute("value");
        if (cancellable) active.timer = window.setTimeout(function () { void progress(active); }, 900);
        try {
            await operation(active);
        } catch (error) {
            if (active.stopped) status(active.created ? "Композиция создана. Сравнение остановлено." : "Операция остановлена.");
            else status((active.created ? "Композиция создана. Сравнение не завершено. " : "") +
                (error.message || "Не удалось выполнить операцию."), "error");
        } finally {
            window.clearTimeout(active.timer);
            job = null;
            controls();
        }
    }
    function stop() {
        if (!job || job.writing || job.stopped) return;
        job.stopped = true;
        controls();
        status("Останавливаем обработку…", "loading");
        void api("cancel", {jobId:job.id}).catch(function () {});
    }
    async function discardDraft() {
        return !changed || window.AIBrollDialog.confirm("Изменения в выборе приёмов или заметках ещё не сохранены.",
            {title:"Оставить изменения без сохранения?", acceptLabel:"Продолжить"});
    }
    async function choose(kind, title, extensions) {
        if (typeof AIBrollCEP.referenceFileDialog === "function")
            return (await AIBrollCEP.referenceFileDialog(kind)).path;
        if (!window.cep || !window.cep.fs) throw new Error("Откройте файловый диалог в панели After Effects.");
        var fs = window.cep.fs;
        var open = fs.showOpenDialogEx || fs.showOpenDialog;
        var selection = open(false, false, title, "", extensions, title);
        if (!selection || selection.err !== 0) throw new Error("Не удалось открыть файловый диалог.");
        return selection.data && selection.data[0];
    }

    // Some versions of the CEP browser expose a dropped File only as a Blob.
    // Stream those bytes to a dedicated local source file instead of buffering a whole video.
    async function droppedSource(file, active) {
        if (file.path) return file.path;
        if (!load || !file.size) throw new Error("Не удалось открыть файл. Нажмите «Выбрать видео».");
        var fs = load("fs").promises, path = load("path"), env = load("process").env;
        var extension = path.extname(file.name).slice(1).toLowerCase();
        if (videoTypes.indexOf(extension) < 0) throw new Error("Выберите видео в поддерживаемом формате.");
        var directory = path.join(env.LOCALAPPDATA, "AI-BRoll-Assistant", "reference-learning", "input");
        await fs.mkdir(directory, {recursive:true});
        if (fs.statfs) {
            var volume = await fs.statfs(directory);
            if (volume.bavail * volume.bsize < file.size + 104857600) throw new Error("Не хватает места для локальной копии видео.");
        }
        var destination = path.join(directory, active.id + "." + extension);
        var handle = await fs.open(destination, "wx");
        try {
            var offset = 0;
            while (offset < file.size) {
                check(active);
                var bytes = new Uint8Array(await file.slice(offset, offset + 4194304).arrayBuffer());
                var written = await handle.write(load("buffer").Buffer.from(bytes));
                if (!written.bytesWritten) throw new Error("Не удалось сохранить исходное видео.");
                offset += written.bytesWritten;
                el("Progress").max = file.size;
                el("Progress").value = offset;
            }
            check(active);
            await handle.close();
            return destination;
        } catch (error) {
            await handle.close().catch(function () {});
            await fs.unlink(destination).catch(function () {});
            throw error;
        }
    }
    function openMedia(url) {
        return new Promise(function (resolve) {
            var parsed = new URL(url, "http://127.0.0.1:49361/");
            if (parsed.origin !== "http://127.0.0.1:49361") throw new Error("Путь к предпросмотру недоступен.");
            var timer = window.setTimeout(function () { done(false); }, 20000);
            function done(ready) {
                window.clearTimeout(timer);
                player.onloadeddata = player.onerror = null;
                resolve(ready);
            }
            player.onloadeddata = function () { done(player.videoWidth > 0); };
            player.onerror = function () { done(false); };
            player.preload = "auto";
            player.src = parsed.href;
            player.load();
        });
    }
    async function openSource(active, filePath, restore) {
        var item = await api("open", {filePath:filePath, jobId:active.id}, 15 * 60000);
        check(active);
        if (restore && item.videoId !== restore.videoId) throw new Error("Файл изменился с момента анализа. Откройте его как новое видео.");
        var meta = item.meta;
        if (!meta || !meta.times || !meta.times.length) throw new Error("Видеокадры не найдены.");
        source = null;
        el("Editor").hidden = true;
        el("Name").textContent = item.name;
        el("Meta").textContent = meta.width + " × " + meta.height + " · " + meta.fps.toFixed(2).replace(".", ",") +
            " кадр/с" + (meta.vfr ? " · переменная частота" : "") + " · " + time(meta.duration);
        var ready = await openMedia(item.playUrl);
        check(active);
        if (!ready) {
            status("Готовим совместимую копию для просмотра…", "loading");
            try {
                var proxy = await api("proxy", {videoId:item.videoId, jobId:active.id}, 15 * 60000);
                check(active);
                ready = await openMedia(proxy.playUrl);
            } catch (error) { check(active); status(error.message, "error"); }
        }
        check(active);
        item.filePath = filePath;
        source = item;
        if (styleSession) renderStyleQueue();
        if (!restore) {
            result = null;
            changed = false;
            el("Result").hidden = true;
            el("History").value = "";
        }
        first = restore ? restore.startFrame : 0;
        last = restore ? restore.endFrame : meta.times.length - 1;
        el("Start").max = el("End").max = meta.times.length;
        el("Seek").max = meta.times.length - 1;
        el("NativeOption").hidden = !(meta.hasFasterFrames || meta.fps > 30.01);
        el("NativeRate").checked = Boolean(restore && restore.originalFps);
        el("Mode").value = restore ? restore.mode : "full";
        el("Focus").value = restore ? restore.focus || "" : "";
        el("Loop").checked = false;
        el("Thumbs").textContent = "";
        (item.thumbnails || []).forEach(function (thumb) {
            var img = append(el("Thumbs"), "img");
            img.alt = "";
            img.src = thumb.dataUrl;
        });
        el("Editor").hidden = false;
        el("Play").disabled = !ready;
        el("Browse").textContent = "Другое видео";
        seek(first);
        updateSelection();
        status(ready ? "" : "Кодек недоступен в плеере. Исходные кадры можно смотреть через «Кадр 1:1».", ready ? "info" : "error");
    }
    function openFile(file) {
        return run("Открываем видео…", async function (active) {
            if (!await discardDraft()) { status(""); return; }
            var path = file ? await droppedSource(file, active) : await choose("video", "Выберите видеореференс", videoTypes);
            if (!path) { status(""); return; }
            check(active);
            await openSource(active, path);
        }, true);
    }
    function renderStyleQueue() {
        if (!styleSession) return;
        var ranges = el("StyleRanges"), rows = el("StyleItems");
        ranges.textContent = ""; rows.textContent = "";
        var plan = source && styleSession.byVideo.get(source.videoId);
        (plan ? plan.exclusions : []).forEach(function (range, index) {
            var row = append(ranges, "div", undefined, "ref-row");
            append(row, "span", "Исключены кадры " + (range.startFrame+1) + "–" + (range.endFrame+1));
            var b = append(row, "button", "Вернуть участок", "button secondary compact-button");
            b.type = "button";
            b.onclick = function () { if (!job) { plan.exclusions.splice(index, 1); renderStyleQueue(); } };
        });
        styleSession.items.forEach(function (plan, index) {
            var row = append(rows, "div", undefined, "ref-row style-entry");
            append(row, "strong", plan.name);
            append(row, "span", plan.frameCount + " кадр. · исключений " + plan.exclusions.length, "hint");
            var open = append(row, "button", "Открыть в плеере", "button secondary compact-button");
            open.type = "button";
            open.onclick = function () { void run("Открываем ролик…",function (active) { return openSource(active,plan.path); },true); };
            var remove = append(row, "button", "Убрать из очереди", "button secondary compact-button");
            remove.type = "button";
            remove.onclick = function () { if (!job) { styleSession.items.splice(index,1); renderStyleQueue(); } };
        });
        controls();
    }
    function stylePlan() {
        var plan = styleSession.byVideo.get(source.videoId);
        if (!plan) {
            plan = {videoId:source.videoId,path:source.filePath,name:source.name,frameCount:source.meta.frameCount,exclusions:[]};
            styleSession.byVideo.set(source.videoId,plan);
        }
        plan.originalFps = el("NativeRate").checked;
        plan.focus = el("Focus").value.trim();
        return plan;
    }
    function queueStyleVideo() {
        if (!source || !styleSession) return;
        var plan=stylePlan();
        if (!styleSession.items.includes(plan)) {
            if (styleSession.items.length>=20) throw new Error("В очереди может быть до 20 видео.");
            styleSession.items.push(plan);
        }
        renderStyleQueue();
    }
    function openStyleSession(profile, receive) {
        if (job) throw new Error("Сначала завершите текущую операцию обучения.");
        if (styleSession && styleSession.id!==profile.id && styleSession.items.length)
            throw new Error("В разделе «Обучение» уже есть очередь другого стиля.");
        if (styleSession?.id!==profile.id)
            styleSession={id:profile.id,items:[],byVideo:new Map(),receive:receive};
        else styleSession.receive=receive;
        el("StyleBox").hidden=false;
        el("StyleTitle").textContent="Ролики для стиля «"+(profile.draft || profile.versions[profile.versions.length-1]).title+"»";
        renderStyleQueue();
        el("Title").scrollIntoView({block:"start"});
    }
    function trainStyleQueue() {
        void run("Готовим анализ клиентского стиля…",async function (active) {
            var session=styleSession;
            if (!session || !session.items.length) return;
            var count=session.items.reduce(function (n,plan) { return n+plan.frameCount; },0);
            if (count>150 && !await window.AIBrollDialog.confirm(
                "В исходниках "+count+" кадров. Helper обработает ролики по частям. Длинные ролики требуют больше времени и запросов к Codex.",
                {title:"Разобрать "+session.items.length+" видео?",acceptLabel:"Разобрать"})) { status(""); return; }
            var analysed=[];
            for (var i=0;i<session.items.length;i++) {
                check(active);
                var plan=session.items[i];
                status("Ролик "+(i+1)+" из "+session.items.length+" · "+plan.name,"loading");
                var result=await api("analyzeStyle",{videoId:plan.videoId,exclusions:plan.exclusions,originalFps:plan.originalFps,
                    focus:plan.focus,jobId:active.id},60*60000);
                analysed=analysed.concat(result.reports.map(function (report) { return report.id; }));
            }
            check(active);
            var added=await session.receive(Array.from(new Set(analysed)));
            session.items.length=0;
            renderStyleQueue();
            status(added ? "Разборы готовы. Проверьте предложения в клиентском стиле." :
                "Эти разборы уже добавлены в стиль.","success");
        },true);
    }
    function showPosition(index) {
        current = index;
        el("Seek").value = index;
        var meta = source.meta;
        el("Time").textContent = time(meta.times[index]) + " / " + time(meta.duration);
        el("Position").textContent = "Кадр " + (index + 1) + " из " + meta.times.length;
        el("Prev").disabled = index === 0;
        el("Next").disabled = index >= meta.times.length - 1;
    }
    function seek(index) {
        if (!source) return;
        player.pause();
        var times = source.meta.times;
        index = Math.min(times.length - 1, Math.max(0, Math.round(index)));
        showPosition(index);
        if (!el("Play").disabled) {
            // Seek inside the actual PTS interval to avoid rounding to the preceding frame.
            var span = (times[index + 1] || source.meta.duration) - times[index];
            player.currentTime = times[index] + Math.max(0, Math.min(0.001, span / 4));
        }
    }
    function frameAt(seconds) {
        var times = source.meta.times, low = 0, high = times.length;
        while (low + 1 < high) {
            var middle = Math.floor((low + high) / 2);
            if (times[middle] <= seconds + 1e-6) low = middle;
            else high = middle;
        }
        return low;
    }
    function afterSelection() {
        return source.meta.times[last + 1] || source.meta.duration;
    }
    function tick() {
        if (!source || player.paused) return;
        if (el("Loop").checked && player.currentTime >= afterSelection()) player.currentTime = source.meta.times[first];
        var frame = frameAt(player.currentTime);
        if (frame !== current) showPosition(frame);
        animation = window.requestAnimationFrame(tick);
    }
    function play() {
        if (!player.paused) { player.pause(); return; }
        if (player.ended || (el("Loop").checked && (current < first || current > last))) seek(first);
        void player.play().catch(function (error) {
            if (error.name !== "AbortError") status("Не удалось запустить воспроизведение.", "error");
        });
    }
    function countFrames() {
        var meta = source.meta;
        if (el("NativeRate").checked || el("NativeOption").hidden) return last - first + 1;
        var previous = -1, count = 0, rounding = Math.min(0.0011, meta.timeBase || 0);
        for (var i = first; i <= last; i++) {
            var bucket = Math.floor((meta.times[i] - meta.times[first] + rounding) * 30 + 1e-6);
            if (previous !== bucket) { count++; previous = bucket; }
        }
        return Math.max(first < last ? 2 : 1, count);
    }
    function updateSelection() {
        var times = source.meta.times;
        el("Start").value = first + 1;
        el("End").value = last + 1;
        el("StartTime").textContent = time(times[first]);
        el("EndTime").textContent = time(times[last]);
        el("Selection").style.left = (100 * first / times.length) + "%";
        el("Selection").style.width = (100 * (last - first + 1) / times.length) + "%";
        var count = countFrames();
        var duration = afterSelection() - times[first];
        el("Estimate").textContent = "Фрагмент " + time(duration) + " · кадров для разбора " + count +
            " · максимум запросов к Codex " + Math.ceil(count / 72) + "." +
            (duration < 0.05 || duration > 120 ? " Для реконструкции в AE выберите от 0,05 до 120 с." : "");
        el("Estimate").className = count > 150 ? "hint long" : "hint";
    }
    function boundary(name, frame) {
        if (!Number.isFinite(frame)) { updateSelection(); return; }
        frame = Math.max(0, Math.min(Math.round(frame), source.meta.times.length - 1));
        if (name === "Start") { first = frame; last = Math.max(first, last); }
        else { last = frame; first = Math.min(first, last); }
        seek(frame);
        updateSelection();
    }
    async function history() {
        var seq = ++historyRequest;
        var response = await api("list");
        if (seq !== historyRequest) return;
        var list = el("History");
        list.textContent = "";
        append(list, "option", "Сохранённые разборы · " + response.items.length).value = "";
        response.items.forEach(function (item) {
            append(list, "option", labels[item.status] + " · " + item.name + " · " +
                (item.startFrame + 1) + "–" + (item.endFrame + 1) +
                (item.createdAt ? " · " + new Date(item.createdAt).toLocaleString("ru-RU") : "")).value = item.id;
        });
        list.value = result ? result.id : "";
        el("ApprovedCount").textContent = "Утверждено приёмов · " + response.approvedCount;
    }
    function syncHistory() {
        if (AIBrollHelper.isConnected()) void history().catch(function () {
            el("ApprovedCount").textContent = "История недоступна";
        });
    }
    function richLine(parent, title, value) {
        if (!value) return;
        var row = append(parent, "p");
        append(row, "strong", title + " · ");
        row.appendChild(document.createTextNode(value));
    }
    function drawTrack(container, samples, meta) {
        if (!Array.isArray(samples) || samples.length < 2) return;
        var chart = append(container, "canvas");
        chart.width = 760;
        chart.height = 160;
        chart.setAttribute("aria-label", "Центр объекта относительно ширины и высоты кадра");
        var ctx = chart.getContext("2d");
        var from = samples[0][0], span = Math.max(1, samples[samples.length - 1][0] - from);
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#404953";
        ctx.beginPath();
        ctx.moveTo(8, 80);
        ctx.lineTo(752, 80);
        ctx.stroke();
        [1, 2].forEach(function (axis) {
            ctx.strokeStyle = axis === 1 ? "#85baff" : "#ffc165";
            ctx.lineWidth = 3;
            ctx.beginPath();
            samples.forEach(function (sample, index) {
                var x = 8 + (sample[0] - from) * 744 / span;
                var y = 7 + 146 * sample[axis] / (axis === 1 ? meta.width : meta.height);
                if (index === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            });
            ctx.stroke();
        });
        append(container, "small", "Центр по кадрам · X синим, Y жёлтым. Отсчёт от левого верхнего угла.");
    }
    function measurements(item) {
        var data = item.measurements || {}, box = el("Metrics");
        box.textContent = "";
        if (data.palette && data.palette.length) {
            var colors = append(box, "div", undefined, "ref-colors");
            data.palette.forEach(function (color) {
                var field = append(colors, "div", undefined, "ref-color");
                var swatch = append(field, "i");
                if (/^#[a-f0-9]{6}$/i.test(color.hex)) swatch.style.backgroundColor = color.hex;
                append(field, "span", color.hex);
                field.title = "RGB " + color.rgb.join(", ") + (Number.isFinite(color.share) ? " · " + percent(color.share) : "");
            });
            append(box, "p", "Приблизительная палитра видеокадров после сжатия.", "hint");
        }
        if (data.cuts && data.cuts.length) richLine(box, "Возможные склейки, кадры", data.cuts.map(function (v) { return v + 1; }).join(", "));
        if (data.audio && data.audio.present) {
            var audio = data.audio;
            if (audio.peaks && audio.peaks.length) richLine(box, "Пики звука от начала фрагмента",
                audio.peaks.map(function (peak) { return time(peak.time); }).join(", "));
            if (audio.words && audio.words.length) {
                var speech = append(box, "details", undefined, "compact-details");
                append(speech, "summary", "Распознанные слова и время во фрагменте");
                audio.words.forEach(function (word) { richLine(speech, time(word.start) + "–" + time(word.end), word.text); });
            } else richLine(box, "Речь", audio.speech === "local-model-unavailable" ?
                "Локальная модель недоступна." : "Нет распознанных слов.");
        }
        (data.motion || []).forEach(function (track) {
            var title = track.id + " · кадры " + (track.startFrame + 1) + "–" + (track.endFrame + 1);
            var notes = [curves[track.curve] || track.curve, certainty[track.confidence] ? "уверенность " + certainty[track.confidence] : ""];
            if (Number.isFinite(track.peakSpeed)) notes.push("пик " + Math.round(track.peakSpeed) + " пикс/с");
            if (Number.isFinite(track.peakTime)) notes.push(time(track.peakTime));
            richLine(box, title, notes.filter(Boolean).join(" · ") || "Наблюдаемое движение");
            drawTrack(box, track.samples, item.meta);
        });
        el("Measurements").hidden = !box.childNodes.length;
        el("Measurements").open = false;
    }
    function compareFrame() {
        var frame = result.comparison.frames[Number(el("CompareSeek").value)];
        el("Original").src = frame.original;
        el("Rendered").src = frame.reconstruction;
        el("CompareTime").textContent = "Кадр " + (frame.index + 1) + " · во фрагменте " + time(frame.time) +
            (Number.isFinite(frame.similarity) ? " · сходство пикселей " + percent(frame.similarity) : "");
    }
    function comparison(data) {
        el("Compare").hidden = !data;
        var edit = data && !data.refined && typeof data.suggestedEdit === "string" ? data.suggestedEdit.trim() : "";
        el("Refinement").hidden = !edit;
        el("SuggestedEdit").textContent = edit ? "Что можно уточнить · " + edit : "";
        if (!data) return;
        var frames = data.frames || [];
        el("Original").parentElement.parentElement.hidden = !frames.length;
        el("CompareSeek").hidden = frames.length < 2;
        el("CompareTime").hidden = !frames.length;
        if (frames.length) {
            el("CompareSeek").max = frames.length - 1;
            el("CompareSeek").value = 0;
            compareFrame();
        }
        var lines = [data.summary].concat(data.observations || []);
        if (Number.isFinite(data.score)) lines.push("Среднее сходство пикселей на выбранных кадрах — " + percent(data.score) + ".");
        el("Differences").textContent = lines.filter(Boolean).join("\n");
    }
    function selectedIds() {
        return Array.from(el("Principles").querySelectorAll("input:checked"), function (box) { return box.value; });
    }
    function confirmLabel() {
        var count = selectedIds().length;
        el("Approve").textContent = "Утвердить выбранное (" + count + ")";
        el("Approve").disabled = !count;
    }
    function showResult(item, filePath) {
        result = item;
        resultPath = filePath;
        changed = false;
        el("Result").hidden = false;
        el("ResultTitle").textContent = item.name + " · кадры " + (item.startFrame + 1) + "–" +
            (item.endFrame + 1) + " · " + labels[item.status];
        el("Restore").hidden = !filePath;
        el("Coverage").textContent = "Обработано программно · " + item.frameCount + " кадров. Передано Codex · " +
            item.visualCount + ". Частей анализа · " + item.reports.length + ". Время отсчитывается от начала фрагмента.";
        var reports = el("Reports");
        reports.textContent = "";
        if (item.focus) richLine(reports, "Задача", item.focus);
        item.reports.forEach(function (report, index) {
            append(reports, "p", report.summary);
            var details = append(reports, "details", undefined, "compact-details");
            append(details, "summary", item.reports.length > 1 ? "Разбор части " + (index + 1) : "Подробный разбор и тайминги");
            richLine(details, "Дизайн", report.design);
            richLine(details, "Движение", report.movement);
            (report.objects || []).forEach(function (object) {
                richLine(details, object.id + " · " + object.role, [object.details, object.motion].filter(Boolean).join(" "));
            });
            (report.events || []).forEach(function (event) {
                var title = "Кадры " + (event.first + 1) + "–" + (event.last + 1);
                if (Number.isFinite(event.start) && Number.isFinite(event.end))
                    title += " · " + time(event.start) + "–" + time(event.end);
                if (event.overlap > 0) title += " · перекрытие " + Math.round(event.overlap * 1000) + " мс";
                richLine(details, title, event.action);
            });
            richLine(details, "Звук и речь", report.audio);
            richLine(details, "Реализация в AE", report.technical);
            richLine(details, "Что остаётся оценкой", report.uncertainties);
        });
        measurements(item);
        var duration = item.stop - item.start;
        el("Reconstruct").disabled = duration < 0.05 || duration > 120;
        if (el("Reconstruct").disabled) el("Coverage").textContent += " Для реконструкции в AE выберите от 0,05 до 120 с.";
        comparison(item.comparison);
        var holder = el("Principles");
        holder.textContent = "";
        item.principles.forEach(function (principle) {
            var label = append(holder, "label", undefined, "ref-check");
            var check = append(label, "input");
            check.type = "checkbox";
            check.value = principle.id;
            check.checked = item.selected ? item.selected.indexOf(principle.id) >= 0 : item.status === "draft";
            var body = append(label, "div");
            append(body, "strong", principle.title);
            append(body, "span", principle.rule);
            if (principle.when) append(body, "small", "Подходит · " + principle.when);
            if (principle.avoid) append(body, "small", "Ограничения · " + principle.avoid);
            append(body, "small", (categories[principle.category] || principle.category) + " · уверенность " +
                (certainty[principle.confidence] || principle.confidence));
        });
        confirmLabel();
        el("Notes").value = item.notes || "";
    }
    function analyze() {
        return run("Измеряем движение во фрагменте…", async function (active) {
            var mode = el("Mode").value, focus = el("Focus").value.trim();
            if (mode === "element" && !focus) throw new Error(focusWarning);
            if (!await discardDraft()) { status(""); return; }
            var count = countFrames();
            if (count > 150 && !await window.AIBrollDialog.confirm(el("Estimate").textContent +
                " Длинный фрагмент расходует больше лимита Codex.", {title:"Начать подробный анализ?", acceptLabel:"Анализировать"})) {
                status(""); return;
            }
            check(active);
            var reply = await api("analyze", {jobId:active.id, videoId:source.videoId, startFrame:first, endFrame:last,
                originalFps:el("NativeRate").checked, mode:mode, focus:focus}, 60 * 60000);
            check(active);
            showResult(reply.analysis, source.filePath);
            status(reply.cached ? "Открыт сохранённый разбор. Повторного запроса к Codex не было." :
                "Разбор готов. Отметьте приёмы, которые стоит применять при генерации.", "success");
            syncHistory();
        }, true);
    }
    function decide(decision) {
        return run("Сохраняем выбор…", async function () {
            var selected = selectedIds();
            if (decision === "approved" && !selected.length) throw new Error("Выберите хотя бы один приём.");
            if (result.status === "approved" && decision !== "approved" &&
                !await window.AIBrollDialog.confirm("Приёмы этого разбора перестанут участвовать в новых генерациях.",
                    {title:"Снять утверждение?", acceptLabel:"Продолжить"})) { status(""); return; }
            var reply = await api("decision", {id:result.id, status:decision, notes:el("Notes").value, selected:selected});
            showResult(reply.analysis, resultPath);
            el("ApprovedCount").textContent = "Утверждено приёмов · " + reply.approvedCount;
            status(decision === "approved" ? "Утверждённые приёмы доступны для подходящих задач." :
                decision === "rejected" ? "Разбор отклонён." : "Черновик сохранён.", "success");
            syncHistory();
        });
    }
    function reconstruct(refine) {
        if (refine && el("Refinement").hidden) return;
        return run("Подготавливаем реконструкцию…", async function (active) {
            var context = (await AIBrollCEP.motionContext({compact:true})).context;
            var target = {projectFile:context.projectFile, compId:context.compId};
            check(active);
            var request = {id:result.id, jobId:active.id};
            if (refine) request.refine = true;
            var plan = await api("reconstruct", request, 15 * 60000);
            try {
                check(active);
                active.writing = true;
                controls();
                status("AE создаёт отдельную тестовую композицию…", "loading");
                var built = await AIBrollCEP.referenceReconstruct({target:target, ticket:plan.ticket, scene:plan.scene,
                    width:plan.width, height:plan.height, frameRate:plan.frameRate, times:plan.times, directory:plan.directory});
                active.created = true;
                active.writing = false;
                controls();
                status("Сравниваем кадры исходника и реконструкции…", "loading");
                window.clearTimeout(active.timer);
                active.timer = window.setTimeout(function () { void progress(active); }, 900);
                var reply = await api("compare", {id:result.id, jobId:active.id, ticket:plan.ticket, compId:built.compId,
                    audit:built.audit}, 15 * 60000);
                check(active);
                result.comparison = reply.comparison;
                comparison(result.comparison);
                status("В AE создана отдельная композиция «" + built.name + "». Сравнение готово.", "success");
            } catch (error) {
                await api("discard", {ticket:plan.ticket}).catch(function () {});
                throw error;
            }
        }, true);
    }
    async function exportKnowledge() {
        var destination;
        if (typeof AIBrollCEP.referenceFileDialog === "function") {
            destination = (await AIBrollCEP.referenceFileDialog("export")).path;
        } else {
            var selection = window.cep.fs.showSaveDialogEx("Экспорт утверждённых знаний", "", ["json"],
                "Motion-Knowledge.json", "База знаний (*.json)");
            if (!selection || selection.err) throw new Error("Не удалось открыть окно сохранения.");
            destination = selection.data;
        }
        if (!destination) { status(""); return; }
        var path = load("path");
        if (!path.isAbsolute(destination) || /^[\\/]{2}/.test(destination) || path.extname(destination).toLowerCase() !== ".json")
            throw new Error("Укажите имя файла с расширением .json.");
        var reply = await api("export");
        try {
            await load("fs").promises.writeFile(destination, JSON.stringify(reply.pack), {flag:"wx", encoding:"utf8"});
        } catch (error) {
            throw new Error(error.code === "EEXIST" ? "Файл с таким именем уже существует. Выберите другое имя." :
                "Не удалось записать пакет. Проверьте место на диске и доступ к папке.");
        }
        status("Пакет знаний сохранён · " + destination, "success");
    }
    async function importKnowledge() {
        var file = await choose("import", "Выберите пакет знаний", ["json"]);
        if (!file) { status(""); return; }
        var path = load("path"), fs = load("fs").promises;
        if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file) || path.extname(file).toLowerCase() !== ".json")
            throw new Error("Выберите локальный файл .json.");
        var info = await fs.lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) throw new Error("Нужен обычный файл JSON до 2 МБ.");
        var pack;
        try { pack = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
        catch (_) { throw new Error("Не удалось прочитать файл базы знаний."); }
        if (!pack || !Array.isArray(pack.entries)) throw new Error("Выберите пакет, созданный через «Экспорт знаний».");
        var consent = await window.AIBrollDialog.confirm("В пакете «" + path.basename(file) + "» " +
            pack.entries.length + " записей. Приёмы будут доступны Codex при генерации.", {title:"Подключить знания?", acceptLabel:"Подключить"});
        if (!consent) { status(""); return; }
        var reply = await api("import", {pack:pack});
        el("ApprovedCount").textContent = "Утверждено приёмов · " + reply.approvedCount;
        status("Пакет подключён. Добавлено приёмов · " + reply.added + ".", "success");
        syncHistory();
    }
    async function showFrame() {
        var reply = await api("frame", {videoId:source.videoId, index:current, maxSide:0}, 120000);
        el("ImageTitle").textContent = "Кадр " + (current + 1) + " · " + time(source.meta.times[current]);
        if (reply.dataUrl) el("Image").src = reply.dataUrl;
        else {
            var url = new URL(reply.imageUrl, "http://127.0.0.1:49361/");
            if (url.origin !== "http://127.0.0.1:49361") throw new Error("Кадр недоступен.");
            el("Image").src = url.href;
        }
        el("ImageDialog").showModal();
        status("");
    }
    function selectHistory() {
        var id = el("History").value;
        if (!id) return;
        void run("Открываем сохранённый разбор…", async function () {
            if (!await discardDraft()) {
                el("History").value = result ? result.id : "";
                status("");
                return;
            }
            var reply = await api("get", {id:id});
            showResult(reply.analysis, reply.filePath);
            status("");
        });
    }
    function start() {
        if (!el("Learning")) return;
        player = el("Video");
        var drop = el("Drop");
        drop.addEventListener("dragover", function (event) {
            event.preventDefault();
            if (!job) drop.classList.add("drag");
        });
        drop.addEventListener("dragleave", function () { drop.classList.remove("drag"); });
        drop.addEventListener("drop", function (event) {
            event.preventDefault();
            drop.classList.remove("drag");
            if (job) return;
            if (styleSession && event.dataTransfer.files.length > 1) {
                var batch=Array.from(event.dataTransfer.files);
                void run("Добавляем ролики…",async function (active) {
                    if (!await discardDraft()) { status(""); return; }
                    if (styleSession.items.length+batch.length>20) throw new Error("В очереди может быть до 20 видео.");
                    for (var i=0;i<batch.length;i++) {
                        check(active);
                        await openSource(active,await droppedSource(batch[i],active));
                        queueStyleVideo();
                    }
                    status("Ролики добавлены в очередь.","success");
                },true);
                return;
            }
            if (event.dataTransfer.files.length !== 1) { status("Перетащите один видеофайл.", "error"); return; }
            void openFile(event.dataTransfer.files[0]);
        });
        el("Browse").addEventListener("click", function () { void openFile(); });
        if (el("StyleBox")) {
            el("StyleExclude").addEventListener("click",function () {
                if (job || !source || !styleSession) return;
                var plan=stylePlan();
                var ranges=plan.exclusions.concat([{startFrame:first,endFrame:last}]);
                ranges.sort(function(a,b){return a.startFrame-b.startFrame;});
                var merged=[];
                ranges.forEach(function(range){
                    var prior=merged[merged.length-1];
                    if(prior && range.startFrame<=prior.endFrame+1) prior.endFrame=Math.max(prior.endFrame,range.endFrame);
                    else merged.push({startFrame:range.startFrame,endFrame:range.endFrame});
                });
                if (merged.length===1 && merged[0].startFrame===0 && merged[0].endFrame===source.meta.frameCount-1) {
                    status("Выберите отдельный участок. Для анализа должен остаться хотя бы один кадр.","error");
                    return;
                }
                if(merged.length>30) { status("Можно исключить до 30 отдельных участков.","error");return; }
                plan.exclusions=merged;
                status("");
                renderStyleQueue();
            });
            el("StyleQueue").addEventListener("click",function () {
                try { queueStyleVideo(); } catch(error) { status(error.message,"error"); }
            });
            el("StyleTrain").addEventListener("click",trainStyleQueue);
            el("StyleClose").addEventListener("click",async function () {
                if (styleSession.items.length && !await window.AIBrollDialog.confirm("В очереди остались ролики.",
                    {title:"Закрыть очередь?",acceptLabel:"Закрыть"})) return;
                styleSession=null;
                el("StyleBox").hidden=true;
            });
        }
        el("Play").addEventListener("click", play);
        player.addEventListener("play", function () {
            el("Play").textContent = "Пауза";
            window.cancelAnimationFrame(animation);
            animation = window.requestAnimationFrame(tick);
        });
        player.addEventListener("pause", function () {
            el("Play").textContent = "Смотреть";
            window.cancelAnimationFrame(animation);
        });
        player.addEventListener("ended", function () {
            if (!source || job) return;
            if (el("Loop").checked) { seek(first); play(); }
            else showPosition(source.meta.times.length - 1);
        });
        el("Loop").addEventListener("change", function () {
            if (el("Loop").checked && (current < first || current > last)) seek(first);
        });
        el("Prev").addEventListener("click", function () { seek(current - 1); });
        el("Next").addEventListener("click", function () { seek(current + 1); });
        el("Seek").addEventListener("input", function () { seek(Number(el("Seek").value)); });
        ["Start","End"].forEach(function (name) {
            el(name).addEventListener("change", function () { boundary(name, el(name).valueAsNumber - 1); });
            el("Mark" + name).addEventListener("click", function () { boundary(name, current); });
        });
        el("NativeRate").addEventListener("change", updateSelection);
        function clearFocusWarning() {
            if (!job && el("Status").textContent === focusWarning) status("");
        }
        el("Focus").addEventListener("input", clearFocusWarning);
        el("Mode").addEventListener("change", clearFocusWarning);
        el("Full").addEventListener("click", function () { void run("Открываем исходный кадр…", showFrame); });
        el("Image").addEventListener("error", function () {
            if (el("ImageDialog").open) el("ImageDialog").close();
            status("Не удалось открыть исходный кадр. Запросите кадр ещё раз.", "error");
        });
        el("CloseImage").addEventListener("click", function () { el("ImageDialog").close(); });
        el("ImageDialog").addEventListener("close", function () { el("Image").removeAttribute("src"); });
        el("Analyze").addEventListener("click", analyze);
        el("Stop").addEventListener("click", stop);
        el("History").addEventListener("change", selectHistory);
        el("Restore").addEventListener("click", function () {
            void run("Открываем исходный фрагмент…", function (active) { return openSource(active, resultPath, result); }, true);
        });
        el("Reconstruct").addEventListener("click", function () { void reconstruct(false); });
        el("Refine").addEventListener("click", function () { void reconstruct(true); });
        el("CompareSeek").addEventListener("input", compareFrame);
        el("Principles").addEventListener("change", function () { changed = true; confirmLabel(); });
        el("Notes").addEventListener("input", function () { changed = true; });
        el("Approve").addEventListener("click", function () { void decide("approved"); });
        el("Draft").addEventListener("click", function () { void decide("draft"); });
        el("Reject").addEventListener("click", function () { void decide("rejected"); });
        el("Import").addEventListener("click", function () { void run("Проверяем пакет знаний…", importKnowledge); });
        el("Export").addEventListener("click", function () { void run("Сохраняем утверждённые знания…", exportKnowledge); });
        window.addEventListener("aibroll:connected", syncHistory);
        syncHistory();
    }
    window.AIBrollReference = {openStyleSession:openStyleSession};
    document.addEventListener("DOMContentLoaded", start);
}());
