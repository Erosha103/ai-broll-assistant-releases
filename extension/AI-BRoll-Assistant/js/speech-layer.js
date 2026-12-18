/* global AIBrollCEP */
(function(){
    "use strict";
    const byId=id=>document.getElementById(id);
    let remember=null, pending,stamp="",choice=null,problem="",problemCode="",inventoryFailed=false,locked=false;
    let activeKey="",nativeId=null,preferred=null,sourceStamp="",audioOnly=false;
    function show(info){
        const rows=info.rows||[], key="aibroll:source:1:"+JSON.stringify([info.projectFile,info.compId]);
        let saved;
        if(info.projectFile)try{saved=JSON.parse(localStorage.getItem(key));}catch(_){}
        const selected=rows.filter(r=>r.selected);
        if(info.compId && key!==activeKey){activeKey=key;nativeId=null;preferred=null;}
        if(info.compId){
            // A fresh timeline selection wins. A panel override remains usable
            // while AE keeps the previous selection, or selects a caption/B-roll.
            const current=selected.length===1?selected[0]:null;
            if(current && current.id!==nativeId)preferred=current;
            nativeId=current?.id||null;
        }
        const find=p=>p && rows.find(r=>r.id===p.id && r.sourceId===p.sourceId);
        const match=find(preferred) || (selected.length===1 && selected[0]) || find(saved);
        // AE assigns new IDs even when the very same movie is dropped back in.
        // Don't clear the pin during a temporary empty/invalid inventory.
        const chosen=match || (rows.length===1 ? rows[0] : null);
        const next=chosen?[info.compId,info.projectFile,chosen.id,chosen.sourceId]:null;
        const nextStamp=next?JSON.stringify([next,chosen.timing]):"";
        const change=nextStamp!==sourceStamp;
        sourceStamp=nextStamp;
        audioOnly=!!chosen?.audioOnly;
        choice=next;
        remember=chosen && info.projectFile ? function(){
            if(find(saved)===chosen && saved.name===chosen.name)return;
            try{localStorage.setItem(key,JSON.stringify({id:chosen.id,sourceId:chosen.sourceId,name:chosen.name}));}catch(_){}
        }:null;
        if(find(saved)===chosen && chosen && chosen.name!==saved.name)remember?.();
        inventoryFailed=!!info.error;
        problem=info.error || (!rows.length ? info.reason || "Добавьте на таймлайн видео со звуком, WAV или MP3." :
            saved && !match ? "Сохранённый слой недоступен. Выберите источник заново." : "Выберите слой с речью");
        problemCode=info.code || (!rows.length && info.reasonCode) ||
            (rows.length>1 ? "SPEECH_CHOICE_REQUIRED" : "NO_LAYER_SELECTED");
        const fingerprint=JSON.stringify([key,rows,next,problem,problemCode]);
        if(stamp===fingerprint)return;
        stamp=fingerprint;
        if(!chosen && window.AIBrollDiagnostics && !["NO_PROJECT","NO_COMPOSITION","NO_LAYER_SELECTED"].includes(problemCode)){
            window.AIBrollDiagnostics.write("speech_source","stage",{area:"speech",code:problemCode,count:rows.length});
        }
        const picker=byId("speechPick");
        picker.hidden=rows.length===0 || rows.length===1 && !!chosen;
        picker.length=0;
        picker.add(new Option("Выберите слой…",""));
        for(const r of rows)picker.add(new Option("№"+r.index+" · "+r.name+(!r.source || r.name===r.source?"":" — "+r.source),String(r.id)));
        picker.value=chosen?String(chosen.id):"";
        picker.onchange=async function(){
            if(locked||!this.value){this.value=chosen?String(chosen.id):"";return;}
            const picked=rows.find(r=>String(r.id)===this.value);
            if(!picked || !info.projectFile){this.value="";byId("speechPickPrompt").textContent="Сохраните проект.";return;}
            try{
                localStorage.setItem(key,JSON.stringify({id:picked.id,sourceId:picked.sourceId,name:picked.name}));
                preferred=picked;
                await refresh();
            }catch(e){byId("speechPickPrompt").textContent=e.message;}
        };
        byId("speechPickPrompt").textContent=chosen?(audioOnly?"Аудио · "+chosen.name+" · доступны речь и субтитры":picker.hidden?"Речь · "+chosen.name:"Слой с речью"):problem;
        if(change)window.AIBrollSpeedPreview?.clear();
        window.dispatchEvent(new CustomEvent("aibroll:source",{detail:{change}}));
    }
    function refresh(){
        if(!pending)pending=AIBrollCEP.getSpeechLayers().then(show,e=>show({error:e.message,code:e.code,rows:[]})).finally(()=>{pending=null;});
        return pending;
    }
    window.AIBrollSpeechLayer={
        refresh,
        ready:()=>!!choice,
        audioOnly:()=>audioOnly,
        stamp:()=>sourceStamp,
        problem:()=>choice?"":problem,
        lock:value=>{locked=value;byId("speechPick").disabled=value;},
        async args(pin){
            await refresh();
            if(!choice)throw Object.assign(Error(problem),{code:problemCode,missingChoice:!inventoryFailed});
            if(pin)remember?.();
            return choice.slice();
        }
    };
    document.addEventListener("DOMContentLoaded",function(){
        void refresh();
        window.addEventListener("focus",refresh);
    });
}());
