/*
 * Studio Web, Stream labels (views/studio-web-labels.ejs): GET /stream/bot/api/labels gives { values, titles, overlays, goals }.
 * Each label row shows its value now and, for the chosen Stream labels overlay, its browser source (?label=<key>) and plain
 * text (/text/<key>) addresses with Copy. New labels overlay uses POST /stream/bot/api/overlays (the existing endpoint).
 */
(function () {
    'use strict';
    var S = window.SW;
    var list = document.getElementById('swb-list');
    if (!list || !S) return;
    var pick = document.getElementById('swb-overlay');
    var data = null;

    function valueText(v) { return v ? v.name + (v.detail ? ' (' + v.detail + ')' : '') : 'Nothing yet'; }
    function field(id, label, value) {
        var f = S.el('div', 'sb-field is-wide');
        var l = S.el('label', null, label); l.setAttribute('for', id);
        var g = S.el('div', 'cf-input-group');
        var i = S.el('input'); i.type = 'password'; i.readOnly = true; i.id = id; i.value = value; i.setAttribute('aria-label', label);
        var b = S.el('button', 'btn btn-secondary btn-sm', 'Copy'); b.type = 'button'; b.setAttribute('data-copy', id); b.setAttribute('aria-label', 'Copy: ' + label);
        g.appendChild(i); g.appendChild(b);
        f.appendChild(l); f.appendChild(g);
        CFDialog.cover(i);   // the page says to keep it private
        return f;
    }
    function draw() {
        var ov = (data.overlays || [])[Number(pick.value) || 0] || null;
        document.getElementById('swb-new').hidden = !!(data.overlays || []).length;
        var edit = document.getElementById('swb-edit');
        edit.hidden = !ov;
        if (ov) { edit.href = '/stream/bot/overlays/' + encodeURIComponent(ov.id); edit.setAttribute('aria-label', 'Look and settings of ' + ov.name); }
        pick.hidden = (data.overlays || []).length < 2;
        S.status('swb-ov-desc', ov ? (ov.online ? ov.name + ' is open in OBS now. ' : ov.name + ' is not open in OBS. ') + 'Keep these addresses private: anyone with one can show your labels.'
            : 'You have no Stream labels overlay yet. Make one to get the addresses; the values below already count.');
        list.textContent = '';
        Object.keys(data.titles || {}).forEach(function (k) {
            var row = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', data.titles[k]));
            var v = data.values[k];
            var d = S.el('p', 'cf-row-desc' + (v ? '' : ' sw-muted'), valueText(v));
            if (k === 'goal_progress') d.textContent = v ? valueText(v) : 'Make a Goal overlay to show its progress here.';
            t.appendChild(d);
            row.appendChild(t);
            var c = S.el('div', 'cf-row-control sb-fields');
            if (ov && ov.url) {
                c.appendChild(field('swb-src-' + k, 'Browser source', ov.url + '?label=' + k));
                c.appendChild(field('swb-txt-' + k, 'Plain text', ov.url + '/text/' + k));
            }
            row.appendChild(c);
            list.appendChild(row);
        });
    }
    function load() {
        S.call('GET', '/stream/bot/api/labels').then(function (r) {
            if (!r.ok) { S.state(list, 'Your labels could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            data = r.data;
            pick.textContent = '';
            (data.overlays || []).forEach(function (o, i) { var opt = S.el('option', null, o.name); opt.value = String(i); pick.appendChild(opt); });
            draw();
        });
    }
    pick.addEventListener('change', draw);
    document.getElementById('swb-new').addEventListener('click', function () {
        var b = this;
        b.disabled = true;
        S.call('POST', '/stream/bot/api/overlays', { type: 'labels', name: 'Stream labels' }).then(function (r) {
            b.disabled = false;
            if (!r.ok) { S.notice(S.errorOf(r, 'Could not make it.')); return; }
            load();
        });
    });
    load();
})();
