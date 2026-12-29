'use strict';

// Serialized into the Web A entry module and the two dedicated visual workers.
// Only pace animation callbacks. Media playback, WebRTC, timers, network traffic
// and Web A's priority update timeout use their own schedules.
function createVisualClock(page = false) {
    const nativeFrame = self.requestAnimationFrame.bind(self);
    const nativeCancel = self.cancelAnimationFrame?.bind(self);
    const pending = new Map();
    const activeRate = 90;
    let rate = activeRate, slot = -1, timer, frame, id = 0;
    let target = activeRate, inCall = false;
    function tick(time) {
        frame = undefined;
        const current = Math.floor((performance.timeOrigin + time + 0.5) * rate / 1000);
        if (rate && current === slot) {
            frame = nativeFrame(tick);
            return;
        }
        slot = current;
        // Cancellation takes effect immediately. New requests belong to the next frame.
        const last = id;
        for (const key of pending.keys()) {
            if (key > last) break;
            const callback = pending.get(key);
            pending.delete(key);
            try { callback.call(self, time); } catch (error) { self.reportError(error); }
        }
    }
    function arm() {
        timer = undefined;
        frame = nativeFrame(tick);
    }
    function update() {
        // Web A shares its frame queue with the call canvas and controls.
        const next = inCall ? 0 : target;
        if (next === rate) return;
        rate = next;
        slot = -1;
        if (timer !== undefined) {
            clearTimeout(timer);
            arm();
        }
    }
    function setRate(next) {
        if (!Number.isInteger(next) || next < 1 || next > 360) return false;
        target = next;
        update();
        return true;
    }
    function request(callback) {
        if (typeof callback !== 'function') throw new TypeError('Expected a frame callback');
        const key = ++id;
        pending.set(key, callback);
        if (frame === undefined && timer === undefined) {
            const wait = rate ? (slot + 1) * 1000 / rate - performance.timeOrigin - performance.now() : 0;
            if (wait > 12) timer = setTimeout(arm, wait - 10);
            else arm();
        }
        return key;
    }
    function cancel(key) {
        if (!pending.delete(Number(key)) || pending.size) return;
        if (timer !== undefined) clearTimeout(timer);
        if (frame !== undefined) nativeCancel(frame);
        frame = timer = undefined;
    }
    if (page) {
        setRate(self.__twdVisualRate);
        self.__twdPageClock = {
            setRate,
            setCall(state) {
                inCall = !!(state?.groupCalls?.activeGroupCallId ||
                    (state?.phoneCall && state.phoneCall.state !== 'discarded'));
                update();
            },
        };
        self.requestAnimationFrame = request;
        self.cancelAnimationFrame = cancel;
    } else {
        self.addEventListener('message', event => {
            if (!setRate(event.data?.__twdVisualRate)) return;
            event.stopImmediatePropagation();
        }, true);
        self.postMessage({ __twdVisualClockReady: true });
    }
    return request;
}

function patchPageClock(source) {
    if (source.includes('__twdPageClock = {')) return source;
    return 'if(typeof window!=="undefined"&&window===window.top&&!window.__twdPageClock)(' +
        createVisualClock.toString() + ')(true);\n' + source;
}

function patchVisualClock(source) {
    const calls = source.match(/\brequestAnimationFrame\([\w$]+\)/g);
    if (calls?.length !== 1 || source.includes('__twdVisualClockReady')) return source;
    return 'const twdEffectFrame=(' + createVisualClock.toString() + ')();\n' +
        source.replace(calls[0], calls[0].replace('requestAnimationFrame', 'twdEffectFrame'));
}

module.exports = { createVisualClock, patchPageClock, patchVisualClock };
