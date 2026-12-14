"use strict";

const { WebSceneError } = require("./web-scene-contract");
function fail(message) { throw new WebSceneError("INVALID_WEB_PRESENTATION", message); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function allowed(value, keys) {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) fail("Оформление web-сцены содержит неизвестные параметры.");
}
function finite(value) { return typeof value === "number" && Number.isFinite(value); }

// This is a local, user-owned presentation contract. It never goes to Codex and
// cannot inject CSS/JSX, paths or arbitrary drawing instructions.
function normalizeWebPresentation(value, composition) {
  if (!composition || !Number.isSafeInteger(composition.width) || !Number.isSafeInteger(composition.height) || composition.width < 1 || composition.height < 1) {
    fail("Нет корректных размеров композиции для web-сцены.");
  }
  if (value === undefined) value = {};
  allowed(value, ["margin", "placement", "appearance", "motionMode"]);
  if (value.motionMode !== undefined && !["automatic", "manual"].includes(value.motionMode)) fail("Некорректный режим движения web-сцены.");
  const margin = value.margin === undefined ? "medium" : value.margin;
  if (!["small", "medium", "large"].includes(margin)) fail("Выберите малый, средний или большой запас захвата.");
  const placement = value.placement === undefined ? { x: 0, y: 0, width: composition.width, height: composition.height } : value.placement;
  allowed(placement, ["x", "y", "width", "height"]);
  if (Object.keys(placement).length !== 4 || ![placement.x, placement.y].every(finite) ||
      !Number.isSafeInteger(placement.width) || !Number.isSafeInteger(placement.height) ||
      placement.x < 0 || placement.y < 0 || placement.width < 1 || placement.height < 1 ||
      placement.x + placement.width > composition.width || placement.y + placement.height > composition.height) {
    fail("Область web-сцены должна целиком находиться в композиции; ширина и высота задаются целыми пикселями.");
  }
  const appearance = value.appearance === undefined ? {} : value.appearance;
  allowed(appearance, ["color", "strokeWidth", "fillOpacity"]);
  const color = appearance.color === undefined ? [1, 0.72, 0.08] : appearance.color;
  const strokeWidth = appearance.strokeWidth === undefined ? 12 : appearance.strokeWidth;
  const fillOpacity = appearance.fillOpacity === undefined ? 18 : appearance.fillOpacity;
  if (!Array.isArray(color) || color.length !== 3 || !color.every(channel => finite(channel) && channel >= 0 && channel <= 1)) {
    fail("Цвет выделения должен содержать три числа RGB от 0 до 1.");
  }
  if (!finite(strokeWidth) || strokeWidth < 2 || strokeWidth > 20) fail("Толщина выделения должна быть от 2 до 20 пикселей исходного PNG.");
  if (!finite(fillOpacity) || fillOpacity < 1 || fillOpacity > 35) fail("Непрозрачность подсветки должна быть от 1 до 35 процентов.");
  return { margin, ...(value.motionMode === undefined ? {} : { motionMode: value.motionMode }), placement: { x: placement.x, y: placement.y, width: placement.width, height: placement.height },
    appearance: { color: [...color], strokeWidth, fillOpacity } };
}

module.exports = { normalizeWebPresentation };
