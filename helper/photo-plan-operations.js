"use strict";
const fs = require('node:fs/promises');
const { verifyPhotoAsset: verifyAsset } = require('./photo-assets');
const { isPinterestPreview } = require('./pinterest-photo-service');
const isPhoto = item => ['imageSearch', 'imageGeneration'].includes(item?.materialType) || item?.materialType === 'clientMedia' && item.clientMedia?.selectedKind === 'photo';
const photoVariants = photo => Array.isArray(photo?.variants) ? photo.variants.slice(0, 4) : photo?.asset ? [photo.asset] : [];
const variantId = asset => asset?.variantId || asset?.sha256;
const cleanAsset = asset => { const safe = { ...asset, variantId: asset.variantId || asset.sha256 }; delete safe.previewDataUrl; return safe; };
class PhotoPlanError extends Error {
  constructor(code, message) { super(message); this.code = code; this.status = 409; }
}
async function verifyPhotoAsset(asset, projectFile) {
  try { await verifyAsset(asset, projectFile); return true; } catch (_) { return false; }
}
function referenceCard(plan, item) {
  const index = plan.suggestions.indexOf(item);
  const sourceIndex = plan.suggestions.findIndex(value => value.id === item.generationReferenceId);
  const source = plan.suggestions[sourceIndex];
  if (item.materialType !== 'imageGeneration' || sourceIndex < 0 || sourceIndex >= index || !isPhoto(source) ||
      source.decision === 'skipped' || source.photo?.status !== 'ready' || !source.photo.asset ||
      ['applying', 'unknown'].includes(source.insertion?.status))
    throw new PhotoPlanError('PHOTO_REFERENCE_NOT_READY', 'Сначала подготовьте связанную сцену «до». Для сцены «после» нужен её проверенный файл.');
  if (item.generationChange && (source.photo.selected !== true || source.generationReferenceId))
    throw new PhotoPlanError('PHOTO_REFERENCE_NOT_READY', 'Выберите первый кадр серии. Если он из Pinterest, скачайте его в проект.');
  return source;
}
function photoDependsOn(plan, item, sourceId) {
  const seen = new Set();
  let current = item;
  while (current?.materialType === 'imageGeneration' && typeof current.generationReferenceId === 'string') {
    if (current.generationReferenceId === sourceId) return true;
    if (seen.has(current.generationReferenceId)) return false;
    seen.add(current.generationReferenceId);
    current = plan.suggestions.find(value => value.id === current.generationReferenceId);
  }
  return false;
}
async function verifyPhotoReference(plan, item) {
  const recorded = item.photo?.asset?.generationReference;
  if (item.generationReferenceId == null) return !recorded;
  try {
    const source = referenceCard(plan, item);
    return recorded?.suggestionId === source.id && recorded.sha256 === source.photo.asset.sha256 &&
      await verifyPhotoAsset(source.photo.asset, plan.snapshot.target.projectFile) && await verifyPhotoReference(plan, source);
  } catch (_) { return false; }
}
function createPhotoPlanOperations(d) {
  const error = (code, message) => { throw new PhotoPlanError(code, message); };
  async function validChoice(asset, projectFile) {
    if (!isPinterestPreview(asset)) return verifyPhotoAsset(asset, projectFile);
    try { return await d.service.verifyCandidate(asset) === true; } catch (_) { return false; }
  }
  function history(previous, addition) {
    const result = {};
    for (const key of ['sources', 'imageKeys', 'fingerprints'])
      result[key] = [...new Set([...(previous?.[key] || []), ...(addition?.[key] || [])])];
    return result;
  }
  const readyStatus = variants => !variants.length ? 'empty' : variants.every(isPinterestPreview) ? 'candidates' : 'ready';
  function assertReferenceNotInUse(plan, item) {
    if (plan.suggestions.some(other => other !== item && photoDependsOn(plan, other, item.id) &&
        (d.busyCards.has(plan.id + ':' + other.id) || other.insertion?.command ||
          ['applying', 'unknown'].includes(other.insertion?.status))))
      error('IMAGE_REFERENCE_IN_USE', 'Это изображение используется связанной сценой. Дождитесь её подготовки или проверьте уже начатую вставку.');
  }
  async function prepare(id, suggestionId, { generate = false, confirmed = false, query } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId);
    d.assertReady(plan); d.assertCardIdle(plan, item);
    if (!isPhoto(item) || item.materialType === 'clientMedia') error('NOT_PHOTO', 'Для библиотеки клиента используйте действия на её карточке.');
    if (confirmed !== true) error('CONFIRM_REQUIRED', 'Подтвердите поиск или генерацию изображения.');
    if (item.insertion.command) error('ALREADY_INSERTED', 'Сначала проверьте уже начатую вставку изображения.');
    if (!d.service) error('PHOTO_UNAVAILABLE', 'Подготовка изображений недоступна.');
    if (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 240 || /[\x00-\x1f\x7f]/.test(query)))
      error('PINTEREST_QUERY_INVALID', 'Введите запрос Pinterest до 240 символов.');
    assertReferenceNotInUse(plan, item);
    const initialType = item.materialType, initialReference = item.generationReferenceId;
    let reference = null;
    if (item.generationReferenceId != null) {
      const source = referenceCard(plan, item);
      d.assertCardIdle(plan, source);
      if (!await verifyPhotoAsset(source.photo.asset, plan.snapshot.target.projectFile) || !await verifyPhotoReference(plan, source))
        error('PHOTO_REFERENCE_CHANGED', 'Файл сцены «до» изменился или недоступен. Сначала подготовьте её заново.');
      d.assertCardIdle(plan, source);
      referenceCard(plan, item);
      reference = { suggestionId: source.id, asset: { ...source.photo.asset },
        spokenText: source.spokenText, visualDescription: source.visualDescription };
    }
    // The new unified plan has an explicit policy per card. Keep legacy plans'
    // original search/generate fallback policy when restoring their work.
    const mode = generate || item.generationReferenceId != null ? 'generate' : plan.schemaVersion === '1.5' || item.materialTypeOverride === true
      ? item.materialType === 'imageGeneration' ? 'generate' : 'search' : plan.photoMode;
    d.assertCardIdle(plan, item); assertReferenceNotInUse(plan, item);
    if (item.materialType !== initialType || item.generationReferenceId !== initialReference || item.insertion.command)
      error('PHOTO_TASK_CHANGED', 'Карточка изменилась во время проверки. Повторите подготовку для текущего варианта.');
    const suggestion = JSON.parse(JSON.stringify(item));
    const queryUsed = query?.trim() || item.photo?.query || suggestion.sourceQuery || suggestion.searchQueries?.[0];
    if (queryUsed) suggestion.sourceQuery = queryUsed;
    const key = id + ':' + suggestionId, controller = new AbortController();
    d.busyCards.add(key); d.backgroundWebCards.add(key); d.liveAbort.set(key, controller);
    const previousPhoto = item.photo, previousDecision = item.decision;
    const previous = item.photo?.asset || null;
    item.photo = { ...previousPhoto, query: queryUsed, status: 'preparing', stage: 'Подготовка вариантов изображения…', asset: previous, selected: false, error: null, warning: null };
    item.decision = 'pending';
    try { await d.persist(plan); }
    catch(e) {
      item.photo = previousPhoto; item.decision = previousDecision;
      d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key); throw e;
    }
    setImmediate(async () => {
      const startedAt = Date.now();
      try {
        const result = await d.service.prepare({ suggestion, reference, projectFile: plan.snapshot.target.projectFile,
          model: plan.model, effort: plan.effort, mode,
          variantCount: item.generationChange ? 1 : 4,
          pinterestHistory: previousPhoto?.pinterestHistory || {},
          excludeSources: [...new Set([...(previousPhoto?.sourceHistory || []), ...photoVariants(previousPhoto).map(value => value.sourceUrl).filter(Boolean)])].slice(-80),
          excludeHashes: [...new Set([...(previousPhoto?.hashHistory || []), ...photoVariants(previousPhoto).flatMap(value => [value.sha256, value.original?.sha256]).filter(Boolean)])].slice(-80),
          signal: controller.signal, onStage: stage => { item.photo.stage = String(stage?.message || stage).slice(0, 200); } });
        if (controller.signal.aborted) error('PHOTO_CANCELLED', 'Подготовка изображения отменена.');
        const candidates = Array.isArray(result?.variants) ? result.variants : result?.path ? [result] : null;
        if (!candidates || candidates.length > 4) error('PHOTO_INVALID', 'Не получен корректный набор вариантов изображения.');
        const safeVariants = [], seen = new Set();
        for (const asset of candidates) {
        if (reference) {
          const source = referenceCard(plan, item);
          if (source.id !== reference.suggestionId || source.photo.asset.sha256 !== reference.asset.sha256 ||
              asset.generationReference?.suggestionId !== reference.suggestionId || asset.generationReference?.sha256 !== reference.asset.sha256 ||
              !await verifyPhotoAsset(source.photo.asset, plan.snapshot.target.projectFile) || !await verifyPhotoReference(plan, source))
            error('PHOTO_REFERENCE_CHANGED', 'Сцена «до» изменилась во время подготовки. Результат не выбран; подготовьте связанную сцену заново.');
        }
        if (!await validChoice(asset, plan.snapshot.target.projectFile)) error('PHOTO_INVALID', 'Не удалось проверить вариант изображения.');
          if (!seen.has(asset.sha256)) { seen.add(asset.sha256); safeVariants.push(cleanAsset(asset)); }
        }
        const previousVariants = photoVariants(previousPhoto).filter(value => !suggestion.generationChange ||
          value.generationReference?.sha256 === reference?.asset.sha256);
        const retained = safeVariants.length ? safeVariants : previousVariants;
        item.photo = { query: queryUsed, status: readyStatus(retained), stage: retained.length ? 'Варианты готовы к выбору' : 'Подходящих вариантов пока нет',
          variants: retained, asset: retained[0] || null, selected: false, error: null,
          rejectedVariantIds: safeVariants.length ? [] : previousPhoto?.rejectedVariantIds || [],
          message: result.message || null, warning: !safeVariants.length && retained.length ? 'Новых подходящих вариантов нет. Прежние варианты сохранены.' : null,
          sourceHistory: [...new Set([...(previousPhoto?.sourceHistory || []), ...(result.searchedSources || []), ...retained.map(value => value.sourceUrl).filter(Boolean)])].slice(-80),
          pinterestHistory: history(previousPhoto?.pinterestHistory, result.pinterestHistory),
          hashHistory: [...new Set([...(previousPhoto?.hashHistory || []), ...photoVariants(previousPhoto).flatMap(value => [value.sha256, value.original?.sha256]).filter(Boolean)])].slice(-80) };
      } catch (e) {
        const partial = [];
        for (const asset of Array.isArray(e.partialVariants) ? e.partialVariants.slice(0, 4) : []) {
          if (await verifyPhotoAsset(asset, plan.snapshot.target.projectFile)) partial.push(cleanAsset(asset));
        }
        const previousVariants = photoVariants(previousPhoto).filter(value => !suggestion.generationChange ||
          value.generationReference?.sha256 === reference?.asset.sha256);
        const retained = partial.length ? partial : previousVariants;
        item.photo = { ...previousPhoto, query: queryUsed, status: retained.length ? readyStatus(retained) : controller.signal.aborted ? 'cancelled' : 'error',
          variants: retained, asset: retained[0] || (suggestion.generationChange ? null : previous), selected: false,
          sourceHistory: [...new Set([...(previousPhoto?.sourceHistory || []), ...(e.searchedSources || [])])].slice(-80),
          error: controller.signal.aborted
            ? { code: 'PHOTO_CANCELLED', message: 'Подготовка изображения отменена.' }
            : { code: typeof e.code === 'string' ? e.code : 'PHOTO_FAILED', message: d.safeMessage(e, 'Не удалось подготовить изображение.') },
          warning: retained.length ? 'Готовые варианты сохранены. Новые запросы остановлены.' : null };
      } finally {
        try { await d.persist(plan); } catch (_) { item.photo.status = 'error'; item.photo.error = { code:'PHOTO_SAVE_FAILED', message:'Не удалось сохранить результат. Вставка заблокирована.' }; }
        d.recordDiagnostic?.("photo_prepare", controller.signal.aborted ? "cancelled" : item.photo.error ? "error" : ['ready', 'candidates'].includes(item.photo.status) ? "completed" : item.photo.status === "empty" ? "no_match" : item.photo.status === "cancelled" ? "cancelled" : "error",
          { code: item.photo.error?.code, durationMs: Date.now() - startedAt });
        d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key);
      }
    });
    return d.view(plan);
  }
  async function select(id, suggestionId, { selected, variantId: requestedId, rejected } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId);
    d.assertReady(plan); d.assertCardIdle(plan, item);
    if (!isPhoto(item) || item.materialType === 'clientMedia' || !['ready', 'candidates'].includes(item.photo?.status) || item.insertion.command) error('PHOTO_NOT_READY', 'Изображение пока нельзя выбрать.');
    const key = id + ':' + suggestionId;
    d.busyCards.add(key);
    try {
      const choice = requestedId == null ? item.photo.asset : photoVariants(item.photo).find(value => variantId(value) === requestedId);
      if (!choice) error('PHOTO_VARIANT_NOT_FOUND', 'Этот вариант больше недоступен. Обновите карточку.');
      const choiceId = variantId(choice), rejectedIds = new Set(item.photo.rejectedVariantIds || []);
      if (selected === true && rejectedIds.has(choiceId)) error('PHOTO_VARIANT_REJECTED', 'Этот вариант отклонён. Сначала верните его в выбор.');
      if (selected === true && !await validChoice(choice, plan.snapshot.target.projectFile)) error('PHOTO_INVALID', 'Выбранное изображение изменилось или недоступно.');
      if (selected === true && variantId(item.photo.asset) !== choiceId) assertReferenceNotInUse(plan, item);
      if (selected === true && !await verifyPhotoReference(plan, item))
        error('PHOTO_REFERENCE_CHANGED', 'Связанная сцена «до» изменилась. Подготовьте вариант «после» заново перед выбором.');
      const before = { photo: { ...item.photo }, decision: item.decision, manualChanges: plan.manualChanges };
      if (typeof rejected === 'boolean') {
        if (rejected) rejectedIds.add(choiceId); else rejectedIds.delete(choiceId);
        if (rejected && variantId(item.photo.asset) === choiceId) { assertReferenceNotInUse(plan, item); item.photo.selected = false; item.decision = 'pending'; }
        item.photo.rejectedVariantIds = [...rejectedIds];
      } else {
        item.photo.asset = choice; item.photo.selected = selected === true; item.decision = 'pending';
        item.photo.status = isPinterestPreview(choice) ? 'candidates' : 'ready';
      }
      plan.manualChanges++;
      try { await d.persist(plan); }
      catch(e) { item.photo = before.photo; item.decision = before.decision; plan.manualChanges = before.manualChanges; throw e; }
      return d.view(plan);
    } finally { d.busyCards.delete(key); }
  }
  async function preview(id, suggestionId, requestedId) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId);
    const asset = requestedId == null ? item.photo?.asset : photoVariants(item.photo).find(value => variantId(value) === requestedId);
    if (isPhoto(item) && isPinterestPreview(asset) && d.service?.preview) return d.service.preview(asset);
    if (!isPhoto(item) || !await verifyPhotoAsset(asset, plan.snapshot.target.projectFile)) error('PHOTO_INVALID', 'Файл изображения недоступен.');
    return { dataUrl: 'data:image/png;base64,' + (await fs.readFile(asset.path)).toString('base64'), width: 1080, height: 1920 };
  }
  async function download(id, suggestionId, { confirmed = false, variantId: requestedId } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId);
    d.assertReady(plan); d.assertCardIdle(plan, item);
    if (confirmed !== true || !d.service?.download) error('PHOTO_DOWNLOAD_UNAVAILABLE', 'Подтвердите скачивание выбранного изображения.');
    if (!isPhoto(item) || item.materialType === 'clientMedia' || item.insertion.command || item.photo?.selected !== true ||
        !isPinterestPreview(item.photo.asset) || variantId(item.photo.asset) !== requestedId)
      error('PHOTO_SELECTION_CHANGED', 'Сначала выберите актуальный вариант Pinterest.');
    assertReferenceNotInUse(plan, item);
    const candidate = { ...item.photo.asset }, previous = item.photo, previousDecision = item.decision;
    const key = id + ':' + suggestionId, controller = new AbortController();
    d.busyCards.add(key); d.backgroundWebCards.add(key); d.liveAbort.set(key, controller);
    item.photo = { ...previous, status: 'preparing', stage: 'Скачиваем выбранное изображение…', error: null };
    item.decision = 'pending';
    try { await d.persist(plan); }
    catch (e) {
      item.photo = previous; item.decision = previousDecision;
      d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key); throw e;
    }
    setImmediate(async () => {
      try {
        const asset = await d.service.download({ candidate, projectFile: plan.snapshot.target.projectFile,
          signal: controller.signal, onStage: stage => { item.photo.stage = String(stage.message).slice(0, 200); } });
        if (controller.signal.aborted) error('PHOTO_CANCELLED', 'Скачивание отменено.');
        if (!await verifyPhotoAsset(asset, plan.snapshot.target.projectFile)) error('PHOTO_INVALID', 'Скачанный файл не прошёл проверку.');
        const prepared = cleanAsset({ ...asset, variantId: requestedId });
        item.photo = { ...previous, status: 'ready', stage: 'Изображение готово для AE',
          variants: photoVariants(previous).map(value => variantId(value) === requestedId ? prepared : value),
          asset: prepared, selected: true, error: null, warning: prepared.warning || null,
          message: 'Изображение скачано в проект. Одобрите его и выполните вставку.' };
      } catch (e) {
        item.photo = { ...previous, status: 'candidates', selected: true,
          error: controller.signal.aborted
            ? { code: 'PHOTO_CANCELLED', message: 'Скачивание отменено. Выбор сохранён.' }
            : { code: typeof e.code === 'string' ? e.code : 'PHOTO_DOWNLOAD_FAILED', message: d.safeMessage(e, 'Не удалось скачать выбранное изображение. Выбор сохранён.') } };
      } finally {
        try { await d.persist(plan); }
        catch (_) { item.photo.status = 'error'; item.photo.error = { code: 'PHOTO_SAVE_FAILED', message: 'Не удалось сохранить результат скачивания.' }; }
        d.busyCards.delete(key); d.backgroundWebCards.delete(key); d.liveAbort.delete(key);
      }
    });
    return d.view(plan);
  }
  return { prepare, select, preview, download };
}
module.exports = { PhotoPlanError, isPhoto, verifyPhotoAsset, verifyPhotoReference, photoDependsOn, createPhotoPlanOperations };
