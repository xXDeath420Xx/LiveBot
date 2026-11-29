/*
 * Studio Web, Games (views/studio-web-game-bridge.ejs; Wave C): which parts of the game bridge the connected CertiFried Studio offers,
 * from /stream/bot/api/game-bridge (capabilities only; nothing about servers or passwords reaches the site).
 */
(function () {
    'use strict';
    var S = window.SW;
    var box = document.getElementById('gb-now');
    if (!S || !box) return;
    function row(label, ok, yes, no) {
        var r = S.el('div', 'cf-row');
        var t = S.el('div', 'cf-row-text');
        t.appendChild(S.el('p', 'cf-row-label', label));
        t.appendChild(S.el('p', 'cf-row-desc', ok ? yes : no));
        r.appendChild(t);
        var c = S.el('div', 'cf-row-control');
        c.appendChild(S.el('span', 'cf-pill ' + (ok ? 'is-ok' : ''), ok ? 'Ready' : 'Not yet'));
        r.appendChild(c);
        return r;
    }
    S.call('GET', '/stream/bot/api/game-bridge').then(function (r) {
        box.textContent = '';
        if (!r.ok) { S.state(box, 'Not available', S.errorOf(r, '')); return; }
        var d = r.data;
        var old = 'Update Studio to 0.2.22 or newer (it offers the update by itself).';
        box.appendChild(row('CertiFried Studio', d.studio, 'Connected.', 'Not connected. Open Studio on your PC and pair it.'));
        box.appendChild(row('Game servers', d.gameserver, 'Studio can send RCON and telnet commands.', d.studio ? old : 'Needs Studio.'));
        box.appendChild(row('Emulators', d.emulator, 'Studio can control RetroArch and BizHawk.', d.studio ? old : 'Needs Studio.'));
        box.appendChild(row('Game connector', d.gameconnector, 'Studio can start effects in connected game mods.', d.studio ? old : 'Needs Studio.'));
    });
})();
