/* global AIBrollCEP, AIBrollSpeech, AIBrollCaptions, AIBrollDialog */
(function () {
    "use strict";
    function el(name) { return document.getElementById("cap"+name); }
    function value(name) { return el(name).value; }
    var preview=null, imported=null, frame=0, index=0, playTimer=0, busy=false, cancelled=false;
    var previewInput=null, previewValid=false;
    var fonts=new Map(), previewFaces=new Map(), letterKeys=[];
    var measureContext=document.createElement("canvas").getContext("2d");
    var bundledFonts={"Montserrat-MediumItalic":"Montserrat-MediumItalic.ttf","Montserrat-SemiBold":"Montserrat-SemiBold.ttf"};
    var templates=[], lastProject="", applying=false, stylesKey="aibroll-caption-styles-v1";
    var defaults={Font:"ArialMT",Size:68,Fill:"#ffffff",Stroke:"#101010",Outline:3,Accent:"#ffce46",
        Y:80,Animation:"static",Box:false,Background:"#191919",Roundness:8,Shadow:false};
    var stock={
        "Простой":defaults,
        "Контрастный":Object.assign({},defaults,{Box:true,Outline:0,Size:74,Shadow:true}),
        "Акцент":Object.assign({},defaults,{Animation:"pop",Fill:"#ffde68",Outline:4}),
        "Мягкое появление":Object.assign({},defaults,{Animation:"fade",Outline:1}),
        "Елена":Object.assign({},defaults,AIBrollCaptions.referenceStyle("elena")),
        "Алла":Object.assign({},defaults,AIBrollCaptions.referenceStyle("alla"))
    };
    function readPrefs(key, fallback) {
        try { return JSON.parse(window.localStorage.getItem(key)) || fallback; } catch (_) { return fallback; }
    }
    var library=readPrefs(stylesKey,{version:1,custom:[],favorites:[]});
    if (library.version!==1 || !Array.isArray(library.custom) || !Array.isArray(library.favorites))
        library={version:1,custom:[],favorites:[]};
    function storeLibrary(next) {
        try { window.localStorage.setItem(stylesKey,JSON.stringify(next)); }
        catch (_) { throw Error("Не удалось сохранить оформление в профиле панели."); }
        library=next;
    }
    function rememberStyle(preset) {
        storeLibrary(Object.assign({},library,{current:style(),preset:preset||""}));
    }
    function message(text,kind) { el("Status").textContent=text; el("Status").className="status "+(kind||"info"); }
    function option(select,id,name) { var node=document.createElement("option"); node.value=id; node.textContent=name; select.appendChild(node); }
    function compKey(c) { return c.projectFile+"|"+c.compId; }
    function shape(c) { return [compKey(c),c.durationSeconds,c.frameDuration,c.width,c.height].join("|"); }
    function style() {
        var s={}; Object.keys(defaults).forEach(function (k) { s[k]=typeof defaults[k]==="boolean" ? el(k).checked : value(k); });
        if (!s.Font.trim() || !s.Size || +s.Size<4 || +s.Size>800 || !s.Outline || +s.Outline<0 || +s.Outline>50 ||
                !s.Y || +s.Y<5 || +s.Y>95) throw Error("Проверьте шрифт, размер, обводку и высоту титра.");
        s.Letter=letterKeys;
        if(AIBrollCaptions.referenceStyle(s.Animation)){
            s.Lines=+value("Lines");
            if(s.Animation==="alla"){
                s.ColumnWidth=+value("AllaWidth");
                if(!Number.isInteger(s.ColumnWidth) || s.ColumnWidth<25 || s.ColumnWidth>75)
                    throw Error("Ширина блока «Алла» должна быть от 25 до 75% кадра.");
            }
            else s.Width=+value("Width");
        }
        return s;
    }
    function widthSetting() {
        var alla=value("Animation")==="alla";
        el("WidthSetting").hidden=alla;
        el("AllaWidthSetting").hidden=!alla;
    }
    function setStyle(s) {
        el("Roundness").value=s.Roundness??8;
        Object.keys(defaults).forEach(function (k) {
            if (!Object.prototype.hasOwnProperty.call(s,k)) return;
            if (typeof defaults[k]==="boolean") el(k).checked=!!s[k]; else el(k).value=s[k];
        });
        if(Object.prototype.hasOwnProperty.call(s,"Letter")) {
            letterKeys=Array.isArray(s.Letter) ? s.Letter : [];
            el("ClearLetters").hidden=!letterKeys.length;
        }
        if(s.Animation==="alla") {
            el("AllaWidth").value=s.ColumnWidth>=25 && s.ColumnWidth<=75 ? s.ColumnWidth : stock["Алла"].ColumnWidth;
        } else if(s.Width>=4 && s.Width<=100) el("Width").value=s.Width;
        if([1,2,3].includes(+s.Lines)) el("Lines").value=s.Lines;
        widthSetting();
        if(previewInput && s.Font && !s.Animation && value("Animation")==="alla") refreshPreview();
        else draw();
    }
    function previewFont(name, accent) {
        var record=previewFaces.get(name);
        var font=fonts.get(name);
        var candidates=Array.from(new Set([name,font && font.fullName].filter(Boolean)));
        if(window.FontFace && document.fonts && (!record || (record.state!=="loaded" && record.key!==candidates.join("|")))) {
            var alias=record ? record.alias : "CaptionFont"+previewFaces.size;
            var sources=candidates.map(function(face){return "local("+JSON.stringify(face)+")";});
            if(Object.prototype.hasOwnProperty.call(bundledFonts,name)) sources.unshift('url("./fonts/'+bundledFonts[name]+'")');
            record={alias:alias,key:candidates.join("|"),state:"pending"};
            previewFaces.set(name,record);
            var face=new window.FontFace(alias,sources.join(","));
            face.load().then(function(loaded){
                if(previewFaces.get(name)!==record) return;
                document.fonts.add(loaded);
                record.state="loaded";
                if(value("Animation")==="alla" && (value("Font")===name || name===AIBrollCaptions.allaAccentFont)) refreshPreview();
                else if(value("Font")===name) draw();
            }).catch(function(){
                if(previewFaces.get(name)!==record) return;
                record.state="unavailable";
                if(value("Font")===name) draw();
            });
        }
        if(!accent) el("FontPreviewNote").hidden=!record || record.state!=="unavailable";
        if(record && record.state==="loaded") return JSON.stringify(record.alias);
        return candidates.map(function(face){return JSON.stringify(face);}).join(", ")+", Arial, sans-serif";
    }
    function allaAccentFace(name) {
        return name===stock["Алла"].Font ? previewFont(AIBrollCaptions.allaAccentFont,true) : null;
    }
    function allaMeasurement(comp, font, size) {
        return AIBrollCaptions.allaMeasure(measureContext,AIBrollCaptions.referenceSize(size,comp.width,comp.height),
            comp.width,previewFont(font),allaAccentFace(font));
    }
    function revealedCharacters(keys, elapsed, duration, text) {
        if(!keys.length || duration<=0) return text.length;
        var last=keys[keys.length-1], at=elapsed/Math.min(1,duration/last[0]), percent=last[1];
        for(var i=1;i<keys.length;i++) {
            if(at>=keys[i][0]) continue;
            var a=keys[i-1], b=keys[i];
            var amount=a[2] ? 0 : Math.max(0,(at-a[0])/(b[0]-a[0]));
            percent=a[1]+(b[1]-a[1])*amount;
            break;
        }
        var characters=Array.from(text.replace(/\n/g,""));
        var remaining=Math.floor(percent/100*characters.length+1e-6), offset=0;
        while(remaining && offset<text.length) {
            if(text[offset]!=="\n"){
                offset+=text.codePointAt(offset)>65535 ? 2 : 1;
                remaining--;
            }else offset++;
        }
        return offset;
    }
    async function chooseFont() {
        var reply=await AIBrollCEP.captionFonts();
        fonts=new Map(reply.fonts.map(function(font){return [font.name,font];}));
        if(!fonts.size) throw Error("After Effects не вернул установленных шрифтов.");
        var choices=Array.from(fonts.values()).sort(function(left,right){
            return (left.family+" "+left.face).localeCompare(right.family+" "+right.face);
        });
        var dialog=el("FontDialog"), search=el("FontSearch"), list=el("FontList"), select=el("FontSelect");
        function setSelection() { select.disabled=!list.value; }
        function render() {
            var prior=list.value||value("Font"), terms=search.value.trim().toLowerCase().split(/\s+/);
            var found=choices.filter(function(font){
                var names=[font.family,font.face,font.name,font.fullName].join(" ").toLowerCase();
                return terms.every(function(term){return names.indexOf(term)>=0;});
            });
            var items=document.createDocumentFragment();
            found.forEach(function(font){
                var label=[font.family,font.face].filter(Boolean).join(" ")||font.name;
                option(items,font.name,label);
            });
            list.textContent="";
            list.appendChild(items);
            list.value=found.some(function(font){return font.name===prior;}) ? prior : (found[0] && found[0].name || "");
            el("FontResults").textContent=found.length ? "Найдено: "+found.length : "Шрифты не найдены.";
            setSelection();
        }
        dialog.returnValue="";
        search.value="";
        list.textContent="";
        render();
        var chosen=await new Promise(function(resolve){
            search.oninput=render;
            list.onchange=setSelection;
            list.ondblclick=function(event){if(event.target.tagName==="OPTION" && list.value) dialog.close("choose");};
            dialog.onkeydown=function(event){
                if(event.key==="Enter" && (event.target===search || event.target===list)) {
                    event.preventDefault();
                    if(list.value) dialog.close("choose");
                }
                if(event.key==="ArrowDown" && event.target===search && list.value) {
                    event.preventDefault();
                    list.focus();
                }
            };
            dialog.onclose=function(){resolve(dialog.returnValue==="choose" ? list.value : "");};
            dialog.showModal();
            search.focus();
        });
        if(chosen) {
            setStyle({Font:chosen});
            rememberStyle("");
            message("Выбран шрифт "+chosen+".");
        }
    }
    function catalog(selected) {
        var select=el("Preset"), prior=selected||select.value, term=value("Filter").toLowerCase();
        select.textContent="";
        Object.keys(stock).concat(library.custom.map(function (p){return p.name;})).forEach(function (name) {
            var favorite=library.favorites.indexOf(name)>=0;
            if ((!el("OnlyFavorites").checked || favorite) && name.toLowerCase().indexOf(term)>=0)
                option(select,name,(favorite?"★ ":"")+name);
        });
        if (Array.from(select.options).some(function (o){return o.value===prior;})) select.value=prior;
        el("Favorite").textContent=library.favorites.indexOf(select.value)>=0 ? "Убрать из избранного" : "В избранное";
    }
    function playbackButton(playing) {
        var button=el("Play"), label=playing ? "Пауза" : "Воспроизвести";
        button.textContent=playing ? "Ⅱ" : "▶";
        button.setAttribute("aria-label",label);
        button.title=label;
    }
    function stop() {
        if(playTimer) window.clearInterval(playTimer);
        playTimer=0;
        playbackButton(false);
    }
    function settings(comp) {
        var alla=value("Animation")==="alla";
        return {mode:value("Mode"), work:value("Range")==="work", width:Number(value(alla ? "AllaWidth" : "Width")),lines:Number(value("Lines")),
            hold:el("Hold").checked,clean:el("Clean").checked,flatten:el("Flatten").checked,glossary:value("Glossary"),
            alla:alla,measure:alla ? allaMeasurement(comp,value("Font"),value("Size")) : null};
    }
    function mapping() {
        var t=templates.find(function (t){return t.id===+value("Template");});
        el("Mapping").hidden=!t;
        el("TemplateNote").hidden=!t;
        el("First").textContent=""; el("Second").textContent=""; option(el("Second"),0,"Один текстовый вход");
        if(t) t.fields.forEach(function(name,i){option(el("First"),i+1,name);option(el("Second"),i+1,name);});
    }
    function updateTemplates(inv) {
        var project=inv.composition.projectFile, prior=lastProject===project ? value("Template") : "0";
        var first=value("First"),second=value("Second");
        lastProject=project; templates=inv.templates; el("Template").textContent="";
        option(el("Template"),"0","Редактируемые текстовые слои");
        templates.forEach(function(t){option(el("Template"),t.id,t.name);});
        el("Template").value=templates.some(function(t){return String(t.id)===prior;}) ? prior : "0";
        mapping();
        if(value("Template")===prior && first) {el("First").value=first;el("Second").value=second;}
    }
    function updateButtons() {
        document.querySelectorAll(".captions input,.captions textarea,.captions select,.captions button").forEach(function(n) {
            if(n!==el("Cancel")) n.disabled=busy;
        });
        var incomplete=!previewValid || !preview || preview.emptyEdits>0;
        el("Create").disabled=busy || incomplete || !!previewInput?.changedSource;
        el("Replace").disabled=busy || incomplete;
        el("SaveDraft").disabled=busy || incomplete;
        el("Text").disabled=busy || incomplete || !!previewInput?.changedSource;
        el("Cancel").hidden=!applying;
        el("Review").setAttribute("aria-disabled",String(!previewValid));
        ["Prev","Next","Play","Time","Edit"].forEach(function(name){el(name).disabled=busy || !previewValid;});
        if(preview && ["active","split"].includes(preview.options.mode)) el("Edit").disabled=true;
    }
    function draw() {
        if(!preview)return;
        var cues=preview.cues, c=preview.comp, cue=cues[index], visible=frame>=cue.a && frame<cue.b;
        var canvas=el("Preview"), ctx=canvas.getContext("2d");
        var ratio=c.width*(c.pixelAspect||1)/c.height;
        var maxHeight=Math.min(360,Math.max(160,window.innerHeight-245));
        var width=Math.max(1,Math.floor(Math.min(canvas.parentElement.clientWidth,maxHeight*ratio)));
        var height=Math.max(1,Math.round(width/ratio));
        if(canvas.width!==width) canvas.width=width;
        if(canvas.height!==height) canvas.height=height;
        var scale=Math.min(width/(c.width*(c.pixelAspect||1)),height/c.height);
        var w=c.width*(c.pixelAspect||1)*scale,h=c.height*scale,x=(width-w)/2,y=(height-h)/2;
        ctx.fillStyle="#141518";ctx.fillRect(0,0,width,height);ctx.fillStyle="#343941";ctx.fillRect(x,y,w,h);
        ctx.save();ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();
        if(visible) {
            var s;
            try { s=style(); }
            catch (_) { s=defaults; }
            if(AIBrollCaptions.referenceStyle(s.Animation) && !Number(value("Template")) && preview.options.mode!=="split") {
                AIBrollCaptions.drawReference(ctx,cue.text,s,frame-cue.a,cue.b-cue.a,c.frameDuration,
                    {x:x,y:y,w:w,h:h,scale:scale,compWidth:c.width,compHeight:c.height},previewFont(s.Font),
                    s.Animation==="alla" ? allaAccentFace(s.Font) : null,cue.spans.map(function(span){
                        return [Math.max(0,Math.round(span[0]/c.frameDuration)-cue.a)*c.frameDuration,0,span[2],span[3]];
                    }));
            } else {
            var size=+s.Size*scale, lines=cue.text.split("\n");
            ctx.font=size+"px "+previewFont(s.Font);
            var mw=Math.max.apply(null,lines.map(function(t){return ctx.measureText(t).width;}));
            var cueFrames=cue.b-cue.a, animation=cueFrames<2 ? "static" : s.Animation;
            var transition=Math.min(.18,cueFrames*c.frameDuration/2);
            var shrink=Math.min(1,w*0.88/Math.max(1,mw));
            var progress=Math.min(1,(frame-cue.a)*c.frameDuration/transition);
            var center=y+h*(+s.Y/100)+(animation==="slide"?(1-progress)*size*.45:0);
            ctx.translate(width/2,center);
            var animScale=animation==="pop"?0.86+0.14*progress:1;ctx.scale(shrink*animScale,shrink*animScale);
            if(animation==="fade")ctx.globalAlpha=cueFrames>=4
                ? Math.min(progress,(cue.b-frame)*c.frameDuration/transition) : progress;
            var lineH=size*1.18;
            if(s.Box){
                const bw=mw+28*scale,bh=lineH*lines.length+18*scale,r=Math.min(bw/2,bh/2,s.Roundness*scale);
                ctx.fillStyle=s.Background;ctx.beginPath();ctx.moveTo(-bw/2+r,-bh/2);
                ctx.arcTo(bw/2,-bh/2,bw/2,bh/2,r);ctx.arcTo(bw/2,bh/2,-bw/2,bh/2,r);
                ctx.arcTo(-bw/2,bh/2,-bw/2,-bh/2,r);ctx.arcTo(-bw/2,-bh/2,bw/2,-bh/2,r);
                ctx.closePath();ctx.fill();
            }
            ctx.textBaseline="middle";var offset=0, sec=frame*c.frameDuration;
            var letterEnd=preview.options.mode==="split" || Number(value("Template"))
                ? cue.text.length : revealedCharacters(letterKeys,(frame-cue.a)*c.frameDuration,(cueFrames-1)*c.frameDuration,cue.text);
            var active=cue.spans.find(function(v){return v[0]<=sec && sec<v[1];});
            lines.forEach(function(t,i){
                var left=-ctx.measureText(t).width/2, top=(i-(lines.length-1)/2)*lineH;
                var fullLength=t.length;
                if(preview.options.mode==="split"){
                    var visibleEnd=0;
                    cue.spans.forEach(function(v){if(v[0]<=sec)visibleEnd=v[3];});
                    t=t.slice(0,Math.max(0,visibleEnd-offset));
                }
                t=t.slice(0,Math.max(0,letterEnd-offset));
                if(s.Shadow){ctx.shadowColor="rgba(0,0,0,.7)";ctx.shadowOffsetY=2;ctx.shadowBlur=2;}
                if(+s.Outline){ctx.strokeStyle=s.Stroke;ctx.lineWidth=+s.Outline*scale;ctx.strokeText(t,left,top);}
                ctx.fillStyle=s.Fill;ctx.fillText(t,left,top);
                ctx.shadowColor="transparent";
                if(preview.options.mode==="active" && active && active[2]>=offset && active[2]<offset+t.length){
                    var a=active[2]-offset;ctx.fillStyle=s.Accent;
                    ctx.fillText(t.slice(a,active[3]-offset),left+ctx.measureText(t.slice(0,a)).width,top);
                }
                offset+=fullLength+1;
            });
            }
        }
        ctx.restore();
        el("Time").value=frame;
        el("Counter").textContent=(index+1)+" / "+cues.length+" · "+((frame*c.frameDuration)).toFixed(2)+" с";
    }
    function locate(n) {
        if(!preview)return;
        frame=Math.round(Math.max(preview.cues[0].a,Math.min(preview.cues[preview.cues.length-1].b-1,n)));
        var lo=0,hi=preview.cues.length;
        while(lo+1<hi){var mid=Math.floor((lo+hi)/2);if(preview.cues[mid].a<=frame)lo=mid;else hi=mid;}
        index=lo;el("Edit").value=preview.cues[index].text;draw();
    }
    function startPlayback() {
        var end=preview.cues[preview.cues.length-1].b;
        var initial=frame, started=Date.now();
        playbackButton(true);
        playTimer=window.setInterval(function(){
            var next=initial+Math.floor((Date.now()-started)/1000/preview.comp.frameDuration);
            locate(next);
            if(next>=end-1) stop();
        },35);
    }
    async function speechInputs() {
        var input=await AIBrollSpeech.planningInputs(true);
        var layer=input.aeContext.layer;
        return {source:input.alignment, key:JSON.stringify([input.alignment.sourceText,input.alignment.phrases,input.alignment.words,input.alignment.audio]),
            comp:input.aeContext.composition,clip:layer && {start:layer.inPoint,end:layer.outPoint,layerId:layer.id,speechStamp:input.aeContext.speechStamp}};
    }
    async function prepare(inventory,allowSync) {
        var previous=previewInput;
        previewInput=null; previewValid=false; updateButtons();
        var inv=inventory || await AIBrollCEP.captionInventory(), c=inv.composition, source, stamp, clip;
        updateTemplates(inv);
        if(value("Source")==="speech") {
            if(allowSync){
                var selected=await AIBrollCEP.getSelectedSpeechLayer(true);
                if(shape(c)!==shape(selected.composition))throw Error("Изменилась композиция. Повторите предпросмотр.");
                message("Проверяю речь выбранного слоя…");
                if(!await AIBrollSpeech.ensureCaptionSpeech(selected)){
                    message("Подготовка отменена. Титры оставлены без изменений.");return;
                }
            }
            var data=await speechInputs();
            if(shape(c)!==shape(data.comp))throw Error("Изменилась композиция. Повторите предпросмотр.");
            source=data.source; stamp=data.key; clip=data.clip;
        } else {
            if(!imported || imported.key!==compKey(c))throw Error("Выберите файл субтитров для текущей композиции.");
            source=imported.rows; stamp=imported;
            clip=inv.selectedVideo || {start:source[0].start,end:source[source.length-1].end,layerId:0};
        }
        if(!clip || !Number.isFinite(clip.start) || !Number.isFinite(clip.end)) throw Error("Не удалось определить границы ролика.");
        clip={start:Math.max(0,clip.start),end:Math.min(c.durationSeconds,clip.end),layerId:clip.layerId,speechStamp:clip.speechStamp};
        if(clip.end<=clip.start) throw Error("Ролик находится за границами композиции.");
        var edits=previous && shape(previous.comp)===shape(c) && previous.stamp===stamp ? previous.edits : new Map();
        previewInput={comp:c,source:source,stamp:stamp,edits:edits,clip:clip,
            speechStamp:value("Source")==="speech"?window.AIBrollSpeechLayer?.stamp():null};
        if(clip.speechStamp && inv.rows.length){
            try{
                var priorSource=window.localStorage.getItem("aibroll-caption-source:"+compKey(c));
                previewInput.changedSource=!!priorSource && priorSource!==clip.speechStamp;
            }catch(_){}
        }
        refreshPreview();
    }
    function refreshPreview() {
        if(!previewInput) return;
        var wasPlaying=!!playTimer;
        stop();
        var input=previewInput, c=input.comp, options=settings(c), doc;
        options.clip=input.clip;
        try { doc=AIBrollCaptions.makeDocument(input.source,c,options); }
        catch(error) {
            previewValid=false;
            message(error.message,"error");
            updateButtons();
            return;
        }
        var priorFrame=preview && shape(preview.comp)===shape(c) && preview.stamp===input.stamp ? frame : doc.cues[0].a;
        var original=doc.cues.map(function(cue){return cue.text;});
        var originalSpans=doc.cues.map(function(cue){return cue.spans;});
        if(options.mode==="phrase" || options.mode==="word") doc.cues.forEach(function(cue){
            var edit=input.edits.get(cue.id);
            if(edit && (edit.from===cue.text || options.alla && AIBrollCaptions.allaText(edit.from,options.width,options.measure)===cue.text)){
                var next=options.alla ? AIBrollCaptions.allaText(edit.to,options.width,options.measure) : edit.to;
                if(next!==cue.text) cue.spans=[];
                cue.text=next;
            }
        });
        preview={comp:c,cues:doc.cues,original:original,originalSpans:originalSpans,options:options,stamp:input.stamp,
            emptyEdits:doc.cues.filter(function(cue){return !cue.text.trim();}).length};
        previewValid=true;
        el("Warnings").hidden=!doc.warnings.length;
        el("WarningList").textContent=doc.warnings.join("\n");
        el("Empty").hidden=true;
        el("Review").hidden=false;el("Time").min=doc.cues[0].a;el("Time").max=doc.cues[doc.cues.length-1].b-1;
        locate(priorFrame);updateButtons();
        if(wasPlaying && frame<doc.cues[doc.cues.length-1].b-1) startPlayback();
        if(preview.emptyEdits) message("Заполните пустые реплики перед сохранением или вставкой.","error");
        else if(input.changedSource)message("Для нового слоя подготовлено реплик: "+doc.cues.length+". Нажмите «Заменить титры», чтобы обновить старый набор.");
        else message(c.compName+" · "+doc.cues.length+" реплик"+
            (doc.warnings.length?" · Проверить: "+doc.warnings.length:""));
    }
    async function loadFile(file) {
        if(!file)return;
        previewInput=null; previewValid=false; imported=null; updateButtons();
        if(file.size>1024*1024)throw Error("Максимальный размер файла — 1 МБ.");
        var inv=await AIBrollCEP.captionInventory();
        var text=await new Promise(function(resolve,reject){var reader=new FileReader();reader.onload=function(){resolve(reader.result);};
            reader.onerror=function(){reject(Error("Не удалось прочитать файл."));};reader.readAsText(file,"UTF-8");});
        imported={key:compKey(inv.composition),rows:AIBrollCaptions.parseFile(file.name,text),name:file.name};
        await prepare(inv);
    }
    var draftFields=["Source","Mode","Range","Width","Lines","Hold","Clean","Flatten","Glossary","Nested","Root"];
    function draftKey(c) { return "aibroll-caption-draft-v1:"+compKey(c); }
    async function saveDraft() {
        var inv=await AIBrollCEP.captionInventory();
        if(!preview || shape(inv.composition)!==shape(preview.comp))throw Error("Подготовьте предпросмотр этой композиции.");
        var key=draftKey(preview.comp), previous=window.localStorage.getItem(key);
        if(previous && !await AIBrollDialog.confirm("Заменить черновик композиции «"+preview.comp.compName+"»?",
            {title:"Черновик субтитров",acceptLabel:"Сохранить"}))return;
        var fields={}, edits=[];
        draftFields.forEach(function(k){fields[k]=el(k).type==="checkbox"?el(k).checked:value(k);});
        preview.cues.forEach(function(cue,i){
            if(cue.text!==preview.original[i]) edits.push({id:cue.id,from:preview.original[i],to:cue.text,a:cue.a,b:cue.b});
        });
        var data=JSON.stringify({version:1,shape:shape(preview.comp),fields:fields,style:style(),edits:edits,
            file:value("Source")==="file"?imported:null,template:value("Template"),first:value("First"),second:value("Second")});
        if(window.localStorage.getItem(key)!==previous) throw Error("Черновик изменился в другой панели. Откройте его перед сохранением.");
        try{window.localStorage.setItem(key,data);}catch(e){throw Error("Не удалось сохранить черновик. Проверьте свободное место в хранилище панели.");}
        message("Черновик сохранён для этой композиции на этом компьютере.","success");
    }
    async function loadDraft() {
        var inv=await AIBrollCEP.captionInventory(), c=inv.composition, draft=readPrefs(draftKey(c),null);
        if(!draft || draft.version!==1 || draft.shape!==shape(c))throw Error("Для текущих параметров композиции нет сохранённого черновика.");
        if(preview && !await AIBrollDialog.confirm("Заменить текущий предпросмотр сохранённым черновиком?",{title:"Открыть черновик",acceptLabel:"Открыть"}))return;
        draftFields.forEach(function(k){if(el(k).type==="checkbox")el(k).checked=draft.fields[k]===true;else el(k).value=draft.fields[k];});
        imported=draft.file;el("Import").hidden=value("Source")!=="file";updateTemplates(inv);
        if(draft.template && draft.template!=="0" && !templates.some(function(t){return String(t.id)===draft.template;}))
            throw Error("Исходный шаблон черновика больше не найден в проекте.");
        el("Template").value=draft.template||"0";mapping();el("First").value=draft.first;el("Second").value=draft.second;
        previewInput=null;
        setStyle(Object.assign({Letter:[]},draft.style));await prepare();
        if(!previewValid) return;
        var edits=new Map(draft.edits.map(function(e){return [e.id,e];})), restored=0;
        preview.cues.forEach(function(cue){
            var e=edits.get(cue.id);
            if(e && cue.text===e.from && cue.a===e.a && cue.b===e.b){
                previewInput.edits.set(cue.id,{from:e.from,to:e.to});
                restored++;
            }
        });
        refreshPreview();
        message("Черновик открыт. Реплик: "+preview.cues.length+". Восстановлено правок: "+restored+" из "+edits.size+".");
    }
    async function apply(operation,automatic) {
        var inv=await AIBrollCEP.captionInventory(), c=inv.composition, s=style(), wanted=value("Scope");
        var replacing=operation==="replace", creating=operation==="create" || replacing;
        var usesPreview=operation==="text" && !automatic || creating;
        var template=Number(value("Template")||0), first=Number(value("First")||1), second=Number(value("Second")||0);
        var opts=usesPreview && preview && preview.options, nested=inv.rows.length || inv.root || inv.nested ? inv.nested : el("Nested").checked;
        var rows=[], native=new Map(inv.rows.map(function(r){return [r.id,r];})), done=0;
        var reference=AIBrollCaptions.referenceStyle(s.Animation);
        if(creating && (s.Letter.length || reference) && (template || opts && opts.mode==="split"))
            throw Error("Для анимации букв выберите текстовые слои и разбивку без отдельных слоёв слов.");
        function within(r){return wanted!=="selected" || r.selected;}
        if(usesPreview) {
            if(!replacing && previewInput?.changedSource)throw Error("У прежних титров другой источник. Нажмите «Заменить титры».");
            if(!previewValid || !preview || shape(c)!==shape(preview.comp))throw Error("Подготовьте предпросмотр для активной композиции.");
            if(opts.work && (c.workAreaStart!==preview.comp.workAreaStart || c.workAreaDuration!==preview.comp.workAreaDuration))
                throw Error("Рабочая область изменилась. Подготовьте предпросмотр заново.");
            if(value("Source")==="speech" && (await speechInputs()).key!==preview.stamp)throw Error("Речь изменилась. Обновите предпросмотр.");
            if(template && ["active","split"].includes(opts.mode)) throw Error("Для анимации по времени слов выберите текстовые слои.");
            if(template && (!first || first===second)) throw Error("Выберите разные опубликованные текстовые входы.");
            AIBrollCaptions.layerCues(preview.cues,opts.mode,c.frameDuration).forEach(function(cue){
                var old=replacing ? null : native.get(cue.id);
                if(creating ? !old : old && within(old))rows.push(Object.assign({},cue,{nativeId:old?old.nativeId:0,template:old?old.template:template}));
            });
        } else if(automatic?.changes){
            rows=automatic.changes.map(function(edit){
                var r=native.get(edit.id);
                if(!r || r.template || r.text!==edit.from)throw Error("Текст изменился или создан шаблоном.");
                return Object.assign({},r,{text:edit.to,spans:[]});
            });
        } else rows=inv.rows.filter(function(r){return within(r) && (operation!=="style" || !r.template);}).map(function(r){return Object.assign({text:" ",spans:[]},r);});
        if(automatic?.selection!==undefined && rows.map(r=>r.nativeId).sort().join(",")!==automatic.selection)
            throw Error("Изменилось выделение титров. Оформление не изменено.");
        if(operation==="style" && (s.Letter.length || reference) && rows.some(function(r){return /^s/.test(r.id);}))
            throw Error("Анимация букв применяется к титрам без разделения на отдельные слои слов.");
        if(!rows.length && !(operation==="remove" && !inv.rows.length && (inv.root || inv.nested))) {
            message(operation==="create"?"Все реплики из предпросмотра уже есть в AE. Для правок нажмите «Обновить текст».":"Подходящие слои не найдены.");return;
        }
        var labels={create:"Создать",replace:"Заменить",text:"Обновить текст",style:"Применить оформление",remove:"Удалить"};
        if(automatic){
            automatic.check();
            if(inventoryKey(inv)!==automatic.token || (operation==="create" && (inv.root || inv.rows.length)))
                throw Error("Титры изменились. Проверьте их в полном режиме.");
        }
        if(!automatic && !replacing && !await AIBrollDialog.confirm(c.compName+" · "+labels[operation]+" · реплик: "+rows.length+".",
                {title:"Субтитры в After Effects",acceptLabel:labels[operation]}))return;
        if(!automatic && replacing && previewInput?.changedSource && !await AIBrollDialog.confirm(
            "Заменить титры прежнего источника? Ручные правки в них будут заменены.",{acceptLabel:"Заменить титры"}))return;
        if(!automatic && usesPreview && value("Source")==="speech" && (await speechInputs()).key!==preview.stamp)
            throw Error("Речь изменилась во время подтверждения. Обновите предпросмотр.");
        var clip=creating && opts.clip;
        var range=clip ? [clip.start,clip.end,clip.layerId] : [];
        if(clip && opts.work) range.push(c.workAreaStart,c.workAreaDuration);
        applying=!replacing; updateButtons();
        var timingById=new Map(operation==="style" && previewValid && shape(preview.comp)===shape(c)
            ? preview.cues.map(function(cue){return [cue.id,cue];}) : []);
        async function batch(action,part) {
            if(automatic)automatic.check();
            var payload=part.map(function(r){
                var alla=s.Animation==="alla" && action!=="remove" && action!=="finish";
                var text=alla && action==="style" ? AIBrollCaptions.allaText(r.text,s.ColumnWidth,allaMeasurement(c,s.Font,s.Size)) : r.text;
                var accents=alla ? AIBrollCaptions.referenceAccents(text) : [];
                var timed=timingById.get(r.id);
                var spans=alla && timed && timed.a===r.a && timed.b===r.b && timed.text===text ? timed.spans : r.spans;
                var row=[r.id,r.a,r.b,encodeURIComponent(text),spans.map(function(v){return v.join(",");}).join(";"),r.nativeId||0,r.template||0,encodeURIComponent(r.layoutText||""),r.offset||0];
                if(alla) row.push(accents.map(function(range){return range.join(",");}).join(";"),action==="style" ? encodeURIComponent(r.text) : "");
                return row.join("\t");
            }).join("\n");
            await AIBrollCEP.captionBatch([c.compId,c.projectFile,action,nested?"nested":"flat",el("Root").checked?1:0,
                s.Font,reference?Math.max(4,AIBrollCaptions.referenceSize(s.Size,c.width,c.height)):s.Size,s.Fill,s.Stroke,s.Outline,+s.Y/100,s.Animation,s.Accent,s.Box?1:0,s.Background,s.Shadow?1:0,
                template,first,second,c.durationSeconds,c.frameDuration,c.width,c.height,payload,(automatic?.decorate??el("Decorate").checked)?1:0,
                s.Letter.map(function(key){return key.join(",");}).join(";"),s.ColumnWidth||0,
                range.join("\t"),replacing || automatic && (operation==="style" || operation==="text") ? inv.setToken : "",clip && clip.speechStamp || "",s.Roundness]);
        }
        try {
            if(replacing || automatic && (operation==="style" || operation==="text")) {
                message(replacing?"Замена титров в AE…":labels[operation]+" в AE…");
                await batch(operation,rows);
                done=rows.length;
            } else for(var i=0;i<rows.length && !cancelled;i+=20){
                var part=rows.slice(i,i+20); await batch(operation,part);done+=part.length;
                message(labels[operation]+": "+done+" / "+rows.length);
                await new Promise(function(r){window.setTimeout(r,0);});
            }
        } catch(failure) {
            var remaining;
            try { remaining=await AIBrollCEP.captionInventory(); } catch(_) {}
            throw Error(failure.message + (remaining && shape(remaining.composition)===shape(c)
                ? " Проверено в AE: "+remaining.rows.length+" субтитров."
                : " Проверьте слои в исходной композиции."));
        }
        if(operation==="remove" && !cancelled)await batch("finish",[]);
        var checked=await AIBrollCEP.captionInventory();
        if(shape(c)!==shape(checked.composition))throw Error("После команды открыта другая композиция. Вернитесь для проверки.");
        var result=new Map(checked.rows.map(function(r){return [r.id,r];}));
        if((replacing && result.size!==rows.length) || rows.slice(0,done).some(function(r){
            var l=result.get(r.id);return operation==="remove"?!!l:!l || (automatic?.changes && l.text!==r.text) || (creating && (l.a!==r.a || l.b!==r.b));
        }))throw Error("Проверка слоёв после команды не совпала. Обновите предпросмотр.");
        if(!cancelled && (creating || !checked.rows.length)){
            try{
                var binding="aibroll-caption-source:"+compKey(c);
                if(creating && clip.speechStamp)window.localStorage.setItem(binding,clip.speechStamp);
                else window.localStorage.removeItem(binding);
            }catch(_){}
            if(previewInput)previewInput.changedSource=false;
        }
        message((cancelled?"Остановлено. ":"Готово. ")+labels[operation]+": "+done+". Субтитров в AE: "+checked.rows.length+".","success");
    }
    function inventoryKey(inv){return JSON.stringify([shape(inv.composition),inv.setToken,inv.rows.map(function(r){return [r.id,r.text,r.font];})]);}
    function presetStyle(name){
        return library.custom.find(p=>p.name===name)?.style || (Object.prototype.hasOwnProperty.call(stock,name)&&stock[name]);
    }
    function saveCustom(n,current){
        const entry={name:n,style:current},custom=library.custom.some(p=>p.name===n)
            ?library.custom.map(p=>p.name===n?entry:p):library.custom.concat(entry);
        storeLibrary(Object.assign({},library,{custom,current,preset:n}));catalog(n);
    }
    async function chatStyle(step,rows=[]){
        const opts=Object.fromEntries(step.options.map(o=>[o.name,o.value])), name=step.target.trim();
        const base=opts.base||name, old=presetStyle(base);
        if(opts.base&&!old)throw Error("Нет стиля «"+base+"».");
        const custom=!!name&&(!presetStyle(name)||step.options.length>0||step.value==="save");
        if(custom&&(Object.prototype.hasOwnProperty.call(stock,name)||/[\x00-\x1f]/.test(name)))
            throw Error("Выберите другое имя для своего стиля.");
        const s=Object.assign({Letter:[],Roundness:8},old||(custom?{...defaults,Outline:0,Y:89}:style()));
        // A picker choice in AE can differ from the last saved panel defaults.
        if(step.value==="style" && !base && !opts.font){
            const live=new Set(rows.filter(r=>!r.template && r.font).map(r=>r.font));
            if(live.size===1)s.Font=live.values().next().value;
            if(live.size>1)throw Error("В титрах несколько шрифтов. Чтобы сохранить их, оформите группы отдельно в полном режиме.");
        }
        const ranges={size:[4,800],y:[5,95],outline:[0,50],roundness:[0,200]};
        for(const [key,val] of Object.entries(opts)){
            if(key==="base")continue;
            const prop=key[0].toUpperCase()+key.slice(1);
            if(key==="font"){
                const norm=t=>String(t||"").toLowerCase().replace(/рубик/g,"rubik").replace(/бол[дт]|жирный/g,"bold").replace(/[\s_-]/g,"");
                const {fonts}=await AIBrollCEP.captionFonts();
                const exact=fonts.find(f=>f.name===val);
                const matches=exact?[exact]:fonts.filter(f=>[f.name,f.fullName,f.family+" "+f.face].some(x=>norm(x)===norm(val)));
                if(matches.length!==1)throw Object.assign(Error("AE не нашёл однозначное начертание «"+val+"». Выберите замену ниже."),{fonts});
                s.Font=matches[0].name;
            }else if(Object.prototype.hasOwnProperty.call(ranges,key)){
                const [a,b]=ranges[key];if(!val.trim()||!(+val>=a&&+val<=b))throw Error("Недопустимое значение "+key);
                s[prop]=+val;
            }else if(["fill","stroke","background"].includes(key)&&/^#[0-9a-f]{6}$/i.test(val)){
                s[prop]=val;if(key==="background"&&!opts.box)s.Box=true;
            }else if(["box","shadow"].includes(key)&&/^(true|false)$/.test(val))s[prop]=val==="true";
            else if(key==="animation"&&/^(static|slide|fade|pop|elena|alla)$/.test(val)){s.Animation=val;s.Letter=[];}
            else throw Error("Проверьте настройку "+key);
        }
        if(step.value!=="save" && !opts.font){
            const {fonts}=await AIBrollCEP.captionFonts();
            if(!fonts.some(f=>f.name===s.Font))throw Object.assign(Error("В AE отсутствует "+s.Font+". Выберите замену ниже."),{fonts});
        }
        const decorate=!!base || step.value!=="style" || ["background","box","roundness","shadow","animation"].some(k=>k in opts);
        return {name,s,custom,overwrite:custom&&!!presetStyle(name),mode:step.value,decorate};
    }
    window.AIBrollAutoCaptions={
        chatCheckpoint(){
            const previous=style(),preset=value("Preset"),before=library;
            return ()=>{
                const after=library;
                return verifyOnly=>{
                    if(before!==after && library!==after)throw Error("Библиотека стилей изменилась. Проверьте пресеты.");
                    if(verifyOnly)return;
                    if(before!==after)storeLibrary(before);
                    setStyle(previous);catalog(preset);
                };
            };
        },
        chatStyle,
        async applyChat(spec,target,check,token){
            if(busy)throw Error("Дождитесь завершения операции с титрами.");
            const {name,s,custom,mode}=spec;
            if(mode==="replace")await this.write(name,target,check,true,token,s);
            else if(mode==="style"){
                busy=true;cancelled=false;stop();updateButtons();
                const scope=el("Scope").value;
                try{
                    if(spec.selected && !(await AIBrollCEP.captionInventory()).rows.some(r=>r.selected&&!r.template))
                        throw Error("Снято выделение титров. Оформление не изменено.");
                    setStyle(s);el("Scope").value=spec.selected?"selected":"all";
                    await apply("style",{token,check,decorate:spec.decorate,selection:spec.selection});
                }finally{el("Scope").value=scope;busy=false;applying=false;updateButtons();}
            }
            if(mode!=="save"){
                const inv=await AIBrollCEP.captionInventory();target(inv);
                if(!inv.rows.some(r=>!r.template))throw Error("AE не подтвердил обновление текстовых слоёв.");
                if(AIBrollCEP.verifyChatCaptions)await AIBrollCEP.verifyChatCaptions(inv.composition,s,spec);
            }
            if(custom){saveCustom(name,s);setStyle(s);}
        },
        key:inventoryKey,
        correct:async function(changes,token,check){
            if(busy)throw Error("Дождитесь завершения работы с титрами.");
            busy=true;cancelled=false;stop();updateButtons();
            try{await apply("text",{changes:changes,token:token,check:check});}
            finally{busy=false;applying=false;updateButtons();}
        },
        presets:function(){return Object.keys(stock).concat(library.custom.map(function(p){return p.name;}));},
        write:async function(name,target,check,replace,expectedToken,override){
            if(busy)throw Error("Субтитры уже обрабатываются.");
            busy=true;cancelled=false;stop();updateButtons();
            try {
                var inv=await AIBrollCEP.captionInventory();
                target(inv);
                if(!replace && (inv.root || inv.rows.length))return false;
                if(replace && inventoryKey(inv)!==expectedToken)throw Error("Титры изменились. Проверьте их и повторите.");
                var selected=override||presetStyle(name);
                if(!selected)throw Error("Выберите существующий стиль субтитров.");
                el("Source").value="speech";el("Import").hidden=true;
                el("Range").value="all";el("Mode").value="phrase";el("Template").value="";
                // Auto creates captions before Motion. Keep stock captions below
                // the face in a portrait split without overriding a saved style.
                var automaticStyle=Object.assign({Letter:[]},selected);
                if(stock[name]===selected && selected.Y===80 && inv.composition.height>inv.composition.width)
                    automaticStyle.Y=89;
                setStyle(automaticStyle);catalog(name);
                await prepare(inv);
                if(!previewValid || !preview?.cues.length)throw Error("Не удалось собрать титры. Проверьте текст в полном режиме.");
                // Even for an empty inventory stage all cues as one guarded AE operation.
                // A stop between ordinary 20-row batches must not leave a partial set.
                await apply("replace",{token:inventoryKey(inv),check:check});
                return true;
            }finally{busy=false;applying=false;updateButtons();}
        }
    };
    async function run(fn) {
        if(busy)return;busy=true;cancelled=false;stop();updateButtons();
        try{await fn();}catch(e){message(e.message || String(e),"error");}
        finally{busy=false;applying=false;updateButtons();}
    }
    function start() {
        function click(k,fn){el(k).addEventListener("click",function(){void run(fn);});}
        if(library.current) {
            var current=library.current, preset=library.preset;
            if((preset==="Алла" && current.Font==="ArialMT") || (preset==="Елена" && current.Font==="Arial-BoldMT"))
                current=Object.assign({},current,{Font:stock[preset].Font});
            setStyle(current);
        }
        catalog(library.preset);
        ["Mode","Range","Width","AllaWidth","Lines","Hold","Clean","Flatten","Glossary"].forEach(function(k){
            el(k).addEventListener("input",refreshPreview);
        });
        el("Source").addEventListener("input",function(){
            el("Import").hidden=value("Source")!=="file";
            if(preview || previewInput) void run(prepare);
        });
        Object.keys(defaults).forEach(function(k){
            el(k).addEventListener("input",function(){
                if(k==="Animation") widthSetting();
                if(previewInput && (k==="Animation" || value("Animation")==="alla" && (k==="Font" || k==="Size")))
                    refreshPreview();
                else draw();
            });
            el(k).addEventListener("change",function(){
                try{rememberStyle("");}catch(e){message(e.message,"error");}
            });
        });
        el("Preset").addEventListener("change",function(){var n=value("Preset"),custom=library.custom.find(function(p){return p.name===n;});
            if(!custom && !Object.prototype.hasOwnProperty.call(stock,n))return;
            var selected=custom?custom.style:stock[n];
            if(AIBrollCaptions.referenceStyle(selected.Animation) && value("Mode")==="split") el("Mode").value="phrase";
            setStyle(Object.assign({Letter:[]},selected));catalog(n);
            refreshPreview();
            try{rememberStyle(n);}catch(e){message(e.message,"error");}});
        el("Filter").addEventListener("input",function(){catalog();});el("OnlyFavorites").addEventListener("change",function(){catalog();});
        click("SaveStyle",async function(){var n=value("StyleName").trim();if(!n || Object.prototype.hasOwnProperty.call(stock,n))throw Error("Введите новое название стиля.");
            var found=library.custom.find(function(p){return p.name===n;});
            if(found && !await AIBrollDialog.confirm("Перезаписать стиль «"+n+"»?",{title:"Свой стиль",acceptLabel:"Сохранить"}))return;
            saveCustom(n,style());message("Стиль сохранён.");});
        click("Favorite",function(){var n=value("Preset");if(!n)return;var i=library.favorites.indexOf(n);
            var favorites=i===-1 ? library.favorites.concat(n) : library.favorites.filter(function(name){return name!==n;});
            storeLibrary(Object.assign({},library,{favorites:favorites}));catalog(n);});
        click("Copy",async function(){var inv=await AIBrollCEP.captionInventory(), s=inv.selectedStyle;
            if(!s)throw Error("Выделите один текстовый слой в AE.");
            var copied={Font:s.font,Size:s.size,Fill:s.fill,Stroke:s.stroke,Outline:s.outline,Box:!!s.background,Shadow:s.shadow===true};
            if(s.background) copied.Background=s.background;
            if(s.accent) copied.Accent=s.accent;
            setStyle(copied);rememberStyle("");
            message("Оформление выделенного слоя скопировано в панель.");});
        click("CopyLetters",async function(){
            var result=await AIBrollCEP.captionLetterStyle();
            setStyle({Letter:result.letterKeys});
            rememberStyle("");
            message("Анимация букв скопирована. Чтобы добавить её в свой пресет, нажмите «Сохранить стиль».");
        });
        click("ClearLetters",function(){
            setStyle({Letter:[]});
            rememberStyle("");
            message("Анимация букв убрана из текущего оформления.");
        });
        el("ChooseFont").addEventListener("click",async function(){
            await run(chooseFont);
            el("ChooseFont").focus();
        });
        click("Templates",async function(){var inv=await AIBrollCEP.captionInventory();updateTemplates(inv);message("Шаблонов с опубликованными параметрами: "+inv.templates.length+".");});
        el("Template").addEventListener("change",mapping);
        el("File").addEventListener("change",function(){var f=el("File").files[0];el("File").value="";void run(function(){return loadFile(f);});});
        el("Import").addEventListener("dragover",function(e){e.preventDefault();});
        el("Import").addEventListener("drop",function(e){e.preventDefault();var f=e.dataTransfer.files[0];void run(function(){return loadFile(f);});});
        window.addEventListener("aibroll:source",function(){
            if(!previewInput?.speechStamp || previewInput.speechStamp===window.AIBrollSpeechLayer.stamp())return;
            stop();previewInput=null;previewValid=false;
            el("Review").hidden=true;el("Empty").hidden=false;
            message("Источник или его время изменились. Нажмите «Предпросмотр» для нового слоя.");
            updateButtons();
        });
        click("Prepare",function(){return prepare(null,true);});click("Create",function(){return apply("create");});click("Replace",function(){return apply("replace");});
        click("Style",function(){return apply("style");});
        click("SaveDraft",saveDraft);click("LoadDraft",loadDraft);
        click("Text",function(){return apply("text");});click("Delete",function(){return apply("remove");});
        el("Cancel").addEventListener("click",function(){cancelled=true;});
        el("Time").addEventListener("input",function(){stop();locate(Number(value("Time")));});
        ["Prev","Next"].forEach(function(k){el(k).addEventListener("click",function(){stop();locate(preview.cues[Math.max(0,Math.min(preview.cues.length-1,index+(k==="Prev"?-1:1)))].a);});});
        el("Edit").addEventListener("input",function(){
            if(!previewValid || ["active","split"].includes(preview.options.mode)) return;
            var cue=preview.cues[index], text=value("Edit"), wasEmpty=!cue.text.trim(), isEmpty=!text.trim();
            cue.text=preview.options.alla ? AIBrollCaptions.allaText(text,preview.options.width,preview.options.measure) : text;
            var original=preview.original[index];
            cue.spans=cue.text===original ? preview.originalSpans[index] : [];
            if(text===original) previewInput.edits.delete(cue.id);
            else previewInput.edits.set(cue.id,{from:original,to:text});
            preview.emptyEdits=(preview.emptyEdits||0)+Number(isEmpty)-Number(wasEmpty);
            if(preview.emptyEdits) message("Заполните пустые реплики перед сохранением или вставкой.","error");
            else if(wasEmpty) message("Текст реплики обновлён в предпросмотре.");
            updateButtons();
            draw();
        });
        el("Play").addEventListener("click",function(){
            if(playTimer){stop();return;}var end=preview.cues[preview.cues.length-1].b;
            if(frame>=end-1)locate(preview.cues[0].a);
            startPlayback();
        });
        updateButtons();
        window.addEventListener("resize",function(){if(preview)draw();});
        window.addEventListener("pagehide",stop);
    }
    document.addEventListener("DOMContentLoaded",start);
}());
