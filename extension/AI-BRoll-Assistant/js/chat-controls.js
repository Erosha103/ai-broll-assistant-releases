/* global AIBrollProfile */
(function(){
    "use strict";
    // Only expose known user-facing controls. Never enumerate fields from dialogs, paths or credentials.
    const ids=s=>s.trim().split(/\s+/);
    const set=ids(
        "autoRate autoLang autoPreset autoStyle autoModel autoEffort autoText "+
        "editVersion editScope editWishes pref-imageSearch pref-imageGeneration pref-video pref-web pref-motion pref-clientMedia "+
        "pref-frequency pref-duration pref-selection pref-speaker pref-series pref-repetition "+
        "styleName styleDescription styleClients styleVersionNote styleTestTask "+
        "refStart refEnd refLoop refEconomy refNativeRate refMode refFocus refStyleOnly refStyleExclude refNotes "+
        "speechSpeedRate speechRecognitionLanguage speechTranscript "+
        "capSource capMode capRange capWidth capAllaWidth capLines capHold capClean capFlatten capGlossary capFilter "+
        "capPreset capOnlyFavorites capSize capFill capStroke capOutline capAccent capY capAnimation capBackground capRoundness "+
        "capBox capShadow capStyleName capFirst capSecond capNested capRoot capScope capDecorate "+
        "brollFrequency brollDuration brollStyle codexModel codexEffort diagnosticsFrom diagnosticsTo diagnosticsFromTime diagnosticsToTime diagnosticsFormat");
    const run=ids(
        "autoListen autoProfile autoRead autoRewrite autoRun fullView checkCodexConnection diagnosticsFolder "+
        "editLearn editLibrary editStyles editGeneral editBack editApply styleNew styleImport styleExport styleTrain styleDuplicate "+
        "styleAddRule styleFork styleTest styleSave styleTestStart editToStyle "+
        "refBrowse refPrev refPlay refNext refFull refResetRange refMarkStart refMarkEnd refAnalyze refStyleQueue refStyleTrain "+
        "refImport refExport refReconstruct refRefine refDraft speechSpeedPreview speechSpeedApply speechLoadButton speechReloadWorkspace "+
        "speechRecognizeButton speechSyncButton speechPhraseToggle speechSaveButton capFavorite capChooseFont capSaveStyle "+
        "capCopy capCopyLetters capTemplates capPrepare capSaveDraft capLoadDraft capCreate capReplace capText capStyle capPrev capPlay capNext "+
        "brollFullButton brollFirstHalfButton brollSecondHalfButton brollCreateButton brollReplaceButton brollSearchRemainingButton "+
        "brollPriorCheckButton brollApproveAllButton brollInsertButton brollCloseGapsButton lessonSave");
    const open=ids(
        "autoMicProvider autoConnectButton diagnosticsExport diagnosticsClear editUnlink editReset styleCatalog styleArchive styleRemove "+
        "styleAutoAccept styleResolve styleVersions styleRestore stylePublish styleClear refHistory refRestore refApprove refReject refStop "+
        "speechPick speechSpeedUndo speechDeleteButton capFile capTemplate capClearLetters capDelete brollCancelButton lessonRemove");
    const el=id=>document.getElementById(id);
    const norm=s=>s.trim().toLowerCase();
    function describe(node){
        const label=node.closest("label")?.firstChild?.textContent;
        return (node.getAttribute("aria-label")||node.title||label||(node.tagName==="BUTTON"&&node.textContent)||node.id).trim().slice(0,80);
    }
    function controls(){
        const out=[{op:"set",id:"autoClient",label:"Выбрать или создать клиента по имени"}];
        for(const [op,list] of Object.entries({set,run,open}))for(const id of list){
            const node=el(id);
            if(!node)continue;
            const item={op,id,label:describe(node)};
            if(op==="set"){
                if(node.options)item.choices=Array.from(node.options).filter(o=>!o.disabled).slice(0,35).map(o=>o.text.slice(0,70));
                else item.type=node.type;
                if(node.type==="checkbox")item.current=node.checked;
                else if(node.options)item.current=node.selectedOptions[0]?.text.slice(0,70);
                else if(["number","color","range"].includes(node.type))item.current=node.value;
            }
            out.push(item);
        }
        return out;
    }
    function prepare(step){
        const {op,target:id,value}=step, node=el(id);
        const spec=controls().find(c=>c.id===id&&c.op===op);
        if(!spec)throw Error("Действие панели недоступно.");
        if(op!=="set")return {node,label:(op==="run"?"Запустить":"Открыть вручную")+" · "+spec.label};
        const bad=()=>{throw Error("Проверьте значение поля «"+spec.label+"».");};
        let next=value,shown=value;
        if(id==="autoClient"){
            if(!value.trim()||value.length>100||value.includes(",")||value===":new:")bad();
        }else if(node.options){
            const matches=Array.from(node.options).filter(o=>!o.disabled && o.value!==":new:" &&
                (o.value===value || norm(o.text)===norm(value)));
            if(matches.length!==1)bad();
            next=matches[0].value;shown=matches[0].text;
        }else if(node.type==="checkbox"){
            if(!/^(true|false)$/.test(value))bad();
            next=value==="true";shown=next?"вкл.":"выкл.";
        }else{
            const probe=node.cloneNode(false);probe.value=value;
            if(!probe.checkValidity() || probe.value!==value && !(node.type==="color"&&/^#[a-f\d]{6}$/i.test(value)) ||
               node.maxLength>=0 && value.length>node.maxLength || (!value.trim() && node.type==="number"))bad();
            next=probe.value;
        }
        return {node,next,label:spec.label+" → "+shown,prior:node.type==="checkbox"?node.checked:node.value};
    }
    function change(step,prepared){
        const {node,next,prior}=prepare(step);
        if(prepared.next!==next || prior!==prepared.prior)throw Error("Настройка изменилась после предпросмотра. Повторите запрос.");
        if(step.target==="autoClient")return AIBrollProfile.addClient(next);
        if(node.disabled && !node.id.startsWith("auto"))throw Error("Поле недоступно · "+describe(node));
        if(node.type==="checkbox")node.checked=next;
        else node.value=next;
        node.dispatchEvent(new Event("input",{bubbles:true}));
        node.dispatchEvent(new Event("change",{bubbles:true}));
    }
    function launch(node,run,view){
        const id=node.id;
        if(!node.isConnected)throw Error("Карточка изменилась. Повторите запрос.");
        const auto=!!node.closest("#autoStudio") && id!=="speechPick";
        if(document.body.classList.contains("auto-view")!==auto)view(auto);
        if(node.closest("#clientStyles"))AIBrollProfile.studio("styles");
        if(node.closest("#refLearning") && el("refLearning").hidden)AIBrollProfile.studio(id.startsWith("refStyle")?"queue":"general");
        for(let parent=node.parentElement;parent;parent=parent.parentElement)if(parent.tagName==="DETAILS")parent.open=true;
        if(node.closest("[hidden]") || !node.getClientRects().length || run && node.disabled){
            view(true);throw Error("Действие сейчас недоступно · "+describe(node));
        }
        node.scrollIntoView({block:"center"});node.focus();
        if(run)node.click();
    }
    function restore(prepared,verifyOnly){
        const {node,next,prior}=prepared;
        if(!node.isConnected || (node.type==="checkbox"?node.checked:node.value)!==next)
            throw Error("Настройка изменилась после правки. Проверьте «"+describe(node)+"».");
        if(verifyOnly)return;
        if(node.type==="checkbox")node.checked=prior;else node.value=prior;
        node.dispatchEvent(new Event("input",{bubbles:true}));
        node.dispatchEvent(new Event("change",{bubbles:true}));
    }
    window.AIBrollChatControls={controls,prepare,change,restore,launch};
}());
