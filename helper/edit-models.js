"use strict";
const {EDITING_MODEL,CodexAppServer}=require("./codex-app-server");
const {MotionError}=require("./motion-contract");
const levels=["minimal","low","medium","high","xhigh"];
let cached,loading;
function normalize(models){
  const found=new Map();
  for(const row of models){
    if(row.hidden || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(row.model||""))continue;
    const supported=(row.supportedReasoningEfforts||[]).map(e=>e.reasoningEffort || e);
    const efforts=levels.filter(e=>supported.includes(e));
    if(efforts.length)found.set(row.model,{id:row.model,label:row.displayName||row.model,efforts});
  }
  return Array.from(found.values());
}
async function catalog(){
  if(cached && cached.until>Date.now())return cached.models;
  if(!loading)loading=(async()=>{
    const runtime=new CodexAppServer({catalogOnly:true});
    try{
      const result=await runtime.start();
      const models=normalize(result.models);
      if(!models.length)throw Error();
      cached={until:Date.now()+900000,models};
      return models;
    }catch(_){
      throw new MotionError("MODELS_UNAVAILABLE","Список моделей недоступен. Проверьте вход в Codex.",503);
    }finally{await runtime.close();}
  })().finally(()=>{loading=null;});
  return loading;
}
async function preference(input,defaultEffort,read=catalog){
  if(input==null)return {model:EDITING_MODEL,effort:defaultEffort};
  if(typeof input.model!=="string" || !levels.includes(input.effort))
    throw new MotionError("MODEL_INVALID","Проверьте модель и уровень усилий.");
  if(input.model!==EDITING_MODEL || input.effort!==defaultEffort){
    const selected=(await read()).find(m=>m.id===input.model);
    if(!selected?.efforts.includes(input.effort))
      throw new MotionError("MODEL_UNAVAILABLE","Модель или уровень усилий недоступны. Выберите их заново.");
  }
  return {model:input.model,effort:input.effort};
}
module.exports={catalog,preference,normalize};
