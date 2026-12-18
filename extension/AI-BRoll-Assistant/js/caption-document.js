/* Shared by the CEP panel and offline tests. Times here are relative to composition start. */
(function (root) {
    "use strict";
    var referenceStyles = {
        elena: {Font:"Montserrat-SemiBold",Size:43,Fill:"#f8f8f5",Stroke:"#24211f",Outline:0,Accent:"#f8f8f5",Y:50,Animation:"elena",Box:false,Shadow:true,Width:36,Lines:1},
        alla: {Font:"Montserrat-MediumItalic",Size:51,Fill:"#faf8f1",Stroke:"#24211f",Outline:0,Accent:"#fff0bd",Y:68.5,Animation:"alla",Box:false,Shadow:true,ColumnWidth:48,Lines:3}
    };
    var allaAccentFont="Montserrat-SemiBold", allaAccentScale=.96, allaLeading=1.04;
    function referenceStyle(name) { return Object.prototype.hasOwnProperty.call(referenceStyles,name) ? referenceStyles[name] : null; }
    var forward=new Set(("а без в во да для до за и из из-за или к ко либо на над не ни но о об обо от по под при про с со у через что чтоб чтобы это " +
        "a an and as at but by for from in into nor of on or the to with without").split(" "));
    var closing=/^[,.;:!?…%)\]»”]+$/;
    var clauseEnd=/[,;:][)\]»”"']*$/;
    function sentenceEnd(text) {
        return /[.!?…][)\]»”"']*$/.test(text) &&
            !/(?:^|\s)(?:[А-ЯA-Z]|т|д|п|е|им|ул|г|рис|см|др)\.$/u.test(text);
    }
    function joinsNext(word) {
        return forward.has(word.toLowerCase().replace(/^[«“"'(\[]+/, "")) || /^[«“"(\[]+$/.test(word);
    }
    function enumerator(text){
        return /^(?:\d{1,2}[.)]|(?:one|two|three|four|five|six|seven|eight|nine|ten|первое|второе|третье|четв[её]ртое|пятое)[,:])$/i.test(text);
    }
    // Prefer an internal line break over making linked words disappear
    // across adjacent cues. Negative costs reward clause boundaries.
    function phraseCost(left,right,prev,next) {
        if(!right)return 0;
        if(closing.test(right) || /^[–—]$/.test(right))return 18;
        if(enumerator(left))return 5;
        if(sentenceEnd(left) || /[,;:–—][)\]»”"']*$/.test(left))return -1.85;
        var a=left.toLowerCase().replace(/^[«“"'(\[]+/,""),b=right.toLowerCase().replace(/[,.!?;:…»”"')\]]+$/,"");
        if(/^(?:according to|based on|because of|instead of|up to|out of|close deals|follow up|reaching out|per cent|как только|то есть|в том|том числе|за сч[её]т|друг друга|цвет стен|отдела продаж)$/i.test(a+" "+b))return 8;
        if(/^(?:one|two|three|four|five|six|seven|eight|nine|ten|сто|десять|тысяча|шесть|семь|восемь|девять|сотни)$/i.test(a))return 5;
        if(joinsNext(a) || /^(?:при|для|из-под|между|после|перед|около|вместо|среди|если|чтобы|который|эта|эти|мой|свой|ваш|наш|my|his|her|its|our|your|their|this|these|those|not|no|before|after|when|if|because|through|about|were|are|can|should|will|could|don't|doesn't|without)$/i.test(a))return 9;
        if(/^(?:же|бы|ли|%|₽|кг|мл|км|см|рублей|рубля|тысяч|миллионов|тыс|млн|млрд)$/i.test(b))return 7;
        if(/^(?:потому что|так как|для того|несмотря на|как будто|даже если|всё равно|все равно|так же|as well|such as|how to|look[s]? like|feel[s]? like|set up|find out|sign up|get started|sales team|y combinator)$/i.test(a+" "+b))return 9;
        if(/^(?:\d[\d.,]*|[$€₽]\d+|миллион|миллиона|тысячи|first|second|third|last|new|next|same|every|each|more|most|very|really|too|идеально|очень|немного|почти|более|самый|самая|самое|самые|два|две|три|четыре|пять|один|одна)$/i.test(a))return 5;
        if(/(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ых|их|ую|юю|ыми|ими|ный|ную|ным|ном|ной|ские|ских)$/i.test(a) &&
            !/^(?:вместе|сегодня|далее|вообще|более|который|такой)$/i.test(a))return 4;
        // A modifier and the following noun usually form one reading unit.
        if(/^[a-z]{2,}(?:ing|ized|ful|ive|able|ous|ical|less)$/.test(a) &&
            !/^(?:to|for|from|in|of|a|the|your|it|them|without|is|and|or)$/.test(b))return 3;
        if(/^(?:и|а|но|чтобы|когда|если|который|которая|которые|and|but|when|before|after|because|while|without|if|until|who|where|under|above|over|при|без|пока)$/.test(b))return -.75;
        if(/^(?:until|who|under|above|over|own|clear|too|пока|добавьте|добавить)$/.test(a))return 3;
        if(/^(?:what|how|where|why|кто|как|что)$/.test(a) && next)return 2;
        if(/^(?:is|was|means|это)$/.test(b))return -.5;
        if(/^(?:is|was|means|можно|нужно|надо|может|будет|будут)$/.test(a))return 2.5;
        if(/^не$/i.test(prev || "") && /^(?:всегда|обязательно|только)$/.test(a))return .2;
        return /^(?:уже|ещ[её]|всегда|только|просто|именно|одно)$/.test(a) ? 1.6 : 0;
    }
    function linePlanner(words,limit,lines,measure) {
        // Cache each physical line once. Search at most 22 timed words per cue.
        var widths=[],ties=words.map(function(w,i){
            return phraseCost(w.spoken || w.text,words[i+1]?.text,words[i-1]?.text,words[i+2]?.text);
        });
        function line(i,j){
            var row=widths[i] || (widths[i]=[]);
            if(!row[j-i]){
                var s=(i===j?"":line(i,j-1).text+(closing.test(words[j].text)?"":" "))+words[j].text;
                row[j-i]={text:s,width:measure(s)};
            }
            return row[j-i];
        }
        function layouts(i,end){
            var layer=[{at:i,cost:0,text:""}],best=[];
            for(var n=0;n<lines && layer.length;n++){
                var further=[];
                layer.forEach(function(part){
                    var k=part.at;
                    for(var j=k;j<end;j++){
                        var l=line(k,j);
                        if(j>k && l.width>limit)break;
                        var cost=part.cost+(n ? .32+ties[k-1]*.45 : 0);
                        var text=(n ? part.text+"\n" : "")+l.text;
                        var slack=Math.max(0,1-l.width/limit);
                        var score=cost+(n ? slack*slack*.85+(j===k && slack>.53 ? 1.45 : 0) : 0);
                        if(!best[j-i] || best[j-i].score>score)best[j-i]={score:score,text:text};
                        var carry=cost+slack*slack*.85+(j===k && slack>.53 ? 1.2 : 0);
                        if(!further[j-i] || further[j-i].cost>carry)further[j-i]={at:j+1,cost:carry,text:text};
                    }
                });
                layer=further;
            }
            return best;
        }
        return {layouts:layouts,ties:ties};
    }
    function defaultColumnMeasure(line) {
            return Array.from(line).reduce(function(width,ch){
                return width+(/[\silI.,!:'’]/.test(ch) ? 1.15 : /[ЖШЩМЮФW]/i.test(ch) ? 4.1 : 2.9);
            },0);
    }
    function allaLines(text, limit, measure) {
        limit=limit || referenceStyles.alla.ColumnWidth;
        measure=measure || defaultColumnMeasure;
        var words=[], units=[], rows=[], match;
        var token=/\S+/g;
        while((match=token.exec(text))) {
            var prev=words[words.length-1], word=match[0];
            if(prev && (/^[–—]$/.test(word) || closing.test(word))) prev.text+=(closing.test(word) ? "" : " ")+word;
            else words.push({text:word,start:match.index});
        }
        for(var i=0;i<words.length;i++) {
            var unit={text:words[i].text,start:words[i].start};
            while(i+1<words.length && (joinsNext(words[i].text) || /^потому$/i.test(words[i].text) && /^что$/i.test(words[i+1].text))) {
                unit.text+=" "+words[++i].text;
                if(/^потому что$/i.test(unit.text)) break;
            }
            units.push(unit);
        }
        var row=null;
        units.forEach(function(unit) {
            var combined=row && row.text+" "+unit.text;
            if(row && (sentenceEnd(row.text) || measure(combined)>limit ||
                    clauseEnd.test(row.text) && measure(row.text)>=limit*.65)) {
                rows.push(row);row=null;
            }
            if(row) row.text=combined;
            else row={text:unit.text,start:unit.start};
        });
        if(row) rows.push(row);
        return rows;
    }
    function allaText(text, limit, measure) {
        return allaLines(text,limit,measure).map(function(row){return row.text;}).join("\n");
    }
    function remapSpans(text, layout, spans) {
        var offsets=[], cursor=0;
        for(var i=0;i<text.length;i++) {
            if(/\s/.test(text[i])) continue;
            while(cursor<layout.length && /\s/.test(layout[cursor])) cursor++;
            if(text[i]!==layout[cursor]) return [];
            offsets[i]=cursor++;
        }
        return spans.map(function(span){
            var start=span[2], end=span[3]-1;
            while(start<=end && offsets[start]===undefined) start++;
            while(end>=start && offsets[end]===undefined) end--;
            return start<=end ? [span[0],span[1],offsets[start],offsets[end]+1] : null;
        }).filter(Boolean);
    }
    var accentFiller=new Set(("а без бы был была были было быть в вам вас ведь визуально вместе во вот все всё всегда вы где да даже для до его ее её если есть еще ещё же за здесь и из или им их к как когда конечно кто ли либо лишь мы на над надо нам наш не него нее ней нет ни но ну о об один она они он оно от отлично очень по под пока потом потому поэтому при про просто пусть раз с сам сама свои сегодня сейчас себе там так также такие такой тоже то только тут ты у уже хорошо часто чем что чтобы это этого этой эти этот я " +
        "and are as at be been but by can could did do does for from had has have here how i if in into is it its just many may more most much my no nor not now of on one or our out over really should so some than that the their them then there these they this those through to too up us very was we were what when where which who why will with would you your").split(/\s+/));
    function referenceAccents(text) {
        var tokens=[], match, words=/[\p{L}\p{N}]+(?:[-‑][\p{L}\p{N}]+)*/gu;
        while((match=words.exec(text))) {
            var word=match[0].toLowerCase(), content=!accentFiller.has(word) && word.length>2;
            var adjective=/(?:ого|его|ному|ной|ный|ная|ное|ные|ический|ский|овый|евый|ий|ая|ые|ыми)$/u.test(word);
            var generic=/^(?:добав|остав|явля|получа|мож|нуж|дела|выгляд|использ|подход|работа|начина|сдела|дава|(?:appear|becom|look|mak|need|seem|use|want)\w*)/u.test(word);
            var details=/^(?:индиго|бургунд|горчич|оливков|шалфейн|бордов|бежев|красн|зел[её]н|голуб|сини|камн|камен|мрамор|плинтус|никел|фрамуг|трещин|стандартн|пространств|древес|ламини|пластик|размер|высот|глубин)/u.test(word);
            var score=/\d/.test(word) ? 10 : !content ? 0 : 3+Math.min(word.length,10)*.18+(details ? 3 : 0)
                +(/(?:ость|ение|ание|ция|мент|тура|ство)$/.test(word) ? 1.2 : 0)-(generic ? 3 : 0);
            tokens.push({start:match.index,end:words.lastIndex,score:score,adjective:adjective,word:word});
        }
        var best=tokens.reduce(function(a,b){return !a || b.score>=a.score ? b : a;},null);
        if(!best || best.score<2) return [];
        var index=tokens.indexOf(best), left=tokens[index-1], right=tokens[index+1];
        if(/\d/.test(best.word) && right && /^(?:(?:мм|см|м|г|кг|мл|л|сек)$|сантиметр|миллиметр|метр|секунд|минут|градус|процент|тысяч|миллион|рубл|dollar|centimeter|meter|second|minute|percent)/u.test(right.word) &&
                /^\s+$/.test(text.slice(best.end,right.start))) return [[best.start,right.end]];
        if(left && left.adjective && !best.adjective && left.score>=3.7 && /^\s+$/.test(text.slice(left.end,best.start)))
            return [[left.start,best.end]];
        if(right && best.adjective && !right.adjective && right.score>=4 && /^\s+$/.test(text.slice(best.end,right.start)))
            return [[best.start,right.end]];
        var other=tokens.filter(function(token){return token!==best && token.word!==best.word && token.score>=Math.max(4.3,best.score*.76);})
            .sort(function(a,b){return b.score-a.score || a.start-b.start;})[0];
        return (other ? [best,other] : [best]).sort(function(a,b){return a.start-b.start;}).map(function(token){return [token.start,token.end];});
    }
    function referenceSize(size,width,height) { return Number(size)*Math.min(width/1080,height/1920); }
    function allaFonts(font, accentFont, size) {
        return [(accentFont ? "" : "italic ")+size+"px "+font,
            (accentFont ? "" : "bold ")+(size*allaAccentScale)+"px "+(accentFont || font)];
    }
    function allaMeasure(ctx,size,width,font,accentFont) {
        var faces=allaFonts(font,accentFont,size);
        var cache=new Map();
        return function(text) {
            if(cache.has(text)) return cache.get(text);
            var accents=referenceAccents(text), total=0, offset=0;
            Array.from(text).forEach(function(ch){
                var strong=accents.some(function(range){return offset>=range[0] && offset<range[1];});
                ctx.font=faces[Number(strong)];
                total+=ctx.measureText(strong ? ch.toUpperCase() : ch).width;
                offset+=ch.length;
            });
            var measured=100*total/width;
            cache.set(text,measured);
            return measured;
        };
    }
    function drawReference(ctx, text, style, frame, frames, fd, area, font, accentFont, spans) {
        var leftAligned=style.Animation==="alla", size=referenceSize(style.Size,area.compWidth,area.compHeight)*area.scale;
        var lines=text.split("\n"), accents=leftAligned ? referenceAccents(text) : [];
        var faces=leftAligned ? allaFonts(font,accentFont,size) : [size+"px "+font];
        var timed=leftAligned && spans && spans.length;
        var glyphs=[], offset=0, widest=0;
        lines.forEach(function(line,row){
            var x=0, start=glyphs.length;
            Array.from(line).forEach(function(ch){
                var strong=accents.some(function(range){return offset>=range[0] && offset<range[1];});
                var glyph=strong ? ch.toUpperCase() : ch;
                var face=faces[Number(strong)];
                ctx.font=face;
                var advance=ctx.measureText(glyph).width;
                glyphs.push({ch:glyph,x:x,row:row,font:face,accent:strong,offset:offset});
                offset+=ch.length; x+=advance;
            });
            for(var i=start;i<glyphs.length;i++) glyphs[i].lineWidth=x;
            offset++; widest=Math.max(widest,x);
        });
        var elapsed=frame*fd, duration=frames*fd;
        var span=Math.max(0,(frames-1)*fd), lastFade=timed ? 0 : Math.min(leftAligned ? .10 : .18,span*.28);
        var reveal=Math.min(leftAligned ? Math.max(.26,Math.min(2.10,glyphs.length*.032)) : .31,span-lastFade);
        var soft=Math.min(leftAligned ? .12 : .09,reveal);
        var opacity=lastFade>0 ? Math.min(1,Math.max(0,(duration-elapsed)/lastFade)) : 1;
        var shrink=Math.min(1,area.w*(leftAligned ? (style.ColumnWidth || referenceStyles.alla.ColumnWidth)/100 : .88)/Math.max(1,widest));
        ctx.save();ctx.translate(area.x+area.w*(leftAligned ? .091 : .5),area.y+area.h*Number(style.Y)/100);
        ctx.scale(shrink,shrink);ctx.textBaseline=leftAligned ? "alphabetic" : "middle";
        if(style.Box){ctx.globalAlpha=opacity;ctx.fillStyle=style.Background;
            ctx.fillRect((leftAligned ? 0 : -widest/2)-size*.22,(leftAligned ? 0 : -lines.length*size*.575)-size*.15,
                widest+size*.44,lines.length*size*(leftAligned ? allaLeading : 1.15)+size*.30);}
        var word=0;
        glyphs.forEach(function(item,i){
            var delay=(reveal-soft)*i/Math.max(1,glyphs.length-1);
            var p=soft>0 ? Math.min(1,Math.max(0,(elapsed-delay)/soft)) : 1;
            if(timed) {
                while(word+1<spans.length && item.offset>=spans[word][3]) word++;
                delay=spans[word][0];
                if(elapsed+1e-6<delay) return;
                var ramp=Math.min(.12,span-delay);
                var t=ramp>1e-6 ? Math.max(0,Math.min(1,(elapsed-delay)/ramp)) : 1;
                p=.12+.88*t*t*(3-2*t);
            } else p=p*(2-p);
            if(p<=0 || /^\s$/.test(item.ch)) return;
            var x=item.x-(leftAligned ? 0 : item.lineWidth/2);
            var y=leftAligned ? size*(.76+item.row*allaLeading) : (item.row-(lines.length-1)/2)*size*1.15;
            ctx.save();ctx.translate(x,y+(1-p)*size*(timed ? .055 : leftAligned ? .13 : .12));
            var amount=timed ? .94+.06*p : .78+.22*p;
            ctx.scale(amount,amount);ctx.font=item.font;ctx.globalAlpha=opacity*p;
            if(style.Shadow){ctx.shadowColor=leftAligned ? "rgba(32,26,18,.62)" : "rgba(18,16,15,.68)";
                ctx.shadowBlur=size*(leftAligned ? .31 : .26);ctx.shadowOffsetY=size*.075;}
            ctx.fillStyle=item.accent ? style.Accent : style.Fill;
            if(+style.Outline){ctx.strokeStyle=style.Stroke;ctx.lineWidth=+style.Outline*area.scale;ctx.strokeText(item.ch,0,0);}
            ctx.fillText(item.ch,0,0);ctx.restore();
        });
        ctx.restore();
    }
    function error(message) { throw new Error(message); }
    function timestamp(raw) {
        var match = /^(?:(\d+):)?(\d{2}):([0-5]\d)[.,](\d{3})$/.exec(raw);
        if (!match || (match[1] && Number(match[2]) > 59)) error("Некорректный таймкод: " + raw);
        return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
    }
    function csvRows(text) {
        var rows = [], row = [], field = "", quoted = false, closed = false;
        for (var i = 0; i <= text.length; i++) {
            var c = text[i];
            if (quoted) {
                if (c === undefined) error("Незакрытые кавычки в CSV.");
                if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
                else if (c === '"') { quoted = false; closed = true; }
                else field += c;
            } else if (c === ',' || c === '\n' || c === undefined) {
                row.push(field); field = ""; closed = false;
                if (c !== ',') { rows.push(row); row = []; }
            } else if (c === '"' && !field && !closed) quoted = true;
            else if (closed || c === '"') error("Некорректное поле CSV.");
            else field += c;
        }
        return rows;
    }
    function parseFile(name, contents) {
        var text = contents.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
        var rows = [], kind = name.toLowerCase().split(".").pop();
        if (kind === "csv") {
            var csv = csvRows(text);
            if (csv.shift().map(function (s) { return s.trim().toLowerCase(); }).join(",") !== "start,end,text")
                error("CSV должен начинаться со start,end,text. Время указывается в секундах.");
            csv.forEach(function (r) {
                if (r.length !== 3 || !/^\d+(\.\d+)?$/.test(r[0]) || !/^\d+(\.\d+)?$/.test(r[1]))
                    error("Проверьте формат CSV: начало в секундах, конец в секундах, текст.");
                rows.push({start:Number(r[0]), end:Number(r[1]), text:r[2].trim()});
            });
        } else {
            if (kind !== "srt" && kind !== "vtt") error("Выберите SRT, VTT или CSV.");
            var blocks = text.split(/\n[ \t]*\n/);
            if (kind === "vtt") {
                var header = blocks.shift() || "";
                if (!/^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/.test(header) || /X-TIMESTAMP-MAP|-->/.test(header))
                    error("Нужен WEBVTT с локальными таймкодами и пустой строкой после заголовка.");
            }
            blocks.forEach(function (block) {
                if (kind === "vtt" && /^NOTE(?:\s|$)/.test(block)) return;
                var lines = block.split("\n");
                if (lines[0].indexOf("-->") < 0) {
                    if (kind === "srt" && !/^\d+$/.test(lines[0])) error("Некорректный номер реплики SRT.");
                    lines.shift();
                }
                var timing = /^(\S+)\s+-->\s+(\S+)(?:[ \t].*)?$/.exec(lines.shift() || "");
                if (!timing) error("Не найдена строка времени субтитра.");
                rows.push({start:timestamp(timing[1]), end:timestamp(timing[2]), text:lines.join("\n").replace(/<\/?(?:b|i|u)>/gi,"").trim()});
            });
        }
        if (!rows.length || rows.length > 10000) error("В файле должно быть от 1 до 10 000 реплик.");
        rows.forEach(function (r, i) {
            if (!r.text || r.text.length > 4000 || !Number.isFinite(r.end) || r.start >= r.end || (i && r.start < rows[i-1].end))
                error("Проверьте текст, порядок и пересечение реплики " + (i + 1) + ".");
        });
        return rows;
    }
    function glossary(value) {
        return value.split(/\r?\n/).filter(function (s) { return s.trim(); }).map(function (s) {
            var parts = s.split("=>").map(function (v) { return v.trim(); });
            if (parts.length !== 2 || !parts[0] || !parts[1]) error("Запишите каждую замену в виде слово => замена.");
            return {from:parts[0].split(/\s+/), to:parts[1]};
        }).sort(function (a,b) { return b.from.length - a.from.length; });
    }
    function displayWords(tokens, rules, clean) {
        var result = [];
        for (var i = 0; i < tokens.length; i++) {
            var first = tokens[i], last = first, text = first.text;
            var rule = rules.find(function (r) {
                return r.from.every(function (s,k) { return tokens[i+k] && tokens[i+k].text.toLowerCase() === s.toLowerCase(); });
            });
            if (rule) { i += rule.from.length - 1; last = tokens[i]; text = rule.to; }
            // Hide punctuation only after retaining it for grammatical boundaries.
            var spoken=text;
            if (clean) text = text.replace(/[.,!?;:…«»“”"]/g, "");
            if (text) result.push({text:text, spoken:spoken, first:first.first, last:last.last, start:first.start, end:last.end});
        }
        return result;
    }
    function makeDocument(source, comp, options) {
        var fps = 1 / comp.frameDuration, duration = comp.durationSeconds, cues = [], warnings = [];
        if (!Number.isFinite(fps) || fps <= 0 || !Number.isFinite(duration) || duration <= 0) error("Некорректное время композиции.");
        var limit = options.width, lines = options.lines, mode = options.mode, alla=options.alla===true;
        if (!Number.isInteger(limit) || limit < (alla ? 25 : 4) || limit > (alla ? 75 : 100) || ![1,2,3].includes(lines))
            error("Проверьте ширину и количество строк.");
        var from=options.clip ? options.clip.start : 0, to=options.clip ? options.clip.end : duration;
        if(options.work) {
            from=Math.max(from,comp.workAreaStart);
            to=Math.min(to,comp.workAreaStart+comp.workAreaDuration);
        }
        var minFrame=Math.max(0,Math.ceil(from*fps-1e-6));
        var maxFrame=Math.min(Math.round(duration*fps),Math.ceil(to*fps-1e-6));
        var rules = glossary(options.glossary || "");
        var extraFileCue=Array.isArray(source) ? source.length : 0;
        function pushCue(id,text,a,b,spans) {
            a=Math.max(minFrame,a); b=Math.min(maxFrame,b);
            if(b<=a) return;
            if (!alla && mode==="phrase" && text.split("\n").some(function(row){
                return row.length>limit && /\s/.test(row.trim());
            })) error("Текст не помещается в выбранную ширину. Увеличьте ширину или разделите реплику: "+text);
            var prev=cues[cues.length-1];
            if(prev && prev.b>a) error("Реплики пересекаются: "+text);
            if(prev && options.hold && a-prev.b<=Math.round(.35*fps)) prev.b=a;
            cues.push({id:id,text:text,a:a,b:b,spans:spans || []});
        }
        function add(id, text, start, end, spans) {
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start ||
                    (end>duration+.001 && !(options.clip && Array.isArray(source))))
                error("Границы реплики " + id + " выходят за пределы композиции.");
            var a=Math.round(start*fps), b=Math.round(end*fps);
            if(end*fps<=minFrame || start*fps>=maxFrame) return;
            if(b<=a) { warnings.push("Короче кадра: "+text);return; }
            if(alla) {
                var rows=allaLines(text,limit,options.measure), pages=[], cursor=0;
                if(!rows.length) return;
                while(cursor<rows.length) {
                    var cut=Math.min(rows.length,cursor+lines);
                    var sentence=rows.slice(cursor,cut).findIndex(function(row,index){
                        return cursor+index+1<rows.length && sentenceEnd(row.text);
                    });
                    if(sentence>=0) cut=cursor+sentence+1;
                    else if(cut<rows.length && cut-cursor===3 && !clauseEnd.test(rows[cut-1].text) && clauseEnd.test(rows[cut-2].text))
                        cut--;
                    pages.push(rows.slice(cursor,cut));cursor=cut;
                }
                if(b-a<pages.length) error("В реплике "+id+" слишком мало кадров для разбивки Аллы.");
                var startFrame=a;
                pages.forEach(function(page,i){
                    var following=pages[i+1], endFrame=b;
                    if(following) {
                        var offset=following[0].start;
                        var word=spans && spans.find(function(span){return span[3]>offset;});
                        var proportional=a+(b-a)*offset/text.length;
                        var boundary=Math.round(word ? word[0]*fps : proportional);
                        endFrame=Math.min(b-(pages.length-1-i),Math.max(startFrame+1,boundary));
                    }
                    pushCue(i===0 ? id : "f"+extraFileCue++,page.map(function(row){return row.text;}).join("\n"),startFrame,endFrame);
                    startFrame=endFrame;
                });
                return;
            }
            pushCue(id,text,a,b,spans);
        }
        function wrap(text, maxLines) {
            var parts=text.trim().split(/\s+/).map(function(text){return {text:text};});
            if(parts.length>1 && parts.length<=60){
                var fit=linePlanner(parts,limit,maxLines||lines,function(s){return s.length;}).layouts(0,parts.length)[parts.length-1];
                if(fit)return fit.text;
            }
            var out = [""];
            text.split(/\s+/).forEach(function (w) {
                var k = out.length - 1;
                if (out[k] && out[k].length + w.length + 1 > limit && out.length < (maxLines || lines)) out.push(w);
                else out[k] += (out[k] ? " " : "") + w;
            });
            return out.join("\n");
        }
        // An incomplete phrase has real phrase bounds, but only some usable
        // internal cuts. Never assign an estimated time to a missing word.
        function partialPhrase(words,p) {
            if (!words.length) return;
            var planner=linePlanner(words,limit,lines,function(s){return s.length;});
            var n=words.length, cuts=[], frames=words.map(function(w,i){
                return i===0 ? Math.round(p.start*fps) : Number.isFinite(w.start) ? Math.round(w.start*fps) : null;
            });
            frames[n]=Math.round(p.end*fps);
            cuts[n]={pages:0};
            for(var i=n-1;i>=0;i--) {
                if(frames[i]===null || frames[i]<frames[0] || frames[i]>=frames[n]) continue;
                var layouts=planner.layouts(i,Math.min(n,i+limit*lines));
                for(var j=layouts.length-1;j>=0;j--) {
                    var next=i+j+1, layout=layouts[j];
                    if(!layout || !cuts[next] || frames[next]<=frames[i] ||
                        layout.text.split("\n").some(function(row){return row.length>limit && /\s/.test(row.trim());})) continue;
                    if(!cuts[i] || cuts[next].pages+1<cuts[i].pages)
                        cuts[i]={next:next,text:layout.text,pages:cuts[next].pages+1};
                }
            }
            if(!cuts[0]) error("Проверьте время фразы или увеличьте ширину субтитров. Нет надёжной границы для разбивки: "+p.text);
            for(var at=0;at<n;at=cuts[at].next) {
                var cut=cuts[at];
                add("w"+words[at].first+"-"+words[cut.next-1].last,cut.text,
                    at===0 ? p.start : words[at].start,cut.next===n ? p.end : words[cut.next].start);
            }
        }
        var pending=[];
        function flushTimed() {
            if(!pending.length) return;
            var total=pending.length, costs=[], cuts=[];
            var planner=linePlanner(pending,limit,lines,alla ? options.measure || defaultColumnMeasure : function(s){return s.length;});
            costs[total]=0;
            for(var i=total-1;i>=0;i--) {
                var best=Infinity, choices=planner.layouts(i,Math.min(i+22,total));
                for(var j=i;j<Math.min(total,i+22);j++) {
                    var word=pending[j], after=pending[j+1], seconds=word.end-pending[i].start;
                    if(j>i && seconds>3.25) break;
                    if(!choices[j-i])break;
                    var layout=choices[j-i].text;
                    var score=1.7+Math.max(0,.95-seconds)*1.9+Math.max(0,seconds-2.55)*.65+
                        planner.ties[j]+choices[j-i].score+costs[j+1];
                    if(after)score-=Math.min(.65,Math.max(0,after.start-word.end)*2);
                    if(j===i && total>1 && seconds<.55)score+=1;
                    if(score<best) {best=score;cuts[i]={last:j,layout:layout};}
                }
                costs[i]=best;
            }
            for(var start=0;start<total;) {
                var cut=cuts[start], first=pending[start], last=pending[cut.last], next=pending[cut.last+1];
                var end=next && next.start>first.start && next.start-last.end<=.14 ? next.start : last.end;
                var raw="", spans=[];
                for(var k=start;k<=cut.last;k++) {
                    if(raw) raw+=" ";
                    var token=pending[k], at=raw.length;
                    raw+=token.text;
                    spans.push([token.start,token.end,at,raw.length]);
                }
                pushCue("w"+first.first+"-"+last.last,cut.layout,Math.round(first.start*fps),
                    Math.round(end*fps),alla || mode==="active" || mode==="split" ? remapSpans(raw,cut.layout,spans) : []);
                start=cut.last+1;
            }
            pending=[];
        }
        if (Array.isArray(source)) {
            if (mode !== "phrase") error("В файле есть время реплик. Для режима по словам используйте синхронизацию речи.");
            source.forEach(function (row, i) {
                var paragraphs=options.flatten ? [row.text] : row.text.split("\n");
                if (!alla && paragraphs.length>lines) error("В реплике "+(i+1)+" больше строк, чем выбрано. Увеличьте число строк или включите объединение переносов файла.");
                var available=lines-paragraphs.length;
                var value=paragraphs.map(function(line) {
                    var tokens=line.trim().split(/\s+/).map(function(text){return {text:text};});
                    var content=displayWords(tokens,rules,options.clean).map(function(t){return t.text;}).join(" ");
                    var wrapped=alla ? content : wrap(content,available+1);
                    available-=wrapped.split("\n").length-1;
                    return wrapped;
                }).join("\n");
                if (value.trim()) add("f"+i, value, row.start, row.end);
            });
        } else {
            var words = source.words, offset = 0, used = 0, lastStart = -1;
            var mapped = words.map(function (w,i) {
                var at = source.sourceText.indexOf(w.text, offset);
                if (!w.text || at < 0) error("Слова синхронизации расходятся с исходным текстом. Повторите синхронизацию.");
                if (!(w.start === null && w.end === null)) {
                    if (!Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start < lastStart ||
                            w.start < 0 || w.end <= w.start || w.end > duration + 0.001)
                        error("Проверьте интервал слова «" + w.text + "».");
                    lastStart = w.start;
                    if (Number.isFinite(w.alignmentScore) && w.alignmentScore < 0.5 &&
                            w.end*fps>minFrame && w.start*fps<maxFrame)
                        warnings.push(w.start.toFixed(2)+" с · «"+w.text+"» — слабое совпадение со звуком");
                }
                offset = at + w.text.length;
                return {text:w.text, offset:at, after:offset, first:i, last:i, start:w.start, end:w.end};
            });
            // Include standalone punctuation and symbols from the exact transcript.
            mapped.forEach(function (w,i) {
                w.text = source.sourceText.slice(i ? w.offset : 0, mapped[i+1] ? mapped[i+1].offset : source.sourceText.length).trim();
            });
            source.phrases.forEach(function (p) {
                var lo = p.wordStartIndex, hi = p.wordEndIndex;
                if (lo === undefined && hi === undefined && mapped[used]) {
                    // Older exports may have phrase text without explicit word indices.
                    var startAt=source.sourceText.indexOf(p.text,mapped[used].offset);
                    if (startAt===mapped[used].offset) {
                        lo=used; hi=lo;
                        while (mapped[hi] && mapped[hi].after<=startAt+p.text.length) hi++;
                    }
                }
                if (lo !== used || !Number.isInteger(hi) || hi <= lo || hi > mapped.length)
                    error("У фразы нет корректного диапазона слов. Загрузите синхронизацию со словами.");
                used = hi;
                var tokens = mapped.slice(lo,hi);
                var untimed = tokens.filter(function (w) { return !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.end <= w.start; });
                var displayed=displayWords(tokens,rules,options.clean);
                if (untimed.length) {
                    flushTimed();
                    warnings.push("Без времени: " + untimed.map(function (w) { return w.text; }).join(" "));
                    if (mode !== "phrase" || !Number.isFinite(p.start) || !Number.isFinite(p.end))
                        error("Проверьте время фразы в разделе «Речь»: " + p.text);
                    if (!alla) { partialPhrase(displayed,p); return; }
                    var plain=displayed.map(function(t){return t.text;}).join(" ");
                    if(plain) add("w"+displayed[0].first+"-"+(hi-1), plain,
                        displayed[0].first<lo ? displayed[0].start : p.start,p.end);
                    return;
                }
                if(mode!=="word") {
                    displayed.forEach(function(w){
                        var prior=pending[pending.length-1];
                        if(prior && ((sentenceEnd(prior.spoken) && !enumerator(prior.spoken)) ||
                                w.start-prior.end>(phraseCost(prior.spoken,w.text)>=4 ? .65 : .42)))
                            flushTimed();
                        pending.push(w);
                    });
                    return;
                }
                displayed.forEach(function(w){
                    var start=w.first===lo && Number.isFinite(p.start) ? p.start : w.start;
                    var end=w.last===hi-1 && Number.isFinite(p.end) ? p.end : w.end;
                    add("w"+w.first+"-"+w.last,w.text,start,end,alla?[[w.start,w.end,0,w.text.length]]:[]);
                });
            });
            flushTimed();
            if (used !== words.length) error("Часть слов отсутствует во фразах синхронизации.");
        }
        if (!cues.length) error("В выбранном диапазоне нет субтитров.");
        return {cues:cues, warnings:warnings};
    }
    // A split phrase reveals individually editable AE word layers in fixed line positions.
    function layerCues(cues, mode, frameDuration) {
        if (mode !== "split") return cues;
        var result=[];
        cues.forEach(function(cue) {
            cue.spans.forEach(function(span,i) {
                var a=Math.max(cue.a,Math.round(span[0]/frameDuration));
                if (a>=cue.b) return;
                result.push({id:"s"+cue.id.slice(1)+"-"+i, a:a, b:cue.b, text:cue.text.slice(span[2],span[3]),
                    spans:[], layoutText:cue.text, offset:span[2]});
            });
        });
        return result;
    }
    var api = {makeDocument:makeDocument, parseFile:parseFile, layerCues:layerCues,
        referenceStyle:referenceStyle, referenceSize:referenceSize, drawReference:drawReference,
        allaText:allaText, allaMeasure:allaMeasure, allaAccentFont:allaAccentFont, referenceAccents:referenceAccents};
    if (typeof window !== "undefined") window.AIBrollCaptions = api;
    else if (typeof module !== "undefined") module.exports = api;
}());
