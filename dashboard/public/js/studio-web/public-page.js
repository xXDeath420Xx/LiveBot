/* Public channel page (views/stream-bot-public-page.ejs): schedule times in the visitor's own time zone. No requests, no storage. */
(function () {
    'use strict';
    document.querySelectorAll('time[data-local]').forEach(function (t) {
        var d = new Date(t.getAttribute('datetime'));
        if (!isNaN(d)) t.textContent = d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    });
})();
