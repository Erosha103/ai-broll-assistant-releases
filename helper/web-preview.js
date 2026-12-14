"use strict";

// Deterministic still renderer of the same PNG/transform/shape manifest sent to
// AE. It never opens a website, calls a model, or renders an MP4.
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), zlib = require("node:zlib");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const crcTable = Array.from({ length: 256 }, (_, n) => { for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0); return n >>> 0; });
function crc(data) { let value = 0xffffffff; for (const byte of data) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255]; return (value ^ 0xffffffff) >>> 0; }
function fail(message) { const error = new Error(message); error.code = "WEB_PREVIEW_INVALID"; throw error; }
function chunk(type, bytes) {
  const result = Buffer.alloc(bytes.length + 12); result.writeUInt32BE(bytes.length); result.write(type, 4); bytes.copy(result, 8);
  result.writeUInt32BE(crc(result.subarray(4, -4)), result.length - 4); return result;
}
function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
function decodePng(bytes) {
  if (bytes.length > 32 * 1024 * 1024 || bytes.length < 57 || bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a") fail("Некорректный исходный PNG.");
  let width, height, channels, position = 8, end = false; const pieces = [];
  while (position + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(position), type = bytes.toString("ascii", position + 4, position + 8);
    if (length > bytes.length - position - 12 || crc(bytes.subarray(position + 4, position + 8 + length)) !== bytes.readUInt32BE(position + 8 + length)) fail("PNG повреждён.");
    const data = bytes.subarray(position + 8, position + 8 + length);
    if (position === 8) {
      if (type !== "IHDR" || length !== 13) fail("PNG без заголовка.");
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); channels = data[9] === 2 ? 3 : data[9] === 6 ? 4 : 0;
      if (!width || !height || width > 16384 || height > 16384 || width * height > 32 * 1024 * 1024 || !channels || data[8] !== 8 || data[10] || data[11] || data[12]) fail("Для предпросмотра поддерживается обычный RGB/RGBA PNG 8-bit.");
    } else if (type === "IHDR" || type === "acTL") fail("Неподдерживаемый PNG.");
    if (type === "IDAT") pieces.push(data);
    position += length + 12;
    if (type === "IEND") { end = length === 0 && position === bytes.length; break; }
  }
  if (!end || !pieces.length) fail("PNG не завершён.");
  const stride = width * channels, expected = (stride + 1) * height;
  const raw = zlib.inflateSync(Buffer.concat(pieces), { maxOutputLength: expected });
  if (raw.length !== expected) fail("Неверный объём данных PNG.");
  const decoded = Buffer.alloc(stride * height), rgba = Buffer.alloc(width * height * 4);
  const paeth = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]; if (filter > 4) fail("Неверный фильтр PNG.");
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x, a = x >= channels ? decoded[i - channels] : 0, b = y ? decoded[i - stride] : 0, c = y && x >= channels ? decoded[i - stride - channels] : 0;
      const correction = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? Math.floor((a + b) / 2) : paeth(a, b, c);
      decoded[i] = (raw[y * (stride + 1) + 1 + x] + correction) & 255;
    }
  }
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = decoded[i * channels]; rgba[i * 4 + 1] = decoded[i * channels + 1]; rgba[i * 4 + 2] = decoded[i * channels + 2]; rgba[i * 4 + 3] = channels === 4 ? decoded[i * channels + 3] : 255;
  }
  return { width, height, rgba };
}
function renderFrame(source, manifest, frame) {
  const width = Math.round(manifest.placement.width), height = Math.round(manifest.placement.height);
  if (!width || !height || width > 4096 || height > 4096 || width * height > 8 * 1024 * 1024) fail("Размер предпросмотра превышает предел.");
  const key = manifest.motionKeys.find(k => k.frame === frame);
  if (!key || !Array.isArray(key.position) || !Array.isArray(key.scale) || !key.scale.every(v => Number.isFinite(v) && v > 0)) fail("Нет проверенного преобразования кадра.");
  const scaleX = key.scale[0] / 100, scaleY = key.scale[1] / 100, rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const sx = (x + 0.5 - key.position[0]) / scaleX - 0.5, sy = (y + 0.5 - key.position[1]) / scaleY - 0.5;
    if (sx < -0.51 || sy < -0.51 || sx > source.width - 0.49 || sy > source.height - 0.49) fail("Предпросмотр выходит за границы источника.");
    const x0 = Math.max(0, Math.floor(sx)), y0 = Math.max(0, Math.floor(sy)), x1 = Math.min(source.width - 1, x0 + 1), y1 = Math.min(source.height - 1, y0 + 1);
    const tx = Math.max(0, sx - x0), ty = Math.max(0, sy - y0), dest = (y * width + x) * 4;
    for (let c = 0; c < 4; c++) {
      const top = source.rgba[(y0 * source.width + x0) * 4 + c] * (1 - tx) + source.rgba[(y0 * source.width + x1) * 4 + c] * tx;
      const bottom = source.rgba[(y1 * source.width + x0) * 4 + c] * (1 - tx) + source.rgba[(y1 * source.width + x1) * 4 + c] * tx;
      rgba[dest + c] = Math.round(top * (1 - ty) + bottom * ty);
    }
  }
  const highlight = manifest.highlight;
  if (highlight && frame >= highlight.frame) {
    const reveal = highlight.animation?.kind === "native_reveal" && highlight.animation.durationFrames > 0
      ? Math.min(1, Math.max(0, (frame - highlight.frame) / highlight.animation.durationFrames)) : 1;
    const color = highlight.color.map(c => Math.round(255 * c)), thickness = Math.max(1, highlight.strokeWidth * scaleX);
    for (const rect of highlight.rects) {
      if (reveal === 0) continue;
      const r = { x: rect.x * scaleX + key.position[0], y: rect.y * scaleY + key.position[1], width: rect.width * scaleX, height: rect.height * scaleY };
      const yEnd = highlight.style === "underline" ? r.y + r.height + thickness : r.y + r.height;
      for (let y = Math.max(0, Math.floor(r.y - thickness)); y < Math.min(height, Math.ceil(yEnd + thickness)); y++) for (let x = Math.max(0, Math.floor(r.x - thickness)); x < Math.min(width, Math.ceil(r.x + r.width + thickness)); x++) {
        let draw, alpha = 1;
        if (highlight.style === "underline") draw = x >= r.x && x <= r.x + r.width * reveal && Math.abs(y + 0.5 - (r.y + r.height)) <= thickness / 2;
        else if (highlight.style === "box") {
          // Same clockwise closed path and linear Trim Paths End as AE.
          const px = x + 0.5, py = y + 0.5, length = 2 * (r.width + r.height) * reveal, half = thickness / 2;
          draw = (Math.abs(py-r.y)<=half && px>=r.x && px<=r.x+Math.min(r.width,length)) ||
            (length>r.width && Math.abs(px-r.x-r.width)<=half && py>=r.y && py<=r.y+Math.min(r.height,length-r.width)) ||
            (length>r.width+r.height && Math.abs(py-r.y-r.height)<=half && px<=r.x+r.width && px>=r.x+r.width-Math.min(r.width,length-r.width-r.height)) ||
            (length>2*r.width+r.height && Math.abs(px-r.x)<=half && py<=r.y+r.height && py>=r.y+r.height-Math.min(r.height,length-2*r.width-r.height));
        } else { draw = x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height; alpha = highlight.fillOpacity / 100 * reveal; }
        if (draw) { const i = (y * width + x) * 4; for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(rgba[i + c] * (1 - alpha) + color[c] * alpha); }
      }
    }
  }
  return { width, height, rgba };
}
function renderAll(manifest, prefix = "preview") {
  if (typeof prefix !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(prefix)) fail("Некорректное имя набора предпросмотра.");
  const file = manifest.asset.path, stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) fail("Исходный PNG недоступен.");
  const bytes = fs.readFileSync(file);
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== manifest.asset.sha256) fail("Исходный PNG изменился после проверки.");
  const source = decodePng(bytes);
  if (source.width !== manifest.asset.width || source.height !== manifest.asset.height) fail("Размер источника не совпал с manifest.");
  const last = manifest.endFrame - manifest.startFrame - 1;
  const movements = (manifest.actions || []).filter(action => ["scroll", "zoom"].includes(action.type));
  const target = manifest.highlight ? Math.min(last, manifest.highlight.frame + (manifest.highlight.animation?.kind === "native_reveal" ? Math.max(1, manifest.highlight.animation.durationFrames) : 1)) :
    movements.length ? Math.min(last, movements[movements.length - 1].endFrame) : Math.floor(last / 2);
  const result = {};
  for (const [name, frame] of Object.entries({ start: 0, target, end: last })) {
    const image = renderFrame(source, manifest, frame), png = encodePng(image.width, image.height, image.rgba);
    const output = path.join(path.dirname(file), `${prefix}-${name}.png`); fs.writeFileSync(output, png, { flag: "wx" });
    result[name] = { path: output, sha256: crypto.createHash("sha256").update(png).digest("hex"), width: image.width, height: image.height,
      frame, sourceHash: manifest.asset.sha256, manifestFingerprint: manifest.fingerprint };
  }
  return result;
}
function renderManifestPreviews(manifest, { signal, prefix = "preview" } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { const error = new Error("Предпросмотр отменён."); error.code = "WEB_CANCELLED"; reject(error); return; }
    if (typeof prefix !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(prefix)) { const error = new Error("Некорректное имя набора предпросмотра."); error.code = "WEB_PREVIEW_INVALID"; reject(error); return; }
    const worker = new Worker(__filename, { workerData: { manifest, prefix } }); let settled = false;
    const finish = (error, result) => { if (settled) return; settled = true; signal?.removeEventListener("abort", abort); clearTimeout(timer); if (error) reject(error); else resolve(result); };
    const abort = () => { void worker.terminate(); const error = new Error("Предпросмотр отменён."); error.code = "WEB_CANCELLED"; finish(error); };
    const timer = setTimeout(() => { void worker.terminate(); const error = new Error("Истекло время подготовки предпросмотра."); error.code = "WEB_PREVIEW_TIMEOUT"; finish(error); }, 60000);
    signal?.addEventListener("abort", abort, { once: true });
    worker.on("message", message => { if (message.error) { const error = new Error(message.error.message); error.code = message.error.code; finish(error); } else finish(null, message.result); });
    worker.on("error", error => finish(error)); worker.on("exit", code => { if (!settled) finish(new Error(`Предпросмотр остановлен (${code}).`)); });
  });
}
if (!isMainThread) { try { parentPort.postMessage({ result: renderAll(workerData.manifest, workerData.prefix) }); } catch (error) { parentPort.postMessage({ error: { code: error.code || "WEB_PREVIEW_FAILED", message: error.message } }); } }
module.exports = { renderManifestPreviews, renderFrame, decodePng, encodePng };
