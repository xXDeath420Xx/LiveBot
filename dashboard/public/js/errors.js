/*
 * Tells CertiFried when a script on this page fails (POST /page-error): the error, the script and the line, and which page.
 * Nothing you typed or that the page shows is sent. At most three a page.
 */
(function () {
    'use strict';
    var left = 3;
    function send(message, file, line, column) {
        if (!message || left <= 0 || !navigator.sendBeacon) return;
        left--;
        try {
            navigator.sendBeacon('/page-error', new Blob([JSON.stringify({
                message: String(message).slice(0, 400), file: String(file || '').slice(0, 300), line: line || 0, column: column || 0, page: location.pathname,
            })], { type: 'application/json' }));
        } catch (e) { /* the report is a courtesy */ }
    }
    window.addEventListener('error', function (e) { send(e.message, e.filename, e.lineno, e.colno); });
    window.addEventListener('unhandledrejection', function (e) {
        var r = e.reason;
        if (r && r.name === 'AbortError') return;
        var at = r && r.stack ? /(https?:\/\/[^\s)]+):(\d+):(\d+)/.exec(r.stack) : null;
        send(r && r.message ? r.message : typeof r === 'string' ? r : '', at ? at[1] : '', at ? Number(at[2]) : 0, at ? Number(at[3]) : 0);
    });
})();
