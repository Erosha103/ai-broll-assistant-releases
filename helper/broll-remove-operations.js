"use strict";
const crypto = require('node:crypto');
function createBrollRemoveOperations(d) {
  const active = item => ['applying', 'unknown'].includes(item.removal?.status);
  const state = current => ({ composition: current.composition, selectedLayer: current.selectedLayer, layers: current.layers, markers: current.markers });
  const comparable = layers => layers.map(d.withoutIndex);
  async function begin(id, suggestionId, { confirmed, aeContext, alignment } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId); d.assertReady(plan); d.assertCardIdle(plan, item);
    if (confirmed !== true) d.fail('CONFIRM_REQUIRED', 'Подтвердите удаление этого B-roll из AE.', 409);
    if (active(item)) return { plan: d.view(plan), command: item.removal.command, alreadyStarted: true };
    const old = item.insertion, layer = old.report?.actual?.layer;
    if (!old.command || !Number.isSafeInteger(layer?.id) || !Number.isSafeInteger(layer?.sourceItemId) || !['inserted', 'modified', 'removed'].includes(old.status))
      d.fail('BROLL_REMOVE_NOT_READY', 'Сначала проверьте результат вставки этого B-roll.', 409);
    d.assertNoUnresolvedInsertion(plan, item); d.assertApplySlot(plan);
    const lock = id + ':' + suggestionId; d.busyCards.add(lock);
    try {
      const fresh = d.assertFresh(plan, aeContext, alignment, { allowManualVisuals: true }), current = fresh.current;
      const command = { ...old.command, expectedStateToken: current.stateToken, removalId: crypto.randomUUID(), removeLayerId: layer.id, removeSourceItemId: layer.sourceItemId };
      const previous = structuredClone(item), previousToken = plan.expectedStateToken, previousState = plan.expectedAeState;
      if (fresh.recovered) d.saveRecoveredState(plan, current, fresh.removedIds);
      item.removal = { status: 'applying', command, previousStatus: old.status, before: state(current), startedAt: new Date(d.now()).toISOString(), error: null };
      item.insertion.status = 'unknown';
      try { await d.persist(plan); }
      catch (error) { Object.assign(item, previous); plan.expectedStateToken = previousToken; plan.expectedAeState = previousState; throw error; }
      return { plan: d.view(plan), command, alreadyStarted: false };
    } finally { d.busyCards.delete(lock); }
  }
  async function report(id, suggestionId, { removalId, observation, aeContextAfter, alignment, error } = {}) {
    await d.ensureLoaded(); const plan = d.getPlan(id), item = d.card(plan, suggestionId); d.assertCardIdle(plan, item);
    if (item.lastRemoval?.removalId === removalId) return d.view(plan);
    const removal = item.removal;
    if (!active(item) || !removalId || removal.command.removalId !== removalId) d.fail('STALE_REMOVE_REPORT', 'Отчёт относится к другой операции удаления.', 409);
    const lock = id + ':' + suggestionId; d.busyCards.add(lock);
    try {
      let current, exact = false;
      try {
        current = d.buildContextSnapshot({ aeContext: aeContextAfter, alignment, jobId: plan.id });
        exact = d.samePlanTarget(plan, current) && JSON.stringify(current.composition) === JSON.stringify(removal.before.composition) &&
          JSON.stringify(d.withoutIndex(current.selectedLayer)) === JSON.stringify(d.withoutIndex(removal.before.selectedLayer)) &&
          JSON.stringify(current.markers) === JSON.stringify(removal.before.markers) &&
          JSON.stringify(comparable(current.layers)) === JSON.stringify(comparable(removal.before.layers.filter(l => l.id !== removal.command.removeLayerId)));
      } catch (_) {}
      if (exact && observation?.commandId === removal.command.commandId && observation.status === 'absent') {
        const beforeItem = structuredClone(item), oldToken = plan.expectedStateToken, oldState = plan.expectedAeState, manual = plan.manualChanges;
        item.insertionHistory = [...(item.insertionHistory || []), { command: item.insertion.command, report: item.insertion.report, removedAt: new Date(d.now()).toISOString(), removalId }].slice(-10);
        item.lastRemoval = { removalId, commandId: removal.command.commandId, removedLayerId: removal.command.removeLayerId, verifiedAt: new Date(d.now()).toISOString() };
        item.insertion = { status: 'none', commandId: crypto.randomUUID(), command: null, report: null, error: null };
        item.decision = 'pending'; item.selectedVideoId = null; item.download = { status: 'none', path: null, videoId: null, error: null };
        item.photo = item.materialType === 'clientMedia' ? null : item.photo ? { ...item.photo, selected: false } : null;
        item.crop = d.defaultCrop(); item.seamRepair = null; item.motionUpdate = null; delete item.removal;
        if (item.clientMedia) Object.assign(item.clientMedia, { status: item.clientMedia.variants?.length ? 'candidates' : 'idle', selectedId: null, selectedKind: null, error: null, progress: null });
        if (item.web) { item.web.status = item.web.manifest ? 'ready' : 'idle'; item.web.approvedFingerprint = null; }
        plan.expectedStateToken = current.stateToken; plan.expectedAeState = state(current); plan.manualChanges++;
        try { await d.persist(plan); }
        catch (saveError) { for (const key of Object.keys(item)) delete item[key]; Object.assign(item, beforeItem); plan.expectedStateToken = oldToken; plan.expectedAeState = oldState; plan.manualChanges = manual; throw saveError; }
        await d.onRemoved?.(plan, removal.command.expectedStateToken);
      } else {
        const unchanged = current && d.samePlanTarget(plan, current) && JSON.stringify(state(current)) === JSON.stringify(removal.before);
        if (unchanged && observation?.commandId === removal.command.commandId && ['present', 'conflict'].includes(observation.status)) {
          removal.status = 'error'; item.insertion.status = removal.previousStatus;
          removal.error = { code: 'BROLL_NOT_REMOVED', message: 'Слой остался в AE. Удаление не подтверждено.' };
        } else {
          removal.status = 'unknown'; item.insertion.status = 'unknown';
          removal.error = { code: 'BROLL_REMOVE_UNKNOWN', message: 'Результат удаления неясен. Проверьте слой в AE; карточка остаётся защищённой.' };
        }
        if (error?.message) removal.error.message = d.safeMessage(error, removal.error.message);
        await d.persist(plan);
      }
      return d.view(plan);
    } finally { d.busyCards.delete(lock); }
  }
  return { begin, report };
}
module.exports = { createBrollRemoveOperations };
