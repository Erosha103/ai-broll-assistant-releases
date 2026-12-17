"use strict";

const {hydrate}=require("./motion-fit");
class MotionError extends Error {
  constructor(code, message, status = 422) { super(message); Object.assign(this, { code, status }); }
}
function invalid(detail) { throw new MotionError("MOTION_INVALID_PLAN", "Некорректный план анимации: " + detail); }
const object = properties => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const array = (items, minItems, maxItems) => ({ type: "array", items, minItems, maxItems });
const number = (minimum, maximum) => ({ type: "number", minimum, maximum });
const string = (minLength, maxLength) => ({ type: "string", minLength, maxLength });
const enumeration = (...values) => ({ type: "string", enum: values });
const bool = { type: "boolean" };
const id = { ...string(1, 48), pattern: "^[A-Za-z][A-Za-z0-9_-]{0,47}$" };
const coordinate = number(-32000, 32000), vector = array(coordinate, 2, 2);
const rgb = array(number(0, 1), 3, 3);
const kinds = enumeration("rect", "ellipse", "path", "text", "null");
const key = value => array(object({ time: number(0, 3600), value, ease: enumeration("smooth", "linear", "hold", "flow", "arrive", "depart") }), 1, 48);
const points = array(vector, 2, 100);
const prop = (names, v) => object({ p: enumeration(...names), v });
const attributes = [
  prop(["position", "anchor", "scale"], vector), prop(["rotation"], coordinate), prop(["opacity"], number(0, 100)),
  prop(["size"], array(number(1, 32000), 2, 2)), prop(["roundness", "strokeWidth"], number(0, 5000)),
  prop(["fill", "stroke"], rgb), prop(["points"], points), prop(["closed"], bool), prop(["text"], string(0, 1000)),
  prop(["font"], string(1, 96)), prop(["fontSize"], number(1, 1000)), prop(["parent"], id),
  prop(["keys.position", "keys.scale"], key(vector)), prop(["keys.opacity"], key(number(0, 100))),
  prop(["keys.rotation"], key(coordinate)),
  prop(["counter"], object({ from: number(-1e9, 1e9), to: number(-1e9, 1e9), start: number(0, 3600), end: number(0, 3600),
    decimals: { type: "integer", minimum: 0, maximum: 6 }, prefix: string(0, 48), suffix: string(0, 48) })),
  prop(["effects"], array(object({ type: enumeration("blur", "shadow"), amount: number(0, 250) }), 0, 4)),
  prop(["shadow"], object({color:rgb,opacity:number(0,100),direction:number(-360,360),distance:number(0,500),softness:number(0,250)})),
  prop(["mask"], object({ points: array(vector, 3, 100), closed: bool }))
];
const createProps = array({ anyOf: attributes }, 0, 32);
const createSchema = object({ name: string(1, 90), duration: number(0.05, 120),
  layers: array(object({ id, name: string(1, 90), type: kinds, props: createProps }), 1, 40) });
const reviewSchema = object({ summary: string(1, 600), observations: array(string(1, 400), 0, 6), suggestedEdit: string(0, 600) });
const supportedTypes = {
  size: ["rect", "ellipse"], roundness: ["rect"], fill: ["rect", "ellipse", "path", "text"],
  stroke: ["rect", "ellipse", "path"], strokeWidth: ["rect", "ellipse", "path"], points: ["path"], closed: ["path"],
  text: ["text"], font: ["text"], fontSize: ["text"], counter: ["text"]
};

// Recheck exactly the same bounded vocabulary on this side of the model boundary.
function conforms(value, s) {
  if (s.anyOf) return s.anyOf.some(option => conforms(value, option));
  if (s.enum) return s.enum.includes(value);
  if (s.type === "number" || s.type === "integer") return Number.isFinite(value) && value >= s.minimum && value <= s.maximum &&
    (s.type !== "integer" || Number.isInteger(value));
  if (s.type === "string") return typeof value === "string" && value.length >= s.minLength && value.length <= s.maxLength &&
    (!s.pattern || new RegExp(s.pattern).test(value));
  if (s.type === "boolean") return typeof value === "boolean";
  if (s.type === "array") return Array.isArray(value) && value.length >= s.minItems && value.length <= s.maxItems &&
    value.every(entry => conforms(entry, s.items));
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === s.required.length && s.required.every(k => Object.hasOwn(value, k) && conforms(value[k], s.properties[k]));
}

function unpack(layer, duration) {
  const { props, ...result } = layer;
  const seen = new Set();
  for (const { p, v } of props) {
    if (seen.has(p)) invalid("повтор свойства " + p);
    seen.add(p);
    if (p.startsWith("keys.")) {
      if (v.some((k, i) => k.time > duration || (i > 0 && k.time <= v[i - 1].time))) invalid("время ключей " + layer.id + "/" + p);
      if (!result.keys) result.keys = {};
      if(v.some(k=>k.ease==="flow") && (v.length<2 || v.some(k=>k.ease!=="flow")))invalid("flow требует минимум два согласованных ключа");
      try {
        result.keys[p.substring(5)] = hydrate(v,p==="keys.position").map(k=>{
          if(k.ease!=="arrive" && k.ease!=="depart")return k;
          return {...k,ease:"smooth",curve:{speed:[0],influence:k.ease==="arrive"?76:24}};
        });
      } catch {invalid("слишком высокая скорость "+layer.id);}
    } else {
      if (p === "counter" && v && (v.end <= v.start || v.end > duration)) invalid("время счётчика " + layer.id);
      if (p === "mask" && v && !v.closed) invalid("маска должна быть замкнута: " + layer.id);
      result[p] = v;
    }
  }
  if(result.shadow){
    if(result.effects?.some(e=>e.type==="shadow")||result.effects?.length>=4)invalid("повтор или превышение лимита теней");
    const {softness,...params}=result.shadow;
    result.effects=[...(result.effects||[]),{type:"shadow",amount:softness,...params}];
    delete result.shadow;
  }
  return result;
}

function decodePlan(value, availableDuration) {
  if (!conforms(value, createSchema)) invalid("ответ не соответствует формату сцены");
  const { duration } = value;
  if (duration > availableDuration + 0.00001) invalid("сцена длиннее доступного участка композиции");
  const layers = value.layers.map(layer => unpack(layer, duration));
  if (new Set(layers.map(l => l.id)).size !== layers.length) invalid("ID слоя повторяется");
  const all = new Map(layers.map(layer => [layer.id, layer]));
  for (const layer of layers) {
    for (const [key, kinds] of Object.entries(supportedTypes)) {
      if (Object.hasOwn(layer, key) && !kinds.includes(layer.type)) invalid("свойство " + key + " недоступно для слоя " + layer.id);
    }
    if (layer.type === "null" && layer.keys?.opacity) invalid("прозрачность управляющего слоя не наследуется: " + layer.id);
    if (layer.type === "path" && !layer.points?.length) invalid("путь без точек: " + layer.id);
    if (layer.type === "text" && !layer.text && !layer.counter) invalid("пустой текст: " + layer.id);
    const visited = new Set([layer.id]);
    let parent = layer.parent;
    while (parent) {
      if (visited.has(parent) || !all.has(parent)) invalid("неверная связь слоёв: " + layer.id);
      visited.add(parent); parent = all.get(parent).parent;
    }
  }
  return { scene: { name: value.name, duration, layers } };
}
module.exports = { MotionError, conforms, createSchema, reviewSchema, decodePlan };
