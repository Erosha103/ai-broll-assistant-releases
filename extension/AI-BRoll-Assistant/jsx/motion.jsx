/* Loaded by host.jsx in AE. All public arguments are data; never evaluate model code. */
(function (api, respond, fail, activeComp, stringify, nativeVector, nativeColor, placeFilmGraphic, filmPresenter) {
    var prefix = "AI-BRoll/Motion/1/";
    var transforms = {position:"ADBE Position",scale:"ADBE Scale",rotation:"ADBE Rotate Z",opacity:"ADBE Opacity",anchor:"ADBE Anchor Point"};
    var pendingReviews = {};
    function invalid(message) { fail("MOTION_INVALID", message); }
    function changed() { fail("MOTION_CHANGED", "Сцена изменилась в After Effects. Сохраните ручные правки и обновите контекст панели."); }
    function own(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
    function array(value) { return value instanceof Array; }
    function number(n,min,max) {
        if (typeof n !== "number" || !isFinite(n) || n<min || n>max) invalid("Число за пределами рабочего диапазона.");
        return n;
    }
    function list(value,min,max) {
        if (!array(value) || value.length<min || value.length>max) invalid("Некорректное количество элементов.");
        return value;
    }
    function vector(value,count,min,max) {
        list(value,count,count);
        for (var i=0;i<count;i++) number(value[i],min,max);
        return value;
    }
    function label(value,max) {
        if (typeof value!=="string" || value.length>max) invalid("Слишком длинный или отсутствующий текст.");
        return value;
    }
    function identifier(value) {
        if (typeof value!=="string" || !/^[A-Za-z0-9_-]{1,96}$/.test(value)) invalid("Некорректный идентификатор.");
        return value;
    }
    // Some CEP hosts have no JSON object. A data-only reader also prevents
    // executable expressions and inherited object keys on older ExtendScript engines.
    function read(raw) {
        if (typeof raw!=="string" || raw.length>300000) invalid("Некорректный размер запроса.");
        var at=0;
        function bad(){invalid("Неверный формат JSON.");}
        function space(){while (at<raw.length && /\s/.test(raw.charAt(at))) at++;}
        function str(){
            if (raw.charAt(at++)!=='"') bad();
            var s="",c,n,simple={'"':'"',"\\":"\\","/":"/",b:"\b",f:"\f",n:"\n",r:"\r",t:"\t"};
            while(at<raw.length) {
                c=raw.charAt(at++);
                if(c==='"') return s;
                if(c==="\\"){
                    c=raw.charAt(at++);
                    if(c==="u"){
                        n=raw.substr(at,4); if(!/^[a-f0-9]{4}$/i.test(n)) bad();
                        s+=String.fromCharCode(parseInt(n,16)); at+=4;
                    } else if(own(simple,c)) s+=simple[c]; else bad();
                } else { if(c.charCodeAt(0)<32) bad(); s+=c; }
            }
            bad();
        }
        function val(depth) {
            if(depth>22) bad();
            space(); var c=raw.charAt(at), result,k,match;
            if(c==='"') return str();
            if(c==="{" || c==="["){
                var object=c==="{", end=object?"}":"]";
                result=object?{}:[]; at++; space();
                if(raw.charAt(at)===end){at++; return result;}
                while(at<raw.length){
                    space();
                    if(object){
                        k=str(); if(k==="__proto__" || k==="constructor" || k==="prototype" || own(result,k)) bad();
                        space(); if(raw.charAt(at++)!==":") bad(); result[k]=val(depth+1);
                    } else result.push(val(depth+1));
                    space(); c=raw.charAt(at++); if(c===end) return result; if(c!==",") bad();
                }
                bad();
            }
            match=/^(true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.substr(at));
            if(!match) bad(); at+=match[0].length;
            if(match[0]==="true") return true;
            if(match[0]==="false") return false;
            if(match[0]==="null") return null;
            return number(Number(match[0]),-1e20,1e20);
        }
        var result=val(0); space(); if(at!==raw.length) bad(); return result;
    }
    function projectFile(){return app.project.file ? app.project.file.fsName : null;}
    function target(req){
        var c=activeComp();
        if(!req.target || req.target.compId!==c.id || (req.target.projectFile || null)!==projectFile())
            fail("MOTION_TARGET_CHANGED","Активная композиция или проект изменились.");
        var keys=["width","height","duration","frameRate"];
        for(var i=0;i<keys.length;i++){
            var k=keys[i];
            if(own(req.target,k) && Math.abs(c[k]-req.target[k])>0.00001)
                fail("MOTION_TARGET_CHANGED","Во время подготовки изменились параметры композиции. Обновите контекст.");
        }
        return c;
    }
    function removeKeys(p){for(var j=p.numKeys;j>0;j--) p.removeKey(j);}
    function pathShape(points,closed) {
        list(points,2,100);
        var shape=new Shape(),zero=[];
        for(var i=0;i<points.length;i++){vector(points[i],2,-100000,100000);zero.push([0,0]);}
        shape.vertices=points;shape.inTangents=zero;shape.outTangents=zero;shape.closed=closed;
        return shape;
    }
    function temporalEase(key,axis,field) {
        if(!key.curve)return new KeyframeEase(0,50);
        var speed=list(key.curve.speed,1,2);
        return new KeyframeEase(number(axis<speed.length?speed[axis]:0,field==="position"?0:-1000000,1000000),
            number(key.curve.influence,0.1,100));
    }
    function updateTransform(layer,key,node,duration) {
        var prop=layer.property("ADBE Transform Group").property(transforms[key]);
        function value(v) {
            if(key==="rotation" || key==="opacity") return number(v,key==="opacity"?0:-100000,key==="opacity"?100:100000);
            return nativeVector(prop,vector(v,2,-100000,100000),key==="scale"?100:0);
        }
        removeKeys(prop);
        if(own(node,key)) prop.setValue(value(node[key]));
        if(!node.keys || !own(node.keys,key)) return;
        var keys=list(node.keys[key],1,48),i;
        var previous=-1;
        for(i=0;i<keys.length;i++){
            var time=number(keys[i].time,0,duration+0.0001);
            if(time<=previous) invalid("Время ключей должно возрастать.");
            previous=time;
            prop.setValueAtTime(time,value(keys[i].value));
        }
        if(prop.numKeys!==keys.length) invalid("Ключи находятся слишком близко друг к другу.");
        for(i=0;i<keys.length;i++){
            var mode=keys[i].ease || "smooth", index=i+1;
            if(mode!=="smooth" && mode!=="linear" && mode!=="hold") invalid("Неизвестная интерполяция.");
            var kind=KeyframeInterpolationType.LINEAR;
            if(mode==="smooth")kind=KeyframeInterpolationType.BEZIER;
            if(mode==="hold")kind=KeyframeInterpolationType.HOLD;
            prop.setInterpolationTypeAtKey(index,kind,kind);
            if(mode==="smooth"){
                var ease=[],count=prop.keyInTemporalEase(index).length;
                if(keys[i].curve){
                    prop.setTemporalAutoBezierAtKey(index,false);
                    prop.setTemporalContinuousAtKey(index,false);
                    if(key==="position" && prop.isSpatial){
                        prop.setSpatialAutoBezierAtKey(index,false);
                        prop.setSpatialContinuousAtKey(index,false);
                        var zero=prop.keyValue(index).length===3?[0,0,0]:[0,0];
                        prop.setSpatialTangentsAtKey(index,zero,zero);
                    }
                }
                for(var d=0;d<count;d++) ease.push(temporalEase(keys[i],d,key));
                prop.setTemporalEaseAtKey(index,ease,ease);
            }
        }
    }
    function graphic(layer,node,type,fresh) {
        var root=layer.property("ADBE Root Vectors Group");
        var graphicType={"rect":"ADBE Vector Shape - Rect","ellipse":"ADBE Vector Shape - Ellipse","path":"ADBE Vector Shape - Group"}[type];
        var geometry=fresh ? root.addProperty(graphicType) : root.property(graphicType);
        if(!geometry) changed();
        if(type==="path"){
            if(node.points || own(node,"closed")) {
                var path=geometry.property("ADBE Vector Shape"), old=path.value;
                path.setValue(pathShape(node.points || old.vertices, own(node,"closed")?node.closed:(fresh?false:old.closed)));
            } else if(fresh) invalid("Линии нужны вершины.");
        } else {
            if(fresh || node.size) geometry.property(type==="rect"?"ADBE Vector Rect Size":"ADBE Vector Ellipse Size")
                .setValue(vector(node.size || [160,160],2,0.01,100000));
            if(type==="rect" && own(node,"roundness")) geometry.property("ADBE Vector Rect Roundness").setValue(number(node.roundness,0,100000));
        }
        if(node.fill || (fresh && type!=="path")) {
            var fillGroup=root.property("ADBE Vector Graphic - Fill") || root.addProperty("ADBE Vector Graphic - Fill");
            var fill=fillGroup.property("ADBE Vector Fill Color");fill.setValue(nativeColor(fill,vector(node.fill || [1,1,1],3,0,1)));
        }
        if(node.stroke || own(node,"strokeWidth") || (fresh && type==="path" && !node.fill)) {
            var strokeGroup=root.property("ADBE Vector Graphic - Stroke") || root.addProperty("ADBE Vector Graphic - Stroke");
            if(fresh || node.stroke){
                var stroke=strokeGroup.property("ADBE Vector Stroke Color");stroke.setValue(nativeColor(stroke,vector(node.stroke || [1,1,1],3,0,1)));
            }
            if(fresh || own(node,"strokeWidth")) strokeGroup.property("ADBE Vector Stroke Width").setValue(number(own(node,"strokeWidth")?node.strokeWidth:4,0,10000));
        }
    }
    function textStyle(layer,node,fresh,duration) {
        var prop=layer.property("ADBE Text Properties").property("ADBE Text Document");
        if(fresh || own(node,"text") || node.font || node.fontSize || node.fill){
            var doc=prop.valueAtTime(0,true);
            if(own(node,"text")) doc.text=label(node.text,2000).replace(/\r?\n/g,"\r");
            if(node.font) doc.font=label(node.font,128);
            if(fresh || node.fontSize) doc.fontSize=number(node.fontSize || 60,1,4000);
            if(fresh || node.fill){doc.applyFill=true;doc.fillColor=vector(node.fill || [1,1,1],3,0,1);}
            if(fresh){doc.applyStroke=false;doc.justification=ParagraphJustification.CENTER_JUSTIFY;}
            prop.setValue(doc);
            // With a counter AE can return the evaluated number even for
            // pre-expression text reads. Check the editable text before enabling it.
            if(fresh && node.counter && own(node,"text"))
                matchReadback(prop.valueAtTime(0,true).text.replace(/\r\n?/g,"\n"),node.text.replace(/\r\n?/g,"\n"),0,node.id,"исходный текст");
        }
        if(own(node,"counter")){
            var spec=node.counter;
            if(!spec) prop.expression="";
            else{
                var from=number(spec.from,-1e12,1e12), to=number(spec.to,-1e12,1e12);
                var t0=number(spec.start,0,duration),t1=number(spec.end,t0,duration);
                if(t1<=t0) invalid("У счётчика должна быть положительная длительность.");
                var decimals=number(spec.decimals || 0,0,8);
                if(Math.floor(decimals)!==decimals) invalid("Дробное количество знаков.");
                // Keep the editable parameters next to the native expression so
                // they survive project reopen and can be read for a precise edit.
                var definition={from:from,to:to,start:t0,end:t1,decimals:decimals,prefix:label(spec.prefix || "",80),suffix:label(spec.suffix || "",80)};
                prop.expression="// AI-BRoll Counter "+stringify(definition)+"\n"+
                    stringify(definition.prefix)+" + (ease(time,"+t0+","+t1+","+from+","+to+")).toFixed("+decimals+") + "+stringify(definition.suffix);
                prop.valueAtTime(t0,false); if(prop.expressionError) invalid(String(prop.expressionError));
            }
        }
        if(fresh && !node.anchor){
            var bounds=layer.sourceRectAtTime(0,false);
            var anchor=layer.property("ADBE Transform Group").property("ADBE Anchor Point");
            anchor.setValue(nativeVector(anchor,[bounds.left+bounds.width/2,bounds.top+bounds.height/2],0));
        }
    }
    function addNativeEffect(group,spec){
        var match={blur:"ADBE Gaussian Blur 2",shadow:"ADBE Drop Shadow"}[spec.type];
        if(!match || !group.canAddProperty(match))invalid("Эффект недоступен в этой версии AE.");
        var effect=group.addProperty(match);effect.name="MG · "+spec.type;
        // Native Gaussian Blur: blurriness. Drop Shadow: softness.
        effect.property(spec.type==="blur"?1:5).setValue(number(spec.amount,0,1000));
        if(spec.type==="shadow" && own(spec,"color")){
            effect.property(1).setValue(nativeColor(effect.property(1),vector(spec.color,3,0,1)));
            effect.property(2).setValue(number(spec.opacity,0,100)*2.55);
            effect.property(3).setValue(number(spec.direction,-360,360));
            effect.property(4).setValue(number(spec.distance,0,500));
        }
        return effect;
    }
    function decoration(layer,node) {
        var i,group;
        if(own(node,"effects")){
            list(node.effects,0,8);group=layer.property("ADBE Effect Parade");
            // On edit only replace effects created by this module.
            for(i=group.numProperties;i>0;i--) if(/^MG · /.test(group.property(i).name)) group.property(i).remove();
            for(i=0;i<node.effects.length;i++)addNativeEffect(group,node.effects[i]);
        }
        if(own(node,"mask")){
            group=layer.property("ADBE Mask Parade");
            for(i=group.numProperties;i>0;i--) if(group.property(i).name==="MG · Mask") group.property(i).remove();
            if(node.mask){
                var mask=group.addProperty("ADBE Mask Atom");mask.name="MG · Mask";
                if(node.mask.closed===false)invalid("Маске нужна замкнутая область.");
                mask.property("ADBE Mask Shape").setValue(pathShape(node.mask.points,true));
            }
        }
    }
    function nodeTag(layer){
        var tag=/^AI-BRoll\/Motion\/1\/node\/([A-Za-z0-9_-]+)\/(rect|ellipse|path|text|null)$/.exec(layer.comment || "");
        return tag?{id:tag[1],type:tag[2]}:null;
    }
    function applyNode(comp,node,existing) {
        identifier(node.id);
        var type=existing?nodeTag(existing).type:node.type,fresh=!existing,layer=existing;
        if(fresh) {
            // A controller with no vector contents acts as a transform-only parent
            // and does not create extra solid footage items in the artist's project.
            if(type==="text") layer=comp.layers.addText(own(node,"text")?label(node.text,2000):"0");
            else if(/^(rect|ellipse|path|null)$/.test(type)) layer=comp.layers.addShape();
            else invalid("Неизвестный тип слоя.");
            layer.comment=prefix+"node/"+node.id+"/"+type;
        }
        if(fresh || own(node,"name")) layer.name=label(node.name || node.id,160);
        if(type==="text") textStyle(layer,node,fresh,comp.duration);
        if(type==="rect" || type==="ellipse" || type==="path") graphic(layer,node,type,fresh);
        if(node.keys) for(var field in node.keys) if(own(node.keys,field) && !own(transforms,field)) invalid("Недоступное свойство анимации.");
        if(fresh && !node.position && !(node.keys && node.keys.position)) {
            var p=layer.property("ADBE Transform Group").property("ADBE Position");
            p.setValue(nativeVector(p,node.parent?[0,0]:[comp.width/2,comp.height/2],0));
        }
        for(var key in transforms) if(own(transforms,key) && (own(node,key) || (node.keys && own(node.keys,key))))
            updateTransform(layer,key,node,comp.duration);
        decoration(layer,node);
        return layer;
    }
    function updateScene(comp,nodes,fresh) {
        list(nodes,1,40);
        var map={},seen={},i,node,tag,layer;
        for(i=1;i<=comp.numLayers;i++){layer=comp.layer(i);tag=nodeTag(layer);if(tag){if(map["#"+tag.id]) changed();map["#"+tag.id]=layer;}}
        for(i=0;i<nodes.length;i++){
            node=nodes[i];var key="#"+identifier(node.id);
            if(seen[key]) invalid("Слой указан дважды."); seen[key]=true;
            if(fresh && map[key]) changed();
            if(!fresh && !map[key]) invalid("Слой для изменения не найден: "+node.id);
            try { map[key]=applyNode(comp,node,fresh?null:map[key]); }
            catch(e) {fail(e.code || "MOTION_AE_PROPERTY","Слой "+node.id+": "+(e.message || e));}
        }
        for(i=0;i<nodes.length;i++){
            node=nodes[i]; if(!own(node,"parent")) continue;
            layer=map["#"+node.id];
            if(!node.parent) {if(layer.parent) layer.setParentWithJump();continue;}
            var parentLayer=map["#"+identifier(node.parent)];
            if(!parentLayer) invalid("Нет родительского слоя "+node.parent);
            for(var ancestor=parentLayer;ancestor;ancestor=ancestor.parent) if(ancestor.id===layer.id) invalid("Циклическая связь слоёв.");
            layer.setParentWithJump(parentLayer);
        }
    }
    function simpleValue(v) {
        if(v===null || typeof v==="undefined")return null;
        if(typeof v!=="object" || array(v))return v;
        if(v.vertices)return {points:v.vertices,inTangents:v.inTangents,outTangents:v.outTangents,closed:v.closed};
        if(typeof v.text==="string"){
            var text={text:v.text,font:v.font,fontSize:v.fontSize,justification:String(v.justification),tracking:v.tracking,
                applyFill:v.applyFill,applyStroke:v.applyStroke};
            if(v.applyFill) text.fill=v.fillColor;
            if(v.applyStroke){text.stroke=v.strokeColor;text.strokeWidth=v.strokeWidth;}
            return text;
        }
        return String(v);
    }
    function keyMode(p,i){
        var type=p.keyOutInterpolationType(i);
        if(type===KeyframeInterpolationType.HOLD)return "hold";
        if(type===KeyframeInterpolationType.LINEAR)return "linear";
        return "smooth";
    }
    function summary(layer,time,owned){
        var tag=owned?nodeTag(layer):null;
        var item={id:tag?tag.id:layer.id,name:layer.name,type:tag?tag.type:layer.matchName,index:layer.index,
            enabled:layer.enabled,locked:layer.locked,selected:layer.selected,inPoint:layer.inPoint,outPoint:layer.outPoint};
        var parent=layer.parent;
        if(parent){var ptag=owned?nodeTag(parent):null;item.parent=ptag?ptag.id:parent.id;}
        var group=layer.property("ADBE Transform Group"),key,p,i;
        if(group)for(key in transforms) if(own(transforms,key)){
            p=group.property(transforms[key]); if(!p)continue;
            var v=p.valueAtTime(time,false);
            item[key]=owned && array(v)?v.slice(0,2):v;
            if(p.numKeys && (owned || layer.selected)){
                if(!item.keys)item.keys={};
                var values=[];
                for(i=1;i<=Math.min(48,p.numKeys);i++){
                    v=p.keyValue(i);
                    values.push({time:p.keyTime(i),value:owned && array(v)?v.slice(0,2):v,ease:keyMode(p,i)});
                }
                item.keys[key]=values;
            }
        }
        var text=layer.property("ADBE Text Properties");
        if(text){
            p=text.property("ADBE Text Document");var doc=p.valueAtTime(time,false);
            item.text=String(doc.text).substr(0,1000);item.font=doc.font;item.fontSize=doc.fontSize;
            if(doc.applyFill)item.fill=doc.fillColor;
            var counterHeader="// AI-BRoll Counter ";
            if(tag && p.expressionEnabled && p.expression.indexOf(counterHeader)===0){
                var header=p.expression.split(/[\r\n]/)[0];
                try{item.counter=read(header.substr(counterHeader.length));}catch(editedHeader){}
            }
        }
        group=layer.property("ADBE Effect Parade");
        if(group && group.numProperties){
            item.effects=[];
            for(i=1;i<=Math.min(group.numProperties,16);i++) {
                p=group.property(i);
                var descriptor={name:p.name,matchName:p.matchName};
                if(p.matchName==="ADBE Gaussian Blur 2" || p.matchName==="ADBE Drop Shadow"){
                    descriptor.type=p.matchName==="ADBE Gaussian Blur 2"?"blur":"shadow";
                    descriptor.amount=p.property(descriptor.type==="blur"?1:5).valueAtTime(time,false);
                    if(descriptor.type==="shadow" && p.numProperties>=5){
                        descriptor.color=p.property(1).valueAtTime(time,false).slice(0,3);
                        descriptor.opacity=p.property(2).valueAtTime(time,false)/2.55;
                        descriptor.direction=p.property(3).valueAtTime(time,false);
                        descriptor.distance=p.property(4).valueAtTime(time,false);
                    }
                }
                item.effects.push(descriptor);
            }
        }
        if(!tag)return item;
        var masks=layer.property("ADBE Mask Parade"),mask=masks && masks.property("MG · Mask");
        if(mask){
            var maskShape=mask.property("ADBE Mask Shape").valueAtTime(time,false);
            item.mask={points:maskShape.vertices,closed:maskShape.closed};
        }
        group=layer.property("ADBE Root Vectors Group");
        if(group){
            var geom=group.property("ADBE Vector Shape - Rect") || group.property("ADBE Vector Shape - Ellipse");
            if(geom){
                p=geom.property("ADBE Vector Rect Size") || geom.property("ADBE Vector Ellipse Size");
                item.size=p.value;
                p=geom.property("ADBE Vector Rect Roundness");if(p)item.roundness=p.value;
            }
            geom=group.property("ADBE Vector Shape - Group");
            if(geom){var shape=geom.property("ADBE Vector Shape").value;item.points=shape.vertices;item.closed=shape.closed;}
            var f=group.property("ADBE Vector Graphic - Fill"),s=group.property("ADBE Vector Graphic - Stroke");
            if(f)item.fill=f.property("ADBE Vector Fill Color").value.slice(0,3);
            if(s){item.stroke=s.property("ADBE Vector Stroke Color").value.slice(0,3);item.strokeWidth=s.property("ADBE Vector Stroke Width").value;}
        }
        return item;
    }
    function outerTag(layer) {
        var comment=String(layer.comment || ""),tag=prefix+"overlay/";
        if(comment.indexOf(tag)!==0)return null;
        var meta;
        try { meta=read(comment.substr(tag.length)); } catch (_) { return null; }
        if(!meta || meta.layer!==layer.id || !layer.source || layer.source.id!==meta.source ||
            layer.source.comment!==prefix+"scene/"+meta.sceneId || layer.containingComp.id!==meta.comp) return null;
        return meta;
    }
    function store(layer,meta){layer.comment=prefix+"overlay/"+stringify(meta);}
    function find(comp,id,rev){
        identifier(id);
        for(var i=1;i<=comp.numLayers;i++){
            var l=comp.layer(i),m=outerTag(l);
            if(m && m.sceneId===id){
                if(rev!==undefined && rev!==m.revision)changed();
                return {layer:l,meta:m};
            }
        }
        return null;
    }
    function state(req){
        var comp=target(req);
        if(typeof req.expectedRevision!=="number")invalid("Не указана версия сцены.");
        var s=find(comp,req.sceneId,req.expectedRevision);
        if(!s) fail("MOTION_SCENE_MISSING","Сцена не найдена в активной композиции.");
        s.comp=comp;return s;
    }
    // The checkpoint signature intentionally excludes CTI, selection, and the
    // generated layer IDs (AE allocates different IDs for a duplicate precomp).
    function signature(comp){
        var hash=5381;
        function add(v){var value=stringify(v)+"|";for(var i=0;i<value.length;i++)hash=((hash*33)^value.charCodeAt(i))>>>0;}
        function ease(v){for(var i=0;i<v.length;i++) add([v[i].speed,v[i].influence]);}
        function visit(p){
            if(!p)return;
            add([p.matchName,p.name]);if(p.canSetEnabled)add(p.enabled);
            if(p.propertyType!==PropertyType.PROPERTY){
                for(var j=1;j<=p.numProperties;j++)visit(p.property(j));
                return;
            }
            if(p.propertyValueType===PropertyValueType.NO_VALUE || p.propertyValueType===PropertyValueType.CUSTOM_VALUE) return;
            try{
                if(p.canSetExpression)add([p.expressionEnabled,p.expression]);
                if(!p.numKeys){add(simpleValue(p.valueAtTime(0,true)));return;}
                add(p.numKeys);
                for(var k=1;k<=p.numKeys;k++){
                    add([p.keyTime(k),simpleValue(p.keyValue(k)),String(p.keyInInterpolationType(k)),String(p.keyOutInterpolationType(k))]);
                    if(p.keyInInterpolationType(k)===KeyframeInterpolationType.BEZIER || p.keyOutInterpolationType(k)===KeyframeInterpolationType.BEZIER){
                        ease(p.keyInTemporalEase(k));ease(p.keyOutTemporalEase(k));
                    }
                    if(p.isSpatial)add([p.keyInSpatialTangent(k),p.keyOutSpatialTangent(k)]);
                }
            }catch(e){add("unavailable");}
        }
        add([comp.width,comp.height,comp.pixelAspect,comp.frameDuration,comp.duration,comp.bgColor,comp.numLayers]);
        var groups=["ADBE Transform Group","ADBE Text Properties","ADBE Root Vectors Group","ADBE Effect Parade","ADBE Mask Parade","ADBE Marker"];
        for(var i=1;i<=comp.numLayers;i++){
            var l=comp.layer(i);
            add([l.name,l.comment,l.matchName,l.parent?l.parent.index:0,l.enabled,l.locked,l.startTime,l.inPoint,l.outPoint,
                l.stretch,l.solo,l.shy,l.threeDLayer,l.guideLayer,l.motionBlur,l.label,String(l.blendingMode)]);
            if(l.comment===prefix+"presenter"){
                add([l.source?l.source.id:0,l.audioEnabled,l.timeRemapEnabled]);
                if(l.timeRemapEnabled)visit(l.property("ADBE Time Remapping"));
            }
            for(var g=0;g<groups.length;g++)visit(l.property(groups[g]));
        }
        return String(hash);
    }
    function wrapperState(l){
        var o=summary(l,0,false);
        delete o.index;delete o.selected;delete o.id;
        // Include transform keys also for an unselected overlay. Read before AE
        // changes selection as a side effect of creating project items.
        var group=l.property("ADBE Transform Group");
        for(var k in transforms)if(own(transforms,k)){
            var p=group.property(transforms[k]);if(!p)continue;
            if(p.numKeys || p.expressionEnabled) return "edited";
        }
        if(l.property("ADBE Mask Parade").numProperties || l.property("ADBE Effect Parade").numProperties ||
            l.property("ADBE Marker").numKeys || l.timeRemapEnabled)return "edited";
        return stringify([o.name,o.enabled,o.locked,o.inPoint,o.outPoint,o.parent,o.position,o.scale,o.anchor,o.rotation,o.opacity,
            l.startTime,l.stretch,String(l.blendingMode),l.solo,l.shy,l.guideLayer,l.threeDLayer,l.motionBlur,l.label]);
    }
    function exclusive(s){
        var l=s.layer, source=l.source,used=source.usedIn;
        if(l.locked || l.hasTrackMatte || used.length!==1 || used[0].id!==s.comp.id || wrapperState(l)!==s.meta.wrapper)changed();
        for(var i=1;i<=s.comp.numLayers;i++){
            var other=s.comp.layer(i);
            if(other.id===l.id)continue;
            if((other.source && other.source.id===source.id) || (other.parent && other.parent.id===l.id) ||
                (other.trackMatteLayer && other.trackMatteLayer.id===l.id))changed();
        }
        if(signature(source)!==s.meta.hash)changed();
    }
    function replacementCheck(s) {
        var l=s.layer, source=l.source, used=source.usedIn, m=s.meta;
        var wrapper=wrapperState(l), baseline=m.wrapper;
        var renamed=false;
        if(wrapper!=="edited" && baseline!=="edited"){
            var current=read(wrapper), previous=read(baseline);
            renamed=current[0]!==previous[0];
            current[0]=previous[0];
            wrapper=stringify(current);
        }
        if(l.locked || wrapper!==baseline || l.hasTrackMatte || used.length!==1 || used[0].id!==s.comp.id)
            fail("MOTION_REPLACEMENT_BLOCKED","Слой анимации на основном таймлайне изменён или прекомпозиция используется ещё где-то. Сохраните эту вставку и подготовьте другую в отдельной композиции.");
        for(var i=1;i<=s.comp.numLayers;i++){
            var other=s.comp.layer(i);
            if(other.id!==l.id && ((other.source && other.source.id===source.id) ||
                (other.parent && other.parent.id===l.id) || (other.trackMatteLayer && other.trackMatteLayer.id===l.id)))
                fail("MOTION_REPLACEMENT_BLOCKED","С этой вставкой связан другой слой. Сохраните её и подготовьте новую в отдельной композиции.");
        }
        var hash=signature(source);
        return { token:stringify([m.revision,l.id,source.id,l.name,source.name,hash]),
            manual:renamed || hash!==m.hash || (typeof m.sourceName==="string" && m.sourceName!==source.name) };
    }
    function inspect(req) {
        var s=state(req), result=replacementCheck(s);
        return {ok:true,token:result.token,manual:result.manual,name:s.layer.name};
    }
    function info(l,m){
        return {ok:true,sceneId:m.sceneId,revision:m.revision,name:l.name,startTime:l.startTime,duration:l.source.duration,
            idea:m.idea || "",style:m.style || null,split:!!m.split};
    }
    function near(actual,expected,tolerance){
        if(array(expected)){
            if(!array(actual) || actual.length<expected.length)return false;
            for(var i=0;i<expected.length;i++)if(!near(actual[i],expected[i],tolerance))return false;
            return true;
        }
        if(typeof expected==="number")return typeof actual==="number" && isFinite(actual) && Math.abs(actual-expected)<=tolerance;
        return actual===expected;
    }
    function matchReadback(value,expected,tolerance,id,field){
        if(!near(value,expected,tolerance))
            fail("MOTION_AUDIT_FAILED","Проверка AE: "+id+" — "+field+".");
    }
    function timelineStamp(c,ignore){
        var rows=[];
        for(var i=1;i<=c.numLayers;i++){
            var l=c.layer(i);
            if(l.id===ignore)continue;
            rows.push([l.id,l.name,l.source?l.source.id:0,l.startTime,l.inPoint,l.outPoint,l.stretch,
                l.enabled,l.hasAudio?l.audioEnabled:null,l.parent?l.parent.id:0,l.solo,l.locked]);
        }
        return stringify(rows);
    }
    function inspectWrapper(c,l,scene,start,foreign){
        matchReadback(l.source.duration,scene.duration,0.0001,"Вставка","длительность прекомпозиции");
        matchReadback(l.startTime,start,0.0001,"Вставка","начало");
        matchReadback(l.inPoint,start,0.0001,"Вставка","вход слоя");
        matchReadback(l.outPoint,start+scene.duration,0.0001,"Вставка","выход слоя");
        if(timelineStamp(c,l.id)!==foreign)changed();
    }
    function textBounds(layer,time){
        var rect=layer.sourceRectAtTime(time,false),left=rect.left,top=rect.top,right=left+rect.width,bottom=top+rect.height;
        var corners=[[left,top],[right,top],[right,bottom],[left,bottom]];
        for(var parent=layer;parent;parent=parent.parent){
            var g=parent.property("ADBE Transform Group"),p=g.property(transforms.position).valueAtTime(time,false),
                a=g.property(transforms.anchor).valueAtTime(time,false),s=g.property(transforms.scale).valueAtTime(time,false),
                r=g.property(transforms.rotation).valueAtTime(time,false)*Math.PI/180,cos=Math.cos(r),sin=Math.sin(r);
            for(var j=0;j<4;j++){
                var x=(corners[j][0]-a[0])*s[0]/100,y=(corners[j][1]-a[1])*s[1]/100;
                corners[j]=[p[0]+x*cos-y*sin,p[1]+x*sin+y*cos];
            }
        }
        var xs=[],ys=[];
        for(var i=0;i<4;i++){xs.push(corners[i][0]);ys.push(corners[i][1]);}
        return [Math.floor(Math.min.apply(null,xs)),Math.floor(Math.min.apply(null,ys)),
            Math.ceil(Math.max.apply(null,xs)),Math.ceil(Math.max.apply(null,ys))];
    }
    // Keep final bounds for visual review. A fully departed label that was
    // readable earlier is different from a label cut by the frame edge.
    function completedTextExit(inner,layer,end,b){
        if(!(b[2]<=0 || b[3]<=0 || b[0]>=inner.width || b[1]>=inner.height))return false;
        var opacity=layer.property("ADBE Transform Group").property(transforms.opacity);
        function inside(time){
            var rect=textBounds(layer,time);
            return opacity.valueAtTime(time,false)>5 && rect[0]>=0 && rect[1]>=0 &&
                rect[2]<=inner.width && rect[3]<=inner.height && rect[2]>rect[0] && rect[3]>rect[1];
        }
        var frames=Math.round(end/inner.frameDuration),steps=Math.min(8,frames);
        for(var i=0;i<steps;i++){
            var time=Math.round(i*frames/steps)*inner.frameDuration;
            if(inside(time) && (inside(time+inner.frameDuration) || (time>=inner.frameDuration && inside(time-inner.frameDuration))))return true;
        }
        return false;
    }
    function matchesEffect(actual,spec){
        return actual && actual.type===spec.type && actual.name==="MG · "+spec.type && near(actual.amount,spec.amount,0.006) &&
            (!own(spec,"color") || (near(actual.color,spec.color,0.006) && near(actual.opacity,spec.opacity,0.21) &&
            near(actual.direction,spec.direction,0.006) && near(actual.distance,spec.distance,0.006)));
    }
    function missingEffect(expected,actual){
        if(actual.length+1!==expected.length)return -1;
        var i=0;
        while(i<actual.length && matchesEffect(actual[i],expected[i]))i++;
        for(var j=i;j<actual.length;j++)if(!matchesEffect(actual[j],expected[j+1]))return -1;
        return i;
    }
    function inspectContent(inner,scene,staging){
        var nodes=scene.layers, end=Math.max(0,inner.duration-inner.frameDuration), tracks=[];
        var result={checkedLayers:0,checkedKeys:0,smoothKeys:0,linearKeys:0,holdKeys:0,checkedEffects:0,
            checkedExpressions:0,duration:inner.duration,issues:[],texts:[],blankIntervals:[]};
        function issue(code,id,detail){if(result.issues.length<16)result.issues.push({code:code,id:id,detail:detail});}
        var split=inner.numLayers===nodes.length+2 && inner.layer(1).comment===prefix+"presenter" &&
            inner.layer(inner.numLayers).comment===prefix+"backdrop";
        var regionHeight=split?Math.floor(inner.height/2):inner.height;
        matchReadback(inner.numLayers,nodes.length+(split?2:0),0,"Вставка","число слоёв");
        for(var i=0;i<nodes.length;i++){
            var n=nodes[i],l=inner.layer(nodes.length-i+(split?1:0)),tag=nodeTag(l);
            if(!tag || tag.id!==n.id || tag.type!==n.type || l.name!==(n.name || n.id))
                fail("MOTION_AUDIT_FAILED","Проверка AE: состав или порядок слоёв изменился.");
            var readback=summary(l,end,true),g=l.property("ADBE Transform Group"),id=n.id;
            matchReadback(readback.parent || null,n.parent || null,0,id,"родитель");
            matchReadback(l.inPoint,0,0.0001,id,"начало слоя");
            matchReadback(l.outPoint,inner.duration,0.0001,id,"конец слоя");
            result.checkedLayers++;
            for(var field in transforms)if(own(transforms,field)){
                var p=g.property(transforms[field]),wanted=n.keys && n.keys[field] || [];
                matchReadback(p.numKeys,wanted.length,0,id,"ключи "+field);
                if(!wanted.length && own(n,field))matchReadback(p.valueAtTime(0,true),n[field],0.006,id,field);
                for(var k=0;k<wanted.length;k++){
                    var key=wanted[k],nativeKey=k+1;
                    matchReadback(p.keyTime(nativeKey),key.time,0.0001,id,"время ключа "+field);
                    matchReadback(p.keyValue(nativeKey),key.value,0.006,id,"значение ключа "+field);
                    matchReadback(keyMode(p,nativeKey),key.ease || "smooth",0,id,"тип ключа "+field);
                    result.checkedKeys++;
                    if(key.ease==="hold")result.holdKeys++;
                    else if(key.ease==="linear")result.linearKeys++;
                    else{
                        var incoming=p.keyInTemporalEase(nativeKey),outgoing=p.keyOutTemporalEase(nativeKey);
                        for(var axis=0;axis<incoming.length;axis++){
                            var intended=temporalEase(key,axis,field);
                            matchReadback(incoming[axis].influence,intended.influence,0.05,id,"плавность входа "+field);
                            matchReadback(outgoing[axis].influence,intended.influence,0.05,id,"плавность выхода "+field);
                            // AE reports zero speed on the side without an adjacent segment.
                            if(nativeKey>1)matchReadback(incoming[axis].speed,intended.speed,0.005+Math.abs(intended.speed)*0.000001,id,"входная скорость "+field+" k"+nativeKey+" "+incoming[axis].speed+" / "+intended.speed);
                            if(nativeKey<wanted.length)matchReadback(outgoing[axis].speed,intended.speed,0.005+Math.abs(intended.speed)*0.000001,id,"выходная скорость "+field+" k"+nativeKey+" "+outgoing[axis].speed+" / "+intended.speed);
                        }
                        result.smoothKeys++;
                    }
                }
            }
            var properties=["size","roundness","fill","stroke","strokeWidth","points","closed","fontSize"];
            for(var a=0;a<properties.length;a++){
                field=properties[a];
                if(own(n,field))matchReadback(readback[field],n[field],0.006,id,field);
            }
            if(n.mask){matchReadback(readback.mask && readback.mask.points,n.mask.points,0.006,id,"маска");matchReadback(readback.mask.closed,true,0,id,"замыкание маски");}
            var effects=n.effects || [], actual=readback.effects || [];
            var missing=staging && !staging.missing ? missingEffect(effects,actual) : -1;
            if(missing>=0)staging.missing={id:id,group:l.property("ADBE Effect Parade"),index:missing,spec:effects[missing]};
            else matchReadback(actual.length,effects.length,0,id,"число эффектов");
            for(var e=0;e<actual.length;e++){
                var spec=effects[(missing>=0 && e>=missing)?e+1:e];
                matchReadback(matchesEffect(actual[e],spec),true,0,id,"эффект или его значение");
                result.checkedEffects++;
            }
            if(n.type==="null")continue;
            tracks.push({opacity:g.property(transforms.opacity),scale:g.property(transforms.scale)});
            if(n.type!=="text")continue;
            var textProp=l.property("ADBE Text Properties").property("ADBE Text Document");
            if(own(n,"text") && !n.counter)matchReadback(textProp.valueAtTime(0,true).text.replace(/\r\n?/g,"\n"),n.text.replace(/\r\n?/g,"\n"),0,id,"исходный текст");
            if(n.font && readback.font!==n.font)issue("FONT_SUBSTITUTED",id,"AE использует "+readback.font+" вместо запрошенного "+n.font+".");
            if(n.counter){
                if(!textProp.expressionEnabled || textProp.expressionError || !readback.counter)
                    fail("MOTION_AUDIT_FAILED","Проверка AE: ошибка выражения счётчика "+id+".");
                var c=n.counter, expected=(c.prefix || "")+c.to.toFixed(c.decimals || 0)+(c.suffix || "");
                var firstValue=(c.prefix || "")+c.from.toFixed(c.decimals || 0)+(c.suffix || "");
                matchReadback(textProp.valueAtTime(0,false).text,firstValue,0,id,"начальное значение счётчика");
                matchReadback(textProp.valueAtTime(c.end,false).text,expected,0,id,"значение счётчика в конце выражения");
                if(textProp.valueAtTime(end,false).text!==expected)issue("COUNTER_FINAL",id,"На последнем видимом кадре счётчик ещё не достиг заданного итога.");
                result.checkedExpressions++;
            }
            var b=textBounds(l,end),o=g.property(transforms.opacity).valueAtTime(end,false);
            if(result.texts.length<40)result.texts.push({id:id,bounds:b,opacity:Math.round(o)});
            if(o>5 && (b[0]<-1 || b[1]<-1 || b[2]>inner.width+1 || b[3]>regionHeight+1) && !completedTextExit(inner,l,end,b))
                issue("TEXT_CLIPPED",id,"В конце кадра часть видимого текста выходит за композицию.");
        }
        // Visibility samples are evidence, not proof of a design defect. The creative
        // reviewer may accept a deliberate pause. No footage pixels leave this step.
        var frameCount=Math.max(1,Math.round(inner.duration/inner.frameDuration));
        var step=Math.max(1,Math.ceil(frameCount/160)),gap=null;
        for(var f=0;f<frameCount;f+=step){
            var t=f*inner.frameDuration,visible=false;
            for(var h=0;h<tracks.length && !visible;h++){
                if(tracks[h].opacity.valueAtTime(t,false)<=0.1)continue;
                var sc=tracks[h].scale.valueAtTime(t,false);
                visible=Math.abs(sc[0])>0.01 && Math.abs(sc[1])>0.01;
            }
            if(!visible && gap===null)gap=t;
            var until=visible?t:Math.min(inner.duration,(f+step)*inner.frameDuration);
            if(gap!==null && (visible || f+step>=frameCount)){
                if(until-gap>=Math.max(2*inner.frameDuration,0.12) && result.blankIntervals.length<8)
                    result.blankIntervals.push([gap,until]);
                gap=null;
            }
        }
        if(result.blankIntervals.length)issue("EMPTY_INTERVAL","","Есть заметный интервал без видимого слоя вставки. Сопоставьте его с утверждённой идеей.");
        return result;
    }
    function inspectStaged(inner,scene){
        // Inspect the whole unpublished scene first. A single absent effect
        // is the only structural defect we can safely reconstruct in place.
        var staging={},audit=inspectContent(inner,scene,staging),missing=staging.missing;
        if(!missing)return audit;
        var count=missing.group.numProperties,effect=addNativeEffect(missing.group,missing.spec);
        matchReadback(missing.group.numProperties,count+1,0,missing.id,"восстановление эффекта");
        if(effect.propertyIndex!==missing.index+1)effect.moveTo(missing.index+1);
        audit=inspectContent(inner,scene);
        audit.nativeFixes=[{code:"EFFECT_RESTORED",id:missing.id,detail:"AE восстановил запланированный эффект "+missing.spec.type+" и повторно проверил сцену."}];
        return audit;
    }
    // Read only tagged nodes of the closest compatible plugin precomps. Times
    // are relative to the inner composition; outPoint itself is exclusive.
    function filmEdge(layer,meta,before,frameDuration,gap){
        var source=layer.source,at=before?Math.max(0,source.duration-frameDuration):0;
        var edge={touching:gap===0,gapFrames:gap,idea:String(meta.idea||"").substr(0,260),nodes:[]};
        if(layer.stretch!==100 || layer.parent || layer.timeRemapEnabled || layer.hasTrackMatte ||
            Math.abs(layer.inPoint-layer.startTime)>0.00001 ||
            Math.abs(layer.outPoint-layer.startTime-source.duration)>0.00001 ||
            wrapperState(layer)!==meta.wrapper) {edge.touching=false;return edge;}
        for(var i=1;i<=source.numLayers && edge.nodes.length<12;i++){
            var l=source.layer(i),tag=nodeTag(l);
            if(!tag || tag.type==="null" || !l.enabled || l.threeDLayer || l.inPoint>at+0.00001 || l.outPoint<=at)continue;
            try{
                var node=summary(l,at,true);
                if(node.opacity<1)continue;
                var fields=["id","type","position","scale","rotation","opacity","anchor","fill","stroke","strokeWidth","size","roundness","font","fontSize"],out={};
                for(var j=0;j<fields.length;j++)if(own(node,fields[j]))out[fields[j]]=node[fields[j]];
                if(node.mask || node.effects || node.points)out.complex=true;
                if(l.parent){
                    // Position is parent-local. Never infer a screen-space match.
                    out.parented=true;delete out.position;
                }else if(node.position && source.duration>=2*frameDuration){
                    var t=before?at-frameDuration:at+frameDuration;
                    var alt=l.property("ADBE Transform Group").property(transforms.position).valueAtTime(Math.max(0,t),false);
                    var sign=before?1:-1;
                    out.delta=[sign*(node.position[0]-alt[0]),sign*(node.position[1]-alt[1])];
                }
                edge.nodes.push(out);
            }catch(unsupportedNode){}
        }
        return edge;
    }
    function filmNeighbors(c,request){
        var result={},best={},distance={},fd=c.frameDuration;
        if(!request || !request.plan || !request.layer || request.end<=request.start)return result;
        for(var i=1;i<=c.numLayers;i++){
            var l=c.layer(i),m=outerTag(l);
            if(!m || !l.enabled || m.sceneId===request.sceneId || !!m.split!==(request.split===true))continue;
            if(m.filmLayer ? m.filmLayer!==request.layer || m.filmClient!==request.client :
                m.sceneId.indexOf("motion-"+request.plan+"-")!==0)continue;
            var style=m.style||{},wanted=request.style||{};
            if(style.id!==wanted.id || style.version!==wanted.version)continue;
            var end=Math.round(l.outPoint/fd),start=Math.round(l.inPoint/fd);
            var side,gap;
            if(end<=request.start){side="before";gap=request.start-end;}
            else if(start>=request.end){side="after";gap=start-request.end;}
            else continue;
            if(!best[side] || distance[side]>gap){best[side]=l;distance[side]=gap;}
        }
        for(var key in best)if(own(best,key)){
            try{result[key]=filmEdge(best[key],outerTag(best[key]),key==="before",fd,distance[key]);}catch(unavailable){}
        }
        return result;
    }
    function markFilm(meta,req){
        if(typeof req.filmLayer==="number" && req.filmLayer>0 && typeof req.filmClient==="string"){
            if(req.split===true)meta.split=true;
            meta.filmLayer=req.filmLayer;meta.filmClient=req.filmClient.substr(0,100);
        }
    }
    // Read a small, non-rendered description of linked inserts. No layer names,
    // source paths, transcript or raw keyframe data leave the host here.
    function lessonSnapshot(){
        var comp=activeComp(), items=[],solo=false,i;
        for(i=1;i<=comp.numLayers;i++)if(comp.layer(i).solo)solo=true;
        for(i=1;i<=comp.numLayers;i++){
            var l=comp.layer(i),start=Math.max(0,l.inPoint),end=Math.min(comp.duration,l.outPoint);
            if(!l.enabled || l.guideLayer || (solo && !l.solo) || end<=start)continue;
            var m=outerTag(l), marker=/^AI_BROLL_COMMAND_ID:([A-Za-z0-9_-]{8,80})$/.exec(String(l.comment||""));
            if(!m && !marker)continue;
            var row={id:l.id,link:m?m.sceneId:marker[1],source:l.source?l.source.id:0,start:start,end:end};
            if(m){
                var stats={revision:m.revision,layers:0,texts:0,colors:[],smooth:0,linear:0,hold:0,shadows:0};
                for(var k=1;k<=l.source.numLayers;k++){
                    var child=l.source.layer(k);
                    if(!child.enabled || child.guideLayer || (m.split && !nodeTag(child)))continue;
                    stats.layers++;
                    try{
                        var node=summary(child,Math.max(0,(child.inPoint+child.outPoint)/2),true);
                        if(node.text)stats.texts++;
                        if(node.fill && stats.colors.length<4){
                            var rgb="";
                            for(var channel=0;channel<3;channel++)
                                rgb+=("0"+Math.max(0,Math.min(255,Math.round(node.fill[channel]*255))).toString(16)).slice(-2);
                            if((","+stats.colors.join(",")+",").indexOf(","+rgb+",")<0)stats.colors.push(rgb);
                        }
                        var keys=node.keys||{};
                        for(var name in keys)if(own(keys,name)){
                            var values=keys[name];
                            for(var v=0;v<values.length-1;v++)stats[values[v].ease]++;
                        }
                        for(var e=0;node.effects && e<node.effects.length;e++)if(node.effects[e].type==="shadow")stats.shadows++;
                    }catch(ignore){stats.partial=true;}
                }
                row.motion=stats;
            }
            items.push(row);
        }
        return {ok:true,context:{projectFile:projectFile(),compId:comp.id,items:items}};
    }
    function snapshot(compact,film){
        var c=activeComp(),ctx={compId:c.id,projectFile:projectFile(),name:c.name,width:c.width,height:c.height,
            duration:c.duration,frameDuration:c.frameDuration,frameRate:c.frameRate,time:c.time,pixelAspect:c.pixelAspect,
            displayStartTime:c.displayStartTime,backgroundColor:c.bgColor,layerCount:c.numLayers,layers:[],scenes:[]};
        for(var i=1;i<=c.numLayers;i++){
            var l=c.layer(i);
            if(i<=80 || (l.selected && ctx.layers.length<100)){
                if(compact){
                    var tp=l.property("ADBE Text Properties");
                    if(tp)ctx.layers.push({font:tp.property("ADBE Text Document").valueAtTime(0,true).font});
                }else ctx.layers.push(summary(l,c.time,false));
            }
            var m=outerTag(l);if(!m)continue;
            var sc=info(l,m);delete sc.ok;
            if(!compact){
                sc.layers=[];
                for(var j=l.source.numLayers;j>=1 && sc.layers.length<40;j--)sc.layers.push(summary(l.source.layer(j),Math.max(0,c.time-l.startTime),true));
            }
            ctx.scenes.push(sc);
        }
        if(film){
            // Replacement keeps the layout that is actually on the timeline.
            for(var s=0;s<ctx.scenes.length;s++)
                if(ctx.scenes[s].sceneId===film.sceneId)film.split=ctx.scenes[s].split;
            if(film.split===true && filmPresenter){
                try{ctx.presenter=filmPresenter(c,film.layer,null,film.start*c.frameDuration,(film.end-film.start)*c.frameDuration);}
                catch(unsupported){ctx.presenter=null;}
            }
            film.split=!!ctx.presenter;
            ctx.neighbors=filmNeighbors(c,film);
        }
        return {ok:true,context:ctx};
    }
    function group(title,run){
        app.beginUndoGroup(title);
        try{
            // Report AE setter errors through CEP. A native modal would block the
            // panel and leave its request waiting even after the staging rollback.
            app.beginSuppressDialogs();
            try{return run();}finally{app.endSuppressDialogs(false);}
        }finally{app.endUndoGroup();}
    }
    function recover(error,cleanup){
        try{cleanup();}catch(rollback){fail("MOTION_ROLLBACK_FAILED","Не удалось восстановить сцену. Используйте Edit → Undo в AE. "+(rollback.message || rollback));}
        fail("MOTION_BUILD_ROLLED_BACK",String(error.message || error));
    }
    function build(comp, id, scene, name, req, start) {
        var inner=app.project.items.addComp(name,comp.width,comp.height,comp.pixelAspect,scene.duration,comp.frameRate);
        try {
            inner.comment=prefix+"scene/"+id;
            var split=req && req.split===true;
            if(split){
                if(!filmPresenter || !req.presenter || !req.filmLayer || typeof req.filmClient!=="string")changed();
                var cut=Math.floor(inner.height/2);
                // The model uses local upper-frame coordinates. Cover transparency
                // so a second copy of the original face cannot show through.
                var base=applyNode(inner,{type:"rect",id:"base",name:"Фон · верхняя половина",
                    size:[inner.width,cut],position:[inner.width/2,cut/2],fill:[.06,.065,.075]},null);
                base.comment=prefix+"backdrop";
                for(var k=0;k<scene.layers.length;k++){
                    var n=scene.layers[k];
                    if(!n.parent && !n.position && !(n.keys && n.keys.position))n.position=[inner.width/2,cut/2];
                }
            }
            updateScene(inner,scene.layers,true);
            if(split){
                var view=filmPresenter(comp,req.filmLayer,inner,start,scene.duration,req.presenter);
                if(!view)changed();
                view.comment=prefix+"presenter";
            }
            return inner;
        } catch(e) {
            try { inner.remove(); }
            catch(rollback) { fail("MOTION_ROLLBACK_FAILED","Не удалось убрать незавершённую прекомпозицию."); }
            throw e;
        }
    }
    function sceneIdea(req){return req.idea === undefined ? "" : label(req.idea,2000);}
    function sceneStyle(req){
        if(!req.style)return null;
        var value=req.style,id=identifier(value.id),name=label(value.title,100),version=number(value.version,1,10000);
        if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)||version!==Math.floor(version))
            invalid("Некорректная версия клиентского стиля.");
        return {id:id,version:version,title:name};
    }
    function ensureUnclaimed(comp,id) {
        for(var i=1;i<=comp.numLayers;i++){
            var l=comp.layer(i), tag=prefix+"overlay/", comment=String(l.comment || ""), meta=null;
            if(comment.indexOf(tag)===0){try{meta=read(comment.substr(tag.length));}catch(_){}}
            if((meta && meta.sceneId===id) || (l.source && l.source.comment===prefix+"scene/"+id))
                fail("MOTION_REPLACEMENT_BLOCKED","На таймлайне уже есть слой этой вставки. Проверьте её привязку к карточке.");
        }
    }
    function swapSource(layer, source, name, wrapper){
        layer.replaceSource(source,false);
        if(layer.name!==name)layer.name=name;
        if(wrapperState(layer)!==wrapper)changed();
    }
    function validReviewKey(key){
        return typeof key==="string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key);
    }
    function retireReviews(compId,sceneId){
        var now=new Date().getTime();
        for(var id in pendingReviews)if(own(pendingReviews,id) && (pendingReviews[id].expires<now ||
            (pendingReviews[id].compId===compId && pendingReviews[id].sceneId===sceneId)))delete pendingReviews[id];
    }
    function nativeNodeIds(source){
        var ids=[];
        for(var i=1;i<=source.numLayers;i++)ids.push(source.layer(i).id);
        return ids.join(",");
    }
    function freshScope(req,l,m,foreign,audit){
        var out=info(l,m);
        out.audit=audit;
        retireReviews(m.comp,m.sceneId);
        if(req.reviewKey===undefined)return out;
        if(!validReviewKey(req.reviewKey))invalid("Некорректный ключ самопроверки.");
        out.reviewScope={reviewKey:req.reviewKey,layerId:l.id,sourceId:l.source.id};
        pendingReviews["#"+req.reviewKey]={compId:m.comp,sceneId:m.sceneId,layerId:l.id,sourceId:l.source.id,revision:m.revision,
            index:l.index,nativeIds:nativeNodeIds(l.source),wrapper:m.wrapper,hash:m.hash,scene:req.scene,
            project:projectFile(),foreign:foreign,expires:new Date().getTime()+10*60*1000,attempted:false};
        return out;
    }
    function scopeFor(req,s){
        var ticket=req.reviewScope;
        if(!ticket || !validReviewKey(ticket.reviewKey))changed();
        var key="#"+ticket.reviewKey,scope=pendingReviews[key];
        if(!scope || scope.expires<new Date().getTime()){delete pendingReviews[key];changed();}
        if(scope.project!==projectFile() || scope.compId!==s.comp.id || scope.sceneId!==s.meta.sceneId ||
            scope.layerId!==s.layer.id || scope.sourceId!==s.layer.source.id || scope.revision!==s.meta.revision ||
            ticket.layerId!==scope.layerId || ticket.sourceId!==scope.sourceId || s.layer.source.name!==s.meta.sourceName ||
            s.layer.index!==scope.index || nativeNodeIds(s.layer.source)!==scope.nativeIds ||
            s.meta.hash!==scope.hash || s.meta.wrapper!==scope.wrapper ||
            timelineStamp(s.comp,s.layer.id)!==scope.foreign)changed();
        exclusive(s);
        return scope;
    }
    function finishReview(req){
        // Only release the temporary capability. Even a newly selected composition or
        // edited source cannot cause a project write here.
        var t=req.reviewScope;
        if(!t || !validReviewKey(t.reviewKey))invalid("Некорректный ключ самопроверки.");
        var key="#"+t.reviewKey,scope=pendingReviews[key];
        if(scope && req.target && scope.compId===req.target.compId && scope.project===(req.target.projectFile || null) &&
            scope.sceneId===req.sceneId && scope.layerId===t.layerId && scope.sourceId===t.sourceId && scope.revision===req.expectedRevision)
            delete pendingReviews[key];
        return {ok:true};
    }
    function auditReview(req){
        var s=state(req),scope=scopeFor(req,s);
        if(req.scopeOnly===true)return {ok:true,current:true};
        return {ok:true,audit:inspectContent(s.layer.source,scope.scene)};
    }
    function prepareCorrection(edit,n,l,duration){
        var v=edit.value,p,prev,doc;
        if(edit.property==="positionOffset"){
            vector(v,2,-32000,32000);
            p=l.property("ADBE Transform Group").property(transforms.position);
            var saved=[],next=[],i,k;
            for(i=0;i<Math.max(1,p.numKeys);i++){
                var old=p.numKeys?p.keyValue(i+1):p.valueAtTime(0,true);
                saved.push(old);var moved=old.slice(0);
                for(k=0;k<2;k++)moved[k]=number(old[k]+v[k],-32000,32000);
                next.push(moved);
                if(p.numKeys)n.keys.position[i].value=moved.slice(0,2);
                else n.position=moved.slice(0,2);
            }
            var setValues=function(values){for(var j=0;j<values.length;j++){if(p.numKeys)p.setValueAtKey(j+1,values[j]);else p.setValue(values[j]);}};
            return {apply:function(){setValues(next);},restore:function(){setValues(saved);}};
        }
        if(n.type==="text"){
            p=l.property("ADBE Text Properties").property("ADBE Text Document");doc=p.valueAtTime(0,true);
            if(edit.property==="fontSize" || edit.property==="fill"){
                var font=edit.property==="fontSize";
                if(font)n.fontSize=number(v,1,1000);else n.fill=vector(v,3,0,1);
                return {apply:function(){var d=p.valueAtTime(0,true);if(font)d.fontSize=v;else d.fillColor=v;p.setValue(d);},
                    restore:function(){p.setValue(doc);}};
            }
            if(edit.property==="counterEnd" && n.counter){
                n.counter.to=number(v,-1e9,1e9);prev=p.expression;
                return {apply:function(){textStyle(l,{counter:n.counter},false,duration);},restore:function(){p.expression=prev;}};
            }
        }else if(edit.property==="fill" && /^(rect|ellipse|path)$/.test(n.type)){
            n.fill=vector(v,3,0,1);
            var fill=l.property("ADBE Root Vectors Group").property("ADBE Vector Graphic - Fill");
            if(fill){
                p=fill.property("ADBE Vector Fill Color");prev=p.value;
                return {apply:function(){p.setValue(nativeColor(p,v));},restore:function(){p.setValue(prev);}};
            }
        }
        invalid("Недоступная точечная правка "+edit.property+" для слоя "+n.id+".");
    }
    function repair(req){
        var s=state(req),scope=scopeFor(req,s),l=s.layer,inner=l.source;
        if(scope.attempted)invalid("Попытка автоисправления уже выполнена.");
        scope.attempted=true;
        var patches=list(req.patches,1,4),expected=read(stringify(scope.scene)),operations=[],seen={};
        for(var i=0;i<patches.length;i++){
            var patch=patches[i],id=identifier(patch.id),field=label(patch.property,32),key="#"+id+"/"+field,j;
            if(seen[key])invalid("Повтор свойства в исправлении.");
            seen[key]=true;
            for(j=0;j<expected.layers.length && expected.layers[j].id!==id;j++){}
            if(j===expected.layers.length)invalid("Слой не принадлежит создаваемой вставке.");
            var layer=inner.layer(expected.layers.length-j+(s.meta.split?1:0)),tag=nodeTag(layer);
            if(!tag || tag.id!==id)changed();
            operations.push(prepareCorrection(patch,expected.layers[j],layer,expected.duration));
        }
        return group("Motion Graphics · Самопроверка",function(){
            var count=0,oldComment=l.comment,oldHash=s.meta.hash;
            try{
                while(count<operations.length){count++;operations[count-1].apply();}
                var audit=inspectContent(inner,expected);
                inspectWrapper(s.comp,l,expected,l.startTime,scope.foreign);
                s.meta.hash=signature(inner);store(l,s.meta);
                scope.scene=expected;scope.hash=s.meta.hash;
                var out=info(l,s.meta);out.audit=audit;out.reviewScope=req.reviewScope;return out;
            }catch(e){recover(e,function(){
                var rollbackError=null;
                while(count>0){
                    count--;
                    try{operations[count].restore();}catch(nativeError){rollbackError=nativeError;}
                }
                l.comment=oldComment;s.meta.hash=oldHash;
                if(signature(inner)!==oldHash){if(rollbackError)throw rollbackError;changed();}
            });}
        });
    }
    function create(req) {
        var c=target(req),id=identifier(req.sceneId);
        ensureUnclaimed(c,id);
        var scene=req.scene,start=number(req.startTime,0,c.duration);
        var duration=number(scene.duration,0.001,120);
        if(duration>c.duration-start+0.0001 || duration<c.frameDuration-0.0001)invalid("Сцена выходит за пределы композиции.");
        var name=label(scene.name,160), idea=sceneIdea(req),style=sceneStyle(req),foreign=timelineStamp(c,-1);
        return group("Motion Graphics · "+name,function(){
            var inner=null,l=null;
            try{
                inner=build(c,id,scene,name,req,start);
                var audit=inspectStaged(inner,scene);
                l=c.layers.add(inner);l.name=name;l.startTime=start;l.inPoint=start;l.outPoint=Math.min(c.duration,start+inner.duration);
                if(req.filmLayer && placeFilmGraphic)placeFilmGraphic(c,l);
                inspectWrapper(c,l,scene,start,foreign);
                var meta={sceneId:id,revision:1,layer:l.id,comp:c.id,source:inner.id,backup:0,hash:signature(inner),wrapper:wrapperState(l),
                    sourceName:inner.name,idea:idea,style:style};
                markFilm(meta,req);store(l,meta);return freshScope(req,l,meta,foreign,audit);
            }catch(e){recover(e,function(){if(l)l.remove();if(inner)inner.remove();});}
        });
    }
    function replace(req) {
        var s=state(req),before=replacementCheck(s),l=s.layer,m=s.meta,old=l.source;
        if(req.token!==before.token)changed();
        if(before.manual && req.preserveManual!==true)
            fail("MOTION_MANUAL_CONFIRM","Подтвердите замену. Ручные изменения сохранятся в предыдущей прекомпозиции.");
        var scene=req.scene, duration=number(scene.duration,0.001,120);
        if(Math.abs(duration-old.duration)>0.0001)invalid("Замена должна занимать тот же интервал.");
        var name=label(scene.name,146)+" · "+(m.revision+1),idea=sceneIdea(req),style=sceneStyle(req),foreign=timelineStamp(s.comp,l.id);
        return group("Motion Graphics · Заменить",function(){
            var fresh=null, oldComment=l.comment, oldName=l.name, wrapper=wrapperState(l);
            try {
                if(!!m.split!==(req.split===true) || (m.split && m.filmLayer!==req.filmLayer))changed();
                fresh=build(s.comp,m.sceneId,scene,name,req,l.startTime);
                var audit=inspectStaged(fresh,scene);
                fresh.name=name+" ("+fresh.id+")";
                var hash=signature(fresh);
                swapSource(l,fresh,oldName,wrapper);
                inspectWrapper(s.comp,l,scene,req.startTime===undefined?l.startTime:req.startTime,foreign);
                var history=m.history ? m.history.slice(0) : [], previous={};
                for(var key in m)if(own(m,key) && key!=="history")previous[key]=m[key];
                history.push(previous);
                var next={sceneId:m.sceneId,revision:m.revision+1,layer:l.id,comp:s.comp.id,source:fresh.id,
                    backup:old.id,history:history,hash:hash,wrapper:wrapper,sourceName:fresh.name,idea:idea,style:style};
                markFilm(next,req);store(l,next);
                return freshScope(req,l,next,foreign,audit);
            } catch(e) {
                recover(e,function(){
                    if(l.source.id!==old.id)swapSource(l,old,oldName,wrapper);
                    l.comment=oldComment;
                    if(fresh && !fresh.usedIn.length) fresh.remove();
                });
            }
        });
    }
    function undo(req){
        var s=state(req);
        var m=s.meta,l=s.layer,inner=l.source;
        if(m.history && m.history.length){
            var check=replacementCheck(s);
            if(check.manual)changed();
            var history=m.history.slice(0), prior=history.pop(), old=app.project.itemByID(m.backup);
            if(!(old instanceof CompItem) || old.id!==prior.source || old.comment!==prefix+"scene/"+m.sceneId ||
                prior.sceneId!==m.sceneId || prior.layer!==l.id || prior.comp!==s.comp.id || prior.revision!==m.revision-1 ||
                Math.abs(old.duration-inner.duration)>0.0001)changed();
            return group("Motion Graphics · Вернуть прошлую вставку",function(){
                var oldComment=l.comment, oldName=l.name, wrapper=wrapperState(l);
                try {
                    swapSource(l,old,oldName,wrapper);
                    if(history.length)prior.history=history;
                    store(l,prior);
                } catch(e) {
                    recover(e,function(){if(l.source.id!==inner.id)swapSource(l,inner,oldName,wrapper);l.comment=oldComment;});
                }
                // Sources are retained in Project, including any references
                // an editor may have made from expressions before undo.
                retireReviews(s.comp.id,m.sceneId);return info(l,prior);
            });
        }
        exclusive(s);
        if(m.revision===1){
            return group("Motion Graphics · Отменить создание",function(){
                l.remove();if(!inner.usedIn.length)inner.remove();
                retireReviews(s.comp.id,m.sceneId);return {ok:true,sceneId:m.sceneId,revision:0,removed:true};
            });
        }
        var backup=app.project.itemByID(m.backup),tag=prefix+"checkpoint/";
        if(!(backup instanceof CompItem) || backup.usedIn.length || String(backup.comment).indexOf(tag)!==0)changed();
        var saved=read(backup.comment.substr(tag.length)),prior=saved.prior;
        if(!prior || prior.revision!==m.revision-1 || prior.sceneId!==m.sceneId || prior.layer!==l.id ||
            signature(backup)!==prior.hash) changed();
        return group("Motion Graphics · Отменить правку",function(){
            backup.name=saved.originalName;backup.comment=prefix+"scene/"+m.sceneId;
            l.replaceSource(backup,false);prior.source=backup.id;store(l,prior);
            if(!inner.usedIn.length)inner.remove();
            retireReviews(s.comp.id,m.sceneId);return info(l,prior);
        });
    }
    function frameDirectory(req) {
        var dir=new Folder(label(req.directory,1800));
        function normalized(path){return String(path).replace(/\\/g,"/").replace(/\/+$/,"").toLowerCase();}
        if(!dir.exists || dir.alias || normalized(dir.parent.fsName)!==normalized(Folder.temp.fsName) ||
            !/^ai-broll-motion-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(dir.name))
            invalid("Папка кадров недоступна.");
        return dir;
    }
    function referenceReconstruct(req){
        var original=target(req),dir=frameDirectory(req),ticket=identifier(req.ticket);
        if(dir.name!=="ai-broll-motion-"+ticket)invalid("Каталог не принадлежит этой реконструкции.");
        var w=number(req.width,4,30000),h=number(req.height,4,30000),fps=number(req.frameRate,1,99);
        if(w!==Math.floor(w) || h!==Math.floor(h))invalid("Нужны целые размеры кадра.");
        var scene=req.scene,duration=number(scene.duration,0.05,120);
        var times=list(req.times,1,6),stamp=timelineStamp(original,-1),files=[];
        for(var i=0;i<times.length;i++){
            number(times[i],0,duration);
            var output=new File(dir.fsName+"/frame-"+(i+1)+".png");
            if(output.exists)invalid("Кадры этого сравнения уже созданы.");
            files.push(output);
        }
        return group("Обучение · Воссоздать фрагмент",function(){
            var inner=null;
            try{
                inner=build({width:w,height:h,frameRate:fps,pixelAspect:1},ticket,scene,"Референс · "+label(scene.name,100));
                inner.comment=prefix+"reconstruction/"+ticket;
                var audit=inspectStaged(inner,scene);
                matchReadback(inner.duration,duration,0.0001,"Реконструкция","длительность");
                if(req.sequential!==true)for(var j=0;j<times.length;j++){
                    // Compatibility with pre-sequential panels and headless clients.
                    inner.saveFrameToPng(times[j],files[j]);
                    var deadline=(new Date()).getTime()+5000;
                    while(!files[j].exists || files[j].length<57){
                        if((new Date()).getTime()>=deadline)break;
                        $.sleep(40);
                    }
                }
                if(timelineStamp(original,-1)!==stamp)changed();
                inner.openInViewer();
                return {ok:true,compId:inner.id,name:inner.name,audit:audit,stamp:req.sequential===true?signature(inner):null};
            }catch(e){recover(e,function(){if(inner && !inner.usedIn.length)inner.remove();});}
        });
    }
    function styleTestTarget(req){
        var original=target(req),title=label(req.title,100);
        return group("Motion Graphics · тест стиля",function(){
            var comp=null;
            try{
                comp=app.project.items.addComp("Тест стиля · "+title,720,1280,1,5,30);
                comp.comment=prefix+"style-test/"+original.id;
                comp.openInViewer();
                return {ok:true,context:{projectFile:projectFile(),compId:comp.id,width:comp.width,height:comp.height,frameDuration:comp.frameDuration}};
            }catch(e){recover(e,function(){if(comp && !comp.usedIn.length)comp.remove();});}
        });
    }
    function capture(req){
        var s=state(req),c=s.comp,l=s.layer;
        if(req.reviewScope)scopeFor(req,s);
        var dir=frameDirectory(req);
        list(req.times,1,6);
        var first=req.firstIndex===undefined?1:number(req.firstIndex,1,6);
        if(first!==Math.floor(first)||first+req.times.length>7)invalid("Номер кадра вне диапазона проверки.");
        var frames=[];
        for(var i=0;i<req.times.length;i++){
            var local=number(req.times[i],0,l.source.duration+0.0001);
            var time=Math.max(0,Math.min(c.duration-c.frameDuration,l.startTime+Math.min(local,l.source.duration-c.frameDuration)));
            var file=new File(dir.fsName+"/frame-"+(first+i)+".png");if(file.exists) invalid("Кадр уже существует.");
            c.saveFrameToPng(time,file);
            frames.push({time:time-l.startTime,path:file.fsName});
        }
        return {ok:true,sceneId:s.meta.sceneId,revision:s.meta.revision,frames:frames};
    }
    api.motionContext=function(raw){return respond(function(){var req=raw?read(raw):{};return req.lesson===true?lessonSnapshot():snapshot(req.compact===true,req.film);});};
    api.motionApply=function(raw){return respond(function(){return create(read(raw));});};
    api.motionInspect=function(raw){return respond(function(){return inspect(read(raw));});};
    api.motionReplace=function(raw){return respond(function(){return replace(read(raw));});};
    api.motionUndo=function(raw){return respond(function(){return undo(read(raw));});};
    api.motionFrames=function(raw){return respond(function(){return capture(read(raw));});};
    api.referenceFrame=function(raw){return respond(function(){
        var req=read(raw), c=target(req),dir=frameDirectory(req),ticket=identifier(req.ticket);
        if(dir.name!=="ai-broll-motion-"+ticket || c.comment!==prefix+"reconstruction/"+ticket ||
            signature(c)!==req.stamp)changed();
        var i=number(req.firstIndex,1,6),t=number(list(req.times,1,1)[0],0,c.duration);
        if(i!==Math.floor(i))invalid("Неверный индекс кадра.");
        var f=new File(dir.fsName+"/frame-"+i+".png");
        if(f.exists)invalid("Этот кадр уже создан.");
        c.saveFrameToPng(t,f);
        return {ok:true};
    });};
    api.referenceReconstruct=function(raw){return respond(function(){return referenceReconstruct(read(raw));});};
    api.motionStyleTestTarget=function(raw){return respond(function(){return styleTestTarget(read(raw));});};
    api.motionAudit=function(raw){return respond(function(){return auditReview(read(raw));});};
    api.motionRepair=function(raw){return respond(function(){return repair(read(raw));});};
    api.motionFinishReview=function(raw){return respond(function(){return finishReview(read(raw));});};
    return {bounds:textBounds};
})
