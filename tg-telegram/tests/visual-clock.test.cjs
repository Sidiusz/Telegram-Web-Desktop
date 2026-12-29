'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { patchVisualClock, patchPageClock } = require('../electron/tg-visual-clock.cjs');
const { patchUnreadChanges } = require('../electron/tg-ui-runtime.cjs');

function clock(hz) {
    let now = 0, animation, nextTimer, onRate;
    const frames = [];
    const worker = {
        performance: { timeOrigin: 1700000000000, now: () => now },
        requestAnimationFrame(cb) { animation = cb; return 1; },
        setTimeout(cb, delay) { nextTimer = { when: now + delay, cb }; return 2; },
        clearTimeout() { nextTimer = null; },
        addEventListener(name, cb) { if (name === 'message') onRate = cb; },
        postMessage(data) { assert.equal(data.__twdVisualClockReady, true); },
        record(time) { frames.push(time); },
    };
    worker.self = worker;
    const patched = patchVisualClock('function paint(t){record(t);requestAnimationFrame(paint)}paint(0)');
    assert.equal(patchVisualClock(patched), patched);
    vm.runInNewContext(patched, worker);
    return {
        set(rate) {
            let consumed = false;
            onRate({ data: { __twdVisualRate: rate }, stopImmediatePropagation() { consumed = true; } });
            return consumed;
        },
        run(ticks) {
            frames.length = 0;
            for (let i = 0; i < ticks; i++) {
                now += 1000 / hz;
                if (nextTimer?.when <= now) {
                    const { cb } = nextTimer;
                    nextTimer = null;
                    cb();
                }
                const cb = animation;
                animation = null;
                cb?.(now);
            }
            return frames.length;
        },
    };
}

test('visual worker clock caps at 90, idles at 30 and wakes immediately from 1 FPS', () => {
    const c = clock(180);
    assert.ok(Math.abs(c.run(180) - 90) <= 1);
    assert.equal(c.set(30),true);
    assert.ok(Math.abs(c.run(360) - 60) <= 1);
    assert.equal(c.set(1),true);
    assert.ok(c.run(370) <= 3);
    assert.equal(c.set(90),true);
    assert.equal(c.run(1),1);
    for (const invalid of [0, 361, 60.5, '30', NaN]) assert.equal(c.set(invalid), false);
    assert.ok(Math.abs(c.run(180) - 90) <= 1);
    assert.equal(clock(60).run(60),60);
    assert.ok(Math.abs(clock(240).run(240) - 90) <= 1);
    assert.equal(c.set(144), true);
    assert.ok(Math.abs(c.run(180) - 144) <= 1);
    assert.equal(c.set(5), true);
    assert.ok(Math.abs(c.run(360) - 10) <= 1);
});

test('unknown worker loops are left intact', () => {
    for (const source of ['noAnimation()', 'requestAnimationFrame(a);requestAnimationFrame(b)']) {
        assert.equal(patchVisualClock(source),source);
    }
});

test('the page keeps RAF cancellation, timestamps, nested callbacks and exception isolation', () => {
    const callbacks = [], errors = [], stamps = [];
    const page = {
        requestAnimationFrame(cb) { callbacks.push(cb); return callbacks.length; },
        cancelAnimationFrame(id) { callbacks[id - 1] = null; },
        reportError(error) { errors.push(error.message); },
        performance: { timeOrigin: 0, now: () => 0 },
    };
    page.self = page.top = page.window = page;
    const source = patchPageClock('');
    assert.equal(patchPageClock(source), source);
    vm.runInNewContext(source, page);
    const raf = page.requestAnimationFrame;
    page.cancelAnimationFrame(raf(() => assert.fail('cancelled')));
    assert.equal(callbacks[0], null);
    raf(time => {
        stamps.push(time);
        page.cancelAnimationFrame(skip);
        raf(next => stamps.push(next));
        throw Error('expected');
    });
    const skip = raf(() => stamps.push(-1));
    raf(time => stamps.push(time));
    callbacks[1](10);
    assert.deepEqual(stamps, [10, 10]);
    assert.deepEqual(errors, ['expected']);
    callbacks[2](20);
    assert.deepEqual(stamps, [10, 10, 20]);
});

test('starting a phone or group call wakes the shared queue, ending it restores idle pacing', () => {
    const page = {
        state: {}, draw() {}, __twdVisualRate: 1,
        requestAnimationFrame(cb) { page.frame = cb; return 1; },
        performance: { timeOrigin: 0, now: () => 20 },
        setTimeout(cb, ms) { page.wait = ms; return 42; },
        clearTimeout() { page.wait = 0; },
    };
    page.self = page.top = page.window = page;
    const commit = patchUnreadChanges('function commit(e,t){typeof e==`object`&&e!==state&&(state=e,t?.forceSyncOnIOs?draw():draw())}');
    vm.runInNewContext(patchPageClock(commit), page);
    function animate() { page.requestAnimationFrame(animate); }
    animate();
    page.frame(20);
    assert.ok(page.wait > 900);
    page.commit({ phoneCall: { state: 'active' } });
    assert.equal(page.wait, 0);
    page.frame(25);
    page.frame(30);
    assert.equal(page.wait, 0);
    page.commit({ phoneCall: { state: 'discarded' } });
    page.frame(35);
    assert.ok(page.wait > 900);
    page.commit({ groupCalls: { activeGroupCallId: '123' } });
    page.__twdPageClock.setRate(30);
    page.frame(40);
    assert.equal(page.wait, 0);
    page.commit({ groupCalls: {} });
    page.frame(45);
    assert.ok(page.wait > 0 && page.wait < 50);
});

test('the page and ready workers follow saved limits, live changes, focus, minimize and restore', async () => {
    const source = require('node:fs').readFileSync(require.resolve('../electron/preload.js'), 'utf8');
    const start = source.indexOf('const NativeWorker = window.Worker;');
    const end = source.indexOf("Object.defineProperty(window, '__twdNativeWorker'", start);
    assert.ok(start >= 0 && end > start);
    let time = 0, timeout, focused = true;
    const listeners = {};
    class Worker {
        rates = [];
        addEventListener(type, fn, capture) { if (capture) this.ready = fn; }
        removeEventListener() { this.ready = null; }
        postMessage(data) { this.rates.push(data.__twdVisualRate); }
    }
    const addEventListener = (type, fn) => { listeners[type] = fn; };
    const document = { hidden: false, hasFocus: () => focused, addEventListener };
    const window = { Worker, addEventListener, location: { href: 'https://web.telegram.org/a/' } };
    vm.runInNewContext(source.slice(start, end) + '}', {
        window, document, URL, performance: { now: () => time },
        setTimeout(fn, ms) { timeout = { fn, ms }; return 1; },
        proxyWorkerNonce: 'test', proxyChannelName: 'test', historyHandleWorkerMessage() {},
    });
    assert.equal(new window.Worker('worker-abc.js').ready, undefined);
    const fx = new window.Worker('gpuCanvas.worker-abc.js');
    fx.ready({ data: { __twdVisualClockReady: true }, stopImmediatePropagation() {} });
    time = 2200;
    listeners.wheel();
    time = 3000;
    timeout.fn();
    assert.equal(timeout.ms, 2200);
    time = 5200;
    timeout.fn();
    listeners.pointermove();
    focused = false;
    listeners.blur();
    listeners.pointermove();
    window.__twdVisualActive = false;
    document.hidden = true;
    listeners.__twd_window_state();
    focused = true;
    listeners.focus({ isTrusted: true });
    assert.deepEqual(fx.rates, [90, 30, 90, 30, 1]);
    window.__twdVisualActive = true;
    listeners.__twd_window_state();
    assert.equal(fx.rates.at(-1), 90, 'focus can return before Chromium clears document.hidden');
    document.hidden = false;
    let change, pageRate;
    window.__twdPageClock = { setRate(value) { pageRate = value; } };
    window.tgBridge = {
        onSettingsChanged(fn) { change = fn; },
        invoke: async () => ({ fps_active: 144, fps_inactive: 24, fps_background: 5 }),
    };
    listeners.DOMContentLoaded();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fx.rates.at(-1), 144);
    assert.equal(pageRate, 144);
    time += 3100;
    timeout.fn();
    assert.equal(pageRate, 24);
    change({ fps_active: 24 });
    listeners.wheel();
    change({ fps_inactive: 12 });
    assert.equal(pageRate, 24, 'changing the idle limit should not change active rendering');
    time += 3100;
    timeout.fn();
    assert.equal(pageRate, 12);
    window.__twdVisualActive = false;
    listeners.__twd_window_state();
    assert.equal(pageRate, 5);
    change({ fps_background: 3 });
    assert.equal(pageRate, 3);
    assert.equal(fx.rates.at(-1), 3);
});
