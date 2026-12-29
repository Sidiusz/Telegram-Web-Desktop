'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { patchStaleChannelRestriction } = require('../electron/tg-flowseal-worker.cjs');
const { patchMessageList, patchUnreadChanges } = require('../electron/tg-ui-runtime.cjs');
const { createTaskbarBadge } = require('../electron/taskbar-badge.cjs');

test('current worker dispatcher scopes private errors to the request that failed', async () => {
    const source = [
        'async function rpc(e,o){let d,s=0,a=false;',
        'if(o){let e=scope;d=s?e.getThreadSignal(s):e.signal}',
        'try{let t=await client.invoke(e,dc,d,retry);return t}catch(t){if(a)return;',
        'let r=t instanceof Error?t.message:t.errorMessage;report(r)}}',
    ].join('');
    const { body, patched } = patchStaleChannelRestriction(source);
    assert.equal(patched, true);
    assert.equal(patchStaleChannelRestriction(body).body, body);
    const scope = new AbortController(), errors = [];
    const rpc = vm.runInNewContext(body + ';rpc', {
        scope, dc: 1, retry: false, report: e => errors.push(e),
        client: { invoke: async request => { throw { errorMessage: request.error || 'CHANNEL_PRIVATE' }; } },
    });
    const late = rpc({ className: 'messages.GetHistory' }, true);
    scope.abort();
    await late;
    for (const name of ['GetReplies', 'GetDiscussionMessage', 'GetSavedHistory', 'GetMessagesReactions', 'GetMessagesViews', 'ReportReadMetrics']) {
        await rpc({ className: 'messages.' + name });
    }
    assert.deepEqual(errors, []);
    await rpc({ className: 'messages.GetHistory' });
    await rpc({ className: 'messages.SendMessage' });
    await rpc({ className: 'messages.GetReplies', error: 'FLOOD_WAIT' });
    assert.deepEqual(errors, ['CHANNEL_PRIVATE', 'CHANNEL_PRIVATE', 'FLOOD_WAIT']);
});

test('Web A list updates the real offset and normal height across monitor and message changes', () => {
    const source = [
        'function size(e,t){let[n,r]=signal(),i=wrap(e=>{r(e.contentRect.height)});',
        'return observe(e,i),effect(()=>{let r=Number(e.current.dataset.normalHeight)||0,i=n();',
        'i&&i>r&&t&&(e.current.dataset.normalHeight=String(i))},[t,e,n]),[n,ref()]}',
        'function scroll(){pos.current=list.scrollHeight-list.scrollTop,save({scrollOffset:pos.current})}',
        'let [get,last]=size(container,canPost&&!selecting);',
    ].join('');
    const body = patchMessageList(source);
    assert.notEqual(body, source);
    assert.equal(patchMessageList(body), body);
    assert.equal(patchMessageList(source + source), source + source);
    const list = { scrollHeight: 5000, scrollTop: 3560, dataset: {} };
    const pos = {};
    let resize, effect, value;
    const scroll = vm.runInNewContext(body + ';scroll', {
        list, pos, canPost: true, selecting: false, container: { current: list },
        save() {}, ref: () => ({}), wrap: fn => fn, observe: (_, fn) => { resize = fn; },
        signal: () => [() => value, v => { value = v; }], effect: fn => { effect = fn; },
    });
    function setHeight(height) {
        list.clientHeight = list.offsetHeight = height;
        resize({ target: list, contentRect: { height } });
        effect();
    }
    setHeight(1440);
    scroll();
    setHeight(0);
    setHeight(1080);
    assert.equal(list.dataset.normalHeight, '1080');
    assert.equal(pos.current, 1080);
    assert.equal(list.scrollTop, 3920);
    for (const delta of [74, 102, 35, 55]) {
        list.scrollHeight += delta;
        list.scrollTop = list.scrollHeight - pos.current;
        assert.equal(list.scrollTop, list.scrollHeight - 1080);
    }
    list.scrollTop = 1200;
    scroll();
    setHeight(1440);
    assert.equal(list.scrollTop, 1200);
    assert.equal(pos.current, list.scrollHeight - 1200);
    assert.equal(list.dataset.normalHeight, '1440');
});

test('hidden store changes deliver the latest badge without timer or animation ticks', async () => {
    const ui = fs.readFileSync(path.join(__dirname, '../electron/inject/ui/bootstrap.js'), 'utf8');
    const start = ui.indexOf('waitBody(function installUnreadBadge()');
    const block = ui.slice(start, ui.indexOf('\n});', start) + 4);
    const store = patchUnreadChanges('function commit(e,t){typeof e==`object`&&e!==state&&(state=e,t?.forceSyncOnIOs?draw():draw())}');
    const makeState = (count, reactions = 0) => ({
        chats: { listIds: { active: ['1'] } },
        messages: { byChatId: { 1: { threadsById: { '-1': { readState: { unreadCount: count, unreadReactionsCount: reactions } } } } } },
    });
    const sent = [];
    let ack;
    const context = {
        state: makeState(0), draw() {}, addEventListener() {}, queueMicrotask, setInterval() {},
        tgRuntime: { getGlobal: () => context.state }, waitBody: fn => fn(),
        loadTrayBaseImage: async () => {}, makeTrayPng: (n, overlay) => (overlay ? 'overlay' : 'tray') + n,
        INV: (_, payload) => { sent.push([payload.count, payload.overlay]); return new Promise(r => { ack = r; }); },
    };
    context.window = context;
    const commit = vm.runInNewContext(store + ';' + block + ';commit', context);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    ack({ ok: true });
    await flush();
    commit(makeState(1));
    await flush();
    commit(makeState(2));
    commit(makeState(3));
    ack({ ok: true });
    await flush();
    ack({ ok: true });
    await flush();
    commit(makeState(0));
    await flush();
    ack({ ok: true });
    assert.deepEqual(sent, [[0, null], [1, 'overlay1'], [3, 'overlay3'], [0, null]]);
    for (const [state, total] of [[makeState(0, 1), 1], [makeState(4, 1), 5], [makeState(4), 4], [makeState(0), 0]]) {
        commit(state);
        await flush();
        assert.deepEqual(sent.at(-1), [total, total ? 'overlay' + total : null]);
        ack({ ok: true });
        await flush();
    }
});

test('Windows restores the latest taskbar overlay after idle and clears stale updates', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const win = new EventEmitter(), powerMonitor = new EventEmitter(), applied = [];
    Object.assign(win, { isVisible: () => false, isMinimized: () => true, isDestroyed: () => false,
        setOverlayIcon: (image, label) => applied.push(image ? label : null) });
    const set = createTaskbarBadge(win, { powerMonitor,
        nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) } }, 'win32');
    assert.equal(set(3), false);
    assert.equal(set(3, 'data:image/png;base64,YQ=='), true);
    t.mock.timers.tick(60000);
    assert.deepEqual(applied, ['3', '3']);
    powerMonitor.emit('resume');
    t.mock.timers.tick(220);
    assert.equal(applied.length, 3);
    win.emit('restore');
    set(0);
    t.mock.timers.tick(220);
    assert.deepEqual(applied.slice(-2), [null, null]);
    win.emit('closed');
    powerMonitor.emit('unlock-screen');
    t.mock.timers.tick(120000);
    assert.equal(applied.length, 5);
});

test('unrelated messages do not refresh download overlays or cause settings to reinject themselves', () => {
    const read = file => fs.readFileSync(path.join(__dirname, '../electron/inject/ui', file), 'utf8');
    const observers = [], timers = [];
    const context = {
        window: { addEventListener() {}, tgBridge: { onDownloadEvent() {} } },
        document: { addEventListener() {}, body: {}, documentElement: {} },
        MutationObserver: class { constructor(cb) { observers.push(cb); } observe() {} },
        setTimeout: fn => timers.push(fn), setInterval: () => assert.fail('unexpected polling'),
    };
    const settings = read('bootstrap.js');
    vm.runInNewContext(settings.slice(settings.indexOf('let _injT=null;'), settings.indexOf('    _startObs();')), context);
    vm.runInNewContext(read('downloads-registry.js'), context);
    assert.equal(timers.length, 1);
    context.document.querySelector = () => null;
    context.document.querySelectorAll = () => [];
    context.document.getElementById = () => null;
    timers.shift()();
    const [settingsChanged, filesChanged] = observers;
    const text = { nodeType: 3 };
    settingsChanged([{ target: { closest: () => true }, addedNodes: [text] }]);
    filesChanged([{ target: { closest: () => null }, addedNodes: [text] }]);
    assert.equal(timers.length, 0);
    filesChanged([{ target: { closest: () => true }, addedNodes: [] }]);
    assert.equal(timers.length, 1);
});

test('Windows lets the desktop overlay own the unread badge without affecting the Web or Tauri counters elsewhere', () => {
    const { patchTaskbarWriter } = require('../electron/tg-ui-runtime.cjs');
    const src = 'function count(e,t){native?window.tauri?.setNotificationsCount?.(e,t):state().isMasterTab&&typeof window.navigator.setAppBadge=="function"&&window.navigator.setAppBadge(e).catch(e=>{})}';
    const delivered = [];
    const context = { native: false, state: () => ({ isMasterTab: true }), window: {
        navigator: { setAppBadge: async n => delivered.push(n) },
        tauri: { setNotificationsCount: n => delivered.push(n) },
    }};
    const windows = patchTaskbarWriter(src, 'win32');
    assert.doesNotMatch(windows, /setAppBadge/);
    vm.runInNewContext(windows + ';count(2);count(0)', context);
    assert.deepEqual(delivered, []);
    vm.runInNewContext(patchTaskbarWriter(src, 'linux') + ';count(3)', context);
    context.native = true;
    vm.runInNewContext(windows + ';count(4)', context);
    assert.deepEqual(delivered, [3, 4]);
});
