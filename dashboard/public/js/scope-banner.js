/*
 * "CertiFried needs updated permissions for new features" banner on the Stream bot and Studio Web pages (2026-11-23 scope plan).
 * Also on the main dashboard (servers list and manage pages). Reads GET /stream/bot/api/permissions (dashboard/routes/stream-bot-permissions.js) and, when a stored Twitch or Kick sign-in
 * lacks scopes added since it was made, shows what reconnecting turns on with one Reconnect link per platform. "Not now" hides
 * it for this browser tab session. Built with textContent only. Not shown in OBS docks.
 */
(function () {
    'use strict';
    if (document.body.classList.contains('sw-dock')) return;
    var KEY = 'cf-scope-banner-hidden';
    try { if (sessionStorage.getItem(KEY) === '1') return; } catch (e) { /* storage blocked: show it */ }

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }

    function render(b) {
        var host = document.querySelector('.sw-main') || document.querySelector('.cf-page') || document.getElementById('main-content');
        if (!host || document.getElementById('cf-scope-banner')) return;
        var box = el('div', 'cf-notice is-warn');
        box.id = 'cf-scope-banner';
        box.setAttribute('role', 'status');
        var body = el('div', 'cf-notice-body');
        body.appendChild(el('span', 'cf-notice-title', b.title));
        body.appendChild(el('p', null, b.text));
        (b.items || []).forEach(function (it) {
            var p = el('p');
            var a = el('a', 'btn btn-primary btn-sm', it.label);
            // Only our own same-origin sign-in paths.
            a.href = /^\/[a-z]/.test(String(it.href || '')) ? it.href : '/stream/bot/connections';
            p.appendChild(a);
            var list = (it.enables || []).join(', ') + (it.more ? ' and ' + it.more + ' more' : '');
            if (list) p.appendChild(el('span', null, ' Turns on: ' + list + '.'));
            body.appendChild(p);
        });
        var hide = el('button', 'btn btn-secondary btn-sm', 'Not now');
        hide.type = 'button';
        hide.addEventListener('click', function () {
            try { sessionStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ }
            box.remove();
        });
        body.appendChild(hide);
        box.appendChild(body);
        var head = host.querySelector('.cf-page-head');
        if (head && head.parentNode === host) head.insertAdjacentElement('afterend', box);
        else host.insertBefore(box, host.firstChild);
    }

    // The main dashboard's manage page passes its server (data-guild) so that server's Twitch grants are checked too.
    var me = document.currentScript;
    var guild = me && me.getAttribute('data-guild');
    var url = '/stream/bot/api/permissions' + (guild && /^\d{17,20}$/.test(guild) ? '?guild=' + guild : '');
    fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (j && j.ok && j.banner && j.banner.show) render(j.banner); })
        .catch(function () { /* offline: no banner */ });
})();
