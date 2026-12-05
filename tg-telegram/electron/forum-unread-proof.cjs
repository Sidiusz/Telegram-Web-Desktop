'use strict';

function createForumUnreadProof() {
    const field = '__twdForumUnreadProof';
    const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

    function basis(state, chatId) {
        const read = state.messages?.byChatId?.[chatId]?.threadsById?.['-1']?.readState;
        const lastId = state.chats?.lastMessageIds?.all?.[chatId];
        if (!read || !Number.isSafeInteger(lastId) || lastId <= 0) return undefined;
        return [lastId, integer(read.lastReadInboxMessageId), integer(read.unreadCount), integer(read.unreadMentionsCount)].join(':');
    }

    function sum(state, chatId, ids) {
        const threads = state.messages?.byChatId?.[chatId]?.threadsById;
        if (!Array.isArray(ids) || ids.length > 500 || new Set(ids.map(String)).size !== ids.length) return undefined;
        let unreadCount = 0, unreadMentionsCount = 0;
        for (const id of ids) {
            const read = threads?.[id]?.readState;
            if (!read || String(id) === '-1') return undefined;
            unreadCount += integer(read.unreadCount);
            unreadMentionsCount += integer(read.unreadMentionsCount);
        }
        return { unreadCount, unreadMentionsCount };
    }

    function read(state, chatId) {
        const marker = state.chats?.[field]?.[chatId];
        if (!marker || typeof marker.basis !== 'string' || basis(state, chatId) !== marker.basis) return undefined;
        const value = sum(state, chatId, marker.ids);
        const saved = marker.value;
        if (value) return value;
        if (!saved || !Number.isSafeInteger(saved.unreadCount) || saved.unreadCount < 0
            || !Number.isSafeInteger(saved.unreadMentionsCount) || saved.unreadMentionsCount < 0) return undefined;
        return { unreadCount: saved.unreadCount, unreadMentionsCount: saved.unreadMentionsCount };
    }

    function save(state) {
        const markers = Object.create(null);
        for (const chatId of state.chats?.listIds?.active || []) {
            if (!state.chats.byId?.[chatId]?.isForum) continue;
            const fingerprint = basis(state, chatId);
            if (!fingerprint) continue;
            const topics = state.chats.topicsInfoById?.[chatId];
            const ids = topics?.listedTopicIds;
            const map = topics?.topicsById;
            const complete = !topics?.isCache && Array.isArray(ids) && topics.totalCount === ids.length
                && Object.keys(map || {}).length === ids.length && ids.every(id => map?.[id]);
            if (!complete) {
                // Native dialog sync can replace thread storage before topics finish loading.
                // Keep the last complete snapshot only while its dialog fingerprint still matches.
                if (read(state, chatId)) markers[chatId] = state.chats[field][chatId];
                continue;
            }
            const value = sum(state, chatId, ids);
            const parent = state.messages.byChatId[chatId].threadsById['-1'].readState;
            if (value && (value.unreadCount !== integer(parent.unreadCount)
                || value.unreadMentionsCount !== integer(parent.unreadMentionsCount))) {
                markers[chatId] = { basis: fingerprint, ids, value };
            }
        }
        return markers;
    }

    return { field, read, save };
}

module.exports = { createForumUnreadProof };
