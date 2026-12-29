'use strict';
const { BrowserWindow, session, app, net, Menu, MenuItem, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { setTimeout: delay } = require('node:timers/promises');

const { getScripts } = require('./scripts.cjs');
const { createTaskbarBadge } = require('./taskbar-badge.cjs');
const { loadAddonScripts } = require('./addons.cjs');
const { loadFeatureScripts } = require('./features.cjs');
const { addDownloadRecord, patchDownloadRecord, trackActive, untrackActive } = require('./downloads.cjs');
const { loadSettings } = require('./settings.cjs');
const { uniquePath, reservePath, sanitizeFilename } = require('./utils.cjs');
const { installFlowsealWsRoute, noteTelegramLoadFailure, isWebFallbackEnabled, clearWebFallbackLatch, shouldBlockDirectTelegram } = require('./tg-flowseal-route.cjs');
function blockedTransportResponse() {
    return new Response('', { status: 503, statusText: 'Blocked by proxy mode' });
}
const { fetchTelegramWebAFallback, webUpdates, rememberBuild } = require('./telegram-web-fallback.cjs');
const { injectTelegramWorkerProxy } = require('./tg-flowseal-worker.cjs');
const { injectTelegramExtendedPins, injectExtendedPinsPrelude } = require('./tg-extended-pins.cjs');
const { injectTelegramUi } = require('./tg-ui-runtime.cjs');
const { injectFolderUnread } = require('./tg-folder-unread.cjs');
const { injectTelegramNotifications } = require('./tg-notification-patch.cjs');
const { injectTelegramForward } = require('./tg-forward-patch.cjs');
const { injectTelegramViewerDownload } = require('./tg-viewer-download-patch.cjs');
const { injectStartupSplash } = require('./startup-splash.cjs');

const TG_URL = 'https://web.telegram.org/a/';
const WEBSYNC_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);
function isTelegramWebsyncUrl(urlString) {
    try {
        const u = new URL(urlString);
        return WEBSYNC_HOSTS.has(u.hostname) && u.pathname === '/_websync_';
    } catch (_) { return false; }
}
function telegramWebsyncNoopResponse() {
    return new Response('// Telegram Web Desktop: browser websync is not needed here.\n', {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
    });
}
function startupTheme(settings) {
    return settings && settings.appearance_startup_theme === 'light' ? 'light' : 'dark';
}
function startupBackground(theme) {
    return theme === 'light' ? '#ffffff' : '#212121';
}

const WEB_ASSET_PATCH_REVISION = 'web-a-configurable-fps-v1';
async function refreshPatchedTelegramAssetCache(ses) {
    const marker = path.join(app.getPath('userData'), '.twd-web-assets-revision');
    try {
        if (fs.readFileSync(marker, 'utf8').trim() === WEB_ASSET_PATCH_REVISION) return false;
    } catch (_) {}
    await ses.clearCache();
    await ses.clearStorageData({ origin: 'https://web.telegram.org', storages: ['cachestorage'] });
    try { fs.writeFileSync(marker, WEB_ASSET_PATCH_REVISION, 'utf8'); } catch (_) {}
    console.log('[TWD-MEMORY] refreshed Telegram CacheStorage for memory patches');
    return true;
}
function injectStartupSurface(body, theme) {
    const dark = theme !== 'light';
    const background = dark ? '#212121' : '#ffffff';
    const style = `<style id="twd-startup-surface">html,body#root{background:${background}!important;color-scheme:${dark ? 'dark' : 'light'};}</style>`;
    return String(body || '').replace(/<head([^>]*)>/i, `<head$1>${style}`);
}

let mainWindow = null;
let forceQuit = false;

app.on('before-quit', () => { forceQuit = true; });

// Download callbacks can fire after the main window closed (quit with a download running).
function sendDownloadEvent(payload) {
    const win = getWindow();
    if (win) { try { win.webContents.send('download-event', payload); } catch (_) {} }
}

function getWindow() {
    if (!mainWindow) return null;
    try { return mainWindow.isDestroyed() ? null : mainWindow; } catch (_) { return null; }
}

const WEB_A_ENTRY_TIMEOUT_MS = 8000;
const WEB_A_ASSET_TIMEOUT_MS = 12000;
const WEB_A_RETRY_DELAY_MS = 350;

function freshWebAEntryUrl() {
    // Web A's service worker can return the previous document from CacheStorage
    // while the network is still loading. Give source changes a fresh cache key.
    return `${TG_URL}?__twd_web_entry=${Date.now()}`;
}

function createTelegramAssetLoader(scheduleFallbackReload, forceFallback = false, updates = null) {
    let mode = forceFallback ? 'fallback' : 'direct';
    let build;
    let accepting = false;
    let trial;
    function rollback() {
        if (!trial) return false;
        ({ mode, build } = trial.previous);
        trial = null;
        return true;
    }
    async function fetchTelegramAsset(request, url) {
        const { pathname, searchParams } = new URL(url);
        const entry = pathname === '/a' || pathname === '/a/';
        if (updates && request.method === 'GET' && isWebFallbackEnabled()) {
            if (pathname === '/a/version.txt' && searchParams.has('__twd_current')) {
                return updates.version(searchParams.get('__twd_current'), mode === 'fallback');
            }
            if (entry && accepting && searchParams.has('__twd_web_update')) {
                accepting = false;
                const update = updates.take();
                if (update) {
                    trial = { update, previous: { mode, build } };
                    mode = update.direct ? 'direct' : 'fallback';
                    build = update.direct ? undefined : update;
                }
            }
        }
        if (mode === 'switching') {
            // Only the replacement document may start loading assets from the pinned build.
            if (!entry) throw new Error('Switching Web A build');
            mode = 'fallback';
        }
        if (mode === 'fallback') return fetchTelegramWebAFallback(url, build);

        const directOptions = { bypassCustomProtocolHandlers: true };
        if (request.method !== 'GET' || (!entry && !/\.(?:m?js|css|wasm)$/i.test(pathname))) {
            return net.fetch(request, directOptions);
        }

        const timeout = AbortSignal.timeout(entry ? WEB_A_ENTRY_TIMEOUT_MS : WEB_A_ASSET_TIMEOUT_MS);
        directOptions.signal = AbortSignal.any([request.signal, timeout]);
        if (entry) directOptions.cache = 'no-cache';
        let failure;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = await net.fetch(request, attempt === 0 ? directOptions : { ...directOptions, cache: 'reload' });
                if (mode !== 'direct' || request.signal.aborted) {
                    void response.body?.cancel().catch(() => {});
                    request.signal.throwIfAborted();
                    throw new Error('Switching Web A build');
                }
                const invalidEntry = entry && response.ok && !(response.headers.get('content-type') || '').includes('text/html');
                if (response.status < 500 && response.status !== 403 && response.status !== 451 && !invalidEntry) {
                    if (entry && response.ok && clearWebFallbackLatch()) {
                        console.log('[TG-PROXY] Web A loaded directly again');
                    }
                    return response;
                }
                void response.body?.cancel().catch(() => {});
                throw new Error(invalidEntry ? 'Unexpected content type for Web A' : `HTTP ${response.status}`);
            } catch (error) {
                if (mode !== 'direct' || request.signal.aborted) throw error;
                if (!timeout.aborted && (error?.code === 'ERR_ABORTED' || error?.message === 'net::ERR_ABORTED')) throw error;
                const reason = timeout.aborted ? 'Timed out' : String(error?.message || error)
                    .replace(/https?:\/\/\S+/gi, '[URL]').replace(/\s+/g, ' ').slice(0, 200);
                console.warn(`[TG-PROXY] Web A direct request failed (${pathname}, attempt ${attempt + 1}): ${reason}`);
                failure = { error, reason };
                // A disconnected machine says nothing about whether Telegram is reachable.
                if (!net.isOnline()) throw error;
                if (attempt > 0 || timeout.aborted) break;
                await delay(WEB_A_RETRY_DELAY_MS, undefined, { signal: directOptions.signal }).catch(() => {});
                if (mode !== 'direct' || request.signal.aborted || !net.isOnline()) throw error;
                if (timeout.aborted) break;
            }
        }

        if (rollback()) {
            scheduleFallbackReload();
            throw failure.error;
        }
        noteTelegramLoadFailure(failure.reason);
        if (!isWebFallbackEnabled()) throw failure.error;
        if (entry) {
            mode = 'fallback';
            return fetchTelegramWebAFallback(url);
        }
        mode = 'switching';
        scheduleFallbackReload();
        throw failure.error;
    }
    fetchTelegramAsset.accept = () => { accepting = true; };
    fetchTelegramAsset.rollback = rollback;
    fetchTelegramAsset.trial = () => trial;
    fetchTelegramAsset.confirm = async (attempt) => {
        if (!attempt || attempt !== trial) return;
        trial = null;
        if (!attempt.update.direct) await rememberBuild(attempt.update);
    };
    return fetchTelegramAsset;
}

function createWindow(state, onTelegramLink, options = {}) {
    const startHidden = options.startHidden === true;
    const mobileReference = process.env.TWD_MOBILE_REFERENCE === '1';
    const mobileReferenceWidth = Math.max(320, Number.parseInt(process.env.TWD_REFERENCE_WIDTH || '412', 10) || 412);
    const mobileReferenceHeight = Math.max(568, Number.parseInt(process.env.TWD_REFERENCE_HEIGHT || '915', 10) || 915);
    const initialSettings = loadSettings();
    installFlowsealWsRoute(session.defaultSession, initialSettings);
    let fallbackReloadScheduled = false;
    const fetchTelegramAsset = createTelegramAssetLoader(scheduleFallbackReload,
        process.env.TWD_SMOKE_HIDDEN === '1' && process.env.TWD_SMOKE_FALLBACK === '1', webUpdates());
    function isWebAUrl(url, protocol) {
        try {
            const u = new URL(url);
            return (!protocol || u.protocol === protocol) && u.hostname === 'web.telegram.org' &&
                (u.pathname === '/a' || u.pathname.startsWith('/a/'));
        } catch (_) { return false; }
    }
    function scheduleFallbackReload() {
        if (fallbackReloadScheduled || !mainWindow || mainWindow.isDestroyed()) return;
        fallbackReloadScheduled = true;
        setTimeout(() => {
            fallbackReloadScheduled = false;
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(freshWebAEntryUrl()).catch(() => {});
        }, 50);
    }
    const ALLOWED_PERMS = new Set([
        'notifications', 'media', 'mediaKeySystem',
        'clipboard-read', 'clipboard-sanitized-write',
        'display-capture', 'window-management',
    ]);
    function isTrustedPermissionOrigin(raw) {
        try {
            const u = new URL(String(raw || ''));
            return u.protocol === 'https:' && u.hostname === 'web.telegram.org' &&
                   (u.pathname === '/a' || u.pathname.startsWith('/a/') || u.pathname === '/');
        } catch (_) { return false; }
    }
    function isMainTelegramContents(webContents) {
        return !!(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents);
    }
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
        try {
            if (!isMainTelegramContents(webContents)) return callback(false);
            const url = (details && (details.requestingUrl || details.embeddingUrl)) || webContents.getURL() || '';
            if (!isTrustedPermissionOrigin(url)) return callback(false);
            if (!ALLOWED_PERMS.has(permission)) return callback(false);
            return callback(true);
        } catch (_) { return callback(false); }
    });
    session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
        try {
            if (!isMainTelegramContents(webContents)) return false;
            const raw = requestingOrigin || (details && (details.requestingUrl || details.embeddingUrl)) || webContents.getURL() || '';
            return isTrustedPermissionOrigin(raw) && ALLOWED_PERMS.has(permission);
        } catch (_) { return false; }
    });

    const ASSET_TRANSFORMS = [injectTelegramWorkerProxy, injectTelegramExtendedPins, injectFolderUnread, injectTelegramForward, injectTelegramViewerDownload, injectTelegramNotifications, injectTelegramUi];
    function makeTelegramHandler(protocol) {
        return async (request) => {
            const url = request.url;
            if (isTelegramWebsyncUrl(url)) return telegramWebsyncNoopResponse();
            if (!isWebAUrl(url, protocol)) {
                if (shouldBlockDirectTelegram(url)) return blockedTransportResponse();
                return net.fetch(request, { bypassCustomProtocolHandlers: true });
            }
            let resp = await fetchTelegramAsset(request, url);
            for (const transform of ASSET_TRANSFORMS) resp = await transform(resp, url);
            const ct = (resp.headers.get('content-type') || '').toLowerCase();
            if (!ct.includes('text/html')) return resp;
            const settings = loadSettings();
            let body = await resp.text();
            body = injectExtendedPinsPrelude(body, settings.messages_extended_pins === true);
            body = body.replace(/<meta[^>]*http-equiv=["']content-security-policy["'][^>]*>/gi, '');
            body = body.replace(/<meta[^>]*http-equiv=["']content-security-policy-report-only["'][^>]*>/gi, '');
            body = injectStartupSurface(body, startupTheme(settings));
            body = injectStartupSplash(body, startupTheme(settings));
            const headers = new Headers(resp.headers);
            for (const name of ['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'content-length']) headers.delete(name);
            return new Response(body, { status: resp.status, statusText: resp.statusText, headers });
        };
    }

    // Telegram now delivers CSP via <meta http-equiv="Content-Security-Policy"> (see /a/ HTML)
    // – stripping response headers alone is no longer enough and the page stays white
    // (inline executeJavaScript / service-worker bootstraps are blocked). Intercept the
    // HTML document and remove the meta tag. Uses session.protocol.handle + net.fetch
    // (bypassCustomProtocolHandlers avoids recursion). Falls back to header strip only
    // if handle is unavailable/rejected.
    try {
        const ses = session.defaultSession;
        const canHandle = typeof ses.protocol.handle === 'function';
        let already = false;
        try { already = ses.protocol.isProtocolHandled ? ses.protocol.isProtocolHandled('https') : false; } catch (_) {}
        if (canHandle && !already) {
            ses.protocol.handle('https', makeTelegramHandler('https:'));
            // Mirror for http (TG may redirect http→https, but cover it)
            try {
                const httpAlready = ses.protocol.isProtocolHandled ? ses.protocol.isProtocolHandled('http') : false;
                if (!httpAlready) ses.protocol.handle('http', makeTelegramHandler('http:'));
            } catch (_) {}
        }
    } catch (e) {
        console.error('[CSP] protocol.handle failed, fallback to header strip only:', e.message);
    }

    mainWindow = new BrowserWindow({
        width: mobileReference ? mobileReferenceWidth : 1280,
        height: mobileReference ? mobileReferenceHeight : 860,
        minWidth: mobileReference ? 320 : 640,
        minHeight: mobileReference ? 568 : 480,
        backgroundColor: startupBackground(startupTheme(initialSettings)),
        title: mobileReference ? 'Telegram Web Desktop - Mobile Reference' : 'Telegram Web Desktop',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            backgroundThrottling: true,
        },
    });
    if (mobileReference) {
        // Keep the renderer viewport deterministic so DOM measurements match the Android
        // target instead of including the Windows title-bar/frame size.
        try { mainWindow.setContentSize(mobileReferenceWidth, mobileReferenceHeight); } catch (_) {}
        try { mainWindow.center(); } catch (_) {}
        try {
            mainWindow.webContents.setUserAgent(
                'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 ' +
                '(KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36'
            );
        } catch (_) {}
    }

    // CSP can be delivered as HTTP header (older) or as <meta http-equiv> (current).
    // protocol.handle above strips the meta; this strips the header variant.
    // Keys are lower-cased by Electron but be defensive and strip case-insensitively.
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        if (!/^https:\/\/web\.telegram\.org\/a(?:\/|[?#]|$)/i.test(details.url || '')) {
            return callback({ responseHeaders: details.responseHeaders || {} });
        }
        const headers = details.responseHeaders || {};
        for (const key of Object.keys(headers)) {
            const lk = key.toLowerCase();
            if (lk === 'content-security-policy' || lk === 'content-security-policy-report-only' || lk === 'x-frame-options') {
                delete headers[key];
            }
        }
        callback({ responseHeaders: headers });
    });

    mainWindow.webContents.on('console-message', (event) => {
        const message = String(event.message || '');
        if (
            message.includes('Failed to fetch') ||
            message.includes('MTProtoSender') ||
            message.includes('Using fallback') ||
            message.includes('HTTP connection failed') ||
            message.includes('WebSocket connection') ||
            message.includes('Bad authKeyId') ||
            message.includes('PromisedWebSockets') ||
            message.includes('CORS policy') ||
            message.includes('[ERROR]') ||
            message.includes('[WARN]')
        ) return;
        const levels = { info: 'INFO', warning: 'WARN', error: 'ERROR' };
        console.log(`[PAGE ${levels[event.level] || String(event.level || '').toUpperCase()}]`, message);
    });

    mainWindow.webContents.on('dom-ready', () => {
        const { NOTIF_INTERCEPT_JS } = getScripts();
        mainWindow.webContents.executeJavaScript(NOTIF_INTERCEPT_JS).catch(e => console.error('[NOTIF]', e));
    });

    let injectPromise = null;
    const injectAll = () => {
        if (injectPromise || !mainWindow || mainWindow.isDestroyed()) return injectPromise;
        injectPromise = (async () => {
            // Keep ordering deterministic and avoid piling many executeJavaScript
            // calls onto WebContents while a load is still settling.
            const { NOTIF_INTERCEPT_JS, EXTERNAL_JS, UI_JS } = getScripts();
            const settings = loadSettings();
            const allScripts = [NOTIF_INTERCEPT_JS, EXTERNAL_JS, UI_JS, ...loadFeatureScripts(settings), ...loadAddonScripts()];
            for (const script of allScripts) {
                if (!mainWindow || mainWindow.isDestroyed()) break;
                try { await mainWindow.webContents.executeJavaScript(script); }
                catch (e) { console.error('[SCRIPT]', e); }
            }
        })().finally(() => { injectPromise = null; });
        return injectPromise;
    };

    async function verifyWebUpdate(attempt) {
        for (let i = 0; i < 30 && attempt === fetchTelegramAsset.trial(); i++) {
            if (forceQuit || !getWindow()) return;
            const version = await mainWindow.webContents.executeJavaScript(
                'window.__twdTelegramRuntime?.getGlobal?.() && window.__twdWebVersion'
            ).catch(() => null);
            if (version === attempt.update.version) {
                await fetchTelegramAsset.confirm(attempt);
                return;
            }
            await delay(1000);
        }
        if (attempt === fetchTelegramAsset.trial() && fetchTelegramAsset.rollback()) scheduleFallbackReload();
    }
    mainWindow.webContents.on('did-finish-load', () => {
        const trial = fetchTelegramAsset.trial();
        if (trial) void verifyWebUpdate(trial).catch(e => console.warn('[TWD-WEB] Cannot save revision:', e.message));
        const s = loadSettings();
        if (s.devtools_enabled) mainWindow.webContents.openDevTools();
        void injectAll();
    });

    // Watchdog: TG's self-reload ("Reload" in the chat list) goes through a service
    // worker, and did-finish-load can fire on an intermediate load and miss the final page.
    // Verify the notification interceptor independently from the UI marker: a long-lived
    // page can keep our UI while Telegram restores browser notification globals underneath it.
    // Hidden in the tray nobody sees a missing UI; the in-page health timers keep notification
    // hooks alive, so a slower check only has to catch Telegram's own self-reload.
    const WATCHDOG_VISIBLE_MS = 3000, WATCHDOG_HIDDEN_MS = 15000;
    let lastWatchdogAt = 0;
    setInterval(() => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading() || injectPromise) return;
        const visible = mainWindow.isVisible() && !mainWindow.isMinimized();
        if (!visible && Date.now() - lastWatchdogAt < WATCHDOG_HIDDEN_MS) return;
        lastWatchdogAt = Date.now();
        mainWindow.webContents.executeJavaScript(
            '!!window.__tgUIInjected && !!window.__tgNotifIntercept && !!window.__twdNotifHealthTimer && typeof window.__twdNotifRepair === "function"',
            true
        )
            .then(ok => { if (!ok) void injectAll(); })
            .catch(() => {});
    }, WATCHDOG_VISIBLE_MS);

    // Developer tools are a user-controlled capability. When disabled, consume every
    // common DevTools accelerator and also close any DevTools window opened through
    // another Electron path. This keeps the setting authoritative rather than merely
    // controlling whether DevTools auto-open at startup.
    const devToolsAllowed = () => {
        try { return loadSettings().devtools_enabled === true; }
        catch (_) { return false; }
    };
    mainWindow.webContents.on('devtools-opened', () => {
        if (!devToolsAllowed() && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.closeDevTools();
        }
    });
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const key = String(input.key || '').toLowerCase();
        const command = !!(input.control || input.meta);
        const devToolsShortcut =
            key === 'f12' ||
            (command && input.shift && (key === 'i' || key === 'j' || key === 'c')) ||
            (input.meta && input.alt && (key === 'i' || key === 'j' || key === 'c'));
        if (!devToolsShortcut) return;

        event.preventDefault();
        if (!devToolsAllowed()) {
            if (mainWindow.webContents.isDevToolsOpened()) mainWindow.webContents.closeDevTools();
            return;
        }
        if (mainWindow.webContents.isDevToolsOpened()) mainWindow.webContents.closeDevTools();
        else mainWindow.webContents.openDevTools();
    });

    mainWindow.webContents.on('context-menu', (e, params) => {
        const menu = new Menu();
        const ef = params.editFlags || {};

        if (params.mediaType === 'image' && params.srcURL) {
            menu.append(new MenuItem({
                label: 'Сохранить изображение',
                click: () => mainWindow.webContents.downloadURL(params.srcURL),
            }));
            menu.append(new MenuItem({
                label: 'Копировать изображение',
                click: () => mainWindow.webContents.copyImageAt(params.x, params.y),
            }));
        }

        if (params.isEditable) {
            if (menu.items.length) menu.append(new MenuItem({ type: 'separator' }));
            menu.append(new MenuItem({ role: 'undo',   label: 'Отменить',  enabled: ef.canUndo }));
            menu.append(new MenuItem({ role: 'redo',   label: 'Повторить', enabled: ef.canRedo }));
            menu.append(new MenuItem({ type: 'separator' }));
            menu.append(new MenuItem({ role: 'cut',    label: 'Вырезать',  enabled: ef.canCut }));
            menu.append(new MenuItem({ role: 'copy',   label: 'Копировать', enabled: ef.canCopy }));
            menu.append(new MenuItem({ role: 'paste',  label: 'Вставить',  enabled: ef.canPaste }));
            menu.append(new MenuItem({ role: 'delete', label: 'Удалить',   enabled: ef.canDelete }));
            menu.append(new MenuItem({ type: 'separator' }));
            menu.append(new MenuItem({ role: 'selectAll', label: 'Выделить всё', enabled: ef.canSelectAll }));
        } else if (params.selectionText && params.selectionText.trim()) {
            if (menu.items.length) menu.append(new MenuItem({ type: 'separator' }));
            menu.append(new MenuItem({ role: 'copy', label: 'Копировать' }));
        }

        if (!menu.items.length) return;
        menu.popup({ window: mainWindow });
    });

    // Wake Telegram explicitly when Electron shows/focuses the window: Web A can
    // otherwise keep body.in-background after auth even though the DOM is ready.
    const wakeTelegramForeground = () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.webContents.executeJavaScript(
            `try{window.__tgHiddenCtrl&&window.__tgHiddenCtrl.wakeForeground()}catch(e){}`
        ).catch(()=>{});
    };
    mainWindow.on('blur', () => {
        mainWindow.webContents.executeJavaScript(`try{window.__tgHiddenCtrl&&window.__tgHiddenCtrl.setHasFocus(false)}catch(e){}`).catch(()=>{});
    });
    mainWindow.on('focus', wakeTelegramForeground);

    mainWindow.webContents.session.on('will-download', (event, item) => {
        const settings = loadSettings();
        const originalFilename = sanitizeFilename(item.getFilename());

        const downloadDir = settings.save_path || app.getPath('downloads');
        try {
            fs.mkdirSync(downloadDir, { recursive: true });
        } catch (e) {
            console.error('[DOWNLOAD] save directory is unavailable:', e && e.message ? e.message : e);
            try { item.cancel(); } catch (_) {}
            return;
        }
        let releasePath;
        try {
            item.setSavePath(uniquePath(path.join(downloadDir, originalFilename)));
            releasePath = reservePath(item.getSavePath());
        } catch (e) {
            // An unhandled throw here leaves Chromium to pick its own path and overwrite rules.
            console.error('[DOWNLOAD] no free file name:', e && e.message ? e.message : e);
            try { item.cancel(); } catch (_) {}
            return;
        }

        const savePath = item.getSavePath();
        const filename = path.basename(savePath) || originalFilename;
        const bytes = () => ({
            received: Math.max(0, Number(item.getReceivedBytes()) || 0),
            total: Math.max(0, Number(item.getTotalBytes()) || 0),
        });

        const id = addDownloadRecord(state, { url: item.getURL(), filename, path: savePath, total: bytes().total });
        trackActive(id, item);

        // origName is the name as sent in the message (renderer matches mid by it); filename is the actual saved name (for the manager).
        sendDownloadEvent({ type: 'start', id, filename, origName: originalFilename, total: bytes().total });

        item.on('updated', (event, dlState) => {
            const { received, total } = bytes();
            if (dlState === 'interrupted') {
                patchDownloadRecord(state, id, { status: 'failed', recv: received, total });
                sendDownloadEvent({ type: 'done', id, status: 'failed', received, total });
            } else {
                patchDownloadRecord(state, id, { recv: received, total }, false);
                sendDownloadEvent({ type: 'progress', id, received, total });
            }
        });

        item.once('done', (event, dlState) => {
            untrackActive(id);
            releasePath();
            const status = dlState === 'completed' ? 'completed' : (dlState === 'cancelled' ? 'cancelled' : 'failed');
            // User-cancelled: drop the partial file.
            if (status === 'cancelled' && savePath) { try { fs.unlinkSync(savePath); } catch (e) {} }
            const { received, total } = bytes();
            patchDownloadRecord(state, id, { status, path: item.getSavePath(), recv: received, total });
            sendDownloadEvent({ type: 'done', id, status, received, total });
        });
    });

    // Hard-locks the /A (webZ) version. /K is a separate app (webK) our injections/
    // addons aren't built for — any navigation/redirect to /k is cancelled and sent back to /A.
    const isKVersionUrl = (url) => {
        try {
            const u = new URL(url);
            return /(^|\.)telegram\.org$/i.test(u.hostname) && /^\/k(\/|$)/.test(u.pathname);
        } catch (e) { return false; }
    };
    const forceAVersion = (e) => {
        if (e) e.preventDefault();
        // Doesn't reload needlessly while already on /A — only loads when we'd actually land on /K.
        mainWindow.loadURL(TG_URL).catch(() => {});
    };

    const isTrustedMainUrl = (url) => {
        try {
            const u = new URL(url);
            return u.protocol === 'https:' && u.hostname === 'web.telegram.org' &&
                   (u.pathname === '/a' || u.pathname.startsWith('/a/'));
        } catch (_) { return false; }
    };
    const openExternalWebUrl = (url) => {
        try {
            const u = new URL(url);
            const host = u.hostname.toLowerCase().replace(/^www\./, '');
            const isTelegramLink = u.protocol === 'tg:' ||
                ((u.protocol === 'https:' || u.protocol === 'http:') &&
                 ['t.me', 'telegram.me', 'telegram.dog'].includes(host));
            if (isTelegramLink && typeof onTelegramLink === 'function') {
                onTelegramLink(u.toString());
                return;
            }
            if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.toString()).catch(() => {});
        } catch (_) {}
    };

    mainWindow.webContents.on('will-navigate', (e, url) => {
        if (isWebAUrl(url, 'https:') && new URL(url).searchParams.has('__twd_web_update')) fetchTelegramAsset.accept();
        if (isKVersionUrl(url)) { forceAVersion(e); return; }
        if (url.startsWith('blob:')) { e.preventDefault(); return; }
        if (!isTrustedMainUrl(url)) {
            e.preventDefault();
            openExternalWebUrl(url);
        }
    });
    mainWindow.webContents.on('will-redirect', (e, url) => {
        if (isKVersionUrl(url)) { forceAVersion(e); return; }
        if (!isTrustedMainUrl(url)) {
            e.preventDefault();
            openExternalWebUrl(url);
        }
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (isKVersionUrl(url)) { mainWindow.loadURL(TG_URL).catch(() => {}); return { action: 'deny' }; }
        if (!isTrustedMainUrl(url)) openExternalWebUrl(url);
        return { action: 'deny' };
    });

    // A renderer crash used to leave a perfectly valid BrowserWindow showing a white
    // surface, while the tray still held a reference to it. Recover the Telegram page
    // in-place, but cap retries so a deterministic startup crash cannot spin forever.
    const rendererRecoveries = [];
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        if (forceQuit || !mainWindow || mainWindow.isDestroyed()) return;
        fetchTelegramAsset.rollback();
        const now = Date.now();
        while (rendererRecoveries.length && now - rendererRecoveries[0] > 60000) rendererRecoveries.shift();
        if (rendererRecoveries.length >= 3) {
            console.error('[WINDOW] renderer repeatedly failed; automatic reload stopped', details);
            return;
        }
        rendererRecoveries.push(now);
        console.error('[WINDOW] renderer process gone; reloading Telegram', details);
        setTimeout(() => {
            if (!forceQuit && mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(TG_URL).catch(() => {});
        }, 300);
    });

    // A failed main-frame load (offline at logon, DNS hiccup) otherwise stays an error page until restart.
    let loadRetryDelay = 0, loadRetryTimer = null;
    mainWindow.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
        if (!isMainFrame || code === -3 || forceQuit || !mainWindow || mainWindow.isDestroyed()) return;
        fetchTelegramAsset.rollback();
        loadRetryDelay = Math.min(60000, loadRetryDelay ? loadRetryDelay * 2 : 5000);
        clearTimeout(loadRetryTimer);
        console.warn(`[WINDOW] Telegram load failed (${code} ${description}); retrying in ${loadRetryDelay / 1000}s`);
        loadRetryTimer = setTimeout(() => {
            if (!forceQuit && mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(TG_URL).catch(() => {});
        }, loadRetryDelay);
    });
    mainWindow.webContents.on('did-finish-load', () => { loadRetryDelay = 0; });

    const emitWindowState = () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        try {
            mainWindow.webContents.send('window-state-changed', {
                visible: mainWindow.isVisible(),
                minimized: mainWindow.isMinimized(),
            });
        } catch (_) {}
    };

    mainWindow.on('ready-to-show', () => {
        if (process.env.TWD_SMOKE_HIDDEN === '1' || startHidden) return;
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (!mobileReference) {
            try { if (!mainWindow.isMaximized()) mainWindow.maximize(); } catch (_) {}
        } else {
            try { mainWindow.setContentSize(mobileReferenceWidth, mobileReferenceHeight); } catch (_) {}
            try { mainWindow.center(); } catch (_) {}
        }
        mainWindow.show();
        mainWindow.focus();
    });
    state.setTaskbarBadge = createTaskbarBadge(mainWindow, require('electron'));

    // Chromium can occasionally keep a valid, fully rendered DOM while the Windows
    // compositor surface stays blank after a renderer reload. Force a few full paints
    // around load/show/restore instead of making the user minimize or restart the app.
    let repaintTimers = [];
    function repaintWindowSurface() {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        for (const timer of repaintTimers) clearTimeout(timer);
        repaintTimers = [];
        const repaint = () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            try { mainWindow.webContents.invalidate(); } catch (_) {}
        };
        repaint();
        repaintTimers.push(setTimeout(repaint, 60));
        repaintTimers.push(setTimeout(repaint, 220));
    }

    mainWindow.on('show', () => { wakeTelegramForeground(); repaintWindowSurface(); emitWindowState(); });
    mainWindow.on('restore', () => { wakeTelegramForeground(); repaintWindowSurface(); emitWindowState(); });
    mainWindow.on('minimize', emitWindowState);

    // A reload mid-transition can leave the column width stale. Limit the
    // extra layout pass to startup. A monitor move already resizes the list.
    let _nudging = false;
    function nudgeRelayout() {
        if (_nudging || !mainWindow || mainWindow.isDestroyed()) return;
        _nudging = true;
        repaintWindowSurface();
        try {
            const wc = mainWindow.webContents;
            const z = wc.getZoomFactor();
            wc.setZoomFactor(z + 0.001);
            setTimeout(() => {
                try { wc.setZoomFactor(z); } catch (e) {}
                repaintWindowSurface();
                _nudging = false;
            }, 50);
        } catch (e) { _nudging = false; }
    }
    mainWindow.webContents.on('did-finish-load', () => {
        repaintWindowSurface();
        setTimeout(nudgeRelayout, 500);
    });
    mainWindow.webContents.on('did-stop-loading', repaintWindowSurface);
    mainWindow.on('hide', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        emitWindowState();
        mainWindow.webContents.executeJavaScript(`try{window.__tgHiddenCtrl&&window.__tgHiddenCtrl.setHasFocus(false)}catch(e){}`).catch(()=>{});
    });
    mainWindow.on('close', (e) => {
        if (forceQuit) return;
        const settings = loadSettings();
        if (settings.minimize_to_tray) {
            e.preventDefault();
            mainWindow.hide();
        }
    });
    mainWindow.on('closed', () => {
        delete state.setTaskbarBadge;
        mainWindow = null;
        // The notification popup is another BrowserWindow, so relying on
        // window-all-closed can leave the process/tray alive after the main window is
        // gone. If X really closed the main window (not hide-to-tray), terminate the
        // app explicitly; otherwise tray actions later target a destroyed object.
        if (!forceQuit) setImmediate(() => { if (!forceQuit) app.quit(); });
    });

    refreshPatchedTelegramAssetCache(session.defaultSession)
        .catch((e) => console.warn('[TWD-MEMORY] CacheStorage refresh failed:', e && e.message ? e.message : e))
        .finally(() => {
            const url = initialSettings.proxy_web_fallback_latched === true ? freshWebAEntryUrl() : TG_URL;
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(url).catch(() => {});
        });
    return mainWindow;
}

module.exports = { createWindow, getWindow };
