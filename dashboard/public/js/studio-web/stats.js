/*
 * Studio Web, Stream stats (views/studio-web-stats.ejs): GET /stream/bot/api/stats?range=&tz= (dashboard/routes/studio-web-tools.js).
 * The per-day chart is one series of bars in the accent colour (the section title and the metric picker name it, so it needs
 * no legend), drawn as SVG with the DOM: 2px gaps, rounded data ends on a baseline, a recessive axis, a tooltip on hover or
 * keyboard focus for every bar, and the same numbers as a table under it.
 */
(function () {
    'use strict';
    var S = window.SW;
    var chart = document.getElementById('sws-chart');
    if (!chart || !S) return;
    var SVGNS = 'http://www.w3.org/2000/svg';
    var tz = 'UTC';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { /* UTC */ }
    var range = 'stream';
    var data = null;

    function svg(tag, attrs) { var n = document.createElementNS(SVGNS, tag); Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); }); return n; }
    function tipsText(tips) { return (tips || []).length ? tips.map(function (t) { return S.money(t.total, t.currency); }).join(' + ') : '0'; }
    // YouTube's numbers are in no other one: they stand beside it (core/stream-bot/youtube/policy.js).
    function beside(node, text) { if (text) node.appendChild(S.el('span', 'sw-beside', 'YouTube ' + text)); return node; }
    function some(n) { return n ? S.num(n) : ''; }
    function valueOf(day, metric) { var p = metric.split('.'); return Number(p.length > 1 ? (day[p[0]] || {})[p[1]] : day[metric]) || 0; }
    function dayLabel(day, long) {
        var d = new Date(day + 'T12:00:00Z');
        return d.toLocaleDateString(undefined, long ? { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
    }
    function length(s) {
        var end = s.end ? new Date(s.end) : new Date();
        var m = Math.max(0, Math.round((end - new Date(s.start)) / 60000));
        return (m >= 60 ? Math.floor(m / 60) + ' h ' : '') + (m % 60) + ' min' + (s.end ? '' : ' (live)');
    }

    function drawChart() {
        var metric = document.getElementById('sws-metric').value, isMoney = /tips$/.test(metric);
        var days = (data && data.days) || [];
        chart.textContent = '';
        if (!days.length) return;
        var W = Math.max(320, Math.round(chart.clientWidth || 760)), H = 240, padL = 44, padB = 26, padT = 10;   // drawn at its real width, so the text stays 11px
        var max = Math.max.apply(null, days.map(function (d) { return valueOf(d, metric); }).concat([1]));
        var step = Math.pow(10, Math.floor(Math.log10(max)));
        var top = Math.ceil(max / step) * step;
        var root = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'sw-chart-svg', role: 'img', 'aria-label': document.getElementById('sws-metric').selectedOptions[0].textContent + ' per day' });
        [0, 0.5, 1].forEach(function (f) {
            var y = padT + (H - padT - padB) * (1 - f);
            root.appendChild(svg('line', { x1: padL, x2: W, y1: y, y2: y, class: f === 0 ? 'sw-axis' : 'sw-grid' }));
            var t = svg('text', { x: padL - 6, y: y + 4, class: 'sw-tick', 'text-anchor': 'end' });
            t.textContent = isMoney ? S.money(top * f, '') : S.num(top * f);
            root.appendChild(t);
        });
        var slot = (W - padL) / days.length;
        var bw = Math.max(2, slot - 2);   // 2px surface gap between bars
        var tip = document.getElementById('sws-tip') || S.el('div', 'sw-tooltip');
        tip.id = 'sws-tip'; tip.hidden = true; tip.setAttribute('role', 'status');
        days.forEach(function (d, i) {
            var v = valueOf(d, metric);
            var h = (H - padT - padB) * (v / top);
            var x = padL + i * slot + 1;
            var g = svg('g', { class: 'sw-bar', tabindex: '0', 'aria-label': dayLabel(d.day, true) + ': ' + (isMoney ? S.money(v, data.dayCurrency) : S.num(v)) });
            g.appendChild(svg('rect', { x: padL + i * slot, y: padT, width: slot, height: H - padT - padB, class: 'sw-hit' }));   // a hit target bigger than the bar
            if (h > 0) {
                var r = Math.min(4, bw / 2, h);
                var yTop = padT + (H - padT - padB) - h, yBase = padT + (H - padT - padB);
                g.appendChild(svg('path', { class: 'sw-bar-fill', d: 'M' + x + ',' + yBase + 'V' + (yTop + r) + 'Q' + x + ',' + yTop + ' ' + (x + r) + ',' + yTop + 'H' + (x + bw - r) + 'Q' + (x + bw) + ',' + yTop + ' ' + (x + bw) + ',' + (yTop + r) + 'V' + yBase + 'Z' }));
            }
            if (days.length <= 10 || i % Math.ceil(days.length / 8) === 0 || i === days.length - 1) {
                var lt = svg('text', { x: x + bw / 2, y: H - 8, class: 'sw-tick', 'text-anchor': 'middle' });
                lt.textContent = dayLabel(d.day);
                root.appendChild(lt);
            }
            var show = function () {
                tip.textContent = g.getAttribute('aria-label');
                tip.hidden = false;
                var box = chart.getBoundingClientRect(), b = g.getBoundingClientRect();
                tip.style.left = Math.max(0, Math.min(box.width - 160, b.left - box.left + b.width / 2 - 80)) + 'px';
                tip.style.top = '0px';
            };
            g.addEventListener('mouseenter', show); g.addEventListener('focus', show);
            g.addEventListener('mouseleave', function () { tip.hidden = true; }); g.addEventListener('blur', function () { tip.hidden = true; });
            root.appendChild(g);
        });
        chart.appendChild(root);
        chart.appendChild(tip);
    }

    // The range starts before a platform's data does (its link, or the history copied in from before it): say so, so a 0
    // is not read as "nothing happened". "Counted since 25 Oct 2026" or "Counted since 25 Oct 2026 on Twitch and 19 Nov 2026 on Kick".
    var PLATFORM = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };
    function dateOnly(at) { return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); }
    function countedNote(list) {
        var p = document.getElementById('sws-counted');
        if (!p) return;
        if (!list.length) { p.hidden = true; p.textContent = ''; return; }
        var parts = list.map(function (x) { return dateOnly(x.since) + (list.length > 1 ? ' on ' + (PLATFORM[x.platform] || x.platform) : ''); });
        var text = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0];
        p.textContent = 'Counted since ' + text + (list.length === 1 ? ' (' + (PLATFORM[list[0].platform] || list[0].platform) + ')' : '') + '.';
        p.hidden = false;
    }

    function rankList(id, rows, fmt) {
        var ol = document.getElementById(id);
        ol.textContent = '';
        if (!rows.length) { ol.appendChild(S.el('li', 'sw-muted', 'Nobody yet.')); return; }
        rows.forEach(function (r) { var li = S.el('li'); li.appendChild(S.el('span', null, r.name)); li.appendChild(S.el('span', 'sw-num', fmt(r))); ol.appendChild(li); });
    }

    function draw(d) {
        data = d;
        var c = d.counts || {}, y = d.youtube || {};
        document.querySelectorAll('[data-kpi]').forEach(function (n) {
            var k = n.getAttribute('data-kpi');
            n.textContent = k === 'tips' ? tipsText(d.tips) : S.num(c[k]);
            beside(n, k === 'followers' ? some(y.followers) : k === 'subs' ? some(y.members) : k === 'tips' && (y.tips || []).length ? tipsText(y.tips) : '');
        });
        document.getElementById('sws-youtube').hidden = !d.youtube;
        document.getElementById('sws-live').hidden = !d.live;
        document.getElementById('sws-truncated').hidden = !d.truncated;
        S.status('sws-since', d.since ? 'Since ' + S.when(d.since) : '');
        countedNote(d.countedSince || []);
        var daysBox = document.getElementById('sws-days-box');
        daysBox.hidden = !(d.days || []).length;
        document.getElementById('sws-tips-head').textContent = d.dayCurrency ? 'Tips (' + d.dayCurrency + ')' : 'Tips';
        var rows = document.getElementById('sws-day-rows');
        rows.textContent = '';
        var picks = document.getElementById('sws-metric-youtube');
        picks.hidden = picks.disabled = !(d.days || []).some(function (x) { return x.youtube; });
        if (picks.disabled && /^youtube/.test(document.getElementById('sws-metric').value)) document.getElementById('sws-metric').value = 'followers';
        (d.days || []).slice().reverse().forEach(function (x) {
            var tr = S.el('tr');
            tr.appendChild(S.el('td', null, dayLabel(x.day, true)));
            var yt = x.youtube || {};
            [[x.followers, yt.followers], [x.subs, yt.members], [x.bits]].forEach(function (v) { tr.appendChild(beside(S.el('td', 'is-num', S.num(v[0])), some(v[1]))); });
            tr.appendChild(beside(S.el('td', 'is-num', S.money(x.tips, '')), yt.tips ? S.money(yt.tips, '') : ''));
            rows.appendChild(tr);
        });
        drawChart();
        var L = d.leaders || {};
        rankList('sws-top-tippers', L.tippers || [], function (r) { return S.money(r.amount, r.currency); });
        rankList('sws-top-cheerers', L.cheerers || [], function (r) { return S.num(r.bits) + ' Bits'; });
        rankList('sws-top-gifters', L.gifters || [], function (r) { return S.num(r.count) + ' gifted'; });
        var body = document.getElementById('sws-streams');
        body.textContent = '';
        if (!(d.streams || []).length) {
            var tr0 = S.el('tr'); var td0 = S.el('td', 'sw-muted', 'No stream went live in this period.'); td0.colSpan = 6; tr0.appendChild(td0); body.appendChild(tr0);
        }
        (d.streams || []).forEach(function (s) {
            var tr = S.el('tr');
            tr.appendChild(S.el('td', null, S.when(s.start)));
            tr.appendChild(S.el('td', 'is-num', length(s)));
            var yt = s.youtube || {};
            [[s.counts.followers, yt.followers], [s.counts.subs, yt.members], [s.counts.bits]].forEach(function (v) { tr.appendChild(beside(S.el('td', 'is-num', S.num(v[0])), some(v[1]))); });
            tr.appendChild(beside(S.el('td', null, tipsText(s.tips)), (yt.tips || []).length ? tipsText(yt.tips) : ''));
            body.appendChild(tr);
        });
    }

    function load() {
        S.status('sws-since', 'Loading…');
        S.call('GET', '/stream/bot/api/stats?range=' + encodeURIComponent(range) + '&tz=' + encodeURIComponent(tz)).then(function (r) {
            if (!r.ok) { S.status('sws-since', S.errorOf(r, 'Your stats could not be loaded.'), 'bad'); return; }
            draw(r.data);
        });
    }
    document.querySelectorAll('[data-range]').forEach(function (b) {
        b.addEventListener('click', function () {
            range = b.getAttribute('data-range');
            document.querySelectorAll('[data-range]').forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
            load();
        });
    });
    document.getElementById('sws-metric').addEventListener('change', drawChart);
    var resizeT = null;
    window.addEventListener('resize', function () { clearTimeout(resizeT); resizeT = setTimeout(drawChart, 150); });
    load();
})();
