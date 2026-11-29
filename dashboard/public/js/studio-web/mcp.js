/*
 * Studio Web, AI tools on my PC (views/studio-web-mcp.ejs; Wave H, gap #61): reads GET /stream/bot/api/mcp and saves with
 * PUT /stream/bot/api/mcp (dashboard/routes/studio-web-mcp.js). Server text only via textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('mcp-form');
    if (!form || !S) return;
    var $ = function (id) { return document.getElementById(id); };
    var switches = {};

    function draw(d) {
        $('mcp-on').checked = !!d.settings.enabled;
        $('mcp-desc').textContent = d.settings.enabled ? 'On. Studio\'s tools can reach your channel, within the switches below.' : 'Off. Studio\'s tools cannot reach your channel.';
        var w = $('mcp-write');
        w.textContent = '';
        switches = {};
        var r = $('mcp-read');
        r.textContent = '';
        d.tools.forEach(function (t) {
            if (!t.write) { r.appendChild(S.el('li', null, t.label)); return; }
            var row = S.el('div', 'cf-row');
            var text = S.el('div', 'cf-row-text');
            var lab = S.el('label', 'cf-row-label', t.label);
            lab.htmlFor = 'mcp-w-' + t.name;
            text.appendChild(lab);
            row.appendChild(text);
            var ctl = S.el('div', 'cf-row-control');
            var i = document.createElement('input');
            i.type = 'checkbox'; i.className = 'cf-switch'; i.setAttribute('role', 'switch'); i.id = 'mcp-w-' + t.name;
            i.checked = d.settings.write[t.name] === true;
            switches[t.name] = i;
            ctl.appendChild(i);
            row.appendChild(ctl);
            w.appendChild(row);
        });
    }

    function load() {
        S.call('GET', '/stream/bot/api/mcp').then(function (r) {
            if (!r.ok) { $('mcp-desc').textContent = S.errorOf(r, 'Could not load. Try again.'); return; }
            draw(r.data);
        });
    }

    form.addEventListener('submit', function (e) {
        e.preventDefault();
        var write = {};
        Object.keys(switches).forEach(function (k) { write[k] = switches[k].checked; });
        $('mcp-save').disabled = true;
        S.call('PUT', '/stream/bot/api/mcp', { enabled: $('mcp-on').checked, write: write }).then(function (r) {
            $('mcp-save').disabled = false;
            if (!r.ok) { S.status('mcp-status', S.errorOf(r, 'Not saved. Try again.'), 'bad'); return; }
            S.status('mcp-status', 'Saved.', 'ok');
            load();
        });
    });
    load();
})();
