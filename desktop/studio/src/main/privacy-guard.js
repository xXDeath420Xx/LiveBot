'use strict';
/*
 * Studio 0.2.30: the privacy guard. A capture source (the owner's "Video Capture Device": the Xbox through a virtual
 * camera) can show a dashboard or profile screen with a real name or email. While OBS streams or records, Studio reads
 * the text in the watched sources every few seconds and hides a source the moment one of the streamer's private words
 * shows up in it.
 *
 * How:
 *   - Off by default (Tools tab). Settings (config tools.privacy): enabled, words (the private words and phrases), sources
 *     (OBS source names to watch, default "Video Capture Device"), everySec (default 3, at least 2), hidden (the scene items
 *     the guard hid, kept so a restart of Studio can still show them again).
 *   - The words stay in the local settings only: never sent to CertiFried, never in the window's state (the Tools tab asks
 *     for them with its own call when the streamer edits them), never logged. Logs and activity lines name only the source.
 *     The text read from a picture is matched here and dropped; it is never logged or kept.
 *   - Runs only while OBS is streaming or recording, and only for watched sources that are visible on the program output
 *     (an enabled item in the program scene, or in an enabled nested scene or group in it), or that the guard has hidden.
 *   - Each check: GetSourceScreenshot (PNG, 1280 wide), read with Windows' own text recognition through ONE long-lived
 *     PowerShell (ocr.js createOcrWorker: started on the first check, started again if it died, stopped while the guard
 *     is off or nothing is live), then the text is matched against the words: case-insensitive, and also with spaces,
 *     line breaks, dots, commas, dashes and underscores removed (and 0/o, 1/l/i read alike), so "j o h n" or an email
 *     split over two lines is still caught.
 *   - A match: every enabled scene item of that source, in every scene and group, is hidden (SetSceneItemEnabled false);
 *     exactly those items are remembered. The source is still active while hidden, so it keeps being checked. After
 *     CLEAN_CHECKS (3) clean checks in a row exactly those items are shown again, each only if it is still the same
 *     source. An item the guard did not hide is never shown. A failed check is not a clean one.
 *   - Guard turned off, the words emptied, or streaming and recording both stopped while something is hidden: those items
 *     are shown again.
 *
 *   normalise(text) → { spaced, compact }
 *   prepareWords(list) → [{ spaced, compact }]      containsPrivate(text, prepared) → boolean
 *   cleanPrivacy(p) → { ok, value: { enabled, words, sources, everySec }, error }
 *   createPrivacyGuard({ obs, getSettings, saveHidden, logger, onActivity, onChange, ocr, now })
 *     apply()                 settings changed: start or stop; turned off → hidden items shown again, the reader stopped
 *     tick()                  one pass (the timer calls it; tests call it directly)
 *     onObsEvent(type, data)  stream / recording state: check at once
 *     onObsStatus(status)     'connected': check at once (shows items hidden before a restart when nothing is live)
 *     status()                { enabled, live, running, reader, wordCount, sources, everySec, hidden: [{ scene, source }], checks,
 *                               lastCheckAt, lastMatchAt, error }   (no words, no text)
 *     stop()                  Studio closing: timer and reader stop; hidden items stay hidden and remembered
 */
const { outputsNow } = require('./live-state');

const CLEAN_CHECKS = 3;
const SHOT_WIDTH = 1280;
const MAX_WORDS = 50;
const MAX_SOURCES = 10;
const MIN_WORD = 3;

const err = (code, message) => Object.assign(new Error(message || code), { code });
const FOLD = { 0: 'o', 1: 'l', i: 'l', '|': 'l' };

function normalise(text) {
    const base = String(text ?? '').normalize('NFKC').toLowerCase().replace(/[​-‍⁠﻿]/g, '');
    return {
        spaced: base.replace(/\s+/g, ' ').trim(),
        compact: base.replace(/[\s.,·•_-]+/g, '').replace(/[01i|]/g, (c) => FOLD[c]),
    };
}

function prepareWords(list) {
    const out = [];
    for (const w of Array.isArray(list) ? list : []) {
        const n = normalise(w);
        if (n.compact.length >= MIN_WORD) out.push(n);
    }
    return out;
}

function containsPrivate(text, prepared) {
    if (!prepared.length) return false;
    const t = normalise(text);
    if (!t.compact) return false;
    return prepared.some((w) => (w.spaced && t.spaced.includes(w.spaced)) || t.compact.includes(w.compact));
}

/** The Tools tab's settings. Error messages never repeat a word. */
function cleanPrivacy(p = {}) {
    const value = { enabled: !!p.enabled };
    const words = [];
    for (const raw of Array.isArray(p.words) ? p.words : []) {
        const w = String(raw ?? '').replace(/\s+/g, ' ').trim();
        if (!w) continue;
        if (w.length > 100) return { ok: false, error: 'Each private word or phrase is at most 100 characters.' };
        if (normalise(w).compact.length < MIN_WORD) return { ok: false, error: `Each private word or phrase needs at least ${MIN_WORD} letters or digits, so it cannot match everything.` };
        if (!words.some((x) => x.toLowerCase() === w.toLowerCase())) words.push(w);
    }
    if (words.length > MAX_WORDS) return { ok: false, error: `At most ${MAX_WORDS} private words or phrases.` };
    value.words = words;
    const sources = [];
    for (const raw of Array.isArray(p.sources) ? p.sources : []) {
        const s = String(raw ?? '').trim();
        if (!s) continue;
        if (s.length > 256) return { ok: false, error: 'An OBS source name is at most 256 characters.' };
        if (!sources.includes(s)) sources.push(s);
    }
    if (sources.length > MAX_SOURCES) return { ok: false, error: `At most ${MAX_SOURCES} sources to watch.` };
    value.sources = sources;
    const every = p.everySec === undefined || p.everySec === '' ? 3 : Number(p.everySec);
    if (!Number.isInteger(every) || every < 2 || every > 60) return { ok: false, error: 'Check every 2 to 60 seconds.' };
    value.everySec = every;
    if (value.enabled && !value.words.length) return { ok: false, error: 'Add at least one private word or phrase first.' };
    if (value.enabled && !value.sources.length) return { ok: false, error: 'Name at least one OBS source to watch.' };
    return { ok: true, value };
}

function createPrivacyGuard({ obs, getSettings = () => ({}), saveHidden = () => {}, logger = null, onActivity = () => {}, onChange = () => {}, ocr, now = () => Date.now() } = {}) {
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[privacy] ${m}`, meta); } catch { /* ignore */ } };
    const call = (t, d) => obs.call(t, d);
    const cfg = () => getSettings() || {};
    const on = () => !!cfg().enabled;
    // [{ scene, id, source, group }] — exactly the items the guard hid.
    let hidden = (Array.isArray(cfg().hidden) ? cfg().hidden : [])
        .filter((h) => h && typeof h.scene === 'string' && Number.isInteger(h.id) && typeof h.source === 'string')
        .map((h) => ({ scene: h.scene, id: h.id, source: h.source, group: !!h.group }));
    const clean = new Map();   // source → clean checks in a row while hidden
    let st = { live: false, checks: 0, lastCheckAt: null, lastMatchAt: null, error: null };
    let timer = null;
    let ticking = null;
    let again = false;
    let stopped = false;

    function remember() { try { saveHidden(hidden.map((h) => ({ ...h }))); } catch (e) { log('warn', 'could not save the hidden items', { error: e.message }); } }
    function changed() { try { onChange(); } catch { /* ignore */ } }
    function activity(e) { try { onActivity(e); } catch { /* ignore */ } }

    /** No answer from OBS counts as live: a hidden source is shown again only when OBS says that the stream is over. */
    const isLive = async () => (await outputsNow(call)).live !== false;
    async function itemsOf(scene, group) {
        const r = group ? await call('GetGroupSceneItemList', { sceneName: scene }) : await call('GetSceneItemList', { sceneName: scene });
        return r?.sceneItems || [];
    }
    /** Every scene and group with its items: [{ scene, group, items }]. Only the program part when programOnly. */
    async function walk(programOnly) {
        const list = await call('GetSceneList');
        const sceneNames = new Set((list.scenes || []).map((s) => s.sceneName));
        const start = programOnly ? [list.currentProgramSceneName].filter(Boolean) : [...sceneNames];
        const queue = start.map((name) => ({ name, group: false }));
        const seen = new Set();
        const out = [];
        while (queue.length && out.length < 300) {
            const p = queue.shift();
            const key = `${p.group ? 'g' : 's'}:${p.name}`;
            if (seen.has(key)) continue;
            seen.add(key);
            let items;
            try { items = await itemsOf(p.name, p.group); } catch { continue; }
            out.push({ scene: p.name, group: p.group, items });
            for (const it of items) {
                if (programOnly && !it.sceneItemEnabled) continue;
                if (it.isGroup) queue.push({ name: it.sourceName, group: true });
                else if (programOnly && sceneNames.has(it.sourceName)) queue.push({ name: it.sourceName, group: false });
            }
        }
        return out;
    }

    async function hideSource(source) {
        const parts = await walk(false);
        let n = 0;
        for (const p of parts) {
            for (const it of p.items) {
                if (it.sourceName !== source || !it.sceneItemEnabled) continue;
                try {
                    await call('SetSceneItemEnabled', { sceneName: p.scene, sceneItemId: it.sceneItemId, sceneItemEnabled: false });
                    if (!hidden.some((h) => h.scene === p.scene && h.id === it.sceneItemId)) hidden.push({ scene: p.scene, id: it.sceneItemId, source, group: p.group });
                    n++;
                } catch (e) { log('warn', 'could not hide a scene item', { source, scene: p.scene, error: e.message }); }
            }
        }
        remember();
        return n;
    }

    /** Shows again the items of these sources that the guard hid (each only if it is still the same source). */
    async function showAgain(filter, why) {
        const mine = hidden.filter(filter);
        if (!mine.length) return 0;
        let n = 0;
        const keep = [];
        const lists = new Map();
        for (const h of mine) {
            const key = `${h.group ? 'g' : 's'}:${h.scene}`;
            try {
                if (!lists.has(key)) lists.set(key, await itemsOf(h.scene, h.group));
                const it = lists.get(key).find((x) => x.sceneItemId === h.id);
                if (it && it.sourceName === h.source) {
                    if (!it.sceneItemEnabled) await call('SetSceneItemEnabled', { sceneName: h.scene, sceneItemId: h.id, sceneItemEnabled: true });
                    n++;
                }
                // Gone, or now another source: forgotten, never shown.
            } catch (e) {
                if (!obs.connected || e?.code === 'obs_not_connected') keep.push(h);
                else log('warn', 'could not show a scene item again', { source: h.source, scene: h.scene, error: e.message });
            }
        }
        hidden = hidden.filter((h) => !mine.includes(h) || keep.includes(h));
        remember();
        const sources = [...new Set(mine.filter((h) => !keep.includes(h)).map((h) => h.source))];
        for (const source of sources) {
            clean.delete(source);
            log('info', 'source shown again', { source, why });
            activity({ kind: 'info', title: `Privacy guard: ${source} is showing again`, detail: why, ok: true });
        }
        return n;
    }

    async function checkSource(source, prepared) {
        let text;
        try {
            const shot = await call('GetSourceScreenshot', { sourceName: source, imageFormat: 'png', imageWidth: SHOT_WIDTH });
            const b64 = String(shot?.imageData || '').replace(/^data:image\/png;base64,/, '');
            if (!b64) throw err('failed', 'OBS sent no picture');
            text = await ocr.recognize(b64);
        } catch (e) {
            st.error = e.code === 'no_language' ? e.message : `Could not read ${source}: ${e.code === 'failed' ? e.message : 'OBS could not take a picture of it'}`;
            log('warn', 'check failed', { source, code: e.code || null });
            return;
        }
        st.checks++;
        st.lastCheckAt = now();
        st.error = null;
        const matched = containsPrivate(text, prepared);
        text = null;
        if (matched) {
            clean.set(source, 0);
            const firstTime = !hidden.some((h) => h.source === source);
            st.lastMatchAt = now();
            const n = await hideSource(source);
            if (firstTime || n) {
                log('warn', 'matched: source hidden', { source, items: n });
                if (firstTime) activity({ kind: 'info', title: `Privacy guard hid ${source}`, detail: `Private text was seen in it. It shows again after ${CLEAN_CHECKS} clean checks in a row.`, ok: false });
            }
            return;
        }
        if (!hidden.some((h) => h.source === source)) { clean.delete(source); return; }
        const n = (clean.get(source) || 0) + 1;
        clean.set(source, n);
        if (n >= CLEAN_CHECKS) await showAgain((h) => h.source === source, `${CLEAN_CHECKS} clean checks in a row`);
    }

    async function tick() {
        const s = cfg();
        if (!s.enabled) {
            if (hidden.length && obs.connected) await showAgain(() => true, 'The privacy guard was turned off');
            ocr?.stop?.();
            st.live = false;
            return;
        }
        if (!obs.connected) return;
        const live = await isLive();
        st.live = live;
        if (!live) {
            if (hidden.length) await showAgain(() => true, 'Streaming and recording stopped');
            clean.clear();
            ocr?.stop?.();
            return;
        }
        const prepared = prepareWords(s.words);
        const watched = (Array.isArray(s.sources) ? s.sources : []).filter((x) => typeof x === 'string' && x);
        if (!prepared.length) {
            if (hidden.length) await showAgain(() => true, 'There are no private words to look for');
            st.error = 'Add at least one private word or phrase.';
            ocr?.stop?.();
            return;
        }
        // Items of a source that is no longer watched are not the guard's business any more.
        if (hidden.some((h) => !watched.includes(h.source))) await showAgain((h) => !watched.includes(h.source), 'It is no longer watched');
        const program = await walk(true);
        for (const source of watched) {
            const visible = program.some((p) => p.items.some((it) => it.sourceName === source && it.sceneItemEnabled));
            const guarded = hidden.some((h) => h.source === source);
            if (!visible && !guarded) { clean.delete(source); continue; }
            await checkSource(source, prepared);
            if (!on()) return;
        }
    }

    function interval() { return Math.max(2, Math.min(60, Number(cfg().everySec) || 3)) * 1000; }
    function schedule(ms) {
        clearTimeout(timer);
        timer = null;
        if (stopped || !on()) return;
        timer = setTimeout(run, ms);
        timer.unref?.();
    }
    function run() {
        if (ticking) { again = true; return ticking; }
        ticking = (async () => {
            try {
                do { again = false; await tick(); } while (again);
            } catch (e) {
                st.error = 'The privacy guard check failed; it tries again.';
                log('warn', 'check failed', { error: e?.code || 'error' });
            } finally {
                ticking = null;
                changed();
                schedule(interval());
            }
        })();
        return ticking;
    }

    return {
        tick,
        apply() {
            stopped = false;
            if (on()) { schedule(0); changed(); return; }
            clearTimeout(timer);
            timer = null;
            clean.clear();
            if (hidden.length) run(); else { ocr?.stop?.(); changed(); }
        },
        onObsEvent(type) {
            if (stopped) return;
            if ((type === 'StreamStateChanged' || type === 'RecordStateChanged') && (on() || hidden.length)) run();
        },
        onObsStatus(status) {
            if (stopped || status !== 'connected') return;
            if (on() || hidden.length) run();
        },
        status() {
            const s = cfg();
            return {
                enabled: !!s.enabled, live: st.live, running: !!timer || !!ticking, reader: !!ocr?.stats?.().running,
                wordCount: Array.isArray(s.words) ? s.words.length : 0, sources: Array.isArray(s.sources) ? [...s.sources] : [], everySec: Number(s.everySec) || 3,
                hidden: hidden.map((h) => ({ scene: h.scene, source: h.source })), checks: st.checks, lastCheckAt: st.lastCheckAt, lastMatchAt: st.lastMatchAt, error: st.error,
            };
        },
        stop() { stopped = true; clearTimeout(timer); timer = null; ocr?.stop?.(); },
    };
}

module.exports = { createPrivacyGuard, cleanPrivacy, normalise, prepareWords, containsPrivate, CLEAN_CHECKS };
