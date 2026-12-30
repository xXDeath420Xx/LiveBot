/*
 * Studio Web, Developer API (views/studio-web-developer.ejs): make, list and revoke keys through /stream/bot/api/developer*.
 * A new key is shown once in a read-only field and never kept by the page. Text is only written with textContent.
 */
(function () {
    'use strict';
    var SW = window.SW;
    var $ = function (id) { return document.getElementById(id); };
    var readOnly = [];

    function render(d) {
        readOnly = d.readOnly || [];
        var rows = $('dv-rows');
        rows.textContent = '';
        if (!d.tablesReady) { $('dv-wrap').hidden = true; SW.state($('dv-state'), 'Keys start after the next CertiFried update.'); return; }
        if (!d.keys.length) { $('dv-wrap').hidden = true; SW.state($('dv-state'), 'No keys yet', 'Make one above when a tool asks for a CertiFried key.'); return; }
        $('dv-state').textContent = '';
        $('dv-wrap').hidden = false;
        d.keys.forEach(function (k) {
            var tr = SW.el('tr');
            tr.appendChild(SW.el('td', null, k.name));
            tr.appendChild(SW.el('td', null, k.prefix + '…'));
            tr.appendChild(SW.el('td', null, k.scopes.join(', ')));
            tr.appendChild(SW.el('td', null, k.revokedAt ? 'Revoked' : (k.lastUsedAt ? SW.when(k.lastUsedAt) : 'Never')));
            var td = SW.el('td');
            if (!k.revokedAt) {
                var b = SW.el('button', 'btn btn-secondary btn-sm', 'Revoke');
                b.type = 'button';
                b.addEventListener('click', async function () {
                    if (!await CFDialog.ask('Revoke "' + k.name + '"?', 'Revoke the key', 'Tools using it stop at once.')) return;
                    SW.call('POST', '/stream/bot/api/developer/keys/' + k.id + '/revoke').then(function (r) {
                        if (!r.ok) SW.notice(SW.errorOf(r, 'Not revoked.')); else load();
                    });
                });
                td.appendChild(b);
            }
            tr.appendChild(td);
            rows.appendChild(tr);
        });
    }
    function load() {
        SW.call('GET', '/stream/bot/api/developer').then(function (r) {
            if (!r.ok) { SW.notice(SW.errorOf(r, 'Your keys could not be loaded.')); return; }
            render(r.data);
        });
    }
    $('dv-readonly').addEventListener('click', function () {
        Array.prototype.forEach.call(document.querySelectorAll('input[name="dv-scope"]'), function (c) { c.checked = readOnly.indexOf(c.value) >= 0; });
    });
    $('dv-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var scopes = [];
        Array.prototype.forEach.call(document.querySelectorAll('input[name="dv-scope"]:checked'), function (c) { scopes.push(c.value); });
        SW.status('dv-status', 'Making the key…');
        SW.call('POST', '/stream/bot/api/developer/keys', { name: $('dv-name').value, scopes: scopes }).then(function (r) {
            if (!r.ok) { SW.status('dv-status', SW.errorOf(r, 'Not made.'), 'bad'); return; }
            SW.status('dv-status', 'Made.', 'ok');
            $('dv-key').value = r.data.key;
            $('dv-once').hidden = false;
            $('dv-name').value = '';
            load();
        });
    });
    load();
})();
