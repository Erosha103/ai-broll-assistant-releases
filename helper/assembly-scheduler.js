"use strict";
const os = require("node:os");
const path = require("node:path").win32;
const crypto = require("node:crypto");
const { MotionError } = require("./motion-contract");

const modes = ["eco","balanced","max"];
const stages = ["source","speech","captions","plan","materials","insert","motion","render"];
const remote = stage => stage === "plan" || stage === "motion";
const projectKey = file => path.normalize(file).toLowerCase();
function fail(code,message){ throw new MotionError(code,message,409); }

// Each panel owns one lease. Only the owner can advance or release it.
// Waiting is between operations. Never preempt a mutation in After Effects.
function createScheduler({now=Date.now, free=()=>Math.floor(os.freemem()/1048576), cpu=()=>null, ttl=120000}={}) {
  const jobs = new Map();
  let order=0;
  function expire(){
    for(const [id,j] of jobs) if(now()-j.seen >= ttl)jobs.delete(id);
  }
  function pressure(j,other,mode,mb,load){
    if(mb<640)return "memory";
    if(!other)return "";
    if(mode==="eco")return "serial";
    if(!remote(j.stage) && !remote(other.stage))return "local";
    if(mode==="balanced" && remote(j.stage) && remote(other.stage))return "model";
    if(mb<(mode==="max"?1280:2304))return "memory";
    if(load>=(mode==="max"?95:85))return "cpu";
    return "";
  }
  function update(data){
    expire();
    const {op,token,stage,step,project,mode}=data||{};
    let j=jobs.get(token);
    if(op==="start"){
      if(typeof project!=="string" || !project.trim() || project.length>4096 || !modes.includes(mode))
        fail("ASSEMBLY_INPUT","Сохраните проект и выберите режим нагрузки.");
      const key=projectKey(project);
      if([...jobs.values()].some(x=>x.key===key))fail("ASSEMBLY_DUPLICATE","Этот проект уже собирается. Откройте другой файл AEP.");
      if(jobs.size>=2)fail("ASSEMBLY_FULL","Уже собираются два проекта. Дождитесь окончания одного из них.");
      const id=crypto.randomUUID();
      j={id,key,name:path.basename(project),mode,stage:"source",step:0,order:++order,seen:now(),began:now()};
      jobs.set(id,j);
    }else if(op!=="list"){
      if(!j)fail("ASSEMBLY_EXPIRED","Helper потерял связь со сборкой. Проверьте слои и запустите сборку заново.");
      if(op==="finish"){jobs.delete(token);j=null;}
      else if(op==="step"){
        if(!j.granted || !stages.includes(stage)||step!==j.step+1)fail("ASSEMBLY_STEP","Нарушен порядок сборки. Проверьте проект.");
        Object.assign(j,{step,stage,granted:false,order:++order,seen:now()});
      }else if(op==="ping")j.seen=now();
      else fail("ASSEMBLY_INPUT","Неизвестная операция очереди.");
    }
    const rows=[...jobs.values()].sort((a,b)=>a.order-b.order);
    const profile=rows.length?modes[Math.min(...rows.map(x=>modes.indexOf(x.mode)))]:null;
    const freeMB=free(),cpuPercent=rows.length?cpu():null;
    for(const row of rows){
      if(row.granted)continue;
      row.wait=pressure(row,rows.find(x=>x.granted),profile,freeMB,cpuPercent);
      row.granted=!row.wait;
    }
    return {profile,freeMB,cpuPercent,...(op!=="list" && j?{token:j.id,granted:j.granted,wait:j.wait}:{}),
      jobs:rows.map(x=>({name:x.name,stage:x.stage,wait:x.wait,mine:op!=="list" && x===j,seconds:Math.floor((now()-x.began)/1000)}))};
  }
  function planning(token,project){
    expire();
    const j=jobs.get(token);
    return !!(j?.granted && j.stage==="plan" && typeof project==="string" && j.key===projectKey(project));
  }
  return {update,planning};
}
// CPU time across all logical cores. Discard stale samples after idle periods.
function cpuSampler(){
  let last,percent=null;
  return ()=>{
    const time=Date.now();
    if(last && time-last.time<1000)return percent;
    let total=0,idle=0;
    for(const {times} of os.cpus()){
      idle+=times.idle;
      total+=Object.values(times).reduce((n,value)=>n+value,0);
    }
    percent=last && time-last.time<15000 && total>last.total ?
      Math.max(0,Math.min(100,Math.round(100*(1-(idle-last.idle)/(total-last.total))))) : null;
    last={time,total,idle};
    return percent;
  };
}
module.exports={createScheduler,scheduler:createScheduler({cpu:cpuSampler()})};
