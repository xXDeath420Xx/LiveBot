/*
 * Studio Web hub part 2 (2026-11-22): the helpers the Chat filters, Giveaways, Stats, Stream labels and Tip links pages share
 * (views/partials/studio-web-page-open.ejs). window.SW = { el, call, notice, state, copy, fmt }. Text from the server is only
 * ever written with textContent. CSRF: /js/csrf.js adds the token to same-origin writes.
 */
(function () {
    'use strict';
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; }
    function call(method, url, body) {
        var o = { method: method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
        if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
        return fetch(url, o).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, status: r.status, data: d || {} }; });
        }).catch(function () { return { ok: false, status: 0, data: { message: 'The connection failed. Try again.' } }; });
    }
    function errorOf(r, fallback) { return (r.data && (r.data.message || (r.data.errors && r.data.errors[0]) || (typeof r.data.error === 'string' && r.data.error.length > 20 ? r.data.error : null))) || fallback; }
    function notice(text) {
        var b = document.getElementById('sw-msg');
        if (!b) return;
        document.getElementById('sw-msg-text').textContent = text || '';
        b.hidden = !text;
    }
    function status(id, text, kind) {
        var n = document.getElementById(id);
        if (!n) return;
        n.textContent = text || '';
        n.classList.toggle('is-ok', kind === 'ok');
        n.classList.toggle('is-bad', kind === 'bad');
    }
    function state(box, title, desc) {
        box.textContent = '';
        var s = el('div', 'cf-state cf-state--compact');
        s.appendChild(el('p', 'cf-state-title', title));
        if (desc) s.appendChild(el('p', 'cf-state-desc', desc));
        box.appendChild(s);
    }
    function copy(input) {
        if (!input) return;
        var done = function () { notice('Copied.'); setTimeout(function () { notice(''); }, 2000); };
        if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(input.value).then(done, function () { input.select(); });
        else { input.select(); try { document.execCommand('copy'); done(); } catch (e) { /* the text stays selected */ } }
    }
    document.addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-copy]');
        if (b) copy(document.getElementById(b.getAttribute('data-copy')));
    });
    var nf = new Intl.NumberFormat('en-US');
    function money(amount, currency) {
        var a = Number(amount) || 0;
        var s = a.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(a) ? 0 : 2, maximumFractionDigits: 2 });
        return /^[A-Z]{3}$/.test(currency || '') ? s + ' ' + currency : s;
    }
    function when(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        return isNaN(d) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }
    window.SW = { el: el, call: call, errorOf: errorOf, notice: notice, status: status, state: state, copy: copy, num: function (n) { return nf.format(Number(n) || 0); }, money: money, when: when };
})();
