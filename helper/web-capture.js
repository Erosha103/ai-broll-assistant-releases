"use strict";

const {spawn} = require("node:child_process");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const crypto = require("node:crypto");
const {WebCaptureError, publicUrl, startGuardProxy} = require("./web-network-guard");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = data => crypto.createHash("sha256").update(data).digest("hex");
let occupied = false;

class ChromePipe {
  constructor(proc) {
    this.proc=proc; this.sequence=0; this.pending=new Map(); this.buffer=Buffer.alloc(0); this.listeners=[];
    proc.stdio[4].on("data", chunk => this.feed(chunk));
    proc.stderr.on("data", () => {}); // Never record visited URL query strings or cookies.
    proc.on("error", () => this.fail()); proc.on("exit", () => this.fail());
  }
  fail() { for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new WebCaptureError("WEB_BROWSER_EXIT", "Браузер захвата завершился."));} this.pending.clear(); }
  feed(chunk) {
    this.buffer=Buffer.concat([this.buffer,chunk]);
    if(this.buffer.length>90*1024*1024){this.fail();this.proc.kill();return;}
    for(;;){const at=this.buffer.indexOf(0);if(at<0)break;
      const packet=this.buffer.subarray(0,at).toString("utf8");this.buffer=this.buffer.subarray(at+1);
      let msg;try{msg=JSON.parse(packet);}catch(_){this.fail();continue;}
      if(msg.id===undefined){for(const listener of this.listeners) listener(msg);continue;}
      const p=this.pending.get(msg.id);if(!p)continue;this.pending.delete(msg.id);clearTimeout(p.timer);
      if(msg.error)p.reject(new WebCaptureError("WEB_CDP_ERROR", p.method+": "+String(msg.error.message).slice(0,180)));
      else p.resolve(msg.result||{});
    }
  }
  send(method, params={}, sessionId, timeout=20000) {
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new WebCaptureError("WEB_TIMEOUT", "Истекло время ожидания браузера: "+method));},timeout);
      this.pending.set(id,{resolve,reject,timer,method});
      this.proc.stdio[3].write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+"\0");
    });
  }
  async close(){
    const exited=new Promise(resolve=>{if(this.proc.exitCode!==null&&this.proc.exitCode!==undefined)resolve();else this.proc.once("exit",resolve);});
    try{await this.send("Browser.close",{},undefined,1500);}catch(_){}
    await Promise.race([exited,wait(1500)]);
    if(this.proc.exitCode===null&&!this.proc.killed)this.proc.kill();
    await Promise.race([exited,wait(1000)]);this.fail();
  }
}

// Used only by the explicit viewport fallback. Ancestor clipping is checked per
// axis; a block with any hidden or clipped text is omitted, never rewritten.
function viewportVisibility(options={}) {
  const documentScope=options.documentScope===true;
  const frame=documentScope?{x:-scrollX,y:-scrollY,width:document.scrollingElement.scrollWidth,height:document.scrollingElement.scrollHeight}:
    {x:0,y:0,width:innerWidth,height:innerHeight};
  const clipping=new Set(["auto","scroll","overlay","hidden","clip"]);
  const rect=r=>({x:r.x,y:r.y,width:r.width,height:r.height});
  function clipped(element) {
    let left=frame.x,top=frame.y,right=frame.x+frame.width,bottom=frame.y+frame.height;
    for(let current=element;current;current=current.parentElement){
      const style=getComputedStyle(current),r=current.getBoundingClientRect();
      if(style.display==="none"||["hidden","collapse"].includes(style.visibility)||Number(style.opacity)===0||style.contentVisibility==="hidden"||
        current.hidden===true||current.hasAttribute&&current.hasAttribute("hidden")||current.getAttribute&&current.getAttribute("aria-hidden")==="true")return null;
      // Chromium can expose real-looking client rectangles for the unpainted
      // answer of a native closed <details>. Only its first summary is shown.
      if(current.tagName==="DETAILS"&&!current.open){
        const summary=[...(current.children||[])].find(child=>child.tagName==="SUMMARY");
        if(!summary||!(summary===element||summary.contains(element)))return null;
      }
      const sx=current.offsetWidth?r.width/current.offsetWidth:1,sy=current.offsetHeight?r.height/current.offsetHeight:1;
      // Full-document screenshots include material below the browser viewport,
      // but still cannot reveal text clipped by a closed accordion/scroll box.
      const documentRoot=documentScope&&(current===document.scrollingElement||current.tagName==="BODY"||current.tagName==="HTML");
      if(!documentRoot&&clipping.has(style.overflowX)){left=Math.max(left,r.x+(current.clientLeft||0)*sx);right=Math.min(right,r.x+((current.clientLeft||0)+current.clientWidth)*sx);}
      if(!documentRoot&&clipping.has(style.overflowY)){top=Math.max(top,r.y+(current.clientTop||0)*sy);bottom=Math.min(bottom,r.y+((current.clientTop||0)+current.clientHeight)*sy);}
    }
    return right>left&&bottom>top?{x:left,y:top,width:right-left,height:bottom-top}:null;
  }
  const contains=(bounds,r)=>!!bounds&&r.width>0&&r.height>0&&r.x>=bounds.x&&r.y>=bounds.y&&r.x+r.width<=bounds.x+bounds.width&&r.y+r.height<=bounds.y+bounds.height;
  function fullyVisible(element,rectangles=[element.getBoundingClientRect()]) {
    const bounds=clipped(element);
    return rectangles.length>0&&rectangles.every(r=>contains(bounds,r));
  }
  function textVisible(element,nodes) {
    if(!fullyVisible(element))return false;
    for(const node of nodes){
      if(!node.textContent.trim())continue;
      const range=document.createRange();range.selectNodeContents(node);
      const rectangles=[...range.getClientRects()].filter(r=>r.width>0&&r.height>0);
      if(!fullyVisible(node.parentElement,rectangles))return false;
    }
    return true;
  }
  return {frame,rect,clipped,fullyVisible,textVisible};
}

// Open a bounded number of native, read-only FAQ disclosures before creating
// any snapshot. Never click a page control, submit a form, navigate, remove an
// overlay, or modify cookie preferences. Non-native accordions stay untouched.
function expandReadableDisclosures(options={},visibilityFactory=viewportVisibility) {
  const visibility=visibilityFactory({documentScope:true});
  const terms=[...new Set(String(options.query||"").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)||[])].slice(0,100);
  const candidates=[];
  for(const details of [...document.querySelectorAll("details")].slice(0,100)){
    if(details.open||details.disabled||details.hasAttribute("disabled")||details.getAttribute("aria-disabled")==="true"||
        details.closest("dialog,[role=dialog],[aria-modal=true],nav,[role=navigation],header,footer,form,[inert]"))continue;
    const summary=[...details.children].find(child=>child.tagName==="SUMMARY");
    if(!summary||summary.disabled||summary.hasAttribute("disabled")||summary.getAttribute("aria-disabled")==="true"||!visibility.fullyVisible(summary))continue;
    const label=String(summary.textContent||"").replace(/\s+/g," ").trim();
    if(!label||label.length>300||/cookie|куки|consent|privacy|конфиденциаль|tracking/i.test(label)||
        summary.querySelector("a,button,input,select,textarea,[role=button],[role=link]"))continue;
    if(details.querySelector("form,input,button,select,textarea,iframe,[contenteditable=true]"))continue;
    const paragraphs=[...details.querySelectorAll("p,li,blockquote")].filter(e=>!summary.contains(e));
    const text=paragraphs.map(e=>String(e.textContent||"")).join(" ").replace(/\s+/g," ").trim();
    if(text.length<20||text.length>8000)continue;
    const combined=(label+" "+text).toLowerCase();
    const score=terms.reduce((sum,term)=>sum+(combined.includes(term)?1:0),0);
    // Unrelated collapsed sections are not opened just to increase coverage.
    if(terms.length&&score===0)continue;
    candidates.push({details,score,label});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const groups=new Set([...document.querySelectorAll("details")].filter(e=>e.open&&e.getAttribute("name")).map(e=>e.getAttribute("name")));let opened=0;
  for(const {details} of candidates){
    if(opened>=6)break;
    const group=details.getAttribute("name");
    if(group&&groups.has(group))continue;
    if(group)groups.add(group);
    details.open=true;
    if(details.open)opened++;
  }
  return {kind:"native_details",opened,eligible:candidates.length,limit:6};
}

// Static, trusted extraction code. Returned text is data, never executable input.
function inspectDocument(options={},visibilityFactory=viewportVisibility) {
  const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=="none"&&s.visibility!=="hidden"&&s.opacity!=="0";};
  const rect=r=>({x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height});
  const all=[...document.querySelectorAll("body *")];
  const roots=all.filter(e=>visible(e)&&e.clientHeight>200&&e.clientWidth>200&&e.scrollHeight>e.clientHeight+100&&["auto","scroll","overlay"].includes(getComputedStyle(e).overflowY));
  const visibility=options.allowViewportOnly===true?visibilityFactory():null;
  const documentPage={width:document.scrollingElement.scrollWidth,height:document.scrollingElement.scrollHeight};
  const rootBounds=roots.length===1&&visibility?visibility.clipped(roots[0]):null;
  const rootRect=roots.length===1?roots[0].getBoundingClientRect():null;
  const coverage=rootBounds&&rootRect?Math.max(0,Math.min(rootBounds.x+rootBounds.width,rootRect.x+rootRect.width)-Math.max(rootBounds.x,rootRect.x))*Math.max(0,Math.min(rootBounds.y+rootBounds.height,rootRect.y+rootRect.height)-Math.max(rootBounds.y,rootRect.y))/(innerWidth*innerHeight):0;
  const viewportOnly=options.allowViewportOnly===true&&roots.length===1&&coverage>=0.8&&
    documentPage.width<=innerWidth+2&&documentPage.height<=innerHeight+2&&scrollX===0&&scrollY===0;
  const textVisibility=viewportOnly?visibility:visibilityFactory({documentScope:true});
  const scrollState=viewportOnly?{x:scrollX,y:scrollY,containers:all.filter(e=>visible(e)&&
    ((e.scrollHeight>e.clientHeight&&["auto","scroll","overlay"].includes(getComputedStyle(e).overflowY))||
     (e.scrollWidth>e.clientWidth&&["auto","scroll","overlay"].includes(getComputedStyle(e).overflowX))))
    .map(e=>({index:all.indexOf(e),tag:e.tagName.toLowerCase(),id:e.id||"",rect:rect(e.getBoundingClientRect()),
      clip:visibility.clipped(e),clientWidth:e.clientWidth,clientHeight:e.clientHeight,
      scrollWidth:e.scrollWidth,scrollHeight:e.scrollHeight,scrollLeft:e.scrollLeft,scrollTop:e.scrollTop}))}:null;
  const blocks=[];
  const candidates=[...document.querySelectorAll("h1,h2,h3,h4,p,li,blockquote")].filter(visible).filter(e=>![...e.querySelectorAll("p,li,blockquote")].some(visible));
  let blockCount=0;
  for(const el of candidates){
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT,{acceptNode:n=>visible(n.parentElement)?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_REJECT});
    let raw="",n;const nodes=[];while((n=walker.nextNode())){raw+=n.textContent;nodes.push(n);}
    const text=raw.replace(/\s+/g," ").trim();if(!text||text.length>2000)continue;
    const id="block_"+String(++blockCount).padStart(3,"0");
    if(textVisibility.textVisible(el,nodes))blocks.push({id,text,rect:rect(el.getBoundingClientRect()),tag:el.tagName.toLowerCase()});
    if(blockCount>=200)break;
  }
  const overlayVisibility=visibility||visibilityFactory();
  const overlayVisible=e=>{const r=e.getBoundingClientRect(),b=overlayVisibility.clipped(e);return !!b&&r.width>0&&r.height>0&&
    Math.min(r.x+r.width,b.x+b.width)>Math.max(r.x,b.x)&&Math.min(r.y+r.height,b.y+b.height)>Math.max(r.y,b.y);};
  const overlays=[...document.querySelectorAll("[role=dialog],dialog,[aria-modal=true]")].filter(overlayVisible).slice(0,8).map(e=>({
    id:String(e.id||"").slice(0,100),tag:e.tagName.toLowerCase(),role:String(e.getAttribute("role")||"").slice(0,40),
    text:(e.innerText||"").slice(0,300),rect:rect(e.getBoundingClientRect()),
    buttons:[...e.querySelectorAll("button,input[type=button],input[type=submit],[role=button]")].filter(overlayVisible).slice(0,12).map(button=>({
      id:String(button.id||"").slice(0,100),tag:button.tagName.toLowerCase(),type:String(button.getAttribute("type")||"").slice(0,30),
      label:String(button.innerText||button.getAttribute("aria-label")||button.value||"").replace(/\s+/g," ").trim().slice(0,100)
    }))}));
  return {url:location.href,title:document.title,viewport:{width:innerWidth,height:innerHeight},dpr:devicePixelRatio,
    page:viewportOnly?{width:innerWidth,height:innerHeight}:documentPage,blocks,
    captureScope:viewportOnly?"viewport":"document",scrollState,
    internalScrollContainers:roots.length,overlays,
    imageCount:document.images.length,loadedImageCount:[...document.images].filter(i=>i.complete&&i.naturalWidth>0).length};
}

// Only a site's explicit rejection of optional cookies is actionable. No DOM
// removal, acceptance, generic close button, navigation or challenge solving.
function rejectOptionalCookies(_options={},visibilityFactory=viewportVisibility) {
  const visibility=visibilityFactory();
  const visible=element=>{const r=element.getBoundingClientRect(),b=visibility.clipped(element);return !!b&&r.width>0&&r.height>0&&
    Math.min(r.x+r.width,b.x+b.width)>Math.max(r.x,b.x)&&Math.min(r.y+r.height,b.y+b.height)>Math.max(r.y,b.y);};
  const overlays=[...document.querySelectorAll("[role=dialog],dialog,[aria-modal=true]")].filter(visible);
  if(!overlays.length)return {acted:false,reason:"no_overlay"};
  if(overlays.length>8)return {acted:false,reason:"ambiguous_overlay"};
  const labels=new Set(["reject optional","reject optional cookies","reject all","reject all cookies",
    "reject non-essential cookies","decline optional cookies","necessary only","necessary cookies only",
    "only necessary cookies","essential cookies only","only essential cookies"]);
  const candidates=new Map();
  for(const overlay of overlays){
    const text=String(overlay.innerText||"").replace(/\s+/g," ").trim();
    if(!/\bcookies?\b/i.test(text)||!/\b(?:uses?|consent|preferences?|privacy|optional|essential|necessary|analytics|tracking|personaliz\w*)\b/i.test(text))return {acted:false,reason:"not_cookie_consent"};
    if(/captcha|verify.{0,30}human|unusual traffic|\brobot\b|security check|access denied/i.test(text))return {acted:false,reason:"security_challenge"};
    for(const button of overlay.querySelectorAll("button,input[type=button],input[type=submit],[role=button]")){
      // Native buttons only, never links or controls associated with a form.
      if(button.tagName!=="BUTTON"&&!(button.tagName==="INPUT"&&button.getAttribute("type")==="button"))continue;
      if(button.disabled||button.getAttribute("aria-disabled")==="true"||button.form||!visibility.fullyVisible(button))continue;
      let inNavigation=false;
      for(let parent=button.parentElement;parent;parent=parent.parentElement)if(parent.tagName==="FORM"||parent.tagName==="A"&&parent.getAttribute("href")){inNavigation=true;break;}
      if(inNavigation)continue;
      const label=String(button.innerText||button.getAttribute("aria-label")||button.value||"").replace(/\s+/g," ").trim();
      if(!labels.has(label.toLowerCase()))continue;
      const r=button.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      if(hit!==button&&!button.contains(hit))continue;
      candidates.set(button,label);
    }
  }
  if(candidates.size!==1)return {acted:false,reason:candidates.size?"ambiguous_reject":"no_safe_reject"};
  const [button,label]=candidates.entries().next().value;
  button.click();
  return {acted:true,action:"reject_optional_cookies",label};
}

// A single bounded attempt is shared by initial inspection and late overlays
// during stabilization. A second dialog never triggers another click.
function createCookieOverlayGuard({inspect,reject,waitImpl=wait}) {
  let attempted=false,choice=null;
  return {get choice(){return choice;},async inspect(measured){
    measured=measured||await inspect();
    if(!measured.overlays.length)return measured;
    if(!attempted){
      attempted=true;
      const originalUrl=measured.url,result=await reject();
      if(result&&result.acted===true){
        choice={action:"reject_optional_cookies",label:String(result.label||"").slice(0,100)};
        for(let i=0;i<10;i++){
          await waitImpl(200);measured=await inspect();
          if(measured.url!==originalUrl)throw new WebCaptureError("WEB_COOKIE_NAVIGATION", "После отказа от cookies изменился адрес страницы. Захват остановлен.");
          if(!measured.overlays.length)return measured;
        }
      }
    }
    assertNoPageOverlay(measured);
    return measured;
  }};
}

function resolveTextRange(input,visibilityFactory=viewportVisibility) {
  const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=="none"&&s.visibility!=="hidden"&&s.opacity!=="0";};
  let count=0;
  for(const el of [...document.querySelectorAll("h1,h2,h3,h4,p,li,blockquote")].filter(visible).filter(e=>![...e.querySelectorAll("p,li,blockquote")].some(visible))){
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT,{acceptNode:n=>visible(n.parentElement)?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_REJECT});
    const points=[];let raw="",n;while((n=walker.nextNode())){for(let i=0;i<n.length;i++)points.push({node:n,offset:i});raw+=n.textContent;}
    const text=raw.replace(/\s+/g," ").trim();if(!text||text.length>2000)continue;
    const id="block_"+String(++count).padStart(3,"0");if(id!==input.blockId)continue;
    if(text!==input.expectedText)return {error:"WEB_STALE_SNAPSHOT"};
    const textVisibility=visibilityFactory({documentScope:input.scope!=="viewport"});
    const sourceNodes=[...new Set(points.map(point=>point.node))];
    if(!textVisibility.textVisible(el,sourceNodes))return {error:"WEB_RANGE_CLIPPED"};
    const normalized=[];const map=[];for(let i=0;i<raw.length;i++){if(/\s/.test(raw[i])){if(normalized.length&&normalized[normalized.length-1]!==" "){normalized.push(" ");map.push(i);}}else{normalized.push(raw[i]);map.push(i);}}
    if(normalized[normalized.length-1]===" "){normalized.pop();map.pop();}
    const clean=normalized.join("");const needle=input.text.replace(/\s+/g," ").trim();let index=-1;
    for(let k=0;k<=input.occurrence;k++){index=clean.indexOf(needle,index+1);if(index<0)return {error:"WEB_RANGE_NOT_FOUND"};}
    const start=map[index],end=map[index+needle.length-1];const a=points[start],b=points[end];
    const range=document.createRange();range.setStart(a.node,a.offset);range.setEnd(b.node,b.offset+1);
    const rectangles=[...range.getClientRects()].filter(r=>r.width>0&&r.height>0);
    if(!textVisibility.fullyVisible(el,rectangles))return {error:"WEB_RANGE_CLIPPED"};
    return {blockId:id,text:needle,startOffset:index,endOffset:index+needle.length,rects:rectangles.map(r=>({x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height}))};
  }
  return {error:"WEB_RANGE_NOT_FOUND"};
}

function measuredBaseline(measured) {
  return JSON.stringify([measured.url,measured.page,measured.blocks,measured.captureScope,measured.scrollState,measured.viewport,measured.dpr,measured.overlays]);
}
function assertNoPageOverlay(measured) {
  if (!measured.overlays.length) return;
  const error=new WebCaptureError("WEB_BANNER", "Страницу закрывает диалог или баннер. Требуется другой публичный URL без перекрывающего окна.");
  error.details={overlays:measured.overlays.slice(0,5).map(o=>({id:o.id,tag:o.tag,role:o.role,text:o.text,rect:o.rect,buttons:o.buttons}))};
  throw error;
}
function snapshotIdentifier(measured) {
  // Preserve the identity of existing full-document snapshots used by manual
  // scene corrections. The stricter live stale check still uses all fields.
  return sha(measured.captureScope==="viewport"?measuredBaseline(measured):JSON.stringify([measured.url,measured.page,measured.blocks]));
}
function assertMeasuredUnchanged(measured,baseline) {
  if(measuredBaseline(measured)===baseline)return;
  const error=new WebCaptureError("WEB_STALE_SNAPSHOT", "Страница изменилась после измерения. Повторите подготовку источника.");
  try{
    const before=JSON.parse(baseline),after=JSON.parse(measuredBaseline(measured));
    const names=["url","page","blocks","captureScope","scrollState","viewport","dpr","overlays"];
    const oldBlocks=new Map((before[2]||[]).map(b=>[b.id,b])),changed=[];
    for(const block of after[2]||[]){const old=oldBlocks.get(block.id);
      if(!old||JSON.stringify(old)!==JSON.stringify(block)){changed.push({id:block.id,added:!old,textChanged:!!old&&old.text!==block.text,
        beforeRect:old&&old.rect,afterRect:block.rect});if(changed.length===3)break;}}
    error.details={changedFields:names.filter((_name,i)=>JSON.stringify(before[i])!==JSON.stringify(after[i])),
      beforePage:before[1],afterPage:after[1],beforeBlockCount:(before[2]||[]).length,afterBlockCount:(after[2]||[]).length,changedBlocks:changed};
  }catch(_){}
  throw error;
}
function exactNavigationContextError(error) {
  return error?.code==="WEB_CDP_ERROR"&&/^(?:Runtime\.evaluate|Page\.captureScreenshot): Inspected target navigated or closed$/.test(error.message||"");
}
function canRefreshCookieReload({used,sealed,cookieChoice,expectedSnapshotId,snapshot,failed,navigations}) {
  const lostDocument=exactNavigationContextError(failed);
  return !used&&!sealed&&cookieChoice?.action==="reject_optional_cookies"&&snapshot&&expectedSnapshotId===snapshot.snapshotId&&
    (failed?.code==="WEB_STALE_SNAPSHOT"||lostDocument)&&(failed.stage==="analysis_readiness"||/^(?:(?:before|after)_)?screenshot\/analysis-[a-z0-9_-]+\.png$/.test(failed.stage||""))&&
    Array.isArray(navigations)&&navigations.length===1&&navigations[0].url===snapshot.url&&navigations[0].kind==="reload";
}
async function claimPreparationReload({error,cookieChoice,expectedUrl,budget,readNavigation,waitImpl=wait}) {
  if(budget.used||!exactNavigationContextError(error)||cookieChoice?.action!=="reject_optional_cookies"||typeof expectedUrl!=="string")return false;
  const confirmed=state=>state.navigations.length===1&&state.navigations[0].url===expectedUrl&&state.navigations[0].kind==="reload";
  const pending=state=>state.navigations.length===0&&state.pending?.url===expectedUrl&&state.pending.kind==="reload";
  let state=readNavigation();
  if(!confirmed(state)&&!pending(state))return false;
  // This is the same single recovery budget used by analysis-image refresh.
  // Waiting observes CDP events only; it never repeats a click or navigation.
  budget.used=true;
  for(let check=0;check<=15;check++){
    if(confirmed(state))return true;
    if(!pending(state)||check===15)return false;
    await waitImpl(200);state=readNavigation();
  }
  return false;
}
async function verifyAnalysisReadiness({cookieChoice,expectedUrl,readNavigation,verify,waitImpl=wait}) {
  const cookieRejected=cookieChoice?.action==="reject_optional_cookies";
  const checkNavigation=async()=>{
    let state=readNavigation();
    if(!state.navigations.length&&!state.pending?.kind)return;
    // Wait for an already requested same-URL reload to commit, so the caller
    // can prove eligibility for its one refresh. Do not initiate navigation.
    for(let i=0;i<15&&cookieRejected&&!state.navigations.length&&state.pending?.kind==="reload"&&state.pending.url===expectedUrl;i++){
      await waitImpl(200);state=readNavigation();
    }
    throw new WebCaptureError("WEB_STALE_SNAPSHOT", "Документ начал навигацию после подготовки PNG. Проверка остановлена до запроса Codex.");
  };
  const checks=cookieRejected?10:0;
  for(let check=0;check<=checks;check++){
    await checkNavigation();
    try{await verify();}catch(error){if(error.code==="WEB_STALE_SNAPSHOT"||exactNavigationContextError(error))await checkNavigation();throw error;}
    await checkNavigation();
    if(check<checks)await waitImpl(200);
  }
}
function assertCaptureBounds(r,snapshot,dpr) {
  const width=snapshot.captureScope==="viewport"?Math.min(snapshot.page.width,snapshot.viewport.width):snapshot.page.width;
  const height=snapshot.captureScope==="viewport"?Math.min(snapshot.page.height,snapshot.viewport.height):snapshot.page.height;
  if(!r||![r.x,r.y,r.width,r.height].every(Number.isFinite)||r.x<0||r.y<0||r.width<=0||r.height<=0||r.x+r.width>width+0.01||r.y+r.height>height+0.01||r.width*r.height*dpr*dpr>50000000||r.height*dpr>30000)throw new WebCaptureError("WEB_CAPTURE_BOUNDS", "Область захвата выходит за страницу или предел размера.");
}

// Freeze motion only after layout/lazy loading. The page's words, values and
// images are not rewritten; CSS and media retain their currently displayed frame.
function freezeDocumentMotion() {
  const style=document.createElement("style");
  style.textContent="*,*::before,*::after{animation-play-state:paused!important;transition-property:none!important;caret-color:transparent!important}";
  document.head.appendChild(style);
  let animationsPaused=0,mediaPaused=0;
  for(const animation of document.getAnimations()){try{animation.pause();animationsPaused++;}catch(_){}}
  for(const media of document.querySelectorAll("video,audio")){try{media.pause();mediaPaused++;}catch(_){}}
  return {animationsPaused,mediaPaused,canvasCount:document.querySelectorAll("canvas").length};
}

function createWebCapture({outputRoot,chromePath}={}) {
  if(!path.isAbsolute(outputRoot||""))throw new WebCaptureError("WEB_DIRECTORY", "Не задан каталог материалов Web B-roll.");
  return {async open({url,viewport={width:540,height:960},dpr=3,signal,allowViewportOnly=false,disclosureQuery=""}={}) {
    publicUrl(url);
    if(occupied)throw new WebCaptureError("WEB_BUSY", "Дождитесь окончания текущего захвата страницы.");
    if(!Number.isInteger(viewport.width)||!Number.isInteger(viewport.height)||viewport.width<320||viewport.width>1920||viewport.height<320||viewport.height>1920||![1,2,3].includes(dpr))throw new WebCaptureError("WEB_VIEWPORT", "Неподдерживаемые размеры страницы.");
    occupied=true;let proxy,cdp,profile,jobDir,timer,closed=false;
    let captureStage="starting",currentUrl=null,mainFrameId=null,lastFailure=null,pendingNavigationKind=null,pendingNavigationUrl=null;
    const reloadRecovery={used:false,phase:null};
    const navigationHistory=[],documentEvents=[],documentNavigations=[];
    const safeUrl=value=>{try{const u=new URL(value);return ["http:","https:"].includes(u.protocol)?(u.origin+u.pathname).slice(0,500):"[non-http]";}catch(_){return "[unknown]";}};
    const diagnostics=()=>({captureStage,currentUrl,navigationHistory:navigationHistory.slice(-12),documentEvents:documentEvents.slice(-24),reloadRecovery:{...reloadRecovery}});
    const recordError=async error=>{
      error.details={...diagnostics(),...error.details};
      lastFailure={code:error.code,message:error.message,stage:error.details.captureStage};
      if(jobDir)await fsp.writeFile(path.join(jobDir,"capture-diagnostic.json"),JSON.stringify({code:error.code||"WEB_CAPTURE_FAILED",...error.details},null,2),{flag:"wx"}).catch(()=>{});
    };
    const close=async()=>{if(closed)return;closed=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);if(cdp)await cdp.close();if(proxy)await proxy.close();
      if(profile&&jobDir&&path.dirname(profile)===jobDir)await fsp.rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:200}).catch(()=>{});occupied=false;};
    const abort=()=>{void close();};
    try {
      if(signal?.aborted)throw new WebCaptureError("WEB_CANCELLED", "Захват отменён.");
      await fsp.mkdir(outputRoot,{recursive:true});const root=await fsp.realpath(outputRoot);
      jobDir=path.join(root,crypto.randomUUID());await fsp.mkdir(jobDir);profile=path.join(jobDir,"browser-profile");await fsp.mkdir(profile);
      const executable=chromePath||["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe","C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"].find(fs.existsSync);
      if(!executable||!fs.existsSync(executable))throw new WebCaptureError("WEB_CHROME_MISSING", "Установленный Google Chrome не найден.");
      proxy=await startGuardProxy();
      const args=["--headless=new","--enable-automation","--remote-debugging-pipe",`--user-data-dir=${profile}`,
        `--proxy-server=http://127.0.0.1:${proxy.port}`,"--proxy-bypass-list=<-loopback>","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp","--disable-quic","--disable-extensions","--disable-background-networking","--disable-component-update",
        "--no-first-run","--no-default-browser-check","--hide-scrollbars","--lang=en-US","about:blank"];
      const env={};for(const key of ["SystemRoot","WINDIR","USERPROFILE","LOCALAPPDATA","TEMP","TMP"])if(process.env[key])env[key]=process.env[key];
      cdp=new ChromePipe(spawn(executable,args,{env,stdio:["ignore","ignore","pipe","pipe","pipe"],windowsHide:true,shell:false}));
      // Keep the measured document alive while the separate, bounded Codex turn
      // runs. CDP operations still have their own short timeouts; this is only
      // the total session lease, not permission for an unbounded browser job.
      timer=setTimeout(abort,10*60*1000);signal?.addEventListener("abort",abort,{once:true});
      const version=await cdp.send("Browser.getVersion");const commandLine=await cdp.send("Browser.getBrowserCommandLine");
      if(!args.slice(0,10).every(arg=>commandLine.arguments.includes(arg)))throw new WebCaptureError("WEB_GUARD_UNCONFIRMED", "Браузер не подтвердил изолированные параметры запуска.");
      await cdp.send("Browser.setDownloadBehavior",{behavior:"deny"});
      const {targetId}=await cdp.send("Target.createTarget",{url:"about:blank"});
      const {sessionId:sid}=await cdp.send("Target.attachToTarget",{targetId,flatten:true});
      let blocked=0;
      cdp.listeners.push(msg=>{
        if(msg.sessionId===sid&&msg.method==="Page.frameNavigated"&&msg.params.frame&&!msg.params.frame.parentId){
          mainFrameId=msg.params.frame.id;
          documentNavigations.push({url:msg.params.frame.url,kind:pendingNavigationKind});pendingNavigationKind=null;pendingNavigationUrl=null;
          currentUrl=safeUrl(msg.params.frame.url);
          navigationHistory.push({at:new Date().toISOString(),stage:captureStage,url:currentUrl});
          if(navigationHistory.length>12)navigationHistory.shift();
        }
        if(msg.sessionId===sid&&["Page.frameResized","Page.frameRequestedNavigation","Page.frameStartedNavigating","Network.requestWillBeSent"].includes(msg.method)){
          const p=msg.params||{};
          if(p.frameId===mainFrameId&&msg.method==="Page.frameRequestedNavigation"){pendingNavigationKind=p.reason;pendingNavigationUrl=p.url;}
          if(p.frameId===mainFrameId&&msg.method==="Page.frameStartedNavigating"){pendingNavigationKind=p.navigationType;pendingNavigationUrl=p.url;}
          if(msg.method!=="Network.requestWillBeSent"||p.type==="Document"&&(!mainFrameId||p.frameId===mainFrameId)){
            const event={at:new Date().toISOString(),stage:captureStage,event:msg.method};
            if(p.url||p.request?.url)event.url=safeUrl(p.url||p.request.url);
            if(p.reason)event.reason=String(p.reason).slice(0,80);
            if(p.navigationType)event.navigationType=String(p.navigationType).slice(0,80);
            if(p.initiator){event.initiatorType=p.initiator.type;event.initiatorFrames=(p.initiator.stack?.callFrames||[]).slice(0,3).map(f=>({url:safeUrl(f.url),lineNumber:f.lineNumber,functionName:String(f.functionName||"").slice(0,80)}));}
            documentEvents.push(event);if(documentEvents.length>24)documentEvents.shift();
          }
        }
        if(msg.method==="Fetch.requestPaused"){
          let allowed=false;try{publicUrl(msg.params.request.url);allowed=true;}catch(_){}
          if(!allowed)blocked++;
          void cdp.send(allowed?"Fetch.continueRequest":"Fetch.failRequest",{requestId:msg.params.requestId,...(allowed?{}:{errorReason:"BlockedByClient"})},msg.sessionId).catch(()=>{});
        }
      });
      await cdp.send("Page.enable",{},sid);await cdp.send("Runtime.enable",{},sid);await cdp.send("Network.enable",{},sid);
      await cdp.send("Network.setBypassServiceWorker",{bypass:true},sid);
      await cdp.send("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"}]},sid);
      await cdp.send("Emulation.setDeviceMetricsOverride",{...viewport,deviceScaleFactor:dpr,mobile:false},sid);
      const evaluate=async(expression,timeout=20000)=>{if(closed)throw new WebCaptureError("WEB_CANCELLED", "Сеанс захвата закрыт.");
        try{
          const result=await cdp.send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true},sid,timeout);
          if(result.exceptionDetails)throw new WebCaptureError("WEB_PAGE_SCRIPT", "Не удалось измерить страницу.");return result.result?.value;
        }catch(error){error.details={...error.details,...diagnostics()};throw error;}};
      const inspect=()=>evaluate("("+inspectDocument.toString()+")("+JSON.stringify({allowViewportOnly:allowViewportOnly===true})+",("+viewportVisibility.toString()+"))");
      const cookieGuard=createCookieOverlayGuard({inspect,reject:async()=>{const previousStage=captureStage;captureStage="cookie_rejection";
        try{return await evaluate("("+rejectOptionalCookies.toString()+")({},("+viewportVisibility.toString()+"))");}finally{captureStage=previousStage;}}});
      captureStage="navigation";
      const nav=await cdp.send("Page.navigate",{url},sid);if(nav.errorText)throw new WebCaptureError("WEB_NAVIGATION", "Не удалось открыть страницу: "+nav.errorText);
      let preparationNavigationCount=0,preparationDocumentUrl=null;
      const prepareDocument=async()=>{
      captureStage="document_ready";
      let ready=false,lastState=null;for(let i=0;i<100;i++){try{lastState=await evaluate("({ready:document.readyState,hasBody:!!document.body,textLength:document.body?document.body.innerText.length:0,blank:location.href==='about:blank'})",4000);ready=lastState.ready!=="loading"&&!lastState.blank&&lastState.textLength>20;}catch(_){}if(ready)break;await wait(200);}
      if(!ready){const error=new WebCaptureError("WEB_PAGE_TIMEOUT", "Страница не загрузилась вовремя.");error.details={lastState,proxyRequests:proxy.stats.accepted,blockedRequests:blocked+proxy.stats.blocked};throw error;}
      preparationNavigationCount=documentNavigations.length;preparationDocumentUrl=documentNavigations[documentNavigations.length-1]?.url||null;
      captureStage="fonts_ready";
      await evaluate("Promise.race([document.fonts.ready.then(()=>true),new Promise(r=>setTimeout(()=>r(false),6000))])");
      captureStage="initial_inspection";
      let measured=await cookieGuard.inspect();publicUrl(measured.url);
      if(measured.internalScrollContainers&&measured.captureScope!=="viewport")throw new WebCaptureError("WEB_SCROLL_CONTAINER", "Страница использует внутренний scroll-контейнер. Точный захват этого сайта пока не поддерживается.");
      const selectedScope=measured.captureScope;
      assertNoPageOverlay(measured);
      captureStage="readable_disclosures";
      const disclosures=await evaluate("("+expandReadableDisclosures.toString()+")("+JSON.stringify({query:String(disclosureQuery).slice(0,4000)})+",("+viewportVisibility.toString()+"))");
      if(disclosures.opened){await wait(200);measured=await cookieGuard.inspect();assertNoPageOverlay(measured);}
      if(measured.page.height>16000||measured.page.width>viewport.width+2)throw new WebCaptureError("WEB_PAGE_SIZE", "Страница превышает предел захвата или прокручивается горизонтально.");
      if(selectedScope!=="viewport"){
        captureStage="lazy_scroll";
        const steps=Math.min(24,Math.ceil(measured.page.height/viewport.height));
        for(let i=0;i<=steps;i++){await evaluate(`scrollTo(0,${Math.round(Math.max(0,measured.page.height-viewport.height)*i/steps)})`);await wait(120);}
        await evaluate("scrollTo(0,0)");
      }
      captureStage="images_ready";
      await evaluate("Promise.race([Promise.all([...document.images].map(i=>i.complete?true:i.decode().catch(()=>false))),new Promise(r=>setTimeout(()=>r(false),6000))])");
      captureStage="freeze_motion";
      const motion=await evaluate("("+freezeDocumentMotion.toString()+")()");
      captureStage="stabilization";
      let previous="",stable=0;for(let i=0;i<10;i++){measured=await cookieGuard.inspect();if(measured.captureScope!==selectedScope||measured.internalScrollContainers&&measured.captureScope!=="viewport")throw new WebCaptureError("WEB_SCROLL_CONTAINER", "Область прокрутки страницы изменилась во время подготовки.");assertNoPageOverlay(measured);const key=measuredBaseline(measured);if(key===previous)stable++;else stable=0;previous=key;if(stable>=2)break;await wait(300);}
      if(stable<2||!measured.blocks.length)throw new WebCaptureError("WEB_UNSTABLE_PAGE", "Текст и геометрия страницы не стабилизировались.");
      return {measured,motion,disclosures};
      };
      const makeSnapshot=({measured,motion,disclosures})=>({schemaVersion:"1.0",snapshotId:snapshotIdentifier(measured),url:measured.url,title:measured.title,capturedAt:new Date().toISOString(),
        viewport:measured.viewport,dpr:measured.dpr,page:measured.page,blocks:measured.blocks,chromeVersion:version.product,
        captureScope:measured.captureScope,scrollState:measured.scrollState,
        motion,disclosures,captureDiagnostics:diagnostics(),...(cookieGuard.choice?{cookieChoice:cookieGuard.choice}:{}),
        warnings:[...(measured.captureScope==="viewport"?["Захвачена только текущая видимая область страницы. Содержимое вне экрана не проверялось; внутренняя прокрутка не выполнялась."]:[]),
          ...(measured.loadedImageCount<measured.imageCount?["Некоторые изображения страницы не загрузились."]:[]),
          ...(motion.canvasCount?["На странице есть canvas: его динамическое содержимое может изменяться. Проверьте сохранённый PNG."]:[])]});
      let prepared;
      try{prepared=await prepareDocument();}
      catch(error){
        await recordError(error);
        const originalUrl=preparationDocumentUrl;
        const recovered=await claimPreparationReload({error,cookieChoice:cookieGuard.choice,expectedUrl:originalUrl,budget:reloadRecovery,
          readNavigation:()=>({navigations:documentNavigations.slice(preparationNavigationCount),pending:{kind:pendingNavigationKind,url:pendingNavigationUrl}})});
        if(!recovered)throw error;
        reloadRecovery.phase="preparation";
        const navigationCount=documentNavigations.length;
        prepared=await prepareDocument();
        if(prepared.measured.url!==originalUrl||documentNavigations.length!==navigationCount)throw new WebCaptureError("WEB_RELOAD_CHANGED", "Источник снова изменился при повторном измерении. Захват остановлен.");
        await fsp.writeFile(path.join(jobDir,"preparation-recovery.json"),JSON.stringify({reason:"confirmed_same_url_cookie_reload_before_snapshot",...diagnostics()},null,2),{flag:"wx"});
        lastFailure=null;
      }
      let baseline=measuredBaseline(prepared.measured),snapshot=makeSnapshot(prepared);
      let snapshotNavigationCount=documentNavigations.length,sealed=false;
      await fsp.writeFile(path.join(jobDir,"snapshot.json"),JSON.stringify(snapshot,null,2));
      const verifyNavigation=async stage=>{
        if(documentNavigations.length===snapshotNavigationCount&&!pendingNavigationKind)return;
        // Only analysis PNGs may wait for the already requested, proved cookie
        // reload. This is observation, not another navigation or recovery.
        const analysis=!sealed&&/^(?:(?:before|after)_)?screenshot\/analysis-[a-z0-9_-]+\.png$/.test(stage||"");
        for(let check=0;check<15&&analysis&&cookieGuard.choice?.action==="reject_optional_cookies"&&
          documentNavigations.length===snapshotNavigationCount&&pendingNavigationKind==="reload"&&pendingNavigationUrl===snapshot.url;check++)await wait(200);
        throw new WebCaptureError("WEB_STALE_SNAPSHOT", "Документ начал навигацию после измерения. Повторите подготовку источника.");
      };
      const verify=async stage=>{captureStage=stage||"snapshot_verification";
        try{await verifyNavigation(captureStage);const now=await inspect();await verifyNavigation(captureStage);assertMeasuredUnchanged(now,baseline);}catch(error){await recordError(error);throw error;}};
      const measureTextRange=async ({blockId,text,occurrence=0},maximumLength=160)=>{
          sealed=true;
          captureStage="text_range";
          const block=snapshot.blocks.find(b=>b.id===blockId);if(!block||typeof text!=="string"||!text.trim()||text.length>maximumLength||!Number.isInteger(occurrence)||occurrence<0||occurrence>20)throw new WebCaptureError("WEB_RANGE", "Некорректный текстовый диапазон.");
          await verify("before_text_range");captureStage="text_range";const result=await evaluate("("+resolveTextRange.toString()+")("+JSON.stringify({blockId,text,occurrence,expectedText:block.text,scope:snapshot.captureScope})+",("+viewportVisibility.toString()+"))");
          if(result.error||!result.rects?.length)throw new WebCaptureError(result.error||"WEB_RANGE", "Не удалось измерить выбранный фрагмент текста.");await verify("after_text_range");return result;
        };
      return {get snapshot(){return snapshot;},jobDir,close,
        sealSnapshot(){sealed=true;},
        async verifyAnalysisReady(){
          // Sealing forbids replacing the measured document, not read-only
          // verification after the separate runtime has finished starting.
          captureStage="analysis_readiness";
          try{
            await verifyAnalysisReadiness({cookieChoice:cookieGuard.choice,expectedUrl:snapshot.url,
              readNavigation:()=>({navigations:documentNavigations.slice(snapshotNavigationCount),pending:{kind:pendingNavigationKind,url:pendingNavigationUrl}}),
              verify:()=>verify("analysis_readiness")});
            return {snapshotId:snapshot.snapshotId,ready:true};
          }catch(error){await recordError(error);throw error;}
        },
        async refreshAfterConfirmedReload(expectedSnapshotId){
          if(!canRefreshCookieReload({used:reloadRecovery.used,sealed,cookieChoice:cookieGuard.choice,expectedSnapshotId,snapshot,
            failed:lastFailure,navigations:documentNavigations.slice(snapshotNavigationCount)}))return null;
          reloadRecovery.used=true;reloadRecovery.phase="analysis";
          const previousSnapshotId=snapshot.snapshotId,originalUrl=snapshot.url,navigationCount=documentNavigations.length;
          try{
            prepared=await prepareDocument();
            if(prepared.measured.url!==originalUrl||documentNavigations.length!==navigationCount)throw new WebCaptureError("WEB_RELOAD_CHANGED", "Источник снова изменился при повторном измерении. Захват остановлен.");
            const next=makeSnapshot(prepared);
            await fsp.writeFile(path.join(jobDir,"snapshot-reloaded.json"),JSON.stringify(next,null,2),{flag:"wx"});
            await fsp.writeFile(path.join(jobDir,"reload-recovery.json"),JSON.stringify({reason:"confirmed_same_url_cookie_reload",previousSnapshotId,snapshotId:next.snapshotId,...diagnostics()},null,2),{flag:"wx"});
            snapshot=next;baseline=measuredBaseline(prepared.measured);snapshotNavigationCount=documentNavigations.length;lastFailure=null;
            return snapshot;
          }catch(error){await recordError(error);throw error;}
        },
        async resolveRange(input) { return measureTextRange(input); },
        async resolveBlockRange(blockId) {
          const block=snapshot.blocks.find(b=>b.id===blockId);
          if(!block)throw new WebCaptureError("WEB_RANGE", "Текстовый блок отсутствует в измеренной странице.");
          // The full text comes only from our measured snapshot, never from model coordinates.
          return measureTextRange({blockId,text:block.text,occurrence:0},2000);
        },
        async capture({captureRect,filename="source.png"}) {
          captureStage="screenshot";
          if(!/^[a-z0-9_-]{1,60}\.png$/.test(filename))throw new WebCaptureError("WEB_FILENAME", "Некорректное имя изображения.");
          if(!/^analysis-[a-z0-9_-]+\.png$/.test(filename))sealed=true;
          const r=captureRect;assertCaptureBounds(r,snapshot,dpr);
          await verify("before_screenshot/"+filename);captureStage="screenshot/"+filename;
          let result;try{result=await cdp.send("Page.captureScreenshot",{format:"png",fromSurface:true,captureBeyondViewport:snapshot.captureScope!=="viewport",clip:{...r,scale:1}},sid,45000);}
          catch(error){await recordError(error);throw error;}
          const bytes=Buffer.from(result.data,"base64");if(bytes.length>32*1024*1024||bytes.toString("hex",0,8)!=="89504e470d0a1a0a")throw new WebCaptureError("WEB_PNG", "Браузер вернул неподдерживаемое изображение.");
          const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);if(Math.abs(width-r.width*dpr)>2||Math.abs(height-r.height*dpr)>2)throw new WebCaptureError("WEB_MAPPING", "Размер PNG не совпадает с измеренной областью.");
          await verify("after_screenshot/"+filename);const file=path.join(jobDir,filename);await fsp.writeFile(file,bytes,{flag:"wx"});
          return {assetId:crypto.randomUUID(),path:file,sha256:sha(bytes),width,height,captureRect:{...r},scaleX:width/r.width,scaleY:height/r.height,snapshotId:snapshot.snapshotId};
        },
        networkReport(){return {publicProxy:true,privateDestinationsBlocked:true,proxyRequests:proxy.stats.accepted,blockedRequests:blocked+proxy.stats.blocked};}
      };
    } catch(error){
      await recordError(error);
      await close();throw error;
    }
  }};
}
module.exports={createWebCapture,ChromePipe,inspectDocument,expandReadableDisclosures,rejectOptionalCookies,createCookieOverlayGuard,resolveTextRange,freezeDocumentMotion,viewportVisibility,measuredBaseline,snapshotIdentifier,assertMeasuredUnchanged,canRefreshCookieReload,claimPreparationReload,verifyAnalysisReadiness,assertCaptureBounds};
