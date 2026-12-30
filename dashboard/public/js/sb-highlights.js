/* Stream bot Highlights page (/stream/bot/highlights): the on/off switch, "Create clip" and "Rank again".
 * CSRF: /js/csrf.js adds the token to every non-GET fetch. */
(function () {
    'use strict';
    var status = document.getElementById('hl-status');
    function say(text, bad) { if (!status) return; status.textContent = text || ''; status.classList.toggle('is-bad', !!bad); }
    function post(url, body) {
        return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body || {}) })
            .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'Unexpected answer (' + r.status + ')' }; }); });
    }

    var sw = document.getElementById('hl-enabled');
    if (sw) sw.addEventListener('change', function () {
        sw.disabled = true;
        say('Saving…');
        post('/stream/bot/api/highlights/settings', { enabled: sw.checked }).then(function (d) {
            sw.disabled = false;
            if (!d.ok) { sw.checked = !sw.checked; say(d.error || 'Not saved.', true); return; }
            say(d.enabled ? 'On: your next stream will be ranked after it ends.' : 'Off.');
        }).catch(function () { sw.disabled = false; sw.checked = !sw.checked; say('Not saved: no connection.', true); });
    });

    document.addEventListener('click', function (e) {
        var clip = e.target.closest && e.target.closest('[data-hl-clip]');
        if (clip && !clip.disabled) {
            clip.disabled = true;
            var label = clip.textContent;
            clip.textContent = 'Creating…';
            post('/stream/bot/api/highlights/' + encodeURIComponent(clip.getAttribute('data-hl-clip')) + '/clip').then(function (d) {
                if (!d.ok) { clip.disabled = false; clip.textContent = label; say(d.error || 'Twitch did not make the clip.', true); return; }
                var a = document.createElement('a');
                a.className = 'btn btn-secondary btn-sm'; a.href = d.clipEditUrl || d.clipUrl; a.target = '_blank'; a.rel = 'noopener noreferrer';
                a.textContent = d.clipEditUrl ? 'Edit clip' : 'Open clip';
                clip.replaceWith(a);
                if (d.clipId) {
                    var up = document.createElement('a');
                    up.className = a.className; up.href = '/stream/bot/api/media/clips/file?shape=upright&id=' + encodeURIComponent(d.clipId); up.target = '_blank'; up.rel = 'noopener'; up.textContent = 'Download upright';
                    a.after(' ', up);
                }
                say(d.existing ? 'That moment already has a clip.' : 'Clip made. Twitch takes a few seconds to finish it; edit the title and trim on Twitch.');
            }).catch(function () { clip.disabled = false; clip.textContent = label; say('No connection. Try again.', true); });
            return;
        }
        var rank = e.target.closest && e.target.closest('[data-hl-rank]');
        if (rank && !rank.disabled) {
            rank.disabled = true;
            say('Ranking…');
            post('/stream/bot/api/highlights/streams/' + encodeURIComponent(rank.getAttribute('data-hl-rank')) + '/rank').then(function (d) {
                if (!d.ok) { rank.disabled = false; say(d.error || 'Not ranked.', true); return; }
                window.location.reload();
            }).catch(function () { rank.disabled = false; say('No connection. Try again.', true); });
        }
    });
})();
