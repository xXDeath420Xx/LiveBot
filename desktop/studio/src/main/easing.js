'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #57): easing curves for "OBS: move, scale, fade or animate" (obs-motion.js). Pure maths.
 *
 *   EASINGS                 the names the step offers
 *   ease(name, t) → number  t in 0..1 (clamped) → progress; 0 at t = 0 and 1 at t = 1 for every curve. back and elastic
 *                           overshoot on the way (below 0 or above 1), bounce stays in 0..1.
 *   lerp(a, b, p)           a + (b - a) * p
 *   frames(durationMs, fps) → [t0 .. 1]   the moments (as 0..1) a tween of that length sets a value, always ending on 1
 */
const PI = Math.PI;
const c1 = 1.70158;
const c2 = c1 * 1.525;
const c3 = c1 + 1;
const c4 = (2 * PI) / 3;
const c5 = (2 * PI) / 4.5;

function bounceOut(t) {
    const n = 7.5625;
    const d = 2.75;
    if (t < 1 / d) return n * t * t;
    if (t < 2 / d) { const x = t - 1.5 / d; return n * x * x + 0.75; }
    if (t < 2.5 / d) { const x = t - 2.25 / d; return n * x * x + 0.9375; }
    const x = t - 2.625 / d;
    return n * x * x + 0.984375;
}

const CURVES = Object.freeze({
    linear: (t) => t,
    quad_in: (t) => t * t,
    quad_out: (t) => 1 - (1 - t) * (1 - t),
    quad_in_out: (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2),
    cubic_in: (t) => t ** 3,
    cubic_out: (t) => 1 - (1 - t) ** 3,
    cubic_in_out: (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2),
    sine_in: (t) => 1 - Math.cos((t * PI) / 2),
    sine_out: (t) => Math.sin((t * PI) / 2),
    sine_in_out: (t) => -(Math.cos(PI * t) - 1) / 2,
    back_in: (t) => c3 * t ** 3 - c1 * t * t,
    back_out: (t) => 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2,
    back_in_out: (t) => (t < 0.5 ? ((2 * t) ** 2 * ((c2 + 1) * 2 * t - c2)) / 2 : ((2 * t - 2) ** 2 * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2),
    bounce_out: bounceOut,
    bounce_in: (t) => 1 - bounceOut(1 - t),
    bounce_in_out: (t) => (t < 0.5 ? (1 - bounceOut(1 - 2 * t)) / 2 : (1 + bounceOut(2 * t - 1)) / 2),
    elastic_out: (t) => (t === 0 ? 0 : t === 1 ? 1 : 2 ** (-10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1),
    elastic_in: (t) => (t === 0 ? 0 : t === 1 ? 1 : -(2 ** (10 * t - 10)) * Math.sin((t * 10 - 10.75) * c4)),
    elastic_in_out: (t) => (t === 0 ? 0 : t === 1 ? 1 : t < 0.5
        ? -(2 ** (20 * t - 10) * Math.sin((20 * t - 11.125) * c5)) / 2
        : (2 ** (-20 * t + 10) * Math.sin((20 * t - 11.125) * c5)) / 2 + 1),
});
const EASINGS = Object.freeze(Object.keys(CURVES));

function ease(name, t) {
    const f = CURVES[name] || CURVES.linear;
    const x = Math.min(1, Math.max(0, Number(t) || 0));
    if (x === 0) return 0;
    if (x === 1) return 1;
    return f(x);
}

const lerp = (a, b, p) => a + (b - a) * p;

function frames(durationMs, fps = 30) {
    const ms = Math.max(0, Number(durationMs) || 0);
    const rate = Math.min(60, Math.max(5, Number(fps) || 30));
    const n = Math.max(1, Math.round((ms / 1000) * rate));
    return Array.from({ length: n }, (_, i) => (i + 1) / n);
}

module.exports = { EASINGS, ease, lerp, frames };
