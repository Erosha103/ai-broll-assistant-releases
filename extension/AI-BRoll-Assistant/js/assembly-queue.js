/* global AIBrollHelper */
(function(){
    "use strict";
    const el=name=>document.getElementById("auto"+name);
    const stages={source:"Подготовка слоя",speech:"Речь",captions:"Субтитры",plan:"План",materials:"Материалы",
        insert:"Вставка в AE",motion:"Подготовка Motion",render:"Сборка и проверка Motion"};
    const reasons={memory:"мало свободной памяти",cpu:"процессор загружен",serial:"экономный режим",local:"другой проект занят локальной обработкой",model:"другой проект ждёт Codex"};
    let active=null,listing=false;
    async function request(body){
        let data;
        try{data=await AIBrollHelper.requestJson("/auto/schedule",{method:"POST",body,timeout:5000});}
        catch(error){
            if(error.code==="NOT_FOUND")throw Error("Перезапустите Helper для работы с очередью сборки.");
            throw error;
        }
        if(!Array.isArray(data.jobs))throw Error("Обновите Helper для работы с очередью.");
        return data;
    }
    function show(data){
        const box=el("Queue");
        box.hidden=!data.jobs.length;
        const profile=Array.from(el("Load").options).find(o=>o.value===data.profile);
        box.textContent=data.jobs.length?[profile?.text+" · свободно "+(data.freeMB/1024).toFixed(1)+" ГБ"+
            (data.cpuPercent==null?"":" · ЦП "+data.cpuPercent+"%"),
            ...data.jobs.map(j=>(j.mine?"▶ ":"")+j.name+" · "+stages[j.stage]+" · "+
                Math.floor(j.seconds/60)+":"+String(j.seconds%60).padStart(2,"0")+(j.wait?" · ждёт — "+reasons[j.wait]:""))].join("\n"):"";
    }
    async function poll(){
        if(active || listing || el("Studio").hidden || !AIBrollHelper.isConnected())return;
        listing=true;
        try{const data=await request({op:"list"});if(!active)show(data);}
        catch(_){if(!active)el("Queue").hidden=true;}
        finally{listing=false;}
    }
    async function run(project,controls,work){
        let step=0,timer,failed,pinging=false;
        const check=()=>{controls.check();if(failed)throw failed;};
        check();
        const first=await request({op:"start",project,mode:el("Load").value});
        const token=active=first.token;
        async function wait(data,stage){
            while(true){
                check();show(data);
                if(data.granted){controls.status(stages[stage]+"…");return;}
                controls.status(stages[stage]+" · жду — "+reasons[data.wait]+".");
                await new Promise(resolve=>setTimeout(resolve,900));check();
                data=await request({op:"ping",token});
            }
        }
        async function advance(stage){
            check();step++;
            await wait(await request({op:"step",stage,token,step}),stage);
            await controls.validate();
            check();
        }
        try{
            timer=setInterval(async()=>{
                if(pinging)return;
                pinging=true;
                const seq=step;
                try{
                    const data=await request({op:"ping",token});
                    if(active===token && seq===step)show(data);
                }catch(e){failed=e;}
                finally{pinging=false;}
            },4000);
            await wait(first,"source");
            await controls.validate();check();
            return await work({token,advance,check});
        }finally{
            clearInterval(timer);
            try{show(await request({op:"finish",token}));}
            catch(_){el("Queue").hidden=true;}
            active=null;
        }
    }
    window.AIBrollAssembly={run,poll};
}());
