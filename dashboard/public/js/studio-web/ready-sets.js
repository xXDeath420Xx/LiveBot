/*
 * Ready-made sets (views/partials/stream-ready-sets.ejs): GET /stream/bot/api/packs/ready lists them with what is inside, and adding one is a
 * POST to the same address. Needs window.SW (common.js). Text from the server is only written with textContent. CSRF: /js/csrf.js.
 */
(function () {
    'use strict';
    var SW = window.SW;
    var list = document.getElementById('swr-list');
    if (!SW || !list) return;
    var API = '/stream/bot/api/packs/ready';
    var WHERE = { automation: ['automation', '/stream/bot/automations', 'Automations'], overlay: ['overlay', '/stream/bot/overlays', 'Overlays'] };

    function row(name, lines, sub) {
        var r = SW.el('div', 'cf-row' + (sub ? ' cf-row--stack cf-row--sub' : ''));
        var t = SW.el('div', 'cf-row-text');
        t.appendChild(SW.el('p', 'cf-row-label', name));
        lines.filter(Boolean).forEach(function (l) { t.appendChild(SW.el('p', 'cf-row-desc', l)); });
        r.appendChild(t);
        return r;
    }

    /** What was added and where it is now; what was left out and why. */
    function report(box, results) {
        box.textContent = '';
        Object.keys(WHERE).forEach(function (kind) {
            var n = results.filter(function (x) { return x.kind === kind && x.result !== 'skipped'; }).length;
            if (!n) return;
            var p = SW.el('p', 'cf-row-desc', 'Added ' + n + ' ' + WHERE[kind][0] + (n === 1 ? '' : 's') + (kind === 'automation' ? ', switched off. Turn on what you want under ' : '. Get the address for OBS under '));
            var a = SW.el('a', null, WHERE[kind][2]);
            a.href = WHERE[kind][1];
            p.appendChild(a);
            p.appendChild(document.createTextNode('.'));
            box.appendChild(p);
        });
        results.forEach(function (x) { if (x.result === 'skipped') box.appendChild(SW.el('p', 'cf-row-desc', x.name + ': ' + x.detail + '.')); });
    }

    function draw(set) {
        var head = row(set.name, [set.description]);
        var look = SW.el('button', 'btn btn-secondary btn-sm', 'Look inside');
        look.type = 'button';
        look.setAttribute('aria-expanded', 'false');
        look.setAttribute('aria-controls', 'swr-in-' + set.key);
        look.setAttribute('aria-label', 'Look inside: ' + set.name);
        var side = SW.el('div', 'cf-row-control');
        side.appendChild(look);
        head.appendChild(side);
        list.appendChild(head);

        var inside = SW.el('div', 'swr-inside');
        inside.id = 'swr-in-' + set.key;
        inside.hidden = true;
        set.items.forEach(function (it) { inside.appendChild(row(it.name, [it.when ? 'When: ' + it.when : null].concat(it.does || [], it.note), true)); });
        var picker = set.discord ? SW.discordPicker('swr-' + set.key) : null;
        if (picker) picker.rows.forEach(function (r) { r.classList.add('cf-row--sub'); inside.appendChild(r); });
        var foot = SW.el('div', 'cf-section-foot');
        var status = SW.el('span', 'cf-status-line');
        status.id = 'swr-st-' + set.key;
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        var add = SW.el('button', 'btn btn-primary btn-sm', 'Add, switched off');
        add.type = 'button';
        add.setAttribute('aria-label', 'Add, switched off: ' + set.name);
        foot.appendChild(status);
        foot.appendChild(add);
        inside.appendChild(foot);
        list.appendChild(inside);

        look.addEventListener('click', function () {
            inside.hidden = !inside.hidden;
            look.setAttribute('aria-expanded', String(!inside.hidden));
            look.textContent = inside.hidden ? 'Look inside' : 'Close';
            if (!inside.hidden && picker) picker.load();
        });
        add.addEventListener('click', function () {
            add.disabled = true;
            SW.status(status.id, 'Adding…');
            SW.call('POST', API, { key: set.key, discord: picker ? picker.value() : null }).then(function (r) {
                add.disabled = false;
                if (!r.ok) { SW.status(status.id, SW.errorOf(r, 'It could not be added. Try again.'), 'bad'); return; }
                SW.status(status.id, '');
                var done = SW.el('div', 'cf-row cf-row--stack cf-row--sub');
                done.setAttribute('role', 'status');
                report(done, r.data.results || []);
                inside.replaceChild(done, foot);
            });
        });
    }

    function load() {
        document.getElementById('swr').hidden = false;
        SW.call('GET', API).then(function (r) {
            if (!r.ok) { SW.state(list, 'The ready-made sets could not be loaded.', SW.errorOf(r, 'Try again in a minute.')); return; }
            list.textContent = '';
            r.data.sets.forEach(draw);
        });
    }
    if (list.hasAttribute('data-later')) window.swReadySets = load;
    else load();
})();
