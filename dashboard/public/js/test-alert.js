/*
 * "Send a test" under a protection's alert channel (partials/kit/_test-alert.ejs): posts a sample alert through
 * POST /api/guilds/:id/test-alerts/:protection/test and says where it arrived, or why it did not.
 */
(function () {
    if (window.cfTestAlert) return;   // several rows on a page, or a page loaded again
    window.cfTestAlert = true;

    document.addEventListener('click', async function (event) {
        var button = event.target.closest && event.target.closest('[data-test-alert]');
        if (!button || button.disabled) return;
        var line = document.getElementById(button.getAttribute('aria-describedby'));
        var select = document.getElementById(button.dataset.channelField);
        function say(text, tone) { line.textContent = text; line.className = 'cf-status-line' + (tone ? ' ' + tone : ''); }
        button.disabled = true;
        say('Sending', 'is-busy');
        try {
            var res = await fetch('/api/guilds/' + encodeURIComponent(button.dataset.guildId) + '/test-alerts/' + encodeURIComponent(button.dataset.testAlert) + '/test', {
                method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ channel: select ? select.value : undefined }),
            });
            var out = await res.json().catch(function () { return {}; });
            if (!res.ok) say(out.error || 'Could not send the test. Try again in a minute.', 'is-bad');
            else say(out.text, !out.ok ? 'is-bad' : out.warn ? 'is-warn' : 'is-ok');
        } catch (err) {
            say('Could not reach the dashboard. Check your connection and try again.', 'is-bad');
        }
        button.disabled = false;
    });
})();
