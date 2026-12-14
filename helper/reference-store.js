"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { defaultDirectory } = require("./magnific-secret-store");
const { MotionError } = require("./motion-contract");

const referenceRoot = process.env.AIBROLL_LEARNING_ROOT || path.join(defaultDirectory(), "reference-learning");
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const categories = ["meaning", "design", "motion", "technical", "technique", "choice", "limits"];
const format = "aibroll.motion.principles";
const maxPack = 2 * 1024 * 1024;
function invalid(message) { throw new MotionError("REFERENCE_INPUT", message, 400); }
function writeJson(file, value) {
  const parent = path.dirname(file);
  fs.mkdirSync(parent, {recursive:true, mode:0o700});
  const temp = path.join(parent, crypto.randomUUID() + ".tmp");
  try {
    fs.writeFileSync(temp, JSON.stringify(value), {flag:"wx",mode:0o600});
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (_) { /* already renamed */ }
  }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file,"utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw new MotionError("REFERENCE_STORAGE","Не удалось прочитать локальное хранилище обучения. Проверьте файлы и права доступа.",500);
  }
}
function short(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}
function validatePack(pack) {
  if (!pack || pack.format !== format || pack.schemaVersion !== 1 || !isDigest(pack.publisher) ||
      !Number.isSafeInteger(pack.version) || pack.version < 0 || !Array.isArray(pack.entries) ||
      Object.keys(pack).some(key=>!["format","schemaVersion","publisher","version","entries","sha256"].includes(key)) ||
      pack.entries.length > 5000 || Buffer.byteLength(JSON.stringify(pack)) > maxPack)
    invalid("Ожидается пакет утверждённых принципов AI B-Roll до 2 МиБ.");
  const {sha256,...content} = pack;
  if (sha256 !== digest(content)) invalid("Пакет изменён или повреждён. Экспортируйте его повторно.");
  const ids = new Set();
  for (const item of pack.entries) {
    if (!item || !isDigest(item.id) || !isDigest(item.origin) || ids.has(item.id) ||
        Object.keys(item).some(key=>!["id","origin","category","title","rule","when","avoid","confidence","topics"].includes(key)) ||
        !categories.includes(item.category) || !short(item.title,120) || !short(item.rule,600) ||
        !short(item.when,300) || !short(item.avoid,300) || !["low","medium","high"].includes(item.confidence) ||
        item.id !== digest([item.origin,item.category,item.rule.trim().toLowerCase()]) ||
        !Array.isArray(item.topics) || !item.topics.length || item.topics.length > 10 || !item.topics.every(word=>short(word,60)))
      invalid("Неверная запись в пакете знаний.");
    ids.add(item.id);
  }
  return pack;
}

// Match the purpose of an example as well as literal words. A request to show
// a flow of parcels can use the choreography of a conversion funnel.
const concepts = [
  /превра|переход|процесс|пут[ьи]|стади|этап|воронк|цепоч|сначала|после|последоват|маршрут|движени[ея] по|поток|схем[аыуе]|связ[ьи]|flow|pipeline|sequence|journey|transform/i,
  /сравн|разниц|вместо|из .* в |раньше|против|сопостав|дол[яию]|пропорци|compare|contrast|ratio/i,
  /диаграмм|график|количеств|процент|инфограф|числ|цифр|статистик|показател|метрик|сч[её]тчик|рост|динамик|[0-9]|chart|metric|number/i,
  /карточ|плашк|плитк|панел|бейдж|ярлык|виджет|блок|card|tile|badge/i,
  /заголов|типограф|текст|слов[аоу]|надпис|букв|title|text|label/i,
  /каскад|по очереди|последоват|с задерж|ступен|один за|stagger|cascade/i,
  /пружин|отскок|инерци|перел[её]т|затуха|ускорен|замедлен|spring|bounce|eas(e|ing)/i,
  /тен[ьи]|тенью|глубин|объ[её]м|тёмн|светотен|контраст|shadow|depth/i,
  /объедин|собир|сборк|сходят|слияни|свод[ия]|merge|combine/i
];
function retrieve(entries,stage,brief) {
  const conceptsInBrief = concepts.filter(re=>re.test(brief));
  const words = new Set((brief.toLowerCase().match(/[\p{L}]{5,}/gu)||[]).map(word=>word.slice(0,5)));
  const technical = stage === "implementation";
  const allowed = technical ? ["technical","motion","technique","design","limits"] : ["meaning","choice","design","technique","motion","limits"];
  const candidates = [];
  for (const item of entries) {
    if (!allowed.includes(item.category)) continue;
    const purpose = [item.title,item.when,...item.topics].join(" ").toLowerCase();
    const semantic = conceptsInBrief.filter(re=>re.test(purpose)).length;
    const literal = new Set((purpose.match(/[\p{L}]{5,}/gu)||[]).map(w=>w.slice(0,5)).filter(w=>words.has(w)));
    if (!semantic && !literal.size) continue;
    const score = 4*semantic + Math.min(literal.size,4) + (item.confidence==="high"?1:0) + (allowed.indexOf(item.category)<2?2:0);
    candidates.push({item,score});
  }
  candidates.sort((a,b)=>b.score-a.score || a.item.id.localeCompare(b.item.id));
  const chosen = [];
  for (const {item} of candidates) {
    if (chosen.some(other=>other.rule===item.rule || other.category===item.category)) continue;
    chosen.push(item);
    if (chosen.length >= (stage==="planner"?1:2)) break;
  }
  return chosen;
}
function createReferenceStore(root = referenceRoot, bundledFile = path.join(__dirname,"motion-knowledge","approved.json")) {
  const catalog = path.join(root,"approved","catalog.json");
  const bundled = () => {
    const pack = readJson(bundledFile,null);
    return pack ? validatePack(pack) : null;
  };
  function current() {
    return readJson(catalog,{version:0,publisher:digest(crypto.randomUUID()),local:{},imports:{}});
  }
  function commit(state) {
    state.version++;
    writeJson(catalog,state);
  }
  function entries(state) {
    const rules = new Map();
    function add(item) {
      if (!state.local[item.origin]) rules.set(item.id,item);
    }
    const shipped=bundled();
    const sources=new Map(Object.entries(state.imports));
    if (shipped && (sources.get(shipped.publisher)?.version ?? -1)<shipped.version)
      sources.set(shipped.publisher,shipped);
    for (const pack of sources.values()) pack.entries.forEach(add);
    for (const decision of Object.values(state.local)) {
      if (decision.status==="approved") for (const item of decision.entries) rules.set(item.id,item);
    }
    return [...rules.values()];
  }
  function directory(id) {
    if (!isDigest(id)) invalid("Неверный идентификатор анализа.");
    return path.join(root,"reports",id);
  }
  function result(id,state=current()) {
    const file = path.join(directory(id),"report.json");
    const report = readJson(file,null);
    if (!report) throw new MotionError("REFERENCE_MISSING","Этот анализ пока не завершён или недоступен.",404);
    const decision = state.local[id];
    const comparison = readJson(path.join(directory(id),"comparison.json"),null);
    return {...report,comparison,status:decision?.status || "draft",notes:decision?.notes || "",
      selected:decision?.selected || report.principles.map(p=>p.id)};
  }
  function decide({id,selected,notes="",status}) {
    const state = current();
    const report = result(id,state);
    if (!["approved","rejected","draft"].includes(status) || typeof notes!=="string" || notes.length>4000 ||
        !Array.isArray(selected) || !selected.every(key=>report.principles.some(p=>p.id===key)) ||
        status==="approved" && !selected.length) invalid("Выберите хотя бы один принцип для утверждения и проверьте заметки.");
    const chosen = report.principles.filter(p=>selected.includes(p.id));
    state.local[id] = {status,notes,selected:chosen.map(p=>p.id),updatedAt:new Date().toISOString(),
      entries:status==="approved" ? chosen.map(p=>({...p,origin:id})) : []};
    commit(state);
    return {analysis:result(id,state),approvedCount:entries(state).length};
  }
  function list() {
    const state = current();
    const reports = path.join(root,"reports");
    const items = [];
    for (const id of fs.existsSync(reports)?fs.readdirSync(reports):[]) {
      if (!isDigest(id)) continue;
      const header = readJson(path.join(directory(id),"summary.json"),null);
      if (header) items.push({...header,status:state.local[id]?.status || "draft"});
    }
    return {items:items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)),approvedCount:entries(state).length};
  }
  function exportPack() {
    const state=current();
    if (!fs.existsSync(catalog)) commit(state);
    const content = {format,schemaVersion:1,publisher:state.publisher,version:state.version,entries:entries(state)};
    return {pack:validatePack({...content,sha256:digest(content)})};
  }
  function importPack({pack}) {
    validatePack(pack);
    const state=current(), before=entries(state);
    const installed=bundled();
    let previous=state.imports[pack.publisher];
    if (installed?.publisher===pack.publisher && installed.version>(previous?.version ?? -1)) previous=installed;
    if (pack.publisher===state.publisher || previous?.sha256===pack.sha256) return {approvedCount:before.length,added:0};
    if (previous && previous.version>=pack.version) invalid("Уже подключена эта или более свежая версия пакета данного автора.");
    state.imports[pack.publisher]=pack;
    const after=entries(state);
    commit(state);
    const ids = new Set(before.map(item=>item.id));
    return {approvedCount:after.length,added:after.filter(item=>!ids.has(item.id)).length};
  }
  function select(stage,brief) {
    if (!brief || !fs.existsSync(catalog) && !fs.existsSync(bundledFile)) return [];
    return retrieve(entries(current()),stage,brief);
  }
  return {root,directory,result,list,decide,exportPack,importPack,select};
}
module.exports = {createReferenceStore,referenceRoot,digest,isDigest,readJson,writeJson,invalid,categories,validatePack};
