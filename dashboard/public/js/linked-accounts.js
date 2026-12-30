/* /settings/accounts: Unlink. An account with its own address (data-url) is unlinked there, the others at /api/me/accounts/unlink. CSRF: /js/csrf.js. */
(function () {
    'use strict';
    var status = document.getElementById('la-status');
    function say(text, bad) { status.textContent = text; status.classList.toggle('is-bad', !!bad); }
    function failed(r) { return r.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || 'That did not work (' + r.status + '). Reload the page and try again.'); }); }

    function unlink(row) {
        var url = row.getAttribute('data-url');
        var options = { method: row.getAttribute('data-method') || 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' } };
        if (!url) options.body = JSON.stringify({ account: row.getAttribute('data-account') });
        return fetch(url || '/api/me/accounts/unlink', options).then(function (r) {
            // /link/twitch/unlink answers with its page and says in the address how it went.
            if (!r.ok || /[?&]error=/.test(r.url || '')) return failed(r);
        }, function () { throw new Error('No connection.'); });
    }

    document.addEventListener('click', async function (e) {
        var b = e.target.closest && e.target.closest('[data-unlink]');
        if (!b) return;
        var row = b.closest('[data-account]'), name = row.getAttribute('data-name');
        if (!await CFDialog.ask('Unlink ' + name + '?', 'Unlink it', b.getAttribute('data-stops'))) return;
        b.disabled = true;
        unlink(row).then(function () {
            Array.prototype.forEach.call(row.querySelectorAll('[data-when]'), function (n) { n.hidden = n.getAttribute('data-when') !== 'none'; });
            say(name + ' is unlinked.');
            var next = row.querySelector('[data-when="none"] a');
            if (next) next.focus();
        }).catch(function (err) { b.disabled = false; say(err.message, true); });
    });
})();
