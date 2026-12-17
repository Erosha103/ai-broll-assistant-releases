/* global AIBrollProfile,AIBrollHelper,AIBrollCEP,AIBrollSpeech,AIBrollAutoSpeed,AIBrollAutoCaptions,AIBrollAutoPlan,AIBrollDialog */
(function(){
    "use strict";
    const el=id=>document.getElementById(id), ui=name=>el("auto"+name);
    const prefix="aibroll:auto:1:";
    let running=false,stopped=false,recording=null,proposal=null,scope="",draftScope="",history=[],conversation="",assembling=false;
    const defaults={rate:"1.1",lang:"ru"};
    function load(key,fallback){
        try{return JSON.parse(localStorage.getItem(prefix+key))??fallback;}catch(_){return fallback;}
    }
    function save(key,value){localStorage.setItem(prefix+key,JSON.stringify(value));}
    function status(text,percent){
        ui("Status").textContent=text;
        ui("Status").classList.toggle("problem",percent===-1);
        ui("Progress").hidden=!(percent>=0 && percent<100);
        if(!ui("Progress").hidden)ui("Progress").value=percent;
    }
    function check(){if(stopped)throw Error("Остановлено.");}
    function enabled(){
        const online=AIBrollHelper.isConnected(),client=AIBrollProfile.client();
        ui("Connection").textContent=online?"● Подключено":"○ Нет связи с Helper";
        ui("Connection").classList.toggle("online",online);
        const locked=running || !!recording;
        window.AIBrollSpeechLayer?.lock(locked);
        el("lessonSave").disabled=locked;
        el("lessonRemove").disabled=locked;
        const missing=!window.AIBrollSpeechLayer?.ready();
        const adding=!ui("Add").hidden;
        ui("Listen").disabled=locked || missing || !online;
        ui("Model").disabled=ui("Effort").disabled=locked || fetchingModels;
        ui("Create").disabled=ui("Cancel").disabled=locked;
        el("fullView").disabled=locked;
        ["Client","Rate","Preset","Lang","Style","Profile","Read","Text","Prompt","Dismiss"].forEach(n=>ui(n).disabled=locked);
        ui("Client").disabled=locked || el("editClient").disabled;
        ui("Style").disabled=locked || el("editStyle").disabled;
        ["Run","Rewrite","Send","Apply"].forEach(n=>ui(n).disabled=locked || adding || !client || !online ||
            (missing && (n==="Run" || n==="Rewrite")) || (fetchingModels && n==="Send"));
        ui("Mic").disabled=running || !online && !recording;
        ui("Run").hidden=running;ui("Stop").hidden=!running;ui("Stop").disabled=stopped;
    }
    function dismiss(){proposal=null;ui("Proposal").hidden=true;ui("Preview").textContent="";}
    function resetChat(){
        dismiss();history=[];ui("Messages").textContent="";ui("Prompt").value="";
    }
    function message(text,mine){
        const line=document.createElement("div"),log=ui("Messages");
        line.textContent=text;line.className=mine?"mine":"";
        log.appendChild(line);if(log.children.length>6)log.firstChild.remove();
        log.scrollTop=log.scrollHeight;
        history.push([mine?"editor":"assistant",text.slice(0,350)]);history=history.slice(-4);
    }
    function prefs(){
        return {rate:ui("Rate").value,lang:ui("Lang").value,preset:ui("Preset").value};
    }
    function summary(){
        const p=prefs(), info=AIBrollProfile.autoInfo();
        ui("Summary").textContent=info.client?"Титры · "+(p.preset||"без титров")+" · "+(p.lang==="ru"?"Русский":"English"):"Настройки клиента";
        const names={motion:"Motion",imageSearch:"Pinterest",imageGeneration:"AI",video:"Magnific",web:"Сайты",clientMedia:"Trends"};
        const enabled=Object.keys(names).filter(k=>info.preferences[k]!=="off" && (k!=="clientMedia" || info.preferences.libraryId));
        ui("Sources").textContent="Источники: "+enabled.map(k=>names[k]+(info.preferences[k]==="main"?" ★":"")).join(", ")+
            (info.preferences.libraryId?" · Trends привязан":" · Trends не привязан");
    }
    function refresh(){
        const info=AIBrollProfile.autoInfo(),key=JSON.stringify([info.file,info.client]);
        if(scope!==key){ui("Add").hidden=true;window.AIBrollSpeedPreview?.clear();scope=key;resetChat();ui("Text").value="";draftScope="";if(!running)status("");}
        for(const name of ["Client","Style"]){
            const from=el("edit"+name),to=ui(name);
            to.length=0;
            for(const item of from.options)to.add(new Option(name==="Client"&&!item.value?"Выберите клиента":item.text,item.value));
            to.value=from.value;
        }
        const presets=AIBrollAutoCaptions.presets(), saved=load("profile:"+info.client,{});
        const p=Object.assign({},defaults,{preset:presets.includes(info.client)?info.client:"Простой"},saved);
        ui("Preset").length=0;
        for(const name of presets)ui("Preset").add(new Option(name,name));
        ui("Preset").add(new Option("Без субтитров",""));
        ui("Preset").value=presets.includes(p.preset)||p.preset===""?p.preset:"Простой";
        ui("Lang").value=p.lang;ui("Rate").value=p.rate;
        summary();enabled();
    }
    function view(auto,focus){
        if(running||recording)return;
        window.AIBrollSpeedPreview.pause();
        el(auto?"autoLayerSlot":"fullLayerSlot").appendChild(el("speechLayerChooser"));
        el(auto?"autoFinishSlot":"fullFinishSlot").appendChild(el("lessonPanel"));
        el(auto?"autoAudioSlot":"fullAudioSlot").appendChild(el("speechSpeedAudio"));
        document.body.classList.toggle("auto-view",auto);
        ui("Studio").hidden=!auto;
        ui("View").setAttribute("aria-pressed",String(auto));
        el("fullView").setAttribute("aria-pressed",String(!auto));
        save("view",auto);
        if(auto)refresh();
        if(focus)el(focus).scrollIntoView({block:"center"});else window.scrollTo(0,0);
    }
    async function task(fn){
        if(running||recording)return;
        running=true;stopped=false;enabled();
        try{await fn();check();}
        catch(error){status(stopped?"Остановлено. Проверьте уже выполненные шаги в AE.":error.message||String(error),-1);}
        finally{running=false;stopped=false;enabled();}
    }
    function key(t){return JSON.stringify([t.projectFile,t.compositionId,t.client]);}
    async function current(){
        const t=(await AIBrollCEP.getSpeechWorkspaceContext()).target,info=AIBrollProfile.autoInfo();
        if(!t || !t.projectFile)throw Error("Сохраните проект и откройте композицию.");
        if(t.projectFile!==info.file){AIBrollProfile.activate(t.projectFile);throw Error("Сменился проект. Проверьте клиента.");}
        if(!info.client)throw Error("Выберите клиента.");
        return Object.assign({},t,{client:info.client});
    }
    function guard(t){
        return function(context){
            check();
            const c=context.composition;
            if(AIBrollProfile.client()!==t.client || c.projectFile!==t.projectFile || c.compId!==t.compositionId ||
                t.layerId && context.layer && context.layer.id!==t.layerId)
                throw Error("Изменились клиент, композиция или исходный слой. Проверьте выбор.");
        };
    }
    async function build(onlyCaptions){
        dismiss();status("Проверяю проект и слой с речью…",2);
        const t=await current(),target=guard(t),p=prefs(),text=ui("Text").value.trim();
        if(text && draftScope!==key(t))throw Error("Текст относится к другой композиции. Вставьте его заново.");
        if(!onlyCaptions){
            speed();
            window.AIBrollSpeedPreview.pause();
        }
        if(!p.lang)throw Error("Выберите язык.");
        AIBrollAutoPlan.assertIdle();
        await AIBrollSpeech.ensureRestored();
        const source=await AIBrollCEP.getSpeechSpeedContext();
        target(source);t.layerId=source.layer.id;
        await AIBrollSpeech.prepareAutoSource(source,text);
        const workspace=AIBrollSpeech.workspaceStatus();
        if(workspace.busy || workspace.error)throw Error(workspace.error||"Речь ещё обрабатывается.");
        if(workspace.resultTarget && workspace.resultTarget.layerId!==t.layerId)throw Error("Выберите видеослой сохранённой синхронизации.");
        const inv=await AIBrollCEP.captionInventory();target(inv);
        const existing=!!(inv.rows.length || inv.root),record="plan:"+key(t);
        t.saved=load(record,null);
        const previous=onlyCaptions?"":await AIBrollAutoPlan.previous(t);
        const changed=text && text!==el("speechTranscript").value.trim();
        if(previous && (workspace.transcriptChanged || !workspace.resultTarget))
            throw Error("Проверьте речь сохранённого плана в полном режиме. Новый анализ не начат.");
        if(!onlyCaptions && (previous || existing) && changed)throw Error("Новый текст изменит синхронизацию. Нажмите «Обновить титры».");
        if(onlyCaptions && !p.preset)throw Error("Выберите стиль субтитров.");
        if(onlyCaptions && existing && !await AIBrollDialog.confirm("Заменить все субтитры панели в этой композиции? Ручные правки в них будут заменены. План и вставки сохранятся.",{acceptLabel:"Заменить титры"})){
            status("Титры оставлены без изменений.");return;
        }
        if(!onlyCaptions && !previous && !existing && !workspace.resultTarget){
            status("Подготавливаю скорость видео и голоса…",9);
            await AIBrollAutoSpeed(Number(p.rate),target,check);
        }
        check();status("Синхронизирую речь…",22);
        if(!workspace.resultTarget || changed || workspace.transcriptChanged)
            await AIBrollSpeech.autoSync(p.lang,text,target);
        check();
        const synced=await AIBrollSpeech.planningInputs(true);
        target(synced.aeContext);
        if(p.preset && (!existing || onlyCaptions)){
            status("Создаю субтитры · "+p.preset,38);
            await AIBrollAutoCaptions.write(p.preset,target,check,existing,AIBrollAutoCaptions.key(inv));
        }
        check();
        if(onlyCaptions){status("Субтитры проверены в AE. Вставки оставлены на месте.",100);return;}
        status(previous?"Продолжаю сохранённый план…":"Codex составляет план всего ролика…",50);
        let result;
        assembling=true;
        try{
            result=await AIBrollAutoPlan.assemble({previous,client:t.client,check,target,status:(message,pct)=>{if(!stopped)status(message,pct);},save:id=>save(record,id)});
        }finally{assembling=false;}
        check();
        status(result.notes ? "В AE вставлено "+result.inserted+" из "+result.total+". В «Полном» режиме проверьте "+result.notes :
            "Монтаж проверен в AE. Вставок: "+result.inserted+"."+(existing?" Существующие титры сохранены.":""),100);
    }
    async function send(){
        const request=ui("Prompt").value.trim();
        if(!request)throw Error("Напишите или продиктуйте правку.");
        dismiss();status("Codex готовит предложение…",25);
        const t=await current(),target=guard(t),cards=AIBrollAutoPlan.context(t);
        const inv=await AIBrollCEP.captionInventory();target(inv);
        if(conversation!==key(t)){resetChat();conversation=key(t);}
        const prior=history.slice();message(request,true);ui("Prompt").value="";
        const body={cards:cards.map(r=>({card:r.card,idea:r.idea.slice(0,Math.min(750,Math.floor(24000/cards.length)))})),presets:AIBrollAutoCaptions.presets(),
            recent:prior,request,settings:load("editModel",null)||baseModel};
        let reply;
        try{reply=await AIBrollHelper.requestJson("/auto/command",{method:"POST",body,timeout:200000});}
        catch(error){ui("Prompt").value=request;throw error;}
        check();
        if(key(await current())!==key(t))throw Error("Сменилась композиция. Правка отменена.");
        const p=reply.proposal;
        message(p.message,false);status("");
        if(p.action==="answer")return;
        const item={p,t,settings:body.settings,token:AIBrollAutoCaptions.key(inv)};
        let preview;
        if(p.action==="motion"){
            item.row=cards.find(r=>r.card===p.card);
            if(!item.row?.idea)throw Error("Не удалось найти эту анимацию.");
            preview="Motion №"+p.card+" · заменить анимацию\n"+p.idea;
        }else if(p.action==="text"){
            item.changes=inv.rows.filter(r=>!r.template && r.text.includes(p.find)).map(r=>({
                id:r.id,from:r.text,to:r.text.split(p.find).join(p.replacement)
            }));
            if(!item.changes.length)throw Error("В титрах не найдено «"+p.find+"». Уточните написание.");
            preview="Обновить в AE · реплик: "+item.changes.length+"\n"+item.changes.map(c=>c.from+" → "+c.to).join("\n");
        }else if(p.action==="style" && body.presets.includes(p.preset)){
            if(!inv.rows.length)throw Error("Сначала создайте субтитры.");
            preview="Заменить все титры панели из синхронизации в стиле «"+p.preset+"». Ручные изменения титров будут заменены.";
        }else throw Error("Эта правка не поддерживается.");
        proposal=item;ui("Preview").textContent=preview;ui("Proposal").hidden=false;
        ui("Proposal").scrollIntoView({block:"nearest"});
    }
    async function apply(){
        const item=proposal;
        if(!item)return;
        dismiss();
        const {p,t}=item;
        if(key(await current())!==key(t))throw Error("Сменился проект, клиент или композиция.");
        check();status("Применяю правку в AE…",50);
        if(p.action==="motion"){
            assembling=true;
            try{await AIBrollAutoPlan.revise(item.row,p.idea,check,item.settings);}finally{assembling=false;}
        }
        else if(p.action==="text")await AIBrollAutoCaptions.correct(item.changes,item.token,check);
        else if(p.action==="style")await AIBrollAutoCaptions.write(p.preset,guard(t),check,true,item.token);
        check();message("Правка применена в AE.",false);status("Готово.",100);
    }
    async function mic(){
        if(recording){recording.finish(true);return;}
        if(running)return;
        let stream,ctx,processor,input,timer,done=false;
        const frames=new Float32Array(480000);let count=0;
        function finish(send){
            if(done)return;
            done=true;clearTimeout(timer);
            stream?.getTracks().forEach(track=>track.stop());
            processor?.disconnect();input?.disconnect();
            if(ctx)void ctx.close().catch(()=>{});
            recording=null;ui("Mic").textContent="Диктовать";ui("Mic").setAttribute("aria-pressed","false");enabled();
            if(!send){status("");return;}
            void task(async function(){
                status("Whisper распознаёт правку…",50);
                if(count<4000)throw Error("Запись слишком короткая. Попробуйте ещё раз.");
                const samples=new Int16Array(count);
                for(let i=0;i<count;i++)samples[i]=Math.round(32767*Math.max(-1,Math.min(1,frames[i])));
                const bytes=new Uint8Array(samples.buffer);
                let raw="";
                for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode.apply(null,bytes.subarray(i,i+8192));
                const result=await AIBrollHelper.requestJson("/auto/voice",{method:"POST",body:{pcm:btoa(raw)},timeout:130000});
                check();ui("Prompt").value=(ui("Prompt").value+" "+result.text).trim().slice(0,1800);
                status("Проверьте текст и нажмите «Отправить».");
            });
        }
        recording={finish};enabled();ui("Mic").textContent="Завершить";ui("Mic").setAttribute("aria-pressed","true");
        try{
            status("Разрешите доступ к микрофону…");
            ctx=new AudioContext({sampleRate:16000});
            timer=setTimeout(function(){
                finish(false);status("Микрофон недоступен. Используйте Win + H в поле правки.",-1);
            },15000);
            stream=await navigator.mediaDevices.getUserMedia({audio:true});
            if(done){stream.getTracks().forEach(track=>track.stop());return;}
            await ctx.resume();
            clearTimeout(timer);
            if(done)return;
            if(ctx.sampleRate!==16000)throw Error();
            input=ctx.createMediaStreamSource(stream);
            processor=ctx.createScriptProcessor(2048,1,1);
            processor.onaudioprocess=function(e){
                if(done)return;
                const data=e.inputBuffer.getChannelData(0).subarray(0,frames.length-count);
                frames.set(data,count);count+=data.length;
                if(count===frames.length)finish(true);
            };
            input.connect(processor);processor.connect(ctx.destination);
            status("Слушаю до 30 секунд. Нажмите «Завершить».");
            timer=setTimeout(()=>finish(true),30000);
        }catch(_){
            if(done)return;
            finish(false);ui("Prompt").focus();
            status("CEP не дал доступ к микрофону. Продиктуйте в это поле через Win + H или напишите текст.",-1);
        }
    }
    function libraryKey(client,style){
        return "experience:"+JSON.stringify([client,style?.id||"",style?.version||0]);
    }
    let lastReport=null;
    function clearReport(){
        lastReport=null;el("lessonRemove").hidden=true;el("lessonResult").textContent="";
    }
    window.AIBrollLessons={
        note(client,style){
            const saved=load(libraryKey(client,style),[]);
            if(!Array.isArray(saved))return "";
            return saved.slice(-2).map(x=>x.note).reverse().join(" ").slice(0,340);
        }
    };
    async function sample(){
        const t=await current(),style=AIBrollProfile.autoInfo().style;
        const {context}=await AIBrollCEP.motionContext({lesson:true});
        check();
        if(context.compId!==t.compositionId || context.projectFile!==t.projectFile || !Array.isArray(context.items))
            throw Error("Изменилась композиция или требуется перезапуск панели.");
        return {library:libraryKey(t.client,style),record:key(t),body:{...context,client:t.client,styleId:style?.id||"",version:style?.version||0}};
    }
    async function finishEdit(){
        const output=el("lessonResult");
        output.textContent="Проверяю видимые вставки в AE…";
        try{
            AIBrollAutoPlan.assertIdle();
            const before=await sample(),saved=load(before.library,[]);
            const previous=saved.find(x=>x.record===before.record);
            output.textContent="Анализирую итоговый монтаж…";
            const result=await AIBrollHelper.requestJson("/auto/learn",{method:"POST",timeout:200000,
                body:{...before.body,previous:previous?.hash}});
            check();
            const after=await sample();
            if(JSON.stringify(before)!==JSON.stringify(after) || JSON.stringify(saved)!==JSON.stringify(load(before.library,[])))
                throw Error("Композиция или профиль изменились. Выводы не сохранены.");
            if(!result.unchanged){
                if(!result.note || !result.count)throw Error("Нет данных для обучения.");
                const updated=saved.filter(x=>x.record!==before.record);
                updated.push({record:before.record,note:result.note,hash:result.hash});
                save(before.library,updated.slice(-2));
            }
            lastReport=before;
            el("lessonRemove").hidden=false;
            output.textContent=(result.unchanged?"Уже учтено без нового запроса. ":"Опыт сохранён. ")+
                before.body.client+" · вставок "+result.count+(result.skipped?" · пропущено "+result.skipped:"")+". "+
                (result.note||previous.note);
        }catch(e){output.textContent=stopped?"Анализ остановлен.":e.message;}
    }
    async function removeExample(){
        if(!lastReport)return;
        const {library,record}=lastReport;
        save(library,load(library,[]).filter(x=>x.record!==record));
        clearReport();el("lessonResult").textContent="Пример исключён из подсказок. Слои AE сохранены.";
    }
    let fetchingModels=false;
    const effortLabels={minimal:"Минимальный",low:"Низкий",medium:"Средний",high:"Высокий",xhigh:"Максимальный"};
    const baseModel={model:"gpt-6.3-astra",effort:"low"};
    let models=[];
    function efforts(preferred){
        const m=models.find(x=>x.id===ui("Model").value),field=ui("Effort");
        field.length=0;
        if(!m)return;
        for(const value of m.efforts)field.add(new Option(effortLabels[value],value));
        field.value=m.efforts.includes(preferred)?preferred:m.efforts[0];
        ui("ModelLabel").textContent="Модель · "+m.label+" · "+effortLabels[field.value].toLowerCase();
    }
    function modelChoices(list){
        const saved=load("editModel",null)||baseModel;
        models=list;
        const field=ui("Model");
        field.length=0;
        for(const m of models)field.add(new Option(m.label,m.id));
        if(models.some(m=>m.id===saved.model))field.value=saved.model;
        efforts(saved.effort);
        if(field.value!==saved.model || ui("Effort").value!==saved.effort){
            rememberModel();
            ui("ModelHint").textContent="Прошлый вариант недоступен. Выбран доступный вариант.";
        }
    }
    function rememberModel(){
        const settings={model:ui("Model").value,effort:ui("Effort").value};
        save("editModel",settings);efforts(settings.effort);
    }
    async function getModels(){
        if(!ui("Models").open || fetchingModels || running)return;
        fetchingModels=true;enabled();
        ui("ModelHint").textContent="Проверяю доступные модели…";
        try{
            const result=await AIBrollHelper.requestJson("/auto/models",{timeout:35000});
            ui("ModelHint").textContent="Для следующих правок. Сборка и обучение сохраняют свои настройки.";
            if(result.models?.length)modelChoices(result.models);
        }catch(_){ui("ModelHint").textContent="Каталог недоступен. Проверьте Helper и авторизацию Codex.";}
        finally{fetchingModels=false;enabled();}
    }
    function speed(){
        const rate=Number(ui("Rate").value);
        if(!Number.isFinite(rate)||!ui("Rate").validity.valid||rate<1||rate>2)
            throw Error("Укажите скорость от 1 до 2 с шагом 0,01.");
        return rate;
    }
    function start(){
        const saved=load("editModel",null)||baseModel;
        modelChoices([{id:saved.model,label:saved.model,efforts:[saved.effort]}]);
        ui("Models").ontoggle=getModels;
        ui("Model").onchange=()=>{efforts(ui("Effort").value);rememberModel();};
        ui("Effort").onchange=rememberModel;
        window.addEventListener("aibroll:source",e=>{
            if(e.detail?.change && !running && ui("Status").classList.contains("problem"))status("");
            enabled();
        });
        ui("Rate").oninput=()=>{window.AIBrollSpeedPreview.clear();if(!running)status("");};
        ui("Listen").onclick=()=>task(async function(){
            const rate=speed();
            status("Готовлю прослушивание…",25);
            const started=await window.AIBrollSpeedPreview.listen(rate,check);
            status(rate.toLocaleString("ru")+"× · "+(started?"Скорость в AE пока прежняя.":"Нажмите ▶ в плеере."));
        });
        ui("Create").onclick=()=>{
            try{AIBrollProfile.addClient(ui("Name").value);ui("Add").hidden=true;refresh();status("");}
            catch(e){status(e.message,-1);}
        };
        ui("Cancel").onclick=()=>{ui("Add").hidden=true;refresh();status("");};
        ui("Name").onkeydown=e=>{
            if(e.key==="Enter")ui("Create").click();
            if(e.key==="Escape")ui("Cancel").click();
        };
        el("lessonSave").onclick=()=>task(finishEdit);
        el("lessonRemove").onclick=()=>task(removeExample);
        window.addEventListener("aibroll:profile",clearReport);
        ui("View").onclick=()=>view(true);
        el("fullView").onclick=()=>view(false);
        ui("Profile").onclick=()=>view(false,"editProfile");
        ["Client","Style"].forEach(name=>ui(name).onchange=function(){
            const origin=el("edit"+name);
            if(this.value===":new:"){
                ui("Add").hidden=false;ui("Name").value="";enabled();ui("Name").focus();return;
            }
            ui("Add").hidden=true;
            origin.value=this.value;
            origin.dispatchEvent(new Event("change"));refresh();
        });
        ["Rate","Lang","Preset"].forEach(name=>ui(name).onchange=function(){
            if(name==="Rate" && (!ui("Rate").value || !ui("Rate").validity.valid))return;
            const client=AIBrollProfile.client(),values=prefs();
            if(!values.rate || !ui("Rate").validity.valid)values.rate=load("profile:"+client,defaults).rate||defaults.rate;
            if(client)save("profile:"+client,values);
            summary();
        });
        let draftIndex=0;
        ui("Text").oninput=async function(){
            if(draftScope && ui("Text").value.trim())return;
            const index=++draftIndex;
            draftScope="";
            try{const t=await current();if(index===draftIndex)draftScope=key(t);}catch(err){status(err.message,-1);}
        };
        ui("Read").onclick=()=>task(async function(){
            const t=await current();
            await AIBrollSpeech.ensureRestored();
            if(key(t)!==key(await current()))throw Error("Сменился проект.");
            check();ui("Text").value=el("speechTranscript").value;draftScope=key(t);status("");
        });
        ui("Run").onclick=()=>task(()=>build(false));
        ui("Rewrite").onclick=()=>task(()=>build(true));
        ui("Send").onclick=()=>task(send);
        ui("Mic").onclick=mic;
        ui("Stop").onclick=()=>{
            stopped=true;enabled();status("Останавливаю после текущей операции…");
            if(assembling)AIBrollAutoPlan.stop();
        };
        ui("Dismiss").onclick=dismiss;
        ui("Apply").onclick=()=>task(apply);
        window.addEventListener("pagehide",()=>recording?.finish(false));
        window.addEventListener("focus",async function(){
            if(ui("Studio").hidden || running)return;
            try{
                const next=key(await current());
                if(conversation && conversation!==next)resetChat();
                if(draftScope && draftScope!==next){ui("Text").value="";draftScope="";}
            }catch(_){dismiss();}
        });
        window.addEventListener("aibroll:profile",refresh);
        window.addEventListener("aibroll:styles",refresh);
        window.addEventListener("aibroll:connected",refresh);
        window.setInterval(()=>{if(!ui("Studio").hidden)enabled();},1500);
        if(load("view",false))view(true);
    }
    document.addEventListener("DOMContentLoaded",start);
}());
