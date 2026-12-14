"use strict";
const path = require('node:path'), crypto = require('node:crypto');
const { createTrendsMcp, TrendsError } = require('./trends-mcp');
const { createClientProjectStore } = require('./client-project-store');
const { rankClientMedia } = require('./client-media-rank');
const media = require('./trends-media-assets'), photo = require('./photo-assets');
const { isPortraitImage } = require('./pinterest-browser');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const numericId = id => parseInt(crypto.createHash('sha256').update(id).digest('hex').slice(0, 12), 16) + 1;
function normalizeFile(value) {
  if (!UUID.test(value?.id || '') || !['photo', 'video'].includes(value.kind)) return null;
  return { id: value.id, name: String(value.file_name_untrusted || 'Файл клиента').slice(0, 240), description: String(value.description_untrusted || '').slice(0, 3000),
    kind: value.kind, width: value.width, height: value.height, orientation: value.orientation, durationSeconds: value.duration_s,
    sizeBytes: Math.round(Number(value.size_mb || 0) * 1024 * 1024), sourceUrl: typeof value.trends_url === 'string' && !value.trends_url.includes('?') ? value.trends_url : null };
}
function createClientMediaService({ mcp = createTrendsMcp(), bindings = createClientProjectStore(), rank = rankClientMedia, assets = media } = {}) {
  const tokens = new Map(), leases = new Map(), pendingLeases = new Map(), thumbs = new Map();
  let thumbBytes = 0;
  async function clients(signal) {
    return (await mcp.clients(signal)).map(v => ({ clientId: v.project_id, name: String(v.name).slice(0, 200) }));
  }
  async function setBinding(projectFile, clientId, signal) {
    const client = (await clients(signal)).find(v => v.clientId === clientId);
    if (!client) throw new TrendsError('CLIENT_NOT_ACCESSIBLE', 'Этот клиент недоступен вашему подключению Trends.');
    return bindings.save(projectFile, client);
  }
  async function links(clientId, files, want, signal) {
    const result = await mcp.call('trends_client_media_links', { project_id: clientId, file_ids: files.map(v => v.id), want }, signal);
    const output = new Map();
    for (const file of result.data.files || []) {
      if (!files.some(v => v.id === file.id) || !Number.isFinite(Date.parse(file.expires_at))) continue;
      output.set(file.id, file);
      if (want === 'preview') leases.set(clientId + ':' + file.id, file);
    }
    return output;
  }
  async function lease(file, { signal, refresh = false } = {}) {
    const key = file.clientId + ':' + file.id;
    let active = refresh ? null : leases.get(key);
    if (!active) {
      if (!pendingLeases.has(key)) pendingLeases.set(key, links(file.clientId, [file], 'preview', signal).then(result => result.get(file.id)).finally(() => pendingLeases.delete(key)));
      active = await pendingLeases.get(key);
    }
    if (!active?.preview_url) throw new TrendsError('CLIENT_PREVIEW_MISSING', 'Trends пока не предоставил предпросмотр этого файла.');
    if (Date.parse(active.expires_at) <= Date.now()) throw new TrendsError('CLIENT_LINK_EXPIRED', 'Ссылка на превью истекла. Обновите превью вручную.', 410);
    return active;
  }
  async function search({ binding, suggestion, query, filter = 'all', count = 4, excluded = [], model, effort, signal, onStage }) {
    if (!(await clients(signal)).some(v => v.clientId === binding.clientId)) throw new TrendsError('CLIENT_NOT_ACCESSIBLE', 'Доступ к выбранному клиенту в Trends изменился. Выберите клиента заново.');
    const pool = new Map(), excludedSet = new Set(excluded);
    const duration = Math.max(0, (suggestion.endSeconds || 0) - (suggestion.startSeconds || 0));
    let nextCursor = null;
    async function collect(text, cursor) {
      const reply = await mcp.call('trends_client_media', { project_id: binding.clientId, limit: 30, orientation: 'vertical',
        ...(cursor ? { cursor } : {}),
        ...(filter === 'all' ? {} : { media_kind: filter }), ...(filter === 'video' && duration ? { min_duration_s: duration } : {}), ...(text ? { query: text } : {}) }, signal);
      for (const source of reply.data || []) {
        const file = normalizeFile(source);
        if (!file || excludedSet.has(file.id) || filter !== 'all' && file.kind !== filter || file.width && file.height && !isPortraitImage(file.width, file.height) || file.kind === 'video' && file.durationSeconds < duration) continue;
        pool.set(file.id, file);
      }
      if (!text) nextCursor = reply.page?.next_cursor || null;
    }
    onStage?.('Получаем актуальные файлы библиотеки клиента…');
    await collect();
    onStage?.('Codex подбирает вставки по названиям и описаниям…');
    const rankedSize = pool.size;
    let decision = pool.size ? await rank({ suggestion, query, files: [...pool.values()], count, model, effort, signal }) : { files: [], queries: query ? [query] : [] };
    if (decision.files.length < count) {
      // Look beyond the first page before declaring that the library is short.
      const cursors = new Set();
      for (let page = 0; nextCursor && page < 3 && !cursors.has(nextCursor); page++) { signal?.throwIfAborted(); cursors.add(nextCursor); onStage?.('Просматриваем следующие файлы библиотеки…'); await collect(undefined, nextCursor); }
      for (const text of decision.queries.slice(0, 3)) { signal?.throwIfAborted(); onStage?.('Ищем дополнительные вставки клиента: ' + text); await collect(text); }
      if (pool.size > rankedSize) decision = await rank({ suggestion, query, files: [...pool.values()], count, model, effort, signal });
    }
    const variants = [];
    for (const choice of decision.files.slice(0, count)) {
      const file = pool.get(choice.id); if (!file || variants.some(v => v.id === file.id)) continue;
      variants.push({ ...file, reason: choice.reason, clientId: binding.clientId, clientRevision: binding.revision, numericId: numericId(file.id) });
    }
    if (variants.length) {
      onStage?.('Получаем обложки выбранных вариантов…');
      const issued = await links(binding.clientId, variants, 'preview', signal);
      for (const file of variants) {
        const link = issued.get(file.id);
        if (!link?.thumb_url) file.previewError = 'Trends не предоставил обложку.';
      }
    }
    return { variants, usage: decision.usage, message: variants.length ? 'Подобрано ' + variants.length + ' из ' + count + ' вариантов из библиотеки клиента.' : excluded.length ? 'Среди ещё не показанных файлов подходящих вариантов не найдено. Уточните запрос или тип материала.' : query?.trim() ? 'По вашему запросу подходящих файлов не найдено. Уточните запрос или тип материала.' : 'По смыслу этого фрагмента подходящих файлов не найдено. Введите свой запрос или выберите другой тип материала.' };
  }
  async function thumb(file) {
    const key = file.clientId + ':' + file.id;
    if (thumbs.has(key)) return { dataUrl: thumbs.get(key) };
    const active = await lease(file), url = active.thumb_url || (file.kind === 'photo' ? active.preview_url : null);
    if (!url) throw new TrendsError('CLIENT_PREVIEW_MISSING', 'Обложка недоступна.', 404);
    const response = await assets.openMedia(url), parts = []; let bytes = 0;
    try { for await (const chunk of response) { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) throw new TrendsError('CLIENT_PREVIEW_TOO_LARGE', 'Обложка слишком большая.'); parts.push(chunk); } }
    finally { response.destroy(); }
    const data = Buffer.concat(parts), dataUrl = 'data:' + photo.imageMime(data) + ';base64,' + data.toString('base64');
    thumbs.set(key, dataUrl); thumbBytes += dataUrl.length;
    while (thumbBytes > 24 * 1024 * 1024) { const oldest = thumbs.keys().next().value; thumbBytes -= thumbs.get(oldest).length; thumbs.delete(oldest); }
    return { dataUrl };
  }
  async function preview(file, options = {}) {
    const active = await lease(file, options);
    const token = crypto.randomBytes(24).toString('base64url');
    tokens.set(token, { url: active.preview_url, kind: file.kind, expires: Date.parse(active.expires_at) });
    for (const [key, value] of tokens) if (value.expires < Date.now()) tokens.delete(key);
    return { playUrl: 'http://127.0.0.1:49361/library/play/' + token, kind: file.kind, streaming: true };
  }
  async function download({ file, projectFile, signal, onStage, onProgress }) {
    const root = await assets.projectRoot(projectFile, file.kind);
    let saved = await assets.readManifest(root, file.id, file.clientId);
    if (!saved) {
      onStage?.('Получаем ссылку на скачивание выбранного файла…');
      const active = (await links(file.clientId, [file], 'download', signal)).get(file.id);
      if (!active?.file_url) throw new TrendsError('CLIENT_FILE_UNAVAILABLE', 'Trends не выдал ссылку на выбранный файл.');
      onStage?.('Скачиваем выбранный файл клиента в проект…');
      saved = await assets.saveRemote({ url: active.file_url, root, file: { ...file, sizeBytes: active.size_bytes || file.sizeBytes }, clientId: file.clientId, signal, onProgress, maxBytes: file.kind === 'photo' ? 24 * 1024 * 1024 : 2 * 1024 * 1024 * 1024 });
    } else onProgress?.({ bytesReceived: saved.bytes, totalBytes: saved.bytes, percent: 100 });
    if (file.kind === 'photo') {
      onStage?.('Подготавливаем фотографию для AE…');
      const asset = await photo.preparePortrait({ sourcePath: saved.path, projectFile, signal, framing: 'fit' });
      return { ...asset, generated: false, provider: 'trends', sourceLabel: 'Библиотека клиента', sourceUrl: file.sourceUrl, clientId: file.clientId, clientFileId: file.id, reason: file.reason };
    }
    if (!['.mp4', '.mov', '.m4v'].includes(path.extname(saved.path).toLowerCase())) throw new TrendsError('CLIENT_VIDEO_FORMAT', 'Для вставки видео нужен оригинал MP4 или MOV.');
    return { ...saved, provider: 'trends', clientId: file.clientId, clientFileId: file.id };
  }
  async function serve(token, request, response) {
    const source = tokens.get(token);
    if (!source || source.expires < Date.now()) throw new TrendsError('CLIENT_PREVIEW_EXPIRED', 'Предпросмотр истёк. Откройте его повторно кнопкой просмотра.', 410);
    return assets.streamRemote(source.url, source.kind, request, response);
  }
  return { clients, binding: bindings.load, setBinding, search, thumb, preview, download, serve };
}
module.exports = { createClientMediaService, normalizeFile, numericId };
