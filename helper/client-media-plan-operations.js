"use strict";
const { TrendsError } = require('./trends-mcp');
const { verifyPhotoAsset } = require('./photo-assets');
const keyFor = plan => plan.snapshot.target.projectFile.toLowerCase();
function createClientMediaPlanOperations(d) {
  const projectLocks = new Set();
  const fail = (code, text) => { throw new TrendsError(code, text); };
  const variants = item => item.clientMedia?.variants || [];
  function guard(plan, item) {
    d.assertReady(plan); d.assertCardIdle(plan, item);
    if (!d.service) fail('CLIENT_MODULE_UNAVAILABLE', 'Обновите Helper: модуль библиотеки клиента недоступен.');
    if (projectLocks.has(keyFor(plan))) fail('CLIENT_BUSY', 'Дождитесь смены клиента проекта.');
    if (item.materialType !== 'clientMedia') fail('NOT_CLIENT_MEDIA', 'Выберите источник «Библиотека клиента».');
    if (item.insertion.command) fail('ALREADY_INSERTED', 'Материал уже связан со вставкой AE. Сначала проверьте слой.');
  }
  async function sync(plan) {
    if (!d.service) return;
    try { plan.clientBinding = await d.service.binding(plan.snapshot.target.projectFile); } catch (_) { plan.clientBinding = null; }
    for (const item of plan.suggestions) {
      const cm = item.clientMedia;
      if (item.materialType !== 'clientMedia' || !cm || item.insertion.command) continue;
      if (cm.clientId !== plan.clientBinding?.clientId || cm.clientRevision !== plan.clientBinding?.revision) {
        const histories = { ...(cm.histories || {}), [cm.clientId]: cm.history || [] };
        item.clientMedia = { status: 'idle', variants: [], selectedId: null, histories, message: 'Клиент проекта изменился. Подберите варианты заново.' };
        item.photo = null; item.selectedVideoId = null; item.decision = 'pending';
        item.download = { status: 'none', path: null, videoId: null, error: null }; item.search.items = [];
      }
    }
  }
  async function currentBinding(plan) {
    if (!d.service) fail('CLIENT_MODULE_UNAVAILABLE', 'Обновите Helper: библиотека клиента недоступна.');
    const binding = await d.service.binding(plan.snapshot.target.projectFile);
    if (!binding) fail('CLIENT_REQUIRED', 'Сначала выберите клиента этого проекта.');
    return binding;
  }
  async function selection(plan, item) {
    if (projectLocks.has(keyFor(plan))) fail('CLIENT_BUSY', 'Дождитесь смены клиента проекта.');
    const binding = await currentBinding(plan), cm = item.clientMedia;
    const file = variants(item).find(v => v.id === cm?.selectedId);
    if (!file || cm.clientId !== binding.clientId || cm.clientRevision !== binding.revision || file.clientId !== binding.clientId)
      fail('CLIENT_SELECTION_CHANGED', 'Выберите актуальный файл выбранного клиента.');
    return file;
  }
  async function clients(id) {
    await d.ensureLoaded(); const plan = d.getPlan(id); d.assertReady(plan);
    if (!d.service) fail('CLIENT_MODULE_UNAVAILABLE', 'Библиотека клиента недоступна в этом Helper.');
    return { clients: await d.service.clients(), binding: await d.service.binding(plan.snapshot.target.projectFile) };
  }
  async function setClient(id, { clientId, confirmed } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id); d.assertReady(plan);
    return switchProject(plan,clientId,confirmed);
  }
  async function projectLibrary({projectFile,clientId,confirmed,revision,action}={}) {
    await d.ensureLoaded();
    if(!d.service)fail("CLIENT_MODULE_UNAVAILABLE","Библиотека недоступна.");
    const binding=await d.service.binding(projectFile);
    if(action==="list")return {binding,clients:await d.service.clients()};
    if(action==="read")return {binding};
    if(action!=="bind" || !clientId || typeof projectFile!=="string")fail("CLIENT_INVALID","Выберите проект и клиента Trends.");
    return switchProject({snapshot:{target:{projectFile}}},clientId,confirmed,revision||null);
  }
  async function switchProject(plan,clientId,confirmed,expected) {
    if (!d.service || confirmed !== true) fail('CLIENT_CONFIRM_REQUIRED', 'Выберите и подтвердите клиента проекта.');
    const project = keyFor(plan);
    if (projectLocks.has(project)) fail('CLIENT_BUSY', 'Смена клиента уже выполняется.');
    projectLocks.add(project);
    try {
      const related = [...d.allPlans()].filter(p => keyFor(p) === project);
      for (const p of related) for (const item of p.suggestions) {
        if (item.materialType === 'clientMedia' && (d.busyCards.has(p.id + ':' + item.id) || ['applying', 'unknown'].includes(item.insertion.status)))
          fail('CLIENT_BUSY', 'Дождитесь загрузки или проверки вставки библиотеки перед сменой клиента.');
      }
      const old = await d.service.binding(plan.snapshot.target.projectFile);
      if(expected!==undefined && (old?.revision||null)!==expected)fail("CLIENT_SELECTION_CHANGED","Библиотека изменилась. Обновите список клиентов.");
      if (old?.clientId === clientId) {
        if(expected!==undefined)return {binding:old};
        await sync(plan); return d.view(plan);
      }
      await d.service.setBinding(plan.snapshot.target.projectFile, clientId);
      for (const p of related) { await sync(p); await d.persist(p); }
      return expected!==undefined ? {binding:await d.service.binding(plan.snapshot.target.projectFile)} : d.view(plan);
    } finally { projectLocks.delete(project); }
  }
  async function prepare(id, suggestionId, { confirmed, query, filter = 'all', replaceId } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId); guard(plan, item);
    if (confirmed !== true) fail('CLIENT_CONFIRM_REQUIRED', 'Подтвердите поиск в библиотеке.');
    if (!['all', 'photo', 'video'].includes(filter) || query !== undefined && (typeof query !== 'string' || query.length > 240 || /[\x00-\x1f]/.test(query))) fail('CLIENT_QUERY_INVALID', 'Некорректный запрос библиотеки.');
    if (replaceId !== undefined && !variants(item).some(v => v.id === replaceId)) fail('CLIENT_VARIANT_MISSING', 'Вариант для замены уже изменился.');
    const lock = id + ':' + suggestionId, controller = new AbortController();
    d.busyCards.add(lock); d.backgroundWebCards.add(lock); d.liveAbort.set(lock, controller);
    let binding;
    try { binding = await currentBinding(plan); } catch (error) { d.busyCards.delete(lock); d.backgroundWebCards.delete(lock); d.liveAbort.delete(lock); throw error; }
    const before = structuredClone(item), old = structuredClone(item.clientMedia || {});
    const history = [...new Set([...(old.histories?.[binding.clientId] || []), ...(old.clientId === binding.clientId ? old.history || [] : []), ...variants(item).filter(v => v.clientId === binding.clientId).map(v => v.id)])];
    const keepSelected = replaceId && old.selectedId && old.selectedId !== replaceId;
    const queryUsed = (query === undefined ? old.queryMode === 'context' ? '' : old.query || '' : query).trim();
    item.clientMedia = { ...old, clientId: binding.clientId, clientRevision: binding.revision, query: queryUsed, queryMode: queryUsed ? 'manual' : 'context', filter, history,
      status: 'searching', stage: 'Ищем вставки клиента…', error: null };
    if (!keepSelected) { item.decision = 'pending'; item.clientMedia.selectedId = null; item.clientMedia.selectedKind = null; item.selectedVideoId = null; item.photo = null; item.download = { status: 'none', path: null, videoId: null, error: null }; }
    try { await d.persist(plan); } catch (error) { Object.assign(item, before); d.busyCards.delete(lock); d.backgroundWebCards.delete(lock); d.liveAbort.delete(lock); throw error; }
    setImmediate(async () => {
      try {
        const result = await d.service.search({ binding, suggestion: structuredClone(item), query: queryUsed, filter, count: replaceId ? 1 : 4,
          excluded: history, signal: controller.signal, model: plan.model, effort: plan.effort, onStage: text => { item.clientMedia.stage = text; } });
        controller.signal.throwIfAborted();
        const current = await currentBinding(plan); if (current.revision !== binding.revision) fail('CLIENT_SELECTION_CHANGED', 'Клиент изменился во время поиска.');
        if (!Array.isArray(result.variants) || result.variants.length > (replaceId ? 1 : 4) || result.variants.some(v => v.clientId !== binding.clientId || history.includes(v.id))) fail('CLIENT_RESULT_INVALID', 'Trends вернул повторный или чужой вариант.');
        let next = result.variants;
        if (replaceId) next = (old.variants || []).map(v => v.id === replaceId ? result.variants[0] || v : v);
        else if (!next.length) next = old.clientId === binding.clientId ? old.variants || [] : [];
        item.clientMedia = { ...item.clientMedia, variants: next, status: next.length ? keepSelected && old.status === 'ready' ? 'ready' : 'candidates' : 'empty', error: null,
          history: [...new Set([...history, ...result.variants.map(v => v.id)])], message: result.variants.length ? result.message : next.length ? 'Новых подходящих файлов нет. Прежние варианты сохранены.' : result.message || 'Подходящих файлов не найдено. Уточните запрос или тип материала.', stage: 'Варианты клиента готовы' };
        item.search.items = next.map(v => ({ id: v.numericId, name: v.name, durationSeconds: v.durationSeconds, sourceUrl: v.sourceUrl }));
      } catch (error) {
        item.clientMedia = { ...item.clientMedia, variants: old.variants || [], selectedId: keepSelected ? old.selectedId : null,
          status: old.variants?.length ? 'candidates' : controller.signal.aborted ? 'cancelled' : 'error',
          error: { code: error.code || 'CLIENT_SEARCH_FAILED', message: controller.signal.aborted ? 'Подбор библиотеки отменён.' : d.safeMessage(error, 'Не удалось подобрать файлы клиента.') } };
      } finally {
        try { await d.persist(plan); } catch (_) { item.clientMedia.status = 'error'; item.clientMedia.error = { code: 'CLIENT_SAVE_FAILED', message: 'Подбор не удалось сохранить.' }; }
        d.busyCards.delete(lock); d.backgroundWebCards.delete(lock); d.liveAbort.delete(lock);
      }
    });
    return d.view(plan);
  }
  async function select(id, suggestionId, { fileId, selected = true } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId); guard(plan, item);
    const key = id + ':' + suggestionId, before = structuredClone(item), manual = plan.manualChanges; d.busyCards.add(key);
    try {
      const binding = await currentBinding(plan), file = variants(item).find(v => v.id === fileId);
      if (!file || file.clientId !== binding.clientId || item.clientMedia.clientRevision !== binding.revision) fail('CLIENT_VARIANT_MISSING', 'Выберите актуальный файл клиента.');
      item.clientMedia.selectedId = selected ? file.id : null; item.clientMedia.selectedKind = selected ? file.kind : null;
      item.clientMedia.status = 'candidates'; item.selectedVideoId = selected ? file.numericId : null; item.decision = 'pending'; item.photo = null;
      item.download = { status: 'none', path: null, videoId: null, error: null };
      plan.manualChanges++; await d.persist(plan); return d.view(plan);
    } catch (error) { Object.assign(item, before); plan.manualChanges = manual; throw error; }
    finally { d.busyCards.delete(key); }
  }
  async function download(id, suggestionId, { confirmed, wait = false } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId); guard(plan, item);
    if (confirmed !== true) fail('CLIENT_CONFIRM_REQUIRED', 'Подтвердите скачивание выбранного файла.');
    const key = id + ':' + suggestionId, controller = new AbortController();
    d.busyCards.add(key); d.backgroundWebCards.add(key); d.liveAbort.set(key, controller);
    let file;
    try { file = await selection(plan, item); } catch (error) { d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key); throw error; }
    const before = structuredClone(item);
    item.clientMedia.status = 'downloading'; item.clientMedia.stage = 'Начинаем скачивание…'; item.clientMedia.error = null;
    item.clientMedia.progress = { status: 'preparing', bytesReceived: 0, totalBytes: null, percent: null };
    item.download = { status: 'downloading', path: null, videoId: file.numericId, error: null };
    try { await d.persist(plan); } catch (error) { Object.assign(item, before); d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key); throw error; }
    const job = async () => {
      try {
        const asset = await d.service.download({ file, projectFile: plan.snapshot.target.projectFile, signal: controller.signal,
          onStage: text => { item.clientMedia.stage = text; }, onProgress: progress => { item.clientMedia.progress = { ...progress, status: 'downloading' }; } });
        controller.signal.throwIfAborted(); await selection(plan, item);
        if (file.kind === 'photo') {
          await verifyPhotoAsset(asset, plan.snapshot.target.projectFile);
          item.photo = { status: 'ready', asset, variants: [asset], selected: true };
        } else if (!await d.validVideoFile(asset.path, plan.snapshot.target.projectFile)) fail('CLIENT_FILE_INVALID', 'Скачанное видео не прошло проверку.');
        item.download = { status: 'downloaded', path: asset.path, videoId: file.numericId, bytes: asset.bytes, error: null };
        item.clientMedia.status = 'ready'; item.clientMedia.stage = 'Материал клиента готов для AE'; item.clientMedia.progress = { ...item.clientMedia.progress, status: 'completed', percent: 100 };
      } catch (error) {
        item.clientMedia.status = controller.signal.aborted ? 'cancelled' : 'candidates';
        item.clientMedia.error = { code: error.code || 'CLIENT_DOWNLOAD_FAILED', message: controller.signal.aborted ? 'Скачивание отменено. Выбор сохранён.' : d.safeMessage(error, 'Не удалось скачать файл клиента.') };
        item.clientMedia.progress = { ...item.clientMedia.progress, status: 'error' };
        item.download = { status: 'error', path: null, videoId: file.numericId, error: item.clientMedia.error };
      } finally {
        try { await d.persist(plan); }
        catch (error) { item.clientMedia.status = 'error'; item.clientMedia.error = { code: 'CLIENT_SAVE_FAILED', message: 'Состояние скачивания не удалось сохранить. Повторите действие явно.' }; item.download.status = 'error'; throw error; }
        finally { d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key); }
      }
    };
    if (wait) await job(); else setImmediate(() => void job().catch(() => {}));
    return d.view(plan);
  }
  async function thumb(id, suggestionId, fileId) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId), file = variants(item).find(v => v.id === fileId);
    if (!file || file.clientId !== (await currentBinding(plan)).clientId) fail('CLIENT_VARIANT_MISSING', 'Превью этого клиента недоступно.');
    return d.service.thumb(file);
  }
  async function preview(id, suggestionId, { fileId, refresh = false } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId);
    d.assertReady(plan);
    if (!d.service || item.materialType !== 'clientMedia') fail('CLIENT_MODULE_UNAVAILABLE', 'Библиотека клиента недоступна.');
    const file = variants(item).find(v => v.id === fileId), binding = await currentBinding(plan);
    if (!file || file.clientId !== binding.clientId) fail('CLIENT_VARIANT_MISSING', 'Превью больше недоступно.');
    const result = await d.service.preview(file, { refresh: refresh === true });
    if ((await currentBinding(plan)).revision !== binding.revision) fail('CLIENT_SELECTION_CHANGED', 'Клиент изменился во время подключения превью.');
    return result;
  }
  return { sync, projectLibrary, clients, setClient, prepare, select, download, thumb, preview, selection };
}
module.exports = { createClientMediaPlanOperations };
