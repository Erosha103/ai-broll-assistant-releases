/* global AIBrollCEP, AIBrollHelper, AIBrollDialog, AIBrollStyles */
(function () {
    "use strict";
    var revision=0,file="", pick={}, prefix="aibroll:editing:1:", ready=false, scope="base", controls={}, original={}, plan=null;
    var names={imageSearch:"Pinterest",imageGeneration:"AI-изображения",video:"Видео Magnific",web:"Веб-сцены",motion:"Motion Graphics",clientMedia:"Библиотека клиента"};
    var levels={main:"Основной",often:"Часто",sometimes:"Иногда",rare:"Редко",off:"Не использовать"};
    var pacing={frequency:"brollFrequency",duration:"brollDuration",selection:"brollStyle"};
    var extra={speaker:"Возврат к спикеру",series:"Серии «до и после»",repetition:"Повтор источника подряд"};
    var keys=Object.keys(names), catalog=[], projectKey=function(path){
        var value=String(path||"").replace(/\\/g,"/");
        return "project:" + (/^([a-z]:|\/\/)/i.test(value)?value.toLowerCase():value);
    };
    var e=function(id){return document.getElementById("edit"+id);};
    function status(text,error){
        e("Status").textContent=text; e("Status").hidden=!text;
        e("Status").className="status "+(error?"error":"info");
    }
    function get(key,fallback){
        var raw=localStorage.getItem(prefix+key);
        return raw===null?fallback:JSON.parse(raw);
    }
    function put(key,data){localStorage.setItem(prefix+key,JSON.stringify(data));}
    function safely(fn){return function(){
        try{Promise.resolve(fn.apply(this,arguments)).catch(failed);}catch(err){failed(err);}
    };}
    function failed(err){status(err.message||"Проверьте настройки проекта.",true);}
    function option(select,value,title){select.add(new Option(title,value));}
    function readProject(path){
        if(!path)return {};
        var saved=get(projectKey(path),null);
        if(saved)return saved;
        try{
            var old=JSON.parse(localStorage.getItem("aibroll-motion-style:"+path));
            if(old && old.client && old.id && old.version)return {client:old.client,style:old};
        }catch(_){}
        return {};
    }
    function prefKey(layer){return JSON.stringify([pick.client,layer==="style"?pick.style.id:null]);}
    function prefs(layer){return get(prefKey(layer),{});}
    function defaults(){
        var cfg={frequency:"dense",duration:"medium",selection:"dynamic",speaker:"auto",series:"auto",repetition:"auto",wishes:""};
        keys.forEach(function(k){cfg[k]="sometimes";});
        if(pick.client==="Алла")Object.assign(cfg,{imageSearch:"main",imageGeneration:"main",web:"rare"});
        if(pick.client==="Даша")Object.assign(cfg,{motion:"main",video:"main",web:"main",imageSearch:"off"});
        return cfg;
    }
    function resolved(){
        return Object.assign(defaults(),prefs("base"),pick.style?prefs("style"):{});
    }
    function writePace(cfg){
        Object.keys(pacing).forEach(function(k){document.getElementById(pacing[k]).value=cfg[k];});
    }
    function clients(){
        var set=new Set(["Алла","Даша"].concat(get("clients",[])));
        catalog.forEach(function(s){s.versions.forEach(function(v){v.clients.forEach(function(c){set.add(c);});});});
        if(pick.client)set.add(pick.client);
        return Array.from(set).sort();
    }
    function versions(style){
        var row=catalog.find(function(s){return s.id===style;});
        return row?row.versions.filter(function(v){return v.clients.includes(pick.client);}).slice().reverse():[];
    }
    function available(){return catalog.filter(function(s){return versions(s.id).length;});}
    function chooseVersion(id,version){
        pick.style=id?{id:id,version:version||versions(id)[0].version,client:pick.client}:null;
        saveSelection();
    }
    function addClient(value){
        var c=value.trim();
        if(!file)throw Error("Сохраните проект и откройте композицию.");
        if(!c || c.includes(",") || c.length>100 || c===":new:" || /[\x00-\x1f]/.test(c))throw Error("Укажите имя клиента без запятой.");
        var match=clients().find(function(name){return name.toLowerCase()===c.toLowerCase();});
        if(!match)put("clients",get("clients",[]).concat(c));
        e("Add").hidden=true;selectClient(match||c);
    }
    function selectClient(client){
        pick={client:client};
        var list=available();
        var last=get("autoStyle:"+client,null);
        var saved=last && versions(last.id).find(function(entry){return entry.version===last.version;});
        if(saved && document.body.classList.contains("auto-view"))chooseVersion(last.id,last.version);
        else chooseVersion(list.length===1?list[0].id:"");
    }
    function saveSelection(){
        if(!file)throw new Error("Сохраните проект и откройте композицию.");
        put(projectKey(file),pick);
        if(pick.client && pick.style)put("autoStyle:"+pick.client,pick.style);
        scope=pick.style?"style":"base";
        render(true);
        status("Выбор сохранён. Уже созданный план и слои AE не меняются.");
        window.dispatchEvent(new CustomEvent("aibroll:profile"));
    }
    function render(apply){
        if(!ready)return;
        catalog=AIBrollStyles.catalog().filter(function(s){return !s.archived&&s.versions.length;});
        e("File").textContent=file?file.split(/[\\/]/).pop():"Сохраните проект и откройте композицию для выбора клиента.";
        e("Client").disabled=!file;
        e("Client").length=0;
        option(e("Client"),"","Без профиля");
        clients().forEach(function(c){option(e("Client"),c,c);});
        option(e("Client"),":new:","+ Добавить клиента");
        e("Client").value=pick.client||"";
        var choices=available(), id=pick.style?.id, list=versions(id);
        e("Style").length=0;
        option(e("Style"),"",choices.length?"Без стиля":"Нет утверждённых стилей");
        choices.forEach(function(s){option(e("Style"),s.id,versions(s.id)[0].title);});
        if(id&&!list.length)option(e("Style"),id,"Стиль недоступен");
        e("Style").value=id||"";
        e("Style").disabled=!choices.length&&!id;
        e("Details").hidden=!pick.client;
        e("Revision").hidden=!id;
        e("Version").length=0;
        list.forEach(function(v){option(e("Version"),String(v.version),"v"+v.version+" · "+v.title);});
        var current=list.find(function(v){return v.version===pick.style.version;});
        if(id && !current)option(e("Version"),String(pick.style.version),"Версия недоступна");
        if(id)e("Version").value=String(pick.style.version);
        e("Scope").disabled=!id;
        e("Scope").value=scope;
        if(apply)writePace(pick.client?resolved():original);
        if(pick.client)renderFields();
        summary();
    }
    function renderFields(){
        var inherited=Object.assign(defaults(),prefs("base"));
        var selected=prefs(scope), custom=scope==="style";
        e("Help").textContent=custom?"Исключения для этого стиля во всех его версиях. Остальное наследуется от клиента.":"Базовые настройки для всех проектов этого клиента на этом компьютере.";
        Object.keys(controls).forEach(function(k){
            var c=controls[k], choices=c.choices;
            c.select.length=0;
            if(custom)option(c.select,"","От клиента · "+choices[inherited[k]]);
            Object.keys(choices).forEach(function(v){option(c.select,v,choices[v]);});
            c.select.value=custom?selected[k]||"":inherited[k];
        });
        e("Wishes").value=selected.wishes||"";
        e("Wishes").placeholder=custom?"От клиента · "+(inherited.wishes||"без пожеланий"):"Например, вернуться к спикеру перед выводом";
        e("Binding").textContent=prefs("base").libraryName||"Не связана с профилем";
        e("Unlink").hidden=!prefs("base").libraryId && !pick.manual;
    }
    function summary(){
        var cfg=resolved(), title=pick.client||"Без профиля";
        var v=versions(pick.style?.id).find(function(r){return r.version===pick.style.version;});
        if(pick.style)title+=" · "+(v?v.title+" v"+v.version:"версия недоступна");
        var top=keys.filter(function(k){return cfg[k]==="main"||cfg[k]==="often";}).map(function(k){return names[k];});
        e("Summary").textContent=!pick.client?"Стандартный подбор":(top.length?"В приоритете — "+top.join(", "):"Подбор по смыслу")+
            (pick.style&&!v?" · Выберите доступную версию":versions(pick.style?.id)[0]?.version>pick.style?.version?" · Есть новая версия стиля":"");
        e("Plan").textContent="Новый план · "+title+(plan?"  /  Текущий план · "+(plan.editingProfile?.client||"без профиля"):"");
    }
    function change(k,value){
        var cfg=prefs(scope);
        if(value)cfg[k]=value;else delete cfg[k];
        put(prefKey(scope),cfg);
        if(pacing[k])document.getElementById(pacing[k]).value=resolved()[k];
        summary();
        status("Сохранено для следующих планов. Готовые вставки не меняются.");
    }
    function addControl(box,k,label,choices){
        var row=document.createElement("label"), select=document.createElement("select");
        row.textContent=label;row.appendChild(select);e(box).appendChild(row);
        select.id="pref-"+k;
        controls[k]={select:select,choices:choices};
        select.onchange=safely(function(){change(k,select.value);});
    }
    function activate(path){
        if(!ready||file===path)return;
        if(!pick.client)Object.keys(pacing).forEach(function(k){original[k]=document.getElementById(pacing[k]).value;});
        revision++;
        file=path||"";pick=readProject(file);scope=pick.style?"style":"base";
        e("Add").hidden=true;e("Details").open=false;
        status("");render(true);window.dispatchEvent(new CustomEvent("aibroll:profile"));
    }
    async function refresh(){
        if(!window.AIBrollCEP?.getSpeechWorkspaceContext)return;
        var generation=++revision;
        try{var value=await AIBrollCEP.getSpeechWorkspaceContext();if(generation===revision)activate(value.target?.projectFile||"");}
        catch(err){if(generation!==revision)return;if(["NO_PROJECT","NO_ACTIVE_COMPOSITION","NO_COMPOSITION"].includes(err.code))activate("");else failed(err);}
    }
    function library(action,path,extra){
        return AIBrollHelper.requestJson("/broll/project-library",{method:"POST",timeout:60000,body:Object.assign({projectFile:path,action:action},extra)});
    }
    async function bind(){
        var path=file, client=pick.client;
        e("Library").disabled=true;
        try{
            var context=await library("list",path);
            var row=await AIBrollDialog.chooseClient(context.clients,prefs("base").libraryId||context.binding?.clientId);
            if(!row || path!==file || pick.client!==client)return;
            if(!await AIBrollDialog.confirm("Связать «"+client+"» с библиотекой «"+row.name+"» в Trends?"+
                (context.binding && context.binding.clientId!==row.clientId?" Подборки прежней библиотеки без вставки будут сброшены.":"")))return;
            await refresh();
            if(file!==path||pick.client!==client)return;
            await library("bind",path,{clientId:row.clientId,revision:context.binding?.revision,confirmed:true});
            if(file!==path||pick.client!==client)return;
            delete pick.manual;
            put(projectKey(path),pick);
            put(prefKey("base"),Object.assign(prefs("base"),{libraryId:row.clientId,libraryName:row.name}));
            renderFields();status("Библиотека связана. Для нового плана будет использован этот клиент.");
            window.dispatchEvent(new CustomEvent("aibroll:library",{detail:{projectFile:path}}));
        }finally{e("Library").disabled=false;}
    }
    // A manual library selection in a card applies to this project only.
    // A reusable mapping is created only by the explicit profile action.
    function rememberLibrary(path,binding){
        var project=readProject(path);
        if(project.client && binding && binding.revision){
            project.manual={clientId:binding.clientId,revision:binding.revision};
            put(projectKey(path),project);
            if(projectKey(path)===projectKey(file))pick.manual=project.manual;
        }
    }
    function matches(path,binding){
        var choice=readProject(path);
        if(!choice.client)return true;
        return !!binding && (binding.clientId===get(JSON.stringify([choice.client,null]),{}).libraryId ||
            (binding.clientId===choice.manual?.clientId && binding.revision===choice.manual.revision));
    }
    async function forPlan(path){
        if(!path)throw new Error("Сохраните проект After Effects.");
        if(projectKey(path)!==projectKey(file)){
            activate(path);
            throw new Error("Сменился проект. Проверьте профиль и повторите создание плана.");
        }
        if(!pick.client)return null;
        var health=await AIBrollHelper.requestJson("/health",{timeout:5000});
        if(health.editingProfile!=="client-v1")throw new Error("Перезапустите обновлённый Helper, чтобы учесть профиль клиента.");
        if(path!==file || !pick.client)throw new Error("Активный проект изменился. Проверьте профиль.");
        var cfg=resolved(), data={client:pick.client,style:pick.style,sources:{},wishes:cfg.wishes};
        keys.forEach(function(k){data.sources[k]=cfg[k];});
        Object.keys(extra).forEach(function(k){data[k]=cfg[k];});
        if((cfg.libraryId || pick.manual) && cfg.clientMedia!=="off"){
            var current=(await library("read",path)).binding;
            if(current && !matches(path,current))throw new Error("В проекте выбрана другая библиотека Trends. Проверьте привязку в профиле или отключите библиотеку в приоритетах.");
            if(!current && cfg.libraryId)await library("bind",path,{clientId:cfg.libraryId,confirmed:true});
            data.libraryId=current?.clientId||cfg.libraryId;
        }
        if(path!==file || data.client!==pick.client || data.style!==pick.style || JSON.stringify(cfg)!==JSON.stringify(resolved()))
            throw new Error("Профиль изменился. Повторите создание плана.");
        var note=window.AIBrollLessons?.note(pick.client,pick.style);
        if(note && (data.wishes||"").length<420)
            data.wishes=((data.wishes||"")+" Учитывай опыт прошлых монтажей только при совместимости с явными настройками. "+note).trim().slice(0,600);
        return data;
    }
    var reportId="", reportClients=[];
    function showReport(row,stats){
        reportId=row?.id;reportClients=(row?.draft||row?.versions?.slice(-1)[0])?.clients||[];
        if(reportId&&stats)put("summary:"+reportId,stats);
        var result=reportId&&get("summary:"+reportId,null);
        e("Report").hidden=!result;
        if(!result)return;
        var s=result.share;
        e("Stats").textContent="Последний разбор · "+result.videos+" видео · "+result.seconds+" с · классифицировано "+result.coverage+
            "%. Спикер "+s.talking+"%, графика "+s.motion+"%, видео "+s.video+"%, статика "+s.photo+"%, веб "+s.web+
            "%. Вставок "+result.inserts+" (~"+result.perMinute+"/мин), средняя длина "+result.average+" с. Склеек ≈ "+result.cuts+
            ", возвратов к спикеру "+result.returns+". "+(Object.keys(result.suggestion).length?
            "Рекомендации можно применить после выбора этого стиля в профиле.":"Для рекомендаций мало данных.");
        e("Apply").hidden=!Object.keys(result.suggestion).length;
    }
    async function applyReport(){
        var id=reportId, path=file, client=pick.client;
        if(!id || pick.style?.id!==id || !reportClients.includes(client) || !versions(id).some(function(v){return v.version===pick.style.version;})){
            await AIBrollDialog.confirm("Сначала утвердите стиль и выберите его в профиле проекта для нужного клиента.",{acceptLabel:"Понятно"});
            return;
        }
        var patch=get("summary:"+id,{}).suggestion;
        var text=Object.keys(patch).map(function(k){
            return controls[k].select.parentElement.firstChild.textContent+" — "+controls[k].choices[patch[k]];
        }).join("\n");
        if(!await AIBrollDialog.confirm("Применить к стилю клиента «"+client+"» во всех проектах?\n"+text) ||
            file!==path || pick.client!==client || pick.style?.id!==id || reportId!==id)return;
        put(prefKey("style"),Object.assign(prefs("style"),patch));
        scope="style";render(true);e("Details").open=true;studio("");
    }
    function studio(tab){
        e("Studio").hidden=!tab;
        e("Learn").setAttribute("aria-expanded",String(!!tab));
        e("Styles").setAttribute("aria-pressed",String(tab==="styles"||tab==="queue"));
        e("General").setAttribute("aria-pressed",String(tab==="general"));
        document.getElementById("clientStyles").hidden=tab!=="styles";
        document.getElementById("refLearning").classList.toggle("client-queue",tab==="queue");
        document.getElementById("refLearning").hidden=tab!=="general"&&tab!=="queue";
        e("ToStyle").hidden=tab!=="queue";
        if(tab==="styles" && pick.style && !document.getElementById("styleCatalog").value && document.getElementById("styleEditor").hidden){
            var catalogSelect=document.getElementById("styleCatalog");
            catalogSelect.value=pick.style.id;
            if(catalogSelect.value)catalogSelect.dispatchEvent(new Event("change"));
        }
        document.getElementById("refTitle").textContent=tab==="queue"?"Референсы клиента":"Общие знания по видеореференсам";
        document.getElementById("refAnalyze").hidden=tab==="queue";
        document.getElementById("refStyleBox").hidden=tab!=="queue";
        if(tab==="general")window.AIBrollReference?.refreshRange?.();
        if(tab!=="queue")document.getElementById("refVideo").pause();
        (tab?e("Studio"):e("Title")).scrollIntoView({block:"start"});
    }
    function wire(){
        if(!e("Profile"))return;
        keys.forEach(function(k){addControl("Sources",k,names[k],levels);});
        Object.keys(pacing).forEach(function(k){
            var select=document.getElementById(pacing[k]), choices={};
            original[k]=select.value;
            Array.from(select.options).forEach(function(opt){choices[opt.value]=opt.textContent;});
            addControl("Pace",k,select.parentElement.firstChild.textContent.trim(),choices);
            select.addEventListener("change",function(){if(!pick.client)original[k]=select.value;});
        });
        Object.keys(extra).forEach(function(k){addControl("Pace",k,extra[k],{auto:"По смыслу",prefer:"Чаще",avoid:"Реже"});});
        e("Wishes").oninput=safely(function(){change("wishes",e("Wishes").value);});
        e("Client").onchange=safely(function(){
            e("Add").hidden=e("Client").value!==":new:";
            if(e("Add").hidden)selectClient(e("Client").value);
            else{e("Client").value=pick.client||"";e("Name").value="";e("Name").focus();}
        });
        e("Create").onclick=safely(function(){
            addClient(e("Name").value);
        });
        e("Cancel").onclick=function(){e("Add").hidden=true;};
        e("Style").onchange=safely(function(){chooseVersion(e("Style").value);});
        e("Version").onchange=safely(function(){chooseVersion(pick.style.id,Number(e("Version").value));});
        e("Scope").onchange=safely(function(){scope=e("Scope").value;renderFields();});
        e("Reset").onclick=safely(async function(){
            var key=prefKey(scope), layer=scope;
            if(!await AIBrollDialog.confirm("Сбросить приоритеты и темп "+(scope==="style"?"этого стиля":"этого клиента")+" во всех проектах?") ||
                scope!==layer || !pick.client || key!==prefKey(layer))return;
            var old=prefs(layer);
            put(key,layer==="base"?{libraryId:old.libraryId,libraryName:old.libraryName}:{});
            render(true);
        });
        e("Library").onclick=safely(bind);
        e("Unlink").onclick=safely(async function(){
            var client=pick.client, path=file;
            if(!await AIBrollDialog.confirm("Отключить автоматический выбор библиотеки для «"+client+"»? Уже выбранные материалы в проектах останутся на месте.") ||
                client!==pick.client || file!==path)return;
            var base=prefs("base");
            delete base.libraryId;delete base.libraryName;delete pick.manual;
            put(projectKey(path),pick);put(prefKey("base"),base);
            renderFields();status("Автоматическая привязка отключена.");
        });
        e("Learn").onclick=function(){studio(e("Studio").hidden?"styles":"");};
        e("Styles").onclick=e("ToStyle").onclick=function(){studio("styles");};
        e("General").onclick=function(){studio("general");};
        e("Back").onclick=function(){studio("");};
        e("Apply").onclick=safely(applyReport);
        window.addEventListener("aibroll:styles",safely(function(){render(false);}));
        window.addEventListener("focus",refresh);
        window.addEventListener("aibroll:connected",refresh);
        ready=true;render(false);void refresh();
    }
    window.AIBrollProfile={addClient:addClient,activate:safely(activate),forPlan:forPlan,studio:studio,showReport:showReport,
        autoInfo:function(){return {client:pick.client||"",file:file,style:pick.style,preferences:resolved()};},
        client:function(){return pick.client||"";},
        selected:function(){return !!pick.client;},
        currentPlan:function(p){plan=p;if(ready)summary();},
        style:function(path,fallback){
            var choice=readProject(path);
            return Object.prototype.hasOwnProperty.call(choice,"client")?choice.style||null:fallback||null;
        },
        matches:matches,rememberLibrary:rememberLibrary};
    document.addEventListener("DOMContentLoaded",safely(wire));
}());
