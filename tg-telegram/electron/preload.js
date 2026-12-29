'use strict';
const { contextBridge, ipcRenderer } = require('electron');

let _proxyBootstrap = { active: false, domains: [], revision: 0 };
let _historyBootstrap = { showDeleted: false, keepOwnDeleted: false, showDisappearing: false, saveDeleted: false, saveDisappearing: false, editHistory: false, savePublic: false, scope: 'client' };
let _privacyBootstrap = {
    noReadReceipts: false, noTyping: false,
    noReadForceOn: [], noReadForceOff: [], noTypingForceOn: [], noTypingForceOff: [],
};
try { const boot = ipcRenderer.sendSync('get_proxy_bootstrap'); if (boot && typeof boot === 'object') _proxyBootstrap = boot; } catch (_) {}
try { const boot = ipcRenderer.sendSync('get_history_bootstrap'); if (boot && typeof boot === 'object') _historyBootstrap = boot; } catch (_) {}
try { const boot = ipcRenderer.sendSync('get_privacy_bootstrap'); if (boot && typeof boot === 'object') _privacyBootstrap = boot; } catch (_) {}

const _proxyChannelBytes = new Uint8Array(16);
crypto.getRandomValues(_proxyChannelBytes);
const _proxyChannelName = '__twd_proxy_' + Array.from(_proxyChannelBytes, b => b.toString(16).padStart(2, '0')).join('');
let _proxyChannel = null;
try {
    _proxyChannel = new BroadcastChannel(_proxyChannelName);
    _proxyChannel.onmessage = (event) => {
        const data = event && event.data;
        if (data && data.__twdProxyHello === true) {
            try { _proxyChannel.postMessage({ __twdProxyConfig: _proxyBootstrap, __twdPrivacyConfig: _privacyBootstrap }); } catch (_) {}
        }
    };
} catch (_) {}

function publishProxyState(payload) {
    _proxyBootstrap = payload && typeof payload === 'object' ? payload : _proxyBootstrap;
    try {
        if (_proxyChannel) _proxyChannel.postMessage({ __twdProxyConfig: _proxyBootstrap });
    } catch (_) {}
}
ipcRenderer.on('proxy-state-changed', (_e, payload) => publishProxyState(payload));
function publishPrivacyState(payload) {
    _privacyBootstrap = payload && typeof payload === 'object' ? payload : _privacyBootstrap;
    try {
        if (_proxyChannel) _proxyChannel.postMessage({ __twdPrivacyConfig: _privacyBootstrap });
    } catch (_) {}
    try {
        contextBridge.executeInMainWorld({
            func: state => {
                try { window.dispatchEvent(new CustomEvent('__twd_privacy_config', { detail: state })); } catch (_) {}
            },
            args: [{
                noReadReceipts: _privacyBootstrap.noReadReceipts === true,
                noTyping: _privacyBootstrap.noTyping === true,
                noReadForceOn: _privacyBootstrap.noReadForceOn || [],
                noReadForceOff: _privacyBootstrap.noReadForceOff || [],
                noTypingForceOn: _privacyBootstrap.noTypingForceOn || [],
                noTypingForceOff: _privacyBootstrap.noTypingForceOff || [],
            }],
        });
    } catch (_) {}
}
ipcRenderer.on('privacy-state-changed', (_e, payload) => publishPrivacyState(payload));

try {
    contextBridge.executeInMainWorld({
        func: (proxyChannelName, historyConfig) => {
            function historyEnabled() {
                const c = historyConfig || {};
                return c.showDeleted === true || c.showDisappearing === true ||
                    c.saveDeleted === true || c.saveDisappearing === true || c.editHistory === true;
            }
            window.addEventListener('__twd_history_config', e => {
                historyConfig = Object.assign({}, historyConfig || {}, e.detail || {});
            });
            const HISTORY_MAX_RECORDS = 5000;
            const historyTracked = new Map();
            const historyByMessageId = new Map();
            const historyDeletedByChat = new Map();
            const historyDeletedOrder = [];
            // A unique query per renderer boot prevents Chromium/Telegram's service worker
            // from reusing an older already-patched transport worker after an app update.
            const proxyWorkerNonce = Date.now().toString(36) + Math.random().toString(36).slice(2);
            function historyActiveChatId() {
                try {
                    const match = String(location.hash || '').match(/#(-?\d+)/);
                    if (match) return match[1];
                    const avatar = document.querySelector('#MiddleColumn .MiddleHeader .Avatar[data-peer-id]');
                    const peerId = avatar && avatar.getAttribute('data-peer-id');
                    return peerId ? String(peerId) : '';
                } catch (_) { return ''; }
            }
            function historyIsPrivate(chatId) {
                try { return BigInt(String(chatId)) > 0n; } catch (_) { return false; }
            }
            function historyChatAllowed(chatId) {
                if (historyIsPrivate(chatId)) return true;
                try { return BigInt(String(chatId)) < 0n && historyConfig && historyConfig.savePublic === true; }
                catch (_) { return false; }
            }
            function historyMessageText(message) {
                try {
                    const text = message && message.content && message.content.text;
                    return String(text && text.text != null ? text.text : '');
                } catch (_) { return ''; }
            }
            function historyIsEphemeral(message) {
                try {
                    return Number(message && message.ttl) > 0 || Number(message && message.ttlExpiresIn) > 0 || !!(message && message.selfDestructType);
                } catch (_) { return false; }
            }
            function historyKey(chatId, messageId) {
                return String(chatId) + ':' + String(messageId);
            }
            function historyIsServerMessageId(messageId) {
                return Number.isInteger(Number(messageId));
            }
            function historyEmit(detail) {
                if (!historyEnabled() || !detail) return;
                const q = window.__twdHistoryUpdateQueue || (window.__twdHistoryUpdateQueue = []);
                q.push(detail);
                if (q.length > 1500) q.splice(0, q.length - 1500);
                try { window.dispatchEvent(new CustomEvent('__twd_history_update', { detail })); } catch (_) {}
            }
            function historyDomSnapshot(chatId, messageId) {
                try {
                    if (!historyIsServerMessageId(messageId) || historyActiveChatId() !== String(chatId)) return null;
                    const selector = '#MiddleColumn .Message[data-message-id="' + CSS.escape(String(messageId)) + '"]';
                    const node = document.querySelector(selector);
                    if (!node) return null;
                    const candidates = ['.message-text','.text-content','.TranslatableMessage','.message-content .content-inner','.message-content .caption'];
                    let text = '';
                    for (const sel of candidates) {
                        const el = node.querySelector(sel);
                        if (el && String(el.innerText || el.textContent || '').trim()) {
                            text = String(el.innerText || el.textContent || '').trim();
                            break;
                        }
                    }
                    return { chatId: String(chatId), messageId: String(messageId), text, outgoing: node.classList.contains('own'), timestamp: Date.now() };
                } catch (_) { return null; }
            }
            function historyRemember(item) {
                if (!item || !item.chatId || !item.messageId || !historyIsServerMessageId(item.messageId)) return;
                const key = historyKey(item.chatId, item.messageId);
                historyTracked.set(key, item);
                historyByMessageId.set(String(item.messageId), key);
                if (historyTracked.size > HISTORY_MAX_RECORDS) {
                    const first = historyTracked.keys().next().value;
                    const old = historyTracked.get(first);
                    historyTracked.delete(first);
                    if (old && historyByMessageId.get(String(old.messageId)) === first) historyByMessageId.delete(String(old.messageId));
                }
            }
            function historyTrackMessage(update) {
                if (!historyEnabled() || !update || (update['@type'] !== 'newMessage' && update['@type'] !== 'updateMessage')) return;
                const message = update.message;
                if (!message || !message.content) return;
                const chatId = String(update.chatId != null ? update.chatId : message.chatId != null ? message.chatId : '');
                const messageId = String(update.id != null ? update.id : message.id != null ? message.id : '');
                if (!chatId || !messageId || !historyChatAllowed(chatId) || !historyIsServerMessageId(messageId)) return;
                const active = historyActiveChatId();
                const key = historyKey(chatId, messageId);
                let previous = historyTracked.get(key);
                if (!previous && update['@type'] === 'updateMessage' && update.isFromNew !== true && active === chatId) previous = historyDomSnapshot(chatId, messageId);
                const current = { chatId, messageId, text: historyMessageText(message), ephemeral: historyIsEphemeral(message), outgoing: message.isOutgoing === true || message.is_outgoing === true, timestamp: Date.now() };
                historyRemember(current);
                historyEmit({
                    kind: (update['@type'] === 'newMessage' || update.isFromNew === true) ? 'new' : 'edit',
                    chatId,
                    messageId,
                    text: current.text,
                    oldText: previous ? String(previous.text || '') : null,
                    ephemeral: current.ephemeral === true,
                    outgoing: current.outgoing === true,
                    timestamp: current.timestamp
                });
            }
            // Copy-on-write along changed paths only: tt-global-state is megabytes and is saved often.
            function historyScrubState(value) {
                if (!value || !value.messages || !value.messages.byChatId || !historyDeletedByChat.size) return value;
                const has = (obj, key) => !!obj && Object.prototype.hasOwnProperty.call(obj, key);
                let byChatId = null;
                historyDeletedByChat.forEach((ids, chatId) => {
                    const bucket = value.messages.byChatId[chatId];
                    if (!bucket) return;
                    let nextBucket = null;
                    const editBucket = () => nextBucket || (nextBucket = Object.assign({}, bucket));
                    ['byId', 'ephemeralById'].forEach((field) => {
                        let out = null;
                        ids.forEach((mid) => {
                            if (!has(bucket[field], mid)) return;
                            if (!out) out = Object.assign({}, bucket[field]);
                            delete out[mid];
                        });
                        if (out) editBucket()[field] = out;
                    });
                    let threads = null;
                    Object.keys(bucket.threadsById || {}).forEach((threadId) => {
                        const thread = bucket.threadsById[threadId];
                        if (!thread) return;
                        const local = thread.localState || {};
                        let nextThread = null, nextLocal = null;
                        ['listedIds','lastViewportIds','pinnedIds'].forEach((name) => {
                            if (!Array.isArray(local[name])) return;
                            const kept = local[name].filter((id) => !ids.has(String(id)));
                            if (kept.length === local[name].length) return;
                            if (!nextLocal) nextLocal = Object.assign({}, local);
                            nextLocal[name] = kept;
                        });
                        if (nextLocal) nextThread = Object.assign({}, thread, { localState: nextLocal });
                        if (thread.threadInfo && ids.has(String(thread.threadInfo.lastMessageId))) {
                            nextThread = nextThread || Object.assign({}, thread);
                            nextThread.threadInfo = Object.assign({}, thread.threadInfo, { lastMessageId: undefined });
                        }
                        if (!nextThread) return;
                        if (!threads) threads = Object.assign({}, bucket.threadsById);
                        threads[threadId] = nextThread;
                    });
                    if (threads) editBucket().threadsById = threads;
                    if (!nextBucket) return;
                    if (!byChatId) byChatId = Object.assign({}, value.messages.byChatId);
                    byChatId[chatId] = nextBucket;
                });
                if (!byChatId) return value;
                return Object.assign({}, value, { messages: Object.assign({}, value.messages, { byChatId }) });
            }
            function historyScrubPersisted() {
                if (!historyConfig || (!historyConfig.showDeleted && !historyConfig.showDisappearing) || !historyDeletedByChat.size) return;
                try {
                    const req = indexedDB.open('tt-data');
                    req.onsuccess = function() {
                        const db = req.result;
                        let tx;
                        try { tx = db.transaction('store', 'readwrite'); } catch (_) { try { db.close(); } catch (_) {} return; }
                        const cursor = tx.objectStore('store').openCursor();
                        cursor.onsuccess = function() {
                            const c = cursor.result;
                            if (!c) return;
                            if (/^tt-global-state(?:_\d+)?$/.test(String(c.key || ''))) {
                                const next = historyScrubState(c.value);
                                if (next !== c.value) {
                                    try { c.update(next); } catch (_) {}
                                }
                            }
                            c.continue();
                        };
                        tx.oncomplete = tx.onerror = function() { try { db.close(); } catch (_) {} };
                    };
                } catch (_) {}
            }
            function historyMarkDeleted(item) {
                if (!item) return;
                const chatId = String(item.chatId), messageId = String(item.messageId);
                let set = historyDeletedByChat.get(chatId);
                if (!set) historyDeletedByChat.set(chatId, set = new Set());
                if (set.has(messageId)) return;
                set.add(messageId);
                historyDeletedOrder.push({ chatId, messageId });
                while (historyDeletedOrder.length > HISTORY_MAX_RECORDS) {
                    const old = historyDeletedOrder.shift();
                    const oldSet = historyDeletedByChat.get(old.chatId);
                    if (!oldSet) continue;
                    oldSet.delete(old.messageId);
                    if (!oldSet.size) historyDeletedByChat.delete(old.chatId);
                }
            }
            function historyProtectDelete(update) {
                if (!historyConfig || !update || !Array.isArray(update.ids)) return true;
                const active = historyActiveChatId();
                const explicitChat = update.chatId != null ? String(update.chatId) : '';
                if (explicitChat && !historyChatAllowed(explicitChat)) return true;
                const captured = [];
                const remaining = [];
                let blockedAny = false;
                update.ids.forEach((rawId) => {
                    const messageId = String(rawId);
                    if (!historyIsServerMessageId(messageId)) {
                        remaining.push(rawId);
                        return;
                    }
                    let item = null;
                    if (explicitChat) {
                        const key = historyKey(explicitChat, messageId);
                        item = historyTracked.get(key) || null;
                        if (!item && active === explicitChat) item = historyDomSnapshot(explicitChat, messageId);
                    } else {
                        const key = historyByMessageId.get(messageId);
                        item = key ? historyTracked.get(key) || null : null;
                        if (!item && active) item = historyDomSnapshot(active, messageId);
                    }
                    // Own messages disappear like in stock Telegram unless the user keeps them.
                    if (!item || !historyChatAllowed(item.chatId) || (item.outgoing === true && historyConfig.keepOwnDeleted !== true)) {
                        remaining.push(rawId);
                        return;
                    }
                    const ephemeral = item.ephemeral === true;
                    const show = ephemeral ? historyConfig.showDisappearing === true : historyConfig.showDeleted === true;
                    const block = show && active === String(item.chatId);
                    historyRemember(item);
                    if (block) {
                        blockedAny = true;
                        historyMarkDeleted(item);
                    } else {
                        remaining.push(rawId);
                    }
                    captured.push({ chatId: String(item.chatId), messageId, text: String(item.text || ''), ephemeral, outgoing: item.outgoing === true, timestamp: Date.now() });
                });
                if (captured.length) {
                    historyEmit({ kind: 'delete', items: captured, timestamp: Date.now() });
                    if (blockedAny) queueMicrotask(historyScrubPersisted);
                }
                update.ids = remaining;
                return remaining.length > 0;
            }
            function historyHandleWorkerMessage(event) {
                if (!historyEnabled()) return;
                const payloads = event && event.data && event.data.payloads;
                if (!Array.isArray(payloads)) return;
                payloads.forEach((payload) => {
                    if (!payload || payload.type !== 'updates' || !Array.isArray(payload.updates)) return;
                    const kept = [];
                    payload.updates.forEach((update) => {
                        if (!update || typeof update !== 'object') {
                            kept.push(update);
                            return;
                        }
                        if (update['@type'] === 'newMessage' || update['@type'] === 'updateMessage') historyTrackMessage(update);
                        if (update['@type'] === 'deleteMessages' && !historyProtectDelete(update)) return;
                        kept.push(update);
                    });
                    payload.updates = kept;
                });
            }
            if (window.IDBObjectStore && !window.__twdHistoryIdbPut) {
                try {
                    const nativePut = IDBObjectStore.prototype.put;
                    const wrappedPut = function(value, key) {
                        if (/^tt-global-state(?:_\d+)?$/.test(String(key || ''))) value = historyScrubState(value);
                        return nativePut.call(this, value, key);
                    };
                    Object.defineProperty(window, '__twdHistoryIdbPut', { value: wrappedPut });
                    IDBObjectStore.prototype.put = wrappedPut;
                } catch (_) {}
            }
            const NativeWorker = window.Worker;
            if (NativeWorker && !window.__twdNativeWorker) {
                const effects = new Set();
                const limits = { fps_active: 90, fps_inactive: 30, fps_background: 1 };
                const idleMs = 3000;
                let lastInput = performance.now(), timer, visualRate, interactive;
                function applyFrameLimits(settings) {
                    for (const key of Object.keys(limits)) {
                        const value = settings?.[key];
                        if (Number.isInteger(value) && value >= 1 && value <= 360) limits[key] = value;
                    }
                    updateVisualRate();
                }
                document.addEventListener('DOMContentLoaded', () => {
                    const bridge = window.tgBridge;
                    if (!bridge) return;
                    bridge.onSettingsChanged(applyFrameLimits);
                    bridge.invoke('get_settings').then(applyFrameLimits).catch(() => {});
                }, { once: true });
                function updateVisualRate() {
                    // Chromium can keep the hidden flag after Windows restores focus.
                    const hidden = window.__twdVisualActive === false || (document.hidden && !document.hasFocus());
                    const remaining = idleMs - (performance.now() - lastInput);
                    // Distinct modes can have the same configured rate.
                    interactive = !hidden && remaining > 0 && document.hasFocus();
                    const rate = hidden ? limits.fps_background : interactive ? limits.fps_active : limits.fps_inactive;
                    if (interactive && timer === undefined) {
                        timer = setTimeout(() => {
                            timer = undefined;
                            updateVisualRate();
                        }, Math.ceil(remaining));
                    }
                    if (rate === visualRate) return;
                    visualRate = rate;
                    window.__twdVisualRate = rate;
                    window.__twdPageClock?.setRate(rate);
                    for (const ref of effects) {
                        const worker = ref.deref();
                        if (worker) worker.postMessage({ __twdVisualRate: rate });
                        else effects.delete(ref);
                    }
                }
                function resumeEffects() {
                    if (!interactive && !document.hasFocus()) return;
                    lastInput = performance.now();
                    if (!interactive) updateVisualRate();
                }
                const passive = { capture: true, passive: true };
                for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchmove', 'resize']) {
                    window.addEventListener(type, resumeEffects, passive);
                }
                window.addEventListener('focus', event => { if (event.isTrusted) resumeEffects(); });
                window.addEventListener('blur', () => {
                    lastInput = -Infinity;
                    updateVisualRate();
                });
                document.addEventListener('visibilitychange', event => {
                    if (!event.isTrusted) return;
                    if (!document.hidden) lastInput = performance.now();
                    updateVisualRate();
                });
                window.addEventListener('__twd_window_state', () => {
                    if (window.__twdVisualActive) lastInput = performance.now();
                    updateVisualRate();
                });
                updateVisualRate();
                window.Worker = class RoutedWorker extends NativeWorker {
                    constructor(url, options) {
                        let target = url;
                        let effect = false;
                        try {
                            const u = new URL(String(url), window.location.href);
                            effect = u.origin === 'https://web.telegram.org' &&
                                /^\/a\/(gpuCanvas|snowfall)\.worker-[\w-]+\.js$/.test(u.pathname);
                            if (u.hostname === 'web.telegram.org' && u.pathname.startsWith('/a/') && /\/(?:worker-[^/]+|index\.worker-[^/]+)\.js$/i.test(u.pathname)) {
                                u.searchParams.set('__twd_proxy', '1');
                                u.searchParams.set('__twd_proxy_rev', proxyWorkerNonce);
                                u.searchParams.set('__twd_proxy_channel', proxyChannelName);
                                target = u.toString();
                            }
                        } catch (_) {}
                        super(target, options);
                        if (effect) {
                            const ready = event => {
                                if (!event.data?.__twdVisualClockReady) return;
                                event.stopImmediatePropagation();
                                this.removeEventListener('message', ready, true);
                                effects.add(new WeakRef(this));
                                this.postMessage({ __twdVisualRate: visualRate });
                            };
                            this.addEventListener('message', ready, true);
                        }
                        try { this.addEventListener('message', historyHandleWorkerMessage); } catch (_) {}
                    }
                };
                Object.defineProperty(window, '__twdNativeWorker', { value: NativeWorker });
            }
        }, args: [_proxyChannelName, _historyBootstrap],
    });
} catch (_) {}

// Tracks Electron's window focus for the foreground observer below. This runs in the isolated
// world, so it cannot (and must not) change what Telegram itself reads from document.hidden or
// document.hasFocus(): a page that looks visible while minimized would mark chats as read.
// BrowserWindow starts with show:false, so the window is not focused until Electron says so.
let _tgHasFocus = false;
function _tgWakeForeground() {
    _tgHasFocus = true;
    try { document.dispatchEvent(new Event('visibilitychange')); } catch (e) {}
    try { window.dispatchEvent(new Event('focus')); } catch (e) {}
}
contextBridge.exposeInMainWorld('__tgHiddenCtrl', {
    setHasFocus: (v) => { _tgHasFocus = !!v; },
    wakeForeground: () => _tgWakeForeground(),
});

function _tgInstallForegroundObserver() {
    const body = document.body;
    if (!body || body.__twdForegroundObserver) return;
    body.__twdForegroundObserver = true;
    let coolingDown = false;
    new MutationObserver(() => {
        if (!_tgHasFocus || !body.classList.contains('in-background') || coolingDown) return;
        coolingDown = true;
        queueMicrotask(() => _tgWakeForeground());
        setTimeout(() => { coolingDown = false; }, 250);
    }).observe(body, { attributes: true, attributeFilter: ['class'] });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _tgInstallForegroundObserver, { once: true });
else _tgInstallForegroundObserver();

const TWD_ALLOWED_INVOKE = new Set([
    'get_settings','get_app_info','get_window_state','get_proxy_status','set_proxy_mode','reconnect_proxy','save_proxy_options',
    'refresh_proxy_domains','test_proxy_connectivity','show_notification','preview_notification','save_settings','toggle_devtools','open_url','open_default_apps',
    'open_folder_dialog','get_downloads','bind_download','forget_download','delete_download','cancel_download',
    'open_downloads_folder','open_logs_folder','open_download_folder','open_download_file','clear_cache','fetch_changelog','fetch_changelog_structured',
    'check_update_manual','skip_version','download_update','get_addons','delete_addon','toggle_addon','apply_addons','apply_features','prepare_extended_pins',
    'show_viewer_context_menu','open_addons_folder','report_lang','get_tray_base',
    'set_notifications_count','privacy_allow_read_once'
]);
function twdInvoke(cmd, args) {
    if (!TWD_ALLOWED_INVOKE.has(cmd)) return Promise.reject(new Error('IPC command is not allowed'));
    if (cmd === 'privacy_allow_read_once') {
        let peerId = '';
        try {
            const raw = String(args && args.peerId || '');
            if (/^-?\d{1,24}$/.test(raw)) peerId = raw;
        } catch (_) {}
        try {
            if (_proxyChannel) _proxyChannel.postMessage({ __twdPrivacyAllowReadOnce: peerId });
        } catch (_) {}
        return Promise.resolve({ ok: true });
    }
    return ipcRenderer.invoke(cmd, args || {});
}

// The isolated world sees only real input (isTrusted); the page cannot fake it.
const BLOB_SAVE_GESTURE_MS = 2 * 60 * 1000;
let _lastTrustedInputAt = 0;
for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, (e) => { if (e.isTrusted) _lastTrustedInputAt = Date.now(); }, true);
}

// Asks through the in-app modal; a page-faked click cannot confirm, only trusted input after it opened.
let _saveAskSeq = 0;
function askSaveInApp(filename) {
    return new Promise(resolve => {
        const id = ++_saveAskSeq, askedAt = Date.now();
        let shown = false;
        const onShown = e => { if (e.detail && e.detail.id === id) shown = true; };
        const onAnswer = e => {
            if (!e.detail || e.detail.id !== id) return;
            done(e.detail.ok === true && _lastTrustedInputAt > askedAt ? 'save' : 'cancel');
        };
        const done = v => { window.removeEventListener('__twd_save_ask_shown', onShown); window.removeEventListener('__twd_save_answer', onAnswer); resolve(v); };
        window.addEventListener('__twd_save_ask_shown', onShown);
        window.addEventListener('__twd_save_answer', onAnswer);
        try { window.dispatchEvent(new CustomEvent('__twd_save_ask', { detail: { id, filename: String(filename || 'file') } })); } catch (_) {}
        setTimeout(() => { if (!shown) done('unavailable'); }, 1500);
    });
}

async function twdSaveBlob(blobUrl, filename) {
    let userInitiated = _lastTrustedInputAt > 0 && Date.now() - _lastTrustedInputAt < BLOB_SAVE_GESTURE_MS;
    const url = String(blobUrl || '');
    if (!url.startsWith('blob:')) return { error: 'invalid-url' };

    let response;
    try {
        response = await fetch(url);
    } catch (e) {
        return { error: e && e.message ? e.message : 'blob-fetch-failed' };
    }
    if (!response || !response.ok || !response.body) return { error: 'blob-fetch-failed' };

    if (!userInitiated) {
        const answer = await askSaveInApp(filename);
        if (answer === 'cancel') { try { response.body.cancel(); } catch (_) {} return { error: 'cancelled' }; }
        userInitiated = answer === 'save';
    }

    const totalHeader = Number(response.headers.get('content-length'));
    const total = Number.isSafeInteger(totalHeader) && totalHeader >= 0 ? totalHeader : 0;
    const begin = await ipcRenderer.invoke('begin_blob_save', {
        filename: String(filename || 'file'),
        total,
        userInitiated,
    });
    if (!begin || begin.error || !begin.streamId) return begin || { error: 'stream-start-failed' };

    const streamId = String(begin.streamId);
    const reader = response.body.getReader();
    const MAX_IPC_CHUNK = 1024 * 1024;

    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            const view = next.value;
            for (let offset = 0; offset < view.byteLength; offset += MAX_IPC_CHUNK) {
                const end = Math.min(view.byteLength, offset + MAX_IPC_CHUNK);
                const chunk = view.buffer.slice(view.byteOffset + offset, view.byteOffset + end);
                const result = await ipcRenderer.invoke('append_blob_chunk', { streamId, chunk });
                if (!result || result.error) throw new Error(result && result.error || 'stream-write-failed');
            }
        }
        return await ipcRenderer.invoke('finish_blob_save', { streamId });
    } catch (e) {
        try { await ipcRenderer.invoke('abort_blob_save', { streamId }); } catch (_) {}
        return { error: e && e.message ? e.message : 'blob-stream-failed' };
    } finally {
        try { reader.releaseLock(); } catch (_) {}
    }
}

contextBridge.exposeInMainWorld('tgBridge', {
    invoke: twdInvoke,
    saveBlob: twdSaveBlob,
    onDownloadEvent: (cb) => { ipcRenderer.on('download-event', (_e, data) => cb(data)); },

    onSettingsChanged: (cb) => { ipcRenderer.on('settings-changed', (_e, data) => cb(data)); },
    onWindowStateChanged: (cb) => { ipcRenderer.on('window-state-changed', (_e, data) => cb(data)); },

    onUpdateAvailable: (cb) => { ipcRenderer.on('update-available', (_e, data) => cb(data)); },
    onUpdateProgress: (cb) => { ipcRenderer.on('update-download-progress', (_e, data) => cb(data)); },
    onUpdateDone: (cb) => { ipcRenderer.on('update-download-done', (_e, data) => cb(data)); },
});
