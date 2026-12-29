(function () {
    if (window.__twdDesktopLikeCommon) return;
    window.__twdDesktopLikeCommon = function (ensureStyles) {
    try { ensureStyles(); } catch (_) {}
    if (window.__twdDesktopLikeRuntimeStarted) return;
    window.__twdDesktopLikeRuntimeStarted = true;
    var PARTNER_TTL_MS = 90 * 1000, MY_TTL_MS = 30 * 1000;
    var _partnerCache = new Map();
    var _myAvatar = { src: '', expires: 0 };
    var _mySrcMenu = '';
    var _myPeerId = '';

    function getCurrentPeerId() {
        var el = document.querySelector('.MiddleHeader .ChatInfo .Avatar[data-peer-id]');
        return el ? el.getAttribute('data-peer-id') : '';
    }
    function findMyPeerId() {
        if (_myPeerId) return _myPeerId;
        try {
            var g = window.__twdTelegramRuntime && window.__twdTelegramRuntime.getGlobal();
            if (g && g.currentUserId) { _myPeerId = String(g.currentUserId); return _myPeerId; }
        } catch (_) {}
        var pa = document.querySelector('#Settings .ProfileInfo .Avatar[data-peer-id]');
        if (pa) { _myPeerId = pa.getAttribute('data-peer-id'); return _myPeerId; }
        return '';
    }
    function findMySrc() {
        var now = Date.now();
        if (_myAvatar.src && _myAvatar.expires > now) return _myAvatar.src;
        if (_myAvatar.expires && _myAvatar.expires <= now) { _myAvatar.src = ''; _myAvatar.expires = 0; _mySrcMenu = ''; }
        var profileImg = document.querySelector('#Settings .ProfileInfo .Avatar[data-peer-id] img:is(.Avatar__media,.avatar-media)');
        if (profileImg && profileImg.src && profileImg.src.startsWith('blob:')) { _myAvatar.src = profileImg.src; _myAvatar.expires = now + MY_TTL_MS; return _myAvatar.src; }
        var pid = findMyPeerId();
        if (pid) {
            var any = document.querySelector('.Avatar[data-peer-id="' + pid + '"] img:is(.Avatar__media,.avatar-media)');
            if (any && any.src && any.src.startsWith('blob:')) { _myAvatar.src = any.src; _myAvatar.expires = now + MY_TTL_MS; return _myAvatar.src; }
        }
        if (!_mySrcMenu) {
            var menuImg = document.querySelector('.MenuItem.account-menu-item .Avatar img');
            if (menuImg && menuImg.src && (menuImg.src.startsWith('data:') || menuImg.src.startsWith('blob:'))) _mySrcMenu = menuImg.src;
        }
        if (_mySrcMenu) { _myAvatar.src = _mySrcMenu; _myAvatar.expires = now + MY_TTL_MS; }
        return _mySrcMenu;
    }
    function findPartnerSrc(peerId) {
        if (!peerId) return '';
        var now = Date.now(), entry = _partnerCache.get(peerId);
        // Prefer the header's current picture: Telegram revokes a replaced avatar's blob URL.
        var img = document.querySelector('.MiddleHeader .ChatInfo .Avatar[data-peer-id="' + peerId + '"] img:is(.Avatar__media,.avatar-media)');
        if (img && img.src && (img.src.startsWith('blob:') || img.src.startsWith('data:'))) {
            if (!entry) {
                _partnerCache.forEach(function(item, key) {
                    if (item.expires <= now) _partnerCache.delete(key);
                });
            }
            _partnerCache.set(peerId, { src: img.src, expires: now + PARTNER_TTL_MS });
            return img.src;
        }
        if (entry && entry.expires > now) return entry.src;
        if (entry) _partnerCache.delete(peerId);
        return '';
    }
    function _inject(msg, src) {
        var div = msg.querySelector('.custom-message-avatar');
        if (!div) {
            div = document.createElement('div');
            div.className = 'custom-message-avatar';
            var img = document.createElement('img');
            img.src = src;
            div.appendChild(img);
            msg.appendChild(div);
        } else {
            var img = div.querySelector('img');
            if (img && img.src !== src) img.src = src;
        }
    }
    // Group = negative peer with avatars shown (channels are no-avatars → skip).
    function isGroupChat() {
        if (hashIsPrivate() || !/#-\d/.test(location.hash || '')) return false;
        var list = document.querySelector('#MiddleColumn .MessageList');
        return !!list && !list.classList.contains('no-avatars');
    }
    var avatarState = '';
    function injectAvatars(list, rows) {
        var priv = hashIsPrivate(), own = priv || isGroupChat();
        var mySrc = own ? findMySrc() : '';
        var peer = priv && getCurrentPeerId();
        var partner = peer && peer === (location.hash.match(/#(-?\d+)/) || [])[1] ? findPartnerSrc(peer) : '';
        // A newly available header picture also belongs on previously rendered rows.
        var state = JSON.stringify([own, priv, peer, mySrc, partner]);
        if (state !== avatarState) {
            avatarState = state;
            rows = list.querySelectorAll('.Message');
        }
        rows.forEach(function (msg) {
            var mine = msg.classList.contains('own');
            if (!own || (!mine && !priv) || !msg.classList.contains('last-in-group')) {
                msg.querySelector('.custom-message-avatar')?.remove();
                return;
            }
            var src = mine ? mySrc : partner;
            if (src) _inject(msg, src);
        });
    }
    // Synchronous hash check — waiting on .no-avatars in the DOM lags and makes bubbles jump.
    function hashIsPrivate() {
        var m = (location.hash || '').match(/#(-?\d+)/);
        return !!m && m[1].charAt(0) !== '-';
    }
    function applyPrivateClass() {
        var mc = document.getElementById('MiddleColumn');
        if (mc) mc.classList.toggle('tgdl-private', hashIsPrivate());
    }

    // TG's buildContentClassName only adds `has-appendix` for a photo, a captioned
    // bubble or a comment button — a bare GIF/video never gets a tail. Draw TG's own
    // appendix SVG ourselves on own media bubbles; idempotent, re-applied after rerenders.
    var APPENDIX_D = 'M6 17H0V0c.193 2.84.876 5.767 2.05 8.782.904 2.325 2.446 4.485 4.625 6.48A1 1 0 016 17z';
    var APPENDIX_SVG =
        '<svg width="9" height="20" class="svg-appendix"><defs><filter x="-50%" y="-14.7%" width="200%"'
        + ' height="141.2%" filterUnits="objectBoundingBox" id="messageAppendix">'
        + '<feOffset dy="1" in="SourceAlpha" result="shadowOffsetOuter1"/>'
        + '<feGaussianBlur stdDeviation="1" in="shadowOffsetOuter1" result="shadowBlurOuter1"/>'
        + '<feColorMatrix values="0 0 0 0 0.0621962482 0 0 0 0 0.138574144 0 0 0 0 0.185037364 0 0 0 0.15 0"'
        + ' in="shadowBlurOuter1"/></filter></defs><g fill="none" fill-rule="evenodd">'
        + '<path d="' + APPENDIX_D + '" fill="#000" filter="url(#messageAppendix)"/>'
        + '<path d="' + APPENDIX_D + '" fill="#EEFFDE" class="corner"/></g></svg>';
    function ensureOwnMediaAppendix(root) {
        root.querySelectorAll('#MiddleColumn .Message.own.last-in-group:not(.is-album) .message-content.media').forEach(function (mc) {
            if (mc.classList.contains('has-appendix')) return;   // TG drew its own
            if (mc.querySelector('.svg-appendix')) { mc.setAttribute('data-tgdl-appendix', ''); return; }
            mc.insertAdjacentHTML('beforeend', APPENDIX_SVG);
            mc.setAttribute('data-tgdl-appendix', '');
            mc.__tgdlAppSrc = null;                              // force a recolor pass
        });
    }

    // Real displayed bottom-LEFT corner color of the media (object-fit aware).
    function _blCornerColor(img) {
        try {
            var nw = img.naturalWidth || img.videoWidth, nh = img.naturalHeight || img.videoHeight;
            var r = img.getBoundingClientRect(), dw = r.width, dh = r.height;
            if (!nw || !nh || !dw || !dh) return null;
            var fit = getComputedStyle(img).objectFit;
            var sc = fit === 'contain' ? Math.min(dw / nw, dh / nh) : Math.max(dw / nw, dh / nh);
            var sw = dw / sc, sh = dh / sc, sx = (nw - sw) / 2, sy = (nh - sh) / 2;
            var px = Math.min(nw - 1, Math.max(0, Math.round(sx)));
            var py = Math.min(nh - 1, Math.max(0, Math.round(sy + sh) - 1));
            var c = document.createElement('canvas'); c.width = 1; c.height = 1;
            var x = c.getContext('2d'); x.drawImage(img, px, py, 1, 1, 0, 0, 1, 1);
            var d = x.getImageData(0, 0, 1, 1).data;
            return 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')';
        } catch (e) { return null; }
    }
    // In an album the bottom-left corner belongs to the last item, not the first.
    function _bottomLeftMedia(mc) {
        var list = mc.querySelectorAll('.full-media, .media-inner img, .media-inner video');
        if (list.length <= 1) return list[0];
        var r = mc.getBoundingClientRect(), best = null, bestBottom = -Infinity;
        for (var i = 0; i < list.length; i++) {
            var b = list[i].getBoundingClientRect();
            if (b.left <= r.left + 4 && b.bottom >= r.bottom - 4) return list[i];
            if (b.bottom > bestBottom) { bestBottom = b.bottom; best = list[i]; }
        }
        return best;
    }
    // Own tail is flipped left, but TG sampled its color from the bubble's bottom-RIGHT
    // pixel. Recolor from the true bottom-LEFT corner (matches black letterbox bars, not
    // the gray photo). Cached per src; reasserted when TG re-renders the appendix.
    function recolorAppendixes(root) {
        root.querySelectorAll('#MiddleColumn .Message.own .message-content.media[data-has-custom-appendix],'
            + '#MiddleColumn .Message.own .message-content.media[data-tgdl-appendix]').forEach(function (mc) {
            var app = mc.querySelector('.svg-appendix');
            var corner = app && app.querySelector('.corner');
            var img = _bottomLeftMedia(mc);
            var ours = mc.hasAttribute('data-tgdl-appendix');
            if (!corner || !img) return;
            // Ours is always media-colored; TG's own tail only when mirrored to the left.
            if (!ours && !/^matrix\(-1[,\s]/.test(getComputedStyle(app).transform)) return;
            var key = img.currentSrc || img.src;
            if (mc.__tgdlAppSrc !== key) {
                var ready = img.tagName === 'VIDEO' ? (img.readyState >= 2 && img.videoWidth) : (img.complete && img.naturalWidth);
                if (!ready) return;
                var col = _blCornerColor(img);
                if (!col) return;
                corner.style.fill = col;
                mc.__tgdlAppSrc = key;
                mc.__tgdlAppColor = corner.style.fill;
            } else if (mc.__tgdlAppColor && corner.style.fill !== mc.__tgdlAppColor) {
                corner.style.fill = mc.__tgdlAppColor;
            }
        });
    }
    // Right column width varies (25vw / 26.5rem) and it overlays or pushes the middle
    // column depending on window width — measure the real overlap instead of guessing.
    function measureRc(){
        var mid = document.getElementById('MiddleColumn');
        var col = document.getElementById('RightColumn');
        var v = 0;
        if (mid && col) {
            var m = mid.getBoundingClientRect(), r = col.getBoundingClientRect();
            if (r.width) v = Math.max(0, Math.round(m.right - r.left));
            if (v > m.width - 200) v = 0;   // full-screen overlay (narrow layout): leave TG alone
        }
        document.documentElement.style.setProperty('--tgdl-rc', v + 'px');
    }
    var _rcTicks = 0, _rcRaf = 0, _rcOpen = null;
    // Follow the panel while it slides so widths don't snap a frame late.
    function rcFollow(){
        if (window.__twdVisualActive === false) return;
        _rcTicks = 1;
        if (_rcRaf) return;
        _rcRaf = requestAnimationFrame(function step(){
            if (window.__twdVisualActive === false) { _rcTicks = 0; _rcRaf = 0; return; }
            measureRc();
            _rcRaf = (--_rcTicks > 0) ? requestAnimationFrame(step) : 0;
        });
    }
    function syncRightColumn(){
        try{
            const main = document.getElementById('Main');
            const open = (main && main.classList.contains('right-column-open')) || document.body.classList.contains('right-column-open') || document.documentElement.classList.contains('right-column-open');
            document.documentElement.classList.toggle('_tg_right_open', !!open);
            if(main) main.classList.toggle('_tg_right_open', !!open);
            if (open !== _rcOpen) { _rcOpen = open; rcFollow(); }
        }catch(e){}
    }
    document.addEventListener('transitionrun',function(e){
        if(!e.target.matches?.('#RightColumn,#MiddleColumn')||e.propertyName!=='transform')return;
        rcFollow();
        _rcTicks=40;
    },true);
    document.addEventListener('transitionend',function(e){
        if(e.target.matches?.('#RightColumn,#MiddleColumn'))rcFollow();
    },true);
    var _msgRaf = 0, _observedList = null;
    var dirtyRows = new Set(), fullRefresh = false;
    function queueRow(row) {
        if (!row || fullRefresh || window.__twdVisualActive === false) return;
        dirtyRows.add(row);
        scheduleMessageRefresh(false);
    }
    var _messageObserver = new MutationObserver(function(records) {
        if (fullRefresh || window.__twdVisualActive === false) return;
        for (var record of records) {
            var target = record.target;
            if (record.type === 'attributes' && target === _observedList) {
                scheduleMessageRefresh();
                return;
            }
            var row = target.closest('.Message');
            if (row) {
                queueRow(row);
            } else {
                record.addedNodes.forEach(function(node) {
                    if (node.nodeType !== 1) return;
                    if (node.matches('.Message')) queueRow(node);
                    else node.querySelectorAll('.Message').forEach(queueRow);
                });
            }
        }
    });
    var _layoutMain = null;
    var _layoutObserver = new MutationObserver(function(){ if(window.__twdVisualActive!==false)syncRightColumn(); });
    function refreshMessages(){
        var list = _observedList;
        var full = fullRefresh;
        fullRefresh = false;
        var rows = Array.from(dirtyRows).filter(function(row){return list?.contains(row);});
        dirtyRows.clear();
        if(window.__twdVisualActive===false || !list?.isConnected)return;
        if (full) {
            try{ensureStyles();}catch(_){}
            applyPrivateClass();
            rows = list.querySelectorAll('.Message');
        }
        injectAvatars(list, rows);
        // Complete all DOM writes before reading media geometry.
        var roots = full ? [list] : rows.filter(function(row){return row.classList.contains('own');});
        roots.forEach(ensureOwnMediaAppendix);
        roots.forEach(recolorAppendixes);
    }
    function scheduleMessageRefresh(full){
        if(window.__twdVisualActive===false)return;
        if(full !== false)fullRefresh = true;
        if(_msgRaf)return;
        _msgRaf=requestAnimationFrame(function(){_msgRaf=0;refreshMessages();});
    }
    function bindMessageObserver(){
        var list=document.querySelector('#MiddleColumn .MessageList');
        if(list===_observedList)return;
        dirtyRows.clear();
        _messageObserver.disconnect();_observedList=list||null;
        if(list)_messageObserver.observe(list,{childList:true,subtree:true,attributes:true,attributeFilter:['class','src']});
        scheduleMessageRefresh();
    }
    function bindLayoutObserver(){
        var main=document.getElementById('Main');
        if(main===_layoutMain)return;
        _layoutObserver.disconnect();_layoutMain=main||null;
        _layoutObserver.observe(document.documentElement,{attributes:true,attributeFilter:['class']});
        if(document.body)_layoutObserver.observe(document.body,{attributes:true,attributeFilter:['class']});
        if(main)_layoutObserver.observe(main,{attributes:true,attributeFilter:['class']});
    }
    function onMediaReady(e){
        var t=e.target;
        if(!t?.closest || t.closest('.custom-message-avatar'))return;
        if(_observedList?.contains(t))queueRow(t.closest('.Message'));
        else if(t.matches('img') && t.closest('.MiddleHeader .Avatar,#Settings .ProfileInfo,.MenuItem.account-menu-item'))scheduleMessageRefresh();
    }
    document.addEventListener('load',onMediaReady,true);
    document.addEventListener('loadeddata',onMediaReady,true);
    window.addEventListener('resize',function(){try{rcFollow();scheduleMessageRefresh();}catch(e){}});
    function refreshBindings(){bindMessageObserver();bindLayoutObserver();scheduleMessageRefresh();syncRightColumn();rcFollow();}
    function onNav(){
        applyPrivateClass();
        refreshBindings();
        setTimeout(function(){if(window.__twdVisualActive!==false)refreshBindings();},350);
    }

    // TG switches chats via pushState (no hashchange). Keep the synchronous class update,
    // then let actual DOM mutations drive avatar/media work instead of a 150ms polling burst.
    ['pushState','replaceState'].forEach(function(k){
        var orig=history[k];
        if(typeof orig!=='function'||orig.__twdDesktopLikeWrapped)return;
        function wrapped(){var result=orig.apply(this,arguments);try{onNav();}catch(e){}return result;}
        wrapped.__twdDesktopLikeWrapped=true;history[k]=wrapped;
    });
    window.addEventListener('popstate',onNav);
    window.addEventListener('hashchange',onNav);
    window.addEventListener('__twd_window_state',function(e){
        if(e.detail&&e.detail.active){refreshBindings();return;}
        dirtyRows.clear();fullRefresh=false;
        if(_msgRaf){cancelAnimationFrame(_msgRaf);_msgRaf=0;}
        if(_rcRaf){cancelAnimationFrame(_rcRaf);_rcRaf=0;_rcTicks=0;}
    });
    refreshBindings();
    setInterval(function(){if(window.__twdVisualActive!==false)refreshBindings();},10000);
    };
})();
