(function () {
    if (!document.head || document.getElementById('twd-feature-desktop-base')) return;
    var s = document.createElement('style');
    s.id = 'twd-feature-desktop-base';
    s.textContent = `
        :root { --tgdl-rc: 0px; }

        #MiddleColumn .MessageList {
            width: calc(100% - var(--tgdl-rc, 0px)) !important;
            max-width: calc(100% - var(--tgdl-rc, 0px)) !important;
            align-self: flex-start !important;
            margin-left: 0 !important;
            margin-right: auto !important;
            /* Composer growth can reflow Telegram's virtualized message content.
               Keep the visible message as the browser's scroll anchor so a paste
               preserves the reader's place while the list recalculates its size. */
            overflow-anchor: auto !important;
        }
        ._tg_right_open #MiddleColumn .MessageList { transform: none !important; }

        #MiddleColumn .middle-column-footer {
            width: calc(100% - var(--tgdl-rc, 0px)) !important;
            max-width: calc(100% - var(--tgdl-rc, 0px)) !important;
            box-sizing: border-box !important;
            min-width: 0 !important;
            overflow-anchor: none !important;
        }
        ._tg_right_open #MiddleColumn .middle-column-footer { transform: none !important; }

        /* Keep Web A's composer wrapping; native previews occupy a separate row. */
        #MiddleColumn .Composer > .twd-composer-link-preview {
            flex: 0 0 100% !important;
            width: 100% !important;
            max-width: 100% !important;
            min-width: 0 !important;
            box-sizing: border-box !important;
            overflow-wrap: anywhere !important;
            word-break: break-word !important;
        }
        #MiddleColumn .Composer .twd-composer-link-preview :is(*,a) {
            min-width: 0 !important;
            max-width: 100% !important;
            overflow-wrap: anywhere !important;
            word-break: break-word !important;
        }
        #MiddleColumn .Composer { box-sizing: border-box !important; }
        #MiddleColumn .Composer .composer-wrapper { min-width: 0 !important; }
        #MiddleColumn .Composer #editable-message-text { min-width: 0 !important; }
        #MiddleColumn .Composer [contenteditable="true"],
        #MiddleColumn .Composer .ProseMirror { overflow-anchor: none !important; }

        /* Let the bubble and its containers shrink within the chat column. */
        #MiddleColumn .Message,
        #MiddleColumn .Message .message-content-wrapper,
        #MiddleColumn .Message .message-content,
        #MiddleColumn .Message .message-text,
        #MiddleColumn .Message .web-page,
        #MiddleColumn .Message .web-page-preview {
            min-width: 0 !important;
            max-width: 100% !important;
        }

        /* Web A positions the action strip 3rem outside the bubble. Size
           against the row after avatar padding and sidebar layout. */
        #MiddleColumn .Message > .message-content-wrapper:has(> .message-content.has-action-button),
        #MiddleColumn .Message > .message-content-wrapper:has(> .message-content > .message-action-buttons-container) {
            max-width: calc(100% - 3rem) !important;
        }

        /* Wrap long URLs while leaving the caption's native width intact.
           Older Web A sizes adaptive media captions with width:0 and min-width:100%. */
        #MiddleColumn .Message,
        #MiddleColumn .Message :is(.message-content-wrapper, .message-content, .text-content,
            .text-content a, .message-text, .web-page, .web-page-preview) {
            overflow-wrap: anywhere !important;
            word-break: break-word !important;
        }

        #Main.right-column-open #MiddleColumn .MiddleHeader,
        #Main.right-column-open #MiddleColumn .Composer,
        ._tg_right_open #MiddleColumn .MiddleHeader,
        ._tg_right_open #MiddleColumn .Composer {
            position: relative !important;
            z-index: 10 !important;
        }

        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message {
            padding-left: 44px !important;
            position: relative !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own {
            justify-content: flex-start !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own .message-content-wrapper {
            margin-left: 0 !important;
            margin-right: auto !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own:not(.is-in-document-group):has(.message-content.media) .message-content-wrapper {
            display: flex !important;
            flex-direction: column !important;
            justify-content: flex-start !important;
            align-items: flex-start !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own:not(.is-in-document-group):has(.message-content.media) .message-content {
            margin-left: 0 !important;
            margin-right: auto !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own > .Avatar {
            display: none !important;
        }

        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own .svg-appendix {
            transform: scaleX(-1) !important;
            left: -8px !important;
            right: auto !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own.last-in-group .message-content {
            border-bottom-left-radius: 0 !important;
            border-bottom-right-radius: var(--border-radius-messages) !important;
        }

        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own .message-content.media,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message:not(.own) .message-content.media,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own:not(.is-album) .message-content.media .media-inner,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own:not(.is-album) .message-content.media .full-media,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message:not(.own):not(.is-album) .message-content.media .media-inner,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message:not(.own):not(.is-album) .message-content.media .full-media {
            border-top-left-radius: var(--border-radius-messages) !important;
            border-top-right-radius: var(--border-radius-messages) !important;
            border-bottom-right-radius: var(--border-radius-messages) !important;
            border-bottom-left-radius: var(--border-radius-messages) !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.last-in-group .message-content.media,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.last-in-group:not(.is-album) .message-content.media .media-inner,
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.last-in-group:not(.is-album) .message-content.media .full-media {
            border-bottom-left-radius: 0 !important;
        }
        /* Media joins the text or header next to it, as in stock Telegram: square the edge that
           touches a caption/footer below or a sender name/title above. Only free edges stay round.
           Same prefixes as the rounding rules above, so these always win. */
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message .message-content.media.has-footer:not(.web-page):not(.poll) :is(.media-inner,.full-media,.Album),
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message .message-content.media.has-replies:not(.custom-shape) :is(.media-inner,.full-media,.Album),
        #MiddleColumn .MessageList:not(.no-avatars) .Message .message-content.media.has-footer:not(.web-page):not(.poll) :is(.media-inner,.full-media,.Album),
        #MiddleColumn .MessageList:not(.no-avatars) .Message .message-content.media.has-replies:not(.custom-shape) :is(.media-inner,.full-media,.Album) {
            border-bottom-left-radius: 0 !important;
            border-bottom-right-radius: 0 !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message .message-content.media:is(.has-subheader,.force-sender-name):not(.custom-shape) :is(.media-inner,.full-media,.Album),
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message .message-content.media.text.is-inverted-media :is(.media-inner,.full-media,.Album),
        #MiddleColumn .MessageList:not(.no-avatars) .Message .message-content.media:is(.has-subheader,.force-sender-name):not(.custom-shape) :is(.media-inner,.full-media,.Album),
        #MiddleColumn .MessageList:not(.no-avatars) .Message .message-content.media.text.is-inverted-media :is(.media-inner,.full-media,.Album) {
            border-top-left-radius: 0 !important;
            border-top-right-radius: 0 !important;
        }

        #MiddleColumn .MessageList:not(.no-avatars) .Message.own {
            padding-left: 44px !important;
            position: relative !important;
            justify-content: flex-start !important;
        }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own .message-content-wrapper {
            margin-left: 0 !important;
            margin-right: auto !important;
        }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own:not(.is-in-document-group):has(.message-content.media) .message-content-wrapper {
            display: flex !important;
            flex-direction: column !important;
            justify-content: flex-start !important;
            align-items: flex-start !important;
        }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own:not(.is-in-document-group):has(.message-content.media) .message-content {
            margin-left: 0 !important;
            margin-right: auto !important;
        }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own > .Avatar { display: none !important; }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own .svg-appendix {
            transform: scaleX(-1) !important;
            left: -8px !important;
            right: auto !important;
        }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own.last-in-group .message-content {
            border-bottom-left-radius: 0 !important;
            border-bottom-right-radius: var(--border-radius-messages) !important;
        }
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own .message-action-buttons-container {
            left: auto !important;
            right: -3rem !important;
        }

        #MiddleColumn.tgdl-private .MessageList.no-avatars.select-mode-active .Message.own .message-content-wrapper {
            transform: translateX(40px) !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars.select-mode-active .custom-message-avatar {
            left: 44px !important;
        }

        #MiddleColumn .MessageList.no-avatars .Message .message-content.has-action-button .quick-reaction,
        #MiddleColumn .MessageList:not(.no-avatars) .Message:not(.own) .message-content.has-action-button .quick-reaction {
            display: none !important;
        }
        #MiddleColumn .MessageList.no-avatars .Message .message-content:not(.has-action-button) .quick-reaction,
        #MiddleColumn .MessageList:not(.no-avatars) .Message:not(.own) .message-content:not(.has-action-button) .quick-reaction {
            left: auto !important;
            right: -1.9rem !important;
            bottom: -1px !important;
            top: auto !important;
            transform: none !important;
        }

        /* Telegram renders outside reactions as a sibling of the bubble inside
           message-content-wrapper. Desktop-left alignment must keep that sibling
           below the bubble instead of letting it occupy the free space at the side. */
        #MiddleColumn .Message .message-content-wrapper:has(> .Reactions.is-outside) {
            display: flex !important;
            flex-direction: column !important;
            align-items: flex-start !important;
        }
        #MiddleColumn .Message .message-content-wrapper > .Reactions.is-outside {
            width: fit-content !important;
            max-width: 100% !important;
            align-self: flex-start !important;
            flex-direction: row !important;
        }
        /* Telegram excludes adaptive reactions from intrinsic sizing. Use the media's resolved width. */
        #MiddleColumn .Message .message-content-wrapper > .has-adaptive-width ~ .Reactions.is-outside {
            width: 100% !important;
        }
        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own .message-action-buttons-container {
            left: auto !important;
            right: -3rem !important;
        }

        #MiddleColumn.tgdl-private .MessageList.no-avatars .Message.own.is-in-document-group .message-content.audio,
        #MiddleColumn .MessageList:not(.no-avatars) .Message.own.is-in-document-group .message-content.audio {
            transform: translateX(45px) !important;
        }

        #MiddleColumn .Message .EmbeddedMessage .message-text .embedded-text-wrapper {
            white-space: pre-wrap !important;
        }

        #MiddleColumn .Message.own .message-content[data-tgdl-appendix] .svg-appendix {
            display: block !important;
        }

        @keyframes _tgAvIn_ {
            from { opacity: 0; transform: scale(0.6); }
            to { opacity: 1; transform: scale(1); }
        }
        .custom-message-avatar {
            position: absolute;
            left: 4px;
            bottom: 0;
            width: 36px;
            height: 36px;
            border-radius: 50%;
            overflow: hidden;
            z-index: 5;
            pointer-events: none;
            animation: _tgAvIn_ 0.2s ease;
        }
        .custom-message-avatar img {
            width: 100% !important;
            height: 100% !important;
            object-fit: cover !important;
            display: block;
        }
    `;
    document.head.appendChild(s);
})();
