/*
 * Studio Web, Tip links (views/studio-web-tips.ejs): GET and PUT /stream/bot/api/tip-links (dashboard/routes/studio-web-tools.js).
 * Each link row: where it goes (a service), the address and an optional name. Links only: nothing here takes money.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('swt-form');
    if (!form || !S) return;
    var box = document.getElementById('swt-links');
    var services = [];
    var seq = 0;
    var MAX = 10;

    function row(link) {
        var n = ++seq;
        var r = S.el('div', 'cf-row sw-tiplink');
        var fields = S.el('div', 'sb-fields');
        var mk = function (label, control, wide) {
            var f = S.el('div', 'sb-field' + (wide ? ' is-wide' : ''));
            control.id = 'swt-' + n + '-' + control.getAttribute('data-k');
            var l = S.el('label', null, label); l.setAttribute('for', control.id);
            f.appendChild(l); f.appendChild(control);
            return f;
        };
        var sel = S.el('select'); sel.setAttribute('data-k', 'service');
        services.forEach(function (s) { var o = S.el('option', null, s.label); o.value = s.value; sel.appendChild(o); });
        sel.value = link.service || 'kofi';
        var url = S.el('input'); url.type = 'url'; url.maxLength = 300; url.setAttribute('data-k', 'url'); url.value = link.url || ''; url.spellcheck = false;
        var label = S.el('input'); label.type = 'text'; label.maxLength = 60; label.setAttribute('data-k', 'label'); label.value = link.label || '';
        var hint = function () { var s = services.find(function (x) { return x.value === sel.value; }); url.placeholder = s ? s.example : ''; label.placeholder = s ? s.label : ''; };
        sel.addEventListener('change', hint); hint();
        fields.appendChild(mk('Where it goes', sel));
        fields.appendChild(mk('Address', url, true));
        fields.appendChild(mk('Name on the page (optional)', label));
        r.appendChild(fields);
        var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
        rm.addEventListener('click', function () { r.parentNode.removeChild(r); if (!box.querySelector('.sw-tiplink')) empty(); });
        var c = S.el('div', 'cf-row-control'); c.appendChild(rm); r.appendChild(c);
        return r;
    }
    function empty() { S.state(box, 'No links yet.', 'Add your Ko-fi, Throne or tip page address.'); }
    function fill(d) {
        box.textContent = '';
        (d.links || []).forEach(function (l) { box.appendChild(row(l)); });
        if (!(d.links || []).length) empty();
        document.getElementById('swt-note').value = d.note || '';
        document.getElementById('swt-public').checked = !!d.public;
        document.getElementById('swt-url-row').hidden = !d.publicUrl;
        document.getElementById('swt-url').value = d.publicUrl || '';
        document.getElementById('swt-chat').value = d.chatLine || 'Add a link and save first.';
    }
    function collect(newKey) {
        var links = [];
        box.querySelectorAll('.sw-tiplink').forEach(function (r) {
            links.push({ service: r.querySelector('[data-k="service"]').value, url: r.querySelector('[data-k="url"]').value, label: r.querySelector('[data-k="label"]').value });
        });
        return { links: links, note: document.getElementById('swt-note').value, public: document.getElementById('swt-public').checked, newKey: !!newKey };
    }
    function save(newKey) {
        S.status('swt-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/tip-links', collect(newKey)).then(function (r) {
            if (!r.ok) { S.status('swt-status', S.errorOf(r, 'Could not save.'), 'bad'); return; }
            fill(r.data);
            S.status('swt-status', newKey ? 'Saved with a new address. The old one no longer works.' : 'Saved.', 'ok');
        });
    }
    S.call('GET', '/stream/bot/api/tip-links').then(function (r) {
        if (!r.ok) { S.state(box, 'Your tip links could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
        services = r.data.services || [];
        MAX = (r.data.limits && r.data.limits.links) || MAX;
        fill(r.data);
    });
    document.getElementById('swt-add').addEventListener('click', function () {
        if (!services.length) return;
        if (box.querySelectorAll('.sw-tiplink').length >= MAX) { S.notice('At most ' + MAX + ' links.'); return; }
        if (!box.querySelector('.sw-tiplink')) box.textContent = '';
        var r = row({});
        box.appendChild(r);
        r.querySelector('[data-k="url"]').focus();
    });
    document.getElementById('swt-newkey').addEventListener('click', async function () {
        if (await CFDialog.ask('Make a new address?', 'Make a new address', { text: 'The old one stops working at once.', keep: 'Keep this one', danger: true })) save(true);
    });
    form.addEventListener('submit', function (e) { e.preventDefault(); save(false); });
})();
