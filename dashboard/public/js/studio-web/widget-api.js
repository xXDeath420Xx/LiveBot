/*
 * Studio Web, Widget API (views/studio-web-widget-api.ejs; Wave D, gap #59). The page is documentation; this only selects the
 * example code when it is clicked, so it is easy to copy by hand too (the Copy button is common.js's data-copy).
 */
(function () {
    'use strict';
    var ex = document.getElementById('wa-example');
    if (ex) ex.addEventListener('focus', function () { ex.select(); });
})();
