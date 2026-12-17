"use strict";

// Estimate motion of textured background blocks. Consensus needs spatial support
// on both sides; uniform/ambiguous areas must not vote.
function cameraShift(a,b,w,h){
  if(!a||Math.min(w,h)<48)return null;
  const votes=[];
  for(let y=10;y<h-10;y+=Math.max(12,Math.floor(h/6)))for(let x=10;x<w-10;x+=Math.max(12,Math.floor(w/6))){
    let first=Infinity,second=Infinity,dx=0,dy=0;
    for(let v=-6;v<=6;v++)for(let u=-6;u<=6;u++){
      let d=0;
      for(let i=-3;i<=3;i+=2)for(let j=-3;j<=3;j+=2){
        const p=3*((y+i)*w+x+j);
        d+=Math.abs(a[p+1]-b[p+1+3*(v*w+u)]);
      }
      if(d<first){second=first;first=d;dx=u;dy=v;}else if(d<second)second=d;
    }
    if(first<220 && second>first*1.3+18)votes.push({dx,dy,x,y});
  }
  if(votes.length<6)return null;
  let best=[];
  for(const q of votes){
    const group=votes.filter(p=>p.dx===q.dx && p.dy===q.dy);
    if(group.length>best.length)best=group;
  }
  if(best.length<Math.max(6,votes.length*.65)||!['x','y'].every(k=>{
    const coords=best.map(p=>p[k]);return Math.max(...coords)-Math.min(...coords)>(k==='x'?w:h)*.4;
  }))return null;
  const {dx,dy}=best[0];
  return dx||dy?{dx,dy,support:best.length}:null;
}
// Dark fringe immediately outside a large, flat, axis-aligned primitive.
// This is apparent falloff in the flattened frame, not an AE effect radius.
function edgeShade(rgb,w,h,region,bg){
  if(!region)return null;
  const [x,y,width,height]=region.normalized.map((n,i)=>Math.round(n*(i%2?h:w)));
  if(Math.min(width,height)<16 || width*height>region.areaShare*w*h*1.3)return null;
  const radius=Math.min(20,x,y,w-x-width,h-y-height);
  if(radius<5)return null;
  const edges=[];
  for(const side of ["left","right","top","bottom"]){
    const profile=[];
    for(let d=1;d<=radius;d++){
      const values=[];
      for(const u of [.32,.42,.5,.58,.68]){
        const a=side==="left"?x-d:side==="right"?x+width-1+d:x+Math.floor(width*u);
        const b=side==="top"?y-d:side==="bottom"?y+height-1+d:y+Math.floor(height*u);
        const p=(b*w+a)*3;
        const drop=bg.map((v,i)=>v-rgb[p+i]);
        values.push(Math.min(...drop)<-4?0:(drop[0]+2*drop[1]+drop[2])/4);
      }
      values.sort((a,b)=>a-b);
      profile.push(values[3]-values[1]>12?0:values[2]);
    }
    const peak=Math.max(...profile);
    if(peak<10||profile.at(-1)>5||profile.indexOf(peak)>3||profile.filter(x=>x>6).length<3)continue;
    if(profile.some((v,i)=>i>3&&v>profile[i-1]+5))continue;
    edges.push({side,darkening:Math.round(peak),extent:profile.findLastIndex(x=>x>6)+1});
  }
  return edges.sort((a,b)=>b.darkening-a.darkening)[0]||null;
}
function transitions(frames){
  const out=[];
  for(let i=1;i<frames.length;i++){
    const f=frames[i],before=frames[i-1],after=frames[i+1];
    const event=(kind,j=i)=>out.push({kind,first:before.index,last:frames[j].index,time:before.relativeTime,end:frames[j].relativeTime});
    if(f.cutCandidate){
      if(after?.cutCandidate && (f.luma<12||f.luma>243) && Math.abs(before.luma-after.luma)<18){
        event("flash",i+1);i++;
      }else event("cut");
      continue;
    }
    if(f.camera&&!f.cutCandidate){
      let j=i;
      while(j+1<frames.length&&frames[j+1].camera&&!frames[j+1].cutCandidate)j++;
      if(j>i)event("globalShift",j);
      i=j;continue;
    }
    if(!(f.change>.002))continue;
    const delta=f.luma-before.luma;
    let j=i;
    while(j+1<frames.length && !frames[j+1].cutCandidate && frames[j+1].change>.002 &&
       (frames[j+1].luma-frames[j].luma)*delta>0 && frames[j+1].relativeTime-before.relativeTime<1.5)j++;
    if(j-i>=2 && Math.abs(frames[j].luma-before.luma)>36){
      const span=frames.slice(i,j+1);
      const edge=span.every(q=>q.band<.4) && Math.abs(span[0].center-span.at(-1).center)>.35;
      if(edge)event("wipe",j);
      else if(span.every(q=>q.band>.75))event(Math.min(before.luma,frames[j].luma)<12?"fadeBlack":
        Math.max(before.luma,frames[j].luma)>243?"fadeWhite":"blend",j);
      else continue;
      i=j;
    }
  }
  return out;
}
function checkpoints(frames,summary){
  if(frames.length<=6)return frames;
  const byIndex=new Map(frames.map(f=>[f.index,f])), picks=new Set([frames[0],frames.at(-1)]);
  function add(f){if(f&&picks.size<6)picks.add(f);}
  const motion=summary.motion?.[0];
  if(Number.isFinite(motion?.peakTime))add(frames.find(f=>f.relativeTime===motion.peakTime));
  const tr=summary.transitions?.[0];
  if(tr)add(byIndex.get(tr.last));
  add(byIndex.get(motion?.turn));
  add(byIndex.get(motion?.motionEnd));
  const ordered=()=>[...picks].sort((a,b)=>a.index-b.index);
  while(picks.size<6){
    const sorted=ordered();
    let biggest=0,best;
    for(let i=1;i<sorted.length;i++){
      const a=frames.indexOf(sorted[i-1]),b=frames.indexOf(sorted[i]);
      if(b-a>1&&b-a>biggest){biggest=b-a;best=frames[Math.floor((a+b)/2)];}
    }
    if(!best)break;
    add(best);
  }
  return ordered();
}
module.exports={edgeShade,cameraShift,transitions,checkpoints};
