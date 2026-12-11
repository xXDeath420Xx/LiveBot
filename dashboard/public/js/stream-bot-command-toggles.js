/*
 * On/off switches for the chat commands table on the Community pages (views/stream-bot/_community-commands.ejs): one switch per
 * added command and "Turn all on / Turn all off" per table. Each switch is an automation; it uses the Automations page's own
 * endpoint POST /stream/bot/api/automations/:id/toggle { enabled }. /js/csrf.js adds the CSRF header to every write.
 * The partial can appear more than once on a page (Media), so this script binds once.
 */
(function () {
    'use strict';
    if (window.__sbCmdToggles) return;
    window.__sbCmdToggles = true;

    function call(id, enabled) {
        return fetch('/stream/bot/api/automations/' + encodeURIComponent(id) + '/toggle', {
            method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: enabled }),
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (d) { return { ok: res.ok && d && d.ok !== false, status: res.status, error: d && d.error }; });
        }).catch(function () { return { ok: false, status: 0, error: 'Could not reach CertiFried. Check your connection and try again.' }; });
    }
    function why(r) { return r.status === 401 ? 'You are signed out. Sign in again and retry.' : (r.error || 'Could not change it.'); }
    function status(section, text, tone) {
        var n = section && section.querySelector('[data-commands-status]');
        if (!n) return;
        n.textContent = text || '';
        n.classList.remove('is-ok', 'is-bad', 'is-busy');
        if (tone) n.classList.add('is-' + tone);
    }

    function bind() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-cmd-toggle]'), function (sw) {
            sw.addEventListener('change', function () {
                var section = sw.closest('[data-cmd-group]');
                var want = sw.checked;
                sw.disabled = true;
                call(sw.getAttribute('data-cmd-toggle'), want).then(function (r) {
                    sw.disabled = false;
                    if (r.ok) status(section, want ? 'Turned on.' : 'Turned off.', 'ok');
                    else { sw.checked = !want; status(section, why(r), 'bad'); }
                });
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-cmd-all]'), function (btn) {
            btn.addEventListener('click', function () {
                var section = btn.closest('[data-cmd-group]');
                if (!section) return;
                var want = btn.getAttribute('data-cmd-all') === 'on';
                var todo = Array.prototype.filter.call(section.querySelectorAll('[data-cmd-toggle]'), function (sw) { return sw.checked !== want; });
                if (!todo.length) { status(section, want ? 'They are all on already.' : 'They are all off already.', 'ok'); return; }
                var buttons = section.querySelectorAll('[data-cmd-all]');
                Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
                status(section, (want ? 'Turning on ' : 'Turning off ') + todo.length + '…', 'busy');
                var done = 0, failed = 0, lastError = '';
                // One at a time: a handful of rows, and each change reloads the profile's automations on the server.
                todo.reduce(function (p, sw) {
                    return p.then(function () {
                        sw.disabled = true;
                        return call(sw.getAttribute('data-cmd-toggle'), want).then(function (r) {
                            sw.disabled = false;
                            if (r.ok) { sw.checked = want; done++; } else { failed++; lastError = why(r); }
                        });
                    });
                }, Promise.resolve()).then(function () {
                    Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
                    if (!failed) status(section, (want ? 'Turned on ' : 'Turned off ') + done + '.', 'ok');
                    else status(section, (want ? 'Turned on ' : 'Turned off ') + done + '; ' + failed + ' could not be changed: ' + lastError, 'bad');
                });
            });
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
