"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const LIMITS = Object.freeze({ count: 4, bytes: 16 * 1024 * 1024, totalBytes: 32 * 1024 * 1024,
  dimension: 8192, pixels: 16 * 1024 * 1024 });
function invalid(message) { const error = new Error(message); error.code = "CODEX_IMAGE_INVALID"; return error; }
function inside(file, root) {
  const relative = path.relative(root, file);
  return relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function inspectPng(data) {
  if (!Buffer.isBuffer(data) || data.length < 57 || data.length > LIMITS.bytes ||
      !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw invalid("Для Codex требуется корректный PNG допустимого размера.");
  }
  let offset = 8, width, height, channels, imageData = false, ended = false;
  const compressed = [];
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    if (length > data.length - offset - 12) throw invalid("PNG обрезан или повреждён.");
    const type = data.toString("ascii", offset + 4, offset + 8);
    if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(offset + 8 + length)) {
      throw invalid("Контрольная сумма PNG не совпала.");
    }
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) throw invalid("PNG не содержит корректный заголовок.");
      width = data.readUInt32BE(offset + 8); height = data.readUInt32BE(offset + 12);
      channels = data[offset + 17] === 2 ? 3 : data[offset + 17] === 6 ? 4 : 0;
      if (data[offset + 16] !== 8 || !channels || data[offset + 18] || data[offset + 19] || data[offset + 20]) {
        throw invalid("Требуется статичный PNG RGB/RGBA 8-bit без чересстрочной развёртки.");
      }
      if (!width || !height || width > LIMITS.dimension || height > LIMITS.dimension || width * height > LIMITS.pixels) {
        throw invalid("Размеры изображения превышают безопасный предел Codex.");
      }
    } else if (type === "IHDR") throw invalid("PNG содержит повторный заголовок.");
    if (type === "acTL") throw invalid("Для Codex нужен статичный PNG, а не анимация.");
    if (type === "IDAT" && length) { imageData = true; compressed.push(data.subarray(offset + 8, offset + 8 + length)); }
    offset += length + 12;
    if (type === "IEND") { ended = length === 0 && offset === data.length; break; }
  }
  if (!imageData || !ended) throw invalid("PNG не содержит полного изображения.");
  const stride = width * channels + 1, expected = stride * height;
  let decoded;
  try { decoded = zlib.inflateSync(Buffer.concat(compressed), { maxOutputLength: expected }); }
  catch (_) { throw invalid("Сжатые данные PNG повреждены или превышают объявленные размеры."); }
  if (decoded.length !== expected) throw invalid("Объём пикселей PNG не совпадает с размерами.");
  for (let y = 0; y < height; y++) if (decoded[y * stride] > 4) throw invalid("PNG содержит неверный фильтр строки.");
  return { width, height };
}

// imageRoot is chosen by the local service, never by model output or CEP input.
// Snapshot bytes are staged under the existing read-only runtime grant; no new
// filesystem access is granted to Codex and auth/config files are never copied.
function stageLocalImages(images, imageRoot, runtimeDir, { inline = false } = {}) {
  if (images === undefined || Array.isArray(images) && images.length === 0) return { input: [], cleanup() {} };
  if (!Array.isArray(images) || images.length > LIMITS.count ||
      typeof imageRoot !== "string" || !path.isAbsolute(imageRoot)) throw invalid("Нужны изображения из каталога текущей задачи.");
  const rootStat = fs.lstatSync(imageRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw invalid("Каталог изображений не должен быть ссылкой.");
  const root = fs.realpathSync(imageRoot);
  const validated = [];
  let total = 0;
  for (const image of images) {
    if (!image || typeof image.path !== "string" || !path.isAbsolute(image.path) ||
        path.extname(image.path).toLowerCase() !== ".png" || !inside(path.resolve(image.path), path.resolve(imageRoot))) {
      throw invalid("Изображение находится вне каталога текущей задачи.");
    }
    const relative = path.relative(path.resolve(imageRoot), path.resolve(image.path));
    let part = path.resolve(imageRoot);
    for (const name of relative.split(path.sep)) {
      part = path.join(part, name);
      if (fs.lstatSync(part).isSymbolicLink()) throw invalid("Ссылки вместо изображений или каталогов запрещены.");
    }
    const real = fs.realpathSync(image.path);
    if (!inside(real, root)) throw invalid("Изображение выходит за разрешённый каталог.");
    const descriptor = fs.openSync(real, "r");
    let data;
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size > LIMITS.bytes || stat.size < 57) throw invalid("Недопустимый размер файла изображения.");
      data = fs.readFileSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    total += data.length;
    if (total > LIMITS.totalBytes) throw invalid("Суммарный размер изображений превышает допустимый предел.");
    const dimensions = inspectPng(data);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (image.sha256 !== undefined && image.sha256 !== sha256) throw invalid("Изображение изменилось после захвата страницы.");
    validated.push({ data, ...dimensions, sha256 });
  }
  const metadata = validated.map(({ data, ...info }) => info);
  if (inline) return {
    input: validated.map(({ data }) => ({ type: "image", url: "data:image/png;base64," + data.toString("base64") })),
    cleanup() {}, metadata
  };
  const runtime = fs.realpathSync(runtimeDir);
  const destination = fs.mkdtempSync(path.join(runtime, "image-input-"));
  const cleanup = () => {
    // Delete only this generated child, never a caller-supplied path.
    if (inside(destination, runtime) && !fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.rmSync(destination, { recursive: true, force: true });
    }
  };
  try {
    const input = validated.map((image, index) => {
      const file = path.join(destination, `${index + 1}.png`);
      fs.writeFileSync(file, image.data, { flag: "wx", mode: 0o600 });
      return { type: "localImage", path: file };
    });
    return { input, cleanup, metadata };
  } catch (error) { cleanup(); throw error; }
}

module.exports = { stageLocalImages, inspectPng, LIMITS };
