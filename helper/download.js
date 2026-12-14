"use strict";

const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const fsp = fs.promises;
const net = require("node:net");
const path = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v"]);

class DownloadError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "DownloadError";
    this.code = code;
    this.status = status || 422;
  }
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const p = address.split(".").map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19));
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.substring(7));
    return lower === "::" || lower === "::1" || lower.startsWith("fe") ||
      lower.startsWith("fc") || lower.startsWith("fd");
  }
  return true;
}

async function assertPublicHttpsUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { /* handled below */ }
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new DownloadError("UNSAFE_URL", "Ссылка скачивания должна использовать HTTPS без встроенных учётных данных.", 502);
  }
  if (net.isIP(url.hostname) || url.hostname.toLowerCase() === "localhost" || url.hostname.toLowerCase().endsWith(".localhost")) {
    throw new DownloadError("UNSAFE_URL", "Ссылка скачивания указывает на локальный адрес.", 502);
  }
  let addresses;
  try { addresses = await dns.lookup(url.hostname, { all: true }); } catch (_) {
    throw new DownloadError("DOWNLOAD_NETWORK", "Не удалось разрешить адрес сервера скачивания.", 502);
  }
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new DownloadError("UNSAFE_URL", "Ссылка скачивания указывает на закрытую сеть.", 502);
  }
  return url;
}

function safeFilename(providerName, videoId) {
  if (typeof providerName !== "string") {
    throw new DownloadError("UNSUPPORTED_FILE", "Magnific не сообщил имя файла.", 502);
  }
  const base = path.basename(providerName.replace(/\\/g, "/"));
  const clean = base.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").replace(/[. ]+$/g, "");
  const ext = path.extname(clean).toLowerCase();
  if (!clean || !VIDEO_EXTENSIONS.has(ext)) {
    throw new DownloadError("UNSUPPORTED_FILE", `Magnific предложил неподдерживаемый файл (${ext || "без расширения"}). Нужен MP4 или MOV.`, 422);
  }
  const stem = path.basename(clean, ext).slice(0, 90) || "video";
  return `magnific-${videoId}-${stem}${ext}`;
}

function isIsoBaseMedia(bytes, extension) {
  // MP4/M4V begin with an ISO BMFF `ftyp` box. QuickTime MOV may instead
  // begin with a common QuickTime atom. This is a container sniff, not a
  // guarantee that After Effects can decode the particular video codec.
  if (bytes.length < 12) return false;
  const boxSize = bytes.readUInt32BE(0);
  if (boxSize < 8) return false;
  const atom = bytes.toString("ascii", 4, 8);
  return atom === "ftyp" ||
    (extension === ".mov" && ["moov", "mdat", "wide", "free", "skip"].includes(atom));
}

function parseContentLength(value) {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value.trim())) return null;
  const bytes = Number(value.trim());
  return Number.isSafeInteger(bytes) && bytes <= MAX_VIDEO_BYTES ? bytes : null;
}

function transferProgress(bytesReceived, totalBytes, completed) {
  return {
    bytesReceived,
    totalBytes,
    // A Content-Length header is required for a meaningful transfer percentage.
    // Reserve 100% for a fully written and verified file.
    percent: totalBytes === null ? null :
      (completed ? (bytesReceived === totalBytes ? 100 : null) :
        Math.min(99, Math.floor(bytesReceived * 100 / totalBytes)))
  };
}

async function prepareOutputDirectory(baseDirectory, { verifyWrite = false } = {}) {
  if (typeof baseDirectory !== "string" || !path.isAbsolute(baseDirectory) || baseDirectory.length > 1000) {
    throw new DownloadError("INVALID_DIRECTORY", "Укажите абсолютный путь к папке проекта или выбранной папке.", 400);
  }
  const base = path.resolve(baseDirectory);
  let stats;
  try { stats = await fsp.stat(base); } catch (_) {
    throw new DownloadError("INVALID_DIRECTORY", "Выбранная папка не существует или недоступна.", 400);
  }
  if (!stats.isDirectory()) {
    throw new DownloadError("INVALID_DIRECTORY", "Указанный путь не является папкой.", 400);
  }
  const output = path.join(base, "B-roll");
  try {
    await fsp.mkdir(output, { recursive: true });
    const outputStats = await fsp.lstat(output);
    if (!outputStats.isDirectory() || outputStats.isSymbolicLink()) {
      throw new DownloadError("INVALID_DIRECTORY", "Папка B-roll должна быть обычной папкой.", 400);
    }
    if (verifyWrite) {
      const probe = path.join(output, ".aibroll-write-" + crypto.randomUUID() + ".tmp");
      const file = await fsp.open(probe, "wx");
      try { await file.writeFile("0"); }
      finally { try { await file.close(); } finally { await fsp.unlink(probe); } }
    }
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    if (error.code === "ENOSPC") throw new DownloadError("ENOSPC", "В папке проекта нет места для видео.", 507);
    if (["EACCES", "EPERM", "EBUSY"].includes(error.code)) {
      throw new DownloadError(error.code, "Helper не может записать файл в папку B-roll проекта.", 403);
    }
    throw new DownloadError("INVALID_DIRECTORY", "Не удалось подготовить папку B-roll проекта.", 400);
  }
  return output;
}

async function fetchDownloadResponse(ticketUrl, fetchImpl, signal) {
  let url = ticketUrl;
  for (let redirects = 0; redirects < 6; redirects++) {
    await assertPublicHttpsUrl(url);
    let response;
    try {
      // Never forward the Magnific API key to the signed third-party URL.
      response = await fetchImpl(url, { method: "GET", redirect: "manual", signal });
    } catch (_) {
      if (signal.aborted) throw new DownloadError("DOWNLOAD_TIMEOUT", "Истекло время получения файла Magnific.", 504);
      throw new DownloadError("DOWNLOAD_NETWORK", "Не удалось скачать видео: соединение прервано или истекло время ожидания.", 502);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new DownloadError("DOWNLOAD_NETWORK", "Сервер скачивания вернул перенаправление без адреса.", 502);
      try { url = new URL(location, url).toString(); } catch (_) {
        throw new DownloadError("DOWNLOAD_NETWORK", "Сервер скачивания вернул неверный адрес перенаправления.", 502);
      }
      if (response.body) await response.body.cancel();
      continue;
    }
    if (!response.ok) {
      if (response.body) await response.body.cancel();
      throw new DownloadError("DOWNLOAD_HTTP_ERROR", `Сервер файла вернул HTTP ${response.status}.`, 502);
    }
    return response;
  }
  throw new DownloadError("DOWNLOAD_NETWORK", "Слишком много перенаправлений при скачивании.", 502);
}

async function uniqueDestination(directory, filename) {
  const extension = path.extname(filename);
  const stem = path.basename(filename, extension);
  for (let n = 0; n < 1000; n++) {
    const candidate = path.join(directory, n ? `${stem}-${n}${extension}` : filename);
    try { await fsp.access(candidate); } catch (_) { return candidate; }
  }
  throw new DownloadError("FILE_EXISTS", "Не удалось подобрать свободное имя для B-roll.", 409);
}

async function downloadVideo(ticket, videoId, baseDirectory, options) {
  const fetchImpl = (options && options.fetchImpl) || globalThis.fetch;
  const onProgress = options && typeof options.onProgress === "function" ? options.onProgress : null;
  const output = await prepareOutputDirectory(baseDirectory);
  const filename = safeFilename(ticket.filename, videoId);
  const extension = path.extname(filename).toLowerCase();
  const destination = await uniqueDestination(output, filename);
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = await fetchDownloadResponse(ticket.url, fetchImpl, signal);
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const rawContentLength = response.headers.get("content-length");
  const declaredSize = Number(rawContentLength || 0);
  const totalBytes = parseContentLength(rawContentLength);
  if (/text\/|json|xml|html|image\//.test(contentType)) {
    if (response.body) await response.body.cancel();
    throw new DownloadError("UNSUPPORTED_FILE", "Сервер вернул текст, JSON, HTML или изображение вместо видео.", 502);
  }
  if (declaredSize > MAX_VIDEO_BYTES) {
    if (response.body) await response.body.cancel();
    throw new DownloadError("FILE_TOO_LARGE", "Видео больше допустимых 2 ГиБ.", 413);
  }
  if (!response.body) throw new DownloadError("EMPTY_FILE", "Сервер не вернул содержимое файла.", 502);

  const temporary = path.join(output, `.magnific-${videoId}-${crypto.randomUUID()}.part`);
  let bytes = 0;
  let prefix = Buffer.alloc(0);
  let checked = false;
  const validator = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > MAX_VIDEO_BYTES) return callback(new DownloadError("FILE_TOO_LARGE", "Видео больше допустимых 2 ГиБ.", 413));
      if (!checked) {
        prefix = Buffer.concat([prefix, chunk.subarray(0, Math.max(0, 16 - prefix.length))]);
        if (prefix.length >= 12) {
          checked = true;
          if (!isIsoBaseMedia(prefix, extension)) {
            return callback(new DownloadError("UNSUPPORTED_FILE", "Полученный файл не похож на MP4/MOV (возможно, страница ошибки).", 422));
          }
        }
      }
      if (onProgress) onProgress(transferProgress(bytes, totalBytes, false));
      callback(null, chunk);
    }
  });
  try {
    if (onProgress) onProgress(transferProgress(0, totalBytes, false));
    await pipeline(Readable.fromWeb(response.body), validator, fs.createWriteStream(temporary, { flags: "wx" }), { signal });
    if (totalBytes !== null && !response.headers.get("content-encoding") && bytes !== totalBytes) {
      throw new DownloadError("DOWNLOAD_INCOMPLETE", "Получена только часть видео Magnific.", 502);
    }
    if (!checked || bytes < 1024) {
      throw new DownloadError("UNSUPPORTED_FILE", "Скачанный видеофайл пуст или повреждён.", 422);
    }
    await fsp.rename(temporary, destination);
    if (onProgress) onProgress(transferProgress(bytes, totalBytes, true));
    return { path: destination, filename: path.basename(destination), bytes, id: videoId };
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    if (error instanceof DownloadError) throw error;
    if (signal.aborted) throw new DownloadError("DOWNLOAD_TIMEOUT", "Время скачивания Magnific истекло. Неполный файл удалён.", 504);
    if (error.code === "ENOSPC") throw new DownloadError("ENOSPC", "В папке проекта нет места для видео.", 507);
    if (["EACCES", "EPERM", "EBUSY"].includes(error.code)) {
      throw new DownloadError(error.code, "Нет доступа к папке или файлу B-roll. Проверьте права и блокировку файла.", 403);
    }
    if (error instanceof TypeError) throw new DownloadError("DOWNLOAD_INCOMPLETE", "Передача видео Magnific оборвалась. Неполный файл удалён.", 502);
    throw new DownloadError("DOWNLOAD_FAILED", "Не удалось сохранить видео в папку B-roll.", 502);
  }
}

module.exports = { downloadVideo, DownloadError, isIsoBaseMedia, safeFilename,
  prepareOutputDirectory, parseContentLength, transferProgress };
