"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {MotionError} = require("./motion-contract");
const {defaultDirectory} = require("./magnific-secret-store");
const {digest, isDigest, readJson, writeJson} = require("./reference-store");

const format = "aibroll.client-styles";
const maxPack = 2 * 1024 * 1024;
const unchanged = Symbol("unchanged style");
const styleRoot = process.env.AIBROLL_STYLE_ROOT || path.join(defaultDirectory(), "client-styles");
const sections = ["identity","palette","type","composition","geometry","light","movement","timing","transition",
  "infographics","metaphor","complexity","technical","technique","instructions"];
const levels = ["required","preferred","variation","technique","forbidden"];
const confidence = ["low","medium","high"];
const knownSlots = {palette:["background","primary","accent","secondary","text","card","stroke","icon","gradient"],
  type:["headline","number","label","subtitles","body"]};
const uuid = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const text = (value, max, empty = false) => typeof value === "string" && value.length <= max &&
  (empty || !!value.trim()) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
const keys = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key));
const now = () => new Date().toISOString();
function invalid(message, code = "STYLE_INPUT", status = 400) { throw new MotionError(code,message,status); }
function clean(value) { return value.trim().toLowerCase().replace(/[^\p{L}\p{N}#]+/gu," ").trim(); }
function slotFor(rule) { return rule.section + "/" + clean(rule.slot); }
function equivalence(rule) {
  return slotFor(rule) + "/" + (rule.color || rule.font ? [rule.color,rule.font.toLowerCase()].join("/") : clean(rule.text));
}
function sameObservation(before,after) {
  if (equivalence(before)===equivalence(after)) return true;
  if (!before.color || !after.color || slotFor(before)!==slotFor(after)) return false;
  // Two decodes of the same flat color can differ slightly after compression.
  return [1,3,5].every(i=>Math.abs(parseInt(before.color.slice(i,i+2),16)-parseInt(after.color.slice(i,i+2),16))<=3);
}
const colorFormat = /^#[0-9a-f]{6}$/i;
const faceFormat = /^[a-z0-9][a-z0-9._+-]{0,95}$/i;
const timeFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function labels(input) {
  if (!Array.isArray(input) || input.length > 24 || !input.every(item => text(item,100)))
    invalid("Укажите имена клиентов, через запятую. До 24 клиентов на стиль.");
  return [...new Set(input.map(item=>item.trim()))];
}
function rule(input, prior = {}) {
  if (!keys(input,["id","section","slot","level","text","color","font","fallback","topics","confidence","evidence","manual"]) ||
      !sections.includes(input.section) || !levels.includes(input.level) || !text(input.slot,64) ||
      !clean(input.slot) || !text(input.text,520) || !confidence.includes(input.confidence) ||
      !Array.isArray(input.topics) || input.topics.length > 8 || !input.topics.every(topic=>text(topic,48)))
    invalid("Проверьте категорию, роль и описание правила.");
  const {color="",font="",fallback=""} = input;
  if (![color,font,fallback].every(value=>typeof value==="string") ||
      color && (input.section!=="palette" || !colorFormat.test(color)) ||
      font && (input.section!=="type" || !faceFormat.test(font)) ||
      fallback && (!font || !faceFormat.test(fallback)))
    invalid("Цвет задаётся в HEX, шрифт и замена — именами PostScript.");
  const normalizedSlot = clean(input.slot);
  const slot = knownSlots[input.section]?.includes(normalizedSlot) ? normalizedSlot : input.slot.trim();
  return {id:prior.id || randomUUID(),section:input.section,slot,level:input.level,text:input.text.trim(),
    color:color.toUpperCase(),font,fallback,topics:[...new Set(input.topics.map(x=>x.trim()))],
    confidence:input.confidence,evidence:prior.evidence || [],manual:prior.manual ?? true};
}
function sourceSummary(item) {
  // Names, folder paths, media and words remain in the local research record.
  return {reportId:item.reportId,videoId:item.videoId,start:item.start,end:item.end,
    sourceFrames:item.sourceFrames,processed:item.processed,visual:item.visual};
}
const isSecond = value => Number.isFinite(value) && value>=0 && value<=86400;
function median(values){
  const rows=[...values].sort((a,b)=>a-b),m=Math.floor(rows.length/2);
  return (rows[m]+rows[rows.length-1-m])/2;
}
// Only complete timed gestures confirmed inside motion scenes. One vote per source video.
function timingSamples(analysis){
  const found=[];
  for(const report of analysis.reports){
    for(const e of report.styleFindings||[]){
      if(e.rule.section!=="timing" || !["recurring","preferred"].includes(e.classification) ||
        !["high","medium"].includes(e.rule.confidence) || !/^(card|title|number|icon|chart)-(entrance|exit)$/.test(e.rule.slot) ||
        !report.styleScenes?.some(s=>s.kind==="motion"&&s.first<=e.first&&s.last>=e.last))continue;
      const ms=Math.round(1000*(e.end-e.start));
      if(ms>=50&&ms<=5000 && Number.isFinite(e.start) && e.end<=analysis.stop-analysis.start+.001)
        found.push({slot:e.rule.slot,ms,start:Number((analysis.start+e.start).toFixed(5)),confidence:e.rule.confidence==="high"?.9:.65});
    }
  }
  return found.slice(0,32);
}
function timingRules(sources,added){
  const roles=new Set([...added].flatMap(id=>(sources.get(id)?.timings||[]).map(s=>s.slot)));
  const out=[];
  for(const role of roles){
    const byVideo=new Map(),proof=[],videos=new Set();
    for(const source of sources.values()){
      videos.add(source.videoId);
      for(const t of source.timings||[]){
        if(t.slot!==role)continue;
        if(!byVideo.has(source.videoId))byVideo.set(source.videoId,new Map());
        byVideo.get(source.videoId).set(t.start,t);
        proof.push({reportId:source.reportId,start:t.start,end:Math.min(source.end,t.start+t.ms/1000)});
      }
    }
    const n=byVideo.size;
    if(n<2)continue;
    const rows=[...byVideo.values()].map(g=>[...g.values()]);
    const values=rows.map(g=>median(g.map(t=>t.ms)));
    const ms=Math.round(median(values)),spread=Math.max(...values)-Math.min(...values);
    const tol=Math.max(40,Math.round(ms*.15));
    const confidence=rows.reduce((s,g)=>s+median(g.map(t=>t.confidence)),0)/videos.size/(1+spread/tol);
    const [entity,phase]=role.split("-");
    const name={title:"заголовка",card:"карточки",icon:"иконки",number:"числа",chart:"графика"}[entity];
    const label=(phase==="entrance"?"Появление ":"Уход ")+name;
    const uncertain=confidence<.3;
    const description=uncertain?"Примеры расходятся или данных мало. Не задавать единый темп.":
      "Ориентир "+ms+" мс ± "+Math.max(tol,Math.ceil(spread/2))+" мс.";
    out.push(rule({section:"timing",slot:"measured-"+role,level:uncertain?"variation":"preferred",
      text:label+". "+description+" Роликов "+n+", диапазон "+Math.min(...values)+"–"+Math.max(...values)+" мс.",
      confidence:uncertain?"low":confidence>=.65?"high":"medium",topics:[name,entity]},
      {manual:false,evidence:proof.slice(-20)}));
  }
  return out;
}
function checkSource(item) {
  if (!keys(item,["reportId","videoId","start","end","sourceFrames","processed","visual","timings"]) ||
      !isDigest(item.reportId) || !isDigest(item.videoId) || !isSecond(item.start) || !isSecond(item.end) || item.end<=item.start ||
      ![item.sourceFrames,item.processed,item.visual].every(n=>Number.isSafeInteger(n)&&n>0) ||
      (item.timings!==undefined && (!Array.isArray(item.timings)||item.timings.length>32||item.timings.some(t=>
        !keys(t,["slot","start","ms","confidence"])||!text(t.slot,32)||!/^(card|title|number|icon|chart)-(entrance|exit)$/.test(t.slot)||
        !Number.isInteger(t.ms)||t.ms<50||t.ms>5000||![.65,.9].includes(t.confidence)||!isSecond(t.start)||
        t.start<item.start-.001||t.start+t.ms/1000>item.end+.001))) ||
      item.visual>item.processed || item.processed>item.sourceFrames)
    invalid("Повреждены сведения об источнике стиля.");
}
function checkVersion(version) {
  if (!keys(version,["version","date","title","description","clients","rules","sources","note","parent","hash"]) ||
      !Number.isSafeInteger(version.version) || version.version<1 || version.version>10000 ||
      !timeFormat.test(version.date) || !text(version.title,100) || !text(version.description,600,true) ||
      !text(version.note,240,true) || !(version.parent===null || isDigest(version.parent)) ||
      !Array.isArray(version.rules) || version.rules.length>80 || !Array.isArray(version.sources) || version.sources.length>150)
    invalid("Не удалось прочитать версию стиля.");
  labels(version.clients);
  version.sources.forEach(checkSource);
  const sources = new Map(version.sources.map(s=>[s.reportId,s]));
  const ids = new Set();
  for (const raw of version.rules) {
    rule(raw);
    if (!uuid(raw.id) || ids.has(raw.id) || typeof raw.manual!=="boolean" || !Array.isArray(raw.evidence) || raw.evidence.length>20)
      invalid("Повреждён идентификатор или обоснование правила.");
    ids.add(raw.id);
    for (const proof of raw.evidence) {
      const source = sources.get(proof?.reportId);
      if (!keys(proof,["reportId","start","end"]) || !source || !isSecond(proof.start) || !isSecond(proof.end) ||
          proof.end<proof.start || proof.start<source.start-0.001 || proof.end>source.end+0.001)
        invalid("Таймкод правила выходит за границы источника.");
    }
  }
  const {hash,...body} = version;
  if (hash !== digest(body)) invalid("Контрольная сумма версии стиля не совпала.");
}
function validateStylePack(pack) {
  if (!keys(pack,["format","schemaVersion","styles","sha256"]) || pack.format!==format || pack.schemaVersion!==1 ||
      !Array.isArray(pack.styles) || !pack.styles.length || pack.styles.length>40 ||
      Buffer.byteLength(JSON.stringify(pack))>maxPack)
    invalid("Выберите экспорт утверждённых клиентских стилей размером до 2 МиБ.");
  const {sha256,...body} = pack;
  if (sha256!==digest(body)) invalid("Пакет стилей изменён или повреждён.");
  const ids = new Set();
  for (const profile of pack.styles) {
    if (!keys(profile,["id","createdAt","versions"]) || !uuid(profile.id) || ids.has(profile.id) ||
        !timeFormat.test(profile.createdAt) || !Array.isArray(profile.versions) || !profile.versions.length || profile.versions.length>100)
      invalid("Повреждена история стиля.");
    ids.add(profile.id);
    let parent=null;
    profile.versions.forEach((version,i)=>{
      checkVersion(version);
      if (version.version!==i+1 || version.parent!==parent) invalid("В истории стиля отсутствует предыдущая версия.");
      parent=version.hash;
    });
  }
  return pack;
}

function metadata({title,description="",clients=[]}) {
  if (!text(title,100) || !text(description,600,true)) invalid("Укажите название и описание стиля.");
  return {title:title.trim(),description:description.trim(),clients:labels(clients)};
}
function working(profile) { return profile.draft || profile.versions.at(-1); }
function versionData(value) {
  const {title,description,clients,rules,sources} = value;
  return {title,description,clients,rules,sources};
}
function summarized(profile) {
  const head = profile.versions.at(-1);
  return {id:profile.id,createdAt:profile.createdAt,updatedAt:profile.updatedAt,archived:profile.archived,
    deleted:profile.deleted,hasDraft:!!profile.draft,conflicts:profile.pending.length,
    ...metadata(working(profile)),publishedTitle:head?.title,publishedClients:head?.clients || [],
    versions:profile.versions.map(v=>({version:v.version,title:v.title,clients:v.clients,note:v.note,date:v.date}))};
}
function addProof(before, after, sources) {
  const evidence = [...new Map([...before.evidence,...after.evidence].map(p=>[JSON.stringify(p),p])).values()].slice(-20);
  const seen = new Set(evidence.map(p=>sources.get(p.reportId)?.videoId || p.reportId)).size;
  const strength = (confidence.indexOf(after.confidence)>confidence.indexOf(before.confidence)) ? after.confidence : before.confidence;
  return {...before,evidence,confidence:seen>=2 ? confidence[Math.min(2,confidence.indexOf(strength)+1)] : strength};
}
function draftOf(profile) {
  return profile.draft ||= structuredClone(versionData(working(profile)));
}
function assembleCandidates(analyses) {
  const groups = new Map();
  const sources = new Map(analyses.map(a=>[a.id,a]));
  for (const result of analyses) {
    for (const report of result.reports) {
      for (const item of report.styleFindings || []) {
        if (item.classification==="uncertain") continue;
        const {section,color,font,fallback}=item.rule;
        const exactColor=section==="palette" && colorFormat.test(color) ? color : "";
        const exactFont=section==="type" && faceFormat.test(font) ? font : "";
        const alternative=["variation","one-off"].includes(item.classification);
        const proposal = rule({...item.rule,color:exactColor,font:exactFont,
          fallback:exactFont && faceFormat.test(fallback) ? fallback : "",level:alternative?"variation":
          item.rule.section==="technique"?"technique":"preferred"}, {manual:false,evidence:[{
            reportId:result.id,start:Number((result.start+item.start).toFixed(5)),end:Number((result.start+item.end).toFixed(5))
          }]});
        const key = equivalence(proposal);
        groups.set(key,groups.has(key)?addProof(groups.get(key),proposal,sources):proposal);
      }
    }
  }
  return [...groups.values()];
}
function groupChanges(rules, observations) {
  const known = new Map(rules.filter(item=>item.level!=="variation").map(item=>[slotFor(item),item]));
  const seen = new Map();
  return observations.map(next=>{
    const same=rules.find(item=>sameObservation(item,next));
    const key=slotFor(next);
    const previous=same || known.get(key) || seen.get(key) || null;
    if (!seen.has(key)) seen.set(key,next);
    const contradicts=previous && (["palette","type"].includes(next.section) || ["required","forbidden"].includes(previous.level));
    const type=same?"confirmed":contradicts?"conflict":next.level==="variation"?"variation":!previous?"new":"refine";
    return {id:next.id,type,previous,next};
  });
}
function createStyleStore({root=styleRoot,bundledFile=path.join(__dirname,"motion-knowledge","client-styles.json")}={}) {
  const file=path.join(root,"library.json");
  const fresh=()=>({schemaVersion:1,styles:{}});
  function read() {
    const state=readJson(file,fresh());
    if (state.schemaVersion!==1) invalid("Версия локальной библиотеки стилей не поддерживается.");
    const bundled=readJson(bundledFile,null);
    if (bundled) {
      validateStylePack(bundled);
      mergeImported(state,bundled);
    }
    return state;
  }
  function persist(state) { writeJson(file,state); }
  function find(state,id,includeDeleted=false) {
    const profile=uuid(id)&&state.styles[id];
    if (!profile || profile.deleted&&!includeDeleted) invalid("Стиль недоступен.","STYLE_MISSING",404);
    return profile;
  }
  function edit(body,change) {
    const state=read(), profile=find(state,body.id,true);
    if (profile.edition!==body.edition) invalid("Стиль изменился в другой панели. Откройте его заново.","STYLE_CHANGED",409);
    const result=change(profile);
    if (result===unchanged) return {profile};
    profile.edition++;
    profile.updatedAt=now();
    persist(state);
    return {profile,...result};
  }
  function makeProfile(meta,seed) {
    return {id:randomUUID(),createdAt:now(),updatedAt:now(),edition:1,archived:false,deleted:false,
      versions:[],draft:{rules:[],sources:[],...seed,...meta},pending:[],research:[]};
  }
  function list() { return {styles:Object.values(read().styles).filter(p=>!p.deleted).map(summarized)}; }
  function get({id}) { return {profile:find(read(),id)}; }
  function create(body) {
    const rules=body.rules ?? [];
    if (!Array.isArray(rules) || rules.length>80) invalid("В профиле может быть до 80 правил.");
    const profile=makeProfile(metadata(body),{rules:rules.map(item=>rule(item))}), state=read();
    state.styles[profile.id]=profile;persist(state);
    return {profile};
  }
  function update(body) {
    return edit(body,profile=>{
      if (profile.archived || profile.deleted) invalid("Восстановите стиль из архива.");
      const draft=draftOf(profile);
      Object.assign(draft,metadata(body));
      if (!Array.isArray(body.rules) || body.rules.length>80) invalid("В профиле может быть до 80 правил.");
      const existing=new Map(draft.rules.map(item=>[item.id,item]));
      const used=new Set();
      draft.rules=body.rules.map(item=>{
        if (item?.id && (!existing.has(item.id) || used.has(item.id))) invalid("Устаревший или повторяющийся идентификатор правила.");
        if (item.id) used.add(item.id);
        const prior=existing.get(item.id);
        const next=rule(item,prior);
        if (!prior || ["section","slot","level","text","color","font","fallback"].some(k=>next[k]!==prior[k]))
          next.manual=true;
        // Preserve the evidence of the previous observation, not a claim that a later edit came from footage.
        return next;
      });
      profile.pending=groupChanges(draft.rules,profile.pending.map(item=>item.next));
    });
  }
  function publish(body) {
    return edit(body,profile=>{
      if (!profile.draft || profile.archived || profile.deleted) invalid("Нет изменений, готовых к утверждению.");
      if (profile.pending.length) invalid("Разберите предлагаемые изменения перед утверждением.");
      if (!profile.draft.rules.length) invalid("Добавьте хотя бы одно правило, чтобы утвердить стиль.");
      const note=body.note ?? "";
      if (!text(note,240,true)) invalid("Комментарий к версии должен быть короче 240 символов.");
      const latest=profile.versions.at(-1);
      const snapshot={...versionData(profile.draft),version:(latest?.version || 0)+1,date:now(),
        note:note.trim(),parent:latest?.hash || null};
      const checked={...snapshot,hash:digest(snapshot)};
      checkVersion(checked);
      profile.versions.push(checked);
      profile.draft=null;
    });
  }
  function restore(body) {
    return edit(body,profile=>{
      const previous=profile.versions.find(v=>v.version===body.version);
      if (!previous || profile.archived || profile.deleted) invalid("Выберите доступную версию стиля.");
      if (profile.draft || profile.pending.length) invalid("Сначала утвердите или сбросьте текущий черновик.");
      profile.draft=structuredClone(versionData(previous));
    });
  }
  function duplicate(body) {
    const state=read(), original=find(state,body.id);
    const previous=body.version ? original.versions.find(v=>v.version===body.version) : working(original);
    if (!previous) invalid("Нет такой версии стиля.");
    const configured={...metadata(previous),title:(previous.title.slice(0,90)+" · копия")};
    const profile=makeProfile(configured,structuredClone(versionData(previous)));
    profile.research=structuredClone(original.research.filter(r=>profile.draft.sources.some(s=>s.reportId===r.reportId)));
    state.styles[profile.id]=profile;persist(state);
    return {profile};
  }
  function archive(body) {
    return edit(body,profile=>{
      if (typeof body.archived!=="boolean") invalid("Выберите действие с архивом.");
      profile.archived=body.archived;
      if (!profile.archived) profile.deleted=false;
    });
  }
  function remove(body) {
    return edit(body,profile=>{
      if (!profile.archived || body.confirm!==true) invalid("Перенесите стиль в архив и подтвердите удаление.");
      // IDs and old versions remain reserved for existing AE projects.
      profile.deleted=true;
    });
  }
  function clearDraft(body) {
    return edit(body,profile=>{
      if (profile.deleted || profile.archived) invalid("Восстановите стиль из архива.");
      if (profile.versions.length) profile.draft=null;
      else profile.draft={...metadata(profile.draft),rules:[],sources:[]};
      profile.pending=[];
    });
  }
  function receive(body,analyses) {
    const candidates=assembleCandidates(analyses);
    return {addedSources:0,...edit(body,profile=>{
      if (profile.archived || profile.deleted) invalid("Восстановите стиль из архива.");
      const sources=new Map(working(profile).sources.map(s=>[s.reportId,s]));
      const good=new Set();
      for (const a of analyses) {
        if (a.mode!=="client-style") invalid("Этот анализ подготовлен для отдельного фрагмента.");
        if (sources.has(a.id)) continue;
        const summary=sourceSummary({reportId:a.id,videoId:a.videoId,start:a.start,end:a.stop,
          sourceFrames:a.endFrame-a.startFrame+1,processed:a.frameCount,visual:a.visualCount});
        const timings=timingSamples(a);
        if(timings.length)summary.timings=timings;
        checkSource(summary);
        sources.set(a.id,summary);
        good.add(a.id);
        if (!profile.research.some(r=>r.reportId===a.id))
          profile.research.push({...summary,name:a.name,scenes:a.reports.flatMap(r=>r.styleScenes || []).length});
      }
      if (!good.size) return unchanged;
      const draft=draftOf(profile);
      draft.sources=[...sources.values()];
      const pending=new Map(profile.pending.map(item=>[equivalence(item.next),item.next]));
      for (const item of candidates) {
        if (!item.evidence.some(proof=>good.has(proof.reportId))) continue;
        const k=equivalence(item);
        pending.set(k,pending.has(k)?addProof(pending.get(k),item,sources):item);
      }
      for(const proposal of timingRules(sources,good)){
        for(const [key,item] of pending)if(item.slot===proposal.slot&&item.section==="timing")pending.delete(key);
        pending.set(equivalence(proposal),proposal);
      }
      profile.pending=groupChanges(draft.rules,[...pending.values()]);
      return {addedSources:good.size};
    })};
  }
  function resolve(body) {
    return edit(body,profile=>{
      if (profile.archived || profile.deleted || !Array.isArray(body.decisions) || !body.decisions.length)
        invalid("Выберите предлагаемые изменения.");
      const decisions=new Map();
      for (const decision of body.decisions) {
        if (!keys(decision,["id","action"]) || decisions.has(decision.id) ||
            !["accept","keep","variation","replace","accent","remove"].includes(decision.action) ||
            !profile.pending.some(p=>p.id===decision.id))
          invalid("Не удалось согласовать изменение.");
        decisions.set(decision.id,decision.action);
      }
      const draft=draftOf(profile);
      const sources=new Map(draft.sources.map(source=>[source.reportId,source]));
      for (const change of profile.pending) {
        const decision=decisions.get(change.id);
        if (!decision || decision==="keep") continue;
        const previous=draft.rules.find(r=>r.id===change.previous?.id);
        if (decision==="variation" || decision==="accent") {
          draft.rules.push({...change.next,slot:decision==="accent"?"accent":change.next.slot,level:"variation"});
        } else if (decision==="accept" && previous && sameObservation(previous,change.next)) {
          draft.rules=draft.rules.map(r=>r.id===previous.id?addProof(previous,change.next,sources):r);
        } else if ((decision==="replace" || decision==="remove") && previous) {
          draft.rules=draft.rules.filter(r=>r.id!==previous.id);
          if (decision==="replace") draft.rules.push({...change.next,id:previous.id,level:previous.level,manual:true});
        } else if (decision==="accept" && !previous && change.type==="new" &&
                   !draft.rules.some(r=>slotFor(r)===slotFor(change.next)&&r.level!=="variation")) {
          draft.rules.push(change.next);
        } else invalid("Для спорного правила выберите явно: сохранить прежнее, принять вариацию, заменить или убрать.");
      }
      if (draft.rules.length>80) invalid("В профиле может быть до 80 правил. Уберите лишние перед сохранением.");
      profile.pending=groupChanges(draft.rules,profile.pending.filter(item=>!decisions.has(item.id)).map(item=>item.next));
    });
  }
  function exportPack({ids}) {
    if (!Array.isArray(ids) || !ids.length || ids.length>40 || new Set(ids).size!==ids.length)
      invalid("Выберите от 1 до 40 утверждённых стилей.");
    const state=read();
    const styles=ids.map(id=>{
      const {createdAt,versions}=find(state,id);
      if (!versions.length) invalid("Сначала утвердите стиль.");
      return {id,createdAt,versions};
    });
    const content={format,schemaVersion:1,styles};
    return {pack:validateStylePack({...content,sha256:digest(content)})};
  }
  function mergeImported(state,pack) {
    const result={added:0,updated:0,skipped:0,conflicts:[]};
    for (const incoming of pack.styles) {
      const local=state.styles[incoming.id];
      if (!local) {
        const shell=makeProfile(metadata(incoming.versions.at(-1)));
        state.styles[incoming.id]={...shell,...incoming,draft:null};
        result.added++;
        continue;
      }
      if (local.deleted || !local.versions.every((v,i)=>incoming.versions[i]?.hash===v.hash)) {
        const older=incoming.versions.every((v,i)=>local.versions[i]?.hash===v.hash);
        if (older) result.skipped++;
        else result.conflicts.push(local.id);
        continue;
      }
      if (incoming.versions.length===local.versions.length) {result.skipped++;continue;}
      if (local.draft || local.pending.length) {result.conflicts.push(local.id);continue;}
      local.versions=incoming.versions;
      local.edition++;
      local.updatedAt=now();
      result.updated++;
    }
    return result;
  }
  function importPack({pack}) {
    validateStylePack(pack);
    const state=read(), result=mergeImported(state,pack);
    if (result.added || result.updated) persist(state);
    return result;
  }
  function getVersion(ref) {
    if (!keys(ref,["id","version","client"]) || !Number.isSafeInteger(ref.version) ||
        (ref.client!==undefined && !text(ref.client,100,true))) invalid("Выберите версию клиентского стиля.");
    const profile=find(read(),ref.id);
    const version=profile.versions.find(v=>v.version===ref.version);
    if (profile.archived || !version || ref.client && !version.clients.includes(ref.client))
      invalid("Эта версия недоступна для выбранного клиента.","STYLE_UNAVAILABLE",409);
    return version;
  }
  return {list,get,create,update,publish,restore,duplicate,archive,remove,clearDraft,receive,resolve,export:exportPack,import:importPack,getVersion};
}

module.exports={createStyleStore,validateStylePack,sections,knownSlots,styleRoot,uuid,invalid};
