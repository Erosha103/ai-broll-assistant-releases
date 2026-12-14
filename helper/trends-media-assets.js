"use strict";
const fs = require('node:fs'), fsp = fs.promises, path = require('node:path'), https = require('node:https'), crypto = require('node:crypto');
const { Transform } = require('node:stream'), { pipeline } = require('node:stream/promises');
const { publicUrl, resolvePublic } = require('./web-network-guard');
const { transferProgress, prepareOutputDirectory, isIsoBaseMedia } = require('./download');
const photo = require('./photo-assets');
const { TrendsError } = require('./trends-mcp');
async function openMedia(value, { signal, timeoutMs = 60000, hop = 0, method = 'GET', range, allowPartial = false } = {}) {
  signal?.throwIfAborted();
  const url = publicUrl(value);
  if (url.protocol !== 'https:' || hop > 3) throw new TrendsError('CLIENT_MEDIA_URL', 'Trends вернул некорректную ссылку.', 502);
  const ip = await resolvePublic(url.hostname);
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: url.hostname, servername: url.hostname, path: url.pathname + url.search, port: 443, agent: false, method, headers: range ? { Range: range } : {},
      lookup(_host, options, cb) { cb(null, options?.all ? [ip] : ip.address, ip.family); }
    }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const next = response.headers.location; response.destroy();
        if (!next) return reject(new TrendsError('CLIENT_MEDIA_URL', 'Ссылка Trends перенаправляет на недоступный файл.'));
        resolve(openMedia(new URL(next, url).href, { signal, timeoutMs, hop: hop + 1, method, range, allowPartial })); return;
      }
      if ([401, 403, 410].includes(response.statusCode)) { response.destroy(); reject(new TrendsError('CLIENT_LINK_EXPIRED', 'Временная ссылка недействительна. Повторите действие вручную; автоматического продления нет.', 410)); return; }
      if (response.statusCode !== 200 && !(allowPartial && [206, 416].includes(response.statusCode))) { response.destroy(); reject(new TrendsError('CLIENT_MEDIA_HTTP', 'Файл Trends недоступен (HTTP ' + response.statusCode + ').', 502)); return; }
      resolve(response);
    });
    const abort = () => req.destroy(signal.reason || new Error('cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    req.setTimeout(timeoutMs, () => req.destroy(new TrendsError('CLIENT_MEDIA_TIMEOUT', 'Загрузка файла остановлена по времени.', 504)));
    req.once('error', error => reject(error instanceof TrendsError ? error : new TrendsError('CLIENT_MEDIA_NETWORK', 'Не удалось загрузить файл Trends.', 502)));
    req.once('close', () => signal?.removeEventListener('abort', abort));
    if (signal?.aborted) abort();
    else req.end();
  });
}
async function streamRemote(url, kind, request, response, { open = openMedia } = {}) {
  const range = request.headers.range;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new TrendsError('CLIENT_MEDIA_RANGE', 'Некорректный диапазон превью.', 416);
  const controller = new AbortController(), stop = () => controller.abort();
  response.once('close', stop); request.once('aborted', stop);
  let source;
  try {
    // Signed media URLs may authorize GET only. Serve local HEAD using a
    // bounded GET and close the upstream as soon as its headers arrive.
    source = await open(url, { signal: controller.signal, method: 'GET', range: request.method === 'HEAD' ? range || 'bytes=0-0' : range, allowPartial: true });
    const mime = String(source.headers['content-type'] || '').split(';')[0].toLowerCase();
    if (/text|json|xml|html|svg/.test(mime)) throw new TrendsError('CLIENT_MEDIA_FORMAT', 'Trends вернул неподдерживаемый формат превью.');
    const safeMime = mime === 'video/quicktime' ? 'video/mp4' : /^(image\/(jpeg|png|webp)|video\/(mp4|webm))$/.test(mime) ? mime : kind === 'photo' ? 'image/jpeg' : 'video/mp4';
    const headers = { 'Content-Type': safeMime, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': 'null' };
    for (const key of ['content-length', 'content-range', 'accept-ranges']) if (source.headers[key]) headers[key] = source.headers[key];
    let status = source.statusCode || 200;
    if (request.method === 'HEAD' && !range && source.statusCode === 206) {
      const size = /\/(\d+)$/.exec(String(source.headers['content-range'] || ''));
      if (size) { headers['content-length'] = size[1]; delete headers['content-range']; status = 200; }
    }
    response.writeHead(status, headers);
    if (request.method === 'HEAD' || source.statusCode === 416) { source.destroy(); response.end(); }
    else await pipeline(source, response);
  } finally { source?.destroy(); response.removeListener('close', stop); request.removeListener('aborted', stop); }
}
async function checkedDirectory(directory) {
  await fsp.mkdir(directory, { recursive: true });
  if ((await fsp.lstat(directory)).isSymbolicLink()) throw new TrendsError('CLIENT_MEDIA_PATH', 'Каталог материалов не должен быть ссылкой.');
  return directory;
}
async function fileHash(file) {
  const hash = crypto.createHash('sha256'); for await (const data of fs.createReadStream(file)) hash.update(data); return hash.digest('hex');
}
async function readManifest(root, id, clientId) {
  try {
    const file = path.join(root, 'trends-' + id + '.json'), stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) return null;
    const data = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (data.clientId !== clientId || typeof data.filename !== 'string' || path.basename(data.filename) !== data.filename || !data.filename.startsWith('trends-' + id + '-')) return null;
    const target = path.join(root, data.filename), asset = await fsp.lstat(target);
    if (!asset.isFile() || asset.isSymbolicLink() || asset.size !== data.bytes || await fileHash(target) !== data.sha256) return null;
    return { ...data, path: target, reused: true };
  } catch (_) { return null; }
}
async function saveRemote({ url, root, file, clientId, signal, onProgress, open = openMedia, maxBytes = 2 * 1024 * 1024 * 1024 }) {
  await checkedDirectory(root);
  const response = await open(url, { signal, timeoutMs: 60000 });
  const mime = String(response.headers['content-type'] || '').split(';')[0].toLowerCase();
  if (/text|json|xml|html|svg/.test(mime)) { response.destroy(); throw new TrendsError('CLIENT_MEDIA_FORMAT', 'Вместо медиафайла получен неподдерживаемый ответ.'); }
  const temp = path.join(root, '.trends-' + crypto.randomUUID() + '.part'), hash = crypto.createHash('sha256');
  const total = Number(response.headers['content-length']) || file.sizeBytes || null;
  let bytes = 0, prefix = Buffer.alloc(0);
  const meter = new Transform({ transform(chunk, _encoding, done) {
    bytes += chunk.length; hash.update(chunk); prefix = Buffer.concat([prefix, chunk.subarray(0, Math.max(0, 32 - prefix.length))]);
    if (bytes > maxBytes) return done(new TrendsError('CLIENT_MEDIA_TOO_LARGE', 'Файл превышает допустимый размер.'));
    onProgress?.(transferProgress(bytes, total, false)); done(null, chunk);
  } });
  try {
    onProgress?.(transferProgress(0, total, false));
    await pipeline(response, meter, fs.createWriteStream(temp, { flags: 'wx' }), { signal });
    const expected = Number(response.headers['content-length']);
    if (Number.isSafeInteger(expected) && expected > 0 && bytes !== expected) throw new TrendsError('CLIENT_MEDIA_INCOMPLETE', 'Файл Trends скачан не полностью. Повторите действие вручную.');
    if (bytes < 12) throw new TrendsError('CLIENT_MEDIA_FORMAT', 'Получен пустой файл.');
    let ext, detectedMime = mime;
    if (file.kind === 'photo') { detectedMime = photo.imageMime(await fsp.readFile(temp)); ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[detectedMime]; }
    else { ext = path.extname(file.name || '').toLowerCase(); if (!['.mp4', '.mov', '.m4v', '.webm'].includes(ext)) ext = mime.includes('webm') ? '.webm' : '.mp4'; }
    if (!ext || file.kind === 'video' && (ext === '.webm' ? prefix.readUInt32BE(0) !== 0x1a45dfa3 : !isIsoBaseMedia(prefix, ext))) throw new TrendsError('CLIENT_MEDIA_FORMAT', 'Формат файла не поддерживается.');
    const sha256 = hash.digest('hex'), filename = 'trends-' + file.id + '-' + sha256.slice(0, 12) + ext, target = path.join(root, filename);
    try { await fsp.link(temp, target); } catch (error) { if (error.code !== 'EEXIST') throw error; const stat = await fsp.lstat(target); if (!stat.isFile() || stat.isSymbolicLink() || await fileHash(target) !== sha256) throw new TrendsError('CLIENT_MEDIA_CHANGED', 'Локальный файл изменился.'); }
    const result = { filename, sha256, bytes, clientId, kind: file.kind, mime: detectedMime };
    const manifest = path.join(root, 'trends-' + file.id + '.json'), metadataTemp = manifest + '.' + crypto.randomUUID() + '.tmp';
    try { await fsp.writeFile(metadataTemp, JSON.stringify(result), { flag: 'wx' }); await fsp.rename(metadataTemp, manifest); }
    finally { await fsp.rm(metadataTemp, { force: true }).catch(() => {}); }
    onProgress?.(transferProgress(bytes, total, true));
    return { ...result, path: target, reused: false };
  } finally { await fsp.rm(temp, { force: true }).catch(() => {}); }
}
async function projectRoot(projectFile, kind) {
  const images = await photo.projectAssets(projectFile);
  return kind === 'photo' ? checkedDirectory(path.join(images, 'originals')) : prepareOutputDirectory(path.dirname(projectFile));
}
function serveFile(file, mime, request, response) {
  return (async () => {
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new TrendsError('CLIENT_PREVIEW_MISSING', 'Превью недоступно.', 404);
    let start = 0, end = stat.size - 1, status = 200;
    if (request.headers.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      if (!match) { response.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }); response.end(); return; }
      if (!match[1]) start = Math.max(0, stat.size - Number(match[2])); else start = Number(match[1]);
      if (match[2] && match[1]) end = Math.min(end, Number(match[2])); status = 206;
      if (start > end || start >= stat.size) { response.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }); response.end(); return; }
    }
    response.writeHead(status, { 'Content-Type': mime, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
      ...(status === 206 ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size } : {}),
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': 'null' });
    if (request.method === 'HEAD') response.end(); else {
      const stream = fs.createReadStream(file, { start, end }); stream.on('error', () => response.destroy()); response.on('close', () => stream.destroy()); stream.pipe(response);
    }
  })();
}
module.exports = { openMedia, streamRemote, checkedDirectory, fileHash, readManifest, saveRemote, projectRoot, serveFile };
