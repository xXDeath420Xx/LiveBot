/*
 * Studio Web, Packs (Wave H, gap #23): /studio/web/packs. Reads /stream/bot/api/packs, downloads a pack from …/export, previews an
 * upload with …/preview (the file as the raw body, the password in X-Pack-Password) and imports it with …/apply. Server text is only
 * written with textContent. CSRF: /js/csrf.js adds the token to these same-origin writes.
 */
(function () {
    'use strict';
    var SW = window.SW;
    var $ = function (id) { return document.getElementById(id); };
    var GROUPS = [['automations', 'Automations'], ['overlays', 'Overlays'], ['timers', 'Timers'], ['commands', 'Chat commands'], ['rewards', 'Channel point rewards']];
    var KIND = { automation: 'Automation', overlay: 'Overlay', timer: 'Timer', command: 'Chat command', reward: 'Reward' };
    var RESULT = { created: 'Added, switched off', replaced: 'Replaced, switched off', skipped: 'Left out' };
    var SIG = {
        valid: 'Made with CertiFried on this server and not changed since.',
        missing: 'This pack has no CertiFried signature. Check what it does before you turn anything on.',
        mismatch: 'This pack was changed after it was made, or made on another server. Check what it does before you turn anything on.'
    };

    function renderCatalog(cat) {
        var box = $('swp-catalog');
        box.textContent = '';
        var any = false;
        GROUPS.forEach(function (g) {
            var list = (cat && cat[g[0]]) || [];
            var row = SW.el('div', 'cf-row');
            var t = SW.el('div', 'cf-row-text');
            t.appendChild(SW.el('p', 'cf-row-label', g[1]));
            t.appendChild(SW.el('p', 'cf-row-desc', list.length ? list.length + ' to pick from' : 'None yet'));
            row.appendChild(t);
            var c = SW.el('div', 'cf-row-control');
            list.forEach(function (x) {
                any = true;
                var l = SW.el('label', 'cf-inline');
                var cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.value = String(x.id);
                cb.setAttribute('data-group', g[0]);
                l.appendChild(cb);
                l.appendChild(document.createTextNode(' ' + x.name + (x.platform ? ' (' + x.platform + ')' : '')));
                c.appendChild(l);
            });
            row.appendChild(c);
            box.appendChild(row);
        });
        if (!any) SW.state($('swp-catalog-state') || box, 'Nothing to export yet', 'Make an automation, overlay, timer or chat command first.');
    }

    function load() {
        SW.call('GET', '/stream/bot/api/packs').then(function (r) {
            if (!r.ok) { SW.notice(SW.errorOf(r, 'The page could not load. Try again.')); return; }
            renderCatalog(r.data.catalog);
            if (r.data.preview) showPreview(r.data.preview);
        });
    }

    function picked() {
        var out = { automations: [], overlays: [], timers: [], commands: [], rewards: [] };
        Array.prototype.forEach.call(document.querySelectorAll('#swp-catalog input[type=checkbox]:checked'), function (cb) {
            out[cb.getAttribute('data-group')].push(cb.value);
        });
        return out;
    }

    $('swp-export').addEventListener('click', function () {
        var body = picked();
        body.name = $('swp-name').value;
        body.description = $('swp-desc').value;
        body.password = $('swp-pw').value || null;
        body.channelLock = $('swp-lock').checked;
        SW.status('swp-ex-status', 'Making the pack…');
        fetch('/stream/bot/api/packs/export', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) })
            .then(function (res) {
                if (!res.ok) return res.json().catch(function () { return {}; }).then(function (d) { SW.status('swp-ex-status', d.message || 'The pack could not be made.', 'bad'); });
                var name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
                return res.blob().then(function (blob) {
                    var a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = name ? name[1] : 'pack.certifried-pack.json';
                    document.body.appendChild(a);
                    a.click();
                    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
                    SW.status('swp-ex-status', 'Downloaded.', 'ok');
                });
            })
            .catch(function () { SW.status('swp-ex-status', 'The connection failed. Try again.', 'bad'); });
    });

    var current = null;
    var picker = SW.discordPicker('swp');
    /** Under the name of a pack that posts in Discord: where to. */
    function showPicker(p) {
        var needs = (p.items || []).some(function (it) { return it.discord; });
        picker.rows.forEach(function (r) { if (needs) $('swp-pv-head').appendChild(r); else r.remove(); });
        if (needs) picker.load();
    }
    function showPreview(p) {
        current = p;
        showPicker(p);
        $('swp-result').hidden = true;
        $('swp-pv').hidden = false;
        $('swp-pv-name').textContent = (p.pack && p.pack.name) || 'Pack';
        $('swp-pv-desc').textContent = (p.pack && p.pack.description) || '';
        var sig = $('swp-pv-sig');
        sig.textContent = SIG[p.signature] || SIG.missing;
        sig.classList.toggle('is-warn', p.signature !== 'valid');
        var tb = $('swp-pv-rows');
        tb.textContent = '';
        (p.items || []).forEach(function (it) {
            var tr = document.createElement('tr');
            tr.appendChild(SW.el('td', null, KIND[it.kind] || it.kind));
            tr.appendChild(SW.el('td', null, it.name));
            var notes = SW.el('td', null, it.problem || (it.conflict ? 'You already have one with this name' : 'New') + (it.note ? '. ' + it.note : ''));
            [it.when ? 'When: ' + it.when : null].concat(it.does || []).filter(Boolean).forEach(function (l) { notes.appendChild(SW.el('div', 'sw-muted', l)); });
            tr.appendChild(notes);
            var td = document.createElement('td');
            if (it.conflict && !it.problem) {
                var s = document.createElement('select');
                s.setAttribute('data-key', it.key);
                s.setAttribute('aria-label', 'If the name is taken: ' + it.name);
                [['skip', 'Leave it out'], ['rename', 'Add with a new name'], ['replace', 'Replace mine']].forEach(function (o) {
                    var opt = document.createElement('option');
                    opt.value = o[0];
                    opt.textContent = o[1];
                    s.appendChild(opt);
                });
                td.appendChild(s);
            } else td.textContent = it.problem ? 'Not added' : '';
            tr.appendChild(td);
            tb.appendChild(tr);
        });
    }

    $('swp-preview').addEventListener('click', function () {
        var f = $('swp-file').files && $('swp-file').files[0];
        if (!f) { SW.status('swp-im-status', 'Choose a pack file.', 'bad'); return; }
        SW.status('swp-im-status', 'Reading the pack…');
        var headers = { 'Content-Type': 'application/octet-stream', Accept: 'application/json' };
        if ($('swp-file-pw').value) headers['X-Pack-Password'] = $('swp-file-pw').value;
        f.arrayBuffer().then(function (buf) {
            return fetch('/stream/bot/api/packs/preview', { method: 'POST', credentials: 'same-origin', headers: headers, body: buf });
        }).then(function (res) { return res.json().catch(function () { return {}; }); }).then(function (d) {
            if (!d || d.ok === false) { SW.status('swp-im-status', (d && d.message) || 'The pack could not be read.', 'bad'); return; }
            SW.status('swp-im-status', '');
            showPreview(d);
        }).catch(function () { SW.status('swp-im-status', 'The connection failed. Try again.', 'bad'); });
    });

    $('swp-cancel').addEventListener('click', function () {
        SW.call('DELETE', '/stream/bot/api/packs/preview').then(function () { $('swp-pv').hidden = true; current = null; });
    });

    $('swp-apply').addEventListener('click', function () {
        if (!current) return;
        var choices = {};
        Array.prototype.forEach.call(document.querySelectorAll('#swp-pv-rows select[data-key]'), function (s) { choices[s.getAttribute('data-key')] = s.value; });
        SW.status('swp-im-status', 'Importing…');
        SW.call('POST', '/stream/bot/api/packs/apply', { choices: choices, discord: picker.value() }).then(function (r) {
            if (!r.ok) { SW.status('swp-im-status', SW.errorOf(r, 'The import did not finish. Try again.'), 'bad'); return; }
            SW.status('swp-im-status', 'Imported. Everything is switched off.', 'ok');
            $('swp-pv').hidden = true;
            current = null;
            var tb = $('swp-result-rows');
            tb.textContent = '';
            (r.data.results || []).forEach(function (x) {
                var tr = document.createElement('tr');
                tr.appendChild(SW.el('td', null, KIND[x.kind] || x.kind));
                tr.appendChild(SW.el('td', null, x.name));
                tr.appendChild(SW.el('td', null, (RESULT[x.result] || x.result) + (x.detail ? ': ' + x.detail : '')));
                tb.appendChild(tr);
            });
            $('swp-result').hidden = false;
            load();
        });
    });

    load();
})();
