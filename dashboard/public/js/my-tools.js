/* /settings/tools: suggests the browser's own time zone where none is saved, and shows times in it until then. */
(function () {
    'use strict';
    var zone = '';
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* an old browser: nothing to suggest */ }
    var field = document.querySelector('[data-own-zone]');
    if (field && zone && !field.value) field.value = zone;
    Array.prototype.forEach.call(document.querySelectorAll('time[data-local]'), function (t) {
        var d = new Date(t.getAttribute('datetime'));
        if (!isNaN(d.getTime())) t.textContent = d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    });
})();
