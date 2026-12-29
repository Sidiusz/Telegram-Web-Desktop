'use strict';
const { patchParticlePass } = require('./tg-particle-pass.cjs');
const { patchVisualClock, patchPageClock } = require('./tg-visual-clock.cjs');
const { transformedJsResponse } = require('./tg-bundle-patch.cjs');
const { patchTelegramMediaCache } = require('./tg-media-cache.cjs');
const { patchWebUpdate, bundledVersion } = require('./web-a-updates.cjs');
const { patchTelegramComposer } = require('./tg-composer-patch.cjs');

// Run in Web A's list ResizeObserver, before it schedules its layout pass.
// Its offset includes the viewport height. A fake scroll event can be ignored
// during message animation, or processed after the next layout has used it.
function twdResizeList(entry, offset) {
    const list = entry.target;
    const height = list.offsetHeight;
    if (!height || !offset) return;
    const previous = offset.twdHeight;
    const width = entry.contentRect.width;
    const widthChanged = width !== offset.twdWidth;
    offset.twdWidth = width;
    offset.twdHeight = height;
    if (!previous || (previous === height && !widthChanged)) return;
    if (offset.current && Math.abs(offset.current - previous) <= 4) {
        list.scrollTop = list.scrollHeight - list.clientHeight;
    }
    offset.current = list.scrollHeight - list.scrollTop;
}

function patchMessageList(source) {
    if (!source.includes('dataset.normalHeight') || source.includes('function twdResizeList(')) return source;
    const resize = /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{let\[([\w$]+),([\w$]+)\]=[\w$]+\(\),[\w$]+=[\w$]+\(([\w$]+)=>\{\5\(\6\.contentRect\.height\)\}\);return [\w$]+\(\2,[\w$]+\),[\w$]+\(\(\)=>\{let ([\w$]+)=Number\(\2\.current\.dataset\.normalHeight\)\|\|0,([\w$]+)=\4\(\);\8&&\8>\7&&\3&&\(\2\.current\.dataset\.normalHeight=String\(\8\)\)/g;
    const matches = [...source.matchAll(resize)];
    if (matches.length !== 1) return source;
    const [block, hook, ref, normal, , publish, entry, old, height] = matches[0];
    const offset = /([\w$]+)\.current=([\w$]+)\.scrollHeight-\2\.scrollTop,[^;]{0,130}scrollOffset:\1\.current/g;
    const offsets = [...source.matchAll(offset)];
    if (offsets.length !== 1) return source;
    const [, scroll] = offsets[0];
    const call = /\[([\w$]+),([\w$]+)\]=([\w$]+)\(([\w$]+),([\w$]+)&&!([\w$]+)\)/g;
    const calls = [...source.matchAll(call)].filter(m => m[3] === hook && m.index > offsets[0].index && m.index - offsets[0].index < 2000);
    if (calls.length !== 1) return source;
    const [use] = calls[0];
    const updated = block.replace('('+ref+','+normal+')', '('+ref+','+normal+',twdOffset)')
        .replace(publish+'('+entry+'.contentRect.height)', 'twdResizeList('+entry+',twdOffset),'+publish+'('+entry+'.contentRect.height)')
        .replace(height+'>'+old, height+'!=='+old);
    return source.replace(block, () => updated)
        .replace(use, () => use.slice(0, -1)+','+scroll+')') + '\n' + twdResizeList.toString() + '\n';
}

// Listen at the immutable store commit, including changes while rendering is
// suspended. Do not depend on the notification chunk owning the store.
function patchUnreadChanges(source) {
    if (!source.includes('forceSyncOnIOs') || source.includes('__twdUnreadChanged')) return source;
    const setter = /function [\w$]+\(([\w$]+),([\w$]+)\)\{typeof \1==[`'"]object[`'"]&&\1!==([\w$]+)&&\((?=\3=\1,\2\?\.forceSyncOnIOs\?)/g;
    const matches = [...source.matchAll(setter)];
    if (matches.length !== 1) return source;
    const [start, next, , prev] = matches[0];
    return source.replace(start, () => start +
        'globalThis.__twdUnreadChanged?.('+prev+','+next+'),' +
        '('+prev+'?.phoneCall!=='+next+'?.phoneCall||'+prev+'?.groupCalls!=='+next+'?.groupCalls)&&globalThis.__twdPageClock?.setCall('+next+'),');
}

const UI_CHUNK_RE = /^\/a\/assets\/[^/]+\.js$/i;
// On Windows Chromium's BadgeService and setOverlayIcon write to the same
// taskbar slot. Leave Web A's count calculation and other platforms intact.
function patchTaskbarWriter(source, platform = process.platform) {
    if (platform !== 'win32' || !source.includes('window.navigator.setAppBadge')) return source;
    return source.replace(/typeof window\.navigator\.setAppBadge===?[`'"]function[`'"]&&window\.navigator\.setAppBadge\([\w$]+\)\.catch\([\w$]+=>\{\}\)/g, 'void 0');
}

function isTelegramUiAsset(urlString) {
    const url = new URL(urlString);
    return url.hostname === 'web.telegram.org' && UI_CHUNK_RE.test(url.pathname);
}

// These patches follow code markers across hashed chunks. Decode each asset once.
async function injectTelegramUi(response, urlString) {
    if (!response.ok) return response;
    const effect = /^https:\/\/web\.telegram\.org\/a\/(gpuCanvas|snowfall)\.worker-[\w-]+\.js(?:\?|$)/.exec(urlString);
    if (effect) {
        const worker = await response.text();
        const optimized = effect[1] === 'gpuCanvas' ? patchParticlePass(worker) : worker;
        if (optimized !== worker) console.log('[TWD-GPU] bounded media particle pass installed');
        return transformedJsResponse(response, patchVisualClock(optimized));
    }
    if (!isTelegramUiAsset(urlString)) return response;
    const source = await response.clone().text();
    const media = patchTelegramMediaCache(source);
    if (media.patched) console.log('[TWD-MEMORY] Telegram media cache LRU installed');
    else if (source.includes('Failed to fetch media')) console.warn('[TWD-MEMORY] Telegram media cache module was not recognized');
    const list = patchMessageList(media.body);
    if (list !== media.body) console.log('[TWD-CHAT] message list resize installed');
    else if (source.includes('dataset.normalHeight=String(')) console.warn('[TWD-CHAT] message list resize was not installed');
    const runtime = patchUnreadChanges(list);
    if (runtime !== list) console.log('[TWD-BADGE] unread state listener installed');
    const singleWriter = patchTaskbarWriter(runtime);
    if (singleWriter !== runtime) console.log('[TWD-BADGE] desktop owns taskbar overlay');
    const updated = patchWebUpdate(singleWriter);
    if (updated !== singleWriter) console.log('[TWD-WEB] native Web A update installed');
    const version = source.includes('tt-version') && bundledVersion(source);
    let body = patchTelegramComposer(updated);
    const composerPatched = body !== updated;
    if (/^\/a\/assets\/index-[\w-]+\.js$/.test(new URL(urlString).pathname)) body = patchPageClock(body);
    if (version) body += '\n;globalThis.__twdWebVersion=' + JSON.stringify(version);
    if (composerPatched) {
        const features = [body.includes('twd-composer-link-preview') && 'link-preview',
            (body.includes('twdNormalizePaste') || body.includes('configureComposerClipboard')) && 'rich-paste',
            source.includes('`rich-only-preview`') && 'compact-editor',
            source.includes('RemoveRichFormattingTitle') && 'edit-limits',
            source.includes('richEditorBotApiHtml') && 'markdown-paste'].filter(Boolean);
        console.log('[TWD-COMPOSER] installed ' + features.join(', '));
        return transformedJsResponse(response, body + "\n;try{globalThis.__twdComposerPatchRevision='composer-v2'}catch{}");
    }
    return body === source ? response : transformedJsResponse(response, body);
}

module.exports = { isTelegramUiAsset, injectTelegramUi, patchMessageList, patchUnreadChanges, patchTaskbarWriter };
