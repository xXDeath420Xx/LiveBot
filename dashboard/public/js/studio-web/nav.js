/*
 * Studio Web hub menu (views/partials/studio-web-shell-open.ejs): open on wide screens, a closed "Studio Web menu" on a phone.
 */
(function () {
    'use strict';
    var menu = document.getElementById('sw-nav-menu');
    if (!menu || !window.matchMedia) return;
    var wide = window.matchMedia('(min-width: 64rem)');
    function sync() { if (wide.matches) menu.open = true; }
    sync();
    if (wide.addEventListener) wide.addEventListener('change', sync);
})();
