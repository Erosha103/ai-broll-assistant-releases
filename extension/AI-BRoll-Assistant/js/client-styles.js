/* global AIBrollCEP, AIBrollHelper, AIBrollReference, AIBrollMotion */
(function () {
    "use strict";
    var sectionNames = {identity:"Общий характер", palette:"Палитра", type:"Типографика", composition:"Композиция",
        geometry:"Геометрия", light:"Свет и тени", movement:"Характер движения", timing:"Тайминги", transition:"Переходы",
        infographics:"Инфографика", metaphor:"Метафоры", complexity:"Сложность", technical:"Реализация", technique:"Приёмы",
        instructions:"Ручная инструкция"};
    var levelNames = {required:"Обязательное",preferred:"Предпочтение",variation:"Вариация",technique:"Приём",forbidden:"Запрет"};
    var changeNames = {new:"Новое знание",confirmed:"Подтверждение",refine:"Уточнение",variation:"Вариация",conflict:"Противоречие"};
    var sceneNames = {motion:"Графика",talking:"Говорящий человек",video:"Видео",photo:"Фото",web:"Веб-сцена",captions:"Субтитры",
        foreign:"Сторонний материал",mixed:"Смешанная сцена"};
    var store = [], profile, busy, dirty, testing, rules = [];
    var el = function (key) { return document.getElementById("style" + key); };
    var fileApi = window.cep_node ? function (name) { return window.cep_node.require(name); } : window.require;

    function append(parent,tag,text,className) {
        var node=document.createElement(tag);
        if (text!==undefined) node.textContent=text;
        if (className) node.className=className;
        parent.appendChild(node);
        return node;
    }
    function button(parent,text,action) {
        var b=append(parent,"button",text,"button secondary compact-button");
        b.type="button";
        b.onclick=action;
        return b;
    }
    function options(node,rows,value) {
        node.textContent="";
        rows.forEach(function (item) { append(node,"option",item[1]).value=item[0]; });
        node.value=value;
        if(node.selectedIndex<0)node.selectedIndex=0;
    }
    function request(action,body) {
        return AIBrollHelper.requestJson("/motion/styles/"+action,{method:"POST",body:body||{},timeout:30000});
    }
    function status(text,kind,target) {
        var output=el(target||"Status");
        output.textContent=text;
        output.className="status "+(kind||"info");
        output.hidden=!text;
    }
    function model() { return profile && (profile.draft || profile.versions[profile.versions.length-1]); }
    function revision() { return {id:profile.id,edition:profile.edition}; }
    function changed() { dirty=true; }
    function setBusy() {
        ["New","Catalog","Export","Import","Editor"].forEach(function(key){el(key).disabled=!!busy || !!testing;});
        el("TestStart").disabled=!!busy || !!testing || !!profile?.archived || !el("TestTask").value.trim();
    }
    async function run(work,target) {
        if (busy || testing) return;
        if (!AIBrollHelper.isConnected()) { status("Подключите Helper.","error",target); return; }
        busy=true;setBusy();
        try { await work(); }
        catch (error) { status(error.message || "Операция со стилем не выполнена.","error",target); }
        finally { busy=false;setBusy(); }
    }
    async function permissionToDiscard() {
        return !dirty || window.AIBrollDialog.confirm("В форме остались несохранённые изменения.",
            {title:"Перейти к другому стилю?",acceptLabel:"Перейти"});
    }
    async function refresh() {
        store=(await request("list")).styles;
        options(el("Catalog"),[["","Выберите стиль"]].concat(store.map(function(row){
            return [row.id,row.title+(row.archived?" · архив":row.versions.length?" · v"+row.versions.length:" · черновик")];
        })),profile?.id||"");
        window.dispatchEvent(new CustomEvent("aibroll:styles"));
        return store;
    }
    function field(row,label,tag,value,limit) {
        var name=append(row,"label",label), control=append(name,tag);
        if (value) control.value=value;
        if (limit) control.maxLength=limit;
        control.addEventListener("input",changed);
        return control;
    }
    function ruleRow(value) {
        var box=append(el("Rules"),"fieldset",undefined,"style-entry");
        var grid=append(box,"div",undefined,"style-form");
        var section=field(grid,"Раздел","select");
        var level=field(grid,"Уровень","select");
        options(section,Object.entries(sectionNames),value.section);
        options(level,Object.entries(levelNames),value.level);
        var slot=field(grid,"Роль правила","input",value.slot,64);
        var description=field(box,"Правило","textarea",value.text,520);
        description.rows=2;
        var extras=append(box,"div",undefined,"style-form");
        var hex=field(extras,"Цвет HEX","input",value.color,7), color=append(hex.parentElement,"input",undefined,"style-palette-swatch");
        color.type="color"; color.value=value.color || "#ffffff";
        color.onchange=function() { hex.value=color.value.toUpperCase(); changed(); };
        hex.onchange=function() { if (/^#[0-9a-f]{6}$/i.test(hex.value)) color.value=hex.value; };
        var font=field(extras,"Шрифт PostScript","input",value.font,96);
        var fallback=field(extras,"Допустимая замена","input",value.fallback,96);
        function extrasVisibility() {
            hex.parentElement.hidden=section.value!=="palette";
            font.parentElement.hidden=fallback.parentElement.hidden=section.value!=="type";
        }
        section.onchange=extrasVisibility;extrasVisibility();
        var topics=field(box,"Темы через запятую","input",(value.topics||[]).join(", "),390);
        var meta=[value.manual?"Ручное правило":"Из анализа",value.confidence==="high"?"высокая уверенность":
            value.confidence==="medium"?"средняя уверенность":"низкая уверенность"];
        if (value.evidence?.length) meta.push(value.evidence.length+" наблюд.");
        append(box,"p",meta.join(" · "),"hint");
        var item={box:box,toRule:function() {
            return {id:value.id,section:section.value,level:level.value,slot:slot.value.trim(),text:description.value.trim(),
                color:section.value==="palette"?hex.value.trim():"",font:section.value==="type"?font.value.trim():"",
                fallback:section.value==="type"?fallback.value.trim():"",topics:split(topics.value),confidence:value.confidence};
        }};
        button(box,"Убрать правило из черновика",function() {
            rules=rules.filter(function(candidate){return candidate!==item;});box.remove();changed();
        });
        rules.push(item);
    }
    function split(text) { return text.split(",").map(function(s){return s.trim();}).filter(Boolean); }
    function renderChanges() {
        var body=el("ProposalList");
        body.textContent="";
        el("Proposals").hidden=!profile.pending.length;
        el("ProposalTitle").textContent="Предложения к стилю · "+profile.pending.length;
        if (profile.pending.length) el("Proposals").open=true;
        profile.pending.forEach(function(change){
            var row=append(body,"div",undefined,"style-entry "+(change.type==="conflict"?"style-conflict":""));
            var next=change.next,prev=change.previous,caption=sectionNames[next.section]+" / "+next.slot;
            append(row,"strong",changeNames[change.type]+" · "+caption);
            if(prev)append(row,"p","Прежнее · "+[prev.color,prev.font,prev.text].filter(Boolean).join(" · "));
            append(row,"p","Предложение · "+[next.color,next.font,next.text].filter(Boolean).join(" · "));
            append(row,"p",next.evidence.map(function(p){return p.start.toFixed(2)+"–"+p.end.toFixed(2)+" с";}).join(", "),"hint");
            var select=append(row,"select");
            select.setAttribute("aria-label","Решение · "+caption); select.dataset.change=change.id;
            var rows=[["","Отложить"],["keep","Оставить прежнее / пропустить"],["variation","Добавить как вариацию"]];
            if (change.type==="new" || change.type==="confirmed") rows.splice(1,0,["accept","Принять"]);
            if (next.section==="palette" && next.color) rows.push(["accent","Добавить как акцент"]);
            if (prev && (model().rules||[]).some(function(r){return r.id===prev.id;}) && change.type!=="confirmed")
                rows.push(["replace","Заменить прежнее"],["remove","Убрать прежнее правило"]);
            options(select,rows,"");
        });
    }
    function renderResearch() {
        var body=el("Sources");body.textContent="";
        var local=new Map(profile.research.map(function(r){return [r.reportId,r];}));
        var value=model();
        if (!value.sources.length) { append(body,"p","Разборов пока нет.","hint");return; }
        value.sources.forEach(function(s){
            var row=append(body,"div",undefined,"style-entry"), research=local.get(s.reportId);
            append(row,"strong",research ? research.name : "Источник из пакета");
            append(row,"p",s.start.toFixed(2)+"–"+s.end.toFixed(2)+" с · обработано "+s.processed+
                " из "+s.sourceFrames+" · передано Codex "+s.visual+(research?" · сцен "+research.scenes:""),"hint");
            if(research)button(row,"Показать сцены",function(){
                return run(async function(){
                    var reply=await request("report",{id:profile.id,reportId:s.reportId});
                    var old=row.querySelector(".style-report");if(old){old.remove();return;}
                    var report=append(row,"div",undefined,"style-report");
                    reply.reports.forEach(function(part) {
                        append(report,"p",part.summary);
                        part.styleScenes.forEach(function(scene){
                            append(report,"p",(reply.start+scene.start).toFixed(2)+"–"+(reply.start+scene.end).toFixed(2)+" с · "+
                                sceneNames[scene.kind]+" · "+scene.function+" · "+scene.content+" · "+scene.visual+
                                "\nДвижение · "+scene.motion+"\nПереход · "+scene.transition+"\nAE · "+scene.native);
                        });
                        part.styleFindings.filter(function(f){return ["one-off","uncertain"].includes(f.classification);})
                            .forEach(function(f){append(report,"p",f.rule.text,"hint");});
                    });
                });
            });
        });
    }
    function renderDiff() {
        var snapshot=profile.versions.find(function(v){return v.version===Number(el("Versions").value);});
        ["Restore","Fork","Test"].forEach(function(key){el(key).disabled=!snapshot || profile.archived && key!=="Fork";});
        var body=el("Diff");body.textContent="";
        if(!snapshot)return;
        var previous=profile.versions.find(function(v){return v.version===snapshot.version-1;});
        var old=new Map((previous?.rules||[]).map(function(r){return [r.id,r];}));
        append(body,"p","Версия "+snapshot.version+" · "+new Date(snapshot.date).toLocaleString("ru-RU")+
            (snapshot.note?" · "+snapshot.note:""));
        if(previous && (snapshot.title!==previous.title || snapshot.description!==previous.description ||
            snapshot.clients.join()!==previous.clients.join())) append(body,"p","Изменены название, описание или привязки.");
        snapshot.rules.forEach(function(r){
            var prior=old.get(r.id);old.delete(r.id);
            var op=!prior ? "Добавлено" : JSON.stringify(r)!==JSON.stringify(prior) ? "Изменено" : "";
            if(op)append(body,"p",op+" · "+sectionNames[r.section]+" · "+r.slot+"\n"+
                (prior?[prior.level,prior.color,prior.font,prior.text].filter(Boolean).join(" · ")+"\n":"")+
                [r.level,r.color,r.font,r.text].filter(Boolean).join(" · "),"hint");
        });
        old.forEach(function(r){append(body,"p","Убрано · "+r.slot+" · "+r.text,"hint");});
    }
    function render() {
        window.AIBrollProfile?.showReport(profile);
        el("Editor").hidden=!profile;
        dirty=false; rules=[];
        if(!profile)return;
        var value=model();
        el("Name").value=value.title;el("Clients").value=value.clients.join(", ");el("Description").value=value.description;
        el("Rules").textContent="";value.rules.forEach(ruleRow);
        el("RuleTitle").textContent="Правила · "+value.rules.length;
        el("Archive").textContent=profile.archived?"Вернуть из архива":"В архив";
        el("Archive").disabled=el("Duplicate").disabled=!profile.id;
        el("Remove").hidden=!profile.archived;
        ["Name","Clients","Description","Train","Publish","Save","Clear","AddRule","VersionNote"].forEach(function(key){
            el(key).disabled=!!profile.archived;
        });
        el("Rules").querySelectorAll("fieldset").forEach(function(item){item.disabled=profile.archived;});
        el("Clear").disabled=!profile.id || !profile.draft || profile.archived;
        renderChanges();renderResearch();
        var versions=profile.versions.slice().reverse();
        options(el("Versions"),versions.length?versions.map(function(v){return [String(v.version),"Версия "+v.version+" · "+v.title];}):[["","Версий пока нет"]],
            String(versions[0]?.version||""));
        renderDiff();
    }
    function set(next) {
        if (!next || next.id!==profile?.id || next.archived) {
            el("TestBox").hidden=true;
            if (!testing) el("TestCard").textContent="";
            status("",null,"TestStatus");
            el("VersionNote").value="";
        }
        profile=next;
        el("Catalog").value=profile?.id||"";
        render();
    }
    function metadata() { return {title:el("Name").value.trim(),description:el("Description").value.trim(),clients:split(el("Clients").value)}; }
    async function save(force) {
        var meta=metadata();
        if(!meta.title) throw new Error("Укажите название стиля.");
        if (!profile.id) {
            profile=(await request("create",Object.assign(meta,{rules:rules.map(function(item){return item.toRule();})}))).profile;
        } else if (dirty || force && !profile.draft) {
            profile=(await request("update",Object.assign(revision(),meta,{rules:rules.map(function(item){return item.toRule();})}))).profile;
        }
        render();await refresh();
    }
    async function command(action,extra,message) {
        set((await request(action,Object.assign(revision(),extra))).profile);
        await refresh();status(message,"success");
    }
    async function portablePath(kind) {
        var selected=(await AIBrollCEP.referenceFileDialog(kind)).path;
        if (!selected) return "";
        var path=fileApi("path");
        if (!path.isAbsolute(selected) || /^[\\/]{2}/.test(selected) || path.extname(selected).toLowerCase()!==".json")
            throw new Error("Выберите локальный файл JSON.");
        return selected;
    }
    async function importStyles() {
        status("");
        var file=await portablePath("style-import");if(!file)return;
        var fs=fileApi("fs").promises,stat=await fs.lstat(file);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>2097152)throw new Error("Нужен обычный файл JSON до 2 МиБ.");
        var input=(await fs.readFile(file,"utf8")).replace(/^\uFEFF/,""), pack;
        try { pack=JSON.parse(input); } catch (_) { throw new Error("Файл стилей повреждён: не удалось прочитать JSON."); }
        if (!pack || typeof pack!=="object") throw new Error("Выберите экспорт клиентских стилей.");
        if(pack.format!=="aibroll.client-styles" || !Array.isArray(pack.styles) || !pack.styles.length || pack.styles.length>40)
            throw new Error("Выберите пакет из 1–40 утверждённых клиентских стилей.");
        var names=pack.styles.slice(0,8).map(function(item){
            var version=Array.isArray(item?.versions)?item.versions[item.versions.length-1]:null;
            return typeof version?.title==="string"?version.title.slice(0,100):"Стиль без названия";
        });
        if(pack.styles.length>names.length) names.push("Ещё стилей · "+(pack.styles.length-names.length));
        if(!await window.AIBrollDialog.confirm("Стилей в пакете · "+pack.styles.length+"\n"+names.join("\n")+
            "\n\nПри расхождении версий текущий стиль сохранится.",
            {title:"Импорт клиентских стилей",acceptLabel:"Импортировать"}))return;
        var result=await request("import",{pack:pack});
        await refresh();
        if(profile?.id && !dirty)set((await request("get",{id:profile.id})).profile);
        status("Добавлено "+result.added+" · обновлено "+result.updated+" · без изменений "+result.skipped+
            " · расхождений "+result.conflicts.length,result.conflicts.length?"info":"success");
    }
    function chooseProfiles() {
        return new Promise(function(resolve){
            var dialog=append(document.body,"dialog",undefined,"style-entry style-export-dialog");
            append(dialog,"h3","Экспорт утверждённых стилей");
            var checkboxes=store.filter(function(s){return s.versions.length;}).map(function(s){
                var label=append(dialog,"label",undefined,"ref-check");
                var box=append(label,"input");box.type="checkbox";box.value=s.id;box.checked=profile?.id===s.id;
                append(label,"span",s.title+" · v"+s.versions.length);
                return box;
            });
            if(!checkboxes.length)append(dialog,"p","Сначала утвердите стиль.");
            var row=append(dialog,"div",undefined,"ref-row");
            button(row,"Отмена",function(){dialog.close();});
            var saveButton=button(row,"Сохранить JSON",function(){dialog.close("export");});
            function syncSelection(){saveButton.disabled=!checkboxes.some(function(box){return box.checked;});}
            dialog.addEventListener("change",syncSelection);
            syncSelection();
            dialog.addEventListener("close",function(){
                var ids=dialog.returnValue==="export"?checkboxes.filter(function(b){return b.checked;}).map(function(b){return b.value;}):[];
                dialog.remove();resolve(ids);
            },{once:true});dialog.showModal();
        });
    }
    async function exportStyles() {
        status("");
        var ids=await chooseProfiles();if(!ids.length)return;
        var file=await portablePath("style-export");if(!file)return;
        var result=await request("export",{ids:ids});
        try { await fileApi("fs").promises.writeFile(file,JSON.stringify(result.pack),{flag:"wx",encoding:"utf8"}); }
        catch (error) { if(error.code==="EEXIST")throw new Error("Файл уже существует. Выберите другое имя.");throw error; }
        status("Стили сохранены · "+ids.length,"success");
    }
    function wire() {
        if (!el("Title")) return;
        function on(key,fn,target){el(key).addEventListener("click",function(){return run(fn,target);});}
        ["Name","Description","Clients"].forEach(function(key){el(key).addEventListener("input",changed);});
        el("Catalog").addEventListener("change",function(){var id=el("Catalog").value;void run(async function(){
            if (!await permissionToDiscard()) { el("Catalog").value=profile?.id||"";return; }
            set(id?(await request("get",{id:id})).profile:null);status("");
        });});
        on("New",async function(){
            if(testing)return;
            if(!await permissionToDiscard())return;
            set({draft:{title:"",description:"",clients:[window.AIBrollProfile?.client()].filter(Boolean),rules:[],sources:[]},versions:[],research:[],pending:[]});
            el("Name").focus();status("Укажите название нового стиля.");
        });
        on("Save",async function(){await save(true);status("Черновик сохранён.","success");});
        on("Publish",async function(){
            var note=el("VersionNote").value;await save(false);
            await command("publish",{note:note},"Версия утверждена и доступна в Motion Graphics.");
            el("VersionNote").value="";
        });
        on("Train",async function(){
            await save(false);
            var id=profile.id;
            AIBrollReference.openStyleSession(profile,async function (reports) {
                var current=(await request("get",{id:id})).profile;
                var reply=await request("receive",{id:id,edition:current.edition,reports:reports});
                if(profile?.id===id && !dirty){
                    set(reply.profile);
                    window.AIBrollProfile?.showReport(reply.profile,reply.montage);
                }
                await refresh();
                status(reply.addedSources ? "Получены предложения к стилю · "+reply.profile.pending.length :
                    "Эти разборы уже добавлены в стиль.","success");
                return reply.addedSources;
            });
        });
        on("AddRule",async function(){ruleRow({section:"instructions",slot:"",level:"preferred",confidence:"high",manual:true});changed();});
        on("Archive",async function(){
            if(dirty)await save(false);
            var archived=!profile.archived;
            await command("archive",{archived:archived},archived?"Стиль перенесён в архив.":"Стиль возвращён из архива.");
        });
        on("Remove",async function(){
            if(!await window.AIBrollDialog.confirm("Созданные композиции AE и история версий сохранятся.",
                {title:"Убрать архивный стиль из библиотеки?",acceptLabel:"Убрать"}))return;
            await command("remove",{confirm:true},"Стиль убран из списка.");set(null);
        });
        on("Clear",async function(){
            if(await window.AIBrollDialog.confirm("Предложения и несохранённые правила черновика будут сброшены.",
                {title:"Сбросить черновик?",acceptLabel:"Сбросить"}))await command("clearDraft",{},"Черновик сброшен.");
        });
        on("Duplicate",async function(){await save(false);await command("duplicate",{},"Создан отдельный черновик.");});
        on("Fork",async function(){await command("duplicate",{version:Number(el("Versions").value)},"Из версии создан отдельный черновик.");});
        on("Restore",async function(){
            if(dirty)throw new Error("Сначала сохраните или сбросьте изменения в форме.");
            await command("restore",{version:Number(el("Versions").value)},"Предыдущая версия открыта в черновике. Утвердите её для публикации.");
        });
        el("Versions").addEventListener("change",renderDiff);
        on("AutoAccept",async function(){
            el("ProposalList").querySelectorAll("select").forEach(function(select){
                if (!select.value && select.querySelector('option[value="accept"]'))select.value="accept";
            });
        });
        on("Resolve",async function(){
            if(dirty)throw new Error("Сначала сохраните ручные изменения.");
            var decisions=Array.from(el("ProposalList").querySelectorAll("select")).filter(function(s){return s.value;})
                .map(function(s){return {id:s.dataset.change,action:s.value};});
            await command("resolve",{decisions:decisions},"Черновик обновлён. Для генерации утвердите версию.");
        });
        on("Import",importStyles);on("Export",exportStyles);
        on("Test",async function(){el("TestBox").hidden=false;el("TestTask").focus();});
        el("TestTask").addEventListener("input",function(){status("",null,"TestStatus");setBusy();});
        on("TestStart",async function(){
            if(testing)return;
            var request=el("TestTask").value.trim();
            if(!request)throw new Error("Опишите новую анимацию для проверки.");
            var current=await AIBrollMotion.readContext(), selected=profile.versions.find(function(v){return v.version===Number(el("Versions").value);});
            if(!selected || profile.archived)throw new Error("Выберите утверждённую активную версию.");
            var target={projectFile:current.projectFile,compId:current.compId};
            var answer=await AIBrollCEP.motionStyleTestTarget({target:target,title:selected.title});
            var c=answer.context;
            var card=el("TestCard"),template=document.getElementById("brollMotionTemplate");
            card.textContent="";card.appendChild(template.content.cloneNode(true));
            AIBrollMotion.mount(card,{target:{projectFile:c.projectFile,compId:c.compId},
                sceneId:"motion-style-test-"+c.compId,width:c.width,height:c.height,frameDuration:c.frameDuration,startFrame:0,endFrame:150,
                style:{id:profile.id,version:selected.version,client:selected.clients[0]||""},goal:request,speech:request,
                initialIdea:request,begin:function(){if(testing)return false;testing=true;setBusy();return true;},
                end:function(){testing=false;setBusy();}},function(){});
            status("Тестовая композиция создана. Придумайте идею или создайте анимацию по описанию.","success","TestStatus");
        },"TestStatus");
        window.addEventListener("aibroll:connected",function(){void refresh().catch(()=>{});});
        if (AIBrollHelper.isConnected()) void refresh().catch(function(e){status(e.message,"error");});
    }

    function selector(root,spec,onChange) {
        var client=root.querySelector('[data-motion="styleClient"]'), select=root.querySelector('[data-motion="styleVersion"]');
        if (!client || !select) return {current:function(){return null;},disable:function(){}};
        var key="aibroll-card-style:"+spec.sceneId, chosen, override=false;
        var label=root.querySelector('[data-motion="styleSummary"]'), reset=root.querySelector('[data-motion="styleReset"]');
        function inherit(){
            if(spec.style)return spec.style;
            if(window.AIBrollProfile)return window.AIBrollProfile.style(spec.target.projectFile,spec.planStyle);
            return spec.planStyle||null;
        }
        if(!spec.style)try{
            var saved=localStorage.getItem(key);
            if(saved!==null){chosen=JSON.parse(saved);override=true;}
        }catch(_){}
        if(!override)chosen=inherit();
        function render(){
            var active=store.filter(function(s){return !s.archived&&s.versions.length;});
            var clients=Array.from(new Set(active.flatMap(function(s){return s.versions.flatMap(function(v){return v.clients||[];});}))).sort();
            // Historical client bindings can differ from the current revision.
            if(chosen?.client && clients.indexOf(chosen.client)<0)clients.push(chosen.client);
            options(client,[["","Все стили"]].concat(clients.map(function(name){return [name,name];})),chosen?.client||client.value);
            var rows=[["","Без клиентского стиля"]];
            active.forEach(function(s){
                s.versions.slice().reverse().forEach(function(v){
                    if(client.value && !(v.clients||[]).includes(client.value) && (chosen?.id!==s.id || chosen.version!==v.version))return;
                    rows.push([s.id+":"+v.version,v.title+" · v"+v.version]);
                });
            });
            var exact=chosen?chosen.id+":"+chosen.version:"";
            if(exact && !rows.some(function(r){return r[0]===exact;}))rows.push([exact,"Версия недоступна"]);
            options(select,rows,exact);
            if(label)label.textContent=(spec.style?"Тест":override?"Только эта вставка":"Стиль проекта")+" · "+
                (chosen?.client?chosen.client+" · ":"")+(chosen?select.options[select.selectedIndex].text:"без стиля");
            if(reset)reset.hidden=!override||!!spec.style;
        }
        function selectStyle(){
            var pair=select.value.split(":");
            chosen=pair.length===2?{id:pair[0],version:Number(pair[1]),client:client.value}:null;
            if(!spec.style){override=true;try{localStorage.setItem(key,JSON.stringify(chosen));}catch(_){}render();}
            onChange();
        }
        client.addEventListener("change",function(){chosen=null;render();selectStyle();});
        select.addEventListener("change",selectStyle);
        if(reset)reset.onclick=function(){
            if(spec.style)return;
            localStorage.removeItem(key);override=false;chosen=inherit();client.value="";render();onChange();
        };
        // Motion cards are recreated with the B-roll list. Keep one listener
        // only while this card is part of the panel.
        function refreshCard(){
            if(root.isConnected){
                if(!override){chosen=inherit();client.value="";}
                render();onChange();
            }else{
                window.removeEventListener("aibroll:styles",refreshCard);
                window.removeEventListener("aibroll:profile",refreshCard);
            }
        }
        window.addEventListener("aibroll:profile",refreshCard);
        window.addEventListener("aibroll:styles",refreshCard);
        render();
        return {current:function(){return chosen;},disable:function(value){client.disabled=select.disabled=value||!!spec.style;if(reset)reset.disabled=value;}};
    }
    async function chatDraft(title,rule,client){
        if(!client || busy || testing || dirty)throw Error("Выберите клиента и сохраните открытые правки стиля.");
        const find=rows=>rows.filter(r=>r.title.toLowerCase()===title.toLowerCase());
        const matches=find((await request("list")).styles);
        if(matches.length>1||matches[0]?.archived)throw Error("Проверьте одноимённые стили и архив.");
        const previous=matches.length?(await request("get",{id:matches[0].id})).profile:null;
        const base=previous?(previous.draft||previous.versions[previous.versions.length-1]):{title,description:"",clients:[client],rules:[]};
        if(previous && (!base.clients.includes(client)||!rule))throw Error("Проверьте клиента и новое правило для существующего стиля.");
        const body={title:base.title,description:base.description,clients:base.clients,rules:base.rules.slice()};
        if(previous)Object.assign(body,{id:previous.id,edition:previous.edition});
        if(rule&&!body.rules.some(r=>r.text===rule))body.rules.push({section:"instructions",level:"preferred",
            slot:"Правка "+(body.rules.length+1),text:rule,topics:[],confidence:"high"});
        return {existing:!!previous,async apply(){
            if(busy||testing||dirty||window.AIBrollProfile.client()!==client)throw Error("Проверьте клиента и сохраните открытый стиль.");
            busy=true;setBusy();
            try{
                if(!previous&&find((await request("list")).styles).length)throw Error("Уже появился стиль с таким именем.");
                const result=await request(previous?"update":"create",body);
                set(result.profile);await refresh();
            }finally{busy=false;setBusy();}
        }};
    }
    window.AIBrollStyles={selector:selector,catalog:function(){return store;},chatDraft};
    document.addEventListener("DOMContentLoaded",wire);
}());
