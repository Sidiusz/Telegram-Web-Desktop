const { transformedJsResponse } = require('./tg-bundle-patch.cjs');
// Web A moves its media loader between chunks; validate the module marker before patching.
// Web A moves this module between hashed Vite chunks. Identify it by its code marker,
// not by the chunk name from an older deployment.
const MEDIA_CHUNK_RE = /\/a\/assets\/[^/]+\.js$/i;
const MEDIA_MARKER = 'Failed to fetch media';

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patchTelegramMediaCache(body) {
    const source = String(body || '');
    if (!source.includes(MEDIA_MARKER) || source.includes('__twdMediaCacheSet')) {
        return { body: source, patched: source.includes('__twdMediaCacheSet') };
    }
    const getter = /function ([A-Za-z_$][\w$]*)\(e\)\{return ([A-Za-z_$][\w$]*)\.get\(e\)\}/.exec(source);
    if (!getter) return { body: source, patched: false };

    const getterFn = getter[1];
    const cacheVar = getter[2];
    const setPattern = new RegExp(`(?<![\\w$.])${escapeRegex(cacheVar)}\\.set\\(`, 'g');
    const setterCount = (source.match(setPattern) || []).length;
    if (setterCount < 2) return { body: source, patched: false };

    const unloadPattern = new RegExp(
        `async function ([A-Za-z_$][\\w$]*)\\(e\\)\\{${escapeRegex(cacheVar)}\\.delete\\(e\\)([;,])`
    );
    if (!unloadPattern.test(source)) return { body: source, patched: false };

    let out = source.replace(setPattern, '__twdMediaCacheSet(');
    // Newer builds join the next statement with a comma instead of a semicolon.
    out = out.replace(unloadPattern, (match, fn, sep) =>
        `async function ${fn}(e){__twdMediaCacheDrop(e)${sep}`
    );

    const getterNeedle = `function ${getterFn}(e){return ${cacheVar}.get(e)}`;
    const insertAt = out.indexOf(getterNeedle);
    if (insertAt < 0) return { body: source, patched: false };
    out = out.slice(0, insertAt) + `function ${getterFn}(e){return __twdMediaCacheGet(e)}` +
        out.slice(insertAt + getterNeedle.length);
    // Entries used recently may still be on their way into the DOM (lazy render,
    // transitions), so only entries idle for PROTECT_MS and not on screen are revoked.
    const helper = `
let __twdMediaCacheRevoked=0;const __twdMediaCacheUsed=new Map;const __twdMediaCacheProtectMs=60000;
function __twdMediaCacheRefs(){const s=new Set;try{document.querySelectorAll('img[src^="blob:"],video[src^="blob:"],audio[src^="blob:"],source[src^="blob:"]').forEach(n=>{if(n.src)s.add(n.src);if(n.currentSrc)s.add(n.currentSrc)});document.querySelectorAll('video[poster^="blob:"]').forEach(n=>s.add(n.poster));document.querySelectorAll('image').forEach(n=>{const v=n.getAttribute('href')||n.getAttribute('xlink:href')||'';if(v.startsWith('blob:'))s.add(v)});document.querySelectorAll('[style*="blob:"]').forEach(n=>{for(const m of String(n.getAttribute('style')||'').matchAll(/blob:[^"')\\s]+/g))s.add(m[0])})}catch(_){}return s}
function __twdMediaCacheTrim(keep){if(${cacheVar}.size<=96)return;const now=Date.now();for(const k of __twdMediaCacheUsed.keys())if(!${cacheVar}.has(k))__twdMediaCacheUsed.delete(k);let refs=null;for(const[k,v]of ${cacheVar}){if(${cacheVar}.size<=64)break;if(k===keep||typeof v!=='string'||!v.startsWith('blob:'))continue;if(now-(__twdMediaCacheUsed.get(k)||0)<__twdMediaCacheProtectMs)continue;refs||(refs=__twdMediaCacheRefs());if(refs.has(v))continue;${cacheVar}.delete(k);__twdMediaCacheUsed.delete(k);try{URL.revokeObjectURL(v);__twdMediaCacheRevoked++}catch(_){}}}
function __twdMediaCacheGet(k){const v=${cacheVar}.get(k);if(v!==void 0){__twdMediaCacheUsed.set(k,Date.now());${cacheVar}.delete(k);${cacheVar}.set(k,v)}return v}
function __twdMediaCacheSet(k,v){${cacheVar}.delete(k);${cacheVar}.set(k,v);__twdMediaCacheUsed.set(k,Date.now());__twdMediaCacheTrim(k);return v}
function __twdMediaCacheDrop(k){const v=${cacheVar}.get(k);${cacheVar}.delete(k);__twdMediaCacheUsed.delete(k);if(typeof v==='string'&&v.startsWith('blob:'))setTimeout(()=>{if(!__twdMediaCacheRefs().has(v))try{URL.revokeObjectURL(v);__twdMediaCacheRevoked++}catch(_){}},1000)}
globalThis.__twdMediaCacheStats=()=>{let blobEntries=0;for(const v of ${cacheVar}.values())if(typeof v==='string'&&v.startsWith('blob:'))blobEntries++;return{entries:${cacheVar}.size,blobEntries,revoked:__twdMediaCacheRevoked,highWater:96,target:64,protectMs:__twdMediaCacheProtectMs}};
`;
    return { body: out.slice(0, insertAt) + helper + out.slice(insertAt), patched: true };
}

async function injectTelegramMediaCache(response, urlString) {
    let u;
    try { u = new URL(urlString); } catch (_) { return response; }
    if (u.hostname !== 'web.telegram.org' || !MEDIA_CHUNK_RE.test(u.pathname) || !response.ok) return response;
    const source = await response.clone().text();
    const patched = patchTelegramMediaCache(source);
    if (patched.patched) console.log('[TWD-MEMORY] Telegram media cache LRU installed');
    else if (source.includes(MEDIA_MARKER)) console.warn('[TWD-MEMORY] Telegram media cache module was not recognized');
    return patched.patched ? transformedJsResponse(response, patched.body) : response;
}

module.exports = { injectTelegramMediaCache, patchTelegramMediaCache, MEDIA_CHUNK_RE };
