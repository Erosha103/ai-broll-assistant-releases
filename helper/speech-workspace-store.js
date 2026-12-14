"use strict";

// Private, composition-bound speech state. This is independent of montage plans
// and exported JSON files; a tombstone deliberately prevents legacy recovery.
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const MAX_BYTES = 2 * 1024 * 1024;
class SpeechWorkspaceError extends Error {
  constructor(code, message, status = 400) {
    super(message); this.name = "SpeechWorkspaceError"; this.code = code; this.status = status;
  }
}
function targetOf(raw) {
  if (!raw || typeof raw.projectFile !== "string" || !raw.projectFile.trim() ||
      raw.projectFile.length > 4096 || /[\x00-\x1f]/.test(raw.projectFile) ||
      !path.win32.isAbsolute(raw.projectFile) || !Number.isSafeInteger(raw.compositionId) || raw.compositionId < 1) {
    throw new SpeechWorkspaceError("SPEECH_WORKSPACE_TARGET", "Сохраните проект AE и откройте композицию для сохранения синхронизации.");
  }
  return { projectFile: path.win32.normalize(raw.projectFile).replace(/\\/g, "/").toLowerCase(), compositionId: raw.compositionId };
}
function targetKey(raw) { return crypto.createHash("sha256").update(JSON.stringify(targetOf(raw))).digest("hex"); }
function copy(value) { return JSON.parse(JSON.stringify(value)); }
function createSpeechWorkspaceStore({ directory, now = Date.now } = {}) {
  const root = directory || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "AI-BRoll-Assistant", "speech-workspaces");
  if (!path.isAbsolute(root)) throw new TypeError("Папка синхронизации должна иметь абсолютный путь.");
  const pending = new Map();
  const filePath = target => path.join(root, targetKey(target) + ".json");
  async function readFile(target) {
    const file = filePath(target);
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) corrupt();
    const contents = await fs.readFile(file);
    if (contents.length > MAX_BYTES) corrupt();
    let record;
    try { record = JSON.parse(contents.toString("utf8")); } catch (_) { corrupt(); }
    let sameTarget = false;
    try { sameTarget = !!record && targetKey(record.target) === targetKey(target); } catch (_) { corrupt(); }
    if (!record || record.schemaVersion !== 1 || !sameTarget ||
        typeof record.revision !== "string" || !/^[0-9a-f-]{36}$/.test(record.revision) ||
        typeof record.deleted !== "boolean" || typeof record.transcript !== "string" ||
        !Object.hasOwn(record, "result") || !Object.hasOwn(record, "selection") ||
        (record.result !== null && (typeof record.result !== "object" || Array.isArray(record.result))) ||
        (record.selection !== null && (typeof record.selection !== "object" || Array.isArray(record.selection))) ||
        typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt)) ||
        (record.deleted && (record.result !== null || record.selection !== null || record.transcript))) corrupt();
    return record;
  }
  function corrupt() {
    throw new SpeechWorkspaceError("SPEECH_WORKSPACE_CORRUPT", "Сохранённая синхронизация повреждена. Файл оставлен без изменений; загрузите экспортированный JSON после восстановления хранилища.", 409);
  }
  async function read(target) {
    const key = targetKey(target);
    if (pending.has(key)) await pending.get(key).catch(() => {});
    try { return await readFile(target); }
    catch (error) {
      if (error instanceof SpeechWorkspaceError) throw error;
      throw new SpeechWorkspaceError("SPEECH_WORKSPACE_READ_FAILED", "Не удалось прочитать сохранённую синхронизацию. Проверьте доступ к локальной папке приложения.", 500);
    }
  }
  async function save({ target, expectedRevision, result = null, selection = null, transcript = "", deleted = false, source } = {}) {
    const normalized = targetOf(target), key = targetKey(target);
    if (!(expectedRevision === 0 || (typeof expectedRevision === "string" && /^[0-9a-f-]{36}$/.test(expectedRevision)))) {
      throw new SpeechWorkspaceError("SPEECH_WORKSPACE_REVISION", "Обновите состояние синхронизации перед сохранением.", 409);
    }
    if (typeof transcript !== "string" || transcript.length > 100000 ||
        (result !== null && (typeof result !== "object" || Array.isArray(result))) ||
        (selection !== null && (typeof selection !== "object" || Array.isArray(selection)))) {
      throw new SpeechWorkspaceError("SPEECH_WORKSPACE_INVALID", "Некорректные данные сохранённой синхронизации.");
    }
    // Copy before queueing: callers cannot alter an in-flight durable write.
    const payload = copy({ result, selection, transcript });
    const previous = pending.get(key) || Promise.resolve();
    const write = previous.catch(() => {}).then(async () => {
      try {
        await fs.mkdir(root, { recursive: true });
        const stat = await fs.lstat(root);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe store");
        const current = await readFile(normalized);
        if ((current ? current.revision : 0) !== expectedRevision) {
          throw new SpeechWorkspaceError("SPEECH_WORKSPACE_CONFLICT", "Синхронизация уже изменена в другой операции. Сохранённые данные не перезаписаны; обновите состояние.", 409);
        }
        const record = { schemaVersion: 1, target: normalized, revision: crypto.randomUUID(), deleted: deleted === true,
          result: deleted ? null : payload.result, selection: deleted ? null : payload.selection,
          transcript: deleted ? "" : payload.transcript, updatedAt: new Date(now()).toISOString(),
          ...(source === "plan" ? { source: "plan" } : {}) };
        const text = JSON.stringify(record);
        if (Buffer.byteLength(text) > MAX_BYTES) throw new SpeechWorkspaceError("SPEECH_WORKSPACE_TOO_LARGE", "Синхронизация превышает допустимый размер 2 МБ.");
        const destination = filePath(normalized), temporary = destination + "." + crypto.randomUUID() + ".tmp";
        try {
          await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
          for (let attempt = 0; ; attempt += 1) {
            try { await fs.rename(temporary, destination); break; }
            catch (error) {
              if (process.platform !== "win32" || attempt >= 2 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
              await delay(75 * (attempt + 1));
            }
          }
        } finally { await fs.unlink(temporary).catch(() => {}); }
        return copy(record);
      } catch (error) {
        if (error instanceof SpeechWorkspaceError) throw error;
        throw new SpeechWorkspaceError("SPEECH_WORKSPACE_SAVE_FAILED", "Не удалось автоматически сохранить синхронизацию. Экспортируйте JSON и проверьте свободное место и права записи.", 500);
      }
    });
    pending.set(key, write);
    try { return await write; } finally { if (pending.get(key) === write) pending.delete(key); }
  }
  return { read, save, remove: ({ target, expectedRevision }) => save({ target, expectedRevision, deleted: true }) };
}
module.exports = { createSpeechWorkspaceStore, SpeechWorkspaceError, targetOf, targetKey, MAX_BYTES };
