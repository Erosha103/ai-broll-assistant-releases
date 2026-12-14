"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function canonicalId(id) {
  if (typeof id !== "string" || !UUID.test(id)) {
    throw new TypeError("Идентификатор монтажного плана должен быть UUID.");
  }
  return id.toLowerCase();
}

function defaultDirectory() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "AI-BRoll-Assistant", "plans");
}

function createPlanStore({ directory } = {}) {
  const root = directory === undefined ? defaultDirectory() : directory;
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("Папка монтажных планов должна иметь абсолютный путь.");
  }
  const planDirectory = path.resolve(root);

  function filePath(id) {
    return path.join(planDirectory, `${canonicalId(id)}.json`);
  }

  async function ensureDirectory() {
    await fs.mkdir(planDirectory, { recursive: true });
    const stats = await fs.lstat(planDirectory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error("Папка монтажных планов недоступна или является ссылкой.");
    }
  }

  async function save(record) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new TypeError("Монтажный план должен быть объектом.");
    }
    const id = canonicalId(record.id);
    const serialized = JSON.stringify(record);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > MAX_JSON_BYTES) {
      throw new RangeError("Монтажный план превышает ограничение 2 МБ.");
    }
    await ensureDirectory();
    const target = filePath(id);
    const temporary = path.join(planDirectory, `.${id}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
    return { id, path: target, bytes };
  }

  async function load(id) {
    const expectedId = canonicalId(id);
    const target = filePath(expectedId);
    let stats;
    try { stats = await fs.lstat(target); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_JSON_BYTES) return null;
    let data;
    try { data = await fs.readFile(target); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (data.length > MAX_JSON_BYTES) return null;
    let record;
    try { record = JSON.parse(data.toString("utf8")); }
    catch (_) { return null; }
    if (!record || typeof record !== "object" || Array.isArray(record) ||
        typeof record.id !== "string" || !UUID.test(record.id) || record.id.toLowerCase() !== expectedId) {
      return null;
    }
    return record;
  }

  async function list() {
    let entries;
    try { entries = await fs.readdir(planDirectory, { withFileTypes: true }); }
    catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const records = [];
    const names = entries.filter(entry => entry.isFile() && /^[0-9a-f-]{36}\.json$/i.test(entry.name))
      .map(entry => entry.name.slice(0, -5)).sort();
    for (const id of names) {
      if (!UUID.test(id)) continue;
      const record = await load(id);
      if (record) records.push(record);
    }
    return records;
  }

  return { save, load, list };
}

module.exports = { createPlanStore };
