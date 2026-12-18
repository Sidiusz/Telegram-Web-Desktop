'use strict';

const { transformedJsResponse } = require('./tg-bundle-patch.cjs');

const FOLDER_CHUNK_RE = /\/a\/assets\/(?:folderManager|Transition)-[^/]+\.js$/i;
const FORUM_ACTIONS_CHUNK_RE = /^\/a\/assets\/calls-[^/]+\.js$/i;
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
    // A topic metadata change must invalidate the folder snapshot even when the
    // thread map itself is unchanged. Do not reconcile topic counters into the
    // parent dialog: Telegram maintains those read states independently.
    return source.replace(comparison, () => comparison
        + '&&' + global + '.chats.topicsInfoById?.[' + chatId + ']===' + previous + '.topicsInfoById?.[' + chatId + ']')
        .replace(snapshots[0][0], () => notify + previous + '.topicsInfoById=' + global + '.chats.topicsInfoById,' + threadSnapshot);
}

// Only repair the dialog up to a server-confirmed read boundary. A paginated
// or cached topic list, a missing read cursor, or a real unread topic cannot
// establish that boundary.
function twdForumReadBoundary(global, chat, result) {
    if (!chat.isForum || !result.topics.length || result.topics.length !== result.count) return 0;
    const parent = global.messages.byChatId[chat.id]?.threadsById[-1];
    const lastMessageId = parent?.threadInfo?.lastMessageId;
    const read = parent?.readState;
    if (!lastMessageId || !read?.unreadCount || read.hasUnreadMark || read.unreadMentionsCount) return 0;
    const seen = new Set();
    let boundary = 0;
    for (const { topic, readState, lastMessageId: topicLast } of result.topics) {
        if (seen.has(topic.id) || readState?.unreadCount !== 0
            || !Number.isSafeInteger(topicLast) || !(readState.lastReadInboxMessageId >= topicLast)) return 0;
        seen.add(topic.id);
        boundary = Math.max(boundary, topicLast);
    }
    return boundary >= Math.max(lastMessageId, read.lastCountedMessageId || 0) ? boundary : 0;
}

function patchForumReadActions(source) {
    if (source.includes('twdForumReadBoundary')) return source;

    // Web A's forum branch marks each ReadDiscussion but skips the parent
    // ReadHistory entirely. Use the same MTProto method as the normal dialog.
    const markAll = /`markChatMessagesRead`,async\([\w$]+,[\w$]+,[\w$]+\)=>\{[^]{0,400}?if\(!([\w$]+)\.isForum\)\{await ([\w$]+)\(`markMessageListRead`,\{chat:\1,threadId:-1\}\)[^{}]*(?:\{[^{}]*\}[^{}]*){1,5};return\}/g;
    const markMatches = [...source.matchAll(markAll)];
    let body = source;
    if (markMatches.length === 1 && !source.includes('/* twdForumDialogRead */')) {
        const [match, chat, callApi] = markMatches[0];
        // Start the parent read while the explicit read permission is still valid.
        body = body.replace(match, () => `${match}/* twdForumDialogRead */void ${callApi}(\`markMessageListRead\`,{chat:${chat},threadId:-1});`);
    }

    const loadTopics = /`loadTopics`,async\(([\w$]+),[\w$]+,[\w$]+\)=>\{[^]{0,1200}?([\w$]+)=await ([\w$]+)\(`fetchTopics`,\{chat:([\w$]+),offsetTopicId:([\w$]+),offsetId:[\w$]+,offsetDate:[\w$]+,limit:[^{}]+\}\);\2&&\(\1=[\w$]+\(\),[^]{0,900}?Object\.entries\(\2\.draftsById\|\|\{\}\)\.forEach\([^]{0,160}?\}\),[\w$]+\(\1\)(?=\)\}\))/g;
    const loadMatches = [...body.matchAll(loadTopics)];
    if (loadMatches.length !== 1) return body;
    const [match, global, result, callApi, chat, offsetTopic] = loadMatches[0];
    return body.replace(match, () => `${match},!${offsetTopic}&&(()=>{const maxId=twdForumReadBoundary(${global},${chat},${result});`
        + `if(maxId)void ${callApi}(\`markMessageListRead\`,{chat:${chat},threadId:-1,maxId})})()`)
        + `\n${twdForumReadBoundary.toString()}\n`;
}

async function injectFolderUnread(response, urlString) {
    const url = new URL(urlString);
    const isForumActionsChunk = FORUM_ACTIONS_CHUNK_RE.test(url.pathname);
    if (url.hostname !== 'web.telegram.org' || (!isForumActionsChunk && !FOLDER_CHUNK_RE.test(url.pathname)) || !response.ok) return response;
    const source = await response.clone().text();
    const body = isForumActionsChunk ? patchForumReadActions(source) : patchFolderUnread(source);
    if (body !== source) console.log(isForumActionsChunk
        ? '[TWD-FORUM] dialog history read fix installed'
        : '[TWD-FORUM] folder topic-metadata invalidation installed');
    return body === source ? response : transformedJsResponse(response, body);
}

module.exports = { injectFolderUnread, patchFolderUnread, patchForumReadActions };
