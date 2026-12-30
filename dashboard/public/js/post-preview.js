/*
 * "Show me", "Post a test" and the line about the next post (partials/kit/_post-preview.ejs, core/post-previews).
 *
 *   GET  /api/guilds/:id/preview/:feature         the line, as soon as the row is on the screen
 *   POST /api/guilds/:id/preview/:feature         the message with the form as it stands, drawn by /js/cf-msgpreview.js; drawn again
 *                                                 when something in the form changes while it is open
 *   POST /api/guilds/:id/preview/:feature/test    posts it, marked as a test
 *
 * A page that adds rows later calls CFPostPreview.start(element). A dialog that is filled again and again sets data-pp-id and calls
 * CFPostPreview.show(row) or .reset(row); its row has `later`, so that it does not ask before there is an id.
 */
(function () {
    'use strict';
    if (window.CFPostPreview) return;   // several rows on a page

    var AGAIN_MS = 600;   // after the last key
    var part = function (row, name) { return row.querySelector('[data-pp="' + name + '"]'); };

    function formOf(row) {
        var selector = row.getAttribute('data-pp-form');
        return selector ? row.closest(selector) || document.querySelector(selector) : null;
    }

    function valueOf(control) {
        if (control.type === 'checkbox') return control.checked;
        if (control.multiple) return Array.prototype.map.call(control.selectedOptions, function (o) { return o.value; });
        return control.value;
    }

    /** What the form shows now, saved or not. */
    function values(row) {
        var out = {};
        var form = formOf(row);
        if (form && form.cfForm) Object.assign(out, form.cfForm());
        else if (form) {
            form.querySelectorAll('input, select, textarea').forEach(function (c) {
                var key = c.getAttribute('data-f') || c.getAttribute('data-key') || c.name.replace(/^.*\[(\w+)\]$/, '$1');   // "streamers[12][message]" is message
                if (!key || key === '_csrf' || c.type === 'file' || c.type === 'password' || (c.type === 'radio' && !c.checked)) return;
                out[key] = valueOf(c);
            });
        }
        var fields = JSON.parse(row.getAttribute('data-pp-fields') || '{}');
        Object.keys(fields).forEach(function (key) {
            var c = document.getElementById(fields[key]);
            if (c) out[key] = valueOf(c);
        });
        return out;
    }

    var urlOf = function (guildId, feature) { return '/api/guilds/' + encodeURIComponent(guildId) + '/preview/' + encodeURIComponent(feature); };
    function ask(row, method, path) {
        var id = row.getAttribute('data-pp-id');
        var url = urlOf(row.getAttribute('data-guild-id'), row.getAttribute('data-post-preview'));
        return method === 'GET' ? answer(url + (id ? '?id=' + encodeURIComponent(id) : '')) : answer(url + (path || ''), { form: values(row), id: id || undefined });
    }
    async function answer(url, body) {
        var res;
        try {
            res = await fetch(url, body ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { credentials: 'same-origin' });
        } catch (e) {
            throw new Error('Could not reach the dashboard. Check your connection and try again.');
        }
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.error || 'That did not work. Try again in a minute.');
        return data;
    }

    function say(row, text, tone) {
        var line = part(row, 'status');
        line.textContent = text;
        line.className = 'cf-status-line' + (tone ? ' is-' + tone : '');
    }
    function setLine(row, line) {
        var at = part(row, 'line');
        at.textContent = line.text;
        at.className = 'cf-pp-line' + (line.tone ? ' is-' + line.tone : '');
    }

    function draw(row, data) {
        var view = part(row, 'view');
        view.replaceChildren();
        if (data.note) {
            var note = view.appendChild(document.createElement('p'));
            note.className = 'cf-pp-note';
            note.textContent = data.note;
        }
        data.messages.forEach(function (m) {
            var frame = view.appendChild(document.createElement('div'));
            frame.className = 'cf-mp-frame';
            window.CFMsgPreview.render(frame, m, m.names);
        });
    }

    async function show(row) {
        var turn = row.ppTurn = (row.ppTurn || 0) + 1;   // an older answer must not replace a newer one
        say(row, 'Drawing', 'busy');
        try {
            var data = await ask(row, 'POST');
            if (turn !== row.ppTurn || part(row, 'view').hidden) return;
            setLine(row, data.line);
            draw(row, data);
            say(row, '');
        } catch (e) {
            if (turn === row.ppTurn) say(row, e.message, 'bad');
        }
    }

    function open(row, on) {
        part(row, 'view').hidden = !on;
        part(row, 'show').textContent = on ? 'Hide' : 'Show me';
        part(row, 'show').setAttribute('aria-expanded', String(on));
        if (on) return show(row);
        say(row, '');
    }

    async function test(row, button) {
        button.disabled = true;
        say(row, 'Sending', 'busy');
        try {
            var done = await ask(row, 'POST', '/test');
            say(row, done.text, 'ok');
            if (done.url) {
                var link = document.createElement('a');
                link.href = done.url; link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open it in Discord';
                part(row, 'status').append(' ', link);
            }
        } catch (e) { say(row, e.message, 'bad'); }
        button.disabled = false;
    }

    function line(row) {
        var turn = row.ppTurn = (row.ppTurn || 0) + 1;   // the row may belong to something else by then
        var put = function (it) { if (turn === row.ppTurn) setLine(row, it); };
        return ask(row, 'GET').then(function (data) { put(data.line); }, function (e) { put({ text: e.message, tone: 'warn' }); });
    }
    /** The row is on the screen for the first time. A dialog that fills its fields first has no id yet and calls show() or reset(). */
    function seen(row) {
        if (row.hasAttribute('data-pp-open')) return open(row, true);
        if (!row.hasAttribute('data-pp-later')) line(row);
    }
    var watcher = window.IntersectionObserver ? new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            watcher.unobserve(entry.target);
            seen(entry.target);
        });
    }) : null;

    function start(root) {
        (root || document).querySelectorAll('[data-post-preview]').forEach(function (row) {
            if (row.ppStarted) return;
            row.ppStarted = true;
            if (watcher) watcher.observe(row); else seen(row);
        });
    }

    document.addEventListener('click', function (event) {
        var button = event.target.closest && event.target.closest('[data-pp="show"], [data-pp="test"]');
        var row = button && button.closest('[data-post-preview]');
        if (!row) return;
        if (button.getAttribute('data-pp') === 'show') open(row, part(row, 'view').hidden);
        else test(row, button);
    });
    function changed(event) {
        document.querySelectorAll('[data-post-preview]').forEach(function (row) {
            if (part(row, 'view').hidden) return;
            var form = formOf(row);
            var fields = JSON.parse(row.getAttribute('data-pp-fields') || '{}');
            var mine = (form && form.contains(event.target)) || Object.keys(fields).some(function (k) { return fields[k] === event.target.id; });
            if (!mine) return;
            clearTimeout(row.ppTimer);
            row.ppTimer = setTimeout(function () { show(row); }, AGAIN_MS);
        });
    }
    document.addEventListener('input', changed);
    document.addEventListener('change', changed);

    window.CFPostPreview = {
        start: start,
        show: function (row) { return open(row, true); },
        /** The row belongs to something else now: closed again, with the line of that. */
        reset: function (row) { open(row, false); line(row); },
        /** A test with the saved settings, for a button in a list. */
        test: function (guildId, feature, id) { return answer(urlOf(guildId, feature) + '/test', { id: id }); }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { start(); });
    else start();
})();
