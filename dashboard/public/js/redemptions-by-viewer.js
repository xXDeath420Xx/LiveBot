/*
 * "Redemptions by viewer" card, shared by the server Twitch analytics page (/manage/:guildId/twitch-analytics) and the stream
 * bot Viewers page (/stream/bot/viewers). The card is div#redemptions-by-viewer with data-rbv-url (the JSON endpoint; no
 * attribute means no channel and no request is made). The reward list is rendered into #rbvReward by the server (most
 * redeemed in 365 days first, so the first option is the default). Rows are built with createElement and textContent only.
 */
(function () {
    'use strict';
    var card = document.getElementById('redemptions-by-viewer');
    if (!card) return;
    var url = card.getAttribute('data-rbv-url');
    var select = document.getElementById('rbvReward');
    var list = document.getElementById('rbvList');
    if (!url || !select || !list || !select.options.length) return;

    var days = 365;
    var buttons = Array.prototype.slice.call(card.querySelectorAll('[data-rbv-days]'));
    var token = 0;

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }
    function reward() {
        var o = select.options[select.selectedIndex >= 0 ? select.selectedIndex : 0];
        return select.value || (o ? o.value : '');
    }
    function say(text, cls) {
        list.replaceChildren(el('p', 'rbv-note' + (cls ? ' ' + cls : ''), text));
    }
    function shortDate(v) {
        var d = new Date(v);
        if (isNaN(d.getTime())) return '';
        return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }
    function times(n) { return Number(n).toLocaleString() + (Number(n) === 1 ? ' time' : ' times'); }

    function render(data) {
        var viewers = (data && data.viewers) || [];
        if (!viewers.length) return say('Nobody redeemed this reward in this period.');
        var frag = document.createDocumentFragment();
        viewers.forEach(function (v) {
            var row = el('div', 'rbv-row');
            row.appendChild(el('span', 'rbv-name', v.name || v.login || 'Unknown'));
            row.appendChild(el('span', 'rbv-count', times(v.count)));
            var when = shortDate(v.last_at);
            row.appendChild(el('span', 'rbv-last', when ? 'Last: ' + when : ''));
            frag.appendChild(row);
        });
        list.replaceChildren(frag);
    }

    function load() {
        var mine = ++token;
        say('Loading...');
        fetch(url + '?reward=' + encodeURIComponent(reward()) + '&days=' + days, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (res) { return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok && !!data && data.ok === true, status: res.status, data: data || {} }; }); })
            .catch(function () { return { ok: false, status: 0, data: {} }; })
            .then(function (r) {
                if (mine !== token) return;
                if (r.ok) return render(r.data);
                if (r.status === 401) return say('You are signed out. Sign in again and retry.', 'is-bad');
                say('Could not load redemptions. Try again in a minute.', 'is-bad');
            });
    }

    buttons.forEach(function (b) {
        b.addEventListener('click', function () {
            var d = Number(b.getAttribute('data-rbv-days'));
            if (d === days) return;
            days = d;
            buttons.forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
            load();
        });
    });
    select.addEventListener('change', load);
    load();
})();
