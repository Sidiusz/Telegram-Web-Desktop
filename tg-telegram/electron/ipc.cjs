'use strict';
const { ipcMain, shell, dialog, app, Menu, MenuItem, BrowserWindow } = require('electron');
const { init: initNotifications, queueNotification } = require('./notification.cjs');
const { loadSettings, saveSettings } = require('./settings.cjs');
const { getLogDir, getProxyLogLines } = require('./app-log.cjs');
const { configureProxySettings, setProxyMode, forceProxyReconnect, updateProxyOptions, getProxyStatus, getProxyBootstrap, refreshFlowsealDomains, testProxyConnectivity } = require('./tg-flowseal-route.cjs');
const { getFallbackInfo } = require('./telegram-web-fallback.cjs');
const { loadDownloads, saveDownloads, flushDownloads, deleteDownload, addDownloadRecord, patchDownloadRecord, cancelActive } = require('./downloads.cjs');
const { getAddons, deleteAddon, openAddonsFolder, toggleAddon } = require('./addons.cjs');
const { uniquePath, reservePath, sanitizeFilename, markFromInternet } = require('./utils.cjs');
const { historyConfig, privacyConfig } = require('./renderer-config.cjs');
const path = require('path');
const fs = require('fs');
const { updateTrayBadge, setTrayLang, getTrayBaseDataURL } = require('./tray.cjs');
const { checkForUpdate, downloadPendingUpdate, scheduleChecks, init: initUpdater, fetchChangelog, fetchReleases } = require('./updater.cjs');

const TG_URL = 'https://web.telegram.org/a/';


const SAFE_OPEN_EXTS = new Set([
    '.jpg','.jpeg','.png','.gif','.webp','.bmp','.avif','.heic','.tif','.tiff',
    '.mp4','.mkv','.webm','.mov','.avi','.m4v','.mp3','.ogg','.opus','.wav','.flac','.m4a','.aac',
    '.pdf','.txt','.md','.csv','.json','.docx','.xlsx','.pptx','.odt','.ods','.odp',
    '.zip','.rar','.7z','.tar','.gz','.tgz'
]);
function isSafeToOpenPath(filePath) {
    return SAFE_OPEN_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}
function isSafeExternalUrl(raw) {
    try { const u = new URL(String(raw || '')); return u.protocol === 'https:' || u.protocol === 'http:'; }
    catch (_) { return false; }
}
function isSafeImageResourceUrl(raw) {
    const s = String(raw || '');
    if (/^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,/i.test(s)) return s.length <= 32 * 1024 * 1024;
    try {
        const u = new URL(s);
        return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'blob:';
    } catch (_) { return false; }
}
function normalizeDownloadId(value) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;
}

// UI language (set via report_lang) — used for notification strings in main, where the renderer's T() isn't available.
let _uiLang = 'ru';
const NTR = {
    open:          { ru: 'Открыть',                   en: 'Open' },
    read:          { ru: 'Прочитано',                 en: 'Read' },
    anon:          { ru: 'Анонимный пользователь',    en: 'Anonymous user' },
    new_msg_hidden:{ ru: 'Вам пришло новое сообщение', en: 'You have a new message' },
    save_ask:      { ru: 'Сохранить файл из Telegram?', en: 'Save a file from Telegram?' },
    save_ask_detail:{ ru: 'Сохранение начато без вашего клика.', en: 'The save started without a click from you.' },
    save:          { ru: 'Сохранить',                 en: 'Save' },
    cancel:        { ru: 'Отмена',                    en: 'Cancel' },
};
const ntr = (k) => { const e = NTR[k]; return (e && (e[_uiLang] || e.en)) || k; };

let state = {
    downloads: [],
    downloadCounter: 0,
    settings: null,
};

function initState() {
    state.settings = loadSettings();
    // Message anti-delete/edit history is session-only. Remove files left by pre-1.3.1 builds.
    for (const name of ['message-history.json', 'message-history.json.bak']) {
        try { fs.unlinkSync(path.join(app.getPath('userData'), name)); } catch (_) {}
    }
    state.downloads = loadDownloads();
    if (state.downloads.length > 0) {
        state.downloadCounter = state.downloads.reduce((max, d) => Math.max(max, d.id), 0);
    }
    app.on('will-quit', flushDownloads);
}

function getState() { return state; }

function registerIpc(getWindow) {
    const approvedSavePaths = new Map();
    const isTrustedEvent = (event) => {
        try {
            const win = getWindow();
            if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
            const raw = (event.senderFrame && event.senderFrame.url) || event.sender.getURL() || '';
            const u = new URL(raw);
            return u.protocol === 'https:' && u.hostname === 'web.telegram.org' && (u.pathname === '/a' || u.pathname.startsWith('/a/'));
        } catch (_) { return false; }
    };
    const handle = (channel, listener) => ipcMain.handle(channel, (event, ...args) => {
        if (!isTrustedEvent(event)) throw new Error('Forbidden IPC sender');
        return listener(event, ...args);
    });

    initNotifications(getWindow);
    initUpdater(getWindow);
    scheduleChecks();

    handle('get_settings', () => {
        state.settings = loadSettings();
        return state.settings;
    });
    // Preload asks these synchronously at document_start, before senderFrame.url is guaranteed
    // to contain the committed Telegram URL, so they are bound to the exact main WebContents.
    function handleSync(channel, build) {
        ipcMain.on(channel, (event) => {
            try {
                const win = getWindow();
                event.returnValue = win && !win.isDestroyed() && event.sender === win.webContents ? build() : null;
            } catch (_) { event.returnValue = null; }
        });
    }
    handleSync('get_history_bootstrap', () => historyConfig(state.settings || loadSettings()));
    handleSync('get_privacy_bootstrap', () => privacyConfig(state.settings || loadSettings()));
    handleSync('get_proxy_bootstrap', () => getProxyBootstrap());

    handle('get_app_info', () => ({
        version: app.getVersion(),
    }));
    handle('get_window_state', () => {
        const win = getWindow();
        return win && !win.isDestroyed() ? {
            visible: win.isVisible(),
            minimized: win.isMinimized(),
        } : { visible: false, minimized: true };
    });

    handle('get_proxy_status', () => Object.assign(getProxyStatus(), { fallback: getFallbackInfo(), log: getProxyLogLines() }));
    handle('open_logs_folder', async () => {
        const dir = getLogDir();
        if (!dir) return { ok: false, error: 'log is not available' };
        const error = await shell.openPath(dir);
        return { ok: !error, error: error || '' };
    });
    handle('set_proxy_mode', (e, { mode }) => {
        const status = setProxyMode(mode); state.settings = loadSettings(); return status;
    });
    handle('reconnect_proxy', () => {
        const status = forceProxyReconnect('renderer-network-stall');
        state.settings = loadSettings();
        return status;
    });
    handle('save_proxy_options', (e, options) => {
        const status = updateProxyOptions(options || {}); state.settings = loadSettings(); return status;
    });
    handle('refresh_proxy_domains', async () => {
        const result = await refreshFlowsealDomains(); return Object.assign(result, { status: getProxyStatus() });
    });
    handle('test_proxy_connectivity', () => testProxyConnectivity());

    handle('show_notification', (e, { title, body, icon, sender, peerId }) => {
        const settings = state.settings || loadSettings();
        if (!settings.popup_notifications) return;

        const hideSender = settings.notif_hide_sender === true;
        const hideText = settings.notif_hide_text === true;
        const hideAvatar = hideSender || settings.notif_hide_avatar === true;
        queueNotification({
            title: hideSender ? ntr('anon') : (sender || title || 'Telegram'),
            body: hideText ? ntr('new_msg_hidden') : body,
            icon: hideAvatar ? '' : icon,
            anon: hideSender,
            peerId,
            btnOpen: ntr('open'),
            btnRead: ntr('read'),
            duration: settings.notif_duration || 6,
        });
    });

    // UI Lab visual variants bypass user privacy so every state can be inspected.
    // The settings preview uses the real duration/privacy/avatar settings, but still
    // bypasses popup/category enablement because clicking «Check» is an explicit test.
    handle('preview_notification', (e, { mode, icon, peerId, title, body, previewSettings } = {}) => {
        const allowed = new Set(['normal','hidden-text','hidden-sender','hidden-all','no-avatar','long-text','settings']);
        const variant = allowed.has(mode) ? mode : 'normal';
        const settings = state.settings || loadSettings();
        const settingsPreview = variant === 'settings';
        const explicit = previewSettings && typeof previewSettings === 'object' ? previewSettings : null;
        const hideSender = settingsPreview
            ? (explicit ? explicit.hideSender === true : settings.notif_hide_sender === true)
            : (variant === 'hidden-sender' || variant === 'hidden-all');
        const hideText = settingsPreview
            ? (explicit ? explicit.hideText === true : settings.notif_hide_text === true)
            : (variant === 'hidden-text' || variant === 'hidden-all');
        const hideAvatar = settingsPreview
            ? (hideSender || (explicit ? explicit.hideAvatar === true : settings.notif_hide_avatar === true))
            : (hideSender || variant === 'no-avatar');
        const previewBody = variant === 'long-text'
            ? (body || 'Длинный тестовый текст уведомления для проверки переноса строк, высоты карточки и поведения кнопок в расширенном desktop popup.')
            : (body || 'Тестовое сообщение для проверки desktop popup.');
        queueNotification({
            title: hideSender ? ntr('anon') : (title || (settingsPreview ? 'Telegram' : 'UI Lab')),
            body: hideText ? ntr('new_msg_hidden') : previewBody,
            icon: hideAvatar ? '' : icon,
            anon: hideSender,
            peerId,
            btnOpen: ntr('open'),
            btnRead: ntr('read'),
            duration: settingsPreview
                ? (explicit && Number.isFinite(Number(explicit.duration)) ? Number(explicit.duration) : (settings.notif_duration || 6))
                : 12,
        });
        return { ok: true, mode: variant };
    });

    const MAIN_OWNED_SETTINGS = ['proxy_auto_latched', 'proxy_web_fallback_latched', 'proxy_last_good_control_domain', 'proxy_last_good_media_domain', 'skipped_version'];
    handle('save_settings', (e, { settings }) => {
        const current = loadSettings();
        state.settings = current;
        const previousPrivacy = privacyConfig(current);
        const next = Object.assign({}, settings || {});
        // Main-owned state: the page sends whole snapshots, which must not revert these.
        for (const k of MAIN_OWNED_SETTINGS) delete next[k];
        if (Object.prototype.hasOwnProperty.call(next, 'save_path') && next.save_path !== current.save_path) {
            const grant = approvedSavePaths.get(e.sender.id);
            let accepted = false;
            try {
                const requested = path.resolve(String(next.save_path || ''));
                accepted = !!grant && grant.expires >= Date.now() && requested === grant.path && fs.statSync(requested).isDirectory();
            } catch (_) {}
            if (!accepted) next.save_path = current.save_path;
            else approvedSavePaths.delete(e.sender.id);
        }
        saveSettings(next);
        state.settings = loadSettings();
        const proxyConfigKeys = [
            'proxy_mode','proxy_auto_latched','proxy_domain_source','proxy_custom_domains','proxy_pinned_domain',
            'proxy_worker_enabled','proxy_worker_domains','proxy_auto_failures','proxy_auto_window_sec',
            'proxy_web_fallback','proxy_web_fallback_latched','proxy_dc_ips',
        ];
        const proxyConfigChanged = proxyConfigKeys.some(k => JSON.stringify(current[k]) !== JSON.stringify(state.settings[k]));
        const privacy = privacyConfig(state.settings);
        if (JSON.stringify(privacy) !== JSON.stringify(previousPrivacy)) {
            const win = getWindow();
            if (win && !win.isDestroyed()) win.webContents.send('privacy-state-changed', privacy);
        }
        {
            const win = getWindow();
            if (win && !win.isDestroyed()) win.webContents.send('settings-changed', state.settings);
        }
        if (proxyConfigChanged) configureProxySettings(state.settings);
        if (current.update_check_interval !== state.settings.update_check_interval) scheduleChecks();
        if (state.settings.devtools_enabled !== true) {
            const win = getWindow();
            if (win && !win.isDestroyed() && win.webContents.isDevToolsOpened()) {
                win.webContents.closeDevTools();
            }
        }
    });

    // DevTools may only be opened after the persisted setting has been enabled.
    // Closing is always allowed so disabling the setting takes effect immediately.
    handle('toggle_devtools', (e, { open }) => {
        const win = getWindow();
        if (!win) return;
        if (!open) {
            win.webContents.closeDevTools();
            return { open: false };
        }
        const settings = state.settings || loadSettings();
        if (settings.devtools_enabled !== true) return { error: 'disabled', open: false };
        win.webContents.openDevTools();
        return { open: true };
    });

    handle('open_url', (e, { url }) => {
        if (!isSafeExternalUrl(url)) return { error: 'invalid-url' };
        return shell.openExternal(String(url));
    });

    // Windows owns the default-app decision. We only open our per-user entry;
    // never try to write the protected UserChoice association ourselves.
    handle('open_default_apps', () => {
        if (process.platform !== 'win32') return { error: 'unsupported' };
        const appName = encodeURIComponent('Telegram Web Desktop');
        return shell.openExternal('ms-settings:defaultapps?registeredAppUser=' + appName);
    });

    handle('open_folder_dialog', async (e) => {
        const win = getWindow();
        const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths.length) return null;
        const selected = path.resolve(result.filePaths[0]);
        approvedSavePaths.set(e.sender.id, { path: selected, expires: Date.now() + 60_000 });
        return selected;
    });

    // Check existence on the fly — the filesystem is the source of truth, since a saved
    // 'completed' status can be stale; exists===false tells the renderer to skip the checkmark (see restoreForChat).
    // Renderer only needs presentation/binding metadata. Do not expose absolute
    // local paths or source URLs from the desktop filesystem to the Telegram page.
    // Thousands of records: stat them off the main thread instead of one sync call each.
    handle('get_downloads', (event, { peerId } = {}) => Promise.all(state.downloads
        .filter(d => peerId == null || String(d.peerId) === String(peerId))
        .map(async d => {
            const stat = d.path ? await fs.promises.stat(d.path).catch(() => null) : null;
            const exists = !!stat;
            let recv = Number.isSafeInteger(d.recv) && d.recv >= 0 ? d.recv : 0;
            let total = Number.isSafeInteger(d.total) && d.total >= 0 ? d.total : 0;
            // Backfill old completed records created before byte counts were persisted.
            if (exists && d.status === 'completed' && !total) total = Math.max(0, Number(stat.size) || 0);
            if (d.status === 'completed' && total && !recv) recv = total;
            return {
                id: d.id,
                filename: d.filename,
                status: d.status,
                recv,
                total,
                mid: d.mid,
                peerId: d.peerId,
                exists,
            };
        })));

    // Bind a download to a message (to restore status after restart).
    handle('bind_download', (e, { id, mid, peerId } = {}) => {
        const safeId = Number(id);
        const safeMid = String(mid == null ? '' : mid);
        const safePeer = String(peerId == null ? '' : peerId);
        if (!Number.isInteger(safeId) || safeId <= 0) return { error: 'invalid-id' };
        if (!/^-?\d{1,32}$/.test(safeMid) || !/^-?\d{1,32}$/.test(safePeer)) return { error: 'invalid-binding' };
        const item = state.downloads.find(d => d.id === safeId);
        if (!item) return { error: 'missing' };
        item.mid = safeMid;
        item.peerId = safePeer;
        saveDownloads(state.downloads);
        return { ok: true };
    });

    // File gone: drop the binding for this mid so "downloaded" isn't restored after restart.
    handle('forget_download', (e, { mid } = {}) => {
        const safeMid = String(mid == null ? '' : mid);
        if (!/^-?\d{1,32}$/.test(safeMid)) return { error: 'invalid-mid' };
        let changed = false;
        for (const d of state.downloads) {
            if (String(d.mid) === safeMid) { delete d.mid; delete d.peerId; changed = true; }
        }
        if (changed) saveDownloads(state.downloads);
        return { ok: true };
    });

    handle('delete_download', async (e, { id } = {}) => {
        const safeId = normalizeDownloadId(id);
        if (safeId == null) return { error: 'invalid-id' };
        cancelActive(safeId);
        await cancelBlobSaveByDownloadId(safeId);
        state.downloads = deleteDownload(state.downloads, safeId);
        return { ok: true };
    });

    handle('cancel_download', async (e, { id } = {}) => {
        const safeId = normalizeDownloadId(id);
        if (safeId == null) return { error: 'invalid-id' };
        if (cancelActive(safeId)) return { ok: true };
        return { ok: await cancelBlobSaveByDownloadId(safeId) };
    });

    handle('open_downloads_folder', async () => {
        const settings = state.settings || loadSettings();
        const dir = path.resolve(settings.save_path || app.getPath('downloads'));
        try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
        const error = await shell.openPath(dir);
        return error ? { error } : { ok: true };
    });

    handle('open_download_folder', (e, { id } = {}) => {
        const safeId = normalizeDownloadId(id);
        if (safeId == null) return { error: 'invalid-id' };
        const item = state.downloads.find(d => d.id === safeId);
        if (item && item.path && fs.existsSync(item.path)) shell.showItemInFolder(item.path);
        else return { error: 'missing' };
    });

    handle('open_download_file', async (e, { id } = {}) => {
        const safeId = normalizeDownloadId(id);
        if (safeId == null) return { error: 'invalid-id' };
        const item = state.downloads.find(d => d.id === safeId);
        if (!item || !item.path || !fs.existsSync(item.path)) return { error: 'missing' };
        if (!isSafeToOpenPath(item.path)) {
            shell.showItemInFolder(item.path);
            return { error: 'unsafe-open' };
        }
        const error = await shell.openPath(item.path);
        return error ? { error } : { ok: true };
    });

    handle('clear_cache', async () => {
        const win = getWindow();
        if (win) {
            // Don't touch 'serviceworkers' — removing it breaks TG after reload ("Service
            // Worker is disabled", media streaming and blob avatars stop loading). Clear caches only.
            await win.webContents.session.clearStorageData({
                storages: ['appcache', 'filesystem', 'shadercache', 'cachestorage'],
            });
            await win.webContents.session.clearCache();
            win.loadURL(TG_URL).catch(() => {});
        }
    });

    handle('fetch_changelog', async () => {
        try {
            const text = await fetchChangelog();
            return { text };
        } catch (e) {
            return { error: e.message };
        }
    });

    // Structured per-version changelog (for the block "Changelog" screen)
    handle('fetch_changelog_structured', async () => {
        try {
            const versions = await fetchReleases();
            if (versions && versions.length) return { current: app.getVersion(), versions };
            return { error: 'empty' };
        } catch (e) {
            return { error: e.message };
        }
    });

    handle('check_update_manual', async () => {
        try {
            const result = await checkForUpdate({ silent: false });
            return result;
        } catch (e) {
            return { error: e.message };
        }
    });

    handle('skip_version', (e, { version } = {}) => {
        const v = String(version == null ? '' : version).trim();
        if (!/^[0-9A-Za-z.+_-]{1,64}$/.test(v)) return { error: 'invalid-version' };
        const s = loadSettings();
        saveSettings(Object.assign({}, s, { skipped_version: v }));
        return { ok: true };
    });

    handle('download_update', async () => {
        const win = getWindow();
        try {
            // URL, filename and checksum are resolved in main from our GitHub release.
            // Renderer input is deliberately ignored for the update trust boundary.
            const destPath = await downloadPendingUpdate((received, total) => {
                if (win && !win.isDestroyed()) {
                    win.webContents.send('update-download-progress', { received, total });
                }
            });

            if (win && !win.isDestroyed()) {
                win.webContents.send('update-download-done', { ok: true });
            }
            const openError = await shell.openPath(destPath);
            if (openError) throw new Error(openError);
        } catch (e) {
            if (win && !win.isDestroyed()) {
                win.webContents.send('update-download-done', { error: e.message });
            }
            console.error('Download update error:', e);
        }
    });

    handle('get_addons', () => getAddons());

    handle('delete_addon', (e, { name }) => deleteAddon(name));

    handle('toggle_addon', (e, { key, enabled }) => {
        toggleAddon(key, enabled);
    });

    handle('apply_addons', () => {
        const win = getWindow();
        if (win) win.webContents.reload();
    });

    handle('prepare_extended_pins', async () => {
        const win = getWindow();
        if (!win || win.isDestroyed()) return { error: 'no-window' };
        // The renderer removes only Telegram's calls/main JS entries from
        // CacheStorage before invoking this. Do not clear CacheStorage here:
        // tt-media / tt-media-avatars live there as well.
        setTimeout(() => {
            if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache();
        }, 0);
        return { ok: true };
    });

    handle('apply_features', () => {
        const win = getWindow();
        if (win) win.webContents.reload();
    });

    handle('show_viewer_context_menu', (e, { mediaType, canSaveVideo, srcURL, x, y, downloadId } = {}) => {
        const win = getWindow();
        if (!win) return;
        const menu = new Menu();
        const ru = _uiLang === 'ru';
        const safeSrcURL = mediaType === 'image' && isSafeImageResourceUrl(srcURL) ? String(srcURL) : '';
        if (safeSrcURL) {
            menu.append(new MenuItem({
                label: ru ? 'Сохранить изображение' : 'Save image',
                click: () => win.webContents.downloadURL(safeSrcURL),
            }));
            const bx = win.getContentBounds();
            const safeX = Number.isFinite(Number(x)) ? Math.max(0, Math.min(bx.width - 1, Math.round(Number(x)))) : 0;
            const safeY = Number.isFinite(Number(y)) ? Math.max(0, Math.min(bx.height - 1, Math.round(Number(y)))) : 0;
            menu.append(new MenuItem({
                label: ru ? 'Копировать изображение' : 'Copy image',
                click: () => win.webContents.copyImageAt(safeX, safeY),
            }));
        }
        // "Open folder" for already-downloaded media — same as .File documents.
        const safeDownloadId = normalizeDownloadId(downloadId);
        if (safeDownloadId != null) {
            const item = state.downloads.find(d => d.id === safeDownloadId);
            if (item && item.path && fs.existsSync(item.path)) {
                if (menu.items.length) menu.append(new MenuItem({ type: 'separator' }));
                menu.append(new MenuItem({
                    label: ru ? 'Открыть папку' : 'Open folder',
                    click: () => shell.showItemInFolder(item.path),
                }));
            }
        }
        if (mediaType === 'video' && canSaveVideo === true) {
            return new Promise(resolve => {
                menu.insert(0, new MenuItem({ label: ru ? 'Сохранить видео' : 'Save video', click: () => resolve('save-video') }));
                if (menu.items.length > 1) menu.insert(1, new MenuItem({ type: 'separator' }));
                menu.popup({ window: win, callback: () => setImmediate(() => resolve(null)) });
            });
        }
        if (menu.items.length) menu.popup({ window: win });
    });

    // blob: URLs belong to the renderer and cannot be opened by main directly.
    // Preload reads the blob as a ReadableStream and awaits one IPC write per chunk.
    // This keeps memory bounded to a small chunk and provides real disk backpressure
    // without ever creating a whole-file base64/data URL.
    const blobSaves = new Map();
    const blobSaveByDownloadId = new Map();
    let blobSaveSeq = 0;

    function emitBlobDownload(payload) {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
            try { win.webContents.send('download-event', payload); } catch (_) {}
        }
    }
    function getBlobSave(event, streamId) {
        const item = blobSaves.get(String(streamId || ''));
        return item && item.senderId === event.sender.id ? item : null;
    }
    function bufferFromBlobChunk(raw) {
        if (raw instanceof ArrayBuffer) return Buffer.from(raw);
        if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        return null;
    }
    function detachBlobSender(item) {
        if (!item || !item.sender || !item.senderDestroyedHandler) return;
        try { item.sender.removeListener('destroyed', item.senderDestroyedHandler); } catch (_) {}
        try { item.sender.removeListener('render-process-gone', item.senderDestroyedHandler); } catch (_) {}
        try { item.sender.removeListener('did-start-navigation', item.senderNavigationHandler); } catch (_) {}
        item.sender = null;
        item.senderDestroyedHandler = null;
    }
    async function failBlobSave(item, status = 'failed') {
        if (!item || item.finished) return false;
        item.finished = true;
        detachBlobSender(item);
        blobSaves.delete(item.streamId);
        blobSaveByDownloadId.delete(item.id);
        try { await item.file.close(); } catch (_) {}
        try { await fs.promises.unlink(item.temp); } catch (_) {}
        item.releasePath();
        patchDownloadRecord(state, item.id, { status, recv: item.received, total: item.expectedTotal });
        emitBlobDownload({
            type: 'done',
            id: item.id,
            status,
            filename: item.savedName,
            origName: item.safeName,
            received: item.received,
            total: item.expectedTotal,
        });
        return true;
    }
    async function cancelBlobSaveByDownloadId(id) {
        const streamId = blobSaveByDownloadId.get(id);
        if (!streamId) return false;
        return failBlobSave(blobSaves.get(streamId), 'cancelled');
    }

    const MAX_BLOB_SAVES_PER_SENDER = 8;
    handle('begin_blob_save', async (event, { filename, total, userInitiated } = {}) => {
        const safeName = sanitizeFilename(filename || 'file');
        let live = 0;
        blobSaves.forEach(item => { if (item.senderId === event.sender.id) live++; });
        if (live >= MAX_BLOB_SAVES_PER_SENDER) return { error: 'too-many-saves' };
        // Telegram saves a long download when it finishes, so a missing click alone is legitimate;
        // ask instead of writing silently, so a page cannot drop files into Downloads unseen.
        if (userInitiated !== true) {
            const win = BrowserWindow.fromWebContents(event.sender);
            const opts = {
                type: 'question', buttons: [ntr('save'), ntr('cancel')], defaultId: 0, cancelId: 1, noLink: true,
                message: ntr('save_ask'), detail: safeName + '\n\n' + ntr('save_ask_detail'),
            };
            const answer = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)).catch(() => ({ response: 1 }));
            if (answer.response !== 0) return { error: 'cancelled' };
        }
        const declaredTotal = Number(total);
        const expectedTotal = Number.isSafeInteger(declaredTotal) && declaredTotal >= 0 ? declaredTotal : 0;
        const settings = state.settings || loadSettings();
        const dir = settings.save_path || app.getPath('downloads');
        try {
            fs.mkdirSync(dir, { recursive: true });
        } catch (e) {
            return { error: e && e.message ? e.message : 'mkdir-failed' };
        }

        const dest = uniquePath(path.join(dir, safeName));
        const releasePath = reservePath(dest);
        const temp = dest + '.' + process.pid + '.' + Date.now() + '.twd-part';
        let file;
        try {
            file = await fs.promises.open(temp, 'wx');
        } catch (e) {
            releasePath();
            return { error: e && e.message ? e.message : 'open-failed' };
        }

        const streamId = event.sender.id + '-' + Date.now().toString(36) + '-' + (++blobSaveSeq).toString(36);
        const savedName = path.basename(dest);
        const id = addDownloadRecord(state, { filename: savedName, path: dest, total: expectedTotal });
        const item = {
            streamId,
            senderId: event.sender.id,
            id,
            file,
            temp,
            dest,
            releasePath,
            safeName,
            savedName,
            expectedTotal,
            received: 0,
            busy: false,
            finished: false,
            sender: event.sender,
            senderDestroyedHandler: null,
            senderNavigationHandler: null,
        };
        blobSaves.set(streamId, item);
        blobSaveByDownloadId.set(id, streamId);
        emitBlobDownload({ type: 'start', id, filename: savedName, origName: safeName, total: expectedTotal });

        item.senderDestroyedHandler = () => {
            const live = blobSaves.get(streamId);
            if (live) failBlobSave(live, 'failed');
        };
        event.sender.once('destroyed', item.senderDestroyedHandler);
        // A reload or crash ends the page-side stream too; otherwise the handle and .twd-part file stay forever.
        event.sender.once('render-process-gone', item.senderDestroyedHandler);
        item.senderNavigationHandler = (details, _url, isInPlace, isMainFrame) => {
            const main = details && typeof details.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame;
            const sameDocument = details && typeof details.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace;
            if (main && !sameDocument) item.senderDestroyedHandler();
        };
        event.sender.on('did-start-navigation', item.senderNavigationHandler);
        return { ok: true, streamId, id };
    });

    handle('append_blob_chunk', async (event, { streamId, chunk } = {}) => {
        const item = getBlobSave(event, streamId);
        if (!item || item.finished) return { error: 'missing-stream' };
        if (item.busy) return { error: 'stream-busy' };
        const buf = bufferFromBlobChunk(chunk);
        if (!buf) return { error: 'invalid-chunk' };
        if (buf.length > 1024 * 1024) return { error: 'chunk-too-large' };

        item.busy = true;
        try {
            let offset = 0;
            while (offset < buf.length) {
                const result = await item.file.write(buf, offset, buf.length - offset, null);
                if (!result || result.bytesWritten <= 0) throw new Error('short-write');
                offset += result.bytesWritten;
            }
            item.received += buf.length;
            patchDownloadRecord(state, item.id, { recv: item.received, total: item.expectedTotal }, false);
            emitBlobDownload({
                type: 'progress',
                id: item.id,
                received: item.received,
                total: item.expectedTotal,
            });
            return { ok: true, received: item.received };
        } catch (e) {
            await failBlobSave(item, 'failed');
            return { error: e && e.message ? e.message : 'write-failed' };
        } finally {
            item.busy = false;
        }
    });

    handle('finish_blob_save', async (event, { streamId } = {}) => {
        const item = getBlobSave(event, streamId);
        if (!item || item.finished) return { error: 'missing-stream' };
        if (item.busy) return { error: 'stream-busy' };
        if (item.expectedTotal && item.received !== item.expectedTotal) {
            await failBlobSave(item, 'failed');
            return { error: 'size-mismatch' };
        }

        try {
            await item.file.close();
            await fs.promises.rename(item.temp, item.dest);
            markFromInternet(item.dest);
        } catch (e) {
            await failBlobSave(item, 'failed');
            return { error: e && e.message ? e.message : 'finish-failed' };
        }

        item.finished = true;
        item.releasePath();
        detachBlobSender(item);
        blobSaves.delete(item.streamId);
        blobSaveByDownloadId.delete(item.id);
        patchDownloadRecord(state, item.id, { status: 'completed', path: item.dest, recv: item.received, total: item.expectedTotal });
        emitBlobDownload({
            type: 'done',
            id: item.id,
            status: 'completed',
            filename: item.savedName,
            origName: item.safeName,
            received: item.received,
            total: item.expectedTotal,
        });
        return { ok: true, id: item.id };
    });

    handle('abort_blob_save', async (event, { streamId } = {}) => {
        const item = getBlobSave(event, streamId);
        if (!item) return { ok: true };
        await failBlobSave(item, 'cancelled');
        return { ok: true };
    });
    handle('open_addons_folder', () => openAddonsFolder());

    // Renderer reports Telegram's UI language → localize tray menu.
    handle('report_lang', (e, { lang }) => {
        _uiLang = (String(lang || '').toLowerCase().indexOf('ru') === 0) ? 'ru' : 'en';
        setTrayLang(lang);
    });

    // Base tray logo (PNG data URL) so the renderer can composite logo + badge.
    handle('get_tray_base', () => getTrayBaseDataURL());

    handle('set_notifications_count', (e, { count, dataURL, overlay } = {}) => {
        const parsed = Number.parseInt(count, 10);
        const n = Number.isFinite(parsed) ? Math.max(0, Math.min(9999, parsed)) : 0;
        const taskbarUpdated = state.setTaskbarBadge(n, overlay);
        const validImage = !n || (typeof dataURL === 'string' && dataURL.length <= 1024 * 1024 && /^data:image\/png;base64,/i.test(dataURL));
        const trayUpdated = validImage && updateTrayBadge(n, dataURL);
        if (process.env.TWD_SMOKE_HIDDEN === '1' && taskbarUpdated && trayUpdated) {
            console.log('[TWD-BADGE] applied ' + n);
        }
        return { ok: trayUpdated && taskbarUpdated, taskbarUpdated, trayUpdated };
    });

}

module.exports = { initState, getState, registerIpc };
