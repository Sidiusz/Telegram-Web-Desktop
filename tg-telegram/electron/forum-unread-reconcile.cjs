'use strict';

function createForumUnreadReconciler(getRuntime, schedule = queueMicrotask) {
    let latest;
    let refs;
    let scheduled = false;
    let needsAnotherPass = false;
    const requested = new Map();

    return function onFolderStateUpdate(next) {
        latest = next;
        if (!next?.isSynced || (next.connectionState && next.connectionState !== 'connectionStateReady')) {
            refs = undefined;
            requested.clear();
            return;
        }
        if (typeof getRuntime()?.getActions?.()?.loadTopics !== 'function') return;
        const active = next.chats?.listIds?.active;
        if (!Array.isArray(active)) return;
        const snapshot = [active, next.chats.byId, next.chats.topicsInfoById, next.messages?.byChatId];
        if (refs?.every((ref, index) => ref === snapshot[index])) return;
        refs = snapshot;
        if (scheduled) { needsAnotherPass = true; return; }
        scheduled = true;
        // Do not dispatch another action during Web A's synchronous folder update.
        schedule(async () => {
            try {
                const active = latest?.chats?.listIds?.active || [];
                const live = new Set(active);
                for (const id of requested.keys()) if (!live.has(id)) requested.delete(id);
                for (const id of active) {
                    const state = latest;
                    if (!state?.isSynced || (state.connectionState && state.connectionState !== 'connectionStateReady')) break;
                    if ((state.chats.listIds.active !== active && !state.chats.listIds.active?.includes(id))
                        || !state.chats.byId?.[id]?.isForum) continue;
                    const topics = state.chats.topicsInfoById?.[id];
                    const read = state.messages?.byChatId?.[id]?.threadsById?.['-1']?.readState;
                    if ((Array.isArray(topics?.listedTopicIds) && !topics.isCache)
                        || !(read?.unreadCount > 0 || read?.unreadMentionsCount > 0)) {
                        requested.delete(id);
                        continue;
                    }
                    // The parent dialog is not authoritative until Web A has synced its topics.
                    const signature = [read.unreadCount || 0, read.unreadMentionsCount || 0, read.lastReadInboxMessageId || 0].join(':');
                    if (requested.get(id) === signature) continue;
                    const actions = getRuntime()?.getActions?.();
                    if (typeof actions?.loadTopics !== 'function') break;
                    requested.set(id, signature);
                    try { await actions.loadTopics({ chatId: id }); } catch (_) { /* next native change may reconcile */ }
                }
            } finally {
                scheduled = false;
                if (needsAnotherPass) {
                    needsAnotherPass = false;
                    refs = undefined;
                    onFolderStateUpdate(latest);
                }
            }
        });
    };
}

module.exports = { createForumUnreadReconciler };
