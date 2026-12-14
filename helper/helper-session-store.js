"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { defaultDirectory } = require("./magnific-secret-store");

function createHelperSessionStore({ directory = defaultDirectory(), token, pid = process.pid, port = 49361 } = {}) {
  if (typeof directory !== "string" || !path.isAbsolute(directory) ||
      typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token) ||
      !Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("Некорректные параметры локальной сессии помощника.");
  }
  const root = path.resolve(directory);
  const target = path.join(root, "helper-session.json");
  const instancePath = path.join(root, `helper-session-${pid}.json`);

  async function checkedFile(file = target) {
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) {
      throw new Error("Файл сессии помощника недоступен.");
    }
    return stat;
  }

  async function writeFile(file) {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(root);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error("Папка сессии помощника недоступна.");
    }
    await checkedFile(file);
    const temporary = path.join(root, `.helper-session.${crypto.randomUUID()}.tmp`);
    const body = JSON.stringify({ token, pid, port });
    try {
      await fs.writeFile(temporary, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }
  async function write() {
    // Publish the process-specific record first. A stale shared pointer can no
    // longer prevent a client from finding the owner of the listening port.
    await writeFile(instancePath);
    await writeFile(target);
  }

  async function removeFileIfMine(file) {
    if (!await checkedFile(file)) return false;
    let current;
    try { current = JSON.parse(await fs.readFile(file, "utf8")); }
    catch (_) { return false; }
    if (!current || current.token !== token || current.pid !== pid || current.port !== port) return false;
    await fs.rm(file, { force: true });
    return true;
  }
  async function removeIfMine() {
    await removeFileIfMine(instancePath);
    return removeFileIfMine(target);
  }

  // Only the process that successfully owns the listening socket may call this.
  // Repair stale/missing discovery data without rotating credentials or exposing
  // them over HTTP. An unchanged file is not rewritten on every heartbeat.
  async function ensureFile(file) {
    if (await checkedFile(file)) {
      let current;
      try { current = JSON.parse(await fs.readFile(file, "utf8")); }
      catch (error) { if (error.code && error.code !== "ENOENT") throw error; }
      if (current && current.token === token && current.pid === pid && current.port === port) return false;
    }
    await writeFile(file);
    return true;
  }
  async function ensure() {
    const instanceRepaired = await ensureFile(instancePath);
    const pointerRepaired = await ensureFile(target);
    return instanceRepaired || pointerRepaired;
  }

  return { write, ensure, removeIfMine, path: target, instancePath };
}

module.exports = { createHelperSessionStore };
