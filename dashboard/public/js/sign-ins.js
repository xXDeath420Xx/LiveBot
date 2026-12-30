/* /settings/sign-ins: signing browsers out, and the new sign-in message switch. CSRF: /js/csrf.js. */
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    function say(el, text, bad) { if (!el) return; el.textContent = text || ''; el.hidden = !text; el.classList.toggle('is-bad', !!bad); }
    function post(url, body) {
        return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
            .then(function (r) {
                return r.json().catch(function () { return {}; }).then(function (d) {
                    if (!r.ok) throw new Error(d.error || 'That did not work (' + r.status + '). Reload the page and try again.');
                    return d;
                });
            }, function () { throw new Error('No connection.'); });
    }

    var status = $('si-status');
    var others = $('si-others');
    function left() { return document.querySelectorAll('tr[data-other]').length; }
    document.addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-sign-out]');
        if (!b) return;
        b.disabled = true;
        post('/api/me/sign-ins/sign-out', { id: b.getAttribute('data-sign-out') }).then(function () {
            b.closest('tr').remove();
            if (others && !left()) others.hidden = true;
            say(status, 'Signed out.');
        }).catch(function (err) { b.disabled = false; say(status, err.message, true); });
    });
    if (others) others.addEventListener('click', function () {
        others.disabled = true;
        post('/api/me/sign-ins/sign-out-others').then(function (d) {
            Array.prototype.forEach.call(document.querySelectorAll('tr[data-other]'), function (tr) { tr.remove(); });
            others.hidden = true;
            say(status, d.ended === 1 ? 'Signed out 1 other browser.' : 'Signed out ' + d.ended + ' other browsers.');
        }).catch(function (err) { others.disabled = false; say(status, err.message, true); });
    });

    var sw = $('si-messages');
    if (sw) sw.addEventListener('change', function () {
        var on = sw.checked;
        sw.disabled = true;
        post('/api/me/preferences', { signInMessages: on }).then(function () { say($('si-messages-status'), on ? 'On.' : 'Off.'); })
            .catch(function (err) { sw.checked = !on; say($('si-messages-status'), err.message, true); })
            .then(function () { sw.disabled = false; });
    });
})();
