/*
 * Studio Web: Followers, following and follow-back (views/studio-web-following.ejs; API dashboard/routes/studio-web-following.js).
 * The Followers tab (gap #71) lists everyone who follows the streamer with the date and how long ("followed for").
 * Reads GET /stream/bot/api/following once (the server keeps the result for three minutes at most, in memory only), then
 * filters, sorts and pages in the browser. Text from Twitch is only ever written with textContent; links go to twitch.tv only.
 * The lists live in this page's memory and nowhere else (nothing is written to browser storage).
 */
(function () {
    'use strict';
    var SW = window.SW;
    var $ = function (id) { return document.getElementById(id); };
    var PAGE = 100;
    var LISTS = ['following', 'followers', 'followYouOnly', 'youFollowOnly', 'mutual'];
    var THEIRS = { followers: true, followYouOnly: true };   // lists of people who follow the streamer: their date, no live column
    var EMPTY = {
        following: ['You do not follow any channels on Twitch.', ''],
        followers: ['Nobody follows you on Twitch yet.', ''],
        followYouOnly: ['Nobody to follow back.', 'Everyone who follows you is a channel you follow too.'],
        youFollowOnly: ['Every channel you follow follows you back.', ''],
        mutual: ['No mutual follows yet.', 'A channel shows here when you follow each other.'],
    };
    var data = null;
    var cur = 'following';
    var shown = PAGE;
    var LOGIN = /^[a-z0-9_]{1,25}$/i;

    function dateOf(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }
    function ago(iso) {
        var t = Date.parse(iso || '');
        if (!isFinite(t)) return '';
        var days = Math.floor((Date.now() - t) / 86400000);
        if (days < 1) return 'today';
        if (days < 31) return days + (days === 1 ? ' day' : ' days');
        var months = Math.floor(days / 30.44);
        if (months < 12) return months + (months === 1 ? ' month' : ' months');
        var y = Math.floor(months / 12), m = months % 12;
        return y + (y === 1 ? ' year' : ' years') + (m ? ' ' + m + (m === 1 ? ' month' : ' months') : '');
    }
    function liveMap() {
        var m = {};
        (data && data.following.channels || []).forEach(function (c) { if (c.live) m[c.id] = c.live; });
        return m;
    }
    function rowsOf(list) {
        if (!data) return [];
        if (list === 'following') return data.following.channels || [];
        var fb = data.followBack;
        return fb && fb.ok ? (fb.lists[list] || []) : [];
    }

    function showReconnect(title, text, href) {
        $('swf-reconnect-title').textContent = title;
        $('swf-reconnect-text').textContent = text || '';
        var a = $('swf-reconnect-link');
        // Same-origin paths only.
        a.setAttribute('href', /^\/[a-z0-9/_?=&.-]*$/i.test(href || '') ? href : '/stream/bot/connections');
        a.textContent = /connections/.test(href || '') ? 'Open Connections' : 'Reconnect Twitch';
        $('swf-reconnect').hidden = false;
    }

    function cellLink(c) {
        var td = SW.el('td');
        var name = c.name || c.login;
        if (LOGIN.test(c.login || '')) {
            var a = SW.el('a', null, name);
            a.href = 'https://www.twitch.tv/' + c.login.toLowerCase();
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            td.appendChild(a);
        } else td.appendChild(document.createTextNode(name));
        if (name && c.login && name.toLowerCase() !== c.login.toLowerCase()) td.appendChild(SW.el('span', 'sw-muted', ' ' + c.login));
        return td;
    }
    function cellDate(iso) {
        var td = SW.el('td');
        if (!iso) { td.textContent = '–'; return td; }
        td.appendChild(SW.el('span', null, dateOf(iso)));
        var a = ago(iso);
        if (a) td.appendChild(SW.el('span', 'sw-muted', ' · ' + a));
        td.title = new Date(iso).toLocaleString();
        return td;
    }
    function cellLive(live) {
        var td = SW.el('td');
        if (!live) return td;
        var p = SW.el('span', 'cf-pill is-ok', 'Live · ' + SW.num(live.viewers));
        if (live.game) p.title = live.game;
        td.appendChild(p);
        if (live.game) td.appendChild(SW.el('span', 'sw-muted', ' ' + live.game));
        return td;
    }

    function render() {
        LISTS.forEach(function (k) {
            var t = $('swf-tab-' + k);
            t.setAttribute('aria-selected', k === cur ? 'true' : 'false');
            t.tabIndex = k === cur ? 0 : -1;
        });
        $('swf-panel').setAttribute('aria-labelledby', 'swf-tab-' + cur);
        $('swf-csv').href = '/stream/bot/api/following.csv?list=' + encodeURIComponent(cur);
        var tbody = $('swf-rows');
        var state = $('swf-state');
        var note = $('swf-note');
        tbody.textContent = '';
        state.textContent = '';
        note.hidden = true;
        $('swf-more').hidden = true;
        $('swf-h-date').textContent = THEIRS[cur] ? 'They followed' : 'You followed';
        $('swf-h-date2').hidden = cur !== 'mutual';
        if (!data) return;

        var fb = data.followBack;
        if (cur !== 'following' && !(fb && fb.ok)) {
            $('swf-wrap').hidden = true;
            $('swf-csv').hidden = true;
            SW.state(state, 'The follow-back check is not available.', fb && fb.message ? fb.message : '');
            if (fb && fb.reconnectHref) showReconnect('Twitch permission needed', fb.message, fb.reconnectHref);
            return;
        }
        $('swf-csv').hidden = false;
        if (cur !== 'following' && fb.partial) {
            note.textContent = 'Twitch returned ' + SW.num(fb.followersRead) + ' of your ' + SW.num(fb.followersTotal) + ' followers in the time allowed, so these lists may be incomplete.';
            note.hidden = false;
        } else if (cur === 'following' && data.following.truncated) {
            note.textContent = 'Showing the first ' + SW.num(data.following.count) + ' of ' + SW.num(data.following.total) + ' channels Twitch returned.';
            note.hidden = false;
        }

        var lives = liveMap();
        var q = $('swf-q').value.trim().toLowerCase();
        var liveOnly = $('swf-live').checked && !THEIRS[cur];
        var sort = $('swf-sort').value;
        var rows = rowsOf(cur).filter(function (c) {
            if (q && String(c.login).toLowerCase().indexOf(q) === -1 && String(c.name).toLowerCase().indexOf(q) === -1) return false;
            if (liveOnly && !lives[c.id]) return false;
            return true;
        });
        rows = rows.slice().sort(function (a, b) {
            if (sort === 'name') return String(a.name || a.login).localeCompare(String(b.name || b.login), undefined, { sensitivity: 'base' });
            var d = (Date.parse(b.followedAt) || 0) - (Date.parse(a.followedAt) || 0);
            return sort === 'old' ? -d : d;
        });
        if (!rows.length) {
            $('swf-wrap').hidden = true;
            if (q || liveOnly) SW.state(state, 'Nothing matches.', 'Clear the search or the live filter to see the whole list.');
            else SW.state(state, EMPTY[cur][0], EMPTY[cur][1]);
            return;
        }
        $('swf-wrap').hidden = false;
        rows.slice(0, shown).forEach(function (c) {
            var tr = SW.el('tr');
            tr.appendChild(cellLink(c));
            tr.appendChild(cellDate(c.followedAt));
            if (cur === 'mutual') tr.appendChild(cellDate(c.theyFollowedAt));
            tr.appendChild(cellLive(THEIRS[cur] ? null : lives[c.id]));
            tbody.appendChild(tr);
        });
        if (rows.length > shown) {
            var more = $('swf-more');
            more.textContent = 'Show more (' + SW.num(rows.length - shown) + ' left)';
            more.hidden = false;
        }
    }

    function fill() {
        var f = data.following;
        var fb = data.followBack;
        $('swf-k-following').textContent = SW.num(f.total);
        $('swf-k-live').textContent = SW.num(f.liveCount);
        $('swf-k-followers').textContent = fb && fb.ok ? SW.num(fb.followersTotal) : '–';
        $('swf-k-mutual').textContent = fb && fb.ok ? SW.num(fb.counts.mutual) : '–';
        $('swf-kpis').hidden = false;
        $('swf-c-following').textContent = SW.num(f.total);
        ['followers', 'followYouOnly', 'youFollowOnly', 'mutual'].forEach(function (k) { $('swf-c-' + k).textContent = fb && fb.ok ? SW.num(fb.counts[k] != null ? fb.counts[k] : (fb.lists[k] || []).length) : ''; });
        var who = data.me && data.me.login ? data.me.login : 'your channel';
        var when = data.fetchedAt ? new Date(data.fetchedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
        $('swf-desc').textContent = 'Twitch account ' + who + ', read from Twitch at ' + when + '.';
        $('swf-refresh').hidden = false;
        if (fb && !fb.ok && fb.reconnectHref) showReconnect('The follow-back check needs one more Twitch permission', fb.message, fb.reconnectHref);
    }

    function load(refresh) {
        var btn = $('swf-refresh');
        btn.disabled = true;
        $('swf-desc').textContent = 'Loading from Twitch…';
        if (!data) SW.state($('swf-state'), 'Loading from Twitch…', 'A large list can take a few seconds.');
        SW.call('GET', '/stream/bot/api/following' + (refresh ? '?refresh=1' : '')).then(function (r) {
            btn.disabled = false;
            if (!r.ok) {
                var d = r.data || {};
                if (r.status === 401) { SW.state($('swf-state'), 'You are signed out.', 'Sign in again and reload this page.'); $('swf-desc').textContent = ''; return; }
                if (d.reconnectHref) {
                    showReconnect(d.error === 'missing_scope' ? 'Twitch permission needed' : 'Twitch is not connected', d.message, d.reconnectHref);
                    SW.state($('swf-state'), 'Nothing to show yet.', d.message || '');
                } else SW.state($('swf-state'), 'Twitch did not answer.', SW.errorOf(r, 'Try again in a minute.'));
                $('swf-desc').textContent = '';
                $('swf-refresh').hidden = r.status === 409;
                return;
            }
            $('swf-reconnect').hidden = true;
            data = r.data;
            shown = PAGE;
            fill();
            render();
        });
    }

    $('swf-tabs').addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-list]');
        if (!b) return;
        cur = b.getAttribute('data-list');
        shown = PAGE;
        render();
    });
    $('swf-tabs').addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        var i = LISTS.indexOf(cur) + (e.key === 'ArrowRight' ? 1 : -1);
        cur = LISTS[(i + LISTS.length) % LISTS.length];
        shown = PAGE;
        render();
        $('swf-tab-' + cur).focus();
        e.preventDefault();
    });
    $('swf-q').addEventListener('input', function () { shown = PAGE; render(); });
    $('swf-sort').addEventListener('change', function () { shown = PAGE; render(); });
    $('swf-live').addEventListener('change', function () { shown = PAGE; render(); });
    $('swf-more').addEventListener('click', function () { shown += PAGE; render(); });
    $('swf-refresh').addEventListener('click', function () { load(true); });
    load(false);
})();
