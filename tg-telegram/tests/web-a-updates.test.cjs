'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { createWebUpdates, patchWebUpdate, newer, RAW } = require('../electron/web-a-updates.cjs');

const main = [
    'const u="version.txt";',
    'register("checkAppVersion",e=>{fetch(\x60${u}?${Date.now()}\x60)',
    '.then(e=>e.text()).then(t=>{t=t.trim(),gt(t,"13.0.5")&&(e=state(),e={...e,isAppUpdateAvailable:!0},publish(e))})});',
    'async function update(){if(window.tauri)try{await window.tauri?.relaunch()}catch(e){}else window.location.reload()}',
].join('');
const ref = 'b'.repeat(40);
const pin = { version: '13.0.5', ref: 'a'.repeat(40) };
const entry = '<script type="module" src="./assets/index-X.js"></script><link href="./assets/index-X.css">';
const index = 'e.postMessage({version:"13.0.10"});const w="../worker-X.js";m.f=["./main-X.js","./dep-X.js"];import("./main-X.js"),__vite__mapDeps([0,1])';

function fixture(overrides = {}) {
    const requests = [], saved = [];
    const github = {
        'index.html': entry, 'version.txt': '13.0.10', 'assets/index-X.js': index, 'assets/index-X.css': 'body{}',
        'assets/main-X.js': main, 'assets/dep-X.js': 'export{}', 'worker-X.js': 'self.onmessage=null',
    };
    const updates = createWebUpdates({
        installed: () => pin, compatible: () => true,
        cache: async (sha, name) => saved.push([sha, name]),
        fetch: async (url, options) => {
            requests.push(url);
            assert.equal(options.credentials, 'omit');
            assert.equal(options.redirect, 'error');
            if (url.startsWith('https://web.telegram.org/')) throw Error('offline');
            if (url.startsWith('https://api.github.com/')) return Response.json([{ sha: ref }]);
            assert.ok(url.startsWith(RAW + ref + '/dist/'));
            return new Response(github[url.split('/dist/')[1]] || '', {status: 200});
        },
        ...overrides,
    });
    return { updates, requests, saved };
}

test('native check compares numeric versions and preserves the account and hash on update', async () => {
    let check, url, result, destination;
    const source = patchWebUpdate(main);
    assert.notEqual(source, main);
    assert.equal(patchWebUpdate(source), source);
    const update = vm.runInNewContext(source + ';update', {
        register: (_, action) => { check = action; },
        fetch: async value => { url = value; return new Response('13.0.10'); },
        gt: newer, state: () => ({}), publish: state => { result = state; }, URL,
        window: {}, location: { href: 'https://web.telegram.org/a/?account=2#123', replace: u => { destination = new URL(u); } },
    });
    check();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(url, /__twd_current=13\.0\.5$/);
    assert.equal(result.isAppUpdateAvailable, true);
    await update();
    assert.equal(destination.searchParams.get('account'), '2');
    assert.ok(destination.searchParams.has('__twd_web_update'));
    assert.equal(destination.hash, '#123');
});

test('blocked Telegram checks share one immutable GitHub staging job, activated only once', async () => {
    const { updates, requests, saved } = fixture();
    const results = await Promise.all([1, 2, 3].map(() => updates.version('13.0.5', false)));
    for (const response of results) assert.equal(await response.text(), '13.0.10');
    assert.equal(requests.filter(url => url.includes('api.github.com')).length, 1);
    assert.equal(saved.length, 7);
    assert.equal(saved.at(-1)[1], 'index.html');
    assert.ok(saved.every(([sha]) => sha === ref));
    assert.deepEqual(updates.take(), { ref, version: '13.0.10' });
    assert.equal(updates.take(), null);
});

test('older GitHub, malformed versions, incompatible workers and partial downloads cannot trigger an update', async () => {
    const { updates, requests, saved } = fixture();
    assert.equal((await updates.version('13.0.5/..', false)).status, 400);
    assert.equal(requests.length, 0);
    assert.equal(await (await updates.version('13.0.11', true)).text(), '13.0.11');
    assert.equal(saved.length, 0);
    assert.equal(updates.take(), null);
    for (const options of [
        { compatible: name => name !== 'worker-X.js' },
        { cache: async (_, name) => { if (name.endsWith('.css')) throw Error('disk full'); } },
    ]) {
        const { updates } = fixture(options);
        assert.equal(await (await updates.version('13.0.5', true)).text(), '13.0.5');
        assert.equal(updates.take(), null);
    }
});

test('fallback can return to a reachable newer Telegram build without querying GitHub', async () => {
    const { updates } = fixture({ fetch: async url => {
        assert.ok(url.startsWith('https://web.telegram.org/a/'));
        return new Response(url.endsWith('.js') ? index : url.endsWith('/') ? entry : '13.0.10');
    } });
    assert.equal(await (await updates.version('13.0.5', true)).text(), '13.0.10');
    assert.deepEqual(updates.take(), { direct: true, version: '13.0.10' });
});

test('only a button navigation selects a staged revision and a failed trial restores the previous build', async () => {
    const win = fs.readFileSync(require.resolve('../electron/window.cjs'), 'utf8');
    const code = win.slice(win.indexOf('const WEB_A_ENTRY_TIMEOUT_MS'), win.indexOf('\nfunction createWindow('));
    const saved = [];
    const loader = vm.runInNewContext(code + ';createTelegramAssetLoader', {
        URL, isWebFallbackEnabled: () => true,
        fetchTelegramWebAFallback: async (url, build = pin) => build.ref,
        rememberBuild: build => saved.push(build.ref),
    })(() => {}, true, { take: () => ({ ref, version: '13.0.10' }) });
    const request = url => loader({ method: 'GET' }, 'https://web.telegram.org/a/' + url);
    assert.equal(await request('?__twd_web_update=1'), pin.ref);
    loader.accept();
    assert.equal(await request('assets/main.js'), pin.ref);
    assert.equal(await request('?__twd_web_update=2'), ref);
    assert.equal(await request('assets/main.js'), ref);
    const first = loader.trial();
    assert.equal(loader.rollback(), true);
    assert.equal(await request(''), pin.ref);
    await loader.confirm(first);
    assert.deepEqual(saved, []);
    loader.accept();
    await request('?__twd_web_update=3');
    await loader.confirm(loader.trial());
    assert.deepEqual(saved, [ref]);
});
