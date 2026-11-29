/* Studio Web: accept an editor invite (Wave H, gap #54). */
(function () {
    'use strict';
    var b = document.getElementById('swa-accept');
    if (!b) return;
    b.addEventListener('click', function () {
        b.disabled = true;
        SW.call('POST', '/stream/bot/api/editors/accept', { code: b.getAttribute('data-code') }).then(function (r) {
            SW.status('swa-status', SW.errorOf(r, r.data.message || ''), r.ok ? 'ok' : 'bad');
            if (r.ok) { b.hidden = true; document.getElementById('swa-go').hidden = false; } else b.disabled = false;
        });
    });
})();
