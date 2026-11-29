/*
 * Studio Web live page and its docks (views/studio-web-live.ejs; Wave B): a strip that shows a mod ping until it is dismissed, the
 * number of messages AutoMod is holding, and a running lockdown. Reads GET /stream/bot/api/moderation/alerts every 8 seconds while
 * the page is visible. Visual only: no sound, so nothing reaches the stream through an OBS dock's audio. textContent only.
 */
(function () {
    'use strict';
    var box = document.getElementById('swl-mod-alerts');
    if (!box || !window.fetch) return;
    var since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    var seen = {};
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; }
    function draw(d) {
        box.textContent = '';
        (d.pings || []).forEach(function (p) {
            var k = p.at + '|' + p.from;
            if (seen[k] === 'dismissed') return;
            seen[k] = seen[k] || 'shown';
            var b = el('div', 'sw-mod-ping');
            b.setAttribute('role', 'alert');
            b.appendChild(el('strong', null, p.from + ' needs you'));
            b.appendChild(el('span', null, p.text));
            var x = el('button', 'btn btn-secondary btn-sm', 'Got it'); x.type = 'button';
            x.addEventListener('click', function () { seen[k] = 'dismissed'; b.remove(); });
            b.appendChild(x);
            box.appendChild(b);
        });
        var bits = [];
        if (d.lockdown) bits.push('Lockdown is on');
        if (d.heldCount) bits.push(d.heldCount + ' held by AutoMod');
        if (bits.length) {
            var a = el('a', 'sw-mod-strip', bits.join(' · ') + ' · open Moderation');
            a.href = '/studio/web/moderation';
            a.target = document.body.classList.contains('sw-dock') ? '_blank' : '_self';
            a.rel = 'noopener';
            box.appendChild(a);
        }
        box.hidden = !box.childNodes.length;
    }
    var pings = [];
    function poll() {
        if (document.hidden) return;
        fetch('/stream/bot/api/moderation/alerts?since=' + encodeURIComponent(since), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) {
                if (!d || d.ok === false) return;
                (d.pings || []).forEach(function (p) { if (!pings.some(function (q) { return q.at === p.at && q.from === p.from; })) pings.unshift(p); });
                pings = pings.slice(0, 5);
                draw({ pings: pings, lockdown: d.lockdown, heldCount: d.heldCount });
            })
            .catch(function () { /* the next poll tries again */ });
    }
    poll();
    setInterval(poll, 8000);
})();
