"use strict";

const crypto = require("node:crypto");
const { WebSceneError } = require("./web-scene-contract");
const { contains, union } = require("./web-geometry");

const clone = value => JSON.parse(JSON.stringify(value));
const finite = value => typeof value === "number" && Number.isFinite(value);
const validRect = value => value && [value.x, value.y, value.width, value.height].every(finite) && value.width > 0 && value.height > 0;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
function fail(code, message) { throw new WebSceneError(code, message); }
function unavailable(reason, message) {
  const error = new WebSceneError("WEB_SCROLL_UNAVAILABLE", message); error.reason = reason; throw error;
}
function fingerprint(manifest) {
  delete manifest.fingerprint;
  manifest.fingerprint = crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}
function strengthenHighlight(web, focusScale) {
  const manifest = web.manifest, h = manifest.highlight;
  if (!h || !["underline", "box"].includes(h.style)) return false;
  const before = JSON.stringify([h.strokeWidth, web.presentation, manifest.presentation]);
  const current = h.strokeWidth;
  if (!finite(current) || current < 2 || current > 20) fail("WEB_MOTION_INVALID", "Толщина выделения выходит за поддерживаемый диапазон.");
  // Twelve composition pixels at the close-up, within the existing PNG
  // contract. Deliberately thicker saved strokes are never reduced.
  const width = Math.max(current, Math.min(20, Math.ceil(12 / focusScale - 1e-7)));
  h.strokeWidth = width;
  for (const owner of [web, manifest]) {
    const presentation = owner.presentation || {}, appearance = presentation.appearance || {};
    owner.presentation = { ...presentation, appearance: {
      color: clone(appearance.color || h.color), strokeWidth: width,
      fillOpacity: appearance.fillOpacity === undefined ? h.fillOpacity : appearance.fillOpacity
    } };
  }
  return before !== JSON.stringify([h.strokeWidth, web.presentation, manifest.presentation]);
}

// Adds camera travel only inside an already verified PNG. It does not claim to
// reveal the unseen part of a web page, recapture it, or modify its text.
function addReadableScroll(input, { enhanceDefaultHighlight = false, preserveHighlightAppearance = false } = {}) {
  if (!input || typeof input !== "object") fail("WEB_MOTION_INVALID", "Нет сохранённой web-сцены для прокрутки.");
  const web = clone(input), manifest = web && web.manifest, snapshot = web && web.snapshot;
  const asset = manifest && manifest.asset, bounds = manifest && manifest.captureRect;
  const placement = manifest && manifest.placement, keys = manifest && manifest.motionKeys;
  const fd = manifest && manifest.frameDuration, total = manifest && manifest.endFrame - manifest.startFrame;
  if (!manifest || !snapshot || !Array.isArray(snapshot.blocks) || !asset || !validRect(bounds) || !validRect(placement) ||
      ![asset.width, asset.height].every(v => Number.isSafeInteger(v) && v > 0) || !finite(fd) || fd <= 0 || fd > 1 ||
      !Number.isSafeInteger(total) || total < 1 || total > 3600 || total * fd > 30 || !Array.isArray(keys) || keys.length < 2 ||
      keys.some(k => !k || !Number.isSafeInteger(k.frame) || k.frame < 0 || k.frame > total ||
        !Array.isArray(k.position) || k.position.length !== 2 || !k.position.every(finite) ||
        !Array.isArray(k.scale) || k.scale.length !== 2 || !k.scale.every(v => finite(v) && v > 0)) ||
      keys[0].frame !== 0 || keys[keys.length - 1].frame !== total || keys.some((k, i) => i && k.frame <= keys[i - 1].frame)) {
    fail("WEB_MOTION_INVALID", "Нет проверенной геометрии сохранённой web-сцены для прокрутки.");
  }
  const first = keys[0], ownMotion = manifest.motion && manifest.motion.kind === "captured_region_scroll";
  if (ownMotion && manifest.motion.version === "2.0") return { web, changed: false };
  const upgrade = ownMotion && manifest.motion.version === "1.0";
  const animated = keys.some(k => k.position.some((v, i) => Math.abs(v - first.position[i]) > 1e-6) ||
    k.scale.some((v, i) => Math.abs(v - first.scale[i]) > 1e-6));
  if ((animated || manifest.motion) && !upgrade) {
    if (!enhanceDefaultHighlight || preserveHighlightAppearance || !manifest.highlight) return { web, changed: false };
    if (!Number.isSafeInteger(manifest.highlight.frame) || manifest.highlight.frame < 0 || manifest.highlight.frame >= total) {
      fail("WEB_MOTION_INVALID", "Нет корректного времени выделения текста.");
    }
    const key = keys.find(k => k.frame >= manifest.highlight.frame) || keys[keys.length - 1];
    const changed = strengthenHighlight(web, key.scale[0] / 100);
    if (changed) fingerprint(manifest);
    return { web, changed };
  }
  const sx = asset.width / bounds.width, sy = asset.height / bounds.height;
  if (Math.abs(sx / sy - 1) > 0.002 || Math.abs(first.scale[0] - first.scale[1]) > 1e-6 ||
      !manifest.mapping || ![manifest.mapping.scaleX, manifest.mapping.scaleY].every(finite) ||
      Math.abs(manifest.mapping.scaleX - sx) > 1e-6 || Math.abs(manifest.mapping.scaleY - sy) > 1e-6) {
    fail("WEB_MOTION_INVALID", "Масштаб PNG не совпадает с измеренными координатами страницы.");
  }
  const originalScale = first.scale[0] / 100;
  let original = { x: bounds.x - first.position[0] / originalScale / sx,
    y: bounds.y - first.position[1] / originalScale / sy,
    width: placement.width / originalScale / sx, height: placement.height / originalScale / sy };
  if (upgrade) {
    const oldZoom = manifest.motion.zoom;
    if (!finite(oldZoom) || oldZoom < 1 || oldZoom > 1.1 || keys.some(k => Math.abs(k.scale[0] - first.scale[0]) > 1e-6 || Math.abs(k.scale[1] - first.scale[1]) > 1e-6)) {
      fail("WEB_MOTION_INVALID", "Сохранённая прокрутка v1 изменилась. Автоматическое обновление остановлено.");
    }
    const width = original.width * oldZoom, height = original.height * oldZoom;
    original = { x: clamp(original.x - (width - original.width) / 2, bounds.x, bounds.x + bounds.width - width),
      y: clamp(original.y, bounds.y, bounds.y + bounds.height - height), width, height };
  }
  if (!contains(bounds, original)) fail("WEB_MOTION_INVALID", "Исходное окно web-сцены выходит за сохранённый PNG.");
  const ids = manifest.blockIds;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) fail("WEB_MOTION_INVALID", "Нет измеренных блоков для безопасного движения.");
  const selected = ids.map(id => snapshot.blocks.find(block => block.id === id));
  if (selected.some(block => !block || !validRect(block.rect))) fail("WEB_MOTION_INVALID", "Нет измеренной геометрии выбранного блока страницы.");
  if (selected.some(block => !contains(bounds, block.rect))) unavailable("text_outside_capture", "Выбранный текст выходит за захваченный участок страницы. Нужен новый захват, а не перемещение PNG.");
  let accent = null;
  if (manifest.highlight) {
    if (!Number.isSafeInteger(manifest.highlight.frame) || manifest.highlight.frame < 0 || manifest.highlight.frame >= total ||
        !Array.isArray(manifest.highlight.rects) || !manifest.highlight.rects.length || !manifest.highlight.rects.every(validRect)) {
      fail("WEB_MOTION_INVALID", "Нет корректной геометрии и времени выделения текста.");
    }
    accent = union(manifest.highlight.rects.map(r => ({ x: bounds.x + r.x / sx, y: bounds.y + r.y / sy, width: r.width / sx, height: r.height / sy })));
    if (!contains(bounds, accent) || !contains(original, accent)) fail("WEB_MOTION_INVALID", "Выделение находится вне исходного окна сохранённого PNG.");
  }
  const targetBlock = selected.find(b => accent && contains(b.rect, accent)) || selected[0];
  // Surrounding headings may be cropped during a close-up. Preserve the whole
  // measured accent; without an accent keep the selected block complete.
  const focus = accent || targetBlock.rect, gutter = accent ? 12 : 4;
  if (total * fd < 2) unavailable("duration", "Для приближения и читаемой паузы нужно хотя бы две секунды.");

  const resolutionZoom = Math.min(original.width * sx / placement.width, original.height * sy / placement.height);
  if (resolutionZoom < 1.02) unavailable("resolution", "У сохранённого PNG нет запаса разрешения для приближения. Нужен новый захват.");
  const zoom = Math.min(1.5, resolutionZoom, original.width / (focus.width + gutter * 2), original.height / (focus.height + gutter * 2));
  if (zoom < 1.02) unavailable("text_bounds", "Выбранный текст не помещается в увеличенный кадр. Нужен более широкий захват.");
  const width = original.width / zoom, height = original.height / zoom;
  const minX = Math.max(bounds.x, focus.x + focus.width + gutter - width);
  const maxX = Math.min(bounds.x + bounds.width - width, focus.x - gutter);
  const minY = Math.max(bounds.y, focus.y + focus.height + gutter - height);
  const maxY = Math.min(bounds.y + bounds.height - height, focus.y - gutter);
  // An exact text-width fit can invert the interval by a few floating-point
  // ulps (for example 540 / (540 / 508) = 507.99999999999994).
  if (minX > maxX + 1e-7 || minY > maxY + 1e-7) unavailable("text_bounds", "Нельзя сохранить выделенный текст в кадре во время приближения.");
  // Keep the measured lead-in to a trailing accent where it fits. PostHog's
  // amount, credits and duration fit together instead of only the last words.
  const x = clamp(accent ? targetBlock.rect.x - 8 : targetBlock.rect.x + targetBlock.rect.width / 2 - width / 2,
    Math.min(minX, maxX), Math.max(minX, maxX));
  let y = clamp(focus.y + focus.height / 2 - height * 0.28, Math.min(minY, maxY), Math.max(minY, maxY));
  if (y - original.y < original.height * 0.035) y = clamp(original.y + original.height * 0.08, Math.min(minY, maxY), Math.max(minY, maxY));
  const target = { x, y, width, height };
  const durationFrames = seconds => Math.ceil(seconds / fd - 1e-7);
  const motionStart = durationFrames(0.2), minimumMotionFrames = durationFrames(1.2);
  let motionEnd = Math.min(motionStart + Math.round(1.6 / fd), total - durationFrames(0.5));
  const accentFrame = manifest.highlight ? manifest.highlight.frame : null;
  if (accentFrame !== null && accentFrame >= motionStart + minimumMotionFrames) motionEnd = Math.min(motionEnd, accentFrame);
  if (motionEnd - motionStart < minimumMotionFrames) unavailable("duration", "Не хватает времени для приближения и паузы на тексте.");
  function windowAt(frame) {
    let t = clamp((frame - motionStart) / (motionEnd - motionStart), 0, 1);
    t = t * t * (3 - 2 * t);
    const window = {};
    for (const name of ["x", "y", "width", "height"]) window[name] = original[name] + (target[name] - original[name]) * t;
    return window;
  }
  const frameWindows = Array.from({ length: total + 1 }, (_, frame) => ({ frame, window: windowAt(frame) }));
  for (const key of frameWindows) if (!contains(bounds, key.window) || !contains(key.window, focus)) {
    fail("WEB_MOTION_INVALID", "Расчёт движения вывел выделенный текст за границы кадра.");
  }
  const phases = [];
  function phase(type, from, to) {
    if (to > from) phases.push({ type, startFrame: from, endFrame: to, from: windowAt(from), to: windowAt(to) });
  }
  const split = motionStart + Math.round((motionEnd - motionStart) * 0.45);
  phase("hold", 0, motionStart);
  phase("scroll", motionStart, split);
  phase("zoom", split, motionEnd);
  if (accentFrame !== null && accentFrame >= motionEnd) {
    phase("hold", motionEnd, accentFrame);
    const accentEnd = Math.min(total, accentFrame + Math.max(2, durationFrames(0.2)));
    phase("highlight", accentFrame, accentEnd);
    phase("hold", accentEnd, total);
  } else phase("hold", motionEnd, total);
  const windows = { start: windowAt(0), target: windowAt(accentFrame === null ? motionEnd : accentFrame), end: windowAt(total) };
  manifest.motionKeys = frameWindows.map(k => {
    const scale = placement.width / (k.window.width * sx);
    if (scale > 1.000001) unavailable("resolution", "Разрешения PNG недостаточно для выбранного приближения.");
    return { frame: k.frame, position: [-(k.window.x - bounds.x) * sx * scale || 0, -(k.window.y - bounds.y) * sy * scale || 0],
      scale: [scale * 100, scale * 100] };
  });
  manifest.actions = phases;
  manifest.windows = windows;
  const motion = { version: "2.0", kind: "captured_region_scroll", sourceScope: snapshot.captureScope || "document",
    zoom, startZoom: 1, travelCssPixels: Math.abs(target.y - original.y), startFrame: motionStart, endFrame: motionEnd,
    focus: clone(focus), contextPolicy: accent ? "accent_with_nearby_context" : "complete_target_block",
    description: "Прокрутка и приближение к измеренному фрагменту сохранённой страницы, затем пауза. Содержимое вне PNG не показывается." };
  manifest.motion = clone(motion); web.motion = clone(motion);
  if (web.geometry) web.geometry = { ...web.geometry, frameWindows, phases: clone(phases), windows: clone(windows) };
  if (!preserveHighlightAppearance) strengthenHighlight(web, manifest.motionKeys[manifest.highlight ? manifest.highlight.frame : motionEnd].scale[0] / 100);
  fingerprint(manifest);
  return { web, changed: true };
}

module.exports = { addReadableScroll };
