/* global AIBrollCEP */
(function(){
    "use strict";
    const byId=id=>document.getElementById(id);
    let remember=null, pending,stamp="",choice=null,problem="",locked=false;
    function show(info){
        const rows=info.rows||[], key="aibroll:source:1:"+JSON.stringify([info.projectFile,info.compId]);
        let saved;
        if(info.projectFile)try{saved=JSON.parse(localStorage.getItem(key));}catch(_){}
        const match=rows.find(r=>r.id===saved?.id && r.sourceId===saved.sourceId);
        // AE assigns new IDs even when the very same movie is dropped back in.
        // Don't clear the pin during a temporary empty/invalid inventory.
        const chosen=match || (rows.length===1 ? rows[0] : null);
        const next=chosen?[info.compId,info.projectFile,chosen.id,chosen.sourceId]:null;
        const change=JSON.stringify(next)!==JSON.stringify(choice);
        choice=next;
        remember=chosen && info.projectFile ? function(){
            if(match && match.name===chosen.name)return;
            try{localStorage.setItem(key,JSON.stringify({id:chosen.id,sourceId:chosen.sourceId,name:chosen.name}));}catch(_){}
        }:null;
        if(match && match.name!==saved.name)remember?.();
        problem=info.error || (!rows.length ? info.reason || "Добавьте на таймлайн видео с включённой речью (MP4, MOV или M4V)." :
            saved && !match ? "Сохранённый слой недоступен. Выберите источник заново." : "Выберите слой с речью");
        const fingerprint=JSON.stringify([key,rows,next,problem]);
        if(stamp===fingerprint)return;
        stamp=fingerprint;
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
                await refresh();
            }catch(e){byId("speechPickPrompt").textContent=e.message;}
        };
        byId("speechPickPrompt").textContent=chosen?(picker.hidden?"Речь · "+chosen.name:"Слой с речью"):problem;
        if(change)window.AIBrollSpeedPreview?.clear();
        window.dispatchEvent(new CustomEvent("aibroll:source",{detail:{change}}));
    }
    function refresh(){
        if(!pending)pending=AIBrollCEP.getSpeechLayers().then(show,e=>show({error:e.message,rows:[]})).finally(()=>{pending=null;});
        return pending;
    }
    window.AIBrollSpeechLayer={
        refresh,
        ready:()=>!!choice,
        lock:value=>{locked=value;byId("speechPick").disabled=value;},
        async args(pin){
            await refresh();
            if(!choice)throw Object.assign(Error(problem),{code:"NO_LAYER_SELECTED"});
            if(pin)remember?.();
            return choice.slice();
        }
    };
    document.addEventListener("DOMContentLoaded",function(){
        void refresh();
        window.addEventListener("focus",refresh);
    });
}());
