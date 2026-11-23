/*
 * Overlay effects (stream bot wave 4, core/stream-bot/wave4/overlay-fx.js): chat highlight, confetti, shoutout card, countdown
 * and wheel, on the Text and media overlay or the alert box. Loaded by views/stream-bot/overlay.ejs after
 * stream-bot-overlay.js, which hands every action frame it does not draw itself to window.__sboFx.show(frame, api).
 * Every element is built with createElement and textContent; pictures come from this server's image route only.
 */
(function () {
    'use strict';
    var countdowns = {};   // name -> { node, time, frame, timer }
    var PALETTE = ['#b4e04f', '#4cc9f0', '#f72585', '#ffd166', '#7209b7', '#06d6a0', '#ef476f', '#118ab2'];
    var reduced = false;
    try { reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* old browser */ }

    function hms(s) {
        s = Math.max(0, Math.round(s));
        var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
        return (h ? h + ':' + (m < 10 ? '0' : '') + m : String(m)) + ':' + (x < 10 ? '0' : '') + x;
    }
    function after(ms, fn) { return setTimeout(fn, Math.max(0, ms)); }
    function clamp(n, lo, hi, d) { n = Number(n); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; }

    function highlight(p, api) {
        var card = api.el('div', 'sbx-card sbx-highlight sbo-in--rise');
        card.appendChild(api.el('p', 'sbx-hl-name', p.name || ''));
        card.appendChild(api.el('p', 'sbx-hl-text', p.text || ''));
        var node = api.placed(p.position || 'bottom-left', card);
        api.layer.appendChild(node);
        after(clamp(p.durationMs, 1000, 60000, 8000), function () { api.leave(node); });
    }

    function shoutout(p, api) {
        var card = api.el('div', 'sbx-card sbx-so sbo-in--pop');
        if (p.avatar && /^img\/tw-pic\/[A-Za-z0-9_.-]{1,170}$/.test(p.avatar)) {
            var img = api.el('img', 'sbx-so-pic');
            img.alt = '';
            img.src = api.url(p.avatar);
            img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
            card.appendChild(img);
        }
        var text = api.el('div', 'sbx-so-text');
        text.appendChild(api.el('p', 'sbx-so-kicker', 'Go check out'));
        text.appendChild(api.el('p', 'sbx-so-name', p.name || p.login || ''));
        if (p.line) text.appendChild(api.el('p', 'sbx-so-line', p.line));
        if (p.url) text.appendChild(api.el('p', 'sbx-so-url', p.url));
        card.appendChild(text);
        var node = api.placed(p.position || 'center', card);
        api.layer.appendChild(node);
        after(clamp(p.durationMs, 3000, 60000, 10000), function () { api.leave(node); });
    }

    function confetti(p, api) {
        var c = document.createElement('canvas');
        c.className = 'sbx-confetti';
        c.width = 1920; c.height = 1080;
        api.layer.appendChild(c);
        var ctx = c.getContext('2d');
        if (!ctx) { c.parentNode.removeChild(c); return; }
        var colors = String(p.colors || '').split(/[\s,]+/).filter(function (x) { return /^#[0-9a-f]{6}$/i.test(x); });
        if (!colors.length) colors = PALETTE;
        var n = clamp(p.count, 20, 400, 160);
        var rain = p.style === 'rain';
        var bits = [];
        for (var i = 0; i < n; i++) {
            var a = Math.random() * Math.PI * 2, sp = 6 + Math.random() * 14;
            bits.push({
                x: rain ? Math.random() * 1920 : 960, y: rain ? -20 - Math.random() * 400 : 600,
                vx: rain ? (Math.random() - 0.5) * 2 : Math.cos(a) * sp, vy: rain ? 2 + Math.random() * 4 : Math.sin(a) * sp - 8,
                w: 8 + Math.random() * 10, h: 5 + Math.random() * 7, r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.3, color: colors[i % colors.length],
            });
        }
        var until = Date.now() + clamp(p.durationMs, 1000, 20000, 4000);
        var gone = false;
        function frame() {
            if (gone) return;
            ctx.clearRect(0, 0, 1920, 1080);
            var alive = 0, stop = Date.now() > until;
            for (var j = 0; j < bits.length; j++) {
                var b = bits[j];
                b.vy += rain ? 0.05 : 0.35; b.vx *= 0.99; b.x += b.vx; b.y += b.vy; b.r += b.vr;
                if (b.y > 1120) { if (rain && !stop) { b.y = -20; b.x = Math.random() * 1920; b.vy = 2 + Math.random() * 4; } else continue; }
                alive++;
                ctx.save(); ctx.translate(b.x, b.y); ctx.rotate(b.r); ctx.fillStyle = b.color; ctx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h); ctx.restore();
            }
            if (!alive || Date.now() > until + 6000) { gone = true; if (c.parentNode) c.parentNode.removeChild(c); return; }
            window.requestAnimationFrame(frame);
        }
        if (reduced) { after(10, function () { if (c.parentNode) c.parentNode.removeChild(c); }); return; }
        window.requestAnimationFrame(frame);
    }

    function countdown(p, api) {
        var name = String(p.name || 'countdown');
        var cd = countdowns[name];
        if (p.state === 'cleared') {
            if (cd) { clearInterval(cd.timer); api.leave(cd.node); delete countdowns[name]; }
            return;
        }
        if (!cd) {
            var box = api.el('div', 'sbx-card sbx-cd sbx-cd--' + (['small', 'medium', 'large'].indexOf(p.size) >= 0 ? p.size : 'medium') + ' sbo-in--fade');
            var label = api.el('p', 'sbx-cd-label');
            var time = api.el('p', 'sbx-cd-time');
            box.appendChild(label); box.appendChild(time);
            var node = api.placed(p.position || 'top', box);
            api.layer.appendChild(node);
            cd = countdowns[name] = { node: node, label: label, time: time, frame: p, timer: null };
        }
        clearInterval(cd.timer);
        cd.frame = p;
        cd.label.textContent = p.label || '';
        cd.label.style.display = p.label ? '' : 'none';
        var ends = p.endsAt ? Date.parse(p.endsAt) : NaN;
        // Wave A stopwatch (core/stream-bot/channel-basics/steps.js): the same card counting up, with the last lap under it.
        var from = p.up && p.startedAt ? Date.parse(p.startedAt) : NaN;
        var draw = p.up ? function () {
            var up = p.state === 'paused' || !isFinite(from) ? Number(p.left) || 0 : (Date.now() - from) / 1000;
            cd.time.textContent = hms(up) + (p.lap ? '  ·  lap ' + p.lap : '');
        } : function () {
            var left = p.state === 'paused' || !isFinite(ends) ? Number(p.left) || 0 : (ends - Date.now()) / 1000;
            if (left <= 0 && p.state !== 'paused') {
                clearInterval(cd.timer);
                if (p.endText) { cd.time.textContent = p.endText; cd.node.classList.add('sbx-cd--done'); }
                else { var gone = cd; delete countdowns[name]; api.leave(gone.node); }
                return;
            }
            cd.time.textContent = hms(left);
        };
        draw();
        cd.node.classList.toggle('sbx-cd--paused', p.state === 'paused');
        if (p.state !== 'paused') cd.timer = setInterval(draw, 250);
    }

    function wheel(p, api) {
        var labels = Array.isArray(p.segments) ? p.segments.slice(0, 24).map(function (x) { return String(x).slice(0, 60); }) : [];
        if (labels.length < 2) return false;
        var size = 640;
        var box = api.el('div', 'sbx-wheel sbo-in--pop');
        if (p.title) box.appendChild(api.el('p', 'sbx-wheel-title', p.title));
        var holder = api.el('div', 'sbx-wheel-holder');
        var c = document.createElement('canvas');
        c.width = size; c.height = size; c.className = 'sbx-wheel-disc';
        var ctx = c.getContext('2d');
        if (!ctx) return false;
        var seg = (Math.PI * 2) / labels.length;
        for (var i = 0; i < labels.length; i++) {
            var a0 = -Math.PI / 2 + i * seg;
            ctx.beginPath(); ctx.moveTo(size / 2, size / 2); ctx.arc(size / 2, size / 2, size / 2 - 4, a0, a0 + seg); ctx.closePath();
            ctx.fillStyle = PALETTE[i % PALETTE.length]; ctx.fill();
            ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 3; ctx.stroke();
            ctx.save(); ctx.translate(size / 2, size / 2); ctx.rotate(a0 + seg / 2);
            ctx.fillStyle = '#111'; ctx.font = '600 ' + (labels.length > 12 ? 18 : 24) + 'px "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
            var t = labels[i].length > 22 ? labels[i].slice(0, 21) + '…' : labels[i];
            ctx.fillText(t, size / 2 - 22, 0); ctx.restore();
        }
        holder.appendChild(c);
        holder.appendChild(api.el('div', 'sbx-wheel-pointer'));
        box.appendChild(holder);
        var result = api.el('p', 'sbx-wheel-result');
        box.appendChild(result);
        var node = api.placed(p.position || 'center', box);
        api.layer.appendChild(node);
        var idx = Math.max(0, Math.min(labels.length - 1, Math.round(Number(p.index) || 0)));
        var segDeg = 360 / labels.length;
        var jitter = (Math.random() - 0.5) * segDeg * 0.6;
        var turn = 360 * 6 - (idx + 0.5) * segDeg + jitter;
        var ms = clamp(p.spinMs, 2000, 15000, 6000);
        c.style.transition = reduced ? 'none' : 'transform ' + ms + 'ms cubic-bezier(0.12, 0.7, 0.12, 1)';
        window.requestAnimationFrame(function () { window.requestAnimationFrame(function () { c.style.transform = 'rotate(' + turn + 'deg)'; }); });
        after(reduced ? 300 : ms + 150, function () {
            result.textContent = labels[idx];
            box.classList.add('sbx-wheel--done');
            after(6000, function () { api.leave(node); });
        });
        return true;
    }

    window.__sboFx = {
        show: function (frame, api) {
            var p = frame.params || {};
            try {
                switch (frame.action) {
                    case 'overlay.highlight': highlight(p, api); break;
                    case 'overlay.shoutout': shoutout(p, api); break;
                    case 'overlay.confetti': confetti(p, api); break;
                    case 'overlay.countdown': countdown(p, api); break;
                    case 'overlay.wheel': if (wheel(p, api) === false) { api.report(frame.id, false, 'the wheel needs two segments'); return true; } break;
                    default: return false;
                }
            } catch (e) { api.report(frame.id, false, 'could not draw it'); return true; }
            api.report(frame.id, true);
            return true;
        },
    };
})();
