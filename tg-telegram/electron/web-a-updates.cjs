'use strict';

const ORIGIN = 'https://web.telegram.org/a/';
const REPO = 'TelegramOrg/Telegram-web-z';
const RAW = 'https://raw.githubusercontent.com/' + REPO + '/';
const LATEST = 'https://api.github.com/repos/' + REPO + '/commits?path=dist/version.txt&per_page=1';
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const SHA = /^[a-f0-9]{40}$/;

function newer(version, current) {
    if (!VERSION.test(version) || !VERSION.test(current)) return false;
    const a = version.split('.').map(Number), b = current.split('.').map(Number);
    return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

function validBuild(build) {
    return typeof build?.ref === 'string' && SHA.test(build.ref) &&
        typeof build.version === 'string' && VERSION.test(build.version);
}

function entryScript(html) {
    return /<script\b[^>]*\bsrc=["']\.\/(assets\/index-[\w-]+\.js)["']/i.exec(html)?.[1];
}

function bundledVersion(js) {
    return /\.postMessage\(\{version:[\x60"']([\d.]+)[\x60"']\}\)/.exec(js)?.[1];
}

// Include Web A's actual startup dependency graph. Lazy features still resolve
// against the same immutable revision, even if a newer build appears mid-load.
function startupFiles(html, js) {
    const files = new Set();
    for (const m of html.matchAll(/(?:src|href)=["']\.\/([\w./-]+\.(?:js|css))["']/g)) files.add(m[1]);
    for (const m of js.matchAll(/\.\.\/([\w.-]*worker-[\w-]+\.js)/g)) files.add(m[1]);
    const deps = JSON.parse(/m\.f=(\[[^\]]+\])/.exec(js)?.[1] || '[]');
    const main = /import\([\x60"']\.\/main-[\w-]+\.js[\x60"']\),__vite__mapDeps\((\[[0-9,]+\])\)/.exec(js);
    if (!main) throw new Error('Unrecognized Web A startup graph');
    for (const i of JSON.parse(main[1])) {
        if (!/^\.\/[\w.-]+\.(js|css)$/.test(deps[i])) throw new Error('Unexpected startup asset');
        files.add('assets/' + deps[i].slice(2));
    }
    if (files.size > 100 || ![...files].some(x => /^worker-/.test(x))) throw new Error('Unexpected Web A build');
    return [...files];
}

// Preserve the native version comparison and Update button. A distinct navigation
// key stops the service worker from satisfying the click with yesterday's HTML.
function patchWebUpdate(source) {
    if (!source.includes('checkAppVersion') || !source.includes('version.txt')) return source;
    const check = /([\x60"']checkAppVersion[\x60"'],\w+=>\{fetch\()(\x60\$\{[\w$]+\}\?\$\{Date\.now\(\)\}\x60)(\).{1,155}?,[\x60"']([\d.]+)[\x60"']\)&&.{1,65}?isAppUpdateAvailable:!0)/;
    const reload = /(window\.tauri\?\.relaunch\(\).{0,180}?\}else )window\.location\.reload\(\)/;
    const version = check.exec(source)?.[4];
    if (!VERSION.test(version) || !reload.test(source)) return source;
    return source.replace(check, (_, start, url, tail) => start + url + '+"&__twd_current=' + version + '"' + tail)
        .replace(reload, (_, start) => start + '(' + applyWebUpdate.toString() + ')()');
}

function applyWebUpdate() {
    const url = new URL(location.href);
    url.searchParams.set('__twd_web_update', String(Date.now()));
    location.replace(url.href);
}

function createWebUpdates({ fetch, cache, installed, compatible, now = Date.now }) {
    let pending, inFlight, last, generation = 0;
    async function text(url, timeout = 12000) {
        const response = await fetch(url, {
            bypassCustomProtocolHandlers: true, credentials: 'omit', redirect: 'error',
            cache: 'no-store', signal: AbortSignal.timeout(timeout),
        });
        if (response.status !== 200) throw new Error('Web A HTTP ' + response.status);
        if (Number(response.headers.get('content-length')) > 6000000) throw new Error('Web A file too large');
        const value = await response.text();
        if (!value || value.length > 6000000) throw new Error('Invalid Web A file');
        return value;
    }
    async function stage(build) {
        const base = RAW + build.ref + '/dist/';
        const html = await text(base + 'index.html');
        const entry = entryScript(html);
        if (!entry) throw new Error('Missing Web A entry');
        const js = await text(base + entry);
        if (bundledVersion(js) !== build.version) throw new Error('Inconsistent Web A version');
        const files = startupFiles(html, js);
        if (!compatible(entry, js)) throw new Error('Incompatible Web A entry');
        const next = files.filter(name => name !== entry);
        let hasUpdate = false;
        let failure;
        async function download() {
            while (next.length && !failure) {
                const name = next.shift();
                try {
                    if (!/^(?:assets\/)?[\w.-]+\.(js|css)$/.test(name) || name.includes('..')) throw new Error('Invalid Web A path');
                    const body = await text(base + name);
                    if (/^\s*</.test(body)) throw new Error('Invalid Web A asset');
                    if (!compatible(name, body)) throw new Error('Incompatible Web A asset');
                    if (name.endsWith('.js') && patchWebUpdate(body) !== body) hasUpdate = true;
                    await cache(build.ref, name, body);
                } catch (error) { failure = error; }
            }
        }
        await Promise.all(Array.from({ length: 4 }, download));
        if (failure) throw failure;
        if (!hasUpdate) throw new Error('Web A update hook unavailable');
        await cache(build.ref, entry, js);
        await cache(build.ref, 'version.txt', build.version);
        await cache(build.ref, 'index.html', html);
        return build;
    }

    async function check(current, fallback) {
        try {
            const version = (await text(ORIGIN + 'version.txt?' + now(), 5000)).trim();
            if (!VERSION.test(version)) throw new Error('Invalid version');
            if (newer(version, current)) {
                const entry = entryScript(await text(ORIGIN, 6000));
                if (!entry || bundledVersion(await text(ORIGIN + entry)) !== version) throw new Error('Web A entry unavailable');
                return { version, direct: true };
            }
            if (!fallback) return null;
        } catch (_) {}
        const pin = installed();
        try {
            const ref = JSON.parse(await text(LATEST))[0]?.sha;
            if (!SHA.test(ref)) throw new Error('Invalid Web A revision');
            const version = (await text(RAW + ref + '/dist/version.txt')).trim();
            if (newer(version, current) && newer(version, pin.version)) return await stage({ ref, version });
        } catch (error) {
            console.warn('[TWD-WEB] GitHub update unavailable:', error.name);
        }
        return newer(pin.version, current) ? pin : null;
    }

    return {
        async version(current, fallback) {
            if (!VERSION.test(current)) return new Response('', { status: 400 });
            const key = current + ':' + fallback;
            if (last?.key !== key || (!pending && now() - last.at >= 10 * 60 * 1000)) {
                if (inFlight && inFlight.key !== key) await inFlight.promise;
                if (!inFlight) {
                    const token = generation;
                    const promise = check(current, fallback).then(result => {
                        if (generation !== token) return;
                        last = { key, at: now() };
                        pending = result;
                    }).finally(() => { inFlight = null; });
                    inFlight = { key, promise };
                }
                await inFlight.promise;
            }
            const version = last?.key === key && pending ? pending.version : current;
            return new Response(version, { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
        },
        take() {
            const result = pending;
            generation++;
            pending = last = null;
            return result;
        },
    };
}

module.exports = { createWebUpdates, patchWebUpdate, bundledVersion, validBuild, newer, REPO, RAW };
