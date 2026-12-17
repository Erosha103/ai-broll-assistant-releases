"use strict";

// Slopes are in property units per second, even for variable-rate source material.
function slopes(times, values) {
  const delta=values.slice(1).map((v,i)=>(v-values[i])/(times[i+1]-times[i]));
  return values.map((_,i)=>{
    if (!i) return delta[0] || 0;
    if (i===delta.length) return delta[i-1];
    const a=delta[i-1], b=delta[i];
    if (a*b<=0) return 0;
    const l=times[i]-times[i-1], r=times[i+1]-times[i];
    return 3*(l+r)/((2*r+l)/a+(2*l+r)/b);
  });
}
function cubic(a,b,m,n,dt,u) {
  return a+(b-a)*u*u*(3-2*u)+dt*u*(1-u)*((1-u)*m-u*n);
}
const vec=v=>Array.isArray(v)?v:[v];
function velocities(keys, spatial) {
  const times=keys.map(k=>k.time);
  const axes=vec(keys[0].value).map((_,i)=>slopes(times,keys.map(k=>vec(k.value)[i])));
  return keys.map((k,i)=>{
    const v=axes.map(a=>a[i]);
    if (!spatial) return v;
    // Straight spatial segments use arc length. Stop at a sharp reversal.
    const prev=keys[i-1],next=keys[i+1];
    const delta=(a,b)=>b.value.map((x,j)=>(x-a.value[j])/(b.time-a.time));
    const left=prev?delta(prev,k):delta(k,next),right=next?delta(k,next):left;
    const l=Math.hypot(...left),r=Math.hypot(...right);
    return [left.reduce((s,x,j)=>s+x*right[j],0)<0.75*l*r ? 0 : Math.min(Math.hypot(...v),2*Math.min(l,r))];
  });
}
function hydrate(keys, spatial) {
  if(keys.length<2 || !keys.some(k=>k.ease==="flow"))return keys;
  const speeds=velocities(keys,spatial);
  return keys.map((k,i)=>{
    if(k.ease!=="flow")return k;
    if(speeds[i].some(x=>!Number.isFinite(x)||Math.abs(x)>1e6)) throw new RangeError("Слишком высокая скорость ключа.");
    return {...k,ease:"smooth",curve:{speed:speeds[i],influence:100/3}};
  });
}
function estimate(a,b,t,spatial) {
  const dt=b.time-a.time,u=(t-a.time)/dt;
  const x=vec(a.value),y=vec(b.value);
  if(spatial){
    const len=Math.hypot(...x.map((v,i)=>y[i]-v));
    const ratio=len?cubic(0,len,a.curve.speed[0],b.curve.speed[0],dt,u)/len:0;
    return x.map((v,i)=>v+(y[i]-v)*ratio);
  }
  return x.map((v,i)=>cubic(v,y[i],a.curve.speed[i],b.curve.speed[i],dt,u));
}
function fit(samples,spatial,tolerance,limit=48) {
  if(samples.length<2 || !(tolerance>0) || samples.some((k,i)=>!Number.isFinite(k.time)||k.time<0||
      (i && k.time<=samples[i-1].time)|| vec(k.value).length!==2 || !vec(k.value).every(x=>Number.isFinite(x)&&Math.abs(x)<=32000)))return null;
  const chosen=[0,samples.length-1];
  for(;;){
    const keys=hydrate(chosen.map(i=>({...samples[i],ease:"flow"})),spatial);
    let worst=0, index=-1;
    for(let i=1;i<chosen.length;i++){
      for(let j=chosen[i-1]+1;j<chosen[i];j++){
        const x=estimate(keys[i-1],keys[i],samples[j].time,spatial);
        const error=Math.max(...x.map((v,c)=>Math.abs(samples[j].value[c]-v)));
        if(error>worst){worst=error;index=j;}
      }
    }
    if(worst<=tolerance || chosen.length>=limit)return {keys,worst,ok:worst<=tolerance};
    chosen.push(index);chosen.sort((a,b)=>a-b);
  }
}

// Bind only an explicitly selected isolated, centred primitive. Never bind text,
// rotated bounds, a partial track or a layer with inherited coordinates.
function bindTrack(layer,track,frames,duration,precision) {
  const reason="Трек неприменим. Сохранены ключи плана.";
  if(!track || !["ellipse","rect"].includes(layer.type)||layer.parent||layer.mask||layer.rotation||
    layer.keys?.rotation||layer.anchor?.some(Boolean)||!layer.size||frames.length<4||
    track.samples.length!==frames.length||track.samples.some((p,i)=>p.index!==frames[i].index||p.ambiguous||
      p.time!==frames[i].relativeTime||p.time>duration||p.width<=0||p.height<=0))return {reason};
  const curves={};
  for(const field of ["position","scale"]){
    const samples=track.samples.map(p=>({time:p.time,value:field==="position"?[p.cx,p.cy]:
      [100*p.width/layer.size[0],100*p.height/layer.size[1]]}));
    const tolerance=field==="position"?precision:Math.max(0.5,precision*100/Math.max(...layer.size));
    const result=fit(samples,field==="position",tolerance);
    if(!result?.ok)return {reason:"Превышен допуск трека. Сохранены ключи плана."};
    curves[field]=result;
  }
  layer.keys={...layer.keys,position:curves.position.keys,scale:curves.scale.keys};
  return {positionErrorPx:curves.position.worst,scaleErrorPct:curves.scale.worst,
    keyCount:curves.position.keys.length+curves.scale.keys.length};
}
module.exports={fit,hydrate,bindTrack,estimate};
