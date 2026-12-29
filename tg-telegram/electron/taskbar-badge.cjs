'use strict';

function createTaskbarBadge(win, { app, nativeImage, powerMonitor }, platform = process.platform) {
    if (platform !== 'win32') return count => app.setBadgeCount(count);

    let current, timer;
    function apply() {
        if (!current || win.isDestroyed()) return false;
        try {
            win.setOverlayIcon(current.image, current.label);
            return true;
        } catch (error) {
            console.warn('[TWD-BADGE] overlay failed', error.message);
            return false;
        }
    }
    // Explorer can recreate a taskbar button independently of the unread count.
    function restore() {
        clearTimeout(timer);
        timer = setTimeout(apply, 220);
    }
    for (const event of ['show', 'restore', 'focus', 'minimize']) win.on(event, restore);
    for (const event of ['resume', 'unlock-screen']) powerMonitor.on(event, restore);
    const maintenance = setInterval(() => {
        if (current?.image && (win.isVisible() || win.isMinimized())) apply();
    }, 60000);
    win.once('closed', () => {
        clearTimeout(timer);
        clearInterval(maintenance);
        for (const event of ['resume', 'unlock-screen']) powerMonitor.removeListener(event, restore);
        current = undefined;
    });
    return (count, png) => {
        let image = null;
        if (count) {
            if (typeof png !== 'string' || png.length > 32768 || !png.startsWith('data:image/png;base64,')) return false;
            image = nativeImage.createFromDataURL(png);
            if (image.isEmpty()) return false;
        }
        current = { image, label: count ? String(count) : '' };
        return apply();
    };
}

module.exports = { createTaskbarBadge };
