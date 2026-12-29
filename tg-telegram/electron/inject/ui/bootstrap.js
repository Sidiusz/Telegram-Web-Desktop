function tryInject(){ensureCSS();ensureCornerWrap();}

// The tray keeps the app logo and draws its unread count on a PNG overlay.
var _trayBaseImg=null;
async function loadTrayBaseImage(){
    if(_trayBaseImg)return;
    var dataURL=await INV('get_tray_base').catch(()=>null);
    if(!dataURL)return;
    await new Promise(resolve=>{
        var im=new Image();
        im.onload=()=>{_trayBaseImg=im;resolve();};
        im.onerror=resolve;
        im.src=dataURL;
    });
}
function makeTrayPng(count,overlay=false){
    if(!overlay&&!_trayBaseImg)return null;
    try{
        var label=count>99?'99+':String(count);
        var S=64, c=document.createElement('canvas'); c.width=S; c.height=S;
        var x=c.getContext('2d');
        if(!overlay)x.drawImage(_trayBaseImg,0,0,S,S);
        // Бейдж: круг радиусом ~30% иконки, прижат к правому-нижнему углу.
        var r=overlay?30:Math.round(S*0.30), cx=overlay?32:S-r-1, cy=cx;
        x.beginPath(); x.arc(cx,cy,r+2,0,Math.PI*2); x.fillStyle='rgba(0,0,0,.55)'; x.fill();  // тонкая тёмная окантовка
        x.beginPath(); x.arc(cx,cy,r,0,Math.PI*2); x.fillStyle=overlay?'#168acd':'#6B6B6B'; x.fill();
        x.fillStyle='#fff'; x.textAlign='center'; x.textBaseline='middle';
        x.font='900 '+(overlay?(label.length>=3?25:38):(label.length>=3?16:24))+'px "Arial Black",Arial,sans-serif';
        x.fillText(label,cx,cy+1);
        return c.toDataURL('image/png');
    }catch(e){return null;}
}
// Runs synchronously when body exists: a throw here must not abort the rest of the UI script (notification receiver).
function waitBody(cb){const run=()=>{try{cb();}catch(e){console.error('[TWD-UI] startup step failed',e);}};if(document.body)run();else{const t=setInterval(()=>{if(document.body){clearInterval(t);run();}},50);}}

function installUnchangedEditNoticeFilter(){
    if(window.__twdUnchangedEditNoticeFilter)return;window.__twdUnchangedEditNoticeFilter=true;
    const selector='[role="alert"],[class*="Notification"],[class*="notification"],[class*="Toast"],[class*="toast"]';
    const removeNotice=(notice)=>{
        if(!notice?.isConnected)return;
        const text=String(notice.textContent||'').replace(/\s+/g,' ').trim();
        if(!text.includes('Сообщение не изменено')||!text.includes('Новое содержание совпадает с текущим'))return;
        notice.remove();
    };
    const observer=new MutationObserver(records=>{
        const notices=new Set();
        for(const record of records){
            const host=record.type==='characterData'?record.target.parentElement:record.target;
            const notice=host?.closest?.(selector);
            if(notice)notices.add(notice);
            for(const node of record.addedNodes){
                if(node.nodeType!==1||!node.isConnected)continue;
                if(node.matches(selector))notices.add(node);
                if(node.childElementCount)node.querySelectorAll(selector).forEach(el=>notices.add(el));
            }
        }
        for(const notice of notices){
            if(!notice.querySelector(selector))removeNotice(notice);
        }
    });
    observer.observe(document.body,{childList:true,subtree:true,characterData:true});
}
waitBody(installUnchangedEditNoticeFilter);

function installStartupThemeSync(){
    if(window.__twdStartupThemeSync)return;window.__twdStartupThemeSync=true;
    let last='';
    const sync=()=>{
        const root=document.documentElement;
        const theme=root.classList.contains('theme-dark')?'dark':(root.classList.contains('theme-light')?'light':'');
        if(!theme||theme===last)return;
        last=theme;
        INV('save_settings',{settings:{appearance_startup_theme:theme}}).catch(()=>{});
    };
    new MutationObserver(sync).observe(document.documentElement,{attributes:true,attributeFilter:['class']});
    sync();
}

function installVisualStateSync(){
    if(window.__twdVisualStateSync)return;window.__twdVisualStateSync=true;
    window.__twdVisualActive=true;
    const apply=(state)=>{
        const active=!!(state&&state.visible&&!state.minimized);
        if(window.__twdVisualActive===active)return;
        window.__twdVisualActive=active;
        window.dispatchEvent(new CustomEvent('__twd_window_state',{detail:{active}}));
    };
    try{ INV('get_window_state').then(apply).catch(()=>{}); }catch(_){}
    try{ if(window.tgBridge&&typeof window.tgBridge.onWindowStateChanged==='function')window.tgBridge.onWindowStateChanged(apply); }catch(_){}
}

function installProxyStallRecovery(){
    if(window.__twdProxyStallRecovery)return;window.__twdProxyStallRecovery=true;
    let waitingSince=0,lastKick=0;
    setInterval(async()=>{
        const status=document.querySelector('.MiddleHeader .info .status, .MiddleHeader .status');
        const text=(status&&status.textContent||'').trim();
        const waiting=/ожидание сети|waiting for network/i.test(text);
        if(!waiting||navigator.onLine===false){waitingSince=0;return;}
        const now=Date.now();if(!waitingSince){waitingSince=now;return;}
        if(now-waitingSince<12000||now-lastKick<60000)return;
        try{
            const ps=await INV('get_proxy_status');
            if(ps&&ps.active){lastKick=now;waitingSince=now;await INV('reconnect_proxy');}
        }catch(e){}
    },1000);
}

function installAtomicQrReveal(){
    if(document.getElementById('_twd_qr_atomic_css_')) return;
    const style=document.createElement('style'); style.id='_twd_qr_atomic_css_';
    style.textContent='#auth-qr-form .qr-inner._twd_qr_wait_{visibility:hidden!important;}';
    (document.head||document.documentElement).appendChild(style);
    let bound=null, boundObserver=null, seq=0;
    const bind=()=>{
        const inner=document.querySelector('#auth-qr-form .qr-inner');
        const qr=inner&&inner.querySelector('.qr-container');
        if(!inner||!qr||qr===bound) return;
        if(boundObserver){boundObserver.disconnect();boundObserver=null;}
        bound=qr; inner.classList.add('_twd_qr_wait_');
        const sync=()=>{
            const n=++seq, svg=qr.querySelector('svg');
            const ready=!!svg && svg.querySelectorAll('*').length>100;
            if(!ready){inner.classList.add('_twd_qr_wait_');return;}
            requestAnimationFrame(()=>requestAnimationFrame(()=>{
                if(n===seq && qr.querySelector('svg')?.querySelectorAll('*').length>100) inner.classList.remove('_twd_qr_wait_');
            }));
        };
        boundObserver=new MutationObserver(sync);boundObserver.observe(qr,{childList:true,subtree:true}); sync();
    };
    new MutationObserver(records=>{
        if(bound&&!bound.isConnected){boundObserver.disconnect();bound=null;seq++;}
        if(bound)return;
        for(const m of records)for(const n of m.addedNodes){
            if(n.nodeType===1&&(n.matches('.qr-container')||n.querySelector('.qr-container'))){bind();return;}
        }
    }).observe(document.documentElement,{childList:true,subtree:true}); bind();
}

// Older builds let the service worker cache a patched worker copy per launch; drop them.
try{
    if(window.caches)caches.open('tt-assets').then(function(c){return c.keys().then(function(keys){
        keys.forEach(function(k){if(/__twd_proxy_channel=/.test(k.url))c.delete(k);});
    });}).catch(function(){});
}catch(_){}

waitBody(()=>{
    installVisualStateSync();
    installAtomicQrReveal();
    installStartupThemeSync();
    installProxyStallRecovery();
    const checkWebVersion=()=>{
        const rt=window.__twdTelegramRuntime;
        if(!rt?.getGlobal?.()?.isAppUpdateAvailable)rt?.getActions?.()?.checkAppVersion?.();
    };
    setTimeout(checkWebVersion,30000);
    window.addEventListener('online',checkWebVersion);
    tryInject();
    new MutationObserver(tryInject).observe(document.body,{childList:true,subtree:false});
    
    // Reactively inject only when Telegram mounts menu/settings-related nodes.
    // A slow repair pass remains as a safety net, but normal chat mutations no longer
    // wake the settings injectors every 40ms or every 500ms.
    let _injT=null;
    const _injectionNodeRelevant=(node)=>{
        if(!node||node.nodeType!==1)return false;
        const sel='.bubble.menu-container,#Settings,.settings-main-scroll,.icon-saved-messages,.icon-settings-filled';
        try{return node.matches(sel)||!!node.querySelector(sel);}catch(_){return false;}
    };
    const _runUiInject=()=>{
        if(window.__twdVisualActive===false)return;
        captureWidgetTpl();injectMenu();injectSettingsRows();
    };
    const _stObs=new MutationObserver((mutations)=>{
        if(window.__twdVisualActive===false||_injT)return;
        let relevant=false;
        for(const m of mutations){
            // Our settings rows refresh textContent, which also emits childList.
            // Only newly mounted elements can supply a native widget template.
            for(const node of m.addedNodes){
                if(node.nodeType===1&&(_injectionNodeRelevant(node)||node.closest('#Settings'))){relevant=true;break;}
            }
            if(relevant)break;
        }
        if(!relevant)return;
        _injT=setTimeout(()=>{_injT=null;_runUiInject();},40);
    });
    const _startObs=()=>{ if(document.body) _stObs.observe(document.body,{childList:true,subtree:true}); else setTimeout(_startObs,80); };
    _startObs();
    setInterval(()=>{
        if(window.__twdVisualActive===false)return;
        if(document.querySelector('.bubble.menu-container .icon-saved-messages,#Settings .settings-main-scroll'))_runUiInject();
    },15000);
    window.addEventListener('__twd_window_state',(e)=>{if(e.detail&&e.detail.active){tryInject();_runUiInject();}});

    captureWidgetTpl();

    // «Что нового» — один раз на новую версию (ждём, пока UI прогрузится).
    setTimeout(()=>{ try{ showWhatsNewIfNeeded(); }catch(e){} },2500);
});

waitBody(function installUnreadBadge(){
    function unreadTotal(state){
        if(!state)return 0;
        const reactions=state.unreadReactionsCount??state.unreadReactions?.length??0;
        return (state.unreadCount||0)+reactions;
    }
    function nativeUnreadCount(g){
        if(!g||!g.chats||!g.chats.listIds||!g.chats.listIds.active||!g.messages||!g.messages.byChatId)return null;
        var now=Math.floor(Date.now()/1000);
        var active=g.chats.listIds.active, exc=g.chats.notifyExceptionById||{};
        var defs=(g.settings&&g.settings.notifyDefaults)||{}, byId=g.chats.byId||{}, count=0;
        for(var i=0;i<active.length;i++){
            var id=active[i], chat=byId[id], threads=g.messages.byChatId[id]?.threadsById;
            if(!threads)continue;
            var key=chat?.type==='chatTypePrivate'?'users':chat?.type==='chatTypeChannel'?'channels':'groups';
            var mutedUntil=exc[id]?.mutedUntil??defs[key]?.mutedUntil??0;
            if(chat?.isForum){
                // The tray aggregates unmuted topic unread counts so topic-level mute overrides
                // remain effective. This is intentionally separate from the parent dialog badge,
                // which uses threadsById[-1].readState and must not be overwritten by this sum.
                var topics=g.chats.topicsInfoById?.[id];
                // A newly active topic can have a read state before it is paged
                // into listedTopicIds. Count each known thread once.
                var topicIds=Object.keys(threads);
                for(var topicId of topicIds){
                    if(String(topicId)==='-1')continue;
                    if((topics?.topicsById?.[topicId]?.notifySettings?.mutedUntil??mutedUntil)>now)continue;
                    count+=unreadTotal(threads[topicId]?.readState);
                }
            }else if(mutedUntil<=now){
                count+=unreadTotal(threads['-1']?.readState);
            }
        }
        return count;
    }
    function domUnreadCount(){
        // Дедуп по peerId: при переключении папок TG держит в DOM несколько .chat-list
        // (Transition-слайды), один чат попадает в строку дважды → бейдж двоился.
        // Считаем каждый peerId один раз (max непрочитанных по его строкам).
        var byPid={}, count=0;
        document.querySelectorAll('.chat-list .ListItem.Chat').forEach(function(it){
            if(it.className.indexOf('chat-item-archive')>=0)return;
            if(it.querySelector('.icon-muted'))return;
            var max=0;
            it.querySelectorAll('.chat-badge-transition').forEach(function(b){
                var n=parseInt((b.textContent||'').replace(/[^0-9]/g,''),10);
                if(!isNaN(n)&&n>max)max=n;
            });
            if(max<=0)return;
            var av=it.querySelector('.Avatar[data-peer-id]');
            var pid=av?av.getAttribute('data-peer-id'):null;
            if(pid){ if(max>(byPid[pid]||0))byPid[pid]=max; }
            else count+=max;                             // без peerId — дедуп невозможен
        });
        for(var k in byPid)count+=byPid[k];              // сумма непрочитанных (раз на чат)
        return count;
    }
    let lastBadgeCount=-1, pendingChange=null, publishing=false, queued=false, timer, scheduled=false;
    function schedule(){
        if(publishing){queued=true;return;}
        if(scheduled)return;
        scheduled=true;
        // Hidden windows can defer timers for a minute. State commits already
        // run in the message pipeline, so consume their final snapshot directly.
        const run=()=>{scheduled=false;syncUnreadBadge();};
        if(window.__twdVisualActive===true&&!document.hidden)setTimeout(run,100);
        else queueMicrotask(run);
    }
    async function syncUnreadBadge(){
        if(publishing){queued=true;return;}
        var nat=nativeUnreadCount(tgRuntime.getGlobal()), fromState=(nat!==null);
        var count = fromState ? nat : domUnreadCount();
        if(count===lastBadgeCount){pendingChange=null;return;}
        // Стейт (getGlobal) точный → применяем сразу. DOM-фолбэк мерцает при
        // перерисовке чат-листа (иконки .icon-muted на кадр пропадают → мьюченные
        // чаты влетают в счёт → всплеск 99+). Любое изменение подтверждаем одним
        // повтором: разовый кадр-выброс не доживает до второго тика и не показывается.
        if(!fromState&&lastBadgeCount>=0&&pendingChange!==count){pendingChange=count;setTimeout(schedule,350);return;}
        publishing=true;
        try{
            if(count>0)await loadTrayBaseImage();
            var result=await INV('set_notifications_count',{count,dataURL:count>0?makeTrayPng(count):null,overlay:count>0?makeTrayPng(count,true):null});
            if(result?.ok){lastBadgeCount=count;pendingChange=null;}
        }catch(_){}finally{
            publishing=false;
            if(queued){queued=false;schedule();}
            else if(count!==lastBadgeCount&&!timer)timer=setTimeout(()=>{timer=null;syncUnreadBadge();},2000);
        }
    }
    window.__twdUnreadChanged=(prev,next)=>{
        if(prev?.messages?.byChatId!==next?.messages?.byChatId||prev?.chats!==next?.chats||
            prev?.settings?.notifyDefaults!==next?.settings?.notifyDefaults)schedule();
    };
    window.addEventListener('__twd_window_state',schedule);
    window.addEventListener('__twd_notification_received',schedule);
    schedule();
    // Muting can expire without a state change. Also covers older Web A builds.
    setInterval(syncUnreadBadge,15000);
});

// ── Drag-n-drop: блокируем переключение чатов при перетаскивании файла ───────
// TG открывает чат под курсором при dragover по списку. Глушим pointer-events
// у .chat-list пока тащим файл. Не считаем dragenter/dragleave (счётчик
// рассинхронивается на границах детей) — держим по таймстампу dragover:
// dragover сыпется постоянно пока курсор в окне; пропал >200мс → снимаем блок.
// Текущий чат не страдает: дроп ловит средняя колонка/композер, не список.
// Блокируем на ЛЮБОЕ перетаскивание (не проверяем types: при внешнем drag над
// фоновым окном dataTransfer.types может не содержать 'Files'). Держим по
// таймстампу с запасом 700мс — в фоне dragover приходит редко, и узкий порог
// давал мерцание блока (чат «прыгал»). attach на dragenter и dragover.
(function(){
    var _s=null,_last=0,_timer=null;
    function styleEl(){
        if(_s)return _s;
        _s=document.createElement('style');_s.id='_drag_bl_';
        _s.textContent='.chat-list,.chat-list *{pointer-events:none!important}';
        return _s;
    }
    function tick(){if(Date.now()-_last>700)detach();}
    function attach(){
        if(!_s||!_s.parentNode)(document.head||document.documentElement).appendChild(styleEl());
        _last=Date.now();
        if(!_timer)_timer=setInterval(tick,150);
    }
    function detach(){
        if(_s&&_s.parentNode)_s.parentNode.removeChild(_s);
        if(_timer){clearInterval(_timer);_timer=null;}
    }
    document.addEventListener('dragenter',attach,true);
    document.addEventListener('dragover',attach,true);
    document.addEventListener('drop',detach,true);
    document.addEventListener('dragend',detach,true);

    // Block the drag events themselves over the chat list — TG's drop handlers must not fire there.
    function overChatList(e){
        try{
            var p=e.composedPath?e.composedPath():[];
            for(var i=0;i<p.length;i++){ var n=p[i]; if(n&&n.nodeType===1&&n.classList&&n.classList.contains('chat-list')) return true; }
            var t=e.target; return !!(t&&t.closest&&t.closest('.chat-list'));
        }catch(_){ return false; }
    }
    function isFileDrag(e){
        try{
            var t=e.dataTransfer&&e.dataTransfer.types;
            if(!t||!t.length) return true;               // types unavailable on external drags — assume files
            return [].indexOf.call(t,'Files')>=0;
        }catch(_){ return true; }
    }
    function blockDrag(e){
        if(!overChatList(e)||!isFileDrag(e)) return;
        e.stopImmediatePropagation();
        if(e.type==='drop') e.preventDefault();        // dragover stays non-default so dropping here is forbidden
    }
    ['dragenter','dragover','drop'].forEach(function(ty){ document.addEventListener(ty,blockDrag,true); });
})();
// Fast path for large/multiple files: avoid 10-60s freeze while generating previews.
// Telegram reads each dropped file via FileReader to make thumbnails; for >10MB files
// that blocks the UI. Stub readAsDataURL for large blobs so the send dialog appears instantly.
(function(){
    let _origRS = null, _timer = null;
    function unpatch(){ if(_origRS){ try{ FileReader.prototype.readAsDataURL = _origRS; }catch(_){} _origRS=null; } if(_timer){ clearTimeout(_timer); _timer=null; } }
    function patch(){
        if(_origRS) return;
        _origRS = FileReader.prototype.readAsDataURL;
        FileReader.prototype.readAsDataURL = function(blob){
            if(blob && blob.size>10*1024*1024){
                setTimeout(()=>{ try{ this.result=''; if(this.onload) this.onload({target:this}); if(this.onloadend) this.onloadend({target:this}); }catch(_){} },0);
                return;
            }
            return _origRS.call(this, blob);
        };
        _timer = setTimeout(unpatch, 1500);
    }
    document.addEventListener('drop', function(e){
        try{
            const dt = e.dataTransfer;
            if(!dt || !dt.files || dt.files.length===0) return;
            const files = Array.from(dt.files);
            const total = files.reduce((s,f)=>s+f.size,0);
            if(files.length>5 || total>30*1024*1024){
                patch();
            }
        }catch(_){}
    }, true);
    // safety: restore on next unrelated drop
    document.addEventListener('dragend', function(){ unpatch(); }, true);
})();
// ─────────────────────────────────────────────────────────────────────────────

// Kill the pull-down stories reveal: wheel-up at the top of the chat list never reaches TG,
// so its (broken/phantom) stories strip can't expand and swallow the first scroll-downs.
(function(){
    document.addEventListener('wheel',function(e){
        if(e.deltaY>=0)return;
        var t=e.target; if(!t||!t.closest)return;
        var cl=t.closest('.chat-list'); if(!cl||cl.scrollTop>0)return;
        e.stopImmediatePropagation();
        e.preventDefault();
    },true);
})();
// ─────────────────────────────────────────────────────────────────────────────

// MediaViewer can show an image alongside the active video while it loads.
document.addEventListener('contextmenu', function(e) {
    const target = e.target;
    const content = target.closest?.('#MediaViewer .MediaViewerContent');
    const image = target.closest?.('img');
    const player = target.closest?.('.VideoPlayer, video');
    if (!content || (!image && !player)) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    if (!content.closest('.MediaViewerSlide--active') || target.closest('.MediaViewerFooter, .VideoPlayerControls')) return;
    const isVideo = !!player || !!content.querySelector('.VideoPlayer, video');
    if (!isVideo && content.querySelector('.protector, .is-protected')) return;
    const photo = !isVideo && image?.matches('.MediaViewerContent > img, .MediaViewerContent > div > img') &&
        !image.matches('.thumbnail, [class*="sticker"], .Avatar__media, .avatar-media');
    if (!isVideo && !photo) return;

    const downloads = window.__tgdl;
    const button = isVideo ? downloads?.viewerDownloadButton() : null;
    const canSaveVideo = !!button && !button.disabled;
    const downloadId = downloads?.viewerDownloadId();
    const srcURL = photo ? image.currentSrc || image.src : '';
    if (!srcURL && !canSaveVideo && downloadId == null) return;
    INV('show_viewer_context_menu', {
        mediaType: isVideo ? 'video' : 'image',
        canSaveVideo,
        srcURL,
        x: e.clientX,
        y: e.clientY,
        downloadId,
    }).then(action => {
        if (action === 'save-video' && canSaveVideo && target.isConnected &&
            content.closest('.MediaViewerSlide--active') && button === downloads.viewerDownloadButton() && !button.disabled) {
            button.click();
        }
    }).catch(() => {});
}, true);
// ──────────────────────────────────────────────────────────────────────────

// ── Скачивание медиа из просмотрщика (blob:) ───────────────────────────────
// blob: живёт в renderer и недоступен из main. Передаём URL preload'у: он читает
// ReadableStream и шлёт в main по MessagePort только один chunk за раз с ACK после
// записи на диск. Полный файл и base64-копия больше не создаются в памяти.
document.addEventListener('click', function(e){
    var a = (e.target && e.target.closest) ? e.target.closest('a[download]') : null;
    if(!a) return;
    var href = a.href || a.getAttribute('href') || '';
    if(href.indexOf('blob:')!==0) return;            // только blob; обычные ссылки не трогаем
    e.preventDefault();                              // отменяем сломанное нативное скачивание
    e.stopImmediatePropagation();                    // и глушим external.js для blob:
    var name = a.getAttribute('download') || a.download || 'file';
    if(window.tgBridge && typeof window.tgBridge.saveBlob==='function'){
        window.tgBridge.saveBlob(href,name).catch(function(){});
    }
}, true);
// ──────────────────────────────────────────────────────────────────────────

// ── #4: мгновенная карточка загрузки по клику на кнопку скачивания ──────────
// TG у видео/медиа сначала тянет файл по MTProto и только потом отдаёт blob в
// will-download — карточка иначе всплывала бы «после» скачивания. Ловим клик по
// любой кнопке скачивания (док/аудио/просмотрщик/контекст-меню) и показываем
// карточку сразу; пришедший позже will-download её «усыновляет» (см. notif-ui).
(function(){
    function origNameFor(t){
        var f=t.closest && t.closest('.File'); if(f){ var ft=f.querySelector('.file-title'); if(ft) return (ft.getAttribute('title')||ft.textContent||'').trim(); }
        var a=t.closest && t.closest('.Audio'); if(a){ var at=a.querySelector('.title'); if(at) return (at.textContent||'').trim(); }
        return '';
    }
    // Клик — это старт скачивания? Ловим: иконку/кнопку скачивания (действие в
    // сообщении, кнопка «Загрузка» в просмотрщике по aria-label) И пункт «Скачать»
    // в контекст-меню (клик по тексту пункта не попадает в саму иконку, поэтому
    // проверяем весь .MenuItem/кнопку на наличие icon-download).
    function isDownloadTrigger(t){
        // Не путать наши элементы интерфейса с настоящим скачиванием Telegram.
        // В частности пункт меню «Загрузки» сам содержит icon-download и раньше
        // создавал ложную карточку «Файл / Скачивание…» при открытии панели.
        if(t.closest('#Settings,._tgpanel_,._mo_,[id^="_tgmi_"]')) return false;
        // Inline photo/video/round-video load and cancel only fill Telegram's media cache.
        if(t.closest('.media-inner,.RoundVideo,.media-loading,.message-transfer-progress')) return false;
        var el=t.closest('.icon-download,.download-button,[aria-label="Download"],[aria-label="Загрузка"],[title="Download"],[title="Загрузка"],.MenuItem,button');
        if(!el) return false;
        if(el.classList&&(el.classList.contains('icon-download')||el.classList.contains('download-button'))) return true;
        var al=(el.getAttribute&&el.getAttribute('aria-label'))||'', ti=(el.getAttribute&&el.getAttribute('title'))||'';
        if(/^(download|Загрузка|Скачать)$/i.test(al)||/^(download|Загрузка|Скачать)$/i.test(ti)) return true;
        return !!(el.querySelector&&el.querySelector('.icon-download'));   // пункт меню/кнопка с иконкой скачивания
    }
    document.addEventListener('click', function(e){
        if(e.button!==undefined && e.button!==0) return;
        var t=e.target; if(!t||!t.closest) return;
        if(!isDownloadTrigger(t)) return;
        // У уже скачанного .File иконку прячем и открываем файл — там своя логика
        // (downloads-registry), карточку не плодим.
        if(t.closest('.File._tgdl_done_ok_')) return;
        if(typeof startImmediateDownloadCard==='function'){
            try{ startImmediateDownloadCard(origNameFor(t), _dlCurrentPeer()); }catch(_){}
        }
    }, true);
    // Смена чата → пересчитать визуал карточек без постоянного 500ms polling.
    var _lastP=_dlCurrentPeer();
    function reflowOnPeerChange(){
        var p=_dlCurrentPeer();if(p===_lastP)return;_lastP=p;
        if(window.__tgdlReflowCards)try{window.__tgdlReflowCards();}catch(_){}
    }
    ['pushState','replaceState'].forEach(function(k){
        var orig=history[k];if(typeof orig!=='function'||orig.__twdDownloadNavWrapped)return;
        function wrapped(){var result=orig.apply(this,arguments);reflowOnPeerChange();return result;}
        wrapped.__twdDownloadNavWrapped=true;history[k]=wrapped;
    });
    window.addEventListener('popstate',reflowOnPeerChange);
    window.addEventListener('hashchange',reflowOnPeerChange);
})();
// ──────────────────────────────────────────────────────────────────────────

// ── Навигация из уведомлений: открыть чат / пометить прочитанным ───────────
// Hash-навигация (location.hash='#peerId') в уже загруженной SPA Telegram Web A
// НЕ работает — роутер игнорирует изменение hash после инициализации (проверено
// на живой странице: и hash=, и location.assign сбрасываются в ''). Единственный
// надёжный путь без перезагрузки — кликнуть по строке чат-листа.
window.__tgNotif=(function(){
    // Нативный вызов экшена Telegram через общий tgRuntime (core.js): берём actions
    // и зовём actions[name](payload). false → откат на DOM-эмуляцию.
    function _callAction(name,payload){
        try{
            var acts=tgRuntime.getActions();
            if(!acts||typeof acts[name]!=='function')return false;
            acts[name](payload); return true;
        }catch(e){ return false; }
    }
    // Скрытие контекст-меню на время «прочитать всё» (ref-counted: вызовы markRead
    // идут со сдвигом и перекрываются, снимаем класс только когда все завершились).
    var _menuHide=0;
    function hideMenus(){ _menuHide++; try{ document.documentElement.classList.add('_tgreading_'); }catch(e){} }
    function showMenus(){ _menuHide=Math.max(0,_menuHide-1); if(_menuHide===0){ try{ document.documentElement.classList.remove('_tgreading_'); }catch(e){} } }
    function findRow(pid){
        var rows=document.querySelectorAll('.chat-list .ListItem.Chat');
        for(var i=0;i<rows.length;i++){
            var a=rows[i].querySelector('.Avatar[data-peer-id]');
            if(a&&a.getAttribute('data-peer-id')===String(pid))return rows[i];
        }
        return null;
    }
    // Полный путь: при загрузке с нуля hash работает (как в браузере), в живой
    // странице — нет. Поэтому пробуем клик; если строки нет в DOM (виртуализация),
    // фолбэк на полную перезагрузку с hash — медленно, но рабочий.
    function clickRow(row){
        var btn=row.querySelector('.ListItem-button')||row;
        try{
            var r=btn.getBoundingClientRect();
            var opt={bubbles:true,cancelable:true,view:window,button:0,
                clientX:r.left+r.width/2,clientY:r.top+r.height/2};
            btn.dispatchEvent(new MouseEvent('mousedown',opt));
            btn.dispatchEvent(new MouseEvent('mouseup',opt));
            btn.dispatchEvent(new MouseEvent('click',opt));
        }catch(e){ try{btn.click();}catch(e2){} }
    }
    function focusComposer(){
        setTimeout(function(){
            var i=document.getElementById('editable-message-text');
            if(i)i.focus();
        },450);
    }
    function openChat(pid){
        try{ pid=String(pid); }catch(e){ return; }
        // ОСНОВНОЙ путь — нативный экшен TG openChat({id}) (проверено по исходнику
        // обработчика: payload {id,...} → processOpenChatOrThread). Надёжнее клика
        // по строке: не зависит от виртуализации чат-листа.
        if(_callAction('openChat', { id: pid })){ focusComposer(); return; }
        // Фолбэк 1: клик по строке чат-листа (если рантайм недоступен).
        try{
            var row=findRow(pid);
            if(row){ clickRow(row); focusComposer(); return; }
        }catch(e){}
        // Фолбэк 2: строка вне видимой области (виртуализация) → перезагрузка с hash.
        try{ location.assign(location.origin+location.pathname+'#'+pid); }catch(e){}
    }
    // Прочитать чат. ОСНОВНОЙ путь — прямой вызов экшена TG: не зависит ни от меню,
    // ни от кликов пользователя (клик в пустоту больше не отменяет «прочитать»).
    // Фолбэк — эмуляция через контекст-меню, если рантайм TG недоступен.
    function markRead(pid){
        try{ pid=String(pid); }catch(e){ return; }
        try{if(window.__twdAllowUnreadRemoval)window.__twdAllowUnreadRemoval(pid);}catch(_){}
        INV('privacy_allow_read_once',{peerId:pid}).catch(function(){}).then(function(){
            if(_callAction('markChatMessagesRead', { id: pid })) return;
            markReadViaMenu(pid);
        });
    }
    // Фолбэк: ПКМ по строке → нативное меню TG → «Отметить как прочитанное».
    // Чат НЕ открывается, текущий активный чат не меняется.
    function markReadViaMenu(pid){
        try{ pid=String(pid); }catch(e){ return; }
        var row=findRow(pid);
        if(!row)return;
        var btn=row.querySelector('.ListItem-button')||row;
        var r=btn.getBoundingClientRect();
        // Прячем контекст-меню ДО его появления, чтобы юзер не видел вспышку.
        hideMenus();
        var settled=false;
        function finish(){ if(settled)return; settled=true; setTimeout(showMenus,180); }   // даём меню закрыться невидимо
        var opt={bubbles:true,cancelable:true,view:window,button:2,
            clientX:r.left+r.width/2,clientY:r.top+r.height/2};
        btn.dispatchEvent(new MouseEvent('contextmenu',opt));
        // Ждём появления видимого меню TG (только .shown.open — в DOM висят
        // скрытые устаревшие меню, их не трогаем), ищем пункт, кликаем.
        var tries=0,maxTries=30;   // ~1.5с при 50мс
        (function poll(){
            var menu=document.querySelector('.bubble.menu-container.shown.open, .Menu.context-menu .bubble.shown.open');
            if(menu){
                var items=menu.querySelectorAll('.MenuItem, [role="menuitem"], button');
                for(var i=0;i<items.length;i++){
                    var t=(items[i].textContent||'').trim();
                    // Матчим по ИКОНКЕ (icon-readchats) — она не зависит от языка.
                    // Текст как фолбэк, если разметка иконок изменится.
                    var byIcon=!!items[i].querySelector('i.icon-readchats, .icon-readchats');
                    if(byIcon || /пометить прочитанн|отметить как прочитанн|mark as read/i.test(t)){
                        try{
                            var er=items[i].getBoundingClientRect();
                            items[i].dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,view:window,clientX:er.left+1,clientY:er.top+1}));
                            items[i].dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window,clientX:er.left+1,clientY:er.top+1}));
                            items[i].dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,view:window,clientX:er.left+1,clientY:er.top+1}));
                        }catch(e){ try{items[i].click();}catch(e2){} }
                        dismissMenu(); finish();
                        return;
                    }
                }
                // Меню всплыло, но пункта нет (возможно уже прочитано) — закрываем.
                dismissMenu(); finish();
                return;
            }
            if(++tries<maxTries)setTimeout(poll,50); else finish();
        })();
        function dismissMenu(){
            try{ document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',keyCode:27,which:27,bubbles:true})); }catch(e){}
        }
    }
    return {openChat:openChat, markRead:markRead};
})();
// При активной нечиталке Web A оптимистично снимает unread-badge ещё до RPC.
// Сохраняем точную нативную копию badge. MutationObserver отрабатывает до paint,
// поэтому визуального провала нет; при явном прочтении копия удаляется заранее.
(function(){
    var lastCtx={peerId:'',ts:0},replaying=new WeakSet();
    var privacyCfg=null,unreadKeep=new Map(),badgeAllowRemovalUntil=new Map(),badgeObserver=null;

    function setPrivacyCfg(s){
        if(!s)return;
        privacyCfg=s;
        if(!s.privacy_no_read_receipts&&!s.privacy_no_read_force_on?.length){
            badgeObserver?.disconnect();badgeObserver=null;
            unreadKeep.clear();
            document.querySelectorAll('._twd-unread-keep_').forEach(node=>node.remove());
            return;
        }
        bindBadgeObserver();
        restoreUnreadBadges();
    }
    function refreshPrivacyCfg(){
        try{INV('get_settings').then(setPrivacyCfg).catch(function(){});}catch(_){}
    }
    window.addEventListener('__twd_privacy_config',function(e){
        var d=e&&e.detail||{},s=privacyCfg||{};
        s=Object.assign({},s,{
            privacy_no_read_receipts:d.noReadReceipts===true,
            privacy_no_typing:d.noTyping===true,
            privacy_no_read_force_on:d.noReadForceOn||[],
            privacy_no_read_force_off:d.noReadForceOff||[],
            privacy_no_typing_force_on:d.noTypingForceOn||[],
            privacy_no_typing_force_off:d.noTypingForceOff||[]
        });
        setPrivacyCfg(s);
    });

    function peerIdFromRow(row){
        var a=row&&row.querySelector&&row.querySelector('.Avatar[data-peer-id],[data-peer-id]');
        return a&&a.getAttribute('data-peer-id')||'';
    }
    function readEnabled(peerId){
        return !!privacyCfg&&_twdPrivacyEffective(privacyCfg,peerId,'privacy_no_read_receipts','privacy_no_read_force_on','privacy_no_read_force_off');
    }
    function clearUnreadKeep(peerId){
        peerId=String(peerId||'');if(!peerId)return;
        unreadKeep.delete(peerId);
        var row=null,rows=document.querySelectorAll('#LeftColumn .ListItem.Chat');
        for(var i=0;i<rows.length;i++){
            if(String(peerIdFromRow(rows[i])||'')===peerId){row=rows[i];break;}
        }
        if(row)row.querySelectorAll('._twd-unread-keep_').forEach(function(x){x.remove();});
    }
    window.__twdClearUnreadKeep=clearUnreadKeep;
    function allowUnreadRemoval(peerId){
        peerId=String(peerId||'');if(!peerId)return;
        badgeAllowRemovalUntil.set(peerId,Date.now()+3000);
        clearUnreadKeep(peerId);
    }
    window.__twdAllowUnreadRemoval=allowUnreadRemoval;

    function restoreUnreadBadges(){
        if(!privacyCfg)return;
        var now=Date.now();
        document.querySelectorAll('#LeftColumn .ListItem.Chat').forEach(function(row){
            var peerId=String(peerIdFromRow(row)||'');if(!peerId)return;
            var enabled=readEnabled(peerId);
            if((badgeAllowRemovalUntil.get(peerId)||0)>now){
                row.querySelectorAll('._twd-unread-keep_').forEach(function(x){x.remove();});
                unreadKeep.delete(peerId);
                return;
            }
            var all=[].slice.call(row.querySelectorAll('.chat-badge-transition'));
            var fake=all.find(function(x){return x.classList.contains('_twd-unread-keep_');});
            var real=all.find(function(x){
                return !x.classList.contains('_twd-unread-keep_')&&/^\d+$/.test((x.textContent||'').trim());
            });
            if(!enabled){
                if(fake)fake.remove();
                unreadKeep.delete(peerId);
                return;
            }
            if(real){
                if(fake)fake.remove();
                var currentCount=parseInt((real.textContent||'').trim(),10)||0;
                var previous=unreadKeep.get(peerId);
                if(previous&&now-previous.ts<=30000&&currentCount<previous.count){
                    var value=String(previous.count);
                    var textNode=real.querySelector('span')||real;
                    if((textNode.textContent||'').trim()!==value)textNode.textContent=value;
                    return;
                }
                var clone=real.cloneNode(true);clone.classList.remove('_twd-unread-keep_');
                unreadKeep.set(peerId,{node:clone,ts:now,count:currentCount});
                return;
            }
            var snap=unreadKeep.get(peerId);
            if(!snap||now-snap.ts>30000){
                if(fake)fake.remove();
                unreadKeep.delete(peerId);
                return;
            }
            if(fake)return;
            var host=row.querySelector('.subtitle');
            if(!host)return;
            var node=snap.node.cloneNode(true);
            node.classList.add('_twd-unread-keep_');
            host.appendChild(node);
        });
    }
    function bindBadgeObserver(){
        if(!privacyCfg?.privacy_no_read_receipts&&!privacyCfg?.privacy_no_read_force_on?.length)return;
        var list=document.querySelector('#LeftColumn .chat-list,#LeftColumn');
        if(!list){setTimeout(bindBadgeObserver,250);return;}
        if(badgeObserver)return;
        badgeObserver=new MutationObserver(restoreUnreadBadges);
        badgeObserver.observe(list,{childList:true,subtree:true,characterData:true});
        restoreUnreadBadges();
    }
    refreshPrivacyCfg();
    window.__twdExtendedPinsLimit=function(limit){try{toast(String(T('twd_extended_pins_limit')).replace('{limit}',String(limit||'')),'icon-close');}catch(_){}};

    function closeMenu(){
        try{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',keyCode:27,which:27,bubbles:true}));}catch(_){}
    }
    function makeItem(cls,icon,label,onClick){
        var el=document.createElement('div');
        el.className='MenuItem compact '+cls;el.setAttribute('role','menuitem');el.tabIndex=0;
        el.innerHTML='<i class="icon '+icon+'" aria-hidden="true"></i><span></span>';
        var sp=el.querySelector('span');if(sp)sp.textContent=label;
        el.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();onClick();});
        return el;
    }
    function injectPrivacyItems(peerId){
        INV('get_settings').then(function(s){
            if(!s||!peerId||Date.now()-lastCtx.ts>2500)return;
            var menu=document.querySelector('.bubble.menu-container.shown.open,.Menu.context-menu .bubble.shown.open');
            if(!menu||menu.querySelector('._twd-chat-privacy-read_'))return;
            var host=menu.querySelector('.MenuItem')&&menu.querySelector('.MenuItem').parentElement||menu;
            var nativeRead=[].slice.call(host.querySelectorAll('.MenuItem,[role="menuitem"]')).find(function(x){
                return !!x.querySelector('.icon-readchats,.icon-unread') ||
                    /пометить (?:не)?прочитанн|отметить как (?:не)?прочитанн|mark as (?:un)?read/i.test((x.textContent||'').trim());
            });
            var typingOn=_twdPrivacyEffective(s,peerId,'privacy_no_typing','privacy_no_typing_force_on','privacy_no_typing_force_off');
            var readOn=_twdPrivacyEffective(s,peerId,'privacy_no_read_receipts','privacy_no_read_force_on','privacy_no_read_force_off');
            var typing=makeItem('_twd-chat-privacy-typing_',typingOn?'icon-edit':'icon-edit _twd-crossed-pencil_',T(typingOn?'ctx_no_typing_off':'ctx_no_typing_on'),function(){
                var patch=_twdPrivacyPatchRule(s,peerId,'privacy_no_typing','privacy_no_typing_force_on','privacy_no_typing_force_off',!typingOn);
                INV('save_settings',{settings:patch}).catch(function(){});closeMenu();
            });
            var read=makeItem('_twd-chat-privacy-read_',readOn?'icon-eye':'icon-eye-crossed',T(readOn?'ctx_no_read_off':'ctx_no_read_on'),function(){
                var patch=_twdPrivacyPatchRule(s,peerId,'privacy_no_read_receipts','privacy_no_read_force_on','privacy_no_read_force_off',!readOn);
                if(readOn)clearUnreadKeep(peerId);
                INV('save_settings',{settings:patch}).then(refreshPrivacyCfg).catch(function(){});closeMenu();
            });
            var sepTop=_twdNativeMenuSeparator(host);
            var sepBottom=_twdNativeMenuSeparator(host);
            if(nativeRead){host.insertBefore(sepTop,nativeRead);host.insertBefore(typing,nativeRead);host.insertBefore(read,nativeRead);host.insertBefore(sepBottom,nativeRead);}
            else{host.appendChild(sepTop);host.appendChild(typing);host.appendChild(read);host.appendChild(sepBottom);}
            try{
                _twdFitMenuViewport(host);
                [0,60,140,260].forEach(function(ms){setTimeout(function(){try{_twdFitMenuViewport(host);}catch(_){}},ms);});
            }catch(_){}
        }).catch(function(){});
    }

    document.addEventListener('contextmenu',function(e){
        var row=e.target&&e.target.closest&&e.target.closest('#LeftColumn .ListItem.Chat');
        if(!row||row.classList.contains('chat-item-archive'))return;
        var peerId=peerIdFromRow(row);if(!peerId)return;
        lastCtx={peerId:String(peerId),ts:Date.now()};
        setTimeout(function(){injectPrivacyItems(lastCtx.peerId);},0);
        setTimeout(function(){injectPrivacyItems(lastCtx.peerId);},70);
        setTimeout(function(){injectPrivacyItems(lastCtx.peerId);},160);
    },true);

    // Явное «Пометить прочитанным» обходит нечиталку ровно для следующего read-RPC.
    document.addEventListener('click',function(e){
        if(!lastCtx.peerId||Date.now()-lastCtx.ts>2500)return;
        var item=e.target&&e.target.closest&&e.target.closest('.MenuItem,[role="menuitem"],button');
        if(!item||item.classList.contains('_twd-chat-privacy-read_'))return;
        if(replaying.has(item)){replaying.delete(item);return;}
        var text=(item.textContent||'').trim();
        var explicitRead=!!item.querySelector('i.icon-readchats,.icon-readchats') ||
            /пометить прочитанн|отметить как прочитанн|mark as read/i.test(text);
        if(!explicitRead)return;
        allowUnreadRemoval(lastCtx.peerId);
        e.preventDefault();e.stopPropagation();
        if(e.stopImmediatePropagation)e.stopImmediatePropagation();
        INV('privacy_allow_read_once',{peerId:lastCtx.peerId}).catch(function(){}).then(function(){
            replaying.add(item);try{item.click();}catch(_){}
        });
    },true);
})();

// ──────────────────────────────────────────────────────────────────────────

// Сообщаем main язык интерфейса TG (для локализации меню трея). Шлём при смене.
(function(){var last='';function send(){try{var l=curLang();if(l!==last){last=l;INV('report_lang',{lang:l}).catch(function(){});}}catch(e){}}send();setInterval(send,5000);})();

// ── Хуки для меню трея ──────────────────────────────────────────────────────
// «Настройки» из трея — открыть нашу панель настроек приложения.
window.__tgOpenAppSettings=function(){ try{ openTwdNative('root'); }catch(e){} };
// «Прочитать всё» — по очереди (со сдвигом, чтобы меню TG не наслаивались)
// помечаем прочитанными все непрочитанные чаты вне архива.
window.__tgMarkAllRead=function(){
    try{
        var pids=new Set();
        document.querySelectorAll('.chat-list .ListItem.Chat').forEach(function(it){
            if(it.className.indexOf('chat-item-archive')>=0)return;
            if(it.querySelector('.icon-muted'))return;
            var b=it.querySelector('.chat-badge-transition');
            var n=b?parseInt((b.textContent||'').replace(/[^0-9]/g,''),10):0;
            if(!n)return;
            var a=it.querySelector('.Avatar[data-peer-id]');
            if(a)pids.add(a.getAttribute('data-peer-id'));
        });
        // A forum's badge can come from the topics while its own dialog still
        // needs a read receipt. Use native dialog state even off the visible list.
        var g=tgRuntime.getGlobal(), now=Math.floor(Date.now()/1000);
        for(var id of g?.chats.listIds.active||[]){
            if(!g.chats.byId[id]?.isForum)continue;
            var mutedUntil=g.chats.notifyExceptionById?.[id]?.mutedUntil??g.settings?.notifyDefaults?.groups?.mutedUntil??0;
            var read=g.messages.byChatId[id]?.threadsById[-1]?.readState;
            if(mutedUntil<=now&&(read?.unreadCount||read?.hasUnreadMark))pids.add(id);
        }
        Array.from(pids).forEach(function(pid,i){
            setTimeout(function(){ if(window.__tgNotif&&window.__tgNotif.markRead)window.__tgNotif.markRead(pid); }, i*450);
        });
    }catch(e){}
};
// ──────────────────────────────────────────────────────────────────────────

// ── Входящие сообщения → попап-уведомление + фирменный звук ─────────────────
// После миграции Web A с webpack на Vite прямого доступа к getGlobal больше нет.
// Поэтому источник здесь — собственный notification pipeline Telegram, который
// notif-intercept.js перехватывает ДО нативного системного уведомления. Payload из
// service worker содержит chatId/messageId/title/body/icon и уже учитывает mute,
// silent, preview/privacy и прочие правила Telegram. DOM используется только как
// best-effort fallback для аватара/peerId и для определения активного чата.
// Когда Web A считает web-уведомления включёнными, он отдаёт сообщение в свой
// notification pipeline и не играет обычный in-app звук. Мы перехватываем этот
// pipeline и играем /a/notification.mp3 сами; если TG всё же успел сыграть свой —
// не дублируем (lastTgSound).
(function setupIncomingNotifications(){
    var lastTgSound=0;
    // Кэш настроек (звук/громкость/категории). Загружаем один раз, затем main
    // пушит изменения сразу после save_settings — без постоянного IPC polling.
    var cfg={notif_sound:true,notif_volume:0.8,notif_cat_private:true,notif_cat_group:true,notif_cat_channel:true};
    function refreshCfg(){
        try{return INV('get_settings').then(function(s){if(s)cfg=s;return cfg;}).catch(function(){return cfg;});}
        catch(e){return Promise.resolve(cfg);}
    }
    refreshCfg();
    try{
        if(window.tgBridge&&typeof window.tgBridge.onSettingsChanged==='function'){
            window.tgBridge.onSettingsChanged(function(s){if(s)cfg=Object.assign({},cfg,s);});
        }
    }catch(_){}

    // Ловим момент, когда сам Telegram играет notification.mp3 — для де-дупа.
    var _nativeMediaPlay=null;
    try{
        _nativeMediaPlay=HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play=function(){
            try{ if((((this.src||this.currentSrc)||'')+'').indexOf('notification')>=0) lastTgSound=Date.now(); }catch(e){}
            return _nativeMediaPlay.apply(this,arguments);
        };
    }catch(e){}

    var SND=location.origin+'/a/notification.mp3';
    function playSound(force){
        if(!cfg.notif_sound)return;                  // звук выключен в настройках
        if(!force&&Date.now()-lastTgSound<1500)return; // TG уже сыграл свой — не дублируем обычное уведомление
        try{
            var a=new Audio(SND);
            var v=parseFloat(cfg.notif_volume);
            if(!isNaN(v))a.volume=Math.max(0,Math.min(1,v));
            var p=force&&typeof _nativeMediaPlay==='function'?_nativeMediaPlay.call(a):a.play();
            if(p&&typeof p.catch==='function')p.catch(function(){});
        }catch(e){}
    }

    // Окно: открытый чат и фокус — для пропуска активного чата (нет состояния «фокус»).
    window.addEventListener('__twd_preview_notification_sound',function(){
        refreshCfg().then(function(){playSound(true);});
    });

    function currentPeer(){
        var m=(location.hash||'').match(/#(-?\d+)/);if(m)return m[1];
        var el=document.querySelector('.MiddleHeader .ChatInfo .Avatar[data-peer-id]');return el?el.getAttribute('data-peer-id'):'';
    }
    // Аватар best-effort: ищем строку чат-листа по peerId и берём уже отрисованный src.
    // Нет строки (виртуализация) → без иконки (main подставит первую букву).
    function domAvatar(pid){
        var rows=document.querySelectorAll('.chat-list .ListItem.Chat'),want=String(pid||'');
        for(var i=0;i<rows.length;i++){
            var av=rows[i].querySelector('.Avatar[data-peer-id]');
            var link=rows[i].querySelector('a[href^="#"]');
            var chatId=link&&String(link.getAttribute('href')||'').replace(/^#/, '');
            if((chatId&&chatId===want)||(av&&av.getAttribute('data-peer-id')===want)){
                var img=av&&av.querySelector('img.Avatar__media, img.avatar-media, img');
                return img&&img.src?img.src:'';
            }
        }
        return '';
    }
    function toDataUrl(src){
        return new Promise(function(res){
            var done=false,timer=null;
            function finish(value){
                if(done)return;
                done=true;
                if(timer)clearTimeout(timer);
                res(value||'');
            }
            if(typeof src!=='string'||!src)return finish('');
            if(!src.startsWith('blob:'))return finish(src);
            // Avatar loading is cosmetic. A stale blob: URL must never block the
            // actual popup: sound and popup are one notification event, not two
            // independently reliable paths.
            timer=setTimeout(function(){finish('');},250);
            try{
                fetch(src).then(function(r){return r.blob();}).then(function(b){
                    if(done)return;
                    var fr=new FileReader();
                    fr.onload=function(){finish(typeof fr.result==='string'?fr.result:'');};
                    fr.onerror=function(){finish('');};
                    fr.onabort=function(){finish('');};
                    try{fr.readAsDataURL(b);}catch(e){finish('');}
                }).catch(function(){finish('');});
            }catch(e){finish('');}
        });
    }

    // Реальный тип чата нужен для отдельных переключателей
    // private/group/channel. По одному знаку peerId канал от супергруппы не отличить:
    // оба отрицательные. Берём type из собственного IndexedDB Web A (tt-global-state*).
    // Кэш прогреваем один раз; повторно читаем БД только при cache miss и не чаще 5с.
    var chatTypeById=Object.create(null), chatTypeLoad=null, chatTypeLoadedAt=0;
    function categoryFromType(type){
        if(type==='chatTypePrivate')return 'private';
        if(type==='chatTypeChannel')return 'channel';
        if(type==='chatTypeBasicGroup'||type==='chatTypeSuperGroup')return 'group';
        return '';
    }
    function loadChatTypes(force){
        var now=Date.now();
        if(chatTypeLoad)return chatTypeLoad;
        if(!force&&chatTypeLoadedAt)return Promise.resolve();
        if(force&&chatTypeLoadedAt&&now-chatTypeLoadedAt<5000)return Promise.resolve();
        chatTypeLoad=new Promise(function(resolve){
            // A stuck IndexedDB request must not hold every later group/channel notification.
            setTimeout(resolve,3000);
            try{
                if(!window.indexedDB){resolve();return;}
                var req=indexedDB.open('tt-data');
                req.onerror=function(){resolve();};
                req.onsuccess=function(){
                    var db=req.result, tx;
                    try{tx=db.transaction('store','readonly');}catch(e){try{db.close();}catch(_){} resolve();return;}
                    var cur=tx.objectStore('store').openCursor();
                    cur.onerror=function(){};
                    cur.onsuccess=function(){
                        var c=cur.result;
                        if(!c)return;
                        var key=String(c.key||'');
                        if(/^tt-global-state(?:_\d+)?$/.test(key)){
                            var byId=c.value&&c.value.chats&&c.value.chats.byId;
                            if(byId)Object.keys(byId).forEach(function(id){
                                var chat=byId[id], type=chat&&chat.type;
                                if(type)chatTypeById[String(id)]=type;
                            });
                        }
                        c.continue();
                    };
                    tx.oncomplete=function(){try{db.close();}catch(_){} resolve();};
                    tx.onerror=function(){try{db.close();}catch(_){} resolve();};
                    tx.onabort=function(){try{db.close();}catch(_){} resolve();};
                };
            }catch(e){resolve();}
        }).then(function(){chatTypeLoadedAt=Date.now();chatTypeLoad=null;});
        return chatTypeLoad;
    }
    function resolveChatCategory(pid){
        pid=String(pid||'');
        if(!pid)return Promise.resolve('');
        var liveChat=tgRuntime.getGlobal()?.chats?.byId?.[pid];
        var known=categoryFromType(liveChat?.type||chatTypeById[pid]);
        if(known)return Promise.resolve(known);
        if(pid.charAt(0)!=='-')return Promise.resolve('private');
        return loadChatTypes(true).then(function(){
            return categoryFromType(chatTypeById[pid])||'group'; // preserve old fallback if state is not persisted yet
        });
    }
    loadChatTypes(false);
    // Shared with the message filter feature so there is one tt-global-state chat-type cache.
    window.__twdChatCategory=resolveChatCategory;

    // Источник уведомлений — перехват notify-пайплайна Telegram (см. notif-intercept.js).
    // На desktop Web A сначала сам решает, нужно ли уведомлять (обычно только когда
    // document.hasFocus() === false). При доступном Push API он шлёт
    // 'showMessageNotification' через ServiceWorker.postMessage; локальный
    // window.Notification остаётся fallback-путём. Оба варианта приводятся к одному
    // payload {title,body,icon,chatId,messageId,isSilent}.
    function handleTgNotif(p){
        if(!p)return;
        window.dispatchEvent(new Event('__twd_notification_received'));
        var pid = p.chatId!=null ? String(p.chatId) : '';
        if(pid && String(pid)===String(currentPeer()) && document.hasFocus())return; // открытый чат в фокусе
        var title=(p.title||'').trim()||'Telegram';
        var text=(p.body||'').replace(/\s+/g,' ').trim();

        resolveChatCategory(pid).catch(()=>'').then(function(cat){
            if(cat && cfg['notif_cat_'+cat]===false)return;             // private/group/channel независимо
            // Иконку (blob:/data:) конвертим: main не достанет blob из рендерера. Нет иконки
            // в payload — берём аватар из строки чат-листа по peerId.
            toDataUrl(p.icon||domAvatar(pid)).then(function(icon){
                INV('show_notification',{title:title,body:text,icon:icon,sender:title,peerId:pid,playSound:false}).catch(function(){});
            });
            if(!p.isSilent)playSound();                                 // звук только для разрешённой категории
        });
    }
    // Регистрируем приёмник и забираем то, что накопилось до старта UI_JS.
    window.__tgOnNotif = handleTgNotif;
    try{ (window.__tgNotifQueue||[]).splice(0).forEach(handleTgNotif); }catch(e){}
})();
// ──────────────────────────────────────────────────────────────────────────
