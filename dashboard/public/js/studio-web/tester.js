/*
 * Studio Web, Message tester (views/studio-web-tester.ejs; Wave B gap #40): POST /stream/bot/api/moderation/test. Nothing is sent
 * or changed. Server text is only written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('swt-form');
    if (!S || !form) return;
    var $ = function (id) { return document.getElementById(id); };
    form.addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('swt-status', 'Testing…');
        S.call('POST', '/stream/bot/api/moderation/test', {
            text: $('swt-text').value, platform: $('swt-plat').value, role: $('swt-role').value, user: $('swt-user').value,
            accountDays: $('swt-age').value, watchMinutes: $('swt-watch').value, emotes: Number($('swt-emotes').value) || 0, me: $('swt-me').checked,
        }).then(function (r) {
            var box = $('swt-out');
            box.textContent = '';
            if (!r.ok) { S.status('swt-status', S.errorOf(r, 'Could not test it.'), 'bad'); return; }
            S.status('swt-status', r.data.message, 'ok');
            if (!(r.data.steps || []).length) { S.state(box, 'Nothing would happen.'); return; }
            r.data.steps.forEach(function (s) {
                var row = S.el('div', 'cf-row');
                var t = S.el('div', 'cf-row-text');
                t.appendChild(S.el('p', 'cf-row-label', s.area));
                t.appendChild(S.el('p', 'cf-row-desc', s.detail));
                row.appendChild(t);
                var c = S.el('div', 'cf-row-control');
                var bad = ['removed', 'held back', 'ignored', 'on'].indexOf(s.outcome) >= 0;
                var good = ['answers', 'runs', 'starts', 'passes', 'allowed'].indexOf(s.outcome) >= 0;
                c.appendChild(S.el('span', 'cf-pill' + (bad ? ' is-warn' : good ? ' is-ok' : ''), s.outcome));
                row.appendChild(c);
                box.appendChild(row);
            });
        });
    });
})();
