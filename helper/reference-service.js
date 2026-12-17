"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { MotionError } = require("./motion-contract");
const { EDITING_MODEL } = require("./codex-app-server");
const { createReferenceStore, referenceRoot, isDigest, readJson, writeJson, digest, invalid } = require("./reference-store");
const { analystVersion, modes, analyzePart, planReconstruction, reviewReconstruction, stopped } = require("./reference-analyst");
const { makeSheet, auditInput, snapshotFrame } = require("./motion-self-check");
const { setTimeout: delay } = require("node:timers/promises");
const { sourceRanges } = require("./client-style-analysis");
const { runProcess } = require("./broll-crop-preview");
const { serveFile } = require("./trends-media-assets");
const media = require("./reference-media");
const { intervalSummary } = require("./reference-vision");

const videoMime = {".mov":"video/quicktime",".webm":"video/webm",".mp4":"video/mp4",".m4v":"video/mp4",
  ".mkv":"video/x-matroska",".avi":"video/x-msvideo",".mxf":"application/mxf",".mts":"video/mp2t",".m2ts":"video/mp2t"};
const dataPng = data=>"data:image/png;base64,"+data.toString("base64");
const uuid = id=>typeof id==="string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const mustStop = job=>{ if (job.signal.aborted) throw stopped(); };
const compactMeta = meta=>({width:meta.width,height:meta.height,fps:meta.fps,duration:meta.duration,
  vfr:meta.vfr,frameCount:meta.frameCount,hasAudio:meta.hasAudio,codec:meta.codec});
async function fingerprint(file,signal) {
  const hash=crypto.createHash("sha256");
  for await (const block of fs.createReadStream(file,{signal})) hash.update(block);
  return hash.digest("hex");
}
async function stamp(file) {
  const stat=await fsp.lstat(file).catch(()=>null);
  if (!stat?.isFile() || stat.isSymbolicLink() || !stat.size)
    throw new MotionError("REFERENCE_VIDEO","Откройте доступный локальный видеофайл повторно.",404);
  return [stat.size,stat.mtimeMs,stat.ctimeMs,stat.dev,stat.ino].join("/");
}
function partMeasurements(summary,first,last,from,to) {
  const part = {...summary};
  part.transitions=summary.transitions?.filter(e=>e.first<=last && e.last>=first);
  part.cuts = (part.cuts||[]).filter(i=>i>=first && i<=last).slice(0,72);
  part.events = (part.events||[]).filter(e=>e.index>=first && e.index<=last).slice(0,72);
  part.motion = (part.motion||[]).filter(t=>t.startFrame<=last && t.endFrame>=first);
  if (part.audio) {
    part.audio = {...part.audio};
    for (const key of ["words","peaks","onsets"]) {
      if (!Array.isArray(part.audio[key])) continue;
      part.audio[key]=part.audio[key].filter(v=>{
        const time = typeof v==="number"?v:v.start ?? v.time ?? v[0];
        return (v.end ?? time)>=from && time<to;
      }).slice(0,80);
    }
  }
  return part;
}
// Rebuilt from verified reports on resume, including fragments separated by exclusions.
// Always keep the opening anchor and recurring motifs, not just the last sheet.
function continuity() {
  const seen=new Map(), chapters=[];
  function observe(report,first,last) {
    if (!report) return;
    chapters.push([first,last,String(report.summary||"").slice(0,155)]);
    for(const object of report.objects||[]) {
      const entry=seen.get(object.id) || {first,count:0};
      Object.assign(entry,{last,count:entry.count+1,role:String(object.role).slice(0,72),
        appearance:String(object.details||"").slice(0,90)});
      seen.set(object.id,entry);
    }
  }
  function recall() {
    const rows=[...seen];
    const keep=new Map([...rows.slice(0,4),...rows.sort((a,b)=>b[1].count-a[1].count || b[1].last-a[1].last).slice(0,12)]);
    return {story:sampleSequence(chapters,6),objects:[...keep].map(([id,o])=>[id,o.role,o.first,o.last,o.appearance])};
  }
  return {observe,recall};
}

function sampleSequence(rows, count) {
  if (rows.length<=count) return rows;
  return Array.from({length:count},(_,i)=>rows[Math.round(i*(rows.length-1)/(count-1))]);
}
// saveFrameToPng can return while AE is still finishing the file. Wait only
// for pending writes, never accept a link or read a path from the model.
async function renderedFrame(directory,number,signal) {
  const deadline=Date.now()+(number===1?20000:8000);
  for (;;) {
    signal.throwIfAborted();
    const folder=await fsp.lstat(directory);
    if (folder.isSymbolicLink() || !folder.isDirectory())
      throw new MotionError("REFERENCE_CAPTURE","Папка кадров была заменена.");
    try {
      const png=await snapshotFrame(directory,number);
      if (png.subarray(-12).toString("hex")==="0000000049454e44ae426082") return png;
    } catch (error) {
      if (!(error instanceof MotionError) && !["ENOENT","EBUSY","EPERM"].includes(error.code)) throw error;
    }
    if (Date.now()>=deadline) throw new MotionError("REFERENCE_CAPTURE","AE не закончил запись кадра сравнения.");
    await delay(100,undefined,{signal});
  }
}
async function thumbnail(data,signal) {
  const r=await runProcess(process.env.AIBROLL_FFMPEG || "ffmpeg",
    ["-v","error","-nostdin","-f","image2pipe","-c:v","png","-i","pipe:0","-vf",
      "scale=360:480:force_original_aspect_ratio=decrease:flags=area,format=rgb24","-frames:v","1","-threads","1","-c:v","png","-f","image2pipe","pipe:1"],
    {input:data,timeoutMs:15000,signal,maxStdoutBytes:2*1024*1024});
  if (r.code!==0) throw new MotionError("REFERENCE_CAPTURE","Не удалось уменьшить снимок AE.");
  return dataPng(r.stdout);
}
function createReferenceService({root=referenceRoot,store=createReferenceStore(root),runtimeFactory,engine=media,
  recordDiagnostic=()=>{},tempDirectory=os.tmpdir()}={}) {
  const jobs=new Map(),players=new Map(),tickets=new Map(),largeFrames=new Map();
  const sources=path.join(root,"sources"), cache=path.join(root,"cache");
  const sourceFile=id=>path.join(sources,id+".json");
  function handle(action) {
    return async function(body) {
      const jobId=body.jobId ?? crypto.randomUUID();
      if (!uuid(jobId)) invalid("Неверный номер задачи обучения.");
      if (jobs.size) throw new MotionError("REFERENCE_BUSY","Дождитесь окончания текущей операции обучения.",409);
      const controller=new AbortController();
      const job={signal:controller.signal,controller,session:{memory:continuity()},stage:"Подготовка фрагмента",done:0,total:1,
        update(stage,done=0,total=1){Object.assign(job,{stage,done,total});}};
      jobs.set(jobId,job);
      try {
        const result=await action(body,job);
        mustStop(job);
        return result;
      } catch (error) {
        mustStop(job);
        if (error instanceof MotionError) throw error;
        if (error.code==="ENOSPC") throw new MotionError("REFERENCE_STORAGE","Недостаточно места для кадров обучения.",507);
        throw new MotionError("REFERENCE_FAILED","Не удалось обработать фрагмент. Проверьте локальный файл, FFmpeg и доступ к каталогу обучения.",422);
      } finally {
        try { await job.session.runtime?.close(); } finally { jobs.delete(jobId); }
      }
    };
  }
  function progress({jobId}) {
    const job=jobs.get(jobId);
    return job ? {stage:job.stage,done:job.done,total:job.total} : {stage:"",done:0,total:1};
  }
  function cancel({jobId}) {
    const job=jobs.get(jobId);
    if (job) job.controller.abort();
    return {stopped:Boolean(job)};
  }
  function player(file,stampValue) {
    const token=crypto.randomBytes(24).toString("base64url");
    players.set(token,{file,stamp:stampValue,expires:Date.now()+4*3600_000});
    if (players.size>40) players.delete(players.keys().next().value);
    return "http://127.0.0.1:49361/motion/learning/play/"+token;
  }
  async function serve(token,request,response) {
    const png=largeFrames.get(token);
    if (png) {
      response.writeHead(200,{"Content-Type":"image/png","Content-Length":png.length,"Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff","Access-Control-Allow-Origin":"null"});
      response.end(request.method==="HEAD"?undefined:png);
      return;
    }
    const entry=players.get(token);
    if (!entry || entry.expires < Date.now() || await stamp(entry.file)!==entry.stamp)
      throw new MotionError("REFERENCE_VIDEO","Время предпросмотра истекло. Откройте файл заново.",404);
    return serveFile(entry.file,videoMime[path.extname(entry.file).toLowerCase()],request,response);
  }
  function knownSource(videoId) {
    if (!isDigest(videoId)) invalid("Откройте видео заново.");
    const found=readJson(sourceFile(videoId),null);
    if (!found || found.videoId!==videoId) invalid("Откройте исходный ролик повторно.");
    return found;
  }
  async function source(videoId) {
    const item=knownSource(videoId);
    if (await stamp(item.filePath)!==item.stamp)
      throw new MotionError("REFERENCE_CHANGED","Файл изменился. Откройте его заново для точного выбора кадров.",409);
    return item;
  }
  async function open({filePath},job) {
    if (typeof filePath!=="string" || !path.isAbsolute(filePath) || /^(\\\\|\/\/)/.test(filePath) ||
        !Object.hasOwn(videoMime,path.extname(filePath).toLowerCase())) invalid("Выберите локальный видеофайл поддерживаемого формата.");
    const file=path.resolve(filePath);
    const before=await stamp(file);
    job.update("Проверяем файл и временные метки");
    const lookup=path.join(cache,"files",digest([file,before])+".json");
    const cached=readJson(lookup,null);
    const videoId=isDigest(cached?.videoId)?cached.videoId:await fingerprint(file,job.signal);
    const previous=readJson(sourceFile(videoId),null);
    const unchanged=previous?.filePath===file && previous.stamp===before;
    const meta=unchanged ? previous.meta : await engine.probeVideo(file,{signal:job.signal});
    job.update("Готовим миниатюры таймлайна");
    const thumbs=previous?.thumbnails || await engine.thumbnails(file,meta,{signal:job.signal});
    mustStop(job);
    if (before!==await stamp(file)) invalid("Видео изменилось во время открытия.");
    const item={videoId,meta,thumbnails:thumbs,filePath:file,name:path.basename(file),stamp:before};
    if (!previous || previous.filePath!==file || previous.stamp!==before) writeJson(sourceFile(videoId),item);
    if (!cached) writeJson(lookup,{videoId});
    return {videoId,meta,name:item.name,thumbnails:thumbs,playUrl:player(file,before)};
  }
  async function proxy({videoId},job) {
    const item=await source(videoId);
    job.update("Готовим совместимый предпросмотр");
    const directory=path.join(cache,"players",videoId);
    await fsp.mkdir(directory,{recursive:true});
    const file=await engine.createPreview(item.filePath,item.meta,{directory,signal:job.signal});
    return {playUrl:player(file,await stamp(file))};
  }
  async function frame({videoId,index,maxSide=0}) {
    const item=await source(videoId);
    if (!Number.isInteger(index) || index<0 || index>=item.meta.frameCount ||
        !Number.isInteger(maxSide) || maxSide<0 || maxSide>4096) invalid("Выберите существующий кадр.");
    const png=await engine.framePng(item.filePath,item.meta,index,{maxSide});
    if (png.length>8*1024*1024) {
      const token=crypto.randomBytes(24).toString("base64url");
      if (largeFrames.size>=2) largeFrames.delete(largeFrames.keys().next().value);
      largeFrames.set(token,png);
      setTimeout(()=>largeFrames.delete(token),60000).unref();
      return {imageUrl:"http://127.0.0.1:49361/motion/learning/play/"+token,index,time:item.meta.times[index]};
    }
    return {dataUrl:dataPng(png),index,time:item.meta.times[index]};
  }
  function get({id}) {
    const analysis=store.result(id);
    return {analysis,filePath:readJson(sourceFile(analysis.videoId),null)?.filePath};
  }
  async function analyzeStyle({videoId, exclusions, originalFps=false, economy=false, focus=""},job) {
    const item=await source(videoId);
    const ranges=sourceRanges({frameCount:item.meta.frameCount,exclusions});
    const records=[];
    for (const [i,range] of ranges.entries()) {
      const scoped={signal:job.signal,session:job.session,update(stage,done,total) {
        job.update("Фрагмент "+(i+1)+" из "+ranges.length+" · "+stage,i + (total ? done/total : 0),ranges.length);
      }};
      const {analysis}=await analyze({videoId,mode:"client-style",focus,originalFps,economy,...range},scoped);
      records.push({id:analysis.id,videoId,range,processed:analysis.frameCount,visual:analysis.visualCount});
    }
    return {reports:records};
  }
  async function analysisInput({videoId,startFrame,endFrame,mode="full",originalFps=false,economy=false,focus=""}) {
    const {filePath,meta,name}=await source(videoId);
    if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame<0 || startFrame>endFrame ||
        endFrame>=meta.frameCount || typeof originalFps!=="boolean") invalid("Уточните начало и конец фрагмента.");
    if (typeof economy!=="boolean" || !Object.hasOwn(modes,mode) || typeof focus!=="string" || focus.length>1500 ||
        mode==="element" && !focus.trim()) invalid("Уточните режим и укажите, какой элемент изучать.");
    focus=focus.trim();
    const rangeId=digest({version:1,videoId,startFrame,endFrame,originalFps});
    const id=digest({analystVersion,model:EDITING_MODEL,rangeId,mode,focus,economy,...(mode==="client-style"?{montageVersion:1}:{})});
    const reportDir=store.directory(id),directory=path.join(cache,"measurements",rangeId);
    const reportFile=path.join(reportDir,"report.json");
    return {videoId,startFrame,endFrame,mode,originalFps,economy,focus,filePath,meta,name,id,rangeId,reportDir,directory,reportFile};
  }
  // Read only previously completed parts. analyze() still verifies each image digest before reuse.
  async function checkpoint(body) {
    const {reportFile,reportDir,startFrame,endFrame}=await analysisInput(body);
    if(fs.existsSync(reportFile))return {complete:true};
    let parts=0,frames=0,through=startFrame-1;
    for(;parts<=endFrame-startFrame;parts++) {
      const part=readJson(path.join(reportDir,"part-"+parts+".json"),null);
      if(!part?.evidence || !Array.isArray(part.indices) || !part.indices.length ||
          part.indices[0]<=through || part.indices.at(-1)>endFrame || !part.report)break;
      through=part.indices.at(-1);
      frames+=part.indices.length;
    }
    return {complete:false,parts,frames,through};
  }
  async function analyze(body,job) {
    const {videoId,startFrame,endFrame,mode,originalFps,economy,focus,filePath,meta,name,id,rangeId,reportDir,directory,reportFile}=await analysisInput(body);
    const {memory}=job.session;
    if (fs.existsSync(reportFile)) {
      const analysis=store.result(id);
      analysis.reports.forEach((report,i)=>{
        const ids=analysis.evidence[i].indices;
        memory.observe(report,ids[0],ids.at(-1));
      });
      return {analysis,cached:true};
    }
    const before=Date.now();
    await fsp.mkdir(directory,{recursive:true});
    const measured=await engine.measureVideo({filePath,meta,startFrame,endFrame,originalFps,directory,signal:job.signal,
      onProgress:(done,total)=>job.update("Измеряем изменения и движение",done,total)});
    mustStop(job);
    const start=meta.times[startFrame], stop=meta.times[endFrame+1] ?? meta.duration;
    const frames=new Map(measured.frames.map(f=>[f.index,{...f,exposure:(meta.times[f.index+1] ?? meta.duration)-f.time}]));
    const {summary}=measured;
    const sheets=economy && engine.compactSheets ? await engine.compactSheets({...measured,filePath,meta,directory,signal:job.signal}) || measured.sheets : measured.sheets;
    const expected=(economy && engine.compactSheets ? media.distinctFrames(measured.frames) : measured.frames).map(f=>f.index);
    if(expected.length!==frames.size)summary.omittedHolds=frames.size-expected.length;
    const analyzed=measured.frames.map(f=>f.index);
    const visual=sheets.flatMap(sheet=>sheet.indices);
    if (!visual.length || visual.length!==expected.length || visual.some((index,i)=>expected[i]!==index))
      throw new MotionError("REFERENCE_COVERAGE","Не все измеренные кадры попали в последовательность просмотра.");
    const parts=[];
    const total=Math.ceil(sheets.length/3);
    const compact=compactMeta(meta);
    let overviewSent=false;
    for (let i=0;i<total;i++) {
      const group=sheets.slice(i*3,i*3+3);
      const indices=group.flatMap(sheet=>sheet.indices);
      const partFile=path.join(reportDir,"part-"+i+".json");
      const cached=readJson(partFile,null);
      const signature=digest({indices,images:group.map(s=>s.sha256),meta:compact});
      job.update("Часть "+(i+1)+" из "+total+" · кадры "+(indices[0]+1)+"–"+(indices.at(-1)+1)+" · сохранено "+i,i,total);
      if (cached?.evidence===signature) {
        parts.push(cached); memory.observe(cached.report,indices[0],indices.at(-1)); continue;
      }
      mustStop(job);
      const first=indices[0],last=indices.at(-1);
      const a=frames.get(first),b=frames.get(last);
      const local=total>1 ? intervalSummary(measured.frames.filter(f=>f.index>=first && f.index<=last),measured.tracks || []) : {};
      let part;
      try {
        let overview;
        if(!overviewSent && total>1 && engine.overview){
          const samples=sampleSequence(visual,15);
          overview=await engine.overview({filePath,meta,indices:samples,directory,signal:job.signal});
          overviewSent=true;
        }
        const transcript=overview ? (measured.audio?.words||[]).map(w=>w.word||w.text||"").join(" ").slice(0,2600) : undefined;
        mustStop(job);
        part=await analyzePart(job,{meta:compact,mode,focus,part:i+1,total,sheets:group,frames,
        overview,continuity:{...memory.recall(),transcript},
        previous:parts.at(-1)?.report,imageRoot:directory,
        measurements:partMeasurements({...summary,...local,audio:{...summary.audio,words:measured.audio?.words,peaks:measured.audio?.peaks}},first,last,a.relativeTime,b.relativeTime+b.exposure)},runtimeFactory);
      } catch(error) {
        mustStop(job);
        if(error instanceof MotionError) {
          const resume=mode==="client-style"?"Запустите ту же очередь без изменения настроек.":"Откройте тот же ролик с тем же выделением и настройками и нажмите «Продолжить разбор».";
          throw new MotionError(error.code,"Часть "+(i+1)+" из "+total+" (кадры "+(first+1)+"–"+(last+1)+"). "+error.message+
            (i?" Сохранено частей — "+i+". "+resume+" Повторный запрос к незавершённой части может расходовать лимит.":""),error.status||502);
        }
        throw error;
      }
      writeJson(partFile,part);
      memory.observe(part.report,first,last);
      parts.push(part);
      recordDiagnostic("reference_analysis","stage",{count:indices.length,durationMs:part.elapsedMs,usage:part.usage,stage:"media",frames:indices.length,images:group.length+(part.overview?1:0),threadDigest:part.threadDigest,sameThread:job.session.turns>1});
    }
    mustStop(job);
    const unique=new Map();
    for (const p of parts.flatMap(part=>part.principles)) {
      const key=digest([id,p.category,p.rule.trim().toLowerCase()]);
      if (!unique.has(key)) unique.set(key,{...p,id:key});
    }
    const header={id,name,startFrame,endFrame,createdAt:new Date().toISOString()};
    const result={...header,schemaVersion:1,analystVersion,model:EDITING_MODEL,videoId,rangeId,meta:compact,mode,focus,originalFps,economy,start,stop,
      frameCount:analyzed.length,visualCount:visual.length,processedIndices:analyzed,visualIndices:visual,
      reports:parts.map(p=>p.report),principles:[...unique.values()],measurements:summary,
      evidence:parts.map(({indices,images,usage,elapsedMs,threadDigest,overview})=>({indices,images,usage,elapsedMs,threadDigest,overview})),elapsedMs:Date.now()-before};
    writeJson(path.join(reportDir,"timeline.json"),{frames:measured.frames,tracks:measured.tracks,palette:measured.palette,audio:measured.audio,
      sheets:sheets.map(({path:file,...sheet})=>({...sheet,file:path.relative(directory,file)}))});
    writeJson(reportFile,result);
    writeJson(path.join(reportDir,"summary.json"),header);
    return {analysis:store.result(id),cached:false};
  }

  async function dispose(item) {
    clearTimeout(item.timer);
    tickets.delete(item.ticket);
    // These are the only filenames created by this operation. Never follow
    // a directory replaced by a junction or touch an editor's media.
    for (const folder of [item.directory,path.join(item.directory,"original")]) {
      const info=await fsp.lstat(folder).catch(()=>null);
      if (!info) continue;
      if (info.isSymbolicLink() || !info.isDirectory()) return;
      const files=item.times.map((_,i)=>"frame-"+(i+1)+".png").concat("review-sheet.png");
      await Promise.all(files.map(name=>fsp.unlink(path.join(folder,name)).catch(()=>{})));
    }
    await fsp.rmdir(path.join(item.directory,"original")).catch(()=>{});
    await fsp.rmdir(item.directory).catch(()=>{});
  }
  async function discard({ticket}) {
    const item=tickets.get(ticket);
    if (item && !item.busy) await dispose(item);
    return {};
  }
  async function reconstruct({id,refine=false},job) {
    const result=store.result(id);
    if (typeof refine!=="boolean") invalid("Неверный режим реконструкции.");
    if ([...tickets.values()].some(entry=>entry.id===id))
      throw new MotionError("REFERENCE_BUSY","Сначала завершите сравнение этой реконструкции.",409);
    const {meta}=await source(result.videoId);
    const {width,height}=meta;
    const length=result.stop-result.start;
    if (length<0.05 || length>120 || width<4 || height<4 || width>30000 || height>30000)
      invalid("Для реконструкции выберите от 0,05 до 120 секунд и поддерживаемое разрешение AE.");
    const frameRate=Math.max(1,Math.min(99,meta.vfr?30:meta.fps));
    const duration=Math.max(1,Math.round(length*frameRate))/frameRate;
    if (duration<0.05 || duration>120) invalid("Уточните границы фрагмента для сетки кадров AE.");
    const record=path.join(root,"reconstructions",id,EDITING_MODEL);
    const savedPlan=path.join(record,"plan.json");
    const originalPlan=readJson(savedPlan,null);
    const refinedPlan=path.join(record,"refined-plan.json");
    let plan=readJson(refinedPlan,null) || originalPlan;
    if (refine && (!originalPlan || plan.refined || !result.comparison?.suggestedEdit?.trim()))
      invalid("Уточнение доступно один раз после сравнения исходной реконструкции.");
    const measurementDir=path.join(cache,"measurements",result.rangeId);
    const timeline=readJson(path.join(store.directory(id),"timeline.json"),null);
    if (!plan || refine) {
      job.update(refine?"Codex уточняет реконструкцию по результату сравнения":"Codex восстанавливает нативные слои и ключи");
      const selected=sampleSequence(timeline.sheets,3);
      const images=selected.map(s=>({path:path.join(measurementDir,s.file),sha256:s.sha256}));
      const description=JSON.stringify({
        layout:selected.map(s=>({columns:s.columns,seconds:s.relativeTimes})),
        focus:result.focus,observations:sampleSequence(result.reports,5),
        measurements:result.measurements,
        ...(refine?{revision:{previous:originalPlan.scene,observations:result.comparison.observations,
          suggestedEdit:result.comparison.suggestedEdit,metrics:result.comparison.frames.map(({time,similarity,centerErrorPx})=>
            ({time,similarity,centerErrorPx}))}}:{})
      });
      plan=await planReconstruction(job,{images,tracks:timeline.tracks,frames:timeline.frames,imageRoot:measurementDir,width,height,frameRate,duration,description,refine},runtimeFactory);
      mustStop(job);
      plan.refined=refine;
    }
    const keyFrames=require("./reference-events").checkpoints(timeline.frames,result.measurements);
    const times=keyFrames.map(f=>Math.max(0,Math.min(duration-1/frameRate,Math.round(f.relativeTime*frameRate)/frameRate)));
    const ticket=crypto.randomUUID(),directory=path.join(tempDirectory,"ai-broll-motion-"+ticket);
    await fsp.mkdir(directory,{mode:0o700});
    const item={ticket,directory,times,id,scene:plan.scene,keyFrames,plan,planFile:plan.refined?refinedPlan:savedPlan};
    item.timer=setTimeout(()=>{void dispose(item).catch(()=>{});},10*60_000);
    item.timer.unref();
    tickets.set(ticket,item);
    return {ticket,directory,times,width,height,frameRate,scene:plan.scene,fits:plan.fits,elapsedMs:plan.elapsedMs,usage:plan.usage};
  }
  async function compare({id,ticket,compId,audit},job) {
    const item=tickets.get(ticket);
    if (!item || item.busy || item.id!==id || !Number.isSafeInteger(compId) || compId<=0)
      invalid("Этот запрос сравнения уже завершён или относится к другому фрагменту.");
    item.busy=true;
    clearTimeout(item.timer);
    try {
      const native=auditInput(audit,item.scene);
      // A proposal that failed AE's native readback must never poison the cache.
      if (!fs.existsSync(item.planFile)) writeJson(item.planFile,item.plan);
      const result=store.result(id);
      const {filePath,meta}=await source(result.videoId);
      const originalDir=path.join(item.directory,"original");
      await fsp.mkdir(originalDir);
      const frames=[],metrics=[];
      for (const [i,entry] of item.keyFrames.entries()) {
        job.update("Сопоставляем кадры с оригиналом",i,item.times.length);
        mustStop(job);
        const filename="frame-"+(i+1)+".png";
        const [original,reconstruction]=await Promise.all([
          engine.framePng(filePath,meta,entry.index,{signal:job.signal}),renderedFrame(item.directory,i+1,job.signal)
        ]);
        await fsp.writeFile(path.join(originalDir,filename),original,{flag:"wx"});
        const measured=await engine.comparePngs(original,reconstruction,{signal:job.signal});
        const {original:sourceRegion,reconstruction:renderRegion,...scores}=measured;
        const [a,b]=await Promise.all([thumbnail(original,job.signal),thumbnail(reconstruction,job.signal)]);
        const pair={index:entry.index,time:entry.relativeTime,aeTime:item.times[i],...scores,sourceRegion,renderRegion};
        if (sourceRegion && renderRegion) {
          pair.centerErrorPx=Math.round(Math.hypot((sourceRegion.center[0]-renderRegion.center[0])*meta.width,
            (sourceRegion.center[1]-renderRegion.center[1])*meta.height)*10)/10;
        }
        metrics.push(pair);
        frames.push({...pair,original:a,reconstruction:b});
      }
      const score=metrics.reduce((sum,f)=>sum+f.similarity,0)/frames.length;
      const comparison={compId,score,frames,native,fits:item.plan.fits||[],refined:!!item.plan.refined,createdAt:new Date().toISOString(),
        summary:"Кадры сопоставлены программно.",observations:[]};
      const saved=path.join(store.directory(id),"comparison.json");
      if (comparison.refined && result.comparison && !result.comparison.refined)
        writeJson(path.join(store.directory(id),"original-comparison.json"),result.comparison);
      writeJson(saved,comparison);
      job.update("Codex сравнивает оригинал и реконструкцию");
      const sheets=await Promise.all([originalDir,item.directory].map(folder=>makeSheet(folder,item.times,"extended",job.signal)));
      const images=sheets.map(s=>s.image);
      const key=digest([analystVersion,EDITING_MODEL,images.map(image=>image.sha256),native,metrics,result.focus,result.reports[0].summary]);
      const comparisonFile=path.join(root,"reconstructions",id,key+".json");
      let answer=readJson(comparisonFile,null);
      if (!answer) {
        answer=await reviewReconstruction(job,{images,imageRoot:item.directory,evidence:{
          metrics,native,columns:sheets[0].metrics.columns,reference:result.reports[0].summary,
          movement:result.measurements.motion?.slice(0,3)
        }},runtimeFactory);
        writeJson(comparisonFile,answer);
      }
      Object.assign(comparison,answer.value,{usage:answer.usage,elapsedMs:answer.elapsedMs,images:answer.images});
      writeJson(saved,comparison);
      return {comparison};
    } finally { await dispose(item); }
  }
  return {open:handle(open),proxy:handle(proxy),frame,checkpoint,analyze:handle(analyze),analyzeStyle:handle(analyzeStyle),progress,cancel,get,list:store.list,
    decision:store.decide,export:store.exportPack,import:store.importPack,serve,
    reconstruct:handle(reconstruct),compare:handle(compare),discard};
}
module.exports={createReferenceService};
