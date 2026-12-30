/*
 * cf-picker.js — a list with a search field for every <select multiple> on the dashboard, and for the long lists with one choice.
 *
 * One choice: a list of channels, categories, roles or time zones with more than MANY entries (found by its values, so a page has nothing to
 * do; data-picker makes any other list searchable). It looks like a select: closed it shows the choice, open it takes a search ("bot" finds
 * #bot-commands), and it closes after choosing. Shorter lists stay plain. tests/picker-single.test.js goes through all pages.
 *
 * Progressive enhancement: the native <select> stays in the page as the source of truth
 * (forms post it, page scripts read select.selectedOptions, saves are unchanged). It is visually
 * hidden and a chip box is drawn next to it. Every change is written back to the options and
 * announced with bubbling `input` + `change` events, so dirty tracking (cf-unsaved.js), "Recommended
 * settings" fills (cf-settings.js) and page scripts keep working. Changes made to the select by
 * other code (option list rebuilt, values set) are picked up by a MutationObserver, a `change` listener
 * and the setters of value, selectedIndex and selected, so what is shown never drifts from the real value.
 * focus() on the select goes to the search field: a message under a required list leads there.
 *
 * The search field, the chips and the list stand in a shadow root under a tag of their own (<cf-picker>, right after the select). The scripts
 * of the pages read a row by going through its fields, and a second input there was once saved as the text beside the list. So nothing of the
 * picker is found by querySelector, form.elements or buttons, whatever a script looks for.
 *
 * Option hints read from the markup (all optional):
 *   data-kind="text|voice|category|role"   icon / prefix shown on the chip
 *   data-color="#rrggbb"                   role colour dot
 * Opt out per select with data-no-picker.
 */
(function () {
    'use strict';
    var uid = 0;
    var MANY = 12;
    var ROOM = 280;   // what an open list needs below or above its field
    var ID = /^\d{17,20}$/, ZONE = /^[A-Z][A-Za-z_]+\/[A-Za-z_]/;
    var paint = new WeakMap();   // select -> draws its box again

    /** cf-picker.css for the inside of a box: the page's own copy of it, or the file. */
    var sheet;
    function dress(root) {
        if (sheet === undefined) {
            sheet = null;
            try {
                var own = Array.prototype.find.call(document.styleSheets, function (s) { return /\/cf-picker\.css/.test(s.href || ''); });
                var made = new CSSStyleSheet();
                // What the browser has read is there at once; the file as it is written follows (a border with a variable in it is written back
                // incompletely). It comes from the browser's own store: the page has loaded it.
                made.replaceSync(Array.prototype.map.call(own.cssRules, function (r) { return r.cssText; }).join('\n'));
                fetch(own.href).then(function (r) { if (r.ok) return r.text().then(function (text) { made.replaceSync(text); }); }).catch(function () { /* the first stays */ });
                sheet = made;
            } catch (e) { /* an old browser, or the file is not there yet */ }
        }
        if (sheet) root.adoptedStyleSheets = [sheet];
        else { var link = el('link'); link.rel = 'stylesheet'; link.href = '/css/cf-picker.css'; root.appendChild(link); }
    }
    var SHAPES = { voice: 'M3 6h3l4-3v10l-4-3H3zM12 5.5a3.5 3.5 0 0 1 0 5', category: 'M2 4h4l1.5 1.5H14V13H2z' };
    function shape(kind) {
        var NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
        svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('class', 'cf-pk-sigil cf-pk-shape'); svg.setAttribute('aria-hidden', 'true');
        path.setAttribute('d', SHAPES[kind]); svg.appendChild(path);
        return svg;
    }

    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }
    function label(opt) { return String(opt.textContent || '').trim().replace(/^#/, ''); }
    function kind(opt, select) {
        if (opt.dataset.kind) return opt.dataset.kind;
        if (/^#/.test(opt.textContent || '')) return 'text';
        if (select.dataset.kind) return select.dataset.kind;
        return '';
    }
    function decorate(node, opt, select) {
        var k = kind(opt, select);
        var color = opt.dataset.color;
        if (color && color !== '#000000' && color !== '0') {
            var dot = el('span', 'cf-pk-dot');
            dot.style.background = color;
            node.appendChild(dot);
        } else if (k === 'text') {
            node.appendChild(el('span', 'cf-pk-sigil', '#'));
        } else if (k === 'voice') {
            node.appendChild(shape('voice'));
        } else if (k === 'category') {
            node.appendChild(shape('category'));
        } else if (k === 'role') {
            node.appendChild(el('span', 'cf-pk-sigil', '@'));
        }
        node.appendChild(el('span', 'cf-pk-text', label(opt)));
    }
    function announce(select) {
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        // The unsaved-changes bar (cf-unsaved.js) ignores scripted events by design; a chip added or
        // removed is a real edit, so say so the way "Recommended settings" does.
        if (select.form) select.form.dispatchEvent(new CustomEvent('cf:dirty', { bubbles: true }));
    }

    /** A list with one choice that is worth a search: long, and of channels, categories, roles or time zones. */
    function longList(select) {
        if (select.hasAttribute('data-picker')) return true;
        var found = 0;
        for (var i = 0; i < select.options.length; i++) if (ID.test(select.options[i].value) || ZONE.test(select.options[i].value)) found++;
        return found > MANY;
    }

    function enhance(select) {
        if (paint.has(select) || select.hasAttribute('data-no-picker')) return;
        var single = !select.multiple;
        if (single && !longList(select)) return;
        // A copy of a row that already had its box: the box of the copy is only a picture.
        if (select.nextElementSibling && select.nextElementSibling.localName === 'cf-picker') select.nextElementSibling.remove();
        var id = 'cfpk' + (++uid);

        var box = el('div', 'cf-pk' + (single ? ' is-single' : '') + (select.classList.contains('form-select-sm') ? ' is-small' : ''));
        var host = el('cf-picker', single ? 'is-single' : '');
        if (single) ['width', 'maxWidth', 'minWidth', 'flex'].forEach(function (p) { host.style[p] = select.style[p]; });
        var root = host.attachShadow({ mode: 'open' });
        dress(root);
        root.appendChild(box);
        var chips = el('div', 'cf-pk-chips');
        var input = el('input', 'cf-pk-input');
        input.type = 'text';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.setAttribute('role', 'combobox');
        input.setAttribute('aria-autocomplete', 'list');
        input.setAttribute('aria-expanded', 'false');
        input.setAttribute('aria-controls', id + '-list');
        var lab = select.id && document.querySelector('label[for="' + CSS.escape(select.id) + '"]');
        var around = select.closest('label'), named = select.getAttribute('aria-labelledby');
        var name = select.getAttribute('aria-label') || (lab && lab.textContent.trim()) || (named && document.getElementById(named) && document.getElementById(named).textContent.trim())
            || (around && around.textContent.replace(select.textContent, '').trim()) || (single ? 'Choose one' : 'options');
        input.setAttribute('aria-label', single ? name.replace(/\s+/g, ' ') : 'Add to ' + name);
        // What describes the select stands outside of the shadow root, where the field cannot point to: its words are copied.
        var note = el('span', 'cf-pk-note');
        note.id = id + '-note';
        input.setAttribute('aria-describedby', note.id);
        box.appendChild(note);
        var list = el('ul', 'cf-pk-list');
        list.id = id + '-list';
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', name);
        list.hidden = true;
        chips.appendChild(input);
        box.appendChild(chips);
        box.appendChild(list);

        select.classList.add('cf-pk-native');
        select.setAttribute('tabindex', '-1');
        select.setAttribute('aria-hidden', 'true');
        select.insertAdjacentElement('afterend', host);
        // A <label for=select> now focuses the search box.
        if (lab) lab.addEventListener('click', function (e) { e.preventDefault(); input.focus(); });
        select.addEventListener('focus', function () { input.focus(); });

        var active = -1;
        var shown = [];
        var typed = false;   // one choice: the field holds a search, not the choice

        /** One choice: the field shows it. */
        function renderChoice() {
            var opt = select.selectedOptions[0];
            box.classList.toggle('is-disabled', !!select.disabled);
            input.disabled = !!select.disabled;
            box.classList.toggle('is-empty', !opt || opt.value === '');
            if (typed) return;
            input.value = opt ? String(opt.textContent).trim() : '';
            input.title = input.value;
        }
        function mirror() {
            var bad = select.getAttribute('aria-invalid');
            if (bad) input.setAttribute('aria-invalid', bad); else input.removeAttribute('aria-invalid');
            var ids = ((select.getAttribute('aria-describedby') || '') + ' ' + (select.getAttribute('aria-errormessage') || '')).split(/\s+/);
            note.textContent = ids.map(function (i) { var n = i && document.getElementById(i); return n ? n.textContent.trim() : ''; }).filter(Boolean).join(' ');
            if (select.required) input.setAttribute('aria-required', 'true'); else input.removeAttribute('aria-required');
        }
        function placeholder() {
            var n = select.selectedOptions.length;
            input.placeholder = n ? 'Add more…' : (select.dataset.placeholder || 'Search and add…');
        }
        function renderChips() {
            if (single) return renderChoice();
            Array.prototype.slice.call(chips.querySelectorAll('.cf-pk-chip')).forEach(function (c) { c.remove(); });
            Array.prototype.forEach.call(select.selectedOptions, function (opt) {
                var chip = el('span', 'cf-pk-chip');
                decorate(chip, opt, select);
                var x = el('button', 'cf-pk-x', '×');
                x.type = 'button';
                x.setAttribute('aria-label', 'Remove ' + label(opt));
                x.disabled = select.disabled;
                x.addEventListener('click', function (e) {
                    e.stopPropagation();
                    opt.selected = false;
                    renderChips(); announce(select);
                    if (!list.hidden) renderList();
                    input.focus();
                });
                chip.appendChild(x);
                chips.insertBefore(chip, input);
            });
            box.classList.toggle('is-disabled', !!select.disabled);
            input.disabled = !!select.disabled;
            placeholder();
        }
        function renderList() {
            var q = (single && !typed ? '' : input.value).trim().toLowerCase().replace(/^[#@]/, '');
            list.replaceChildren();
            shown = Array.prototype.filter.call(select.options, function (o) {
                return !o.disabled && !o.hidden && (single || (!o.selected && o.value !== '')) && (!q || label(o).toLowerCase().indexOf(q) !== -1);
            }).slice(0, single ? 600 : 200);
            if (active >= shown.length) active = shown.length - 1;
            var group = null;
            if (!shown.length) {
                var none = el('li', 'cf-pk-empty', q ? 'No matches' : 'Everything is already added');
                none.setAttribute('role', 'presentation');
                list.appendChild(none);
            }
            shown.forEach(function (opt, i) {
                var over = opt.parentNode.localName === 'optgroup' ? opt.parentNode.label : null;
                if (over && over !== group) { var head = el('li', 'cf-pk-group', over); head.setAttribute('role', 'presentation'); list.appendChild(head); }
                group = over;
                var li = el('li', 'cf-pk-opt');
                li.id = id + '-o' + i;
                li.setAttribute('role', 'option');
                li.setAttribute('aria-selected', (single ? opt.selected : i === active) ? 'true' : 'false');
                if (i === active) li.classList.add('is-active');
                if (single && opt.selected) li.classList.add('is-chosen');
                decorate(li, opt, select);
                li.addEventListener('mousedown', function (e) { e.preventDefault(); if (!single) pick(i); });
                if (single) li.addEventListener('click', function (e) { e.stopPropagation(); pick(i); });
                list.appendChild(li);
            });
            input.setAttribute('aria-activedescendant', active >= 0 && shown[active] ? id + '-o' + active : '');
        }
        function open() {
            if (select.disabled) return;
            var first = list.hidden;
            list.hidden = false;
            if (first) {
                var at = box.getBoundingClientRect();
                var bar = document.querySelector('.cfs-menubar');   // a phone's menu bar lies over the lower edge
                var end = window.innerHeight - (bar ? bar.offsetHeight : 0);
                box.classList.toggle('is-up', at.bottom + ROOM > end && at.top > ROOM);
                if (single && !typed) {
                    active = Array.prototype.filter.call(select.options, function (o) { return !o.disabled && !o.hidden; }).indexOf(select.selectedOptions[0]);
                    input.select();
                }
            }
            box.classList.add('is-open');
            input.setAttribute('aria-expanded', 'true');
            renderList();
            if (first) { list.scrollIntoView({ block: 'nearest' }); scrollActive(); }   // in a dialog its edge would cut the list off
        }
        function close() {
            list.hidden = true;
            box.classList.remove('is-open');
            input.setAttribute('aria-expanded', 'false');
            active = -1;
            if (typed) { typed = false; renderChoice(); }
        }
        function pick(i) {
            var opt = shown[i];
            if (!opt) return;
            if (single) {
                var same = opt.selected;
                opt.selected = true;
                typed = false;
                close();
                renderChoice();
                if (!same) announce(select);
                return;
            }
            opt.selected = true;
            input.value = '';
            active = Math.min(i, shown.length - 2);
            renderChips(); announce(select); renderList();
        }
        function scrollActive() {
            var a = list.querySelector('.is-active');
            if (a) a.scrollIntoView({ block: 'nearest' });
        }

        box.addEventListener('click', function () { input.focus(); open(); if (single && !typed) input.select(); });   // the first letter typed replaces the choice
        input.addEventListener('focus', open);
        input.addEventListener('blur', function () { setTimeout(close, 120); });
        input.addEventListener('input', function () { if (single) typed = true; active = 0; open(); });
        input.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) open(); active = Math.min(active + 1, shown.length - 1); renderList(); scrollActive(); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); renderList(); scrollActive(); }
            else if (e.key === 'Enter') { if (single) e.preventDefault(); if (!list.hidden && active >= 0) { e.preventDefault(); pick(active); } else if (single && list.hidden) open(); }
            else if (e.key === 'Escape') { if (!list.hidden) { e.preventDefault(); e.stopPropagation(); close(); } }   // only the list, not the dialog around it
            else if (!single && e.key === 'Backspace' && !input.value) {
                var sel = select.selectedOptions;
                if (sel.length) { sel[sel.length - 1].selected = false; renderChips(); announce(select); if (!list.hidden) renderList(); }
            }
        });

        // Other code changing the select (Recommended settings, form resets, rebuilt option lists).
        select.addEventListener('change', renderChips);
        var form = select.form;
        if (form) {
            form.addEventListener('reset', function () { setTimeout(renderChips, 0); });
            form.addEventListener('cf:dirty', function () { setTimeout(renderChips, 0); });
            form.addEventListener('cf:clean', function () { setTimeout(renderChips, 0); });
        }
        new MutationObserver(function () { mirror(); renderChips(); if (!list.hidden) renderList(); })
            .observe(select, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'required', 'aria-invalid', 'aria-errormessage', 'aria-describedby'] });
        paint.set(select, renderChips);

        mirror();
        renderChips();
    }

    function scan(root) {
        if (!root || !root.querySelectorAll) return;
        if (root.matches && root.matches('select')) enhance(root);
        Array.prototype.forEach.call(root.querySelectorAll('select'), enhance);
    }

    // A script that sets a value tells nobody: the box is drawn again when it is one of ours.
    function follow(proto, name, selectOf) {
        var own = Object.getOwnPropertyDescriptor(proto, name);
        if (!own || !own.set) return;
        Object.defineProperty(proto, name, { configurable: true, enumerable: own.enumerable, get: own.get, set: function (v) {
            own.set.call(this, v);
            var select = selectOf(this), draw = select && paint.get(select);
            if (draw) draw();
        } });
    }

    function start() {
        follow(HTMLSelectElement.prototype, 'value', function (s) { return s; });
        follow(HTMLSelectElement.prototype, 'selectedIndex', function (s) { return s; });
        follow(HTMLOptionElement.prototype, 'selected', function (o) { return o.closest('select'); });
        scan(document);
        new MutationObserver(function (records) {
            var filled = new Set();   // lists a script has filled
            records.forEach(function (r) { var s = r.target.closest && r.target.closest('select'); if (s) filled.add(s); });
            filled.forEach(enhance);
            records.forEach(function (r) { Array.prototype.forEach.call(r.addedNodes, function (n) { if (n.nodeType === 1) scan(n); }); });
        }).observe(document.body, { childList: true, subtree: true });
    }
    window.CFPicker = { enhance: enhance, scan: scan, longList: longList };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();
