/*
 * Studio Web, Channel and schedule (views/studio-web-channel.ejs; wave A): tags, the Twitch schedule, automatic ads, first-wave
 * VIPs and new posts in chat, through /stream/bot/api/basics/* (dashboard/routes/studio-web-basics.js). The category box reuses
 * the title editor's search (/stream/bot/api/channel/categories). Server text is only written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('swh-tags-form')) return;
    var zone = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
    var editing = null;
    var cats = {};

    function grantBox(id, list) {
        var box = document.getElementById(id);
        var text = document.getElementById(id + '-text');
        var bad = list.filter(function (x) { return x && x.g && !x.g.ok; });
        box.hidden = !bad.length;
        text.textContent = '';
        bad.forEach(function (x) { text.appendChild(S.el('p', null, x.what + ': ' + (x.g.message || 'your Twitch grant does not allow it.'))); });
        if (bad.length) { var a = S.el('a', null, 'Open Connections to reconnect Twitch'); a.href = bad[0].g.reconnectHref || '/stream/bot/connections'; var p = S.el('p'); p.appendChild(a); text.appendChild(p); }
    }
    function local(iso) {
        if (!iso) return '';
        var d = new Date(iso); if (isNaN(d)) return '';
        var pad = function (n) { return (n < 10 ? '0' : '') + n; };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }
    function iso(localValue) { var d = new Date(localValue); return isNaN(d) ? '' : d.toISOString(); }

    // ── tags and schedule ──
    function drawSegments(sch) {
        var box = document.getElementById('swh-segments');
        box.textContent = '';
        var list = (sch && sch.segments) || [];
        if (!list.length) { S.state(box, 'Nothing on your schedule yet.', 'Add a stream below.'); return; }
        list.forEach(function (s) {
            var r = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', S.when(s.startTime) + (s.recurring ? ', every week' : '') + (s.canceledUntil ? ' (cancelled)' : '')));
            t.appendChild(S.el('p', 'cf-row-desc', [s.title || 'No title', s.category ? s.category.name : null].filter(Boolean).join(' · ')));
            r.appendChild(t);
            var c = S.el('div', 'cf-row-control');
            var ed = S.el('button', 'btn btn-secondary btn-sm', 'Edit'); ed.type = 'button';
            ed.addEventListener('click', function () { startEdit(s); });
            var cancel = S.el('button', 'btn btn-secondary btn-sm', s.recurring ? 'Cancel the next one' : 'Cancel'); cancel.type = 'button';
            cancel.addEventListener('click', function () { change('PATCH', s.id, { canceled: true }); });
            var del = S.el('button', 'btn btn-secondary btn-sm', s.recurring ? 'Remove every week' : 'Remove'); del.type = 'button';
            del.addEventListener('click', async function () { if (await CFDialog.ask('Remove this from your Twitch schedule?', 'Remove it')) change('DELETE', s.id); });
            c.appendChild(ed); if (!s.canceledUntil) c.appendChild(cancel); c.appendChild(del);
            r.appendChild(c);
            box.appendChild(r);
        });
    }
    function startEdit(s) {
        editing = s;
        document.getElementById('swh-seg-head').textContent = 'Change this stream';
        document.getElementById('swh-seg-start').value = local(s.startTime);
        document.getElementById('swh-seg-title').value = s.title || '';
        document.getElementById('swh-seg-cat').value = s.category ? s.category.name : '';
        if (s.category) cats[s.category.name.toLowerCase()] = s.category.id;
        var mins = s.endTime ? Math.round((new Date(s.endTime) - new Date(s.startTime)) / 60000) : 180;
        document.getElementById('swh-seg-len').value = mins || 180;
        document.getElementById('swh-seg-repeat').value = s.recurring ? 'true' : 'false';
        document.getElementById('swh-seg-repeat').disabled = true;
        document.getElementById('swh-seg-save').textContent = 'Save';
        document.getElementById('swh-seg-cancel').hidden = false;
        document.getElementById('swh-seg-start').focus();
    }
    function stopEdit() {
        editing = null;
        document.getElementById('swh-seg-form').reset();
        document.getElementById('swh-seg-zone').value = zone;
        document.getElementById('swh-seg-head').textContent = 'Add a stream';
        document.getElementById('swh-seg-repeat').disabled = false;
        document.getElementById('swh-seg-save').textContent = 'Add to the schedule';
        document.getElementById('swh-seg-cancel').hidden = true;
    }
    function change(method, id, body) {
        S.status('swh-seg-status', 'Saving…');
        S.call(method, '/stream/bot/api/basics/schedule/' + encodeURIComponent(id), body).then(function (r) {
            S.status('swh-seg-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) loadChannel();
        });
    }
    function loadChannel() {
        S.call('GET', '/stream/bot/api/basics/channel').then(function (r) {
            if (!r.ok) { S.state(document.getElementById('swh-segments'), 'Your channel could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            var d = r.data;
            if (!d.twitch) { document.getElementById('swh-none').hidden = false; document.getElementById('swh-tags-form').hidden = true; S.state(document.getElementById('swh-segments'), d.message || 'No Twitch channel linked.'); return; }
            if (d.tags) document.getElementById('swh-tags').value = d.tags.join(' ');
            if (d.tagsError) S.status('swh-tags-status', d.tagsError, 'bad');
            grantBox('swh-tags-grant', [{ what: 'Tags', g: d.grants['channel:manage:broadcast'] }]);
            grantBox('swh-sch-grant', [{ what: 'Changing the schedule', g: d.grants['channel:manage:schedule'] }, { what: 'The "Whisper a viewer" step in automations', g: d.grants['user:manage:whispers'] }]);
            if (d.scheduleError) S.state(document.getElementById('swh-segments'), 'Your schedule could not be read.', d.scheduleError);
            else drawSegments(d.schedule);
            var v = d.schedule && d.schedule.vacation;
            document.getElementById('swh-brk-now').textContent = v ? 'On a break from ' + S.when(v.start) + ' until ' + S.when(v.end) + '.' : 'Hides the streams on your schedule while you are away.';
            if (v) { document.getElementById('swh-brk-start').value = local(v.start); document.getElementById('swh-brk-end').value = local(v.end); }
        });
    }
    document.getElementById('swh-seg-zone').value = zone;
    document.getElementById('swh-tags-form').addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('swh-tags-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/tags', { tags: document.getElementById('swh-tags').value }).then(function (r) {
            S.status('swh-tags-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) document.getElementById('swh-tags').value = r.data.tags.join(' ');
        });
    });
    var catTimer = null;
    document.getElementById('swh-seg-cat').addEventListener('input', function (e) {
        clearTimeout(catTimer);
        var q = e.target.value.trim();
        if (q.length < 2) return;
        catTimer = setTimeout(function () {
            S.call('GET', '/stream/bot/api/channel/categories?platform=twitch&q=' + encodeURIComponent(q)).then(function (r) {
                if (!r.ok) return;
                var dl = document.getElementById('swh-cat-list'); dl.textContent = '';
                (r.data.categories || []).forEach(function (c) { cats[c.name.toLowerCase()] = c.id; var o = S.el('option'); o.value = c.name; dl.appendChild(o); });
            });
        }, 250);
    });
    document.getElementById('swh-seg-cancel').addEventListener('click', stopEdit);
    document.getElementById('swh-seg-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var catName = document.getElementById('swh-seg-cat').value.trim();
        var catId = catName ? cats[catName.toLowerCase()] : '';
        if (catName && !catId) { S.status('swh-seg-status', 'Pick the category from the list as you type.', 'bad'); return; }
        var body = { startTime: iso(document.getElementById('swh-seg-start').value), timezone: document.getElementById('swh-seg-zone').value.trim() || zone,
            durationMin: document.getElementById('swh-seg-len').value, title: document.getElementById('swh-seg-title').value, categoryId: catId || undefined };
        if (!editing) body.recurring = document.getElementById('swh-seg-repeat').value === 'true';
        else if (editing.recurring) delete body.startTime;   // Twitch moves only one-off streams; a weekly one keeps its time
        S.status('swh-seg-status', 'Saving…');
        S.call(editing ? 'PATCH' : 'POST', '/stream/bot/api/basics/schedule' + (editing ? '/' + encodeURIComponent(editing.id) : ''), body).then(function (r) {
            S.status('swh-seg-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) { stopEdit(); loadChannel(); }
        });
    });
    function brk(on) {
        S.status('swh-brk-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/schedule-break', { on: on, start: iso(document.getElementById('swh-brk-start').value), end: iso(document.getElementById('swh-brk-end').value), timezone: zone }).then(function (r) {
            S.status('swh-brk-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) loadChannel();
        });
    }
    document.getElementById('swh-brk-form').addEventListener('submit', function (e) { e.preventDefault(); brk(true); });
    document.getElementById('swh-brk-off').addEventListener('click', function () { brk(false); });

    // ── automatic ads ──
    function fillAds(d) {
        var sel = document.getElementById('swh-ads-len');
        if (!sel.options.length) (d.lengths || [30, 60, 90, 120, 150, 180]).forEach(function (n) { var o = S.el('option', null, n + ' seconds'); o.value = n; sel.appendChild(o); });
        document.getElementById('swh-ads-on').checked = !!d.enabled;
        document.getElementById('swh-ads-every').value = d.everyMin;
        sel.value = String(d.length);
        document.getElementById('swh-ads-start').value = d.startAfterMin;
        document.getElementById('swh-ads-warn').checked = d.warn !== false;
        document.getElementById('swh-ads-text').value = d.warnText || '';
        document.getElementById('swh-ads-hype').checked = d.pauseForHype !== false;
        document.getElementById('swh-ads-snooze').checked = !!d.snoozeForHype;
        document.getElementById('swh-ads-state').textContent = d.status ? 'Last check ' + S.when(d.status.at) + ': ' + d.status.reason + (d.status.lastRunAt ? '. Last break started ' + S.when(d.status.lastRunAt) + '.' : '.') : '';
    }
    S.call('GET', '/stream/bot/api/basics/ads').then(function (r) {
        if (!r.ok) { S.status('swh-ads-status', S.errorOf(r, 'Could not be loaded.'), 'bad'); return; }
        fillAds(r.data);
        var g = r.data.grants || {};
        grantBox('swh-ads-grant', [{ what: 'Reading your ad schedule', g: g['channel:read:ads'] }, { what: 'Starting ad breaks', g: g['channel:edit:commercial'] }, { what: 'Snoozing a break', g: g['channel:manage:ads'] }]);
    });
    document.getElementById('swh-ads-form').addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('swh-ads-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/ads', {
            enabled: document.getElementById('swh-ads-on').checked, everyMin: document.getElementById('swh-ads-every').value, length: Number(document.getElementById('swh-ads-len').value),
            startAfterMin: document.getElementById('swh-ads-start').value, warn: document.getElementById('swh-ads-warn').checked, warnText: document.getElementById('swh-ads-text').value,
            pauseForHype: document.getElementById('swh-ads-hype').checked, snoozeForHype: document.getElementById('swh-ads-snooze').checked,
        }).then(function (r) { S.status('swh-ads-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); });
    });

    // ── first-wave VIPs ──
    S.call('GET', '/stream/bot/api/basics/first-wave').then(function (r) {
        if (!r.ok) { S.status('swh-vip-status', S.errorOf(r, 'Could not be loaded.'), 'bad'); return; }
        var d = r.data;
        document.getElementById('swh-vip-on').checked = !!d.enabled;
        document.getElementById('swh-vip-count').value = d.count;
        document.getElementById('swh-vip-msg').value = d.message || '';
        document.getElementById('swh-vip-now').textContent = d.added && d.added.length ? 'VIP this stream: ' + d.added.map(function (a) { return a.name; }).join(', ') + '.' : '';
        grantBox('swh-vip-grant', [{ what: 'Adding and removing VIPs', g: d.vipGrant }]);
    });
    document.getElementById('swh-vip-form').addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('swh-vip-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/first-wave', { enabled: document.getElementById('swh-vip-on').checked, count: document.getElementById('swh-vip-count').value, message: document.getElementById('swh-vip-msg').value })
            .then(function (r) { S.status('swh-vip-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); });
    });

    // ── new posts in chat ──
    var kinds = {};
    var socList = document.getElementById('swh-soc-list');
    var seq = 0;
    function socRow(x) {
        var n = ++seq;
        var r = S.el('div', 'cf-row swb-soc');
        var fields = S.el('div', 'sb-fields');
        var k = S.el('select'); k.setAttribute('data-k', 'kind'); k.id = 'swh-soc-' + n + '-kind';
        Object.keys(kinds).forEach(function (key) { var o = S.el('option', null, kinds[key]); o.value = key; k.appendChild(o); });
        k.value = x.kind || 'bluesky';
        var h = S.el('input'); h.type = 'text'; h.maxLength = 100; h.setAttribute('data-k', 'handle'); h.id = 'swh-soc-' + n + '-handle'; h.value = x.handle || ''; h.spellcheck = false;
        h.placeholder = 'name.bsky.social, X name, or YouTube channel id';
        [['Where', k], ['Account', h]].forEach(function (p) { var f = S.el('div', 'sb-field'); var l = S.el('label', null, p[0]); l.setAttribute('for', p[1].id); f.appendChild(l); f.appendChild(p[1]); fields.appendChild(f); });
        r.appendChild(fields);
        var c = S.el('div', 'cf-row-control'); var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
        rm.addEventListener('click', function () { r.parentNode.removeChild(r); }); c.appendChild(rm); r.appendChild(c);
        return r;
    }
    function fillSoc(d) {
        document.getElementById('swh-soc-on').checked = !!d.enabled;
        document.getElementById('swh-soc-live').checked = d.onlyLive !== false;
        document.getElementById('swh-soc-where').value = d.platforms || 'all';
        document.getElementById('swh-soc-tpl').value = d.template || '';
        socList.textContent = '';
        (d.sources || []).forEach(function (x) { socList.appendChild(socRow(x)); });
    }
    S.call('GET', '/stream/bot/api/basics/social').then(function (r) {
        if (!r.ok) { S.status('swh-soc-status', S.errorOf(r, 'Could not be loaded.'), 'bad'); return; }
        kinds = r.data.kinds || {};
        fillSoc(r.data);
    });
    document.getElementById('swh-soc-add').addEventListener('click', function () { var r = socRow({}); socList.appendChild(r); r.querySelector('[data-k="handle"]').focus(); });
    document.getElementById('swh-soc-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var sources = [];
        socList.querySelectorAll('.swb-soc').forEach(function (r) { sources.push({ kind: r.querySelector('[data-k="kind"]').value, handle: r.querySelector('[data-k="handle"]').value }); });
        S.status('swh-soc-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/social', { enabled: document.getElementById('swh-soc-on').checked, onlyLive: document.getElementById('swh-soc-live').checked,
            platforms: document.getElementById('swh-soc-where').value, template: document.getElementById('swh-soc-tpl').value, sources: sources })
            .then(function (r) { S.status('swh-soc-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); if (r.ok) fillSoc(r.data); });
    });

    loadChannel();
})();
