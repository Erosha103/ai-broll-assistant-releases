"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { MotionError } = require("./motion-contract");
const { runProcess } = require("./broll-crop-preview");
const { inspectPng } = require("./codex-images");
const { inspectFrame, summarize } = require("./reference-vision");

const ffmpeg = process.env.AIBROLL_FFMPEG || "ffmpeg";
const ffprobe = process.env.AIBROLL_FFPROBE || "ffprobe";
const formats = ["-protocol_whitelist","file,pipe","-format_whitelist","mov,avi,matroska,webm,asf,mpeg,mpegts,flv,mxf,ogg"];
const quiet = ["-hide_banner","-nostdin","-loglevel","error"];
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const error = message => new MotionError("REFERENCE_MEDIA",message,422);
const seconds = value => Number(value.toFixed(8));
const MAX_SHEET = 24;

function ratio(value) {
  const [a,b] = String(value).split(/[:/]/).map(Number);
  return a > 0 && b > 0 ? a / b : 0;
}

async function fingerprint(filePath) {
  if (!path.isAbsolute(filePath) || !/\.(mp4|mov|m4v|avi|mkv|webm|wmv|mpg|mpeg|mxf|m2ts|mts|ts|ogv|flv)$/i.test(filePath))
    throw error("Выберите видеофайл на диске.");
  const info = await fs.lstat(filePath).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || !info.size) throw error("Исходный видеофайл недоступен.");
  return digest(JSON.stringify([filePath,info.size,info.mtimeMs,info.dev,info.ino]));
}

async function assertSource(filePath,meta) {
  if (await fingerprint(filePath) !== meta.fingerprint) throw error("Исходное видео изменилось. Откройте его заново.");
}

async function probeVideo(filePath,{signal}={}) {
  const stamp = await fingerprint(filePath);
  const details = await runProcess(ffprobe,["-v","error",...formats,"-show_entries",
    "stream=index,codec_type,width,height,codec_name,avg_frame_rate,r_frame_rate,time_base,start_time,duration,sample_aspect_ratio,color_space,color_transfer:stream_disposition=attached_pic:stream_side_data=rotation:format=start_time",
    "-of","json",filePath],{signal,timeoutMs:20000,maxStdoutBytes:256*1024});
  if (details.code !== 0) throw error("FFprobe не смог прочитать формат видео.");
  const probe = JSON.parse(details.stdout);
  const video = probe.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = probe.streams?.find(s => s.codec_type === "audio");
  const base = ratio(video?.time_base);
  if (!video || !base || !video.width || !video.height || video.width * video.height > 64*1024*1024)
    throw error("Здесь нужен видеопоток с корректными размерами и метками времени.");
  const frames = await runProcess(ffprobe,["-v","error",...formats,"-select_streams",String(video.index),
    "-show_entries","frame=best_effort_timestamp,duration,pkt_duration","-of","compact=p=0:nk=0",filePath],
    {signal,timeoutMs:600000,maxStdoutBytes:96*1024*1024});
  if (frames.code !== 0) throw error("Не удалось извлечь временные метки кадров.");
  const times = [];
  let first, lastDuration = 0, repeatedPts = false;
  for (const line of frames.stdout.toString("utf8").split(/\r?\n/)) {
    if (!line.startsWith("best_effort_timestamp=")) continue;
    const pts = Number(line.split("|",1)[0].split("=")[1]);
    if (!Number.isSafeInteger(pts)) throw error("У кадра отсутствует точная метка времени.");
    if (first === undefined) first = pts;
    const t = seconds((pts-first)*base);
    if (t < times.at(-1)) throw error("Видеопоток содержит нарушенную последовательность временных меток.");
    if (t === times.at(-1)) repeatedPts = true;
    times.push(t);
    lastDuration = Number(line.match(/(?:^|\|)(?:pkt_)?duration=(\d+)/)?.[1] || 0) * base;
  }
  if (!times.length) throw error("FFprobe не нашёл кадров для анализа.");
  const nominal = ratio(video.avg_frame_rate) || ratio(video.r_frame_rate);
  if (!lastDuration) lastDuration = Number(video.duration) - times.at(-1);
  if (!(lastDuration > 0)) lastDuration = times.at(-1) - times.at(-2) || 1 / nominal;
  let duration = seconds(times.at(-1) + lastDuration);
  if (!Number.isFinite(duration) || duration <= 0) throw error("Неизвестна длительность последнего кадра.");
  const step = duration / times.length;
  const tolerance = Math.max(0.00002, base * 1.04);
  const vfr = times.some((t,i) => i && Math.abs(t - times[i-1] - step) > tolerance);
  // WebM rounds timestamps to individual millisecond ticks. Recover its
  // declared CFR only when the whole observed sequence agrees to one tick.
  if (!vfr && nominal && Math.abs(duration - times.length / nominal) <= tolerance &&
      times.every((t,i) => Math.abs(t - i/nominal) <= tolerance)) duration = seconds(times.length / nominal);
  const fps = times.length / duration;
  const hasFasterFrames = fps > 30.01 || times.some((t,i) => i && t-times[i-1] < 1/30 - tolerance);
  const angle = Number(video.side_data_list?.find(s => s.rotation != null)?.rotation || 0);
  const rotated = Math.abs(angle % 180) === 90;
  const width = rotated ? video.height : video.width;
  const height = rotated ? video.width : video.height;
  const meta = {width,height, fps:seconds(fps),duration, frameCount:times.length,times, vfr,hasFasterFrames,
    hasAudio:!!audio,codec:video.codec_name,videoIndex:video.index,startPtsSeconds:first*base,streamStart:Number(video.start_time)||0,
    formatStart:Number(probe.format?.start_time)||0,audioStart:Number(audio?.start_time)||0, timeBase:base,repeatedPts,
    rotation:angle, sampleAspect:video.sample_aspect_ratio, colorSpace:video.color_space, colorTransfer:video.color_transfer, fingerprint:stamp};
  await assertSource(filePath,meta);
  return meta;
}

function selectFrames(meta,startFrame,endFrame,originalFps=false) {
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame < 0 ||
      endFrame < startFrame || endFrame >= meta.times.length) throw error("Границы фрагмента выходят за пределы видео.");
  const indices = [];
  const rounding = Math.min(0.0011,meta.timeBase || 0);
  let previous = -1;
  for (let i = startFrame; i <= endFrame; i++) {
    const bin = Math.floor((meta.times[i]-meta.times[startFrame]+rounding)*30+1e-6);
    if (originalFps || !meta.hasFasterFrames || bin !== previous) indices.push(i);
    previous = bin;
  }
  if (indices.at(-1) !== endFrame) {
    if (indices.length > 1) indices.pop();
    indices.push(endFrame);
  }
  return indices;
}

function scaled(meta, maxSide) {
  const factor = maxSide ? Math.min(1, maxSide / Math.max(meta.width,meta.height)) : 1;
  return {width:Math.max(1,Math.round(meta.width*factor)),height:Math.max(1,Math.round(meta.height*factor))};
}

// Seek on the input for speed, then select the actual indexed PTS. For files
// with repeated PTS or demuxer-specific time-base changes use decoder ordinals.
async function decode(filePath,meta,indices,size,signal,ordinal = false) {
  const {width,height} = size, bytes = width*height*3*indices.length;
  const useIndex = ordinal || meta.repeatedPts;
  const seek = Math.max(0,meta.times[indices[0]] + meta.startPtsSeconds - meta.formatStart - 0.05);
  const selection = indices.map(i => useIndex ? "eq(n\\,"+i+")" :
    "eq(pts\\,"+Math.round((meta.times[i]+meta.startPtsSeconds)/meta.timeBase)+")").join("+");
  const args = [...quiet,...formats, ...(useIndex ? [] : ["-copyts","-ss",seek.toFixed(7)]),
    "-i",filePath,"-map","0:"+meta.videoIndex,"-an","-sn","-dn","-vf",
    "select="+selection+",scale="+width+":"+height+":flags=area,setsar=1,format=rgb24",
    "-frames:v",String(indices.length),"-fps_mode","passthrough","-threads","1","-f","rawvideo","pipe:1"];
  const result = await runProcess(ffmpeg,args,{signal,timeoutMs:180000,maxStdoutBytes:bytes});
  if (result.code === 0 && result.stdout.length === bytes) return result.stdout;
  if (!useIndex) return decode(filePath,meta,indices,size,signal,true);
  throw error("FFmpeg не подтвердил получение всех выбранных исходных кадров.");
}

async function encodeSheet(rgb,size,count,columns,signal) {
  const rows = Math.ceil(count/columns);
  const tile = count > 1 ? ["-vf","tile="+columns+"x"+rows+":nb_frames="+count+":padding=2:color=gray"] : [];
  const result = await runProcess(ffmpeg,[...quiet,"-f","rawvideo","-pix_fmt","rgb24","-s",size.width+"x"+size.height,
    "-i","pipe:0",...tile,"-frames:v","1","-pix_fmt","rgb24","-threads","1","-c:v","png","-f","image2pipe","pipe:1"],
    {signal,input:rgb,timeoutMs:30000,maxStdoutBytes:Math.max(1024*1024, rgb.length*2+65536)});
  if (result.code || result.stdout.toString("ascii",1,4)!=="PNG") throw error("Не удалось подготовить PNG выбранного кадра.");
  return result.stdout;
}

async function framePng(filePath,meta,index,{maxSide=0,signal}={}) {
  selectFrames(meta,index,index);
  await assertSource(filePath,meta);
  const size = scaled(meta,maxSide);
  const rgb = await decode(filePath,meta,[index],size,signal);
  return encodeSheet(rgb,size,1,1,signal);
}

async function thumbnails(filePath,meta,{signal}={}) {
  await assertSource(filePath,meta);
  const count = Math.min(meta.frameCount,10), size = scaled(meta,112);
  const indices = Array.from({length:count},(_,i) => Math.round((meta.frameCount-1)*i/Math.max(1,count-1)));
  const result = [];
  const stride = size.width * size.height * 3;
  const all = meta.duration < 30 ? await decode(filePath,meta,indices,size,signal) : null;
  for (const [i,index] of indices.entries()) {
    const rgb = all ? all.subarray(i*stride,(i+1)*stride) : await decode(filePath,meta,[index],size,signal);
    const png = await encodeSheet(rgb,size,1,1,signal);
    result.push({index,time:meta.times[index],dataUrl:"data:image/png;base64,"+png.toString("base64")});
  }
  return result;
}

async function safeDirectory(directory) {
  if (!path.isAbsolute(directory)) throw error("Некорректная папка референса.");
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw error("Папка референса недоступна.");
}

async function createPreview(filePath,meta,{directory,signal}) {
  await assertSource(filePath,meta);
  await safeDirectory(directory);
  const file = path.join(directory,"preview-"+meta.fingerprint.slice(0,24)+".webm");
  const ready = await fs.lstat(file).catch(()=>null);
  if (ready?.isFile() && ready.size && !ready.isSymbolicLink()) return file;
  const temp = path.join(directory,crypto.randomUUID()+".webm");
  try {
    const size = scaled(meta,960);
    const filter = "scale="+Math.max(2,size.width & ~1)+":"+Math.max(2,size.height & ~1)+":flags=area,setsar=1";
    const result = await runProcess(ffmpeg,[...quiet,...formats,"-i",filePath,"-map","0:"+meta.videoIndex,"-map","0:a:0?",
      "-vf",filter,"-fps_mode","passthrough","-c:v","libvpx-vp9","-pix_fmt","yuv420p","-deadline","realtime",
      "-cpu-used","8","-row-mt","1","-threads","4","-crf","33","-b:v","0","-c:a","libopus","-ac","2",
      "-b:a","80k","-f","webm","-n",temp],{signal,timeoutMs:900000,maxStdoutBytes:1024});
    if (result.code || !(await fs.stat(temp)).size) throw error("FFmpeg не смог подготовить видеопредпросмотр.");
    await assertSource(filePath,meta);
    await fs.rename(temp,file);
    return file;
  } finally { await fs.unlink(temp).catch(()=>{}); }
}

async function writeAtomic(file,content) {
  const temp = path.join(path.dirname(file),crypto.randomUUID()+".tmp");
  try {
    await fs.writeFile(temp,content,{flag:"wx",mode:0o600});
    await fs.rename(temp,file);
  } finally { await fs.unlink(temp).catch(()=>{}); }
}

async function cachedJson(file,maxSize) {
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxSize) return JSON.parse(await fs.readFile(file,"utf8"));
  } catch (_) { /* Missing or incomplete checkpoints are regenerated. */ }
  return null;
}

// The timing of energy bursts is observable. Their source (music, speech or
// SFX) cannot be inferred from amplitude alone. Speech, when present, gets
// independent timestamps from the same local model used by the speech panel.
function audioEnvelope(pcm) {
  const envelope = [], peaks = [];
  const samplesPerWindow = 160; // 10 ms at 16 kHz.
  for (let offset = 0; offset < pcm.length; offset += samplesPerWindow*2) {
    const count = Math.min(samplesPerWindow, Math.floor((pcm.length-offset)/2));
    let power = 0;
    for (let i = 0; i < count; i++) power += (pcm.readInt16LE(offset+i*2) / 32768)**2;
    envelope.push(Math.max(-96,Math.round(10*Math.log10(power / count || 1e-10))));
  }
  let last = -10;
  for (const [i,level] of envelope.entries()) {
    const prior = envelope.slice(Math.max(0,i-7),i);
    const average = prior.length ? prior.reduce((a,b)=>a+b,0) / prior.length : -96;
    if (i-last >= 9 && level >= -45 && level > average + 9) {
      peaks.push({time:i/100,levelDb:level,attackDb:Math.round(level-average)});
      last = i;
    }
  }
  return {peaks,windowMs:10,envelopeDb:envelope};
}

async function analyzeAudio(filePath,meta,start,duration,directory,key,signal) {
  const python = process.env.AIBROLL_PYTHON || path.join(__dirname,".venv","Scripts","python.exe");
  const installed = await fs.stat(path.join(__dirname,".local","models","whisper-turbo","model.bin")).catch(()=>null);
  const speechAvailable = !!installed?.size && !!(await fs.stat(python).catch(()=>null))?.isFile();
  const cache = path.join(directory,key+"-audio-"+(speechAvailable ? "speech" : "level")+".json");
  const saved = await cachedJson(cache,4*1024*1024);
  if (saved?.present) return saved;
  const offset = Math.max(0,start + meta.startPtsSeconds - meta.formatStart);
  const result = await runProcess(ffmpeg,[...quiet,...formats,"-ss",offset.toFixed(7),"-i",filePath,"-t",duration.toFixed(7),
    "-map","0:a:0","-vn","-sn","-dn","-ac","1","-ar","16000","-af","aresample=async=1:first_pts=0",
    "-c:a","pcm_s16le","-bitexact","-f","wav","pipe:1"],
    {signal,timeoutMs:90000,maxStdoutBytes:Math.ceil(duration*32000)+16384});
  const marker = result.stdout.indexOf("data",36,"ascii");
  if (result.code || marker < 0 || result.stdout.length <= marker + 8)
    return {present:true,speech:"audio-unavailable",words:[],peaks:[]};
  const measured = audioEnvelope(result.stdout.subarray(marker+8));
  const audio = {present:true,...measured,speech:"local-model-unavailable",words:[]};
  if (measured.envelopeDb.filter(level => level > -55).length < 30) audio.speech = "insufficient-audible-signal";
  else if (speechAvailable) {
    const wav = path.join(directory,crypto.randomUUID()+".wav");
    try {
      await fs.writeFile(wav,result.stdout,{flag:"wx",mode:0o600});
      const transcript = await runProcess(python,["-B",path.join(__dirname,"speech","reference.py"),wav,String(duration)],
        {signal,timeoutMs:360000,maxStdoutBytes:2*1024*1024});
      if (transcript.code) audio.speech = "recognition-unavailable";
      else Object.assign(audio,JSON.parse(transcript.stdout));
    } catch (_) {
      signal?.throwIfAborted();
      audio.speech = "recognition-unavailable";
    } finally { await fs.unlink(wav).catch(()=>{}); }
  }
  if (audio.speech !== "recognition-unavailable") await writeAtomic(cache,JSON.stringify(audio));
  return audio;
}

function distinctFrames(frames){
  // Remove only interior duplicates of a contiguous hold. Never skip a single-frame change.
  return frames.filter((f,i)=>!f.digest||frames[i-1]?.digest!==f.digest||frames[i+1]?.digest!==f.digest);
}
async function compactSheets({filePath,meta,directory,frames,summary,signal}){
  const keep=distinctFrames(frames);
  if(keep.length===frames.length)return null;
  const [width,height]=summary.analysisSize,size={width,height},out=[];
  for(let offset=0;offset<keep.length;offset+=MAX_SHEET){
    signal?.throwIfAborted();
    const group=keep.slice(offset,offset+MAX_SHEET),indices=group.map(f=>f.index);
    const columns=Math.min(group.length,width>height?4:6);
    const token=digest(JSON.stringify([size,indices,group.map(f=>f.digest)])).slice(0,28);
    const file=path.join(directory,"hold-"+token+".png");
    const raw=await decode(filePath,meta,indices,size,signal);
    const stride=width*height*3;
    if(group.some((f,j)=>digest(raw.subarray(j*stride,(j+1)*stride)).slice(0,24)!==f.digest))
      throw error("При сокращении повторов изменились кадры. Повторите полный анализ.");
    const png=await encodeSheet(raw,size,group.length,columns,signal);
    inspectPng(png);
    await writeAtomic(file,png);
    out.push({path:file,columns,indices,times:group.map(f=>f.time),relativeTimes:group.map(f=>f.relativeTime),
      tileWidth:width,tileHeight:height,sha256:digest(png)});
  }
  await assertSource(filePath,meta);
  return out;
}

// Context sheet is separate from evidence: only sample frames in the selected range.
async function overview({filePath,meta,indices,directory,signal}) {
  await assertSource(filePath,meta);
  const size=scaled(meta,192),columns=5;
  const rgb=await decode(filePath,meta,indices,size,signal);
  const png=await encodeSheet(rgb,size,indices.length,columns,signal);
  await assertSource(filePath,meta);
  const sha256=digest(png),file=path.join(directory,"overview-"+sha256.slice(0,24)+".png");
  await writeAtomic(file,png);
  return {path:file,sha256,columns,indices};
}

async function measureVideo({filePath,meta,startFrame,endFrame,originalFps=false,directory,signal,onProgress}) {
  await assertSource(filePath,meta);
  await safeDirectory(directory);
  const indices = selectFrames(meta,startFrame,endFrame,originalFps);
  const start = meta.times[startFrame], duration = seconds((meta.times[endFrame+1] ?? meta.duration)-start);
  const size = scaled(meta,384), stride = size.width * size.height * 3;
  const key = digest(JSON.stringify([5,meta.fingerprint,startFrame,endFrame,originalFps])).slice(0,24);
  const sheets = [], frames = [];
  let cachedFrames = 0, previous = null;
  for (let offset = 0; offset < indices.length; offset+=MAX_SHEET) {
    signal?.throwIfAborted();
    const part = indices.slice(offset,offset+MAX_SHEET);
    const stem = path.join(directory,key+"-"+offset);
    const file = stem+".png", checkpoint = stem+".json";
    const columns = Math.min(part.length, size.width > size.height ? 4 : 6);
    const sheet = {path:file,columns,indices:part,times:part.map(i=>meta.times[i]),relativeTimes:part.map(i=>seconds(meta.times[i]-start)),
      tileWidth:size.width,tileHeight:size.height};
    const saved = await cachedJson(checkpoint,2*1024*1024);
    const stat = saved && await fs.lstat(file).catch(()=>null);
    const valid = stat?.isFile() && !stat.isSymbolicLink() && stat.size <= 16*1024*1024 &&
      saved.frames?.length===part.length && saved.frames.every((f,i)=>f.index===part[i]) &&
      digest(await fs.readFile(file)) === saved.sha256;
    if (valid) {
      sheet.sha256 = saved.sha256;
      frames.push(...saved.frames);
      previous = null;
      cachedFrames += part.length;
    } else {
      // A resumed chunk needs only the previous source frame to recover its first delta.
      const boundary = offset > 0 && !previous;
      const input = boundary ? [indices[offset-1], ...part] : part;
      const raw = await decode(filePath,meta,input,size,signal);
      if (boundary) previous = raw.subarray(0,stride);
      const pixels = boundary ? raw.subarray(stride) : raw;
      const rows = [];
      for (const [cell,index] of part.entries()) {
        const current = pixels.subarray(cell*stride,(cell+1)*stride);
        const measurements = inspectFrame(current,previous,size,meta);
        rows.push({index,time:meta.times[index],relativeTime:sheet.relativeTimes[cell],sheet:sheets.length,cell,...measurements});
        previous = current;
      }
      const png = await encodeSheet(pixels,size,part.length,columns,signal);
      inspectPng(png);
      sheet.sha256 = digest(png);
      await writeAtomic(file,png);
      await writeAtomic(checkpoint,JSON.stringify({frames:rows,sha256:sheet.sha256}));
      frames.push(...rows);
    }
    sheets.push(sheet);
    await onProgress?.(frames.length,indices.length);
  }
  signal?.throwIfAborted();
  const {palette,tracks,motion,cuts,events,shadows} = summarize(frames,meta);
  const audio = meta.hasAudio ? await analyzeAudio(filePath,meta,start,duration,directory,key,signal) : {present:false};
  await assertSource(filePath,meta);
  const summary = {method:"Decoded RGB regions, center x/y and size in display px, speed px/s. Sample columns: original index, cx, cy, width, height, contrast vs border (0..255, not opacity). Region IDs, cuts and curve fits are estimates.",
    processedFrames:frames.length,sourceFrames:endFrame-startFrame+1,firstFrame:startFrame,lastFrame:endFrame,start,duration,
    analysisSize:[size.width,size.height],transitions:require("./reference-events").transitions(frames).slice(0,48),palette,cuts:cuts.slice(0,24),motion,events,shadows,
    audio:{present:audio.present,peaks:audio.peaks?.slice(0,24),speech:audio.speech,words:audio.words?.slice(0,90)}};
  return {frames,tracks,palette,audio,sheets,summary,cached:cachedFrames===frames.length,cachedFrames};
}

async function frameRgb(png,signal) {
  if (!Buffer.isBuffer(png) || png.length < 32 || png.length > 64*1024*1024 || png.toString("ascii",1,4)!=="PNG" ||
      png.readUInt32BE(16)*png.readUInt32BE(20)>64*1024*1024) throw error("Нужен PNG исходного или восстановленного кадра.");
  const size = {width:192,height:192};
  const result = await runProcess(ffmpeg,[...quiet,"-f","image2pipe","-c:v","png","-i","pipe:0",
    "-vf","scale=192:192:flags=area,format=rgb24","-frames:v","1","-threads","1","-f","rawvideo","pipe:1"],
    {signal,input:png,timeoutMs:30000,maxStdoutBytes:192*192*3});
  if (result.code || result.stdout.length!==192*192*3) throw error("Не удалось сопоставить кадры.");
  const {regions,borderShare} = inspectFrame(result.stdout,null,size,size);
  const main = regions[0];
  // Similar-sized nodes can change rank because of one antialiased pixel.
  // Their largest boxes alone do not establish object identity across images.
  const ambiguous = !!regions[1] && regions[1].areaShare >= 0.85 * main.areaShare;
  let subject = null;
  if (main && !ambiguous && borderShare >= 0.3) {
    const [x,y,w,h] = main.normalized;
    subject = {center:[x+w/2,y+h/2],bounds:main.normalized,hex:main.hex};
  }
  return {rgb:result.stdout,subject,ambiguous};
}

async function comparePngs(originalBuffer,reconstructionBuffer,{signal}={}) {
  const [a,b] = await Promise.all([frameRgb(originalBuffer,signal),frameRgb(reconstructionBuffer,signal)]);
  let sum = 0;
  for (let i = 0; i < a.rgb.length; i++) sum += Math.abs(a.rgb[i]-b.rgb[i]);
  // A small missing digit can disappear in a full-frame average.
  const tiles=new Float64Array(144);
  for(let i=0;i<a.rgb.length;i+=3){
    const n=i/3,slot=Math.floor(n/3072)*12+Math.floor((n%192)/16);
    for(let c=0;c<3;c++)tiles[slot]+=Math.abs(a.rgb[i+c]-b.rgb[i+c])/768;
  }
  const peak=Math.max(...tiles),tile=tiles.indexOf(peak);
  const worstTile={column:tile%12+1,row:Math.floor(tile/12)+1,mae:Number(peak.toFixed(2))};
  const mae = sum/a.rgb.length;
  let foregroundIoU = null;
  if (a.subject && b.subject) {
    const [ax,ay,aw,ah] = a.subject.bounds, [bx,by,bw,bh] = b.subject.bounds;
    const intersection = Math.max(0,Math.min(ax+aw,bx+bw)-Math.max(ax,bx)) *
      Math.max(0,Math.min(ay+ah,by+bh)-Math.max(ay,by));
    foregroundIoU = Number((intersection / (aw*ah+bw*bh-intersection)).toFixed(4));
  }
  return {worstTile,meanAbsoluteError:Number(mae.toFixed(3)),similarity:Number((1-mae/255).toFixed(5)),
    original:a.subject,reconstruction:b.subject,foregroundIoU,
    ...(a.ambiguous || b.ambiguous ? {regionAmbiguous:true} : {})};
}

module.exports = {overview,compactSheets,distinctFrames,probeVideo,selectFrames,framePng,thumbnails,measureVideo,createPreview,comparePngs};
