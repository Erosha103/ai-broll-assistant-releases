(function () {
    "use strict";

    var load = window.cep_node && typeof window.cep_node.require === "function"
        ? function (name) { return window.cep_node.require(name); }
        : typeof window.require === "function" ? function (name) { return window.require(name); } : null;
    if (!load) return;
    var journal, core, childProcess;
    try {
        var path = load("path");
        var root = path.dirname(load("url").fileURLToPath(window.location.href));
        core = load(path.join(root, "js", "daily-log.js"));
        journal = core.createDailyLog({ localAppData: load("process").env.LOCALAPPDATA, source: "panel", version: "0.5.1" });
        childProcess = load("child_process");
    } catch (_) { return; }

    window.AIBrollDiagnostics = {
        write: journal.write,
        classifyRequest: core.classifyRequest,
        operationId: core.operationId
    };
    var hostVersion;
    try { hostVersion = JSON.parse(window.__adobe_cep__.getHostEnvironment()).appVersion; } catch (_) {}
    var journalReady = journal.write("panel_open", "completed", { hostVersion: hostVersion });
    window.addEventListener("error", function (event) {
        if (!event.error) return;
        var script = String(event.filename || "").split(/[\\/]/).pop();
        journal.write("panel_error", "error", { area: "runtime", code: "PANEL_JS_ERROR", script: script, line: event.lineno });
    });
    window.addEventListener("unhandledrejection", function () {
        journal.write("panel_error", "error", { area: "runtime", code: "PANEL_REJECTION" });
    });

    document.addEventListener("DOMContentLoaded", function () {
        var folder = document.getElementById("diagnosticsFolder");
        var clear = document.getElementById("diagnosticsClear");
        var exportLogs = document.getElementById("diagnosticsExport");
        var status = document.getElementById("diagnosticsStatus");
        var from = document.getElementById("diagnosticsFrom");
        var to = document.getElementById("diagnosticsTo");
        var fromTime = document.getElementById("diagnosticsFromTime");
        var toTime = document.getElementById("diagnosticsToTime");
        var format = document.getElementById("diagnosticsFormat");
        folder.disabled = clear.disabled = exportLogs.disabled = false;
        from.value = to.value = core.localDay(new Date());
        fromTime.value = "00:00";
        toTime.value = "23:59";
        if (!journalReady) status.textContent = "Первая запись не сохранилась. Проверьте доступ к папке и свободное место.";

        function selectedRange() {
            if (!from.value || !to.value || !from.validity.valid || !to.validity.valid || from.value > to.value) {
                status.textContent = "Выберите даты. Начало периода должно быть не позже конца.";
                return null;
            }
            return { from: from.value, to: to.value };
        }

        function setRangeBusy(busy) {
            from.disabled = to.disabled = fromTime.disabled = toTime.disabled = format.disabled = exportLogs.disabled = clear.disabled = busy;
        }

        folder.addEventListener("click", function () {
            try {
                var directory = path.dirname(journal.ensureFolder());
                var explorer = path.join(load("process").env.SystemRoot || "C:\\Windows", "explorer.exe");
                var child = childProcess.spawn(explorer, [directory], { stdio: "ignore" });
                child.on("error", function () { status.textContent = "Не удалось открыть Проводник. Папка диагностики — " + directory; });
            } catch (_) { status.textContent = "Папка диагностики недоступна."; }
        });

        exportLogs.addEventListener("click", async function () {
            var range = selectedRange();
            if (!range) return;
            setRangeBusy(true);
            status.textContent = "Собираю журналы и отчёты за выбранный период…";
            try {
                var archive = load(path.join(root, "js", "diagnostics-zip.js"));
                var period = archive.diagnosticPeriod(range.from, range.to, fromTime.value.trim(), toTime.value.trim());
                if (!period) {
                    status.textContent = "Укажите время в формате чч:мм. Начало периода должно быть не позже конца.";
                    return;
                }
                var extension = format.value === "zip" ? "zip" : "txt";
                var entries = await archive.readDiagnostics(journal, range.from, range.to, period);
                if (!entries.length) {
                    status.textContent = "За выбранный период журналов и отчётов нет.";
                    return;
                }
                var bounds = [range.from, period.fromTime.replace(":", ""), range.to, period.toTime.replace(":", "")].join("_");
                var selection = window.cep.fs.showSaveDialogEx("Сохранить диагностику", "", [extension],
                    "AI-BRoll-Logs_" + bounds + "." + extension,
                    extension === "txt" ? "Текстовый отчёт (*.txt)" : "Архив ZIP (*.zip)");
                if (!selection || selection.err !== 0) throw new Error("Save dialog failed");
                if (!selection.data) {
                    status.textContent = "Выгрузка отменена.";
                    return;
                }
                var destination = selection.data;
                if (!path.isAbsolute(destination) || path.extname(destination).toLowerCase() !== "." + extension) {
                    status.textContent = "Укажите имя файла с расширением ." + extension + ".";
                    return;
                }
                if (extension === "txt") await archive.saveText(entries, destination, period);
                else await archive.saveZip(entries, destination);
                status.textContent = "Отчёт сохранён — " + destination + ". Источников: " + entries.length + ".";
            } catch (error) {
                status.textContent = error.code === "EEXIST" ? "Файл с таким именем уже есть. Выберите другое имя." :
                    "Не удалось сохранить диагностику. Проверьте доступ к папкам и свободное место.";
            } finally { setRangeBusy(false); }
        });

        clear.addEventListener("click", async function () {
            var range = selectedRange();
            if (!range) return;
            setRangeBusy(true);
            try {
                if (!await window.AIBrollDialog.confirm("Удалить журналы панели и Helper с " + range.from + " по " + range.to +
                    " включительно? Удаление выполняется за полные дни. Новые события продолжат записываться.",
                    { title: "Очистка журнала", acceptLabel: "Удалить записи" })) return;
                var result = journal.clearDates(range.from, range.to);
                status.textContent = result.removed ? "Удалено файлов журнала: " + result.removed + "." : "За этот период записей для удаления нет.";
                if (result.failed) status.textContent += " Не удалось удалить файлов: " + result.failed + ".";
            } catch (_) { status.textContent = "Не удалось очистить журналы. Проверьте диапазон дат и доступ к папке."; }
            finally { setRangeBusy(false); }
        });
    });
}());
