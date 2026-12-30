/*
 * cf-given-roles.js — says something next to a list of roles the bot gives by itself (auto roles, panels, live and verified roles, ...).
 *
 * Markup: <select data-gives="some"> or data-gives="everybody" (everybody can get it without anybody deciding: new, verified, flagged and
 * muted members). When a chosen role needs a word, a line appears under the list:
 *   - a newly chosen role this person could not give in Discord: the sentence saving would answer with
 *   - one that is set already: that somebody with more rights chose it, and that it may stay
 *   - a role with staff permissions: what everybody who gets it can do. With data-kept-out="quarantine" (mute, avatars, names, spammers) it
 *     is a role for members who are kept out, which the bot does not give then: that is said instead.
 * The words come from GET /api/guilds/:id/given-roles, which asks what saving asks (core/reward-roles.js). Without an answer the page works
 * as before; the save decides. Lists a script fills later, also in dialogs, are found when they are used.
 */
(function () {
    'use strict';
    var notes = null;              // the promise of the answer
    var was = new WeakMap();       // list -> the role ids that were chosen before anybody touched it
    var touched = new WeakSet();

    function guildId() {
        var m = /\/manage\/(\d{15,25})/.exec(location.pathname);
        return m ? m[1] : null;
    }
    function load() {
        if (!notes) {
            notes = fetch('/api/guilds/' + guildId() + '/given-roles', { credentials: 'include', headers: { Accept: 'application/json' } })
                .then(function (r) { return r.ok ? r.json() : null; })
                .catch(function () { return null; });
        }
        return notes;
    }
    function options(select) { return Array.prototype.slice.call(select.querySelectorAll('option')); }
    function chosen(select) { return options(select).filter(function (o) { return o.selected && /^\d{15,25}$/.test(o.value); }); }
    function remember(select) {
        if (!touched.has(select)) was.set(select, chosen(select).map(function (o) { return o.value; }));
    }
    function sentences(select, answer) {
        var everybody = select.getAttribute('data-gives') === 'everybody';
        var keptOut = select.getAttribute('data-kept-out');
        var set = was.get(select) || [];
        var said = [];
        chosen(select).forEach(function (o) {
            var note = (answer.roles || {})[o.value] || {};
            var notTheirs = answer.mine || note.no;
            if (set.indexOf(o.value) !== -1) {
                if (notTheirs) said.push('"' + o.textContent.trim().replace(/^[@#]/, '') + '" was chosen by somebody with more rights. You can keep it or take it out.');
            } else if (notTheirs || (everybody && note.never)) { said.push(notTheirs || note.never); return; }
            if (note.power) said.push((keptOut && note.kept && note.kept[keptOut]) || note.power);
        });
        return said.filter(function (s, i) { return said.indexOf(s) === i; });
    }
    function noteOf(select) {
        return Array.prototype.filter.call(select.parentNode.children, function (c) { return c.classList.contains('cf-given-note'); })[0] || null;
    }
    function show(select, lines) {
        var box = noteOf(select);
        if (!box) {
            if (!lines.length) return;
            box = document.createElement('div');
            box.className = 'cf-notice is-warn cf-given-note';
            box.setAttribute('role', 'status');
            select.parentNode.appendChild(box);
        }
        box.hidden = !lines.length;
        box.textContent = lines.join(' ');
    }
    function look(select) {
        if (!guildId() || (!chosen(select).length && !noteOf(select))) return;
        load().then(function (answer) { if (answer) show(select, sentences(select, answer)); });
    }
    function listOf(target) { return target && target.closest ? target.closest('select[data-gives]') : null; }

    ['focusin', 'pointerdown'].forEach(function (what) {
        document.addEventListener(what, function (e) { var s = listOf(e.target); if (s) remember(s); });
    });
    document.addEventListener('change', function (e) {
        var s = listOf(e.target);
        if (!s) return;
        if (!was.has(s)) remember(s);   // a script has just filled it
        touched.add(s);
        look(s);
    });
    document.querySelectorAll('select[data-gives]').forEach(function (s) {
        if (options(s).length) { remember(s); look(s); }
    });
})();
