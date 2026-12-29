'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const read = name => fs.readFileSync(path.join(__dirname, '../electron', name), 'utf8');

test('viewer context menus classify video posters and photos by the clicked media', async () => {
    const source = read('inject/ui/bootstrap.js');
    const start = source.indexOf("document.addEventListener('contextmenu'");
    const menus = [];
    let invokeMenu;
    class Menu {
        items = [];
        insert(index, item) { this.items.splice(index, 0, item); }
        append(item) { this.items.push(item); }
        popup({ callback }) {
            menus.push(this.items.map(item => item.label || item.type));
            callback?.();
            this.items.find(item => item.label === 'Save video')?.click();
        }
    }
    const ipc = read('ipc.cjs');
    const menuStart = ipc.indexOf("handle('show_viewer_context_menu'");
    vm.runInNewContext(ipc.slice(menuStart, ipc.indexOf('\n    });', menuStart) + 8), {
        handle: (_, handler) => { invokeMenu = handler; },
        getWindow: () => ({ getContentBounds: () => ({ width: 100, height: 100 }) }),
        Menu, MenuItem: class { constructor(options) { Object.assign(this, options); } },
        _uiLang: 'en', isSafeImageResourceUrl: url => url === 'blob:photo',
        normalizeDownloadId: Number, state: { downloads: [{ id: 33, path: 'saved-media' }] },
        fs: { existsSync: () => true }, setImmediate,
    });
    let listener;
    let action;
    let clicks = 0;
    const button = { disabled: false, click: () => { clicks++; } };
    vm.runInNewContext(source.slice(start, source.indexOf('\n}, true);', start) + 10), {
        document: { addEventListener: (_, handler) => { listener = handler; } },
        window: { __tgdl: { viewerDownloadButton: () => button, viewerDownloadId: () => 33 } },
        INV: (name, options) => {
            assert.equal(name, 'show_viewer_context_menu');
            if (options.mediaType === 'video') assert.equal(options.srcURL, '');
            return action = Promise.resolve(invokeMenu({}, options));
        },
    });
    const clickMedia = async ({ video = false, insidePlayer = false, active = true, protectedMedia = false, photo = true } = {}) => {
        const content = {
            closest: () => active ? {} : null,
            querySelector: selector => (selector.includes('VideoPlayer') ? video : protectedMedia) ? {} : null,
        };
        const image = { src: 'blob:photo', matches: selector => selector.startsWith('.MediaViewerContent') && photo };
        const target = { isConnected: true, closest: selector => ({
            '#MediaViewer .MediaViewerContent': content,
            img: image,
            '.VideoPlayer, video': insidePlayer ? {} : null,
        })[selector] };
        let prevented = false;
        action = null;
        listener({ target, preventDefault: () => { prevented = true; }, stopImmediatePropagation() {} });
        await action;
        assert.equal(prevented, true);
    };
    await clickMedia({ video: true });
    await clickMedia({ insidePlayer: true });
    await clickMedia({ insidePlayer: true, protectedMedia: true });
    await clickMedia({ active: false });
    await clickMedia({ protectedMedia: true });
    await clickMedia({ photo: false });
    await clickMedia();
    assert.deepEqual(menus, [
        ['Save video', 'separator', 'Open folder'],
        ['Save video', 'separator', 'Open folder'],
        ['Save video', 'separator', 'Open folder'],
        ['Save image', 'Copy image', 'separator', 'Open folder'],
    ]);
    assert.equal(clicks, 3, 'video saves use the active viewer download button');
});

test('viewer video downloads send the original media through Telegram on desktop and compact layouts', () => {
    const { patchTelegramViewerDownload } = require('../electron/tg-viewer-download-patch.cjs');
    const source = [
        '(function toolbar({item:e,isVideo:n,isProtected:o,media:m,compact:t}){',
        'let{downloadMedia:d,cancelMediaDownload:c}=actions,a=false,r=e?.message;',
        'const click=()=>{m&&(a?c({media:m}):d({media:m,originMessage:r}))};',
        'function option(){if(!(o||e?.type===`standalone`))return e?.type!==`sponsoredMessage`&&(n?{click}:{photo:true})}',
        'if(t){let items=[];o||(n?items.push({click}):items.push({photo:true}));',
        'return {className:`MediaViewerActions-mobile`,items}}return option()})',
    ].join('');
    const saved = [];
    const patched = patchTelegramViewerDownload(source);
    assert.equal(patchTelegramViewerDownload(patched), patched);
    const actions = { downloadMedia: payload => saved.push(payload) };
    const toolbar = vm.runInNewContext(patched, { actions });
    const media = { id: 'video-file', size: 123456, mediaType: 'video' };
    const message = { id: 4, noForwards: true };
    const download = { item: { type: 'message', message }, isVideo: true, isProtected: true, media };
    toolbar(download).click();
    toolbar({ ...download, compact: true }).items[0].click();
    toolbar({ ...download, item: { type: 'standalone' } }).click();
    toolbar({ ...download, item: { type: 'sponsoredMessage' } }).click();
    assert.equal(saved.length, 4);
    assert.ok(saved.every(payload => payload.media === media));
    assert.equal(saved[0].originMessage, message);
    assert.equal(toolbar({ ...download, isVideo: false }), undefined);
    assert.equal(toolbar({ ...download, isVideo: false, compact: true }).items.length, 0);
    assert.equal(toolbar({ ...download, media: undefined }), undefined);
});

test('pending file RPC recovers a silent proxy socket even while another download progresses', async () => {
    let now = 0;
    const timers = new Set();
    class Socket extends EventEmitter {
        static OPEN = 1;
        constructor(url) { super(); this.url = url; this.readyState = 1; this.closed = []; }
        addEventListener(name, fn) { this.on(name, fn); }
        close(code) { this.closed.push(code); this.readyState = 3; this.emit('close'); }
    }
    const context = { WebSocket: Socket, URL, URLSearchParams, console: { log() {} },
        Date: { now: () => now }, setInterval: fn => { timers.add(fn); return fn; },
        clearInterval: fn => timers.delete(fn) };
    vm.createContext(context);
    vm.runInContext(read('tg-flowseal-relay-runtime.js')
        .replace('__TWD_PROXY_BOOTSTRAP__', JSON.stringify({ active: true, bridgePort: 1234, bridgeToken: 'test' }))
        .replace('__TWD_PROXY_CHANNEL__', '"test"'), context);
    const silent = new context.WebSocket('wss://kws2-1.web.telegram.org/apiws');
    const active = new context.WebSocket('wss://kws3-1.web.telegram.org/apiws');
    const control = new context.WebSocket('wss://kws2.web.telegram.org/apiws');
    assert.ok(silent.url.startsWith('ws://127.0.0.1:1234/'), 'recovery uses the configured proxy route');
    assert.equal(timers.size, 0, 'idle sockets alone do not start recovery');
    let finish;
    const result = context.__twdInvokeWithMediaRecovery({ className: 'upload.GetFile' }, () => new Promise(r => { finish = r; }));
    now = 11999;
    for (const tick of timers) tick();
    assert.deepEqual(silent.closed, [], 'recovery waits for the full 12-second stall threshold');
    now = 12000;
    active.emit('message');
    for (const tick of timers) tick();
    assert.deepEqual(silent.closed, [4002]);
    assert.deepEqual(active.closed, []);
    assert.deepEqual(control.closed, []);
    finish('file bytes');
    assert.equal(await result, 'file bytes');
    assert.equal(timers.size, 0);
    await assert.rejects(context.__twdInvokeWithMediaRecovery({ className: 'upload.GetFile' }, () => Promise.reject(Error('cancelled'))), /cancelled/);
    assert.equal(timers.size, 0, 'failed/cancelled requests release recovery timers');
});

function setupPopupTest() {
    const windows = [], timers = new Map(), ipcMain = new EventEmitter();
    const screen = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) };
    const popupSession = { protocol: { handle(scheme, handler) { this.scheme = scheme; this.handler = handler; } } };
    class Window extends EventEmitter {
        constructor(options) {
            super(); this.options = options; windows.push(this); this.webContents = new EventEmitter(); this.sent = [];
            this.webContents.send = (channel, item) => this.sent.push(item);
        }
        isDestroyed() { return !!this.dead; }
        destroy() { this.dead = true; this.emit('closed'); }
        loadURL(url) { this.url = url; return Promise.resolve(); }
        isVisible() { return !!this.visible; }
        showInactive() { this.visible = !this.blockShow; }
        setShape() { this.shaped = true; }
        setPosition() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {}
    }
    const module = { exports: {} };
    vm.runInNewContext(read('notification.cjs'), { module, __dirname, process: { env: {} }, console, Response,
        require: name => name === 'electron' ? { BrowserWindow: Window, ipcMain, screen,
            session: { fromPartition: () => popupSession } } : require(name),
        setTimeout: (fn, delay) => { timers.set(fn, delay); return fn; }, clearTimeout: fn => timers.delete(fn) });
    const api = module.exports;
    api.init(() => null);
    const tick = expected => {
        assert.deepEqual([...timers.values()], [expected]);
        const fn = timers.keys().next().value;
        timers.delete(fn);
        fn();
    };
    return { windows, timers, ipcMain, popupSession, api, tick };
}

test('popup retries an unacknowledged notification after a hang and ignores stale acknowledgements', () => {
    const { windows, timers, ipcMain, api, tick } = setupPopupTest();
    api.queueNotification({ title: 'First', peerId: '1' });
    const first = windows[0];
    first.webContents.emit('did-finish-load');
    assert.equal(first.sent.length, 0, 'a document load does not mean the preload is ready for cards');
    ipcMain.emit('notif-ready', { sender: first.webContents });
    const id = first.sent[0].id;
    tick(10000);
    tick(500);
    const second = windows[1];
    assert.ok(first.dead);
    ipcMain.emit('notif-ready', { sender: second.webContents });
    assert.equal(second.sent[0].id, id, 'undelivered notification survives replacement');
    ipcMain.emit('notif-presented', { sender: first.webContents }, { id });
    api.queueNotification({ title: 'Second', peerId: '1' });
    assert.equal(second.sent.length, 1, 'old renderer cannot acknowledge new delivery');
    ipcMain.emit('notif-presented', { sender: second.webContents }, { id });
    assert.equal(second.sent.length, 2);
    second.emit('unresponsive');
    assert.ok(second.dead, 'BrowserWindow unresponsive event triggers recovery');
    tick(500);
    const third = windows[2];
    ipcMain.emit('notif-ready', { sender: third.webContents });
    ipcMain.emit('notif-presented', { sender: third.webContents }, { id: third.sent[0].id });
    assert.equal(timers.size, 0);
});

test('notification health repair does not accumulate permission wrappers over a long session', async () => {
    let nativeCalls = 0;
    const context = {
        Notification: function() {}, navigator: { permissions: {
            query: async () => { nativeCalls++; return { state: 'prompt' }; },
        } }, setInterval: () => 1, setTimeout: () => 1,
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(read('inject/notif-intercept.js'), context);
    const query = context.navigator.permissions.query;
    for (let i = 0; i < 20000; i++) context.__twdNotifRepair();
    assert.equal(context.navigator.permissions.query, query);
    assert.equal((await query({ name: 'camera' })).state, 'prompt');
    assert.equal(nativeCalls, 1);
    assert.equal((await query({ name: 'notifications' })).state, 'granted');
});

test('Telegram notify gate survives a reset hasWebNotifications flag in the current Web A build shape', async () => {
    const { patchTelegramNotifications } = require('../electron/tg-notification-patch.cjs');
    // Shape of Web A's lock chunk as shipped: minifier names differ from older builds (isReaction:n).
    const sample = 'let lu;function A(){return lu||globalThis.state}function I(){return globalThis.actions}' +
        'function S(e,t){typeof e==`object`&&e!==lu&&(lu=e,t?.forceSyncOnIOs&&(globalThis.state=e))}' +
        'function s(e){return e.settings.byKey}function Rt(e,t){return!t.skip}function Ct(){return!0}function Q(){return!0}' +
        'async function Bt(e){return`data:image/png;base64,AA`}' +
        'async function Ut({chat:e,message:t,isReaction:n=!1}){let r=A(),{hasWebNotifications:i}=s(r);if(!Rt(e,t))return;' +
        'let l=Ct();if(!i||!l){return}if(!l||!t.id)return;let f=await Bt(e),{title:p,body:m}={title:`T`,body:`B`};' +
        'if(Q())navigator.serviceWorker?.controller&&navigator.serviceWorker.controller.postMessage({type:`showMessageNotification`,' +
        'payload:{title:p,body:m,icon:f,chatId:e.id,messageId:t.id}});else{let r=I(),i={body:m,icon:f,badge:f,tag:String(t.id)};' +
        'new Notification(p,i)}}globalThis.notify=Ut;export{Ut as g};';
    const patched = patchTelegramNotifications(sample);
    assert.deepEqual({ ...patched, body: undefined },
        { body: undefined, iconPatched: true, sinkPatched: true, gatePatched: true, albumPatched: true, runtimeExposed: true });
    const again = patchTelegramNotifications(patched.body);
    assert.equal(again.body, patched.body);
    assert.equal(again.gatePatched, true);
    assert.equal(again.runtimeExposed, true);

    const delivered = [];
    const context = { setTimeout, Promise, Object,
        navigator: { serviceWorker: { controller: null } },
        state: { settings: { byKey: { hasWebNotifications: false, hasPushNotifications: true } } },
        actions: { updateWebNotificationSettings() {} },
        __twdConsumeSwNotification: m => { delivered.push(m); return true; },
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(patched.body.replace(/export\{[^}]*\};?/, ''), context);
    assert.equal(context.__twdNotifGatePatched, true);
    assert.equal(context.__twdTelegramRuntime.getGlobal(), context.state);
    assert.equal(context.__twdTelegramRuntime.getActions(), context.actions);
    await context.notify({ chat: { id: '5' }, message: { id: 9 } });
    assert.equal(delivered.length, 1, 'a reset hasWebNotifications flag no longer drops the notification');
    const photo = (id, extra = {}, chat = '5', isReaction = false) => context.notify({
        chat: { id: chat }, message: { id, groupedId: '1234567890123456789', ...extra }, isReaction,
    });
    await photo(10, { skip: true });
    await Promise.all(Array.from({ length: 10 }, (_, i) => photo(i + 11)));
    assert.deepEqual(delivered.map(event => event.payload.messageId), [9, 11], 'only the first eligible photo alerts');
    await photo(12, {}, '5', true);
    await photo(21, {}, '6');
    await photo(22, { groupedId: '1234567890123456790' });
    await photo(23, { groupedId: undefined });
    await photo(24, { groupedId: undefined });
    context.state.currentUserId = 'second';
    await photo(25);
    assert.deepEqual(delivered.map(event => event.payload.messageId), [9, 11, 12, 21, 22, 23, 24, 25],
        'reactions, other chats, albums, individual photos and accounts stay independent');
    assert.equal(context.state.settings.byKey.hasWebNotifications, false, 'Telegram state itself is not mutated');
});

test('the next notification gets a fresh popup after idle and a fade-out cannot drop an incoming card', () => {
    const { windows, ipcMain, api, tick } = setupPopupTest();
    api.queueNotification({ title: 'First', peerId: '1' });
    const first = windows[0];
    ipcMain.emit('notif-ready', { sender: first.webContents });
    assert.equal(first.isVisible(), false, 'the window waits for the card geometry');
    ipcMain.emit('notif-shape', { sender: first.webContents }, { count: 1 });
    assert.equal(first.shaped && first.isVisible(), true);
    ipcMain.emit('notif-presented', { sender: first.webContents }, { id: first.sent[0].id });
    api.queueNotification({ title: 'During fade-out', peerId: '1' });
    ipcMain.emit('notif-empty', { sender: first.webContents });
    assert.equal(first.dead, undefined, 'the card already in flight keeps its popup');
    assert.equal(first.isVisible(), true);
    ipcMain.emit('notif-presented', { sender: first.webContents }, { id: first.sent[1].id });
    ipcMain.emit('notif-empty', { sender: first.webContents });
    assert.equal(first.dead, true, 'the native window is retired before any wait or power event');

    api.queueNotification({ title: 'Second', peerId: '2' });
    const second = windows[1];
    assert.ok(second && second !== first, 'next notification builds a fresh popup');
    ipcMain.emit('notif-ready', { sender: second.webContents });
    assert.equal(second.sent[0].title, 'Second');
    second.blockShow = true;
    ipcMain.emit('notif-presented', { sender: second.webContents }, { id: second.sent[0].id });
    assert.equal(second.dead, true, 'renderer acknowledgement cannot retire a card from a hidden window');
    tick(500);
    const retry = windows[2];
    ipcMain.emit('notif-ready', { sender: retry.webContents });
    assert.equal(retry.sent[0].id, second.sent[0].id);
});

test('popup keeps queued notifications when isolated page loads fail repeatedly after idle', async () => {
    const { windows, api, ipcMain, popupSession, tick } = setupPopupTest();
    api.queueNotification({ title: 'after idle' });
    assert.equal(windows[0].options.webPreferences.session, popupSession);
    assert.equal(popupSession.protocol.scheme, 'twd-notification');
    const url = windows[0].url;
    assert.match(await popupSession.protocol.handler({ url }).text(), /notifBridge\.ready\(\)/);
    assert.equal(popupSession.protocol.handler({ url: url + 'other' }).status, 404);
    for (const [index, delay] of [500, 1500, 4000].entries()) {
        const win = windows[index];
        win.webContents.emit('did-fail-load', {}, -20, 'ERR_BLOCKED_BY_CLIENT', url, true);
        if (index === 0) api.queueNotification({ title: 'during recovery' });
        assert.equal(windows.length, index + 1, 'an incoming card cannot bypass retry backoff');
        tick(delay);
    }
    const recovered = windows[3];
    ipcMain.emit('notif-ready', { sender: windows[0].webContents });
    assert.equal(recovered.sent.length, 0);
    ipcMain.emit('notif-ready', { sender: recovered.webContents });
    assert.deepEqual(recovered.sent.map(item => item.title), ['after idle']);
    ipcMain.emit('notif-presented', { sender: recovered.webContents }, { id: recovered.sent[0].id });
    assert.deepEqual(recovered.sent.map(item => item.title), ['after idle', 'during recovery']);
});

test('unread badges count forum threads and retry an unacknowledged update', async () => {
    const source = read('inject/ui/bootstrap.js');
    const start = source.indexOf('waitBody(function installUnreadBadge()');
    const block = source.slice(start, source.indexOf('\n});', start) + 4);
    const thread = unreadCount => ({ readState: { unreadCount } });
    const mutedUntil = Math.floor(Date.now() / 1000) + 3600;
    const state = {
        chats: {
            listIds: { active: ['forum', 'private'], archived: ['archive'] },
            byId: { forum: { isForum: true }, private: { type: 'chatTypePrivate' } },
            topicsInfoById: { forum: { listedTopicIds: [1, 9], topicsById: {
                1: {}, 9: { notifySettings: { mutedUntil } },
            } } },
        },
        messages: { byChatId: {
            forum: { threadsById: { '-1': thread(99), 1: thread(4), 9: thread(6) } },
            private: { threadsById: { '-1': thread(2) } },
            archive: { threadsById: { '-1': thread(10) } },
        } },
    };
    let sync;
    const updates = [];
    vm.runInNewContext(block, {
        waitBody: install => install(), setInterval: fn => { sync = fn; },
        window: { addEventListener() {} }, queueMicrotask() {}, setTimeout: () => 1,
        tgRuntime: { getGlobal: () => state }, loadTrayBaseImage: async () => {},
        makeTrayPng: count => `badge:${count}`,
        INV: async (name, payload) => {
            assert.equal(name, 'set_notifications_count');
            updates.push([payload.count, payload.dataURL]);
            return { ok: updates.length > 1 };
        },
    });
    await sync();
    await sync();
    await sync();
    assert.deepEqual(updates, [[6, 'badge:6'], [6, 'badge:6']]);
    state.messages.byChatId.forum.threadsById[2] = thread(3);
    await sync();
    assert.deepEqual(updates.at(-1), [9, 'badge:9'], 'unread topic outside the currently loaded page');
    state.messages.byChatId.forum.threadsById[2] = thread(0);
    state.messages.byChatId.forum.threadsById[1] = thread(0);
    state.messages.byChatId.private.threadsById['-1'] = thread(0);
    await sync();
    assert.deepEqual(updates.at(-1), [0, null]);
});

test('auto proxy latch is re-tested and released once direct Telegram works again', async () => {
    const Module = require('node:module');
    const origLoad = Module._load, origWs = global.WebSocket, origSetTimeout = global.setTimeout;
    let saved = { proxy_mode: 'auto', proxy_auto_latched: true };
    const timers = [];
    let directWorks = false;
    class FakeWs extends EventEmitter {
        constructor(url) {
            super(); this.url = url;
            queueMicrotask(() => this.emit(directWorks ? 'open' : 'error'));
        }
        addEventListener(name, fn) { this.once(name, fn); }
        close() {}
    }
    Module._load = function (request, ...rest) {
        if (request === 'electron') return { webContents: { getAllWebContents: () => [] }, net: { fetch: () => Promise.reject(new Error('offline')) } };
        if (request.endsWith('settings.cjs')) return { loadSettings: () => Object.assign({}, saved), saveSettings: s => { saved = Object.assign({}, saved, s); } };
        return origLoad.call(this, request, ...rest);
    };
    global.WebSocket = FakeWs;
    global.setTimeout = (fn, ms) => {
        if (ms >= 60 * 1000) { const t = { fn, ms, unref() {} }; timers.push(t); return t; }
        return origSetTimeout(fn, ms);
    };
    const quiet = { log: console.log, warn: console.warn };
    console.log = console.warn = () => {};
    try {
        delete require.cache[require.resolve('../electron/tg-flowseal-route.cjs')];
        const route = require('../electron/tg-flowseal-route.cjs');
        route.installFlowsealWsRoute({ webRequest: { onBeforeRequest() {}, onErrorOccurred() {}, onCompleted() {} } }, saved);
        assert.equal(route.getProxyStatus().active, true);
        const first = timers.pop();
        assert.equal(first.ms, 30 * 60 * 1000);
        await first.fn();
        assert.equal(route.getProxyStatus().active, true, 'still blocked: stay on the proxy');
        const second = timers.pop();
        assert.equal(second.ms, 60 * 60 * 1000, 'failed probes back off');
        directWorks = true;
        await second.fn();
        assert.equal(route.getProxyStatus().active, false, 'direct works: leave the proxy');
        assert.equal(saved.proxy_auto_latched, false);
        assert.equal(timers.length, 0, 'no probe while direct');
    } finally {
        Object.assign(console, quiet);
        global.WebSocket = origWs;
        global.setTimeout = origSetTimeout;
        Module._load = origLoad;
        delete require.cache[require.resolve('../electron/tg-flowseal-route.cjs')];
    }
});

function extractFunctions(source, names) {
    return names.map(name => {
        const start = source.indexOf('    function ' + name + '(');
        assert.ok(start >= 0, name);
        const end = source.indexOf('\n    }\n', start);
        return source.slice(start, end + 7);
    }).join('\n');
}

test('a restored deleted message stays in id order while newer messages arrive', () => {
    class Node {
        constructor(mid) { this.mid = mid == null ? null : String(mid); this.children = []; this.parentNode = null; }
        getAttribute(name) { return name === 'data-message-id' ? this.mid : null; }
        get nextSibling() { const s = this.parentNode && this.parentNode.children; return s ? s[s.indexOf(this) + 1] || null : null; }
        insertBefore(node, ref) {
            moves++;
            if (node.parentNode) node.parentNode.children.splice(node.parentNode.children.indexOf(node), 1);
            const at = ref ? this.children.indexOf(ref) : this.children.length;
            this.children.splice(at < 0 ? this.children.length : at, 0, node);
            node.parentNode = this;
            return node;
        }
        appendChild(node) { return this.insertBefore(node, null); }
        querySelectorAll() {
            const out = [];
            const walk = n => n.children.forEach(c => { if (c.mid != null) out.push(c); walk(c); });
            walk(this);
            return out;
        }
    }
    let moves = 0;
    const source = fs.readFileSync(path.join(__dirname, '../electron/features/message_history.js'), 'utf8');
    const placeDeletedNode = new Function(extractFunctions(source, ['placeDeletedNode']) + '\nreturn placeDeletedNode;')();
    const order = list => list.querySelectorAll().map(n => n.mid).join(',');

    const list = new Node(), group = new Node();
    list.appendChild(group);
    group.appendChild(new Node(10));
    group.appendChild(new Node(11));
    const clone = new Node(12);
    placeDeletedNode(list, clone, '12');
    assert.equal(clone.parentNode, group, 'the copy joins the sender group instead of the container end');
    group.appendChild(new Node(13));
    group.appendChild(new Node(14));
    assert.equal(order(list), '10,11,12,13,14', 'newer messages render below the deleted one');

    list.appendChild(clone);
    assert.equal(order(list), '10,11,13,14,12');
    placeDeletedNode(list, clone, '12');
    assert.equal(order(list), '10,11,12,13,14', 'a misplaced copy is moved back');
    moves = 0;
    placeDeletedNode(list, clone, '12');
    assert.equal(moves, 0, 'a correctly placed copy is left alone, so the observer settles');

    const second = new Node(15);
    group.appendChild(second);
    const third = new Node(16);
    group.appendChild(third);
    moves = 0;
    placeDeletedNode(list, second, '15');
    placeDeletedNode(list, third, '16');
    assert.equal(moves, 0, 'adjacent deleted copies do not reorder each other forever');
});

test('a restored deleted copy does not shift Telegram fast-list inserts in private chats', () => {
    const source = fs.readFileSync(path.join(__dirname, '../electron/features/message_history.js'), 'utf8');
    const row = (id, clone) => ({ id, classList: { contains: c => !!clone && c === '_twd-deleted-clone_' } });
    const nodes = [row(1), row(2, true), row(3)];
    const parent = { __nodes: nodes };
    const nativeChildNodes = function () { return this.__nodes; };
    const shieldFastList = new Function('nativeChildNodes', extractFunctions(source, ['shieldFastList']) + '\nreturn shieldFastList;')(nativeChildNodes);
    shieldFastList(parent);
    // Teact appends the next virtual child (index 2) before parent.childNodes[2].
    assert.equal(parent.childNodes[2], undefined, 'a new last message is appended, not put before the last one');
    assert.deepEqual(Array.from(parent.childNodes, n => n.id), [1, 3]);
    assert.match(source, /placeDeletedNode\(list, node, messageId\);\n\s*shieldFastList\(node\.parentNode\);/);
});

test('forwarding to one chat sends in place like forwarding to several', () => {
    const { patchTelegramForward } = require('../electron/tg-forward-patch.cjs');
    const sample = 'let d=forwardToMultipleChats;ae=Z(()=>{if(C.length){if(C.length===1){let{peerId:e,topicId:n}=C[0];if(e===t){F();return}' +
        'c({chatId:e,topicId:n});return}if(ee.totalStars>0&&!o){O();return}I()}});';
    const patched = patchTelegramForward(sample);
    assert.equal(patched.patched, true);
    assert.match(patched.body, /if\(C\.length===1&&C\[0\]\.peerId===t\)\{F\(\);return\}if\(ee\.totalStars/);
    assert.doesNotMatch(patched.body, /c\(\{chatId:e/);
    assert.equal(patchTelegramForward(patched.body).patched, false, 'an already patched chunk is left alone');
    const live = 'let d=forwardToMultipleChats;pe=Z(()=>{if(k.length){if(k.length===1){let{peerId:e,topicId:n}=k[0];if(e===t){se();return}' +
        'd({chatId:e,topicId:n})}else if(ie.totalStars>0&&!c)P();else{he()}}});';
    assert.equal(patchTelegramForward(live).body,
        'let d=forwardToMultipleChats;pe=Z(()=>{if(k.length){if(k.length===1&&k[0].peerId===t){se();return}if(ie.totalStars>0&&!c)P();else{he()}}});',
        'the current Web A build (if/else shape) is patched too');
    const win = fs.readFileSync(path.join(__dirname, '../electron/window.cjs'), 'utf8');
    assert.match(win, /ASSET_TRANSFORMS = \[[^\]]*injectTelegramForward/);
});

test('own deleted messages vanish unless the user keeps them', () => {
    const source = fs.readFileSync(path.join(__dirname, '../electron/features/message_history.js'), 'utf8');
    const make = cfg => new Function('cfg', extractFunctions(source, ['ownDeletedDropped', 'showEnabledFor', 'recordShouldShow', 'saveEnabledFor']) +
        '\nreturn { recordShouldShow: recordShouldShow, saveEnabledFor: saveEnabledFor };')(cfg);
    const own = { deleted: true, outgoing: true }, theirs = { deleted: true, outgoing: false };
    const off = make({ showDeleted: true, saveDeleted: true });
    assert.equal(off.recordShouldShow(own), false);
    assert.equal(off.saveEnabledFor(own), false);
    assert.equal(off.recordShouldShow(theirs), true);
    const kept = make({ showDeleted: true, saveDeleted: true, keepOwnDeleted: true });
    assert.equal(kept.recordShouldShow(own), true);
    assert.equal(kept.saveEnabledFor(own), true);

    const preload = fs.readFileSync(path.join(__dirname, '../electron/preload.js'), 'utf8');
    assert.match(preload, /item\.outgoing === true && historyConfig\.keepOwnDeleted !== true/, 'own deletes are not held back in Telegram state');
    assert.match(preload, /outgoing: node\.classList\.contains\('own'\)/);
    const settings = fs.readFileSync(path.join(__dirname, '../electron/settings.cjs'), 'utf8');
    assert.match(settings, /messages_keep_own_deleted: false,/);
});

test('ad filter matches hashtags and legal markers, not the word "реклама" in conversation', () => {
    const filter = fs.readFileSync(path.join(__dirname, '../electron/features/message_filter.js'), 'utf8');
    assert.doesNotMatch(filter, /реклам\(\?:а\|/);
    assert.match(filter, /'промокод'[\s\S]*'розыгрыш'[\s\S]*'sponsored','advertisement'/, 'other standard phrases stay; users can switch the filter off');
    const hashtag = /(^|\s)#(?:реклама|ad|ads|advertisement|advertising|sponsored|promo)(?![\p{L}\p{N}_])/iu;
    const erid = /(?<![\p{L}\p{N}_])erid\s*[:=]?\s*[a-z0-9]{6,}/iu;
    assert.ok(filter.includes(hashtag.source));
    assert.ok(filter.includes(erid.source));
    const isAd = t => hashtag.test(t.toLowerCase()) || erid.test(t.toLowerCase());
    assert.equal(isAd('вот такая реклама мне попалась в интернете'), false);
    assert.equal(isAd('Новый курс #реклама'), true);
    assert.equal(isAd('Sale today #ad'), true);
    assert.equal(isAd('#adidas drop'), false);
    assert.equal(isAd('Реклама. ООО «Ромашка», ИНН 7700000000. erid: 2VtzqwZk7Lp'), true);
});

test('tg:// links open inside the running page without a reload or maximize', () => {
    const main = fs.readFileSync(path.join(__dirname, '../main.cjs'), 'utf8');
    assert.match(main, /a\.openTelegramLink\(\{url:\$\{JSON\.stringify\(tgUrl\)\}\}\)/);
    assert.match(main, /showMainWindow\(win, false\);/);
    assert.match(main, /if \(seq === linkSeq\) reloadWithLink\(win, tgUrl\);/, 'reload is only the fallback');
    assert.match(main, /loadURL\(internalUrl\)\.catch\(\(\) => \{\}\)/);
});

test('startup splash fades out once Telegram shows its UI, or after the hard cap', () => {
    const { splashMarkup, MAX_SPLASH_MS } = require('../electron/startup-splash.cjs');
    const script = splashMarkup('dark').body.match(/<script>([\s\S]*)<\/script>/)[1];
    function run(present) {
        let now = 0, removed = false;
        const ticks = [], timeouts = [];
        const splash = { classList: { add(c) { splash.cls = c; } }, parentNode: { removeChild() { removed = true; } } };
        const document = {
            getElementById: id => id === 'twd-splash' ? splash : (id === 'Main' ? (present.main ? {} : null) : null),
            querySelector: sel => (present.auth && sel.includes('#auth-qr-form')) || (present.chats && sel.includes('.chat-list')) ? {} : null,
        };
        new Function('document', 'Date', 'setInterval', 'clearInterval', 'setTimeout', script)(
            document, { now: () => now }, fn => { ticks.push(fn); return 1; }, () => { ticks.length = 0; }, fn => timeouts.push(fn));
        return {
            advance(ms) { now += ms; ticks.slice().forEach(fn => fn()); timeouts.splice(0).forEach(fn => fn()); },
            get faded() { return splash.cls === 'twd-splash-out'; },
            get removed() { return removed; },
        };
    }
    const waiting = run({});
    waiting.advance(1000);
    assert.equal(waiting.faded, false, 'stays while Telegram is still loading');
    waiting.advance(MAX_SPLASH_MS);
    assert.equal(waiting.faded, true, 'never outlives the hard cap');
    assert.equal(waiting.removed, true);
    const login = run({ auth: true });
    login.advance(120);
    assert.equal(login.faded, true, 'the login screen is shown right away');
    const chats = run({ chats: true });
    chats.advance(120);
    assert.equal(chats.faded, true);
});

test('a media sender that stops answering is reconnected instead of leaving files at 0%', async () => {
    const { patchTelegramMediaSenders } = require('../electron/tg-flowseal-worker.cjs');
    // MTProtoSender.send as shipped in Web A's worker (only identifiers shortened).
    const sample = 'class Mi{constructor(e,t){this.request=e;this.promise=new Promise(()=>{})}}class S{constructor(x){this._isExported=x;this.c=null}' +
        'getConnection(){return this.c}send(e,t,n=!1){let r=this._splitMessageIdRequest(e).map(e=>new Mi(e,t));for(let e=1;e<r.length;e++)r[e].promise.catch(()=>void 0);' +
        'return n?this._q2(r):(this.log(`Send ${e.className}`),this._q(r)),r[0].promise}_splitMessageIdRequest(e){return[e]}log(){}_q(){}_q2(){}}globalThis.Sender=S;';
    const patched = patchTelegramMediaSenders(sample);
    assert.equal(patched.patched, true);
    assert.match(patched.body, /,this\._isExported&&globalThis\.__twdWatchSend\?globalThis\.__twdWatchSend\(this,e,r\[0\]\.promise,t\):r\[0\]\.promise\}/);
    assert.equal(patchTelegramMediaSenders(patched.body).patched, false, 'applied once');
    assert.match(read('tg-flowseal-worker.cjs'), /media sender hook was not found in the MTProto worker/);

    let now = 0;
    const timers = new Set();
    class Socket extends EventEmitter {
        static OPEN = 1;
        constructor(url) { super(); this.url = url; this.readyState = 1; this.closed = []; this.bufferedAmount = 0; }
        addEventListener(name, fn) { this.on(name, fn); }
        close(code) { this.closed.push(code); this.readyState = 3; this.emit('close'); }
    }
    const context = { WebSocket: Socket, URL, URLSearchParams, console: { log() {} }, Promise,
        Date: { now: () => now }, setInterval: fn => { timers.add(fn); return fn; }, clearInterval: fn => timers.delete(fn) };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(read('tg-flowseal-relay-runtime.js')
        .replace('__TWD_PROXY_BOOTSTRAP__', JSON.stringify({ active: true, bridgePort: 1234, bridgeToken: 'test' }))
        .replace('__TWD_PROXY_CHANNEL__', '"test"'), context);
    vm.runInContext(patched.body, context);
    const tick = () => { for (const fn of Array.from(timers)) fn(); };
    const connect = (sender, url) => { sender.c = { socket: { client: new context.WebSocket(url) } }; return sender.c.socket.client; };

    const media = new context.Sender(true), other = new context.Sender(true), main = new context.Sender(false);
    const stuck = connect(media, 'wss://kws4-1.web.telegram.org/apiws');
    const idle = connect(other, 'wss://kws2-1.web.telegram.org/apiws');
    const control = connect(main, 'wss://kws2.web.telegram.org/apiws');
    main.send({ className: 'upload.GetFile' });
    assert.equal(timers.size, 0, 'the main sender is not watched here');
    media.send({ className: 'upload.SaveFilePart' });
    assert.equal(timers.size, 0, 'uploads are never treated as stalls');
    media.send({ className: 'MsgsAck' });
    assert.equal(timers.size, 0, 'requests without an answer are not watched');

    media.send({ className: 'upload.GetFile' });
    assert.equal(timers.size, 1);
    now = 11999; tick();
    assert.deepEqual(stuck.closed, [], 'waits the full stall window');
    now = 12000; tick();
    assert.deepEqual(stuck.closed, [4002], 'only the stalled sender socket is closed');
    assert.deepEqual(idle.closed, [], 'an idle healthy media socket is left alone');
    assert.deepEqual(control.closed, []);

    const fresh = connect(media, 'wss://kws4-1.web.telegram.org/apiws');
    now = 20000; tick();
    assert.deepEqual(fresh.closed, [], 'the request resent on the new socket gets a fresh window');
    now = 31000; fresh.emit('message'); tick();
    now = 42000; tick();
    assert.deepEqual(fresh.closed, [], 'incoming frames count as progress');
    now = 43001; tick();
    assert.deepEqual(fresh.closed, [4002]);

    const controller = new AbortController();
    const live = connect(other, 'wss://kws2-1.web.telegram.org/apiws');
    other.send({ className: 'upload.GetFile' }, controller.signal);
    controller.abort();
    now = 90000; tick();
    assert.deepEqual(live.closed, [], 'a cancelled download stops being watched');
    now = 400000; tick();
    assert.equal(timers.size, 0, 'requests that never settle are dropped after the watch limit');
});

test('desktop layout keeps media square where a caption or header touches it', () => {
    const base = read('features/desktop_like_base.js');
    const rounding = base.indexOf('border-bottom-left-radius: var(--border-radius-messages) !important;');
    const square = base.indexOf('.message-content.media.has-footer:not(.web-page):not(.poll) :is(.media-inner,.full-media,.Album)');
    assert.ok(rounding > 0 && square > rounding, 'the caption rule comes after the all-corner rounding');
    // Same high-specificity prefix as the rounding rule, or the rounding wins in private chats.
    assert.match(base, /#MiddleColumn\.tgdl-private \.MessageList\.no-avatars \.Message \.message-content\.media\.has-footer:not\(\.web-page\):not\(\.poll\) :is\(\.media-inner,\.full-media,\.Album\)/);
    assert.match(base, /#MiddleColumn \.MessageList:not\(\.no-avatars\) \.Message \.message-content\.media\.has-footer/);
    assert.match(base, /:is\(\.has-subheader,\.force-sender-name\):not\(\.custom-shape\) :is\(\.media-inner,\.full-media,\.Album\)/);
});

test('text over the message limit is sent as ordered parts with their formatting', async () => {
    const sent = [];
    let pending = 0;
    const state = { appConfig: { limits: { messageLength: [4096, 8192] } }, currentUserId: '1', users: { byId: { 1: { isPremium: false } } },
        messages: { byChatId: { 5: { byId: { get a() { return pending ? { sendingState: 'messageSendingStatePending' } : {}; } } } } } };
    const actions = { sendMessage(payload) { sent.push(payload); pending = 1; setTimeout(() => { pending = 0; }, 30); } };
    const context = { setTimeout, setInterval: () => 1, Promise, Date };
    context.window = context;
    context.__twdTelegramRuntime = { getGlobal: () => state, getActions: () => actions };
    vm.createContext(context);
    vm.runInContext(read('inject/ui/long-messages.js'), context);
    const api = context._twdLongMessages;
    assert.equal(api.install(), true);
    assert.equal(actions.sendMessage.__twdLongMessages, true);
    assert.equal(api.install(), true, 'installs once');

    const para = 'Слово '.repeat(400).trim();                      // 2399 chars
    const text = para + '\n\n' + para + '\n\n' + 'tail';
    const bold = { type: 'MessageEntityBold', offset: para.length - 10, length: 20 };   // crosses the first cut
    actions.sendMessage({ messageList: { chatId: '5', threadId: -1, type: 'thread' }, text, entities: [bold], isSilent: true });
    await new Promise(r => setTimeout(r, 1200));
    assert.equal(sent.length, 2, 'only as many parts as the limit needs');
    assert.deepEqual(sent.map(p => p.text), [para, para + '\n\ntail'], 'cut at the paragraph break, whitespace trimmed');
    assert.ok(sent.every(p => p.text.length <= 4096 && p.isSilent === true && p.messageList.chatId === '5'));
    const plain = v => JSON.parse(JSON.stringify(v));
    assert.deepEqual(plain(sent[0].entities), [{ type: 'MessageEntityBold', offset: para.length - 10, length: 10 }], 'formatting is clamped to each part');
    assert.deepEqual(plain(sent[1].entities), [{ type: 'MessageEntityBold', offset: 0, length: 8 }], 'and continues in the next part');

    sent.length = 0;
    actions.sendMessage({ messageList: { chatId: '5' }, text: 'short' });
    actions.sendMessage({ messageList: { chatId: '5' }, text: 'x'.repeat(5000), attachments: [{}] });
    assert.deepEqual(sent.map(p => p.text.length), [5, 5000], 'short text and media captions keep Telegram handling');

    const hard = api.split('a'.repeat(9000), [], 4096);
    assert.deepEqual(Array.from(hard, p => p.text.length), [4096, 4096, 808], 'text without breaks is cut at the limit');
    const emoji = api.split('😀'.repeat(3000), [], 4096);
    assert.ok(emoji.every(p => !/[\uD800-\uDBFF]$/.test(p.text)), 'never splits a surrogate pair');
    state.users.byId[1].isPremium = true;
    assert.equal(api.messageLimit(state), 8192, 'Premium limit comes from Telegram app config');
});

test('one failed reconnect in proxy mode keeps Telegram on WebSocket instead of the blocked HTTP fallback', () => {
    const { patchTelegramHttpFallback } = require('../electron/tg-flowseal-worker.cjs');
    // MTProtoSender's connect loop as shipped in Web A's worker (only identifiers shortened).
    const sample = 'class S{constructor(r){this._shouldAllowHttpTransport=r.shouldAllowHttpTransport;this._retriesToFallback=1;this._isFallback=!1}' +
        'setAllow(e){this._shouldAllowHttpTransport=e}attempt(e){e>=this._retriesToFallback&&this._shouldAllowHttpTransport&&(this._isFallback=!0)}' +
        'child(){return{shouldAllowHttpTransport:this._shouldAllowHttpTransport}}}globalThis.S=S;';
    const patched = patchTelegramHttpFallback(sample);
    assert.equal(patched.count, 2, 'reads are gated, assignments are left alone');
    assert.match(patched.body, /this\._shouldAllowHttpTransport=r\.shouldAllowHttpTransport;/);
    assert.match(patched.body, /setAllow\(e\)\{this\._shouldAllowHttpTransport=e\}/);
    assert.match(read('tg-flowseal-worker.cjs'), /HTTP fallback flag was not found in the MTProto worker/);

    const fellBack = active => {
        const context = { WebSocket: function () {}, URL, URLSearchParams, console: { log() {} } };
        context.globalThis = context;
        vm.createContext(context);
        vm.runInContext(read('tg-flowseal-relay-runtime.js')
            .replace('__TWD_PROXY_BOOTSTRAP__', JSON.stringify({ active, bridgePort: 1234, bridgeToken: 'test' }))
            .replace('__TWD_PROXY_CHANNEL__', '"test"'), context);
        vm.runInContext(patched.body, context);
        const sender = new context.S({ shouldAllowHttpTransport: true });
        sender.attempt(0);
        sender.attempt(1);
        return sender._isFallback;
    };
    assert.equal(fellBack(true), false, 'proxy mode blocks HTTP, so the sender keeps retrying WebSocket');
    assert.equal(fellBack(false), true, 'without the proxy Telegram keeps its normal HTTP fallback');
});

test('waking from sleep reconnects relayed sockets and forgets failures from the dead network', () => {
    const main = fs.readFileSync(path.join(__dirname, '../main.cjs'), 'utf8');
    assert.match(main, /powerMonitor\.on\('resume', \(\) => wake\('system resume'\)\)/);
    assert.match(main, /resetUpstreamHealth\(\); reconnectAfterWake\(reason\);/);
    const route = read('tg-flowseal-route.cjs');
    assert.match(route, /function reconnectAfterWake\(reason\) \{\n    if \(!isProxyActive\(\)\) return false;\n    state\.reconnectEpoch\+\+;/);
    const { UpstreamHealth } = require('../electron/tg-flowseal-health.cjs');
    const health = new UpstreamHealth();
    health.markFailure('a.example');
    health.clearCooldowns();
    assert.equal(health.isCooling('a.example'), false);
});

test('a Telegram client stuck reopening its main connection every ~30 s is reloaded', () => {
    const { createClientLoopWatch, LOOP_THRESHOLD } = require('../electron/tg-client-loop-watch.cjs');
    let t = 0, reloads = 0;
    const watch = createClientLoopWatch({ now: () => t, onLoop: () => reloads++ });
    const short = { lifetimeMs: 30900, byClient: true };
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) { t += 31000; watch.noteMainClose(short); }
    assert.equal(reloads, 0);
    watch.noteMainClose({ lifetimeMs: 8402000, byClient: true });
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) { t += 31000; watch.noteMainClose(short); }
    assert.equal(reloads, 0, 'a healthy long session resets the streak');
    t += 31000; watch.noteMainClose(short);
    assert.equal(reloads, 1);
    for (let i = 0; i < LOOP_THRESHOLD; i++) { t += 31000; watch.noteMainClose(short); }
    assert.equal(reloads, 1, 'no reload storm within the cooldown');
    for (let i = 0; i < LOOP_THRESHOLD * 3; i++) { t += 31000; watch.noteMainClose({ lifetimeMs: 30900, byClient: false }); }
    assert.equal(reloads, 1, 'closes made by the bridge or a route change do not count');

    const bridge = fs.readFileSync(path.join(__dirname, '../electron/tg-flowseal-bridge.cjs'), 'utf8');
    assert.match(bridge, /if \(!closed && !media\) clientLoopWatch\.noteMainClose\(\{ lifetimeMs: Date\.now\(\) - traffic\.openedAt, byClient: !closedBy && code === 1005 \}\)/);
    const main = fs.readFileSync(path.join(__dirname, '../main.cjs'), 'utf8');
    assert.match(main, /setClientLoopHandler\(\(\) => \{[\s\S]*?webContents\.reload\(\)/);
});

test('the worker names the code path when Telegram drops its main socket within a minute', () => {
    let now = 0;
    const warnings = [];
    class Socket extends EventEmitter {
        constructor(url) { super(); this.url = url; this.closed = []; }
        addEventListener(name, fn) { this.on(name, fn); }
        close(code) { this.closed.push(code); this.emit('close'); }
    }
    const context = { WebSocket: Socket, URL, URLSearchParams, Error, console: { log() {}, warn: m => warnings.push(m) },
        Date: { now: () => now }, setInterval() {}, clearInterval() {} };
    vm.createContext(context);
    vm.runInContext(read('tg-flowseal-relay-runtime.js')
        .replace('__TWD_PROXY_BOOTSTRAP__', JSON.stringify({ active: true, bridgePort: 1234, bridgeToken: 'test' }))
        .replace('__TWD_PROXY_CHANNEL__', '"test"'), context);
    const main = new context.WebSocket('wss://zws2.web.telegram.org/apiws');
    now = 30900;
    (function gramjsDisconnect() { main.close(); })();
    assert.deepEqual(main.closed, [undefined], 'the original close still runs');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Telegram closed DC2 main socket after 30\.9s: .*gramjsDisconnect/);
    const again = new context.WebSocket('wss://zws2.web.telegram.org/apiws');
    now += 31000; again.close();
    assert.equal(warnings.length, 1, 'repeats are throttled');
    const media = new context.WebSocket('wss://zws2-1.web.telegram.org/apiws');
    now += 10 * 60 * 1000; media.close();
    const routed = new context.WebSocket('wss://zws2.web.telegram.org/apiws');
    routed.close(4001, 'proxy-route-changed');
    assert.equal(warnings.length, 1, 'media sockets and our own coded closes are not traced');
});
