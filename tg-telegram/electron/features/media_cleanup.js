(function () {
    if (window.__twdDetachedMediaCleanup) return;
    window.__twdDetachedMediaCleanup = true;

    var pending = new Map();
    var references = new WeakMap();
    var timer = null;
    var released = 0;
    var media = 'video,audio,img,canvas,source';

    function queue(el) {
        var ref = references.get(el);
        if (!ref) {
            ref = new WeakRef(el);
            references.set(el, ref);
        }
        // A recycled row may detach again just before the previous batch runs.
        pending.set(ref, performance.now() + 1000);
        if (!timer) timer = setTimeout(flush, 1000);
    }

    function collect(root) {
        if (!root || root.nodeType !== 1 || root.isConnected) return;
        if (root.matches(media)) queue(root);
        if (root.childElementCount) root.querySelectorAll(media).forEach(queue);
    }

    function releaseElement(el) {
        if (!el || el.isConnected) return;
        try {
            if (el instanceof HTMLMediaElement) {
                try { el.pause(); } catch (_) {}
                try { el.srcObject = null; } catch (_) {}
                el.removeAttribute('src');
                el.removeAttribute('poster');
                el.querySelectorAll('source').forEach(function (s) {
                    s.removeAttribute('src');
                    s.removeAttribute('srcset');
                });
                try { el.load(); } catch (_) {}
                released++;
                return;
            }
            if (el instanceof HTMLImageElement) {
                el.removeAttribute('src');
                el.removeAttribute('srcset');
                released++;
                return;
            }
            if (el instanceof HTMLCanvasElement) {
                el.width = 0;
                el.height = 0;
                released++;
                return;
            }
            if (el.tagName === 'SOURCE') {
                el.removeAttribute('src');
                el.removeAttribute('srcset');
                released++;
            }
        } catch (_) {}
    }

    function flush() {
        timer = null;
        var now = performance.now(), next = Infinity;
        pending.forEach(function (due, ref) {
            var el = ref.deref();
            if (el && !el.isConnected && due > now) {
                next = Math.min(next, due);
                return;
            }
            pending.delete(ref);
            releaseElement(el);
        });
        if (next !== Infinity) timer = setTimeout(flush, Math.ceil(next - now));
    }

    var column;
    var observer = new MutationObserver(function (mutations) {
        mutations.forEach(function (mutation) {
            if (mutation.target === column || column?.contains(mutation.target)) {
                mutation.removedNodes.forEach(collect);
            }
        });
        if (column && !column.isConnected) {
            collect(column);
            bind();
        }
    });

    function bind() {
        observer.disconnect();
        column = document.getElementById('MiddleColumn');
        if (!column) {
            setTimeout(bind, 500);
            return;
        }
        observer.observe(column, { childList: true, subtree: true });
        // Watch only direct children along the parent chain for column replacement.
        for (var parent = column.parentElement; parent; parent = parent.parentElement) {
            observer.observe(parent, { childList: true });
        }
    }

    window.__twdDetachedMediaStats = function () {
        return { pending: pending.size, released: released };
    };

    bind();
})();