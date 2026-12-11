'use strict';
/*
 * Plain words for the update status (0.2.16). The window (Settings > Updates and the banner) and the tray menu both use
 * this, so they always say the same thing. Loaded as a plain script in the window (window.StudioUpdateText) and with
 * require() in the main process.
 *
 *   updateText(status, now?)  { line, tone, detail, last, tray, canCheck, canInstall, progress }
 *       status is updater.status (src/main/updater.js) plus `live` (OBS is streaming).
 *   ago(t, now)               'just now' | '1 minute ago' | '3 hours ago' | '21 Nov'
 *   inWords(ms)               'less than a minute' | '1 minute' | '15 minutes' | '2 hours'
 *   mb(bytes)                 '57.3 MB'
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.StudioUpdateText = api;
})(typeof self !== 'undefined' ? self : this, function () {
    const MIN = 60 * 1000;
    const HOUR = 60 * MIN;

    function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

    function inWords(ms) {
        const m = Math.max(0, Number(ms) || 0);
        if (m < 45 * 1000) return 'less than a minute';
        if (m < 90 * MIN) return plural(Math.max(1, Math.round(m / MIN)), 'minute');
        return plural(Math.round(m / HOUR), 'hour');
    }

    function clock(t) {
        const d = new Date(t);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    function ago(t, now = Date.now()) {
        if (!t) return null;
        const d = now - t;
        if (d < 45 * 1000) return 'just now';
        if (d < 90 * MIN) return `${plural(Math.max(1, Math.round(d / MIN)), 'minute')} ago`;
        if (d < 24 * HOUR) return `${plural(Math.round(d / HOUR), 'hour')} ago`;
        return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    }

    function mb(bytes) { return `${(Math.max(0, Number(bytes) || 0) / 1048576).toFixed(1)} MB`; }

    function next(s, now, normal) {
        if (!s.nextCheckAt) return '';
        const left = inWords(s.nextCheckAt - now);
        return normal ? `Next check in ${left}.` : `Studio tries again in ${left}.`;
    }

    function updateText(status, now = Date.now()) {
        const s = status || {};
        const v = s.version;
        const lastAgo = ago(s.lastCheckAt, now);
        const out = {
            line: '', tone: '', detail: '', progress: null, canCheck: true, canInstall: false,
            last: s.lastCheckAt ? `${clock(s.lastCheckAt)} (${lastAgo})` : 'Not yet',
            tray: '',
        };
        switch (s.state) {
            case 'app':
                out.line = s.text || 'Updates come with CertiFried Studio';
                out.canCheck = false;
                break;
            case 'checking':
                out.line = 'Checking for updates...';
                out.canCheck = false;
                break;
            case 'none':
                out.line = "You're up to date";
                out.tone = 'ok';
                out.detail = [s.current ? `Version ${s.current} is the newest.` : '', s.auto ? next(s, now, true) : 'Automatic checks are off.'].filter(Boolean).join(' ');
                break;
            case 'downloading': {
                const pct = Math.max(0, Math.min(100, Math.floor(Number(s.percent) || 0)));
                out.line = `Downloading version ${v || 'the update'}`;
                out.progress = pct;
                out.detail = s.total ? `${pct}%, ${mb(s.transferred)} of ${mb(s.total)}.` : `${pct}%.`;
                out.tray = `Downloading version ${v || 'the update'} (${pct}%)`;
                out.canCheck = false;
                break;
            }
            case 'ready':
                out.line = `Version ${v} is ready`;
                out.tone = 'ok';
                out.canInstall = true;
                out.canCheck = false;
                out.detail = s.live
                    ? "You're live, so Studio won't restart on its own. Choose Restart and update when you're done, or it installs the next time you quit Studio."
                    : 'Choose Restart and update, or it installs the next time you quit Studio.';
                break;
            case 'error': {
                out.tone = 'bad';
                if (s.phase === 'download') out.line = `The download of version ${v || 'the update'} stopped, try again`;
                else if (s.kind === 'network' || s.kind === 'server') out.line = "Couldn't reach the update server, try again";
                else out.line = `Couldn't check for updates${s.httpStatus ? ` (the server answered ${s.httpStatus})` : ''}, try again`;
                out.detail = s.auto ? next(s, now, !s.retryable) : 'Automatic checks are off, so Studio will not try again by itself.';
                break;
            }
            case 'portable-available':
                out.line = `Version ${v} is on the download page`;
                out.tone = 'ok';
                out.detail = 'The portable copy cannot update itself. Download the new one from the page.';
                break;
            case 'dev':
                out.line = 'Updates work only in the installed app';
                out.canCheck = false;
                break;
            default:
                out.line = s.auto ? 'Not checked yet' : 'Automatic checks are off';
                out.detail = s.auto ? (next(s, now, true) || 'Studio checks shortly after it starts, then every 2 hours.') : 'Choose Check for updates, or turn automatic checks on.';
        }
        if (!out.tray) out.tray = out.line;
        return out;
    }

    return { updateText, ago, inWords, mb, clock };
});
