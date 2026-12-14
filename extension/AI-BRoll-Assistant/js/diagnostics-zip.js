"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const execFile = require("util").promisify(require("child_process").execFile);
const { localDay } = require("./daily-log");

async function statIfPresent(target) {
  try { return await fs.promises.lstat(target); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function listFolder(folder) {
  const stat = await statIfPresent(folder);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return [];
  try { return await fs.promises.readdir(folder, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

async function readReport(file, include = () => true) {
  const expected = await statIfPresent(file);
  if (!expected || !expected.isFile() || expected.isSymbolicLink() || expected.nlink !== 1 || !include(expected)) return null;
  let handle;
  try {
    handle = await fs.promises.open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== expected.dev || stat.ino !== expected.ino || !include(stat)) return null;
    return { modified: stat.mtime, content: await handle.readFile() };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

function localTime(date) {
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, "0")).join(":");
}

function diagnosticPeriod(from, to, fromTime, toTime) {
  function boundary(day, time, seconds) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
    const date = new Date(day + "T" + time + ":" + seconds);
    return localDay(date) === day && localTime(date).slice(0, 5) === time ? date.getTime() : NaN;
  }
  const start = boundary(from, fromTime, "00.000");
  const end = boundary(to, toTime, "59.999");
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null;
  return { from, to, fromTime, toTime, start, end };
}

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString("utf16le", 2);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return Buffer.from(buffer.slice(2)).swap16().toString("utf16le");
  return buffer.toString("utf8").replace(/^\uFEFF/, "");
}

function parseRecord(line) {
  try { return JSON.parse(line); }
  catch (_) { return null; }
}

async function readDiagnostics(journal, from, to, period) {
  const logs = await journal.readRange(from, to);
  const inTime = date => !period || (date >= period.start && date <= period.end);
  const entries = [];
  for (const entry of logs) {
    if (!period) { entries.push(entry); continue; }
    const lines = decodeText(entry.content).split(/\r?\n/).filter(line => {
      const event = parseRecord(line);
      return event && typeof event.at === "string" && inTime(new Date(event.at));
    });
    if (lines.length) entries.push({ ...entry, content: Buffer.from(lines.join("\n") + "\n") });
  }
  const inRange = day => day >= from && day <= to;
  const root = path.dirname(journal.root);
  const installation = path.join(root, "installation");
  for (const entry of await listFolder(installation)) {
    const attempt = /^install-([a-f0-9]{32})\.json$/.exec(entry.name);
    if (!attempt || !entry.isFile()) continue;
    const file = await readReport(path.join(installation, entry.name));
    if (!file) continue;
    const report = parseRecord(decodeText(file.content));
    if (!report || report.schemaVersion !== 1 || report.attemptId !== attempt[1] || typeof report.finishedAt !== "string") continue;
    const finished = new Date(report.finishedAt);
    if (!Number.isFinite(finished.getTime())) continue;
    const day = localDay(finished);
    if (inRange(day) && inTime(finished)) entries.push({ day, name: "installation/" + entry.name, content: file.content });
  }

  const repair = path.join(root, "repair");
  for (const entry of await listFolder(repair)) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(entry.name)) continue;
    const folder = path.join(repair, entry.name);
    const files = await listFolder(folder);
    if (!files.some(file => file.name === "REPAIR-REPORT.md" && file.isFile())) continue;
    const report = await readReport(path.join(folder, "REPAIR-REPORT.md"), stat => inRange(localDay(stat.mtime)) && inTime(stat.mtime));
    if (!report) continue;
    const prefix = "repair/" + entry.name + "/";
    const day = localDay(report.modified);
    entries.push({ day, name: prefix + "REPAIR-REPORT.md", content: report.content, modified: report.modified });
    const patch = await readReport(path.join(folder, "repair.patch"));
    if (patch) entries.push({ day, name: prefix + "repair.patch", content: patch.content });
  }
  return entries;
}

async function saveZip(entries, destination) {
  const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ai-broll-logs-"));
  const archive = path.join(temporary, "logs.zip");
  const listFile = path.join(temporary, "file-list.txt");
  const folders = new Set();
  const names = [];
  try {
    for (const { day, name, content } of entries) {
      const parts = name.split("/");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || parts.some(part => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part))) {
        throw new Error("Invalid ZIP entry path");
      }
      let folder = temporary;
      for (const part of [day, ...parts.slice(0, -1)]) {
        folder = path.join(folder, part);
        if (!folders.has(folder)) {
          await fs.promises.mkdir(folder);
          folders.add(folder);
        }
      }
      const entry = day + "/" + name;
      names.push(entry);
      await fs.promises.writeFile(path.join(temporary, entry), content, { flag: "wx" });
    }
    await fs.promises.writeFile(listFile, names.join("\n") + "\n");
    const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    await execFile(tar, ["--format=zip", "--no-recursion", "-cf", archive, "-C", temporary, "-T", listFile],
      { windowsHide: true, timeout: 20000 });
    await fs.promises.copyFile(archive, destination, fs.constants.COPYFILE_EXCL);
  } finally {
    // Clean up only the files and directories created for this export.
    for (const name of ["logs.zip", "file-list.txt", ...names]) {
      await fs.promises.unlink(path.join(temporary, name)).catch(() => {});
    }
    for (const folder of [...folders].reverse()) await fs.promises.rmdir(folder).catch(() => {});
    await fs.promises.rmdir(temporary).catch(() => {});
  }
}

const outcomes = {
  started: "Начато", stage: "Этап", accepted: "Принято", completed: "Завершено", restored: "Восстановлено",
  cancelled: "Отменено", unknown: "Результат неизвестен", error: "Ошибка", failed: "Ошибка"
};
const installFields = {
  buildId: "Сборка", attemptId: "ID попытки", startedAt: "Начало", finishedAt: "Окончание",
  status: "Результат установки", stage: "Этап", errorCode: "Код ошибки", requestedAeMajor: "Запрошенная версия AE",
  aeMajor: "Основная версия AE", aeVersion: "Версия AE", cepMajor: "Основная версия CEP", cepVersion: "Версия CEP",
  cepVersionSource: "Источник версии CEP", panelBackupCreated: "Резервная копия панели",
  panelInstallerCompleted: "Скрипт установки панели завершён", unsignedPanelRequested: "Включение неподписанной панели запрошено",
  unsignedPanelSettingWritten: "Настройка неподписанной панели записана",
  profileWriteTarget: "Каталог с ошибкой записи"
};

function timestamp(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${localDay(date)} ${localTime(date)}.${String(date.getMilliseconds()).padStart(3, "0")}` : String(value);
}

function formatValue(value) {
  if (typeof value === "boolean") return value ? "да" : "нет";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function formatLog(entry) {
  return decodeText(entry.content).trimEnd().split(/\r?\n/).map(line => {
    const event = parseRecord(line);
    if (!event || typeof event !== "object") return line;
    const { at, operation, outcome, ...details } = event;
    const fields = [timestamp(at), outcomes[outcome] || outcome, operation];
    for (const [key, value] of Object.entries(details)) {
      if (value != null) fields.push(`${key === "code" ? "код" : key}=${formatValue(value)}`);
    }
    return fields.filter(Boolean).join(" | ");
  }).join("\n");
}

async function saveText(entries, destination, period) {
  const lines = [
    "AI B-Roll Assistant — диагностический отчёт",
    `Период по местному времени Windows: ${period.from} ${period.fromTime} — ${period.to} ${period.toTime} включительно`,
    `Источников: ${entries.length}`
  ];
  for (const entry of [...entries].sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name))) {
    const { day, name, modified } = entry;
    const description = name === "panel.ndjson" ? "Панель After Effects" :
      name === "helper.ndjson" ? "Helper" : name.startsWith("installation/") ? "Установщик" :
        name.endsWith("repair.patch") ? "Патч Codex" : "Отчёт Codex";
    lines.push("", `=== ${description} · ${day}/${name} ===`);
    if (modified) lines.push(`Сохранён: ${timestamp(modified)}`);
    if (name.endsWith(".ndjson")) lines.push(formatLog(entry));
    else if (name.startsWith("installation/")) {
      const record = parseRecord(decodeText(entry.content));
      for (const [key, value] of Object.entries(record || {})) {
        if (value == null) continue;
        const label = Object.prototype.hasOwnProperty.call(installFields, key) ? installFields[key] : key;
        const display = key === "startedAt" || key === "finishedAt" ? timestamp(value) :
          key === "status" ? (outcomes[value] || value) : formatValue(value);
        lines.push(`${label}: ${display}`);
      }
    } else lines.push(decodeText(entry.content).replace(/\r?\n$/, ""));
  }
  // BOM and CRLF preserve Cyrillic in Windows editors, including older Notepad.
  await fs.promises.writeFile(destination, "\uFEFF" + lines.join("\n").replace(/\r?\n/g, "\r\n") + "\r\n", { flag: "wx" });
}

module.exports = { diagnosticPeriod, readDiagnostics, saveText, saveZip };
