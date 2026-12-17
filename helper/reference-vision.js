"use strict";

// These are colour regions in the flattened image. They are never labelled as
// the actual layers, keyframes or opacity values from the original AE project.
const { createHash } = require("node:crypto");

const round = (n, places = 3) => Number(n.toFixed(places));
const hex = rgb => "#" + Buffer.from(rgb).toString("hex").toUpperCase();
const distance = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

function dominantColors(rgb, width, height) {
  const bins = new Map();
  let border = 0, bg;
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    let bucket = bins.get(key);
    if (!bucket) {
      bucket = { count: 0, sum: [0,0,0], edge: 0 };
      bins.set(key, bucket);
    }
    bucket.sum[0] += r;
    bucket.sum[1] += g;
    bucket.sum[2] += b;
    bucket.count++;
    const n = i / 3;
    if (n < width || n >= width * (height - 1) || n % width === 0 || n % width === width - 1) {
      border++;
      bucket.edge++;
      if (!bg || bucket.edge > bg.edge) bg = bucket;
    }
  }
  const average = bucket => bucket.sum.map(v => Math.round(v / bucket.count));
  const palette = [...bins.values()].sort((a, b) => b.count - a.count).slice(0, 10).map(bin => {
    const color = average(bin);
    return {rgb:color, hex:hex(color), share:round(bin.count / (width * height), 5)};
  });
  return { palette, background: average(bg), borderShare: round(bg.edge / border) };
}

// Flood fill flat connected foregrounds. Keep separate colours inside a card,
// then join adjacent letters on a common baseline into a possible label.
function regions(rgb, width, height, bg, sourceWidth, sourceHeight) {
  const area = width * height, minArea = Math.max(4, Math.ceil(area / 5000));
  const mask = new Uint8Array(area), stack = new Int32Array(area);
  const items = [];
  for (let i = 0; i < area; i++) {
    const c = i * 3;
    mask[i] = Math.max(Math.abs(rgb[c] - bg[0]), Math.abs(rgb[c+1] - bg[1]), Math.abs(rgb[c+2] - bg[2])) > 13 ? 1 : 0;
  }
  for (let seed = 0; seed < area; seed++) {
    if (!mask[seed]) continue;
    const r = rgb[seed*3], g = rgb[seed*3+1], b = rgb[seed*3+2];
    let left = width, right = 0, top = height, bottom = 0, count = 0, end = 1;
    let red = 0, green = 0, blue = 0;
    mask[seed] = 0;
    stack[0] = seed;
    function enqueue(i) {
      if (!mask[i]) return;
      if (Math.max(Math.abs(rgb[3*i]-r),Math.abs(rgb[3*i+1]-g),Math.abs(rgb[3*i+2]-b)) > 31) return;
      stack[end++] = i;
      mask[i] = 0;
    }
    while (end) {
      const i = stack[--end], x = i % width, y = Math.floor(i / width);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      red += rgb[i*3]; green += rgb[i*3+1]; blue += rgb[i*3+2];
      count++;
      if (x > 0) enqueue(i - 1);
      if (x + 1 < width) enqueue(i + 1);
      if (y > 0) enqueue(i - width);
      if (y + 1 < height) enqueue(i + width);
    }
    if (count < minArea || count > area * 0.94) continue;
    const color = [red, green, blue].map(v => Math.round(v / count));
    items.push({left, top, right:right+1, bottom:bottom+1, count, rgb:color});
  }
  const candidates = items.sort((a,b) => b.count - a.count).slice(0,64).sort((a,b) => a.left - b.left);
  const joined = [];
  for (const item of candidates) {
    const h = item.bottom - item.top;
    const group = h < height * 0.18 && item.count < area * 0.01 && joined.find(other => {
      const heightRatio = (other.bottom - other.top) / h;
      return heightRatio > 0.6 && heightRatio < 1.6 && item.left - other.right > -2 &&
        item.left - other.right <= 0.6 * h && Math.abs(other.bottom - item.bottom) < h * 0.3 &&
        distance(item.rgb, other.rgb) < 32;
    });
    if (group) {
      group.top = Math.min(group.top, item.top);
      group.right = item.right;
      group.bottom = Math.max(group.bottom, item.bottom);
      group.count += item.count;
    } else joined.push(item);
  }
  return joined.sort((a,b) => b.count - a.count).slice(0,12).map(item => {
    const normalized = [item.left / width, item.top / height,
      (item.right - item.left) / width, (item.bottom - item.top) / height];
    const [x,y,w,h] = normalized.map((v,i) => round(v * (i%2 ? sourceHeight : sourceWidth), 1));
    return {x, y, width:w, height:h, normalized:normalized.map(v => round(v,5)), rgb:item.rgb,
      hex:hex(item.rgb), areaShare:round(item.count / area,5)};
  });
}

function inspectFrame(rgb, previous, size, meta) {
  const {width,height} = size;
  const colors = dominantColors(rgb,width,height);
  let total = 0, changed = 0, luma=0, left=width, right=-1;
  for(let p=0;p<rgb.length;p+=3)luma+=rgb[p]*.2126+rgb[p+1]*.7152+rgb[p+2]*.0722;
  if (previous) {
    for (let p = 0; p < rgb.length; p+=3) {
      const delta = Math.abs(rgb[p] - previous[p]) + Math.abs(rgb[p+1] - previous[p+1]) + Math.abs(rgb[p+2] - previous[p+2]);
      total += delta;
      if (delta >= 42) changed++;
      if(delta>12){const x=p/3%width;left=Math.min(left,x);right=Math.max(right,x);}
    }
  }
  const change = round(total / (rgb.length * 255), 6);
  const changedShare = round(changed / (width * height), 5);
  const objects=regions(rgb,width,height,colors.background,meta.width,meta.height);
  const shade=colors.borderShare>.85 ? require("./reference-events").edgeShade(rgb,width,height,objects[0],colors.background) : null;
  return {
    ...colors, change, changedShare,luma:round(luma/(width*height),1),
    band:round(Math.max(0,right-left+1)/width),center:round((right+left+1)/(2*width)),
    camera:change>.004?require("./reference-events").cameraShift(previous,rgb,width,height):null,
    cutCandidate: change > 0.22 && changedShare > 0.78,
    digest: createHash("sha256").update(rgb).digest("hex").slice(0,24),
    regions:objects,...(shade?{shade}:{})
  };
}

function bestCurve(samples,only) {
  if (samples.length < 3) return {curve:"unknown", confidence:"low"};
  // Fit the principal observed change. Exclude settled holds from the fit.
  const channels = only?[only]:["cx","cy","width","height","contrast"];
  const strengths = channels.map(key => {
    const values = samples.map(s => s[key]);
    return {key, span:Math.max(...values) - Math.min(...values)};
  });
  const main = strengths.sort((a,b) => b.span - a.span)[0];
  if (main.span < 3) return {curve:"hold", confidence:"medium"};
  const key = main.key, threshold = Math.max(1, main.span * 0.012);
  let first = 0, last = samples.length - 1;
  while (first < last && Math.abs(samples[first + 1][key] - samples[0][key]) <= threshold) first++;
  while (last > first && Math.abs(samples[last - 1][key] - samples.at(-1)[key]) <= threshold) last--;
  const start = samples[first], stop = samples[last];
  const details = {axis:key, startFrame:start.index, endFrame:stop.index, start:start.time, end:stop.time};
  if (last - first < 2 || stop.time <= start.time || Math.abs(stop[key] - start[key]) < threshold)
    return {...details,curve:"complex",confidence:"low"};
  const points = samples.slice(first, last + 1).map(sample => ({
    t:(sample.time - start.time) / (stop.time - start.time), v:(sample[key] - start[key]) / (stop[key] - start[key])
  }));
  const peak = Math.max(...points.map(p=>p.v));
  if (peak > 1.045) {
    const crossings = points.filter((p,i) => i && (p.v - 1)*(points[i-1].v - 1) < 0).length;
    return {...details,curve:crossings >= 2 ? "spring-like" : "overshoot",overshoot:round(peak - 1),confidence:"medium"};
  }
  const models = {linear:t => t, easeIn:t => t*t, easeOut:t => 1 - (1-t)**2, easeInOut:t => t*t*(3-2*t)};
  const fits = Object.entries(models).map(([curve,fn]) => ({
    curve, error:round(Math.sqrt(points.reduce((sum,p)=>sum+(p.v - fn(p.t))**2,0) / points.length),4)
  }));
  const best = fits.sort((a,b) => a.error - b.error)[0];
  return {...details,curve:best.error < 0.14 ? best.curve : "complex", normalizedRmse:best.error,
    confidence:best.error < 0.07 && points.length >= 5 ? "medium" : "low"};
}

function trackRegions(frames, meta) {
  const all = [], diagonal = Math.hypot(meta.width,meta.height);
  let active = [];
  for (const frame of frames) {
    if (frame.cutCandidate) active = [];
    const pairs = [];
    const samples = frame.regions.map(r => ({
      index:frame.index,time:frame.relativeTime, cx:round(r.x+r.width/2,1),cy:round(r.y+r.height/2,1),
      width:r.width,height:r.height,rgb:r.rgb,contrast:distance(r.rgb,frame.background)
    }));
    for (const track of active) {
      const prev = track.samples.at(-1);
      for (const sample of samples) {
        const shift = Math.hypot(prev.cx-sample.cx, prev.cy-sample.cy) / diagonal;
        const scale = Math.abs(Math.log(prev.width / sample.width)) + Math.abs(Math.log(prev.height / sample.height));
        const score = shift * 2.7 + scale * 0.19 + distance(prev.rgb, sample.rgb) / 512;
        if (score < 0.8 && scale < 2.4) pairs.push({score,track,sample});
      }
    }
    const claimed = new Set(),choices=new Map();
    for(const pair of pairs){
      const old=choices.get(pair.sample);
      if(old!==undefined && Math.abs(pair.score-old)<0.04)pair.sample.ambiguous=true;
      choices.set(pair.sample,Math.min(old??Infinity,pair.score));
    }
    for (const {track,sample} of pairs.sort((a,b) => a.score - b.score)) {
      if (claimed.has(track) || sample.id) continue;
      const prev = track.samples.at(-1), dt = sample.time - prev.time;
      if (dt > 0) {
        sample.speed = round(Math.hypot(prev.cx-sample.cx,prev.cy-sample.cy) / dt,1);
        if (prev.speed !== undefined) sample.acceleration = round((sample.speed - prev.speed) / dt,1);
      }
      claimed.add(track);
      sample.id = track.id;
      track.samples.push(sample);
    }
    active = active.filter(t => claimed.has(t) || frame.relativeTime - t.samples.at(-1).time < 0.085);
    samples.forEach((sample, i) => {
      if (!sample.id) {
        sample.id = "r" + (all.length + 1);
        const track = {id:sample.id,samples:[sample]};
        all.push(track); active.push(track);
      }
      frame.regions[i].id = sample.id;
    });
  }
  return all.filter(t => t.samples.length > 1 || frames.length === 1).map(t => {
    const first = t.samples[0], last = t.samples.at(-1);
    const peak = t.samples.reduce((a,b) => (a.speed || 0) >= (b.speed || 0) ? a : b);
    const area = t.samples.reduce((sum,s) => sum + s.width*s.height,0);
    return {id:t.id,startFrame:first.index,endFrame:last.index, start:first.time, end:last.time,
      peakSpeed:peak.speed ?? 0,peakTime:peak.time, fit:bestCurve(t.samples),area,samples:t.samples};
  }).sort((a,b) => b.area - a.area);
}

function summarize(frames, meta) {
  const colors = new Map(), previous = new Map();
  for (const f of frames) {
    if (previous.has(f.digest)) f.repeatOf = previous.get(f.digest);
    else previous.set(f.digest, f.index);
    for (const c of f.palette) {
      const k = c.rgb.map(v => v >> 4).join(",");
      const entry = colors.get(k) || {...c,share:0};
      entry.share += c.share / frames.length;
      colors.set(k,entry);
    }
  }
  const palette = [...colors.values()].sort((a,b) => b.share - a.share).slice(0,12)
    .map(c => ({...c,share:round(c.share,5)}));
  const tracks = trackRegions(frames,meta);
  return {palette, tracks, ...motionSummary(frames,tracks)};
}

// Slice the original tracks before ranking. Late portions have their own
// salient objects and cuts, while region identities span all sheets.
function motionSummary(frames,tracks) {
  const motion = tracks.slice(0,7).map(track => {
    const {samples,area,fit,...info} = track;
    const count = Math.min(8,samples.length);
    const points = Array.from({length:count}, (_,i) => samples[Math.round(i*(samples.length-1)/Math.max(1,count-1))]);
    const axes={};
    let turn,score=0;
    for(const axis of ["cx","cy","width","height","contrast"]){
      const c=bestCurve(samples,axis);
      if(!c.axis)continue;
      axes[axis]={curve:c.curve,from:c.start,to:c.end,rmse:c.normalizedRmse};
      let lastChange=0;
      for(let i=1;i<samples.length-1;i++){
        const v=samples[i][axis],a=samples[lastChange][axis]-v,b=samples[i+1][axis]-v;
        if(b!==0)lastChange=i;
        if(a*b>score){score=a*b;turn=samples[i].index;}
      }
    }
    const uncertain=samples.some(s=>s.ambiguous);
    return {...info,axes,turn,ambiguous:uncertain,curve:fit.curve,confidence:uncertain?"low":fit.confidence,motionStart:fit.startFrame,motionEnd:fit.endFrame,
      color:hex(samples.at(-1).rgb),samples:points.map(p=>[p.index,p.cx,p.cy,p.width,p.height,p.contrast])};
  });
  const events = frames.filter(f => f.change > 0.001).sort((a,b) => b.change - a.change).slice(0,12)
    .sort((a,b)=>a.index-b.index).map(f=>({index:f.index,relativeTime:f.relativeTime,change:f.change}));
  const shades=frames.filter(f=>f.shade&&f.regions[0]?.id);
  const shadeCandidates=[];
  for(const f of shades){
    const id=f.regions[0].id,side=f.shade.side;
    let row=shadeCandidates.find(t=>t.id===id&&t.side===side);
    if(!row && shadeCandidates.length<24){row={id,side,samples:0,extent:0,darkening:0};shadeCandidates.push(row);}
    if(row){row.samples++;row.extent+=f.shade.extent;row.darkening+=f.shade.darkening;}
  }
  const shadows=shadeCandidates.filter(s=>s.samples>=3).map(s=>({...s,extent:round(s.extent/s.samples,1),darkening:round(s.darkening/s.samples,1)}));
  return {motion, events, shadows, cuts:frames.filter(f=>f.cutCandidate).map(f=>f.index)};
}

function intervalSummary(frames,tracks) {
  const first=frames[0].index, last=frames.at(-1).index;
  const local=[];
  for (const track of tracks) {
    if (track.startFrame>last || track.endFrame<first) continue;
    const samples=track.samples.filter(p=>p.index>=first && p.index<=last);
    if (!samples.length) continue;
    const a=samples[0], b=samples.at(-1);
    const peak=samples.reduce((m,p)=>(m.speed||0)>=(p.speed||0)?m:p);
    local.push({id:track.id,startFrame:a.index,endFrame:b.index,start:a.time,end:b.time,
      area:samples.reduce((total,p)=>total+p.width*p.height,0),samples,peakSpeed:peak.speed||0,
      peakTime:peak.time,fit:bestCurve(samples)});
  }
  return motionSummary(frames,local.sort((a,b)=>b.area-a.area));
}

module.exports = { inspectFrame, summarize, intervalSummary };
