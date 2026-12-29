'use strict';
const { transformedJsResponse } = require('./tg-bundle-patch.cjs');
// Web A keeps moving the notification module between chunks; accept every known home.
const NOTIFY_CHUNK_RE = /\/assets\/(?:lock|useMultiaccountInfo|index)-[^/]+\.js$/i;
const NOTIFY_MARKER = 'showMessageNotification';
const ICON_WAIT_MS = 1500;

// Web A notifies once per member of an album. Claim the group before the
// asynchronous avatar lookup so both native notification paths share one alert.
function __twdAlbumSeen(account, chat, message, reaction) {
    if (reaction || !message?.groupedId || chat?.id == null) return false;
    const seen = __twdAlbumSeen.groups ??= new Map();
    const key = [account, chat.id, message.groupedId].join('/');
    const now = Date.now();
    for (const [id, expiry] of seen) {
        if (expiry > now) break;
        seen.delete(id);
    }
    if (seen.has(key)) return true;
    if (seen.size >= 256) seen.delete(seen.keys().next().value);
    seen.set(key, now + 120000);
    return false;
}

// Web A downloads the chat avatar before it emits a message notification. A stalled
// media route or an evicted avatar would otherwise hold every later notification forever.
function patchTelegramNotifications(body) {
    const source = String(body || '');
    if (!source.includes(NOTIFY_MARKER)) return { body: source, iconPatched: false, sinkPatched: false, gatePatched: false, albumPatched: false, runtimeExposed: false };
    if (source.includes('function __twdNotifyIcon(')) {
        return {
            body: source,
            iconPatched: source.includes('await __twdNotifyIcon('),
            sinkPatched: source.includes('__twdNotifySink({'),
            gatePatched: source.includes('=__twdNotifyFlags('),
            albumPatched: source.includes('if(__twdAlbumSeen('),
            runtimeExposed: source.includes('__twdTelegramRuntime=') && source.includes('setGlobal:'),
        };
    }
    const at = source.indexOf(`type:\`${NOTIFY_MARKER}\``);
    const none = { body: source, iconPatched: false, sinkPatched: false, gatePatched: false, albumPatched: false, runtimeExposed: false };
    if (at < 0) return none;
    const fnStart = source.lastIndexOf('async function ', at);
    if (fnStart < 0 || at - fnStart > 4000) return none;
    let segment = source.slice(fnStart, at);

    const icon = /let ([A-Za-z_$][\w$]*)=((?:[\w$]+\(\)\.passcode\.isScreenLocked\?void 0:)?)await ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\),\{title:/.exec(segment);
    let iconPatched = false;
    if (icon) {
        segment = segment.slice(0, icon.index) +
            `let ${icon[1]}=${icon[2]}await __twdNotifyIcon(()=>${icon[3]}(${icon[4]})),{title:` +
            segment.slice(icon.index + icon[0].length);
        iconPatched = true;
    }

    // Without an active service-worker controller Web A silently drops the notification.
    let sinkPatched = false;
    for (const post of ['navigator.serviceWorker?.controller&&navigator.serviceWorker.controller.postMessage(', 'navigator.serviceWorker.controller?.postMessage(']) {
        const postAt = segment.lastIndexOf(post);
        if (postAt < 0 || segment.length - postAt > post.length + 2) continue;
        segment = segment.slice(0, postAt) + '__twdNotifySink(' + segment.slice(postAt + post.length);
        sinkPatched = true;
        break;
    }
    // Newer builds return before the send when there is no controller; the sink handles that case.
    if (sinkPatched) segment = segment.replace(/if\([\w$]+&&!navigator\.serviceWorker\?\.controller\)return;/, '');
    // Web A returns silently while its cached hasWebNotifications flag is false. A failed push
    // subscription or a stale account state flips it at any moment, so the notify gate must not
    // depend on it: the desktop popup_notifications setting owns enablement.
    const gate = /\{hasWebNotifications:([A-Za-z_$][\w$]*)\}=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)/.exec(segment);
    let gatePatched = false;
    if (gate) {
        segment = segment.slice(0, gate.index) +
            `{hasWebNotifications:${gate[1]}}=__twdNotifyFlags(${gate[2]}(${gate[3]}))` +
            segment.slice(gate.index + gate[0].length);
        gatePatched = true;
    }
    const params = /\{chat:([\w$]+),message:([\w$]+),isReaction:([\w$]+)=!1\}/.exec(segment);
    if (params && gate) {
        const [, chat, message, reaction] = params;
        const eligible = /if\(![\w$]+\([\w$]+,[\w$]+\)\)return;/.exec(segment);
        const guard = 'if(__twdAlbumSeen(' + gate[3] + '?.currentUserId,' + chat + ',' + message + ',' + reaction + '))return;';
        if (eligible) segment = segment.replace(eligible[0], () => eligible[0] + guard);
        else if (icon) segment = segment.replace('let ' + icon[1] + '=', start => guard + start);
    }
    if (!iconPatched && !sinkPatched && !gatePatched) return { body: source, iconPatched, sinkPatched, gatePatched, albumPatched: false, runtimeExposed: false };

    // This chunk imports Web A's getGlobal/getActions; publish them for the desktop UI (Vite has no webpack registry).
    // Minifier-assigned parameter names change between Web A builds; match any identifier.
    const getGlobal = /\{chat:[\w$]+,message:[\w$]+,isReaction:[\w$]+=!1\}\)\{let [\w$]+=([\w$]+)\(\),\{hasWebNotifications/.exec(source);
    const getActions = /else\{let [\w$]+=([\w$]+)\(\),[\w$]+=\{body:[\w$]+,icon:/.exec(source);
    const setGlobal = /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{typeof \2==`object`&&\2!==[\w$]+&&\([\w$]+=\2,\3\?\.forceSyncOnIOs/.exec(source);
    // The fallback lock chunk imports setGlobal instead of declaring it. Its
    // custom-emoji loader reads the same store and commits a merged snapshot.
    const importedSetter = /await [\w$]+\(`fetchCustomEmoji`,\{documentId:\[[\w$]+\]\}\);[\w$]+&&\(([\w$]+)=([\w$]+)\(\),\1=\{\.\.\.\1,customEmojis:\{\.\.\.\1\.customEmojis,byId:\{\.\.\.\1\.customEmojis\.byId,\.\.\.[\w$]+\([\w$]+,`id`\)\}\}\},([\w$]+)\(\1\)\)/.exec(source);
    const setter = setGlobal?.[1] || (getGlobal && importedSetter?.[2] === getGlobal[1] ? importedSetter[3] : undefined);
    const runtime = getGlobal && getActions && setter
        ? `globalThis.__twdTelegramRuntime={getGlobal:()=>${getGlobal[1]}(),getActions:()=>${getActions[1]}(),setGlobal:(state,options)=>${setter}(state,options)};\n`
        : '';
    const helper = `
${__twdAlbumSeen.toString()}
function __twdNotifyFlags(v){return Object.assign({},v,{hasWebNotifications:!0})}
globalThis.__twdNotifGatePatched=${gatePatched};
function __twdNotifyIcon(load){let p;try{p=Promise.resolve(load()).catch(()=>{})}catch(_){p=Promise.resolve()}return Promise.race([p,new Promise(r=>setTimeout(r,${ICON_WAIT_MS}))])}
function __twdNotifySink(m){try{if(typeof globalThis.__twdConsumeSwNotification==='function'&&globalThis.__twdConsumeSwNotification(m))return}catch(_){}const c=navigator.serviceWorker&&navigator.serviceWorker.controller;c&&c.postMessage(m)}
${runtime}`;
    return {
        body: source.slice(0, fnStart) + segment + source.slice(at) + helper,
        iconPatched,
        sinkPatched,
        gatePatched,
        albumPatched: segment.includes('if(__twdAlbumSeen('),
        runtimeExposed: !!runtime,
    };
}

async function injectTelegramNotifications(response, urlString) {
    let u;
    try { u = new URL(urlString); } catch (_) { return response; }
    if (u.hostname !== 'web.telegram.org' || !NOTIFY_CHUNK_RE.test(u.pathname)) return response;
    const source = await response.text();
    const patched = patchTelegramNotifications(source);
    if (patched.iconPatched && patched.sinkPatched && patched.gatePatched && patched.albumPatched && patched.runtimeExposed) console.log('[TWD-NOTIF] Telegram notification hooks installed');
    else if (source.includes(NOTIFY_MARKER)) {
        console.warn(`[TWD-NOTIF] Telegram notification hooks partial: icon=${patched.iconPatched} sink=${patched.sinkPatched} gate=${patched.gatePatched} album=${patched.albumPatched} runtime=${patched.runtimeExposed}`);
    }
    return transformedJsResponse(response, patched.body);
}

module.exports = { injectTelegramNotifications, patchTelegramNotifications };
