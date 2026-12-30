/*
 * Moments in the reader's own time. The server writes them in UTC (cfTime in templates, dashboard/services/time-tag.js); this turns
 * every <time data-cf-time> into the same form in the reader's zone, "29 Dec, 09:54", with the full date and zone as its title. Scripts
 * that write a moment themselves use CFTime.text(value), so a page has one way of writing them.
 */
(function () {
    'use strict';
    if (window.CFTime) return;
    var half = false;   // 5:54 pm for readers whose browser writes it so
    try { half = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 === true; } catch (e) { /* 24 hours */ }

    /** value: a date, milliseconds or an ISO text; form: nothing, 'seconds', 'weekday' or 'day'. '' when it is no date. */
    function text(value, form) {
        var d = value instanceof Date ? value : new Date(value);
        if (value === null || value === undefined || value === '' || isNaN(d.getTime())) return '';
        var o = { day: 'numeric', month: 'short' };
        if (form === 'day' || d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
        if (form !== 'day') { o.hour = half ? 'numeric' : '2-digit'; o.minute = '2-digit'; o.hour12 = half; }
        if (form === 'seconds') o.second = '2-digit';
        return (form === 'weekday' ? d.toLocaleString('en-GB', { weekday: 'short' }) + ' ' : '') + d.toLocaleString('en-GB', o);
    }
    function full(value) {
        return new Date(value).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: half ? 'numeric' : '2-digit', minute: '2-digit', second: '2-digit', hour12: half, timeZoneName: 'short' });
    }
    function apply(root) {
        Array.prototype.forEach.call((root || document).querySelectorAll('time[data-cf-time]'), function (t) {
            var at = t.getAttribute('datetime'), s = text(at, t.getAttribute('data-cf-time'));
            if (!s) return;
            t.textContent = s;
            t.title = full(at);
        });
    }
    window.CFTime = { text: text, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(document); });
    else apply(document);
})();
