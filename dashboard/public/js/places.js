/*
 * The menus of the site (core/site-places.js). Each part does nothing when its markup is not on the page:
 *   - the place switcher in the header (partials/site-header-places.ejs): fills in the servers when it opens
 *   - the menu of a place on phones and tablets (partials/place-menu-bar.ejs): a sheet that opens from the bar at the bottom
 *   - "Find a page" in that menu (partials/place-menu-head.ejs): by its name, its old or new place and its search words
 *   - the switch between the new and the old layout ([data-menus]), and closing the line about it
 *   - /home (views/home-places.ejs): asks once more for what the page did not wait for, and "Work on it" for an editor
 */
(function () {
    'use strict';
    if (window.__cfPlaces) return;
    window.__cfPlaces = true;

    function post(url, body) {
        var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
        return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) })
            .then(function (r) { if (!r.ok) throw new Error('status ' + r.status); return r.json(); });
    }
    function each(list, fn) { Array.prototype.forEach.call(list, fn); }

    /* ------------------------------------------------------------ the place switcher */
    (function () {
        var sw = document.getElementById('cfs-place');
        var box = document.getElementById('cfs-place-servers');
        if (!sw || !box) return;
        // On a server's page the switch keeps the page: from Welcome messages here to Welcome messages there.
        var onServer = location.pathname.match(/^\/manage\/(\d+)\/?$/);
        var page = onServer ? new URLSearchParams(location.search).get('page') : null;
        function row(s) {
            var a = document.createElement('a');
            a.href = '/manage/' + s.id + (page ? '?page=' + encodeURIComponent(page) : '');
            if (location.pathname.indexOf('/manage/' + s.id) === 0) a.setAttribute('aria-current', 'true');
            var mark;
            if (s.icon) { mark = document.createElement('img'); mark.src = 'https://cdn.discordapp.com/icons/' + s.id + '/' + s.icon + '.webp?size=64'; mark.alt = ''; mark.width = 24; mark.height = 24; mark.loading = 'lazy'; }
            else { mark = document.createElement('span'); mark.textContent = (s.name.trim().charAt(0) || '?').toUpperCase(); mark.setAttribute('aria-hidden', 'true'); }
            mark.className = 'cfs-place-mark';
            var name = document.createElement('span');
            name.textContent = s.name;
            a.appendChild(mark); a.appendChild(name);
            return a;
        }
        function say(text) { var p = document.createElement('span'); p.className = 'cfs-place-wait'; p.textContent = text; box.replaceChildren(p); }
        var loaded = false;
        function load() {
            if (loaded) return;
            loaded = true;
            fetch('/api/me/servers', { credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw new Error(); return r.json(); }).then(function (d) {
                if (!d.servers.length) { say('None that you can manage yet.'); return; }
                box.replaceChildren.apply(box, d.servers.map(row));
                if (d.servers.length <= 8) return;
                var find = document.createElement('input');
                find.type = 'search'; find.placeholder = 'Find a server'; find.setAttribute('aria-label', 'Find a server');
                find.addEventListener('input', function () {
                    var q = find.value.trim().toLowerCase();
                    each(box.querySelectorAll('a'), function (a) { a.hidden = !!q && a.textContent.toLowerCase().indexOf(q) === -1; });
                });
                box.parentNode.insertBefore(find, box);
            }).catch(function () { loaded = false; say('Your servers could not be loaded.'); });
        }
        function close(back) { sw.open = false; if (back) sw.querySelector('summary').focus(); }
        sw.addEventListener('toggle', function () { if (sw.open) load(); });
        document.addEventListener('click', function (e) { if (sw.open && !sw.contains(e.target)) close(false); });
        sw.addEventListener('focusout', function (e) { if (sw.open && e.relatedTarget && !sw.contains(e.relatedTarget)) close(false); });
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && sw.open) close(true); });
    })();

    /* ------------------------------------------------------------ the menu as a sheet */
    var closeSheet = function () {};
    (function () {
        var btn = document.getElementById('cfs-menubar-btn');
        var sheet = btn && document.getElementById(btn.getAttribute('aria-controls'));
        if (!btn || !sheet || !window.matchMedia) return;
        var bar = btn.closest('.cfs-menubar');
        var narrow = window.matchMedia('(max-width: 1023.98px)');
        var shade = document.createElement('div');
        shade.className = 'cfs-sheet-shade'; shade.hidden = true;
        sheet.parentNode.insertBefore(shade, sheet);
        var still = [];     // what is out of reach while the sheet is open
        function freeze() {
            // Everything next to the sheet on the way up to <body>, but not the bar whose button closes it.
            for (var n = sheet; n && n !== document.body; n = n.parentElement) {
                each(n.parentElement.children, function (c) {
                    if (c === n || c === bar || c === shade || c.contains(bar) || c.inert || /^(SCRIPT|STYLE|LINK)$/.test(c.tagName)) return;
                    c.inert = true; still.push(c);
                });
            }
        }
        function open() {
            if (!narrow.matches || sheet.classList.contains('is-open')) return;
            sheet.classList.add('is-open'); shade.hidden = false;
            sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); sheet.setAttribute('aria-label', sheet.getAttribute('data-label') || 'Menu');
            btn.setAttribute('aria-expanded', 'true');
            document.documentElement.classList.add('cfs-sheet-open');
            freeze();
            var here = sheet.querySelector('a[aria-current="page"]') || sheet.querySelector('.cfs-menu a, .cfs-menu summary');
            if (here) { here.focus({ preventScroll: true }); if (here.scrollIntoView) here.scrollIntoView({ block: 'center' }); }
        }
        closeSheet = function (back) {
            if (!sheet.classList.contains('is-open')) return;
            sheet.classList.remove('is-open'); shade.hidden = true;
            sheet.removeAttribute('role'); sheet.removeAttribute('aria-modal'); sheet.removeAttribute('aria-label');
            btn.setAttribute('aria-expanded', 'false');
            document.documentElement.classList.remove('cfs-sheet-open');
            still.forEach(function (c) { c.inert = false; }); still = [];
            if (back) btn.focus();
        };
        btn.addEventListener('click', function () { if (sheet.classList.contains('is-open')) closeSheet(true); else open(); });
        shade.addEventListener('click', function () { closeSheet(true); });
        sheet.addEventListener('click', function (e) {
            if (e.target.closest('[data-sheet-close]')) closeSheet(true);
            else if (e.target.closest('a[href]')) closeSheet(false);     // a place on this same page, or the page is about to change
        });
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && sheet.classList.contains('is-open')) { e.preventDefault(); closeSheet(true); } });
        var onWide = function () { if (!narrow.matches) closeSheet(false); };
        if (narrow.addEventListener) narrow.addEventListener('change', onWide);
    })();

    /* ------------------------------------------------------------ beside the page the menu starts at the page you are on */
    each(document.querySelectorAll('.cfs-sheet'), function (menu) {
        var here = menu.querySelector('.cfs-menu a[aria-current="page"]');
        if (!here || !(menu.scrollHeight > menu.clientHeight)) return;
        var box = menu.getBoundingClientRect(), at = here.getBoundingClientRect();
        // Only the menu moves: scrollIntoView would move the page as well.
        if (at.top < box.top || at.bottom > box.bottom - 48) menu.scrollTop += at.top - box.top - menu.clientHeight / 2;
    });

    /* ------------------------------------------------------------ find a page in the menu */
    each(document.querySelectorAll('[data-menu-find]'), function (input) {
        var menu = document.getElementById(input.getAttribute('data-menu-find'));
        if (!menu) return;
        var none = input.parentNode.querySelector('.cfs-find-none');
        // A server's pages come with their description and search words (#cfNavData, core/manage-nav.js).
        var about = {};
        try {
            (JSON.parse((document.getElementById('cfNavData') || {}).textContent || '{}').sections || []).forEach(function (s) {
                s.items.forEach(function (it) { about[it.page] = [it.desc, it.tags, s.label, it.area || ''].join(' '); });
            });
        } catch (e) { /* the names alone still work */ }
        var links = Array.prototype.map.call(menu.querySelectorAll('.cfs-menu a[href]'), function (a) {
            var group = a.closest('details');
            // The address counts too: the pages of /studio/web and /stream/bot are found by those two names, which many texts use.
            var words = [a.textContent, a.getAttribute('data-find') || '', about[a.getAttribute('data-page')] || a.getAttribute('href').replace(/[/-]/g, ' '), group ? group.querySelector('summary').textContent : ''];
            return { a: a, li: a.closest('li') || a, name: a.textContent.trim().toLowerCase(), text: words.join(' ').toLowerCase() };
        });
        var groups = Array.prototype.slice.call(menu.querySelectorAll('.cfs-menu details'));
        var wasOpen = null;
        function apply() {
            var terms = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
            if (terms.length && !wasOpen) wasOpen = groups.map(function (g) { return g.hasAttribute('open'); });
            var hits = 0;
            links.forEach(function (l) {
                l.hit = terms.every(function (t) { return l.text.indexOf(t) !== -1; });
                l.li.hidden = !l.hit;
                if (l.hit) hits++;
            });
            each(menu.querySelectorAll('.cfs-menu ul'), function (ul) {
                var some = !!ul.querySelector('li:not([hidden])');
                ul.hidden = !some;
                var head = ul.previousElementSibling;
                if (head && head.tagName === 'P') head.hidden = !some;
            });
            groups.forEach(function (g, i) {
                g.hidden = terms.length > 0 && !g.querySelector('li:not([hidden])');
                if (terms.length) g.toggleAttribute('open', !g.hidden); else if (wasOpen) g.toggleAttribute('open', wasOpen[i]);
            });
            if (!terms.length) wasOpen = null;
            if (none) {
                none.hidden = !terms.length;
                none.classList.toggle('sr-only', hits > 0);
                none.textContent = !terms.length ? '' : hits ? hits + (hits === 1 ? ' page' : ' pages') : 'No page like that. Try another word.';
            }
        }
        input.addEventListener('input', apply);
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; apply(); return; }
            if (e.key !== 'Enter' || !input.value.trim()) return;
            e.preventDefault();
            var q = input.value.trim().toLowerCase();
            var hits = links.filter(function (l) { return l.hit; });
            var best = hits.filter(function (l) { return l.name.indexOf(q) === 0; })[0] || hits.filter(function (l) { return l.name.indexOf(q) !== -1; })[0] || hits[0];
            if (best) location.href = best.a.href;
        });
    });

    /* ------------------------------------------------------------ the new or the old layout */
    each(document.querySelectorAll('[data-menus]'), function (el) {
        var said = (el.closest('[data-layout-note]') || document).querySelector('.cfs-layout-note-said');
        var isBox = el.type === 'checkbox';      // the switch in Settings: on is the old layout
        el.addEventListener(isBox ? 'change' : 'click', function () {
            var to = isBox ? (el.checked ? 'old' : 'new') : el.getAttribute('data-menus');
            el.disabled = true;
            post('/api/me/preferences', { menus: to }).then(function () {
                // The same page with the other menus, so nobody loses their place (/home itself leads on to /dashboard). Forward again it is Home.
                if (isBox || to === 'old') location.reload(); else location.href = '/home';
            }).catch(function () {
                el.disabled = false;
                if (isBox) el.checked = !el.checked;
                if (said) said.textContent = 'That could not be saved. Try again.';
                else if (window.cfSite) window.cfSite.toast('That could not be saved. Try again.', 'bad');
            });
        });
    });
    each(document.querySelectorAll('[data-note-close]'), function (btn) {
        btn.addEventListener('click', function () {
            var note = btn.closest('[data-layout-note]');
            var h = document.querySelector('main h1') || document.getElementById('main-content');
            note.hidden = true;
            if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }     // focus was in what has just gone
            post('/api/me/preferences', { menusNoteClosed: true }).catch(function () { /* it comes back on the next visit */ });
        });
    });

    /* ------------------------------------------------------------ /home */
    (function () {
        var page = document.querySelector('[data-home]');
        if (!page) return;
        function wire(root) {
            each(root.querySelectorAll('[data-work-on]'), function (b) {
                b.addEventListener('click', function () {
                    b.disabled = true;
                    post('/stream/bot/api/editors/work', { profileId: Number(b.getAttribute('data-work-on')) || null }).then(function () { location.href = b.getAttribute('data-then'); })
                        .catch(function () { b.disabled = false; if (window.cfSite) window.cfSite.toast('That did not work. Reload the page and try again.', 'bad'); });
                });
            });
        }
        wire(page);
        // The page did not wait for Discord or Kick. Ask once more, this time with the wait, and swap in the parts that changed.
        if (page.getAttribute('data-home') !== 'more') return;
        fetch('/home?wait=1', { credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw new Error(); return r.text(); }).then(function (html) {
            var fresh = new DOMParser().parseFromString(html, 'text/html');
            each(page.querySelectorAll('[data-home-part]'), function (part) {
                var now = fresh.querySelector('[data-home-part="' + part.getAttribute('data-home-part') + '"]');
                if (!now || now.innerHTML === part.innerHTML) return;
                var at = part.contains(document.activeElement) && document.activeElement.getAttribute('href');
                part.replaceChildren.apply(part, Array.prototype.slice.call(now.childNodes));
                wire(part);
                if (at) each(part.querySelectorAll('a[href]'), function (a) { if (a.getAttribute('href') === at) a.focus(); });
            });
        }).catch(function () { each(page.querySelectorAll('[data-home-wait]'), function (w) { w.remove(); }); });
    })();
})();
