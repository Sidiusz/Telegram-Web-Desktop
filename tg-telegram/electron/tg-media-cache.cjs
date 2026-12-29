'use strict';

const MEDIA_MARKER = 'Failed to fetch media';

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Injected into Web A. Batch DOM reference checks and schedule the next
// eviction even when the user stops scrolling before the grace period ends.
function installMediaCache(cache, references) {
    const used = new Map(), retired = new Map();
    const protectMs = 60000, highWater = 96, target = 64;
    let dueAt = Infinity, timer, revoked = 0;
    const isBlob = value => typeof value === 'string' && value.startsWith('blob:');

    function schedule(at) {
        if (at >= dueAt) return;
        if (timer) clearTimeout(timer);
        dueAt = at;
        timer = setTimeout(trim, Math.max(0, at - Date.now()));
    }
    function retire(value) {
        if (!isBlob(value)) return;
        const due = Date.now() + 1000;
        retired.set(value, due);
        schedule(due);
    }
    function trim() {
        const now = Date.now(), expired = new Set();
        dueAt = Infinity;
        timer = null;
        let refs, next = Infinity;
        function eligible(value, due) {
            if (due > now) { next = Math.min(next, due); return false; }
            refs ||= references();
            if (!refs.has(value)) return true;
            next = Math.min(next, now + protectMs);
            return false;
        }
        if (cache.size > highWater) {
            for (const [key, value] of cache) {
                if (cache.size <= target) break;
                if (!isBlob(value) || !eligible(value, (used.get(key) || 0) + protectMs)) continue;
                cache.delete(key);
                used.delete(key);
                expired.add(value);
            }
        }
        for (const [value, due] of retired) {
            if (!eligible(value, due)) continue;
            retired.delete(value);
            expired.add(value);
        }
        if (expired.size) {
            // More than one key can reference the same blob URL.
            for (const value of cache.values()) expired.delete(value);
            for (const value of expired) {
                try { URL.revokeObjectURL(value); revoked++; } catch (_) {}
            }
        }
        if (cache.size > highWater || retired.size) schedule(next);
    }
    function set(key, value) {
        const previous = cache.get(key);
        if (previous !== value) retire(previous);
        retired.delete(value);
        cache.delete(key);
        cache.set(key, value);
        used.set(key, Date.now());
        if (cache.size > highWater) schedule(Date.now() + 1000);
        return value;
    }
    function get(key) {
        const value = cache.get(key);
        if (value !== undefined) {
            used.set(key, Date.now());
            cache.delete(key);
            cache.set(key, value);
        }
        return value;
    }
    function drop(key) {
        retire(cache.get(key));
        used.delete(key);
        return cache.delete(key);
    }
    function clear() {
        used.clear();
        cache.clear();
    }
    globalThis.__twdMediaCacheStats = () => ({
        entries: cache.size, blobEntries: Array.from(cache.values()).filter(isBlob).length,
        revoked, highWater, target, protectMs
    });
    return { get, set, drop, clear };
}

function patchTelegramMediaCache(body) {
    const source = String(body || '');
    if (!source.includes(MEDIA_MARKER) || source.includes('__twdMediaCacheSet')) {
        return { body: source, patched: source.includes('__twdMediaCacheSet') };
    }
    const getter = /function ([A-Za-z_$][\w$]*)\(e\)\{return ([A-Za-z_$][\w$]*)\.get\(e\)\}/.exec(source);
    if (!getter) return { body: source, patched: false };

    const cacheVar = getter[2];
    const operation = name => new RegExp(`(?<![\\w$.])${escapeRegex(cacheVar)}\\.${name}\\(`, 'g');
    const setPattern = operation('set');
    const setterCount = (source.match(setPattern) || []).length;
    if (setterCount < 2) return { body: source, patched: false };

    const unloadPattern = new RegExp(
        `async function ([A-Za-z_$][\\w$]*)\\(e\\)\\{${escapeRegex(cacheVar)}\\.delete\\(e\\)([;,])`
    );
    if (!unloadPattern.test(source)) return { body: source, patched: false };

    // Current Web A also looks up URLs directly during a load and deletes
    // them on cancellation. All of those paths must share the same metadata.
    const out = source.replace(setPattern, '__twdMediaCacheSet(')
        .replace(operation('get'), '__twdMediaCacheGet(')
        .replace(operation('delete'), '__twdMediaCacheDrop(')
        .replace(operation('clear'), '__twdMediaCacheClear(');
    const insertAt = out.indexOf(`function ${getter[1]}(e){return __twdMediaCacheGet(e)}`);
    if (insertAt < 0) return { body: source, patched: false };
    // Entries used recently may still be on their way into the DOM (lazy render,
    // transitions), so only entries idle for PROTECT_MS and not on screen are revoked.
    const helper = `
function __twdMediaCacheRefs(){const s=new Set;try{document.querySelectorAll('img[src^="blob:"],video[src^="blob:"],audio[src^="blob:"],source[src^="blob:"]').forEach(n=>{if(n.src)s.add(n.src);if(n.currentSrc)s.add(n.currentSrc)});document.querySelectorAll('video[poster^="blob:"]').forEach(n=>s.add(n.poster));document.querySelectorAll('image').forEach(n=>{const v=n.getAttribute('href')||n.getAttribute('xlink:href')||'';if(v.startsWith('blob:'))s.add(v)});document.querySelectorAll('[style*="blob:"]').forEach(n=>{for(const m of String(n.getAttribute('style')||'').matchAll(/blob:[^"')\\s]+/g))s.add(m[0])})}catch(_){}return s}
const {get:__twdMediaCacheGet,set:__twdMediaCacheSet,drop:__twdMediaCacheDrop,clear:__twdMediaCacheClear}=(${installMediaCache.toString()})(${cacheVar},__twdMediaCacheRefs);
`;
    return { body: out.slice(0, insertAt) + helper + out.slice(insertAt), patched: true };
}

module.exports = { patchTelegramMediaCache };
