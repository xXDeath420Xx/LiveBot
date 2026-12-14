/*
 * Game watcher settings (views/stream-bot/_watch-overlay-settings.ejs): the address for OBS with the OBS WebSocket password after
 * # (#obs=…). Built only in this browser; the password is never saved or sent (the field has no data-cfg).
 */
(function () {
    'use strict';
    var pw = document.getElementById('sbw-pw');
    var out = document.getElementById('sbw-url');
    var copy = document.getElementById('sbw-copy');
    var status = document.getElementById('sbw-copy-status');
    if (!pw || !out) return;
    function build() {
        var base = out.getAttribute('data-base') || '';
        out.value = pw.value ? base + '#obs=' + encodeURIComponent(pw.value) : base;
    }
    pw.addEventListener('input', build);
    if (copy) copy.addEventListener('click', function () {
        build();
        var done = function (ok) { if (status) status.textContent = ok ? 'Copied.' : 'Select the address and copy it.'; };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(out.value).then(function () { done(true); }, function () { done(false); });
        else { out.select(); done(false); }
    });
})();
