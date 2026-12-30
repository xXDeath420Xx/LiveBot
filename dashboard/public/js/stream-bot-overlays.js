/*
 * The Overlays tab (views/stream-bot/overlays.ejs and overlay-edit.ejs): add and delete overlays, upload media, save an
 * overlay's settings (every control with data-cfg="<path>"), variations, Test alerts, widget tests, chat polls, emptying a
 * tip jar, goal progress, copy and new address, and the scaled live preview. Elements are built with createElement / cloneNode and filled with textContent only.
 * Studio Web hub (2026-11-22): an alert's Preview sends the UNSAVED settings to POST …/preview-alert and hands the alert it gets
 * back to the preview frame (postMessage to its own origin; the overlay page accepts it only in a preview), the custom code
 * section's "Start again from the example", and window.sboExtraCollect(cfg) for the layout editor's boxes.
 */
(function () {
    'use strict';
    var msgBox = document.getElementById('sbo-msg');
    function csrf() {
        var m = document.querySelector('meta[name="csrf-token"]');
        return (m && m.getAttribute('content')) || (window.CSRF_TOKEN || '');
    }
    function call(method, url, body, raw) {
        var headers = { 'X-CSRF-Token': csrf() };
        var opts = { method: method, credentials: 'same-origin', headers: headers };
        if (raw) { opts.body = raw; headers['Content-Type'] = 'application/octet-stream'; }
        else if (body !== undefined) { opts.body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
        return fetch(url, opts).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, status: r.status, data: d }; });
        }).catch(function () { return { ok: false, status: 0, data: { error: 'The connection failed. Try again.' } }; });
    }
    function say(id, text, kind) {
        var n = document.getElementById(id);
        if (!n) return;
        n.textContent = text || '';
        n.className = 'cf-status-line' + (kind ? ' is-' + kind : '');
    }
    function notice(text) {
        if (!msgBox) return;
        document.getElementById('sbo-msg-text').textContent = text;
        msgBox.hidden = !text;
    }
    function errorOf(r, fallback) { return (r.data && r.data.error) || fallback; }

    // ── list page ──
    var addForm = document.getElementById('sbo-add-form');
    if (addForm) {
        addForm.addEventListener('submit', function (e) {
            e.preventDefault();
            var picked = addForm.querySelector('input[name="type"]:checked');
            say('sbo-add-status', 'Adding…');
            call('POST', '/stream/bot/api/overlays', { type: picked ? picked.value : '', name: document.getElementById('sbo-add-name').value }).then(function (r) {
                if (!r.ok) { say('sbo-add-status', errorOf(r, 'Could not add it.'), 'bad'); return; }
                window.location.href = '/stream/bot/overlays/' + encodeURIComponent(r.data.id);
            });
        });
    }
    document.querySelectorAll('[data-copy-overlay]').forEach(function (b) {
        b.addEventListener('click', function () {
            b.disabled = true;
            call('POST', '/stream/bot/api/overlays/' + encodeURIComponent(b.getAttribute('data-copy-overlay')) + '/copy').then(function (r) {
                if (r.ok) { window.location.href = '/stream/bot/overlays/' + encodeURIComponent(r.data.id); return; }
                b.disabled = false;
                notice(errorOf(r, 'Could not copy it.'));
            });
        });
    });
    document.querySelectorAll('[data-delete-overlay]').forEach(function (b) {
        b.addEventListener('click', async function () {
            if (!await CFDialog.ask('Delete ' + b.getAttribute('data-name') + '?', 'Delete the overlay', 'Its address stops working at once.')) return;
            call('DELETE', '/stream/bot/api/overlays/' + encodeURIComponent(b.getAttribute('data-delete-overlay'))).then(function (r) {
                if (r.ok) window.location.reload(); else notice(errorOf(r, 'Could not delete it.'));
            });
        });
    });
    var mediaForm = document.getElementById('sbo-media-form');
    if (mediaForm) {
        mediaForm.addEventListener('submit', function (e) {
            e.preventDefault();
            var files = Array.prototype.slice.call(document.getElementById('sbo-media-file').files || []);
            if (!files.length) { say('sbo-up-status', 'Choose a file first.', 'bad'); return; }
            var typed = document.getElementById('sbo-media-name').value.trim();
            // Several files go one at a time (the server checks the limits per file); each keeps its own file name, and a
            // failed one is listed while the rest still upload.
            var done = 0;
            var failed = [];
            var one = function (i) {
                if (i >= files.length) {
                    if (!failed.length) { window.location.reload(); return; }
                    say('sbo-up-status', done + ' of ' + files.length + ' uploaded. Not uploaded: ' + failed.join('; '), 'bad');
                    if (done) setTimeout(function () { window.location.reload(); }, 6000);
                    return;
                }
                var file = files[i];
                var name = (files.length === 1 && typed) || file.name;
                say('sbo-up-status', 'Uploading ' + (i + 1) + ' of ' + files.length + '…');
                call('POST', '/stream/bot/api/overlays/media?name=' + encodeURIComponent(name), undefined, file).then(function (r) {
                    if (r.ok) done++; else failed.push(file.name + ' (' + errorOf(r, 'the upload failed') + ')');
                    one(i + 1);
                });
            };
            one(0);
        });
    }
    document.querySelectorAll('[data-delete-media]').forEach(function (b) {
        b.addEventListener('click', async function () {
            if (!await CFDialog.ask('Delete ' + b.getAttribute('data-name') + '?', 'Delete the file', 'Alerts that use it will show no image.')) return;
            call('DELETE', '/stream/bot/api/overlays/media/' + encodeURIComponent(b.getAttribute('data-delete-media'))).then(function (r) {
                if (r.ok) window.location.reload(); else say('sbo-media-status', errorOf(r, 'Could not delete it.'), 'bad');
            });
        });
    });

    // ── one overlay ──
    var dataEl = document.getElementById('sbo-edit-data');
    if (!dataEl) return;
    var D;
    try { D = JSON.parse(dataEl.textContent); } catch (e) { return; }
    var api = '/stream/bot/api/overlays/' + encodeURIComponent(D.id);

    // "Open in OBS now": read from the bot process (GET /stream/bot/api/overlays, cf-edge BOT_ONLY), which holds the open
    // overlay pages, on load and every 20 seconds while this tab is visible. The server-rendered line is only the first guess.
    var onlineEl = document.getElementById('sbo-online');
    function refreshOnline() {
        if (!onlineEl || document.hidden) return;
        call('GET', '/stream/bot/api/overlays').then(function (r) {
            if (!r.ok) return;
            var me = (r.data.overlays || []).filter(function (o) { return String(o.id) === String(D.id); })[0];
            if (me) onlineEl.textContent = me.online ? 'Open in OBS now' : 'Not open in OBS';
        });
    }
    if (onlineEl) { refreshOnline(); setInterval(refreshOnline, 20000); document.addEventListener('visibilitychange', refreshOnline); }

    // preview: a 1920×1080 frame scaled to the column, loaded once it is near the screen
    var frame = document.getElementById('sbo-frame');
    var wrap = document.getElementById('sbo-preview');
    var soundBox = document.getElementById('sbo-prev-sound');
    function frameSrc() {
        var s = frame.getAttribute('data-src');
        return s ? s + (soundBox && soundBox.checked ? '&sound=1' : '') : '';
    }
    function fit() {
        if (!wrap || !frame) return;
        var scale = wrap.clientWidth / 1920;
        frame.style.transform = 'scale(' + scale + ')';
        wrap.style.height = Math.round(1080 * scale) + 'px';
    }
    function reloadFrame() { if (frame && frameSrc()) frame.src = frameSrc(); }
    if (frame) {
        fit();
        window.addEventListener('resize', fit);
        reloadFrame();
        if (soundBox) soundBox.addEventListener('change', reloadFrame);
    }

    // copy and new address
    var urlIn = document.getElementById('sbo-url');
    var copyBtn = document.getElementById('sbo-copy');
    if (copyBtn) copyBtn.addEventListener('click', function () {
        urlIn.select();
        (navigator.clipboard ? navigator.clipboard.writeText(urlIn.value) : Promise.reject()).then(function () { notice('Address copied.'); }).catch(function () { document.execCommand('copy'); notice('Address copied.'); });
    });
    var rotBtn = document.getElementById('sbo-rotate');
    if (rotBtn) rotBtn.addEventListener('click', async function () {
        if (!await CFDialog.ask('Make a new address?', 'Make a new address', { text: 'The current one stops working at once, so OBS needs the new one.', keep: 'Keep this one', danger: true })) return;
        call('POST', api + '/key').then(function (r) {
            if (!r.ok) { notice(errorOf(r, 'Could not make a new address.')); return; }
            urlIn.value = r.data.url;
            frame.setAttribute('data-src', r.data.url + '?preview=1');
            reloadFrame();
            notice('New address made. Paste it into OBS, or add the overlay again from CertiFried Studio.');
        });
    });

    // Test buttons
    document.querySelectorAll('[data-test-alert]').forEach(function (b) {
        b.addEventListener('click', function () {
            var amt = document.getElementById('sbo-test-amount');
            say('sbo-test-status', 'Sending…');
            call('POST', api + '/test', { alert: b.getAttribute('data-test-alert'), amount: amt && amt.value !== '' ? Number(amt.value) : null }).then(function (r) {
                say('sbo-test-status', r.ok ? r.data.message : errorOf(r, 'Could not send the test.'), r.ok && r.data.sent ? 'ok' : (r.ok ? 'warn' : 'bad'));
            });
        });
    });

    // Preview with unsaved settings (alert box): only the preview frame on this page shows it.
    document.querySelectorAll('[data-preview-alert]').forEach(function (b) {
        b.addEventListener('click', function () {
            var amt = document.getElementById('sbo-test-amount');
            say('sbo-test-status', 'Building the preview…');
            call('POST', api + '/preview-alert', { alert: b.getAttribute('data-preview-alert'), amount: amt && amt.value !== '' ? Number(amt.value) : null, config: collect() }).then(function (r) {
                if (!r.ok) { say('sbo-test-status', errorOf(r, 'Could not build the preview.'), 'bad'); return; }
                if (!frame || !frame.contentWindow) { say('sbo-test-status', 'The preview is not loaded yet.', 'warn'); return; }
                if (wrap && wrap.scrollIntoView) wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                try { frame.contentWindow.postMessage({ sboPreview: 1, alert: r.data.alert, general: r.data.general }, window.location.origin); } catch (e) { /* frame gone */ }
                say('sbo-test-status', 'Shown in the preview with your unsaved changes. Save to keep them.', 'ok');
            });
        });
    });
    // "Preview my code" (public/js/stream-bot-code-preview.js): the unsaved custom code with a sample alert, in a sandboxed
    // srcdoc frame on this page only. It calls only …/preview-alert, which saves nothing and sends nothing to OBS.
    var codePrevBtn = document.getElementById('sbo-code-preview');
    if (codePrevBtn && window.SboCodePreview) codePrevBtn.addEventListener('click', function () {
        codePrevBtn.disabled = true;
        window.SboCodePreview.run({
            call: call, api: api, key: document.getElementById('sbo-code-sample').value, config: collect(),
            stage: document.getElementById('sbo-code-stage'), say: function (t, k) { say('sbo-code-status', t, k); },
        }).then(function () { codePrevBtn.disabled = false; }, function () { codePrevBtn.disabled = false; });
    });
    var exampleBtn = document.getElementById('sbo-code-example');
    if (exampleBtn) exampleBtn.addEventListener('click', async function () {
        if (!await CFDialog.ask('Replace your code with the example?', 'Use the example', { text: 'Your own HTML, CSS and JavaScript here are lost unless you copy them first.', keep: 'Keep mine', danger: true })) return;
        var ex = {};
        try { ex = JSON.parse(document.getElementById('sbo-code-example-data').textContent) || {}; } catch (e) { ex = {}; }
        ['html', 'css', 'js'].forEach(function (k) { var n = document.getElementById('sbo-code-' + k); if (n && typeof ex[k] === 'string') n.value = ex[k]; });
        notice('The example is in place. Save to use it.');
    });

    // widget Test button (invented frames; nothing stored)
    document.querySelectorAll('[data-test-widget]').forEach(function (b) {
        b.addEventListener('click', function () {
            say('sbo-test-status', 'Sending…');
            call('POST', api + '/test', {}).then(function (r) {
                say('sbo-test-status', r.ok ? r.data.message : errorOf(r, 'Could not send the test.'), r.ok && r.data.sent ? 'ok' : (r.ok ? 'warn' : 'bad'));
            });
        });
    });

    // chat polls (Poll widget)
    function chatPoll(body) {
        say('sbo-cpoll-status', body.action === 'end' ? 'Ending…' : 'Starting…');
        call('POST', api + '/chat-poll', body).then(function (r) {
            if (!r.ok) { say('sbo-cpoll-status', errorOf(r, 'Could not do that.'), 'bad'); return; }
            say('sbo-cpoll-status', body.action === 'end' ? 'Ended. The result stays up for a while.' : 'Running. Chat can vote now.', 'ok');
        });
    }
    var cps = document.getElementById('sbo-cpoll-start');
    if (cps) cps.addEventListener('click', function () {
        chatPoll({ action: 'start', title: document.getElementById('sbo-cpoll-q').value, options: document.getElementById('sbo-cpoll-opts').value.split(/\r?\n/), durationSec: Number(document.getElementById('sbo-cpoll-sec').value) || 60 });
    });
    var cpe = document.getElementById('sbo-cpoll-end');
    if (cpe) cpe.addEventListener('click', function () { chatPoll({ action: 'end' }); });

    // tip jar
    var jr = document.getElementById('sbo-jar-reset');
    if (jr) jr.addEventListener('click', async function () {
        if (!await CFDialog.ask('Empty the tip jar?', 'Empty the jar', { text: 'It starts again at 0.', keep: 'Leave it' })) return;
        say('sbo-jar-status', 'Emptying…');
        call('POST', api + '/tipjar', { mode: 'reset' }).then(function (r) { say('sbo-jar-status', r.ok ? 'Empty.' : errorOf(r, 'Could not empty it.'), r.ok ? 'ok' : 'bad'); });
    });

    // goal progress
    function goal(mode, value) {
        say('sbo-goal-status', 'Saving…');
        call('POST', api + '/goal', { mode: mode, value: value }).then(function (r) {
            if (!r.ok) { say('sbo-goal-status', errorOf(r, 'Could not change it.'), 'bad'); return; }
            document.getElementById('sbo-goal-value').value = r.data.current;
            document.getElementById('sbo-goal-youtube').textContent = r.data.youtube ? ' On YouTube: ' + r.data.youtube + '.' : '';
            say('sbo-goal-status', 'Now ' + r.data.current + ' of ' + r.data.target + '.', 'ok');
        });
    }
    var gs = document.getElementById('sbo-goal-set');
    if (gs) gs.addEventListener('click', function () { goal('set', document.getElementById('sbo-goal-value').value); });
    var gr = document.getElementById('sbo-goal-reset');
    if (gr) gr.addEventListener('click', async function () { if (await CFDialog.ask('Start the goal again at 0?', 'Start again', { keep: 'Keep the number', danger: true })) goal('set', 0); });
    // a goal that shows a real number: what each platform said and when (GET …/goal), instead of the field to set it by hand
    var kindSel = document.getElementById('sbo-metric');
    var parts = document.getElementById('sbo-goal-parts');
    var kindOf = function (name) { return kindSel.querySelector('option[value="' + kindSel.value + '"]').getAttribute('data-' + name); };
    function goalRow(name, value, note, warn) {
        var el = function (parent, tag, cls, text) { var n = document.createElement(tag); n.className = cls; if (text) n.textContent = text; parent.appendChild(n); return n; };
        var row = el(parts, 'div', 'cf-row');
        var side = el(row, 'div', 'cf-row-text');
        el(side, 'span', 'cf-row-label', name);
        if (note) el(side, 'div', warn ? 'cf-status-line is-warn' : 'cf-row-desc', note);
        el(el(row, 'div', 'cf-row-control'), 'strong', '', value);
    }
    var num = function (n) { return n == null ? 'Not known' : Number(n).toLocaleString('en-US'); };
    function readGoal(fresh) {
        say('sbo-goal-status', 'Reading…');
        call('GET', api + '/goal' + (fresh ? '?fresh=1' : '')).then(function (r) {
            if (!r.ok) { say('sbo-goal-status', errorOf(r, 'Could not read it.'), 'bad'); return; }
            say('sbo-goal-status', '');
            parts.textContent = '';
            goalRow('On the overlay', r.data.current == null ? 'Nothing' : num(r.data.current) + ' of ' + num(r.data.target), r.data.current == null ? 'The goal shows as soon as its number is known.' : '', false);
            r.data.parts.forEach(function (p) {
                var at = p.at ? 'Read ' + new Date(p.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) + '.' : '';
                goalRow(p.name, num(p.value), [p.why, at && p.why ? 'Last r' + at.slice(1) : at].filter(Boolean).join(' '), !!p.why);
            });
        });
    }
    /** After the page opened and after a save: the part of the page that fits what the goal counts. */
    function showGoal() {
        if (!parts) return;
        var reads = !!kindOf('reads');
        document.getElementById('sbo-goal-note').textContent = kindOf('note');
        parts.hidden = document.getElementById('sbo-goal-again').hidden = !reads;
        document.getElementById('sbo-goal-count').hidden = reads;
        if (reads) readGoal(false);
    }
    if (kindSel) kindSel.addEventListener('change', function () { document.getElementById('sbo-target-row').hidden = kindOf('reads') === 'goal'; });
    if (parts) document.getElementById('sbo-goal-again').addEventListener('click', function () { readGoal(true); });
    showGoal();

    // variations
    var seq = 0;
    function cloneOptions(templateId, select) {
        var t = document.getElementById(templateId);
        if (!t) return;
        Array.prototype.forEach.call(t.content.children, function (o) { select.appendChild(o.cloneNode(true)); });
        select.value = '';
    }
    function varField(labelText, control, wide) {
        var f = document.createElement('div');
        f.className = 'sb-field' + (wide ? ' is-wide' : '');
        var id = 'sbo-nv-' + (++seq);
        control.id = id;
        var l = document.createElement('label');
        l.setAttribute('for', id);
        l.textContent = labelText;
        f.appendChild(l);
        f.appendChild(control);
        return f;
    }
    function input(type, key, attrs) {
        var i = document.createElement('input');
        i.type = type;
        i.setAttribute('data-var', key);
        Object.keys(attrs || {}).forEach(function (k) { i.setAttribute(k, attrs[k]); });
        return i;
    }
    function select(key, templateId) {
        var s = document.createElement('select');
        s.setAttribute('data-var', key);
        cloneOptions(templateId, s);
        return s;
    }
    function renumber(box) {
        Array.prototype.forEach.call(box.querySelectorAll('.sbo-var'), function (v, i) {
            v.querySelector('.sbo-var-title').textContent = 'Variation ' + (i + 1);
            var rm = v.querySelector('[data-remove-variation]');
            if (rm) rm.textContent = 'Remove variation ' + (i + 1);
        });
    }
    function bindRemove(box, fs) {
        var rm = fs.querySelector('[data-remove-variation]');
        if (rm) rm.addEventListener('click', function () { fs.parentNode.removeChild(fs); renumber(box); });
    }
    document.querySelectorAll('[data-variations]').forEach(function (box) {
        Array.prototype.forEach.call(box.querySelectorAll('.sbo-var'), function (fs) { bindRemove(box, fs); });
    });
    document.querySelectorAll('[data-add-variation]').forEach(function (b) {
        b.addEventListener('click', function () {
            var box = document.querySelector('[data-variations="' + b.getAttribute('data-add-variation') + '"]');
            if (!box) return;
            if (box.querySelectorAll('.sbo-var').length >= 10) { notice('An alert can have at most 10 variations.'); return; }
            var fs = document.createElement('fieldset');
            fs.className = 'sbo-var';
            var lg = document.createElement('legend');
            lg.className = 'sbo-var-title';
            fs.appendChild(lg);
            var grid = document.createElement('div');
            grid.className = 'sb-fields';
            grid.appendChild(varField(box.getAttribute('data-amount-label') || 'At least', input('number', 'min', { min: '0', step: 'any' })));
            grid.appendChild(varField('Up to (empty: no limit)', input('number', 'max', { min: '0', step: 'any' })));
            grid.appendChild(varField('Message contains', input('text', 'contains', { maxlength: '60' })));
            grid.appendChild(varField('Chance (%)', input('number', 'chance', { min: '1', max: '100', value: '100' })));
            grid.appendChild(varField('Text', input('text', 'message', { maxlength: '300' }), true));
            grid.appendChild(varField('Second line', input('text', 'detail', { maxlength: '300' }), true));
            grid.appendChild(varField('Image or video', select('media', 'sbo-media-options')));
            grid.appendChild(varField('Sound', select('sound', 'sbo-sound-options')));
            grid.appendChild(varField('Layout', select('layout', 'sbo-layout-options')));
            grid.appendChild(varField('Show for (ms)', input('number', 'durationMs', { min: '2000', max: '30000', step: '500' })));
            grid.appendChild(varField('Comes in', select('animation', 'sbo-anim-options')));
            grid.appendChild(varField('Leaves', select('exitAnimation', 'sbo-exit-options')));
            grid.appendChild(varField('Font', select('font', 'sbo-font-options')));
            fs.appendChild(grid);
            var tools = document.createElement('div');
            tools.className = 'sbo-var-tools';
            var rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'btn btn-secondary btn-sm';
            rm.setAttribute('data-remove-variation', '');
            tools.appendChild(rm);
            fs.appendChild(tools);
            box.appendChild(fs);
            bindRemove(box, fs);
            renumber(box);
            fs.querySelector('input').focus();
        });
    });

    // collect and save
    function setPath(obj, path, value) {
        var parts = path.split('.');
        var o = obj;
        for (var i = 0; i < parts.length - 1; i++) { if (!o[parts[i]] || typeof o[parts[i]] !== 'object') o[parts[i]] = {}; o = o[parts[i]]; }
        o[parts[parts.length - 1]] = value;
    }
    function collect() {
        var cfg = JSON.parse(JSON.stringify(D.config || {}));
        var multi = {};
        document.querySelectorAll('[data-cfg]').forEach(function (n) {
            var path = n.getAttribute('data-cfg');
            if (n.hasAttribute('data-multi')) { if (!multi[path]) multi[path] = []; if (n.checked) multi[path].push(n.value); return; }
            var v = n.type === 'checkbox' ? n.checked : n.type === 'number' ? (n.value === '' ? '' : Number(n.value)) : n.value;
            setPath(cfg, path, v);
        });
        Object.keys(multi).forEach(function (p) { setPath(cfg, p, multi[p]); });
        if (typeof window.sboExtraCollect === 'function') window.sboExtraCollect(cfg);   // the layout editor's boxes
        document.querySelectorAll('[data-variations]').forEach(function (box) {
            var list = [];
            Array.prototype.forEach.call(box.querySelectorAll('.sbo-var'), function (fs) {
                var v = {};
                Array.prototype.forEach.call(fs.querySelectorAll('[data-var]'), function (n) { v[n.getAttribute('data-var')] = n.type === 'number' ? (n.value === '' ? '' : Number(n.value)) : n.value; });
                list.push(v);
            });
            setPath(cfg, 'alerts.' + box.getAttribute('data-variations') + '.variations', list);
        });
        return cfg;
    }
    var form = document.getElementById('sbo-form');
    if (form) form.addEventListener('submit', function (e) {
        e.preventDefault();
        say('sbo-save-status', 'Saving…');
        call('PUT', api, { name: document.getElementById('sbo-name').value, config: collect() }).then(function (r) {
            if (!r.ok) { say('sbo-save-status', errorOf(r, 'Could not save.'), 'bad'); return; }
            say('sbo-save-status', 'Saved. Open overlays show it now.', 'ok');
            showGoal();
            document.querySelectorAll('[data-alert]').forEach(function (body) {
                var key = body.getAttribute('data-alert');
                var on = body.querySelector('[data-cfg="alerts.' + key + '.enabled"]');
                var n = body.querySelectorAll('.sbo-var').length;
                var st = document.querySelector('[data-state-for="' + key + '"]');
                if (st && on) st.textContent = (on.checked ? 'On' : 'Off') + (n ? ', ' + n + ' variation' + (n === 1 ? '' : 's') : '');
            });
        });
    });

    var del = document.getElementById('sbo-delete');
    if (del) del.addEventListener('click', async function () {
        if (!await CFDialog.ask('Delete ' + del.getAttribute('data-name') + '?', 'Delete the overlay', 'Its address stops working at once.')) return;
        call('DELETE', api).then(function (r) { if (r.ok) window.location.href = '/stream/bot/overlays'; else notice(errorOf(r, 'Could not delete it.')); });
    });
})();
