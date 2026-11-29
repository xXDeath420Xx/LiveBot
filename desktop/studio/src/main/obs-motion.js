'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #57): "OBS: move, scale, fade or animate" (step obs.tween, capability 'obsmotion').
 *
 *   validateTween(p) → { ok, value, error }
 *     p = { what: 'transform' | 'opacity' | 'filter', scene ('' = the scene on air), source, durationMs (0-30000, default 1000),
 *           easing (easing.js EASINGS, default sine_in_out), fps (10-60, default 30), mode: 'to' | 'by' (default 'to'),
 *           transform: positionX, positionY, scaleX, scaleY, rotation, cropLeft, cropRight, cropTop, cropBottom ('' = keep)
 *           opacity:   filter (a Colour Correction filter on the source), to (0-100 %), from ('' = its value now)
 *           filter:    filter, setting (a number setting of that filter, such as "opacity" or "radius"), to, from ('' = now) }
 *   createMotion({ obs, now, sleep }) → { run(params) → result, cancelAll() }
 *     A new animation of the same thing (source + what + filter) stops the one running: it answers { stopped: true }.
 *     Each frame is a SetSceneItemTransform or a SetSourceFilterSettings (overlay) request; the last frame always lands on
 *     the target value. The step is answered when the animation ends.
 *
 * Reasons: obs_not_connected, bad_params, scene_not_found, source_not_found, filter_not_found, not_a_number_setting.
 */
const { EASINGS, ease, lerp, frames } = require('./easing');

const TRANSFORM_KEYS = Object.freeze(['positionX', 'positionY', 'scaleX', 'scaleY', 'rotation', 'cropLeft', 'cropRight', 'cropTop', 'cropBottom']);
const LIMIT = Object.freeze({ position: 100000, scale: 100, crop: 100000, rotation: 36000, durationMs: 30000 });
const err = (code, message) => Object.assign(new Error(message || code), { code });
const name = (v) => String(v ?? '').trim().slice(0, 256);

function num(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(String(v).trim().replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
}

function limitFor(k) {
    if (k.startsWith('position')) return LIMIT.position;
    if (k.startsWith('scale')) return LIMIT.scale;
    if (k.startsWith('crop')) return LIMIT.crop;
    return LIMIT.rotation;
}

function validateTween(p = {}) {
    const what = ['transform', 'opacity', 'filter'].includes(p.what) ? p.what : 'transform';
    const source = name(p.source);
    if (!source) return { ok: false, error: 'Name the source.' };
    const d = num(p.durationMs ?? 1000);
    if (d === null || Number.isNaN(d) || d < 0 || d > LIMIT.durationMs) return { ok: false, error: 'The time is 0 to 30000 ms.' };
    const easing = EASINGS.includes(p.easing) ? p.easing : 'sine_in_out';
    const fps = Math.min(60, Math.max(10, Math.round(num(p.fps ?? 30) || 30)));
    const mode = p.mode === 'by' ? 'by' : 'to';
    const out = { what, scene: name(p.scene), source, durationMs: Math.round(d), easing, fps, mode };
    if (what === 'transform') {
        const t = {};
        const src = p.transform && typeof p.transform === 'object' ? p.transform : p;
        for (const k of TRANSFORM_KEYS) {
            const v = num(src[k]);
            if (v === null) continue;
            if (Number.isNaN(v) || Math.abs(v) > limitFor(k)) return { ok: false, error: `${k} is not a usable number.` };
            if (mode === 'to' && k.startsWith('scale') && v <= 0) return { ok: false, error: 'A scale must be above 0.' };
            if (mode === 'to' && k.startsWith('crop') && v < 0) return { ok: false, error: 'A crop cannot be below 0.' };
            t[k] = v;
        }
        if (!Object.keys(t).length) return { ok: false, error: 'Set at least one value to animate.' };
        out.transform = t;
        return { ok: true, value: out };
    }
    out.filter = name(p.filter);
    if (!out.filter) return { ok: false, error: 'Name the filter.' };
    if (what === 'filter') {
        out.setting = String(p.setting ?? '').trim().slice(0, 100);
        if (!/^[A-Za-z0-9_.-]{1,100}$/.test(out.setting)) return { ok: false, error: 'Name the filter setting, such as opacity.' };
    }
    const to = num(p.to);
    if (to === null || Number.isNaN(to) || Math.abs(to) > 1e7) return { ok: false, error: 'Enter the value to end on.' };
    if (what === 'opacity' && mode === 'to' && (to < 0 || to > 100)) return { ok: false, error: 'The opacity is 0 to 100 %.' };
    out.to = to;
    const from = num(p.from);
    if (Number.isNaN(from)) return { ok: false, error: 'The start value is not a number.' };
    out.from = from;
    return { ok: true, value: out };
}

const clampTransform = (k, v) => {
    if (k.startsWith('scale')) return Math.max(0.0001, v);
    if (k.startsWith('crop')) return Math.max(0, Math.round(v));
    return v;
};

function createMotion({ obs, now = () => Date.now(), sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }) } = {}) {
    const running = new Map();   // key -> token

    async function sceneOf(scene) {
        if (scene) return scene;
        const r = await obs.call('GetCurrentProgramScene');
        return r?.currentProgramSceneName || r?.sceneName;
    }

    async function animate(key, v, apply, from, to) {
        const token = {};
        const prev = running.get(key);
        if (prev) prev.stopped = true;
        running.set(key, token);
        const start = now();
        let last = null;
        try {
            for (const t of frames(v.durationMs, v.fps)) {
                if (token.stopped) return { stopped: true };
                const due = start + t * v.durationMs;
                const wait = due - now();
                if (wait > 0) await sleep(wait);
                if (token.stopped) return { stopped: true };
                const p = ease(v.easing, t);
                last = Object.fromEntries(Object.keys(to).map((k) => [k, lerp(from[k], to[k], p)]));
                await apply(last);
            }
        } finally {
            if (running.get(key) === token) running.delete(key);
        }
        return { stopped: false, values: last, frames: frames(v.durationMs, v.fps).length };
    }

    async function run(params = {}) {
        const check = validateTween(params);
        if (!check.ok) throw err('bad_params', check.error);
        const v = check.value;
        if (v.what === 'transform') {
            const sceneName = await sceneOf(v.scene);
            let id;
            try { ({ sceneItemId: id } = await obs.call('GetSceneItemId', { sceneName, sourceName: v.source })); } catch (e) { throw err(e.code === 'obs_not_connected' ? e.code : 'source_not_found', `${v.source} is not in ${sceneName}`); }
            const cur = (await obs.call('GetSceneItemTransform', { sceneName, sceneItemId: id }))?.sceneItemTransform || {};
            const from = {};
            const to = {};
            for (const [k, x] of Object.entries(v.transform)) {
                from[k] = Number(cur[k]) || (k.startsWith('scale') ? 1 : 0);
                to[k] = v.mode === 'by' ? from[k] + x : x;
            }
            const r = await animate(`t|${sceneName}|${id}`, v, (vals) => obs.call('SetSceneItemTransform', { sceneName, sceneItemId: id,
                sceneItemTransform: Object.fromEntries(Object.entries(vals).map(([k, x]) => [k, clampTransform(k, x)])) }), from, to);
            return { scene: sceneName, source: v.source, ...r };
        }
        let f;
        try { f = await obs.call('GetSourceFilter', { sourceName: v.source, filterName: v.filter }); } catch (e) { throw err(e.code === 'obs_not_connected' ? e.code : 'filter_not_found', `${v.filter} is not a filter on ${v.source}`); }
        let setting = v.setting;
        let scale = 1;
        if (v.what === 'opacity') {
            setting = 'opacity';
            // Colour Correction: OBS 28+ (color_filter_v2) keeps opacity as 0.0-1.0, the old color_filter as 0-100.
            scale = String(f?.filterKind || '').endsWith('_v2') || f?.filterKind === undefined ? 0.01 : 1;
        }
        const now1 = Number(f?.filterSettings?.[setting]);
        const have = Number.isFinite(now1) ? now1 : (v.what === 'opacity' ? 100 * scale : null);
        if (have === null && v.from === null) throw err('not_a_number_setting', `${setting} has no number value on ${v.filter}; enter a start value`);
        const fromV = v.from !== null ? v.from * scale : have;
        const toV = v.mode === 'by' ? fromV + v.to * scale : v.to * scale;
        const r = await animate(`f|${v.source}|${v.filter}|${setting}`, v, (vals) => obs.call('SetSourceFilterSettings', {
            sourceName: v.source, filterName: v.filter, filterSettings: { [setting]: vals.x }, overlay: true }), { x: fromV }, { x: toV });
        return { source: v.source, filter: v.filter, setting, ...r };
    }

    return {
        run,
        cancelAll() { for (const t of running.values()) t.stopped = true; running.clear(); },
        get running() { return running.size; },
    };
}

module.exports = { validateTween, createMotion, TRANSFORM_KEYS };
