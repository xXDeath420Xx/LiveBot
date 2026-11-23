/* Studio Web hub, Docks and pop-outs (views/studio-web-panels.ejs): the Copy buttons. */
(function () {
    'use strict';
    var status = document.getElementById('swp-status');
    document.querySelectorAll('[data-copy]').forEach(function (b) {
        b.addEventListener('click', function () {
            var input = document.getElementById(b.getAttribute('data-copy'));
            if (!input) return;
            input.select();
            var done = function () { if (status) status.textContent = 'Address copied.'; };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(input.value).then(done, function () { document.execCommand('copy'); done(); });
            else { document.execCommand('copy'); done(); }
        });
    });
})();
