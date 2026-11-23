/*
 * The layout editor (views/stream-bot/overlay-edit.ejs, type `layout`; Studio Web hub, /studio/web/layout/:id): boxes on a
 * scaled 1920×1080 canvas, one per overlay, moved by dragging (pointer events) or the arrow keys and resized from the corner
 * handle or with Alt + arrows; the fields below edit the chosen box exactly. The boxes go into the saved settings through
 * window.sboExtraCollect (stream-bot-overlays.js collect()); the server checks them again (overlays/config.js cleanLayout).
 * Built with createElement and textContent only.
 */
(function () {
    'use strict';
    var canvas = document.getElementById('sbo-lay-canvas');
    var dataEl = document.getElementById('sbo-edit-data');
    if (!canvas || !dataEl) return;
    var D;
    try { D = JSON.parse(dataEl.textContent) || {}; } catch (e) { return; }
    var W = 1920, H = 1080, MIN = 40, MAX_ITEMS = 16;
    var choices = Array.isArray(D.choices) ? D.choices : [];
    var byId = {};
    choices.forEach(function (c) { byId[c.id] = c; });
    var items = ((D.config && D.config.items) || []).filter(function (it) { return byId[it.overlayId]; }).map(function (it) {
        return { overlayId: it.overlayId, x: it.x, y: it.y, w: it.w, h: it.h, pos: it.pos || 'center' };
    });
    var sel = -1;
    var $ = function (id) { return document.getElementById(id); };
    var props = $('sbo-lay-props');
    var status = function (t) { var n = $('sbo-lay-status'); if (n) n.textContent = t || ''; };

    function clampItem(it) {
        it.w = Math.round(Math.min(W, Math.max(MIN, Number(it.w) || MIN)));
        it.h = Math.round(Math.min(H, Math.max(MIN, Number(it.h) || MIN)));
        it.x = Math.round(Math.min(W - it.w, Math.max(0, Number(it.x) || 0)));
        it.y = Math.round(Math.min(H - it.h, Math.max(0, Number(it.y) || 0)));
    }
    function scale() { return canvas.clientWidth / W || 0.25; }
    function nameOf(it) { var c = byId[it.overlayId]; return c ? c.name + ' (' + c.typeLabel + ')' : 'Overlay'; }

    function draw() {
        canvas.textContent = '';
        var k = scale();
        items.forEach(function (it, i) {
            var b = document.createElement('div');
            b.className = 'sbo-lay-box' + (i === sel ? ' is-on' : '');
            b.style.left = (it.x * k) + 'px';
            b.style.top = (it.y * k) + 'px';
            b.style.width = (it.w * k) + 'px';
            b.style.height = (it.h * k) + 'px';
            b.style.zIndex = String(i + 1);
            b.tabIndex = 0;
            b.setAttribute('role', 'button');
            b.setAttribute('aria-pressed', i === sel ? 'true' : 'false');
            b.setAttribute('aria-label', nameOf(it) + ', left ' + it.x + ', top ' + it.y + ', ' + it.w + ' by ' + it.h);
            var label = document.createElement('span');
            label.className = 'sbo-lay-label';
            label.textContent = nameOf(it);
            b.appendChild(label);
            var size = document.createElement('span');
            size.className = 'sbo-lay-size';
            size.textContent = it.w + ' × ' + it.h;
            b.appendChild(size);
            var grip = document.createElement('span');
            grip.className = 'sbo-lay-grip';
            grip.setAttribute('aria-hidden', 'true');
            b.appendChild(grip);
            b.addEventListener('pointerdown', function (e) { startDrag(e, i, e.target === grip ? 'size' : 'move'); });
            b.addEventListener('keydown', function (e) { keys(e, i); });
            b.addEventListener('focus', function () { if (sel !== i) choose(i, true); });
            canvas.appendChild(b);
        });
        canvas.style.height = Math.round(H * scale()) + 'px';
    }
    function fields() {
        var it = items[sel];
        props.classList.toggle('is-off', !it);
        Array.prototype.forEach.call(props.querySelectorAll('input, select, button'), function (n) { n.disabled = !it; });
        $('sbo-lay-sel').textContent = it ? nameOf(it) : 'No box chosen';
        ['x', 'y', 'w', 'h'].forEach(function (k) { $('sbo-lay-' + k).value = it ? it[k] : ''; });
        $('sbo-lay-pos').value = it ? it.pos : 'center';
    }
    function choose(i, keepFocus) {
        sel = i;
        draw();
        fields();
        if (keepFocus && canvas.children[i]) canvas.children[i].focus();
    }

    // dragging and resizing, in canvas px
    var drag = null;
    function startDrag(e, i, mode) {
        if (e.button !== 0) return;
        e.preventDefault();
        if (sel !== i) choose(i, false);
        var it = items[i];
        drag = { i: i, mode: mode, sx: e.clientX, sy: e.clientY, x: it.x, y: it.y, w: it.w, h: it.h, id: e.pointerId };
        try { canvas.setPointerCapture(e.pointerId); } catch (x) { /* old browser */ }
    }
    canvas.addEventListener('pointermove', function (e) {
        if (!drag) return;
        var k = scale();
        var dx = (e.clientX - drag.sx) / k, dy = (e.clientY - drag.sy) / k;
        var it = items[drag.i];
        if (drag.mode === 'move') { it.x = drag.x + dx; it.y = drag.y + dy; } else { it.w = drag.w + dx; it.h = drag.h + dy; }
        // snap to a 10 px grid; clampItem keeps the box on the canvas
        ['x', 'y', 'w', 'h'].forEach(function (p) { it[p] = Math.round(it[p] / 10) * 10; });
        clampItem(it);
        draw();
        fields();
    });
    function endDrag() {
        if (!drag) return;
        var i = drag.i;
        drag = null;
        status('Moved. Save to keep it.');
        if (canvas.children[i]) canvas.children[i].focus();
    }
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerdown', function (e) { if (e.target === canvas) { sel = -1; draw(); fields(); } });

    function keys(e, i) {
        var step = e.shiftKey ? 50 : 10;
        var it = items[i];
        var d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
        if (d) {
            e.preventDefault();
            if (e.altKey) { it.w += d[0]; it.h += d[1]; } else { it.x += d[0]; it.y += d[1]; }
            clampItem(it);
            choose(i, true);
            status(nameOf(it) + ': left ' + it.x + ', top ' + it.y + ', ' + it.w + ' by ' + it.h + '.');
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            remove(i);
        }
    }
    function remove(i) {
        if (i < 0 || !items[i]) return;
        var name = nameOf(items[i]);
        items.splice(i, 1);
        sel = -1;
        draw();
        fields();
        status(name + ' removed. Save to keep it.');
    }

    ['x', 'y', 'w', 'h'].forEach(function (k) {
        $('sbo-lay-' + k).addEventListener('change', function () {
            var it = items[sel];
            if (!it) return;
            it[k] = Number(this.value);
            clampItem(it);
            draw();
            fields();
        });
    });
    $('sbo-lay-pos').addEventListener('change', function () { if (items[sel]) items[sel].pos = this.value; });
    $('sbo-lay-remove').addEventListener('click', function () { remove(sel); });
    $('sbo-lay-front').addEventListener('click', function () {
        if (sel < 0) return;
        var it = items.splice(sel, 1)[0];
        items.push(it);
        choose(items.length - 1, false);
        status(nameOf(it) + ' is in front now.');
    });

    // add an overlay: a sensible starting size by kind, placed where it does not cover the last box
    var SIZE = { alerts: [1920, 1080], scene: [1920, 1080], canvas: [1920, 1080], credits: [1920, 1080], emotewall: [1920, 1080], widget: [1920, 1080],
        chat: [520, 640], events: [520, 420], goal: [800, 140], train: [800, 160], poll: [600, 400], labels: [520, 260], leaderboard: [520, 420] };
    var add = $('sbo-lay-add');
    choices.forEach(function (c) { var o = document.createElement('option'); o.value = String(c.id); o.textContent = c.name + ' (' + c.typeLabel + ')'; add.appendChild(o); });
    if (!choices.length) { var o = document.createElement('option'); o.value = ''; o.textContent = 'No other overlays yet'; add.appendChild(o); add.disabled = true; $('sbo-lay-add-btn').disabled = true; }
    $('sbo-lay-add-btn').addEventListener('click', function () {
        var c = byId[add.value];
        if (!c) return;
        if (items.length >= MAX_ITEMS) { status('A layout holds at most ' + MAX_ITEMS + ' boxes.'); return; }
        var s = SIZE[c.type] || [480, 240];
        var n = items.length;
        var it = { overlayId: c.id, w: s[0], h: s[1], x: s[0] >= W ? 0 : 48 + (n % 6) * 40, y: s[1] >= H ? 0 : 48 + (n % 6) * 40, pos: 'center' };
        clampItem(it);
        items.push(it);
        choose(items.length - 1, true);
        status(c.name + ' added. Save to keep it.');
    });

    window.sboExtraCollect = function (cfg) {
        cfg.items = items.map(function (it) { return { overlayId: it.overlayId, x: it.x, y: it.y, w: it.w, h: it.h, pos: it.pos }; });
    };
    window.addEventListener('resize', draw);
    draw();
    fields();
})();
