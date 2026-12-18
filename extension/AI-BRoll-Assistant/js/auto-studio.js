/* global AIBrollProfile,AIBrollHelper,AIBrollCEP,AIBrollSpeech,AIBrollAutoSpeed,AIBrollAutoCaptions,AIBrollAutoPlan,AIBrollDialog */
(function(){
    "use strict";
    const el=id=>document.getElementById(id), ui=name=>el("auto"+name);
    const prefix="aibroll:auto:1:",controls=window.AIBrollChatControls;
    let running=false,stopped=false,recording=null,proposal=null,scope="",draftScope="",history=[],conversation="",assembling=false;
    const defaults={rate:"1.1",lang:"ru"};
    let draftSource="";
    let undo=null;
    function load(key,fallback){
        try{return JSON.parse(localStorage.getItem(prefix+key))??fallback;}catch(_){return fallback;}
    }
    function save(key,value){localStorage.setItem(prefix+key,JSON.stringify(value));}
    // Show elapsed wall time, never an estimate of model progress.
    const activity=window.AIBrollActivity=(()=>{
        const requests=new Set(),jobs=new Set(),planNames={preparing_context:"Подготовка плана",waiting_codex:"Codex обдумывает план",validating_response:"Проверка плана"};
        const routes={"/motion/plan":"Codex проектирует анимацию","/motion/idea":"Codex подбирает идею",
            "/motion/review":"Codex проверяет кадры","/motion/self-check":"Codex проверяет анимацию",
            "/motion/learning/analyze":"Codex анализирует референс","/motion/learning/analyzeStyle":"Codex изучает стиль",
            "/motion/learning/reconstruct":"Codex восстанавливает сцену","/motion/learning/compare":"Codex сравнивает кадры",
            "/auto/learn":"Codex анализирует монтаж","/auto/command":"Codex думает над правками"};
        let start=0,phase="",plan="",since=0,final=null,modelTime=0,modelSince=0;
        function duration(ms){
            const sec=Math.floor(Math.max(0,ms)/1000);
            return Math.floor(sec/60)+":"+String(sec%60).padStart(2,"0");
        }
        function render(){
            const bar=ui("Activity");
            if(!bar)return;
            const now=Date.now(),pending=window.AIBrollAutoPlan?.activity?.()||"";
            if(pending!==plan){
                if(!plan)since=now;
                if(!pending&&!running)final=["idle","План · проверьте результат",now-since];
                plan=pending;
            }
            const req=requests.values().next().value,job=jobs.values().next().value;
            let [state,label,elapsed]=final||["idle","Ожидаю команду",null];
            if(running||req||plan||job){
                state="working";label=stopped?"Остановка после текущего шага…":req?.label||job?.label||planNames[plan]||phase||"Работаю…";
                elapsed=now-(running?start:job?.start||req?.start||since);
                if(req&&now-req.start>60000&&!stopped)label+=" · ответ ещё не получен";
                if(requests.size>1)label+=" · запросов "+requests.size;
                if(!stopped && phase.includes(" · жду — ")){state="waiting";label=phase;}
                if(document.querySelector(".confirmation-overlay")){state="waiting";label="Ожидаю вашего ответа в диалоге";}
            }
            bar.dataset.state=state;
            ui("State").textContent=({working:"В работе",waiting:"Ожидание",done:"Готово",error:"Внимание"})[state]||"";
            ui("Phase").title=label;
            if(ui("Phase").textContent!==label)ui("Phase").textContent=label;
            const clock=elapsed===null?"":duration(elapsed);
            if(ui("Elapsed").textContent!==clock)ui("Elapsed").textContent=clock;
        }
        function result(state,label){final=[state,label,start?Date.now()-start:null];render();}
        return {render,result,
            reset(){final=null;start=0;render();},
            motion(){
                const entry={label:"Подготовка Motion…",start:Date.now()};
                jobs.add(entry);render();
                return {
                    stage(text){entry.label=text.slice(0,100);render();},
                    end(state,text){
                        jobs.delete(entry);
                        if(!running)final=[state,text.slice(0,110),Date.now()-entry.start];
                        render();
                    }
                };
            },
            begin(){start=Date.now();phase="Подготовка…";final=null;modelTime=0;render();},
            phase(text){phase=text;render();},
            finish(error){
                if(error||stopped)result("error",stopped?"Остановлено":"Ошибка · "+String(error.message||error).slice(0,115));
                else if(!ui("FontChoice").hidden)result("waiting","Нужен выбор шрифта");
                else if(proposal)result("waiting","Предложение готово · нажмите «Применить»");
                else if(!final)result("done","Завершено");
                render();
            },
            request(route,options){
                const label=route==="/auto/voice"&&options?.body?.provider==="codex"?"Codex расшифровывает голос":routes[route];
                if(!label)return null;
                const entry={label,start:Date.now()};
                if(!requests.size)modelSince=entry.start;
                requests.add(entry);render();
                return ok=>{
                    requests.delete(entry);
                    if(!requests.size){
                        modelTime+=Date.now()-modelSince;
                        if(!running)final=[ok?"done":"error",ok?"Ответ Codex получен":"Запрос Codex завершился ошибкой",Date.now()-entry.start];
                    }
                    render();
                };
            },
            timing(){return modelTime?" · ожидание Codex "+duration(modelTime):"";}
        };
    })();
    function status(text,percent){
        if(running&&text)activity.phase(text);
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
        const audio=!!window.AIBrollSpeechLayer?.audioOnly();
        const adding=!ui("Add").hidden;
        ui("Listen").disabled=locked || missing || !online || audio;
        ui("Model").disabled=ui("Effort").disabled=locked || fetchingModels;
        ui("Create").disabled=ui("Cancel").disabled=locked;
        el("fullView").disabled=locked;
        ["Client","Rate","Preset","Lang","Style","Profile","Read","Text","Prompt","Dismiss"].forEach(n=>ui(n).disabled=locked);
        ui("Rate").disabled=locked || audio;
        ui("Load").disabled=locked;
        ui("Run").textContent=audio?"Создать субтитры":"Собрать ролик";
        ui("Client").disabled=locked || el("editClient").disabled;
        ui("Style").disabled=locked || el("editStyle").disabled;
        ["Run","Rewrite","Send","Apply"].forEach(n=>ui(n).disabled=locked || adding || !client && (n==="Run" || n==="Rewrite") || !online ||
            (missing && (n==="Run" || n==="Rewrite")) || (fetchingModels && n==="Send"));
        ui("Mic").disabled=running || !online && !recording;
        ui("MicPrivacy").disabled=ui("MicSound").disabled=locked;
        ui("MicProvider").disabled=locked;
        ui("Clear").disabled=locked;
        ui("CheckLayout").disabled=ui("CenterSplit").disabled=ui("Undo").disabled=locked;
        ui("Undo").hidden=!undo || undo.scope!==conversation;
        ui("Run").hidden=running;ui("Stop").hidden=!running;ui("Stop").disabled=stopped;
    }
    function dismiss(){
        proposal=null;ui("Proposal").hidden=true;ui("Preview").textContent="";
        ui("FontChoice").hidden=true;ui("Font").onchange=null;ui("Apply").hidden=false;
    }
    function resetChat(){
        if(!running)activity.reset();
        dismiss();conversation="";history=[];ui("Messages").textContent="";ui("Clear").hidden=true;ui("Prompt").value="";
    }
    function drawMessage(text,mine){
        const line=document.createElement("div"),log=ui("Messages");
        line.textContent=text;line.className=mine?"mine":"";
        log.appendChild(line);if(log.children.length>32)log.firstChild.remove();
        log.scrollTop=log.scrollHeight;
        ui("Clear").hidden=false;
    }
    function message(text,mine,result,kind){
        drawMessage(text,mine);
        const entry=[mine?"editor":result?"result":"assistant",text.slice(0,12000)];
        if(kind)entry.push(kind);
        history.push(entry);
        while(history.length>32 || JSON.stringify(history).length>40000)history.shift();
        try{if(conversation)save("chat:"+conversation,history);}
        catch(_){drawMessage("История доступна только до закрытия панели. Проверьте место на диске.");}
    }
    function restoreChat(next){
        if(next===conversation)return;
        const draft=conversation?"":ui("Prompt").value;
        resetChat();conversation=next;ui("Prompt").value=draft;
        const saved=load("chat:"+next,[]);
        if(Array.isArray(saved))history=saved.filter(r=>Array.isArray(r)&&typeof r[1]==="string").slice(-32);
        for(const [who,text] of history)drawMessage(text,who==="editor");
    }
    async function syncChat(){
        if(running||recording||ui("Studio").hidden)return;
        try{
            const next=key(await current(true));
            if(!running&&!recording)restoreChat(next);
        }catch(_){if(!running && !recording && conversation)resetChat();}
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
        if(scope!==key){recording?.finish(false);ui("Add").hidden=true;window.AIBrollSpeedPreview?.clear();scope=key;resetChat();ui("Text").value="";draftScope="";if(!running)status("");}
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
        summary();enabled();void syncChat();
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
        let failure;
        running=true;stopped=false;activity.begin();enabled();
        try{await fn();check();}
        catch(error){failure=error;status(stopped?"Остановлено. Проверьте уже выполненные шаги в AE.":error.message||String(error),-1);}
        finally{running=false;activity.finish(failure);stopped=false;enabled();}
    }
    function key(t){return JSON.stringify([t.projectFile,t.compositionId,t.client]);}
    async function current(allowEmpty=false){
        const t=(await AIBrollCEP.getSpeechWorkspaceContext()).target,info=AIBrollProfile.autoInfo();
        if(!t || !t.projectFile)throw Error("Сохраните проект и откройте композицию.");
        if(t.projectFile!==info.file){AIBrollProfile.activate(t.projectFile);throw Error("Сменился проект. Проверьте клиента.");}
        if(!info.client&&!allowEmpty)throw Error("Выберите клиента.");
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
        const t=await current(),p=prefs(),text=ui("Text").value.trim();
        await AIBrollSpeechLayer.refresh();
        t.sourceStamp=AIBrollSpeechLayer.stamp();
        async function validate(){
            if(key(await current())!==key(t))throw Error("Во время ожидания изменились проект, композиция или клиент.");
            await AIBrollSpeechLayer.refresh();
            if(!t.sourceStamp || t.sourceStamp!==AIBrollSpeechLayer.stamp())throw Error("За время ожидания изменился исходный слой. Проверьте выбор.");
        }
        return window.AIBrollAssembly.run(t.projectFile,{check,status,validate},job=>assembleProject(onlyCaptions,t,p,text,job));
    }
    async function assembleProject(onlyCaptions,t,p,text,{token,advance,check}){
        const verify=guard(t),target=context=>{check();verify(context);};
        if(text && draftScope!==key(t))throw Error("Текст относится к другой композиции. Вставьте его заново.");
        if(!onlyCaptions){
            speed();
            window.AIBrollSpeedPreview.pause();
        }
        if(!p.lang)throw Error("Выберите язык.");
        AIBrollAutoPlan.assertIdle();
        await AIBrollSpeech.ensureRestored();
        const source=onlyCaptions ? await AIBrollCEP.getSelectedSpeechLayer(true) : await AIBrollCEP.getSpeechSpeedContext();
        target(source);t.layerId=source.layer.id;
        if(!onlyCaptions)await AIBrollSpeech.prepareAutoSource(source,text);
        const workspace=AIBrollSpeech.workspaceStatus();
        if(workspace.busy || workspace.error)throw Error(workspace.error||"Речь ещё обрабатывается.");
        if(!onlyCaptions && workspace.resultTarget && workspace.resultTarget.layerId!==t.layerId)throw Error("Выберите видеослой сохранённой синхронизации.");
        const inv=await AIBrollCEP.captionInventory();target(inv);
        const existing=!!(inv.rows.length || inv.root),record="plan:"+key(t);
        t.saved=load(record,null);
        const previous=onlyCaptions?"":await AIBrollAutoPlan.previous(t);
        const changed=text && text!==el("speechTranscript").value.trim();
        if(previous && (workspace.transcriptChanged || !workspace.resultTarget))
            throw Error("Проверьте речь сохранённого плана в полном режиме. Новый анализ не начат.");
        if(!onlyCaptions && (previous || existing) && changed)throw Error("Новый текст изменит синхронизацию. Нажмите «Обновить титры».");
        if(onlyCaptions && !p.preset)throw Error("Выберите стиль субтитров.");
        const oldText=onlyCaptions && text && draftSource && draftSource!==window.AIBrollSpeechLayer.stamp();
        if(onlyCaptions && (existing || oldText) && !await AIBrollDialog.confirm(
            (oldText?"Текст в панели относится к прежнему слою. Распознать выбранный слой заново? ":"")+
            (existing?"Заменить все субтитры панели в этой композиции для «"+source.layer.name+"»? Прежняя речь и ручные правки титров могут быть заменены. План и вставки сохранятся.":""),
            {acceptLabel:existing?"Заменить титры":"Распознать"})){
            status("Титры оставлены без изменений.");return;
        }
        if(!onlyCaptions && !previous && !existing && !workspace.resultTarget){
            status("Подготавливаю скорость видео и голоса…",9);
            await AIBrollAutoSpeed(Number(p.rate),target,check);
            await AIBrollSpeechLayer.refresh();
            t.sourceStamp=AIBrollSpeechLayer.stamp();
        }
        if(onlyCaptions || !workspace.resultTarget || changed || workspace.transcriptChanged)await advance("speech");
        check();status("Синхронизирую речь…",22);
        if(onlyCaptions){
            const prepared=await AIBrollSpeech.ensureCaptionSpeech(source,{automatic:true,confirmed:existing || !!oldText,
                language:p.lang,text:oldText?"":text,check});
            if(!prepared){status("Титры оставлены без изменений.");return;}
        }else if(!workspace.resultTarget || changed || workspace.transcriptChanged)
            await AIBrollSpeech.autoSync(p.lang,text,target);
        check();
        const synced=await AIBrollSpeech.planningInputs(true);
        target(synced.aeContext);
        if(p.preset && (!existing || onlyCaptions)){
            await advance("captions");
            status("Создаю субтитры · "+p.preset,38);
            await AIBrollAutoCaptions.write(p.preset,target,check,existing,AIBrollAutoCaptions.key(inv));
        }
        check();
        if(onlyCaptions){status("Субтитры проверены в AE. Вставки оставлены на месте.",100);return;}
        if(!previous)await advance("plan");
        status(previous?"Продолжаю сохранённый план…":"Codex составляет план всего ролика…",50);
        let result;
        assembling=true;
        try{
            result=await AIBrollAutoPlan.assemble({previous,client:t.client,check,target,token,advance,status:(message,pct)=>{if(!stopped)status(message,pct);},save:id=>save(record,id)});
        }finally{assembling=false;}
        check();
        status(result.notes ? "В AE вставлено "+result.inserted+" из "+result.total+". В «Полном» режиме проверьте "+result.notes :
            "Монтаж проверен в AE. Вставок: "+result.inserted+"."+(existing?" Существующие титры сохранены.":""),100);
    }
    async function readChat(t){
        const inv=await AIBrollCEP.captionInventory();guard(t)(inv);
        let source=null;
        try{source=await AIBrollCEP.getSelectedSpeechLayer();}
        catch(error){if(window.AIBrollSpeechLayer?.ready())throw error;}
        if(source)guard(t)(source);
        const speaker=source?.layer.id||AIBrollAutoPlan.speaker?.(t)||0;
        const layout=AIBrollCEP.chatLayouts?await AIBrollCEP.chatLayouts(inv.composition,speaker,"inspect"):{rows:[]};
        return {inv,speaker,layout,source};
    }
    function changesFor(rows,s){
        const changes=rows.filter(r=>!r.template && r.text.includes(s.target)).map(r=>({
            id:r.id,from:r.text,to:r.text.split(s.target).join(s.value)
        }));
        if(!changes.length)throw Error("В титрах не найдено «"+s.target+"». Уточните написание.");
        return changes;
    }
    async function planStep(s,item){
        const {cards,actions,rows,layout}=item;
        const step={s};
        if(s.op==="layout"){
            const names={alternate:"Чередовать от 50/50",alternateFull:"Чередовать от полного кадра",full:"Весь экран",split:"50/50"};
            const selection=s.target.replace(/\s/g,"");
            const ids=selection==="all"?layout.rows.map(r=>r.card):selection.split(",").map(Number);
            if(!layout.rows.length)throw Error("В открытой композиции нет вставок AI B-roll.");
            if(!Object.prototype.hasOwnProperty.call(names,s.value)||new Set(ids).size!==ids.length||
               !ids.every(id=>layout.rows.some(r=>r.card===id)))throw Error("Проверьте номера вставок.");
            if(!item.speaker && s.value!=="full")throw Error("Выберите слой спикера для 50/50.");
            step.selection=selection;
            step.label=names[s.value]+" · "+(selection==="all"?"все вставки ("+ids.length+")":"вставки по времени №"+selection)+
                (s.value==="full"?"":" · спикер внизу\nАдаптировать графику к верхней половине и проверить границы текста.");
        }else if(s.op==="position"){
            const c={compId:item.t.compositionId,projectFile:item.t.projectFile};
            step.move=await AIBrollCEP.chatPosition(c,item.speaker,s.target,s.value,layout.token,item.setToken);
            step.label="Положение титров · "+step.move.count+" реплик · "+s.value+"% высоты кадра\n"+
                ({split:"Только во время вставок 50/50. В остальное время положение прежнее.",selected:"Только выделенные титры.",all:"На протяжении всего ролика."})[s.target]+
                "\nШрифт, фон и анимация сохранятся.";
        }else if(s.op==="caption"){
            if(s.value==="style"&&!rows.some(r=>!r.template))throw Error("Сначала создайте текстовые субтитры.");
            const selected=s.value==="style" && item.steps.some(r=>r.s.op==="set" && r.s.target==="capScope" && r.control.next==="selected");
            const affected=selected?rows.filter(r=>r.selected):rows;
            if(selected && !affected.some(r=>!r.template))throw Error("Не выделены текстовые слои субтитров. Оформление оставлено прежним.");
            const spec=step.spec=await AIBrollAutoCaptions.chatStyle(s,affected);
            spec.selected=selected;
            if(selected)spec.selection=affected.filter(r=>!r.template).map(r=>r.nativeId).sort().join(",");
            if(s.value!=="save")for(const row of affected)if(!row.template)row.font=spec.s.Font;
            step.label=(s.value==="save"?"Сохранить стиль":s.value==="style"?"Оформить имеющиеся титры":
                "Создать титры из синхронизации"+(rows.length?" заново. Текущие реплики и ручные правки будут заменены":""))+
                (spec.name?" · «"+spec.name+"»":"")+(spec.overwrite?" (перезаписать стиль)":spec.custom?" (новый стиль)":"")+
                "\n"+spec.s.Font+" · "+spec.s.Size+" · "+spec.s.Fill+(s.value==="style"&&!spec.decorate?" · фон сохранится":spec.s.Box?" · фон "+spec.s.Background+" · скругление "+spec.s.Roundness+" px":" · без фона")+
                "\n"+s.options.filter(o=>!["font","size","fill","box","background","roundness"].includes(o.name)).map(o=>o.name+" = "+o.value).join(", ");
        }else if(s.op==="text"){
            step.changes=changesFor(rows,s);
            for(const c of step.changes)rows.find(r=>r.id===c.id).text=c.to;
            step.label="Обновить в AE · реплик "+step.changes.length+"\n"+step.changes.map(c=>c.from+" → "+c.to).join("\n");
        }else if(s.op==="motion"){
            step.row=cards.find(r=>r.card===Number(s.target));
            if(!step.row?.idea)throw Error("Не удалось найти эту анимацию.");
            step.label="Motion №"+s.target+" · заменить анимацию через Codex\n"+s.value;
        }else if(s.op==="clientStyle"){
            step.draft=await window.AIBrollStyles.chatDraft(s.target.trim(),s.value.trim(),item.t.client);
            step.label=(step.draft.existing?"Дополнить":"Создать")+" черновик стиля монтажа «"+s.target+"» · "+item.t.client+"\n"+s.value;
        }else if(s.op==="card"){
            step.row=actions.find(r=>r.card===Number(s.target));
            if(!step.row?.actions.includes(s.value))throw Error("Изменилась карточка плана.");
            step.label="Карточка №"+s.target+" · "+s.value;
        }else{
            step.control=controls.prepare(s);step.label=step.control.label;
        }
        return step;
    }
    function preview(item){
        proposal=item;
        ui("Preview").textContent=item.steps.map((step,i)=>(i+1)+". "+step.label.trim()).join("\n\n")+
            (item.steps.slice(0,-1).some(step=>["run","open","card"].includes(step.s.op))?
                "\n\nПосле отдельной операции вернитесь в чат и подтвердите продолжение.":"");
        ui("Proposal").hidden=false;
        ui("Proposal").scrollIntoView({block:"nearest"});
    }
    async function checkLayout(){
        dismiss();status("Проверяю 50/50 на таймлайне…");
        const t=await current(true),{inv,speaker,layout}=await readChat(t);
        restoreChat(key(t));
        const selected=layout.rows.filter(r=>r.split);
        if(!selected.length){
            message("В композиции пока нет вставок панели с раскладкой 50/50.",false,true);
            activity.result("idle","Проверено · нет вставок 50/50");status("");return;
        }
        const {audit}=await AIBrollCEP.chatLayouts(inv.composition,speaker,"audit",selected.map(r=>r.card).join(","),layout.token);
        check();
        if(key(await current(true))!==key(t))throw Error("Сменилась композиция. Повторите проверку.");
        const old=selected.filter(r=>r.legacy).map(r=>r.card);
        const report="Проверено в AE · 50/50 — "+audit.checked+" · адаптировано Motion — "+audit.adapted+
            (audit.review.length?"\nПроверьте изображение и текст во вставках №"+audit.review.join(", ")+".":"\nЗамечаний по проверенным параметрам нет.");
        message(report,false,true);status("");
        if(!old.length){
            activity.result(audit.review.length?"waiting":"done",audit.review.length?"Проверено · есть замечания в чате":"Проверка 50/50 завершена");
            return;
        }
        const item={t,layout,speaker,source:window.AIBrollSpeechLayer?.stamp(),steps:[]};
        const step=await planStep({op:"layout",target:old.join(","),value:"split",options:[]},item);
        step.label="Адаптировать старые 50/50 · №"+old.join(", ")+
            "\nПерекомпоновать графику и проверить её в AE. Остальные вставки останутся на месте. Без запроса Codex.";
        item.steps.push(step);preview(item);
    }
    async function centerSplit(){
        dismiss();status("Проверяю интервалы 50/50 и положение титров…");
        const t=await current(true),{inv,speaker,layout}=await readChat(t);
        restoreChat(key(t));
        const item={t,speaker,layout,token:AIBrollAutoCaptions.key(inv),setToken:inv.setToken,
            rows:inv.rows,steps:[],source:window.AIBrollSpeechLayer?.stamp()};
        await prepareChat(item,[{op:"position",target:"split",value:"50",options:[]}]);
        status("Проверьте предложение. Запрос к Codex не нужен.");
    }
    async function send(){
        const request=ui("Prompt").value.trim();
        if(!request)throw Error("Напишите или продиктуйте правку.");
        if(request.length>ui("Prompt").maxLength)throw Error("Текст сохранён в поле целиком. Разделите его на правки до 12 000 символов.");
        dismiss();status("Читаю композицию и настройки…");
        const health=await AIBrollHelper.requestJson("/health",{timeout:5000});
        if(health.chatCommands!=="edit-batch-v1")throw Error("Для чата с несколькими правками обновите и перезапустите Helper.");
        const t=await current(true),cards=AIBrollAutoPlan.context(t),actions=AIBrollAutoPlan.chatCards?.(t)||[];
        const {inv,speaker,layout}=await readChat(t),stamp=window.AIBrollSpeechLayer?.stamp();
        restoreChat(key(t));
        const context={cards:cards.map(r=>({card:r.card,idea:r.idea.slice(0,Math.min(750,Math.floor(24000/cards.length)))})),
            presets:AIBrollAutoCaptions.presets(),recent:history.slice(),captionCount:inv.rows.length,
            width:inv.composition.width,height:inv.composition.height,controls:controls.controls(),
            layoutRows:layout.rows.map(({card,kind,split,width,height,legacy,start,end})=>({
                card,kind,split,width,height,legacy,seconds:Math.round((end-start)*100)/100
            })),
            cardActions:actions.map(({card,actions})=>({card,actions}))};
        while(JSON.stringify(context).length>127000 && context.cardActions.length)context.cardActions.pop();
        const body={protocol:"edit-batch-v1",request,context,settings:load("editModel",null)||baseModel};
        message(request,true);ui("Prompt").value="";
        status("Codex думает над правками…");
        let reply;
        try{reply=await AIBrollHelper.requestJson("/auto/command",{method:"POST",body,timeout:200000});}
        catch(error){ui("Prompt").value=request;throw error;}
        status("Проверяю ответ Codex…");
        check();
        if(key(await current(true))!==key(t))throw Error("Сменилась композиция. Правка отменена.");
        const batch=reply.batch;
        if(!batch)throw Error("Обновите Helper для выполнения нескольких правок.");
        message(batch.message,false,false,batch.steps.length?"proposal":batch.message.includes("?")?"question":"answer");
        status("Ответ получен"+activity.timing());
        if(!batch.steps.length){activity.result("done","Codex ответил · правки не применялись");return;}
        const item={t,cards,actions,speaker,layout,settings:body.settings,token:AIBrollAutoCaptions.key(inv),
            rows:inv.rows.map(r=>({...r})),setToken:inv.setToken,steps:[],source:stamp};
        await prepareChat(item,batch.steps);
    }
    async function prepareChat(item,steps){
        for(const s of steps.slice(item.steps.length)){
            try{item.steps.push(await planStep(s,item));}
            catch(error){
                if(!error.fonts?.length){message("Не применено. "+error.message,false,true);throw error;}
                const picker=ui("Font");
                picker.length=0;picker.add(new Option("Выберите начертание…",""));
                for(const f of error.fonts)picker.add(new Option(f.fullName||f.name,f.name));
                ui("Proposal").hidden=ui("FontChoice").hidden=false;ui("Apply").hidden=true;
                ui("Preview").textContent=error.message+" Повторный запрос в Codex не нужен.";
                picker.onchange=()=>task(async()=>{
                    if(!picker.value)return;
                    s.options=s.options.filter(o=>o.name!=="font").concat({name:"font",value:picker.value});
                    dismiss();
                    if(key(await current(true))!==key(item.t))throw Error("Сменился проект, клиент или композиция.");
                    await prepareChat(item,steps);
                });
                picker.scrollIntoView({block:"nearest"});return;
            }
        }
        check();preview(item);
    }
    async function undoChat(){
        if(!undo || running || recording)return;
        const entry=undo;
        await task(async()=>{
            const t=await current(true);
            if(key(t)!==entry.scope)throw Error("Вернитесь к проекту и композиции последней правки.");
            AIBrollAutoPlan.assertIdle();
            for(const restore of entry.restore)restore(true);
            dismiss();
            while(entry.labels.length){
                status("Возвращаю предыдущий вариант · осталось операций "+entry.labels.length);
                await AIBrollCEP.undoChatEdit(t,entry.labels[entry.labels.length-1],entry.labels.length===1);
                entry.labels.pop();
            }
            while(entry.restore.length){
                entry.restore[entry.restore.length-1](false);
                entry.restore.pop();
            }
            undo=null;
            window.AIBrollAutoPlan.refreshScenes?.();
            const report="Последняя правка чата отменена. Вернул предыдущий вариант.";
            message(report,false,true);status(report,100);activity.result("done","Правка отменена");
        });
    }
    async function applyChat(){
        if(!proposal||running||recording)return;
        const item=proposal,{t}=item;
        let launch;
        dismiss();
        await task(async()=>{
            const total=item.steps.length,notes=[];
            let group,finishStyle;
            try{
                if(key(await current(true))!==key(t))throw Error("Сменился проект, клиент или композиция.");
                const {inv,speaker,layout,source:selected}=await readChat(t);
                const needs=op=>item.steps.some(step=>step.s.op===op);
                if((needs("text")||needs("caption")||needs("position")) && AIBrollAutoCaptions.key(inv)!==item.token)
                    throw Error("Титры изменились. Проверьте их и повторите запрос.");
                if(needs("layout")&&(layout.token!==item.layout.token||speaker!==item.speaker))
                    throw Error("Вставки или спикер изменились. Повторите запрос.");
                if(item.source!==window.AIBrollSpeechLayer?.stamp())throw Error("Изменился исходный слой. Повторите запрос.");
                if(item.steps.some(step=>step.spec?.mode==="replace")){
                    await AIBrollSpeech.ensureRestored();
                    if(!selected)throw Error("Выберите слой с речью для новых субтитров.");
                    if(!await AIBrollSpeech.ensureCaptionSpeech(selected,{check,language:prefs().lang}))
                        throw Error("Подготовка речи отменена, титры сохранены.");
                    const source=(await AIBrollSpeech.planningInputs(true)).aeContext;
                    guard(t)(source);
                    if(speaker && speaker!==source.layer.id)throw Error("Проверьте слой сохранённой синхронизации.");
                }
                group={scope:key(t),labels:AIBrollCEP.beginChatEdit?.(t)||[],restore:[]};
                while(item.steps.length){
                    const step=item.steps[0],{s}=step;
                    if(key(await current(true))!==key(t))throw Error("Сменился проект, клиент или композиция.");
                    check();status("Шаг "+(total-item.steps.length+1)+" из "+total+" · "+({
                        layout:"Адаптирую раскладку в AE",motion:"Обновляю Motion",caption:"Оформляю субтитры",position:"Перемещаю и проверяю титры",
                        text:"Исправляю текст",clientStyle:"Сохраняю черновик",set:"Меняю настройки"
                    }[s.op]||"Открываю действие панели"),100*(total-item.steps.length)/total);
                    if(s.op==="layout"){
                        item.layout=await AIBrollCEP.chatLayouts(inv.composition,speaker,s.value,step.selection,item.layout.token);
                        const audit=item.layout.audit;
                        if(!audit)throw Error("Нет отчёта о проверке раскладки. Обновите панель AE.");
                        activity.phase("Сверяю результат на таймлайне…");
                        const live=await AIBrollCEP.chatLayouts(inv.composition,speaker,"inspect");
                        if(live.token!==item.layout.token)throw Error("Во время проверки таймлайн изменился. Проверьте вставки в AE.");
                        step.label="Раскладка проверена в AE · "+audit.checked+" вставок\n50/50 — "+audit.split+
                            " · полный кадр — "+(audit.checked-audit.split)+" · адаптировано Motion — "+audit.adapted;
                        if(audit.review.length){
                            const warning="Проверьте вставки №"+audit.review.join(", ")+" по времени"+
                                (audit.small.length?" · мелкий текст №"+audit.small.join(", "):"")+
                                (audit.clipped.length?" · текст у границы №"+audit.clipped.join(", "):"")+
                                ". Если подписи трудно прочитать, можно вернуть этим вставкам полный кадр.";
                            notes.push(warning);step.label+="\n"+warning;
                        }
                    }else if(s.op==="position"){
                        const live=await AIBrollCEP.captionInventory();guard(t)(live);
                        if(AIBrollAutoCaptions.key(live)!==item.token)throw Error("Титры изменились. Повторите запрос.");
                        const args=[live.composition,speaker,s.target,s.value,item.layout.token,live.setToken];
                        const move=item.captionEdited?await AIBrollCEP.chatPosition(...args):step.move;
                        if(move.count!==step.move.count)throw Error("Изменилось число титров для перемещения. Проверьте предложение заново.");
                        const result=await AIBrollCEP.chatPosition(...args,move.token);
                        step.label="Положение проверено в AE · "+result.count+" реплик · "+result.y+" px"+(s.target==="split"?" · только на 50/50":"");
                    }else if(s.op==="motion"){
                        assembling=true;
                        try{await AIBrollAutoPlan.revise(step.row,s.value,check,item.settings);}finally{assembling=false;}
                    }else if(s.op==="text" || s.op==="caption"){
                        if(s.op==="text"){
                            const live=await AIBrollCEP.captionInventory();guard(t)(live);
                            const changes=changesFor(live.rows,s);
                            if(changes.length!==step.changes.length || changes.some((c,i)=>c.from!==step.changes[i].from))
                                throw Error("Текст или разбивка реплик изменились. Повторите замену по новым титрам.");
                            await AIBrollAutoCaptions.correct(changes,item.token,check);
                        }
                        else{
                            if(!finishStyle)finishStyle=AIBrollAutoCaptions.chatCheckpoint();
                            await AIBrollAutoCaptions.applyChat(step.spec,guard(t),check,item.token);
                            if(step.spec.custom)refresh();
                        }
                        const next=await AIBrollCEP.captionInventory();guard(t)(next);
                        item.token=AIBrollAutoCaptions.key(next);
                        item.captionEdited=true;
                    }else if(s.op==="clientStyle")await step.draft.apply();
                    else if(s.op==="set"){
                        controls.change(s,step.control);
                        if(s.target!=="autoClient" && step.control.prior!==step.control.next)
                            group.restore.push(verify=>controls.restore(step.control,verify));
                    }
                    else{
                        let node=step.control?.node;
                        if(s.op==="card"){
                            const row=AIBrollAutoPlan.chatCards(t).find(r=>r.id===step.row.id&&r.plan===step.row.plan);
                            node=row?.buttons.get(s.value);
                        }
                        if(!node)throw Error("Действие больше недоступно.");
                        launch=()=>controls.launch(node,s.op!=="open",view);
                        return;
                    }
                    item.steps.shift();
                    if(conversation===key(t))message("Выполнено · "+(s.op==="text"?
                        "Заменено «"+s.target+"» на «"+s.value+"» · "+step.changes.length:step.label.slice(0,700)),false,true);
                }
                check();status("Готово. Выполнено шагов — "+total+"."+activity.timing(),100);
                if(notes.length){
                    status("Выполнено с замечаниями. "+notes.join(" "));
                    activity.result("waiting","Выполнено · есть замечания в чате");
                }else activity.result("done","Выполнено шагов — "+total+" из "+total);
            }catch(error){
                if(conversation===key(t))message("Остановлено. Завершено "+(total-item.steps.length)+" из "+total+". "+error.message,false,true);
                throw error;
            }finally{
                if(group){
                    AIBrollCEP.endChatEdit?.();
                    if(finishStyle)group.restore.push(finishStyle());
                    if(group.labels.length||group.restore.length)undo=group;
                    else if(total!==item.steps.length)undo=null;
                }
            }
        });
        if(launch){
            const step=item.steps.shift();
            try{
                status("");activity.result("waiting","Действие передано панели · проверьте результат");launch();
                message((step.s.op==="open"?"Открыто для ручного действия":"Передано панели, проверьте результат")+" · "+step.label,false,true);
                if(item.steps.length)preview(item);
            }catch(e){activity.result("error","Не запущено · "+e.message);status(e.message,-1);message("Не запущено. "+e.message,false,true);}
        }
    }
    const micLimit=180;
    let micApproved="",checkingMic=false;
    const privacyHint="Включите доступ к микрофону для устройства, приложений и классических приложений Windows.";
    function micHint(text,settings=false){
        ui("MicHelp").hidden=!text;ui("MicHint").textContent=text;
        ui("MicActions").hidden=!settings || !window.AIBrollWindowsAudio?.available();
    }
    function micSettings(sound){
        const hint=sound?"Выберите микрофон в разделе «Система → Звук → Ввод».":privacyHint;
        micHint(hint+" Вернитесь и нажмите «Повторить».",true);
        window.AIBrollWindowsAudio.settings(sound,()=>micHint(hint+
            " Нажмите Win + R и введите "+(sound?"ms-settings:sound":"ms-settings:privacy-microphone")+".",true));
    }
    function micError(code,detail){
        const errors={
            10:privacyHint,11:"Микрофон не найден. Подключите его и проверьте устройство ввода.",
            12:"Микрофон занят. Закройте приложение, которое использует его, или выберите другой вход.",
            13:"Этот вход не поддерживает запись моно 16 кГц. Выберите другой микрофон.",
            14:"Не удалось открыть микрофон. Проверьте разрешения и устройство ввода.",
            15:"Запись слишком короткая. Говорите не менее четверти секунды.",
            16:"Микрофон не ответил вовремя. Проверьте устройство ввода."
        };
        if(code!==15)micApproved="";
        const message=detail||errors[code]||errors[14];
        ui("Mic").textContent="Повторить";
        micHint(message+" Можно также поставить курсор в поле правки и нажать Win + H.",code!==15);
        status(message+" Доступен голосовой ввод Win + H.",-1);ui("Prompt").focus();
    }
    async function transcribeMic(bytes,origin,provider){
        status(provider==="codex"?"Codex расшифровывает аудио…":"Whisper распознаёт правку на компьютере…",50);
        let raw="";
        for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode.apply(null,bytes.subarray(i,i+8192));
        const pcm=btoa(raw);raw="";bytes.fill(0);
        const result=await AIBrollHelper.requestJson("/auto/voice",{method:"POST",body:{pcm,provider},timeout:390000});
        check();
        if(origin!==scope)throw Error("Сменился проект или клиент. Повторите диктовку.");
        ui("Prompt").value=(ui("Prompt").value+" "+result.text).trim();
        if(ui("Prompt").value.length>ui("Prompt").maxLength)throw Error("Расшифровка сохранена целиком. Разделите правку на части до 12 000 символов.");
        status("Проверьте текст и нажмите «Отправить».");activity.result("waiting","Диктовка готова · нажмите «Отправить»");ui("Prompt").focus();
    }
    async function mic(){
        if(recording){recording.finish(true);return;}
        if(running||checkingMic||!AIBrollHelper.isConnected())return;
        const origin=scope,provider=ui("MicProvider").value;
        const consent=provider==="codex"
            ?"При завершении или через 3 минуты запись будет отправлена в Codex для расшифровки. Для работы без передачи звука выберите Whisper."
            :"Whisper расшифрует запись на этом компьютере. Звук не передаётся в Codex.";
        checkingMic=true;
        try{
            if(micApproved!==provider && !await AIBrollDialog.confirm(
                "Запись с микрофона по умолчанию длится до 3 минут. "+consent+" «Отмена» прервёт запись без отправки. Текст правки можно проверить. Разрешение действует до закрытия панели или смены способа расшифровки.",
                {title:"Разрешить доступ к микрофону?",acceptLabel:"Разрешить и начать"})){
                micHint("Микрофон выключен. Нажмите «Разрешить доступ», чтобы снова открыть запрос.");
                ui("Mic").textContent="Разрешить доступ";status("");return;
            }
            const health=await AIBrollHelper.requestJson("/health",{timeout:5000});
            if(health.dictation!=="pcm-180-codex-v1")throw Error("Для диктовки до 3 минут обновите и перезапустите Helper.");
        }catch(error){micHint(error.message);return;}
        finally{checkingMic=false;}
        if(running||recording||origin!==scope||provider!==ui("MicProvider").value||document.hidden||!AIBrollHelper.isConnected())return;
        let stream,ctx,processor,input,timer,ticker,child,done=false,listening=false,stopping=false,count=0;
        const bytes=new Uint8Array(micLimit*32000);
        function close(){
            done=true;clearTimeout(timer);clearInterval(ticker);
            stream?.getTracks().forEach(track=>track.stop());
            processor?.disconnect();input?.disconnect();
            if(ctx)void ctx.close().catch(()=>{});
            recording=null;ui("Mic").textContent="Диктовать";ui("Mic").setAttribute("aria-pressed","false");
            ui("Send").hidden=false;ui("MicCancel").hidden=true;
            micHint("");status("");enabled();
        }
        function fail(code,detail){
            if(done)return;
            finish(false);micError(code,detail);
        }
        function finish(send){
            if(done)return;
            if(child && send && listening){
                if(stopping)return;
                stopping=true;clearTimeout(timer);clearInterval(ticker);timer=setTimeout(()=>fail(16),10000);
                micHint("Завершаю запись…");child.stdin.end("s");return;
            }
            if(child)child.stdin.destroy();
            close();
            if(!send||!listening){bytes.fill(0);return;}
            if(count<8000){bytes.fill(0);micError(15);return;}
            void task(()=>transcribeMic(bytes.subarray(0,count),origin,provider));
        }
        function ready(){
            listening=true;micApproved=provider;clearTimeout(timer);
            ui("Mic").textContent="Завершить";ui("Mic").setAttribute("aria-pressed","true");
            ui("MicCancel").hidden=false;ui("Send").hidden=true;
            const start=Date.now();
            function tick(){
                const sec=Math.min(micLimit,Math.floor((Date.now()-start)/1000));
                micHint("Запись "+Math.floor(sec/60)+":"+String(sec%60).padStart(2,"0")+" / 3:00 · "+
                    (provider==="codex"?"При завершении аудио уйдёт в Codex.":"Whisper на компьютере."));
            }
            tick();ticker=setInterval(tick,1000);status("Запись с микрофона…");
            timer=setTimeout(()=>finish(true),micLimit*1000);
        }
        recording={finish};enabled();ui("Mic").textContent="Отмена";micHint("Открываю микрофон…");
        timer=setTimeout(()=>fail(16),15000);
        try{
            if(window.AIBrollWindowsAudio?.available()){
                child=window.AIBrollWindowsAudio.open(false);
                child.on("error",()=>fail(14));
                child.stdin.on("error",()=>{}); // The close code also covers a simultaneous automatic stop.
                child.stdout.on("error",()=>fail(14));
                child.stdout.on("data",chunk=>{
                    if(done)return;
                    if(!listening){
                        if(chunk[0]!==82){fail(14);return;}
                        ready();chunk=chunk.subarray(1);
                    }
                    if(chunk.length>bytes.length-count){fail(14);return;}
                    bytes.set(chunk,count);count+=chunk.length;
                });
                child.on("close",code=>{
                    child=null;
                    if(done)return;
                    if(code!==0||!listening||count%2){fail(code||14);return;}
                    finish(true);
                });
                return;
            }
            stream=await navigator.mediaDevices.getUserMedia({audio:true});
            if(done){stream.getTracks().forEach(track=>track.stop());return;}
            ctx=new AudioContext({sampleRate:16000});await ctx.resume();
            if(done)return;
            if(ctx.sampleRate!==16000){fail(13);return;}
            input=ctx.createMediaStreamSource(stream);processor=ctx.createScriptProcessor(2048,1,1);
            const samples=new Int16Array(bytes.buffer);
            processor.onaudioprocess=function(e){
                if(done)return;
                const data=e.inputBuffer.getChannelData(0).subarray(0,samples.length-count/2);
                for(let i=0;i<data.length;i++)samples[count/2+i]=Math.round(32767*Math.max(-1,Math.min(1,data[i])));
                count+=data.length*2;if(count===bytes.length)finish(true);
            };
            input.connect(processor);processor.connect(ctx.destination);ready();
        }catch(error){
            const codes={NotAllowedError:10,NotFoundError:11,NotReadableError:12};
            fail(codes[error.name]||14,window.AIBrollWindowsAudio?.available()?error.message:"");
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
        // Measure the sticky header at click time, including a wrapped undo button or error.
        const bar=ui("Activity").closest(".quickbar");
        bar.querySelector(".quickbar-links").addEventListener("click",event=>{
            const link=event.target.closest('a[href^="#"]');
            const section=link && el(link.hash.slice(1));
            if(section)section.style.scrollMarginTop=(bar.offsetHeight+12)+"px";
        });
        window.setInterval(activity.render,500);
        ui("Load").value=load("loadMode","balanced");
        if(!ui("Load").value)ui("Load").value="balanced";
        ui("Load").onchange=()=>save("loadMode",ui("Load").value);
        window.setInterval(window.AIBrollAssembly.poll,5000);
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
            draftSource=window.AIBrollSpeechLayer.stamp();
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
            draftSource=window.AIBrollSpeechLayer.stamp();
        });
        ui("Run").onclick=()=>task(async()=>{
            const audio=window.AIBrollSpeechLayer.audioOnly();
            await window.AIBrollSpeechLayer.refresh();
            check();
            // A selection can change between polls. Never expand a click on
            // "Создать субтитры" into a full edit, even if a video is now active.
            return build(audio || window.AIBrollSpeechLayer.audioOnly());
        });
        ui("Rewrite").onclick=()=>task(()=>build(true));
        ui("Send").onclick=()=>task(send);
        ui("CheckLayout").onclick=()=>task(checkLayout);
        ui("CenterSplit").onclick=()=>task(centerSplit);
        ui("Mic").onclick=mic;
        ui("MicProvider").value=load("micProvider","codex")==="local"?"local":"codex";
        ui("MicProvider").onchange=()=>{
            micApproved="";save("micProvider",ui("MicProvider").value);
            micHint("");ui("Mic").textContent="Диктовать";status("");
        };
        ui("MicCancel").onclick=()=>recording?.finish(false);
        ui("MicPrivacy").onclick=()=>micSettings(false);
        ui("MicSound").onclick=()=>micSettings(true);
        ui("Stop").onclick=()=>{
            stopped=true;enabled();status("Останавливаю после текущей операции…");
            if(assembling)AIBrollAutoPlan.stop();
        };
        ui("Dismiss").onclick=()=>{dismiss();activity.result("idle","Предложение отменено");message("Оставшиеся шаги отменены.",false,true);};
        ui("Clear").onclick=()=>{
            if(conversation)localStorage.removeItem(prefix+"chat:"+conversation);
            const draft=ui("Prompt").value;resetChat();ui("Prompt").value=draft;status("");
        };
        ui("Apply").onclick=applyChat;
        ui("Undo").onclick=undoChat;
        window.addEventListener("pagehide",()=>recording?.finish(false));
        document.addEventListener("visibilitychange",()=>{if(document.hidden)recording?.finish(false);});
        window.addEventListener("aibroll:disconnected",()=>recording?.finish(false));
        window.addEventListener("focus",async function(){
            if(ui("Studio").hidden || running)return;
            try{
                const next=key(await current(true));
                if(!running&&!recording)restoreChat(next);
                if(draftScope && draftScope!==next){ui("Text").value="";draftScope="";}
            }catch(_){dismiss();}
        });
        window.addEventListener("aibroll:profile",refresh);
        window.addEventListener("aibroll:styles",refresh);
        window.addEventListener("aibroll:connected",refresh);
        window.setInterval(()=>{if(!ui("Studio").hidden){enabled();void syncChat();}},2500);
        if(load("view",false))view(true);
    }
    document.addEventListener("DOMContentLoaded",start);
}());
