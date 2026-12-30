/*
 * Viewer groups page (views/stream-bot/groups.ejs; dashboard/routes/stream-bot-wave4b.js). Add, take out, rename, empty and
 * CSV import through /stream/bot/api/groups/*; /js/csrf.js adds the CSRF header to every write. Text is only ever set with
 * textContent; elements are built with createElement.
 */
(function () {
    'use strict';
    var main = document.getElementById('main-content');
    if (!main || main.getAttribute('data-sb-page') !== 'groups') return;
    var D = {};
    try { D = JSON.parse(document.getElementById('sbg-data').textContent) || {}; } catch (e) { D = {}; }
    function $(id) { return document.getElementById(id); }
    function call(method, url, body, type) {
        var headers = { Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = type || 'application/json';
        return fetch(url, { method: method, credentials: 'same-origin', headers: headers, body: body === undefined ? undefined : (type ? body : JSON.stringify(body)) })
            .then(function (res) { return res.json().catch(function () { return {}; }).then(function (d) { return { ok: res.ok && d && d.ok !== false, status: res.status, data: d || {} }; }); })
            .catch(function () { return { ok: false, status: 0, data: { error: 'Could not reach CertiFried. Check your connection and try again.' } }; });
    }
    function errorOf(r, fallback) { return r.status === 401 ? 'You are signed out. Sign in again and retry.' : (r.data && r.data.error) || fallback; }
    function notice(text, tone) {
        var box = $('sbg-msg');
        if (!box) return;
        $('sbg-msg-text').textContent = text;
        box.classList.remove('is-ok', 'is-bad', 'is-warn');
        if (tone) box.classList.add('is-' + tone);
        box.hidden = false;
    }
    function go(group) { window.location.href = '/stream/bot/groups' + (group ? '?group=' + encodeURIComponent(group) : ''); }
    function busy(form, on) { Array.prototype.forEach.call(form.querySelectorAll('button, input, select'), function (n) { n.disabled = on; }); }

    var fNew = $('sbg-new');
    if (fNew) fNew.addEventListener('submit', function (e) {
        e.preventDefault();
        var group = $('sbg-new-name').value.trim();
        var name = $('sbg-new-viewer').value.trim();
        if (!group || !name) { notice('Enter the group name and the first viewer.', 'bad'); return; }
        busy(fNew, true);
        call('POST', '/stream/bot/api/groups/add', { group: group, name: name }).then(function (r) {
            busy(fNew, false);
            if (!r.ok) { notice(errorOf(r, 'Could not start that group.'), 'bad'); return; }
            go(group.toLowerCase().replace(/\s+/g, ' '));
        });
    });

    var fAdd = $('sbg-add');
    if (fAdd) fAdd.addEventListener('submit', function (e) {
        e.preventDefault();
        var name = $('sbg-add-name').value.trim();
        if (!name) { notice('Enter a viewer name.', 'bad'); return; }
        busy(fAdd, true);
        call('POST', '/stream/bot/api/groups/add', { group: D.group, name: name, platform: $('sbg-add-platform').value }).then(function (r) {
            busy(fAdd, false);
            if (!r.ok) { notice(errorOf(r, 'Could not add them.'), 'bad'); return; }
            if (!r.data.added) { notice(r.data.viewer.name + ' is already in ' + D.group + '.', 'warn'); return; }
            go(D.group);
        });
    });

    Array.prototype.forEach.call(document.querySelectorAll('[data-remove]'), function (b) {
        b.addEventListener('click', function () {
            b.disabled = true;
            call('POST', '/stream/bot/api/groups/remove', { group: D.group, viewerId: Number(b.getAttribute('data-remove')) }).then(function (r) {
                if (!r.ok) { b.disabled = false; notice(errorOf(r, 'Could not take them out.'), 'bad'); return; }
                var row = b.closest('tr');
                if (row) row.parentNode.removeChild(row);
                notice(b.getAttribute('data-name') + ' is no longer in ' + D.group + '.', 'ok');
            });
        });
    });

    var fRen = $('sbg-rename');
    if (fRen) fRen.addEventListener('submit', function (e) {
        e.preventDefault();
        var to = $('sbg-rename-to').value.trim();
        if (!to) { notice('Enter the new name.', 'bad'); return; }
        busy(fRen, true);
        call('POST', '/stream/bot/api/groups/rename', { from: D.group, to: to }).then(function (r) {
            busy(fRen, false);
            if (!r.ok) { notice(errorOf(r, 'Could not rename it.'), 'bad'); return; }
            go(r.data.group);
        });
    });

    var clr = $('sbg-clear');
    if (clr) clr.addEventListener('click', async function () {
        if (!await CFDialog.ask('Take everyone out of ' + D.group + '?', 'Take everyone out', { text: 'The group goes with them.', keep: 'Keep the group', danger: true })) return;
        clr.disabled = true;
        call('POST', '/stream/bot/api/groups/clear', { group: D.group }).then(function (r) {
            if (!r.ok) { clr.disabled = false; notice(errorOf(r, 'Could not empty it.'), 'bad'); return; }
            go('');
        });
    });

    var fImp = $('sbg-import');
    if (fImp) fImp.addEventListener('submit', function (e) {
        e.preventDefault();
        var file = $('sbg-import-file').files[0];
        var status = $('sbg-import-status');
        if (!file) { status.textContent = 'Choose a CSV file first.'; return; }
        if (file.size > 512 * 1024) { status.textContent = 'The file is over 512 KB.'; return; }
        status.textContent = 'Importing…';
        busy(fImp, true);
        file.text().then(function (text) {
            var g = $('sbg-import-group').value.trim();
            return call('POST', '/stream/bot/api/groups/import' + (g ? '?group=' + encodeURIComponent(g) : ''), text, 'text/csv');
        }).then(function (r) {
            busy(fImp, false);
            if (!r.ok) { status.textContent = errorOf(r, 'The import failed.'); return; }
            var d = r.data;
            status.textContent = 'Done.';
            $('sbg-import-result').hidden = false;
            $('sbg-import-summary').textContent = d.added + ' added, ' + d.already + ' already in their group, ' + d.notFound.length + ' not seen in your chat yet' + (d.errors.length ? '. ' + d.errors.join(' ') : '.');
            var list = $('sbg-import-missing');
            while (list.firstChild) list.removeChild(list.firstChild);
            d.notFound.slice(0, 100).forEach(function (n) { var li = document.createElement('li'); li.className = 'cf-chip'; var s = document.createElement('span'); s.textContent = n; li.appendChild(s); list.appendChild(li); });
        });
    });
})();
