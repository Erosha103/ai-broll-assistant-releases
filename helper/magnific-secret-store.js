"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const MAX_SECRET_BYTES = 16 * 1024;

class MagnificSecretError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = "MagnificSecretError";
    this.code = code;
    this.status = status;
  }
}

function defaultDirectory() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "AI-BRoll-Assistant");
}

function validateKey(value) {
  if (typeof value !== "string") {
    throw new MagnificSecretError("INVALID_API_KEY", "Введите API-ключ Magnific.", 400);
  }
  const key = value.trim();
  if (!key || Buffer.byteLength(key, "utf8") > 4096 || /[\x00-\x1f\x7f]/.test(key)) {
    throw new MagnificSecretError("INVALID_API_KEY", "API-ключ Magnific имеет неверный формат.", 400);
  }
  return key;
}

function runDpapi(mode, input, { spawnProcess = spawn, scriptPath = path.join(__dirname, "magnific-secret.ps1"),
  timeoutMs = 15000 } = {}) {
  if (process.platform !== "win32") {
    return Promise.reject(new MagnificSecretError("WINDOWS_ONLY", "Защищённое хранение ключа доступно только в Windows."));
  }
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.MAGNIFIC_API_KEY;
    // A caller (including the Codex development runtime) may prepend unsigned
    // third-party PowerShell modules. Use Windows PowerShell's own module paths.
    delete env.PSModulePath;
    let child;
    try {
      const powershell = path.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows",
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      child = spawnProcess(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive",
        "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Mode", mode], {
        windowsHide: true, shell: false, cwd: __dirname, env, stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (_) {
      reject(new MagnificSecretError("SECRET_STORE_UNAVAILABLE", "Не удалось открыть защищённое хранилище Windows."));
      return;
    }
    const output = [];
    let bytes = 0;
    let oversized = false;
    let finished = false;
    const timer = setTimeout(() => {
      child.kill();
      finish(new MagnificSecretError("SECRET_STORE_TIMEOUT", "Превышено время ожидания хранилища ключа."));
    }, timeoutMs);
    function finish(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    }
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > MAX_SECRET_BYTES) {
        oversized = true;
        child.kill();
        return;
      }
      output.push(chunk);
    });
    // stderr is deliberately discarded: it may include the input value.
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => {});
    child.on("error", () => finish(new MagnificSecretError("SECRET_STORE_UNAVAILABLE",
      "Не удалось открыть защищённое хранилище Windows.")));
    child.on("close", code => {
      if (oversized || code !== 0 || bytes === 0) {
        finish(new MagnificSecretError("SECRET_STORE_UNAVAILABLE", "Не удалось обработать ключ в хранилище Windows."));
      } else {
        finish(null, Buffer.concat(output).toString("utf8"));
      }
    });
    child.stdin.end(input, "utf8");
  });
}

function createMagnificSecretStore({ directory = defaultDirectory(), protect = runDpapi } = {}) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw new TypeError("Папка ключа Magnific должна иметь абсолютный путь.");
  }
  const root = path.resolve(directory);
  const target = path.join(root, "magnific-key.dpapi");

  async function ensureRoot() {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new MagnificSecretError("SECRET_STORE_UNAVAILABLE", "Папка хранилища ключа недоступна.");
    }
  }

  async function checkedFile() {
    let stat;
    try { stat = await fs.lstat(target); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SECRET_BYTES) {
      throw new MagnificSecretError("SECRET_STORE_UNAVAILABLE", "Файл ключа Magnific недоступен.");
    }
    return stat;
  }

  async function save(value) {
    const key = validateKey(value);
    const ciphertext = await protect("Encrypt", key);
    if (typeof ciphertext !== "string" || !ciphertext ||
        Buffer.byteLength(ciphertext, "utf8") > MAX_SECRET_BYTES) {
      throw new MagnificSecretError("SECRET_STORE_UNAVAILABLE", "Не удалось защитить ключ Magnific.");
    }
    await ensureRoot();
    await checkedFile();
    const temporary = path.join(root, `.magnific-key.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, ciphertext, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  async function load() {
    const stat = await checkedFile();
    if (!stat) return null;
    const ciphertext = await fs.readFile(target, "utf8");
    const key = await protect("Decrypt", ciphertext);
    try { return validateKey(key); }
    catch (_) {
      throw new MagnificSecretError("SECRET_STORE_UNAVAILABLE", "Не удалось прочитать сохранённый ключ Magnific.");
    }
  }

  return { save, load, path: target };
}

module.exports = { createMagnificSecretStore, MagnificSecretError, validateKey,
  defaultDirectory, runDpapi };
