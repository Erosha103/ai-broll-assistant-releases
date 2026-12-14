"use strict";

const crypto = require("node:crypto");
const { WebSceneError } = require("./web-scene-contract");
const MAX_SIDE = 16384, MAX_PIXELS = 32 * 1024 * 1024;
function fail(code, message) { throw new WebSceneError(code, message); }
function finite(v) { return typeof v === "number" && Number.isFinite(v); }
function rect(v) { return v && [v.x, v.y, v.width, v.height].every(finite) && v.width > 0 && v.height > 0; }
function clamp(v, low, high) { return Math.max(low, Math.min(high, v)); }
function union(rects) {
  if (!rects.length || !rects.every(rect)) fail("INVALID_WEB_GEOMETRY", "Нет корректных областей страницы.");
  const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
  return { x, y, width: Math.max(...rects.map(r => r.x + r.width)) - x,
    height: Math.max(...rects.map(r => r.y + r.height)) - y };
}
function contains(outer, inner, epsilon = 1e-5) {
  return inner.x >= outer.x - epsilon && inner.y >= outer.y - epsilon &&
    inner.x + inner.width <= outer.x + outer.width + epsilon && inner.y + inner.height <= outer.y + outer.height + epsilon;
}
function windowAt(block, width, height, page) {
  return { x: clamp(block.x + block.width / 2 - width / 2, 0, page.width - width),
    y: clamp(block.y + block.height / 2 - height / 2, 0, page.height - height), width, height };
}
function planSceneGeometry({ decision, snapshot, composition, startFrame, endFrame,
  placement, highlightRects = [], focusRectsByBlock, wordAnchors = [], margin = "medium" } = {}) {
  const page = snapshot && snapshot.page, viewport = snapshot && snapshot.viewport;
  const fd = composition && composition.frameDuration;
  if (!page || ![page.width, page.height].every(v => finite(v) && v > 0) || !viewport ||
      !composition || ![composition.width, composition.height].every(v => Number.isInteger(v) && v > 0 && v <= 8192) || (composition.pixelAspect !== undefined && composition.pixelAspect !== 1) ||
      !finite(fd) || fd <= 0 || fd > 1 || !finite(composition.durationSeconds) || composition.durationSeconds <= 0 || !Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame < 0 || endFrame <= startFrame ||
      endFrame * fd > composition.durationSeconds + 1e-7 || endFrame - startFrame > 3600 || (endFrame - startFrame) * fd > 30)
    fail("INVALID_WEB_GEOMETRY", "Неверные размеры композиции или интервал web-сцены.");
  if (!decision || decision.decision !== "use" || !Array.isArray(decision.actions) || !decision.actions.length)
    fail("WEB_SCENE_SKIPPED", "Источник не выбран для web-сцены.");
  placement = placement || { x: 0, y: 0, width: composition.width, height: composition.height };
  if (!rect(placement) || !Number.isInteger(placement.width) || !Number.isInteger(placement.height) || !contains({ x: 0, y: 0, width: composition.width, height: composition.height }, placement)) fail("INVALID_WEB_PLACEMENT", "Область web-сцены выходит за композицию или имеет дробные размеры.");
  const blocks = new Map(snapshot.blocks.map(b => [b.id, b]));
  const chosen = decision.blockIds.map(id => blocks.get(id));
  if (!chosen.length || chosen.some(b => !b || !rect(b.rect) || !contains({ x: 0, y: 0, ...page }, b.rect))) fail("INVALID_WEB_GEOMETRY", "Измеренные блоки не принадлежат странице.");
  const pageRect = { x: 0, y: 0, ...page }, measuredFocus = new Map();
  const validateRanges = (id, ranges) => {
    const block = blocks.get(id);
    // Browser glyph boxes can overhang their element box by a CSS pixel.
    // Page bounds remain strict: a range must never invent uncaptured content.
    if (!block || !rect(block.rect) || !contains(pageRect, block.rect) || !Array.isArray(ranges) ||
        !ranges.length || ranges.length > 512 || ranges.some(r => !rect(r) || !contains(pageRect, r) || !contains(block.rect, r, 2)))
      fail("INVALID_WEB_GEOMETRY", "Измеренная область текста выходит за свой блок или страницу.");
    return union(ranges);
  };
  if (focusRectsByBlock !== undefined) {
    if (!focusRectsByBlock || typeof focusRectsByBlock !== "object" || Array.isArray(focusRectsByBlock))
      fail("INVALID_WEB_GEOMETRY", "Нет корректной карты измеренных областей текста.");
    for (const [id, ranges] of Object.entries(focusRectsByBlock)) measuredFocus.set(id, validateRanges(id, ranges));
  }
  const width = Math.min(viewport.width, page.width), height = width * placement.height / placement.width;
  if (!finite(width) || width <= 0 || height > page.height) fail("WEB_PAGE_TOO_SHORT", "Страница меньше окна показа; выберите другую область или вёрстку.");
  const dpr = snapshot.dpr;
  if (!finite(dpr) || dpr < 1 || dpr > 4) fail("INVALID_WEB_GEOMETRY", "Неверный DPR снимка.");
  const totalFrames = endFrame - startFrame;
  if (totalFrames < decision.actions.length * 2) fail("WEB_SCENE_TOO_SHORT", "Интервал слишком короткий для выбранной последовательности действий.");
  if (decision.highlight && (!highlightRects.length || !highlightRects.every(rect))) fail("WEB_RANGE_REQUIRED", "Для выделения нужны измеренные DOM Range области из того же снимка.");
  const accent = decision.highlight ? validateRanges(decision.highlight.blockId, highlightRects) : null;
  const focusFor = block => accent && decision.highlight.blockId === block.id ? { rect: accent, source: "highlight" } :
    measuredFocus.has(block.id) ? { rect: measuredFocus.get(block.id), source: "text" } : { rect: block.rect, source: "block" };
  const warnings = [], zoomLimits = [];
  let current = windowAt(chosen[0].rect, width, height, page);
  const initial = { ...current }, phases = [], windows = [initial];
  let frame = 0, usedWeight = 0;
  const totalWeight = decision.actions.reduce((sum, a) => sum + a.weight, 0);
  let accentFrame = null, zoom = 1;
  decision.actions.forEach((action, index) => {
    usedWeight += action.weight;
    const nextFrame = index === decision.actions.length - 1 ? totalFrames :
      clamp(Math.round(totalFrames * usedWeight / totalWeight), frame + 2, totalFrames - (decision.actions.length - index - 1) * 2);
    let next = { ...current };
    const target = action.targetBlockId ? blocks.get(action.targetBlockId) : null;
    if (action.type === "scroll") {
      if (!target || !rect(target.rect)) fail("INVALID_WEB_GEOMETRY", "Не найден блок для прокрутки.");
      const focus = focusFor(target).rect;
      next = windowAt(focus, width / zoom, height / zoom, page);
      if (!contains(next, focus)) fail("WEB_FOCUS_NOT_VISIBLE", "Текст следующего блока не помещается при текущем приближении. Уменьшите зум перед прокруткой.");
      const distance = Math.abs(next.y - current.y);
      if (distance > height * 2 || distance / ((nextFrame - frame) * fd) > height * 1.5)
        fail("WEB_SCROLL_TOO_FAST", "Выбранные блоки слишком далеко для доступного времени. Сократите прокрутку или разделите сцену.");
    }
    if (action.type === "zoom") {
      if (!target || !rect(target.rect)) fail("INVALID_WEB_GEOMETRY", "Не найден блок для приближения.");
      const focused = focusFor(target), focus = focused.rect;
      if (!finite(action.zoom) || action.zoom < 1) fail("INVALID_WEB_GEOMETRY", "Неверный масштаб приближения.");
      // Keep optional context only where it fits at the requested zoom. A fixed
      // percentage of an HTML container must not suppress a valid text close-up.
      const padX = clamp((width / action.zoom - focus.width) / 2, 0, 12);
      const padY = clamp((height / action.zoom - focus.height) / 2, 0, 12);
      const textLimit = Math.min(width / (focus.width + 2 * padX), height / (focus.height + 2 * padY));
      const resolutionLimit = dpr * width / placement.width;
      const maximum = Math.min(1.5, resolutionLimit, textLimit);
      zoom = Math.max(1, Math.min(action.zoom, maximum));
      const reasons = [];
      if (textLimit < action.zoom - 0.001) reasons.push("text_bounds");
      if (resolutionLimit < action.zoom - 0.001) reasons.push("resolution");
      if (1.5 < action.zoom - 0.001) reasons.push("max_zoom");
      zoomLimits.push({ actionIndex: index, targetBlockId: target.id, requestedZoom: action.zoom,
        actualZoom: zoom, maximumZoom: maximum, focusSource: focused.source,
        limits: { text: textLimit, resolution: resolutionLimit, maximum: 1.5 }, reasons });
      if (zoom < action.zoom - 0.001) {
        const details = reasons.map(reason => reason === "text_bounds" ? "ширина или высота всего выбранного текста" :
          reason === "resolution" ? "разрешение PNG без увеличения пикселей" : "максимальный масштаб сцены 1.50×");
        warnings.push("Приближение ограничено: запрошено " + action.zoom.toFixed(2) + "×, доступно " + zoom.toFixed(2) + "×. Причина: " + details.join("; ") + ". Текст не обрезан.");
      }
      next = windowAt(focus, width / zoom, height / zoom, page);
      if (!contains(next, focus)) fail("WEB_FOCUS_NOT_VISIBLE", "Выбранный текст не помещается целиком даже без приближения. Выберите более короткий измеренный фрагмент.");
    }
    if (action.type === "highlight") accentFrame = frame;
    phases.push({ type: action.type, startFrame: frame, endFrame: nextFrame, from: { ...current }, to: { ...next } });
    windows.push(next); current = next; frame = nextFrame;
  });
  if (decision.highlight && decision.highlight.wordIndex !== null) {
    const word = wordAnchors.find(w => w.wordIndex === decision.highlight.wordIndex);
    if (!word || !finite(word.startSeconds) || word.startSeconds < startFrame * fd - 1e-6 || word.startSeconds >= endFrame * fd)
      fail("WEB_WORD_OUTSIDE_SCENE", "Слово акцента не находится в интервале web-сцены.");
    accentFrame = clamp(Math.round(word.startSeconds / fd) - startFrame, 0, totalFrames - 1);
  }
  const visibleAt = localFrame => {
    const phase = phases.find(p => localFrame <= p.endFrame) || phases[phases.length - 1];
    let t = clamp((localFrame - phase.startFrame) / (phase.endFrame - phase.startFrame), 0, 1);
    t = t * t * (3 - 2 * t); // bounded ease, no overshoot
    const result = {};
    for (const name of ["x", "y", "width", "height"]) result[name] = phase.from[name] + (phase.to[name] - phase.from[name]) * t;
    return result;
  };
  const frameWindows = Array.from({ length: totalFrames + 1 }, (_, f) => ({ frame: f, window: visibleAt(f) }));
  if (accent && !contains(visibleAt(accentFrame), accent)) fail("WEB_ACCENT_NOT_VISIBLE", "В момент произнесения выбранный акцент не помещается в окно. Уберите вступительную прокрутку или измените сценарий.");
  if (accent && frameWindows.some(key => key.frame >= accentFrame && !contains(key.window, accent)))
    fail("WEB_ACCENT_NOT_VISIBLE", "Движение после выделения выводит подчёркнутый текст за край кадра. Завершите прокрутку до акцента и оставьте паузу для чтения.");
  const bounds = union(frameWindows.map(k => k.window));
  const margins = { small: 0.02, medium: 0.05, large: 0.1 };
  if (!Object.hasOwn(margins, margin)) fail("INVALID_WEB_MARGIN", "Некорректный запас захвата.");
  const pad = Math.min(width, height) * margins[margin];
  const left = Math.max(0, Math.floor(bounds.x - pad)), top = Math.max(0, Math.floor(bounds.y - pad));
  const captureRect = { x: left, y: top,
    width: Math.min(page.width, Math.ceil(bounds.x + bounds.width + pad)) - left,
    height: Math.min(page.height, Math.ceil(bounds.y + bounds.height + pad)) - top };
  if (captureRect.width * dpr > MAX_SIDE || captureRect.height * dpr > MAX_SIDE || captureRect.width * captureRect.height * dpr * dpr > MAX_PIXELS)
    fail("WEB_CAPTURE_TOO_LARGE", "Область web-сцены превышает допустимый размер PNG. Уменьшите движение.");
  return { captureRect, placement, startFrame, endFrame, frameDuration: fd, phases, frameWindows,
    windows: { start: initial, target: decision.highlight ? visibleAt(accentFrame) : windows[Math.max(0, windows.length - 2)], end: current },
    highlightFrame: accentFrame, warnings, zoomLimits };
}
// Opt-in camera policy for newly prepared scenes. Semantic target/range remain
// the model's measured choice; timing and the lead-in are calculated locally.
function planAutomaticSceneGeometry(options = {}) {
  const { decision, snapshot, composition } = options;
  if (!decision || !snapshot) fail("INVALID_WEB_GEOMETRY", "Нет данных для автоматического движения web-сцены.");
  const targetId = decision.highlight?.blockId ||
    [...(decision.actions || [])].reverse().find(a => a.targetBlockId)?.targetBlockId || decision.blockIds?.[0];
  const target = snapshot.blocks?.find(block => block.id === targetId);
  if (!target) fail("INVALID_WEB_GEOMETRY", "Не найден измеренный целевой блок web-сцены.");
  const requestedZoom = decision.actions?.find(action => action.type === "zoom")?.zoom || 1.2;
  // A viewport-only snapshot is a hard boundary, even if old metadata happens
  // to report a larger document. Never turn it into a fabricated full page.
  const scopeSnapshot = snapshot.captureScope === "viewport" ? { ...snapshot, page: {
    width: Math.min(snapshot.page.width, snapshot.viewport.width),
    height: Math.min(snapshot.page.height, snapshot.viewport.height)
  } } : snapshot;
  const focusedDecision = { ...decision, blockIds: [targetId], actions: [
    { type: "zoom", targetBlockId: targetId, zoom: requestedZoom, weight: 1 }
  ] };
  const base = planSceneGeometry({ ...options, snapshot: scopeSnapshot, decision: focusedDecision });
  const total = base.endFrame - base.startFrame, fd = base.frameDuration;
  const initialTarget = base.windows.start, closeUp = base.windows.end;
  const screen = initialTarget.height; // 1920 comp pixels => 960 CSS pixels at 540/1080.
  const warnings = [...base.warnings];
  const baseTop = base.captureRect.y, baseBottom = baseTop + base.captureRect.height;
  const maxHeight = Math.floor(Math.min(MAX_SIDE / snapshot.dpr,
    MAX_PIXELS / (base.captureRect.width * snapshot.dpr * snapshot.dpr)));
  // Near the document's beginning there is no real content above the target.
  // Use the measured page below it for the lead-in, then scroll upward to the
  // evidence. A viewport-only capture must never gain unseen document pixels.
  const roomBelow = Math.max(0, scopeSnapshot.page.height - baseBottom);
  const fromBelow = initialTarget.y < screen - 1 && roomBelow > baseTop + 1;
  const top = fromBelow ? baseTop : Math.max(0, Math.floor(baseTop - screen), Math.ceil(baseBottom - maxHeight));
  const bottom = fromBelow ? Math.min(scopeSnapshot.page.height, Math.ceil(baseBottom + screen), Math.floor(top + maxHeight)) : baseBottom;
  const captureRect = { ...base.captureRect, y: top, height: bottom - top };
  const reserveAbove = baseTop - top, reserveBelow = bottom - baseBottom;
  const reserve = fromBelow ? reserveBelow : reserveAbove;
  if (reserve < screen - 1) warnings.push(snapshot.captureScope === "viewport"
    ? "Прокрутка ограничена захваченной видимой областью: скрытое содержимое страницы не используется."
    : "Запас " + (fromBelow ? "снизу" : "сверху") + " меньше одного экрана: достигнута граница страницы или предел размера PNG.");

  const hasWord = decision.highlight && decision.highlight.wordIndex !== null;
  const highlightFrame = decision.highlight ? (hasWord ? base.highlightFrame : Math.min(total - 1, Math.round(total * 0.68))) : null;
  const earlyAccent = highlightFrame !== null && highlightFrame < Math.ceil(0.8 / fd);
  // Preserve an early spoken word. It starts visible, then zooms in; do not
  // postpone the highlight merely to force an introductory scroll.
  const motionEnd = Math.max(1, Math.min(total - 1,
    earlyAccent || highlightFrame === null ? Math.round(total * 0.65) : Math.min(Math.round(total * 0.65), highlightFrame)));
  const motionStart = Math.min(motionEnd - 1, Math.round(Math.min(0.15 / fd, total * 0.06)));
  const motionSeconds = (motionEnd - motionStart) * fd;
  const travelBudget = earlyAccent ? 0 : screen * clamp((motionSeconds - 0.35) / 1.2, 0, 1);
  const start = { ...initialTarget, y: fromBelow
    ? Math.min(bottom - initialTarget.height, initialTarget.y + travelBudget)
    : Math.max(top, initialTarget.y - travelBudget) };
  const travel = Math.abs(initialTarget.y - start.y);
  if (earlyAccent) warnings.push("Акцент звучит в начале сцены: вступительная прокрутка сокращена, текст виден сразу.");
  else if (travelBudget < screen - 1) warnings.push("Короткий интервал: расстояние прокрутки сокращено, чтобы оставить время на приближение и чтение.");
  const scrollEnd = travel > 1 ? Math.min(motionEnd - 1,
    Math.max(motionStart + 1, motionStart + Math.round((motionEnd - motionStart) * 0.6))) : motionStart;
  const phases = [];
  function phase(type, fromFrame, toFrame, from, to) {
    if (toFrame > fromFrame) phases.push({ type, startFrame: fromFrame, endFrame: toFrame, from: { ...from }, to: { ...to } });
  }
  phase("hold", 0, motionStart, start, start);
  phase("scroll", motionStart, scrollEnd, start, initialTarget);
  phase("zoom", scrollEnd, motionEnd, travel > 1 ? initialTarget : start, closeUp);
  if (highlightFrame !== null && highlightFrame >= motionEnd) {
    phase("hold", motionEnd, highlightFrame, closeUp, closeUp);
    const accentEnd = Math.min(total, highlightFrame + Math.max(1, Math.round(0.2 / fd)));
    phase("highlight", highlightFrame, accentEnd, closeUp, closeUp);
    phase("hold", accentEnd, total, closeUp, closeUp);
  } else phase("hold", motionEnd, total, closeUp, closeUp);
  function at(frame) {
    const p = phases.find(entry => frame <= entry.endFrame) || phases[phases.length - 1];
    let t = clamp((frame - p.startFrame) / (p.endFrame - p.startFrame), 0, 1);
    t = t * t * (3 - 2 * t);
    // Native AE Position/Scale are the source of truth. Interpolating window
    // width directly gives reciprocal scale and cannot be represented exactly
    // by two eased AE keys. Recover the camera window from eased transforms.
    const inverseWidth = (1 / p.from.width) * (1 - t) + (1 / p.to.width) * t;
    const width = 1 / inverseWidth;
    return { x: ((p.from.x / p.from.width) * (1 - t) + (p.to.x / p.to.width) * t) * width,
      y: ((p.from.y / p.from.width) * (1 - t) + (p.to.y / p.to.width) * t) * width,
      width, height: width * base.placement.height / base.placement.width };
  }
  const frameWindows = Array.from({ length: total + 1 }, (_, frame) => ({ frame, window: at(frame) }));
  const accent = decision.highlight ? union(options.highlightRects || []) : null;
  if (frameWindows.some(key => !contains(captureRect, key.window)))
    fail("WEB_EMPTY_EDGE", "Автоматическое движение выходит за реальный захват страницы.");
  if (accent && frameWindows.some(key => key.frame >= highlightFrame && !contains(key.window, accent)))
    fail("WEB_ACCENT_NOT_VISIBLE", "Измеренный акцент не помещается в автоматическую сцену.");
  const nativeMotionFrames = new Set([0, total]);
  for (const p of phases) {
    if (["x", "y", "width", "height"].some(name => Math.abs(p.from[name] - p.to[name]) > 1e-8)) {
      nativeMotionFrames.add(p.startFrame); nativeMotionFrames.add(p.endFrame);
    }
  }
  return { ...base, captureRect, phases, frameWindows, highlightFrame, warnings,
    nativeMotionFrames: [...nativeMotionFrames].sort((a, b) => a - b),
    windows: { start: at(0), target: at(highlightFrame === null ? motionEnd : highlightFrame), end: at(total) },
    automaticMotion: { version: "1.2", kind: "one-screen-lead-in", targetBlockId: targetId,
      requestedZoom, screenCssPixels: screen, reserveAboveCssPixels: reserveAbove, reserveBelowCssPixels: reserveBelow,
      leadInDirection: fromBelow ? "from_below" : "from_above",
      scrollDirection: travel > 1 ? (fromBelow ? "up" : "down") : "none", travelCssPixels: travel,
      motionStartFrame: motionStart, scrollEndFrame: scrollEnd, motionEndFrame: motionEnd,
      highlightFrame, earlyAccent: !!earlyAccent, captureScope: snapshot.captureScope || "document" }
  };
}

function buildSceneManifest({ decision, snapshot, asset, geometry, composition, sceneId, commandId,
  segmentIds, alignmentFingerprint, highlightRects = [] } = {}) {
  if (!geometry || !rect(geometry.captureRect) || !asset || !rect(asset.captureRect) ||
      !contains(asset.captureRect, geometry.captureRect) || !Number.isInteger(asset.width) || !Number.isInteger(asset.height) ||
      asset.width < 1 || asset.height < 1 || asset.width > MAX_SIDE || asset.height > MAX_SIDE || asset.width * asset.height > MAX_PIXELS ||
      !/^[0-9a-f]{64}$/i.test(asset.sha256 || "") || typeof asset.path !== "string" || !asset.assetId ||
      !snapshot.snapshotId || !sceneId || !commandId || !Array.isArray(segmentIds) || !segmentIds.length || !alignmentFingerprint)
    fail("INVALID_WEB_ASSET", "Нет проверенного PNG или привязки сцены к синхронизации.");
  const scaleX = asset.width / asset.captureRect.width, scaleY = asset.height / asset.captureRect.height;
  if (Math.abs(scaleX / scaleY - 1) > 0.002) fail("WEB_CAPTURE_SCALE_MISMATCH", "PNG и координаты страницы имеют разный масштаб по осям.");
  const map = r => ({ x: (r.x - asset.captureRect.x) * scaleX, y: (r.y - asset.captureRect.y) * scaleY, width: r.width * scaleX, height: r.height * scaleY });
  const motionKeys = geometry.frameWindows.map(key => {
    if (!contains(asset.captureRect, key.window)) fail("WEB_EMPTY_EDGE", "Изображения недостаточно для движения без пустых краёв.");
    const source = map(key.window), scale = geometry.placement.width / source.width;
    if (scale > 1.001) fail("WEB_RESOLUTION_INSUFFICIENT", "Для такого масштаба недостаточно пикселей исходного PNG.");
    return { frame: key.frame, position: [-source.x * scale, -source.y * scale], scale: [100 * scale, 100 * scale] };
  });
  const highlight = decision.highlight ? { text: decision.highlight.text, style: decision.highlight.style,
    frame: geometry.highlightFrame, rects: highlightRects.map(r => {
      if (!contains(asset.captureRect, r)) fail("WEB_HIGHLIGHT_OUTSIDE_ASSET", "Акцент выходит за захваченную область.");
      return map(r);
    }), color: [1, 0.72, 0.08], strokeWidth: Math.min(20, Math.max(2, 4 * scaleX)), fillOpacity: 18,
    animation: { kind: "native_reveal", durationFrames: Math.max(0, Math.min(Math.max(1, Math.round(0.3 / geometry.frameDuration)),
      geometry.endFrame - geometry.startFrame - 1 - geometry.highlightFrame)) } } : null;
  const manifest = { schemaVersion: "1.0", type: "web", sceneId, commandId, segmentIds: [...segmentIds], alignmentFingerprint,
    source: { url: snapshot.url, title: snapshot.title, capturedAt: snapshot.capturedAt },
    snapshotId: snapshot.snapshotId, asset: { assetId: asset.assetId, path: asset.path, sha256: asset.sha256, width: asset.width, height: asset.height },
    viewport: snapshot.viewport, dpr: snapshot.dpr, captureRect: asset.captureRect, mapping: { scaleX, scaleY },
    blockIds: [...decision.blockIds], evidenceStatus: decision.evidenceStatus, evidenceText: decision.evidenceText,
    evidenceExplanation: decision.evidenceExplanation, summary: decision.summary,
    windows: geometry.windows, actions: geometry.phases, motionKeys, highlight, placement: geometry.placement,
    startFrame: geometry.startFrame, endFrame: geometry.endFrame, frameDuration: geometry.frameDuration,
    compositionId: composition.itemId || composition.id, warnings: [...geometry.warnings],
    requiresWarningConfirmation: decision.evidenceStatus === "partial", approvable: !["contradicted", "not_found", "unavailable"].includes(decision.evidenceStatus),
    decision: "pending", manualChanges: 0, insertion: { status: "none", commandId, report: null } };
  if (geometry.zoomLimits) manifest.zoomLimits = geometry.zoomLimits.map(limit => ({ ...limit, limits: { ...limit.limits }, reasons: [...limit.reasons] }));
  if (geometry.nativeMotionFrames) {
    manifest.nativeMotion = { version: "1.0", interpolation: "smoothstep",
      keys: motionKeys.filter(key => geometry.nativeMotionFrames.includes(key.frame)) };
  }
  if (geometry.automaticMotion) {
    manifest.automaticMotion = { ...geometry.automaticMotion };
    manifest.motion = { ...geometry.automaticMotion, kind: "automatic_page_intro" };
  }
  manifest.fingerprint = crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  return manifest;
}
module.exports = { MAX_SIDE, MAX_PIXELS, union, contains, planSceneGeometry, planAutomaticSceneGeometry, buildSceneManifest };
