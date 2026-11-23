/*
 * Overlay types from stream bot wave 4b, drawn on the normal overlay page (views/stream-bot/overlay.ejs). stream-bot-overlay.js
 * calls window.__sboExt[type].build(state, api) for the first state (and after a settings save) and .frame(d, api) for each
 * 'ext' frame. api = { el, clear, placed, url, widget, layer, cfg, page, base, preview, frame, every, later }.
 *
 *   leaderboard  boards (core/stream-bot/wave4b/leaderboard.js) that take turns every rotateSec seconds: title, which board and
 *                period, then place, name and value per row. Built with createElement and textContent only.
 *   widget       the host for a custom widget (core/stream-bot/wave4b/widgets.js has the threat model). The streamer's code runs
 *                ONLY in <iframe sandbox="allow-scripts"> loaded from the frame URL; this page never runs or inserts it. The frame
 *                may send one message, { cf: 1, kind: 'ready' }, from its own window; the page answers with hello (field values are
 *                in the frame's own document) and then forwards events, chat and values as plain data with postMessage. Nothing
 *                the frame sends is read beyond that one message.
 *   alertcode    the same host for an alert box with its own code (Studio Web hub): build() makes the frame, alert(a) and end(id)
 *                pass each alert and its end as plain data (CertiFried.on('alert') / 'alert_end' in the frame).
 */
(function () {
    'use strict';
    var ext = window.__sboExt = window.__sboExt || {};

    // ── Leaderboard ──
    var LB = { boards: [], at: 0, box: null, timer: null };
    function lbDraw(api) {
        var cfg = api.cfg || {};
        var box = LB.box;
        if (!box) return;
        api.clear(box);
        var b = LB.boards.length ? LB.boards[LB.at % LB.boards.length] : null;
        if (cfg.title) box.appendChild(api.el('p', 'sbx-lb-title', cfg.title));
        if (!b) { box.appendChild(api.el('p', 'sbx-lb-empty', 'Nobody yet')); return; }
        var head = api.el('p', 'sbx-lb-head');
        head.appendChild(api.el('span', 'sbx-lb-board', b.label || ''));
        if (b.period) head.appendChild(api.el('span', 'sbx-lb-period', b.period));
        box.appendChild(head);
        var list = api.el('ol', 'sbx-lb-list');
        (b.rows || []).forEach(function (r) {
            var li = api.el('li', 'sbx-lb-row' + (r.place <= 3 ? ' is-top' + r.place : ''));
            li.appendChild(api.el('span', 'sbx-lb-place', String(r.place)));
            li.appendChild(api.el('span', 'sbx-lb-name', r.name || ''));
            if (cfg.showValues !== false) li.appendChild(api.el('span', 'sbx-lb-value', r.display || ''));
            list.appendChild(li);
        });
        if (!(b.rows || []).length) list.appendChild(api.el('li', 'sbx-lb-row is-empty', 'Nobody yet'));
        box.appendChild(list);
        if (b.note) box.appendChild(api.el('p', 'sbx-lb-note', b.note));
        box.classList.remove('is-in'); void box.offsetWidth; box.classList.add('is-in');
    }
    ext.leaderboard = {
        build: function (state, api) {
            var cfg = api.cfg || {};
            LB.box = api.el('div', 'sbx-lb sbo-panel');
            LB.boards = Array.isArray(state.boards) ? state.boards : [];
            LB.at = 0;
            api.widget.appendChild(api.placed(cfg.position, LB.box, cfg.width));
            lbDraw(api);
            if (LB.boards.length > 1) api.every(function () { LB.at = (LB.at + 1) % LB.boards.length; lbDraw(api); }, Math.max(5, Number(cfg.rotateSec) || 15) * 1000);
        },
        frame: function (d, api) {
            if (!Array.isArray(d.boards)) return;
            var cur = LB.boards[LB.at] && LB.boards[LB.at].metric;
            LB.boards = d.boards;
            var i = 0;
            for (; i < LB.boards.length; i++) if (LB.boards[i].metric === cur) break;
            LB.at = i < LB.boards.length ? i : 0;
            lbDraw(api);
        },
    };

    // ── Custom widget host ──
    var WH = { frame: null, win: null, ready: false, state: null, queue: [], src: null };
    function post(msg) {
        if (!WH.win) return;
        if (!WH.ready) { if (WH.queue.length < 200) WH.queue.push(msg); return; }
        try { WH.win.postMessage(msg, '*'); } catch (e) { /* frame gone */ }
    }
    window.addEventListener('message', function (e) {
        // Only the frame this page made, and only its 'ready' note. Its origin is opaque ("null"), so it is matched by window.
        if (!WH.frame || e.source !== WH.frame.contentWindow) return;
        var m = e.data;
        if (!m || m.cf !== 1 || m.kind !== 'ready') return;
        WH.win = WH.frame.contentWindow;
        WH.ready = true;
        var st = WH.state || {};
        try { WH.win.postMessage({ cf: 1, kind: 'hello', values: st.values || {}, media: st.media || [] }, '*'); } catch (x) { return; }
        var q = WH.queue; WH.queue = [];
        q.forEach(function (msg) { try { WH.win.postMessage(msg, '*'); } catch (x) { /* gone */ } });
    });
    function makeFrame(api, title) {
        var f = document.createElement('iframe');
        f.className = 'sbx-widget-frame';
        f.setAttribute('sandbox', 'allow-scripts');
        f.setAttribute('allow', '');
        f.setAttribute('referrerpolicy', 'no-referrer');
        f.setAttribute('loading', 'eager');
        f.setAttribute('title', title);
        f.setAttribute('tabindex', '-1');
        f.src = api.frame + (api.frame.indexOf('?') < 0 ? '?' : '&') + 'v=' + Date.now().toString(36);
        WH.frame = f;
        WH.win = f.contentWindow;
        api.widget.appendChild(f);
    }
    ext.alertcode = {
        build: function (state, api) {
            WH.state = state || {};
            WH.ready = false; WH.queue = []; WH.win = null; WH.frame = null;
            if (!api.frame) return;
            makeFrame(api, 'Alert box');
        },
        active: function () { return !!WH.frame; },
        alert: function (a) { post({ cf: 1, kind: 'alert', alert: a }); },
        end: function (id) { post({ cf: 1, kind: 'alert_end', alert_end: { id: String(id || '') } }); },
    };
    ext.widget = {
        build: function (state, api) {
            var cfg = api.cfg || {};
            WH.state = state || {};
            WH.ready = false; WH.queue = []; WH.win = null;
            if (cfg.blocked || state.blocked || !api.frame) {
                WH.frame = null;
                if (api.preview) api.widget.appendChild(api.placed('center', api.el('p', 'sbo-blocked sbo-panel', cfg.blocked || state.blocked ? 'This widget is switched off.' : 'This widget could not be loaded.')));
                return;
            }
            var f = document.createElement('iframe');
            f.className = 'sbx-widget-frame';
            f.setAttribute('sandbox', 'allow-scripts');
            f.setAttribute('allow', '');
            f.setAttribute('referrerpolicy', 'no-referrer');
            f.setAttribute('loading', 'eager');
            f.setAttribute('title', 'Custom widget');
            f.setAttribute('tabindex', '-1');
            // A fresh address after each settings save, so the frame loads the saved code.
            f.src = api.frame + (api.frame.indexOf('?') < 0 ? '?' : '&') + 'v=' + Date.now().toString(36);
            WH.frame = f;
            WH.win = f.contentWindow;
            api.widget.appendChild(f);
        },
        frame: function (d) {
            if (!d || d.cf !== 1 || typeof d.kind !== 'string') return;
            post(d);
        },
    };
})();
