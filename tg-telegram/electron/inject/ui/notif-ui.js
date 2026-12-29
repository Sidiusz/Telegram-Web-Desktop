let cornerWrap;
let cornerWrapObserver;
function ensureCornerWrap(){
    if(!document.body)return;
    if(!cornerWrap){
        cornerWrap=document.getElementById('_cnw_')||document.createElement('div');
        cornerWrap.id='_cnw_';
        cornerWrap.className='_cnotif_wrap_';
    }
    // A modal dialog is above every page z-index and makes outside controls inert.
    const host=document.querySelector('#MediaViewer[open]')||document.body;
    if(cornerWrap.parentNode!==host)host.appendChild(cornerWrap);
    return cornerWrap;
}
function _makeNativeNotice(opts){
    opts=opts||{};const w=ensureCornerWrap();if(!w)return null;
    const shell=document.createElement('div');shell.className='Notification-container'+(opts.shellClass?' '+opts.shellClass:'');
    const el=document.createElement('div');el.className='Notification'+(opts.noticeClass?' '+opts.noticeClass:'');
    let av=null;
    if(opts.avatarUrl||opts.avatarText){
        av=document.createElement('div');av.className='_twd_notice_avatar_';
        if(opts.avatarUrl){const img=document.createElement('img');img.src=opts.avatarUrl;img.onerror=function(){this.remove();av.textContent=opts.avatarText||'?';};av.appendChild(img);}else av.textContent=opts.avatarText||'?';
        el.appendChild(av);
    }else if(opts.iconClass){
        av=document.createElement('div');av.className='_twd_notice_iconhost_';
        const i=document.createElement('i');i.className='icon '+(String(opts.iconClass).startsWith('icon-')?opts.iconClass:'icon-'+opts.iconClass)+' notification-icon';i.setAttribute('aria-hidden','true');av.appendChild(i);el.appendChild(av);
    }
    const body=document.createElement('div');body.className='content';
    let title=null;if(opts.title){title=document.createElement('div');title.className='notification-title';title.textContent=opts.title;body.appendChild(title);}
    const text=document.createElement('div');text.className='_twd_notice_text_';text.textContent=opts.text||'';body.appendChild(text);el.appendChild(body);
    let close=null;if(opts.close!==false){
        close=typeof _genIconButton==='function'?_genIconButton('close','Close','tiny',false):document.createElement('button');
        if(!close.classList.contains('_twd_notice_close_'))close.classList.add('_twd_notice_close_');
        if(!close.querySelector('i.icon')){close.type='button';close.classList.add('Button','tiny','translucent','round');close.setAttribute('aria-label','Close');close.title='Close';close.innerHTML='<i class="icon icon-close" aria-hidden="true"></i>';}
        el.appendChild(close);
    }
    // The compositor can suspend a transition indefinitely at zero opacity
    // while the window is in the tray. Mount hidden-window cards fully shown.
    const animate=window.__twdVisualActive!==false&&!document.hidden;
    if(!animate)shell.classList.add('_in_');
    shell.appendChild(el);w.appendChild(shell);
    if(animate)requestAnimationFrame(()=>shell.classList.add('_in_'));
    if(!cornerWrapObserver){
        cornerWrapObserver=new MutationObserver(ensureCornerWrap);
        cornerWrapObserver.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['open']});
    }
    let closed=false;
    const dismiss=()=>{
        if(closed)return;
        closed=true;
        shell.classList.remove('_in_');shell.classList.add('_out_');
        setTimeout(()=>{
            shell.remove();
            if(w.childElementCount)return;
            cornerWrapObserver?.disconnect();
            cornerWrapObserver=null;
        },220);
    };
    if(close)close.addEventListener('click',e=>{e.stopPropagation();if(opts.onClose)opts.onClose(e,dismiss);else dismiss();});
    return {shell,el,av,body,title,text,close,dismiss};
}
function showNativeToast(msg,icon){
    const n=_makeNativeNotice({text:String(msg||''),iconClass:icon||'',close:false,shellClass:'_twd_toast_'});if(!n)return;
    setTimeout(n.dismiss,2000);return n;
}
function showCornerNotif(data){
    const titleText=(data&&data.title?String(data.title).trim():'')||'Telegram';
    const bodyText=(data&&data.body?String(data.body).trim():'')||T('new_message');
    const n=_makeNativeNotice({title:titleText,text:bodyText,avatarUrl:data&&data.icon||'',avatarText:(titleText||'?')[0].toUpperCase(),close:true});if(!n)return;
    const t=setTimeout(n.dismiss,5000);if(n.close)n.close.addEventListener('click',()=>clearTimeout(t),{once:true});
}

// ── Обновления ────────────────────────────────────────────────────────────
function _updPlainNotes(notes){
    var src=String(notes||'').replace(/\r/g,'');
    try{if(typeof _clSelectLanguage==='function')src=_clSelectLanguage(src);}catch(e){}
    var out=[],lastBlank=true;
    src.split('\n').forEach(function(line){
        var raw=String(line||'').trim();
        if(!raw){if(!lastBlank&&out.length){out.push('');lastBlank=true;}return;}
        if(/^<!--/.test(raw))return;
        if(/^\*\*?Full Changelog\*\*?\s*:/i.test(raw)||/^Full Changelog\s*:/i.test(raw))return;
        if(/^https:\/\/github\.com\/[^\s]+\/compare\//i.test(raw))return;
        var bullet=/^(?:[-+•]|\*(?!\*))\s+/.test(raw);
        raw=raw.replace(/^#{1,6}\s+/,'').replace(/^(?:[-+•]|\*(?!\*))\s+/,'');
        try{if(typeof _clPlainMarkdown==='function')raw=_clPlainMarkdown(raw);}catch(e){}
        raw=raw.replace(/\*\*([^*]+)\*\*/g,'$1').replace(/`([^`]+)`/g,'$1').trim();
        if(!raw)return;
        out.push((bullet?'• ':'')+raw);lastBlank=false;
    });
    while(out.length&&!out[out.length-1])out.pop();
    return out.join('\n').replace(/\n{3,}/g,'\n\n').trim();
}
async function showUpdateModal(data){
    const verLine=_escHtml(T('upd_avail'))+' <b>v'+_escHtml(data.version)+'</b>'+(data.current?' ('+_escHtml(T('upd_now'))+': v'+_escHtml(data.current)+')':'');
    const clBox='<div id="_upd_cl_" class="_upd_cl_ custom-scroll">'+_escHtml(T('loading'))+'</div>';
    const fname=data.filename||('Telegram Web Desktop Setup '+data.version+'.exe');
    showModal({
        title:T('upd_title'),
        msgHtml:verLine+'<br>'+clBox,
        okText:T('upd_download'),
        cancelText:T('upd_later'),
        extraBtn:{label:T('upd_skip'),danger:false},
        onOk:async()=>{showUpdateProgress(fname,data.version);},
        onExtra:async()=>{await INV('skip_version',{version:data.version});},
    });
    // Release body is Markdown and can contain bilingual blocks / GitHub's
    // generated "Full Changelog" link. Show only readable notes for the UI language.
    var inlineNotes=_updPlainNotes(data.notes);
    if(inlineNotes){
        const el=document.getElementById('_upd_cl_');if(el)el.textContent=inlineNotes;
    }else{
        try{
            const r=await INV('fetch_changelog');
            const el=document.getElementById('_upd_cl_');
            if(el)el.textContent=r.error?(T('error')+': '+r.error):(_updPlainNotes(r.text)||T('cl_empty'));
        }catch(e){const el=document.getElementById('_upd_cl_');if(el)el.textContent=T('load_error');}
    }
}
function showUpdateProgress(filename,version){
    const n=_makeNativeNotice({title:T('upd_dl')+' v'+version,text:T('upd_preparing'),iconClass:'icon-download',close:false});if(!n)return;
    const el=n.el,av=n.av,body=n.body,text=n.text,title=n.title;
    const bar=document.createElement('div');bar.className='_upd_bar_';
    const barInner=document.createElement('div');barInner.className='_upd_prog_';barInner.innerHTML='<span></span>';bar.appendChild(barInner);body.appendChild(bar);
    function fmtBytes(b){if(b<1048576)return (b/1024).toFixed(0)+'KB';return (b/1048576).toFixed(1)+'MB';}
    el._setProgress=function(r,t){text.textContent=fmtBytes(r)+(t?' / '+fmtBytes(t):'');const sp=barInner.querySelector('span');if(sp&&t)sp.style.width=Math.round(r/t*100)+'%';};
    el._setDone=function(err){
        if(err){title.textContent=T('error');text.textContent=err;if(av)av.innerHTML='<i class="icon icon-close notification-icon" style="color:var(--color-error,#e53935)"></i>';}
        else{title.textContent=T('upd_downloaded');text.textContent=T('upd_installing');if(av)av.innerHTML='<i class="icon icon-check notification-icon" style="color:var(--color-success,#00c73e)"></i>';}
        setTimeout(n.dismiss,3000);
    };
    window._updEl=el;INV('download_update',{}).catch(()=>{});
}
function setupUpdateListeners(){
    if(!window.tgBridge)return;
    if(window.tgBridge.onUpdateAvailable)window.tgBridge.onUpdateAvailable(function(data){showUpdateModal(data);});
    if(window.tgBridge.onUpdateProgress)window.tgBridge.onUpdateProgress(function(data){if(window._updEl&&window._updEl._setProgress)window._updEl._setProgress(data.received,data.total);});
    if(window.tgBridge.onUpdateDone)window.tgBridge.onUpdateDone(function(data){if(window._updEl&&window._updEl._setDone)window._updEl._setDone(data.error||null);});
}
setupUpdateListeners();

// ── Индикатор загрузки (любой) ──────────────────────────────────────────────
// Угловая карточка на КАЖДУЮ загрузку: имя файла + прогресс-бар + статус. Питается
// download-event (start/progress/done) из downloads-registry.onEvent — туда же
// попадают и blob-сохранения из медиа-просмотрщика (save_blob шлёт start+done).
// Для blob это «мгновенно»: карточка вспыхивает и сразу показывает «Сохранено».
var _dlCards = {};
// #4: карточки, созданные капча-кликом по кнопке скачивания ДО того, как main
// пришлёт will-download (у видео TG сначала тянет по MTProto, will-download
// приходит поздно). Такой pending-карточкой «усыновляет» следующий start.
var _dlClaimable = [];
var _tmpDlId = 0;
function _dlRemoveCard(id){
    var c=_dlCards[id];if(!c)return;delete _dlCards[id];
    _dlClaimable=_dlClaimable.filter(function(x){return x.id!==id;});
    if(c.dismiss)c.dismiss();else if(c.shell)c.shell.remove();
}
// Peer id of the open chat (download cards and the download-click hook).
function _dlCurrentPeer(){
    var el=document.querySelector('#MiddleColumn .ChatInfo .Avatar[data-peer-id], .MiddleHeader .ChatInfo .Avatar[data-peer-id]');
    return el?el.getAttribute('data-peer-id'):'';
}
// Компакт-режим карточки, если её загрузка из другого чата (или чат неизвестен-фоновый).
function _dlApplyStyle(c){
    if(!c||!c.shell)return;
    var bg=c.peerId&&String(c.peerId)!==String(_dlCurrentPeer());
    c.shell.classList.toggle('dl_compact',!!bg);
}
// Пересчитать визуал всех карточек при смене чата.
function _dlReflow(){ for(var id in _dlCards) _dlApplyStyle(_dlCards[id]); }
window.__tgdlReflowCards=_dlReflow;

// #4: мгновенная карточка по клику на кнопку скачивания. Возвращает temp-id.
// origName/peerId — best-effort из кликнутого сообщения; peerId пуст → фоновая.
function startImmediateDownloadCard(origName, peerId){
    var id='__tmp'+(--_tmpDlId);
    _makeDlCard(id, origName, peerId, true);
    return id;
}
function _makeDlCard(id,origName,peerId,claimable){
    if(_dlCards[id])return _dlCards[id];
    var n=_makeNativeNotice({
        title:origName||T('dl_card_file'),text:T('dl_card_downloading'),iconClass:'icon-download',close:true,shellClass:'dl_card',
        onClose:function(){if(String(id).indexOf('__tmp')!==0)INV('cancel_download',{id:id}).catch(function(){});_dlRemoveCard(id);}
    });
    if(!n)return null;
    var bar=document.createElement('div');bar.className='_upd_bar_';
    var barInner=document.createElement('div');barInner.className='_upd_prog_';barInner.innerHTML='<span></span>';bar.appendChild(barInner);n.body.appendChild(bar);
    var c={el:n.el,shell:n.shell,av:n.av,title:n.title,text:n.text,span:barInner.querySelector('span'),timer:null,peerId:peerId||'',origName:origName||'',dismiss:n.dismiss};
    _dlCards[id]=c;_dlApplyStyle(c);
    if(claimable){_dlClaimable.push({id:id,ts:Date.now(),origName:origName||''});c.timer=setTimeout(function(){_dlRemoveCard(id);},60000);}
    return c;
}
// start пришёл из main — усыновляем самую свежую temp-карточку (по имени, иначе старейшую).
function _claimCard(realId, data){
    var idx=-1, now=Date.now();
    for(var i=0;i<_dlClaimable.length;i++){
        var e=_dlClaimable[i];
        if(now-e.ts>60000) continue;
        if((data.origName||data.filename) && e.origName && e.origName===(data.origName||data.filename)){ idx=i; break; }
        if(idx<0) idx=i;   // fallback: старейшая живая
    }
    if(idx<0) return null;
    var claim=_dlClaimable.splice(idx,1)[0];
    var c=_dlCards[claim.id]; if(!c) return null;
    delete _dlCards[claim.id];
    if(c.timer){ clearTimeout(c.timer); c.timer=null; }
    _dlCards[realId]=c;
    if(data.origName||data.filename) c.title.textContent=data.origName||data.filename;
    return c;
}
function showDownloadIndicator(data){
    if(!data||!data.id||!window.tgBridge) return;
    var id=data.id;
    if(data.type==='start'){
        if(_dlCards[id]) return;
        if(_claimCard(id, data)) return;   // усыновили мгновенную карточку — новую не плодим
        _makeDlCard(id, data.origName||data.filename, '', false);
    } else if(data.type==='progress'){
        var c=_dlCards[id]; if(!c) return;
        var r=data.received||0, t=data.total||0;
        c.text.textContent=_fmtBytes_dl(r)+(t?' / '+_fmtBytes_dl(t):'');
        if(c.span&&t) c.span.style.width=Math.round(r/t*100)+'%';
    } else if(data.type==='done'){
        if(!_dlCards[id]) _makeDlCard(id, data.origName||data.filename, '', false);
        var c2=_dlCards[id]; if(!c2) return;
        var ok=data.status==='completed';
        var cancelled=data.status==='cancelled';
        if(c2.timer) clearTimeout(c2.timer);
        if(ok){
            c2.text.textContent=T('dl_card_saved')+' · '+T('dl_card_open');
            if(c2.span) c2.span.style.width='100%';
            c2.av.innerHTML='<i class="icon icon-check" style="color:#4caf50;font-size:18px"></i>';
            c2.el.style.cursor='pointer'; c2.el.title=T('dl_card_open');
            c2.el.addEventListener('click',function(){ INV('open_download_file',{id:id}).catch(function(){}); });
        } else if(cancelled){
            c2.text.textContent=T('dl_st_cancelled');
            c2.av.innerHTML='<i class="icon icon-close" style="color:#7e8794;font-size:18px"></i>';
        } else {
            c2.text.textContent=T('dl_card_failed');
            c2.av.innerHTML='<i class="icon icon-close" style="color:#e53935;font-size:18px"></i>';
        }
        c2.timer=setTimeout(function(){ _dlRemoveCard(id); }, ok?4500:6000);
    }
}

// ── «Что нового» — один раз при первом запуске каждой версии ────────────────
async function showWhatsNewIfNeeded(){
    try{
        const info=await INV('get_app_info');
        const ver=String(info&&info.version||'').trim();
        if(!ver)return;
        const s=await INV('get_settings');
        if(s&&s.whatsnew_shown_version===ver)return;
        if(typeof openChangelogNative!=='function')return;
        openChangelogNative();
        try{await INV('save_settings',{settings:Object.assign({},s||{},{whatsnew_shown_version:ver})});}catch(e){}
    }catch(e){}
}

// «Список изменений» теперь рисуется нативной панелью (renderChangelogNative
// в native-panels.js). Старый renderCl удалён.
