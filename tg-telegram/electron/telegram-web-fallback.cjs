'use strict';

const { net, app } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { createWebUpdates, newer, validBuild, REPO, RAW } = require('./web-a-updates.cjs');
// Reviewed Web A build bundled with this desktop release. Never follow master at
// runtime: a remote branch move must not silently replace executable fallback JS.
// Bump this SHA deliberately together with a desktop release after smoke testing.
const FALLBACK_REF = '96f6294763b298709e38d83ddd02874a89fff730';
const DEFAULT_BUILD = { ref: FALLBACK_REF, version: '13.0.5' };
let selected;
function activeFile() { return path.join(cacheRoot(), 'active.json'); }
function installedBuild() {
    if (selected) return selected;
    try {
        const build = JSON.parse(fs.readFileSync(activeFile(), 'utf8'));
        if (validBuild(build) && newer(build.version, DEFAULT_BUILD.version) &&
            fs.existsSync(assetCachePath(build.ref, 'index.html'))) return selected = build;
    } catch (_) {}
    return selected = DEFAULT_BUILD;
}

async function rememberBuild(build) {
    if (!validBuild(build) || !newer(build.version, installedBuild().version)) return;
    await writeAssetCache(activeFile(), JSON.stringify(build));
    selected = build;
}
function compatible(name, body) {
    if (/^worker-[\w-]+\.js$/.test(name)) {
        const worker = require('./tg-flowseal-worker.cjs');
        return worker.patchStaleChannelRestriction(body).patched &&
            worker.patchTelegramPrivacy(body).patched && worker.patchTelegramHttpFallback(body).patched;
    }
    if (/^assets\/index-[\w-]+\.js$/.test(name)) {
        const hooks = require('./tg-notification-patch.cjs').patchTelegramNotifications(body);
        return hooks.runtimeExposed && hooks.iconPatched && hooks.gatePatched && hooks.sinkPatched;
    }
    return true;
}
function webUpdates() {
    return createWebUpdates({
        fetch: (url, opts) => net.fetch(url, opts), installed: installedBuild, compatible,
        cache: (ref, rel, body) => writeAssetCache(assetCachePath(ref, rel), body),
    });
}
let loggedFallback = false;

function cacheRoot() { return path.join(app.getPath('userData'), 'web-a-fallback-cache'); }


const MIME = Object.freeze({
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
    '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
});

function distPathFromTelegramUrl(urlString) {
    const u = new URL(urlString);
    if (u.hostname !== 'web.telegram.org' || !(u.pathname === '/a' || u.pathname.startsWith('/a/'))) return null;
    const rel = u.pathname.replace(/^\/a\/?/, '') || 'index.html';
    return rel.includes('..') || !/^[\w./@-]+$/.test(rel) ? null : rel;
}
function mimeFor(filePath, fallback) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.webmanifest')) return MIME['.webmanifest'];
    return MIME[path.extname(lower)] || fallback || 'application/octet-stream';
}
function assetCachePath(ref, rel) {
    return path.join(cacheRoot(), ref, ...String(rel).split('/').filter(Boolean));
}

async function writeAssetCache(filePath, body) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = filePath + '.' + require('node:crypto').randomUUID() + '.tmp';
    try {
        await fsp.writeFile(tmp, body);
        await fsp.rename(tmp, filePath);
    } finally {
        await fsp.rm(tmp, { force: true }).catch(() => {});
    }
}
async function fetchTelegramWebAFallback(urlString, build = installedBuild()) {
    const rel = distPathFromTelegramUrl(urlString);
    if (!rel) throw new Error('Not a Telegram Web A asset');
    if (!validBuild(build)) throw new Error('Invalid Web A revision');
    const ref = build.ref;
    const cacheFile = assetCachePath(ref, rel);
    try {
        const body = await fsp.readFile(cacheFile);
        if (!loggedFallback) {
            loggedFallback = true;
            console.log(`[TG-PROXY] Web A fallback cache hit: TelegramOrg ${String(ref).slice(0, 12)}`);
        }
        return new Response(body, { headers: { 'content-type': mimeFor(rel) } });
    } catch (_) {}
    const upstreamUrl = `${RAW}${ref}/dist/${rel}`;
    const upstream = await net.fetch(upstreamUrl, { bypassCustomProtocolHandlers: true, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!upstream.ok) throw new Error(`Web A fallback HTTP ${upstream.status}: ${rel}`);
    if (!loggedFallback) {
        loggedFallback = true;
        console.log(`[TG-PROXY] Web A fallback pinned to TelegramOrg ${String(ref).slice(0, 12)}`);
    }
    const headers = new Headers(upstream.headers);
    headers.set('content-type', mimeFor(rel, headers.get('content-type')));
    for (const h of ['content-length','content-encoding','x-content-type-options','content-security-policy','content-security-policy-report-only','x-frame-options']) headers.delete(h);
    const copy = upstream.clone();
    copy.arrayBuffer().then(buf => writeAssetCache(cacheFile, Buffer.from(buf))).catch(() => {});
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

function getFallbackInfo() { return { ...installedBuild(), source: REPO }; }

module.exports = { fetchTelegramWebAFallback, distPathFromTelegramUrl, getFallbackInfo, webUpdates, rememberBuild };