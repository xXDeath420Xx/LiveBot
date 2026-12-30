/*
 * The card pack picker of "Host a game" (/cah). The page brings the first few packs; the whole list (about 4,000) is fetched
 * from /cah/packs.json when the Card packs tab is opened or the filter is used. What is ticked is kept here, not in the page's
 * rows, because at most SHOW rows are drawn at a time.
 */
(function () {
    'use strict';
    var SHOW = 200;
    var picker = document.getElementById('deck-picker');
    var filter = document.getElementById('deck-filter');
    var note = document.getElementById('deck-note');
    if (!picker) return;
    var packs = JSON.parse(document.getElementById('cah-first-packs').textContent);   // [id, name, code, nsfw, white, black, ticked]
    var total = Number(picker.getAttribute('data-total')) || packs.length;
    var chosen = new Map();        // pack id -> share code ('' for a listed pack)
    var whole = packs.length >= total;
    var loading = null;
    packs.forEach(function (p) { if (p[6]) chosen.set(p[0], ''); });

    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
    function matching() {
        var q = filter ? filter.value.toLowerCase().trim() : '';
        return q ? packs.filter(function (p) { return p[1].toLowerCase().indexOf(q) >= 0 || p[2].toLowerCase().indexOf(q) >= 0; }) : packs;
    }
    function row(p) {
        var r = el('div', 'deck-row'); var label = el('label'); var cb = el('input');
        cb.type = 'checkbox'; cb.name = 'deckCheck'; cb.value = String(p[0]); cb.id = 'deck-' + p[0]; cb.checked = chosen.has(p[0]);
        label.append(cb, el('span', 'deck-name', p[1])); r.append(label);
        if (p[2]) r.append(el('span', 'deck-code', p[2]));
        r.append(el('span', 'deck-stats', p[4] + 'w/' + p[5] + 'b'));
        if (p[3]) r.append(el('span', 'pill pill-red', 'NSFW'));
        return r;
    }
    function count() { var n = document.getElementById('deck-count-label'); if (n) n.textContent = chosen.size ? '(' + chosen.size + ')' : ''; }
    function draw() {
        var hits = matching();
        var empty = null;
        if (!hits.length) empty = el('div', 'deck-empty', loading ? 'Loading packs…' : packs.length ? 'No pack has that name or code.' : 'No card packs loaded.');
        picker.replaceChildren.apply(picker, empty ? [empty] : hits.slice(0, SHOW).map(row));
        if (note) note.textContent = !whole ? (loading ? 'Loading all ' + total.toLocaleString() + ' packs…' : '') : hits.length > SHOW ? 'Showing ' + SHOW + ' of ' + hits.length.toLocaleString() + '. Type a name to narrow it down.' : '';
        count();
    }
    /** The whole list, once. What was ticked or added meanwhile stays. */
    function load() {
        if (whole || loading) return loading || Promise.resolve();
        loading = fetch('/cah/packs.json', { headers: { accept: 'application/json' } }).then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.json(); }).then(function (d) {
            var have = new Set(packs.map(function (p) { return p[0]; }));
            packs = packs.concat(d.packs.filter(function (p) { return !have.has(p[0]); }));
            whole = true; loading = null; draw();
        }).catch(function () {
            loading = null; draw();
            if (note) note.textContent = 'The full list could not be loaded. Open this tab again to retry.';
        });
        draw();
        return loading;
    }

    picker.addEventListener('change', function (e) {
        if (!e.target || e.target.name !== 'deckCheck') return;
        var id = Number(e.target.value);
        if (e.target.checked) { if (!chosen.has(id)) chosen.set(id, ''); } else chosen.delete(id);
        count();
    });
    if (filter) filter.addEventListener('input', function () { load(); draw(); });

    window.cahPacks = {
        load: load,
        /** true: tick everything that matches the filter; false: untick it; 'sfw': tick the safe ones and untick the rest. */
        select: function (mode) {
            return Promise.resolve(load()).then(function () {
                matching().forEach(function (p) {
                    if (mode === true || (mode === 'sfw' && !p[3])) { if (!chosen.has(p[0])) chosen.set(p[0], ''); } else chosen.delete(p[0]);
                });
                draw();
            });
        },
        /** A friend's private pack, found by its share code: first in the list and ticked. */
        add: function (d, code) {
            var id = Number(d.id);
            if (!packs.some(function (p) { return p[0] === id; })) packs.unshift([id, String(d.name || ''), String(d.share_code || ''), 0, Number(d.white_count) || 0, Number(d.black_count) || 0, 0]);
            chosen.set(id, String(d.share_code || code).toUpperCase());
            if (filter) filter.value = '';
            draw();
        },
        ids: function () { return Array.from(chosen.keys()); },
        codes: function () { return Array.from(chosen.values()).filter(Boolean); },
    };
    draw();
})();
