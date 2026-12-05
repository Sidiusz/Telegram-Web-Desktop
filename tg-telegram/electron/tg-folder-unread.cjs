'use strict';

const { transformedJsResponse } = require('./tg-bundle-patch.cjs');
const { createForumUnreadReconciler } = require('./forum-unread-reconcile.cjs');
const { createForumUnreadProof } = require('./forum-unread-proof.cjs');

const FOLDER_CHUNK_RE = /\/a\/assets\/(?:folderManager|Transition)-[^/]+\.js$/i;
const SYMBOL = '[A-Za-z_$][\\w$]*';

function patchFolderUnread(source) {
    if (!source.includes('topicsInfoById!==') || !source.includes('topicsInfoById:{}')) return source;

    // Both anchors must be in the same cache update, and the outer invalidation
    // must already be wired to detect topic metadata changes.
    const guard = new RegExp('&&(' + SYMBOL + ')\\[(' + SYMBOL + ')\\]\\?\\.threadsById===('
        + SYMBOL + ')\\.threadsByChatId\\[\\2\\](?=&&!\\()', 'g');
    const guards = [...source.matchAll(guard)];
    if (guards.length !== 1) return source;
    const [comparison, , chatId, previous] = guards[0];
    const escape = (id) => id.replace(/\$/g, '\\$&');
    const updater = new RegExp('function ' + SYMBOL + '\\((' + SYMBOL + ')(?:,' + SYMBOL + ')*\\)\\{', 'g');
    const context = source.slice(Math.max(0, guards[0].index - 2500), guards[0].index);
    const parent = [...context.matchAll(updater)].at(-1);
    if (!parent) return source;
    const global = parent[1];
    const p = escape(previous);
    const globals = escape(global);
    const invalidation = new RegExp(globals + '\\.chats\\.topicsInfoById!==' + p + '\\.topicsInfoById');
    const invalidationMatch = invalidation.exec(source);
    const handler = new RegExp('function ' + SYMBOL + '\\(' + globals + '\\)\\{(?=let '
        + SYMBOL + '=!!\\(' + globals + '\\.chats\\.listIds\\.active)', 'g');
    const handlers = [...source.matchAll(handler)];
    if (!invalidationMatch || handlers.length !== 1 || handlers[0].index >= invalidationMatch.index
        || invalidationMatch.index - handlers[0].index > 1500) return source;
    const snapshot = new RegExp('(' + p + '\\.notifyExceptions=' + SYMBOL + ',)('
        + p + '\\.threadsByChatId=' + SYMBOL + '\\.reduce\\()', 'g');
    const snapshots = [...source.matchAll(snapshot)];
    if (snapshots.length !== 1 || snapshots[0].index <= guards[0].index
        || snapshots[0].index - guards[0].index > 3000
        || /function [\w$]+\(/.test(source.slice(guards[0].index, snapshots[0].index))) return source;
    const [, notify, threadSnapshot] = snapshots[0];
    const initialize = 'const __twdOnForumUnreadState=(' + createForumUnreadReconciler.toString()
        + ')(()=>globalThis.__twdTelegramRuntime);\n';
    return initialize + source.replace(handlers[0][0], () => handlers[0][0]
        + '__twdOnForumUnreadState(' + global + ');').replace(comparison, () => comparison
        + '&&' + global + '.chats.topicsInfoById?.[' + chatId + ']===' + previous + '.topicsInfoById?.[' + chatId + ']')
        .replace(snapshots[0][0], () => notify + previous + '.topicsInfoById=' + global + '.chats.topicsInfoById,' + threadSnapshot);
}

function patchForumUnreadCache(source) {
    if (!source.includes('tt-global-state') || source.includes('__twdSaveForumUnreadProof')) return source;
    const field = /topicsInfoById:[\w$]+\(([\w$]+)\.chats\.topicsInfoById,[\w$]+\)(?=\}\}function)/g;
    const matches = [...source.matchAll(field)];
    if (matches.length !== 1) return source;
    const [match, state] = matches[0];
    return 'const __twdSaveForumUnreadProof=(' + createForumUnreadProof.toString() + ')().save;\n'
        + source.replace(match, () => match + ',__twdForumUnreadProof:__twdSaveForumUnreadProof(' + state + ')');
}

function patchCachedForumCount(source) {
    // This Web A version falls back to the parent dialog before topics sync.
    const signature = 'function X(e,t,n=0,r=0){let i=u(e,t),a=';
    const tail = 'return i?.listedTopicIds&&!i.isCache?a:{unreadCount:Math.max(n,a.unreadCount),unreadMentionsCount:Math.max(r,a.unreadMentionsCount)}';
    const start = source.indexOf(signature);
    const end = source.indexOf(tail);
    if (start < 0 || end < start || end - start > 400 || source.includes('__twdReadForumUnreadProof')) return source;
    return 'const __twdReadForumUnreadProof=(' + createForumUnreadProof.toString() + ')().read;\n'
        + source.replace(tail, () => tail.replace('?a:{', '?a:__twdReadForumUnreadProof(e,t)??{'));
}

async function injectFolderUnread(response, urlString) {
    const url = new URL(urlString);
    const isCacheChunk = /^\/a\/assets\/index-[^/]+\.js$/i.test(url.pathname);
    if (url.hostname !== 'web.telegram.org' || (!isCacheChunk && !FOLDER_CHUNK_RE.test(url.pathname)) || !response.ok) return response;
    const source = await response.clone().text();
    const body = isCacheChunk ? patchForumUnreadCache(source) : patchCachedForumCount(patchFolderUnread(source));
    return body === source ? response : transformedJsResponse(response, body);
}

module.exports = { injectFolderUnread, patchFolderUnread, patchForumUnreadCache, patchCachedForumCount };
