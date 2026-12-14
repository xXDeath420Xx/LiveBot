/*
 * Game watcher (2026-12-14): spotting a moment live. Once a second, for each profile whose Game watcher sent a picture in the last
 * few seconds (frames.js, on disk), the newest picture gets a fingerprint (embedder.js) and is compared with that profile's saved
 * examples: for each moment (examples/<label>, e.g. cart_hit) with at least MIN_POSITIVES examples, and the ordinary-play pictures
 * (examples/_normal, at least MIN_NORMALS):
 *     margin = mean similarity to its K closest examples − mean similarity to the K closest ordinary-play pictures
 * A margin at or above the threshold is a moment, at most once per cooldown. Runs only in the bot process (startStreamBot).
 *
 * Look-alikes (2026-12-14, owner: count only the cart: not monster hits, falls, crouching, flying into a wall or item damage):
 * examples saved as not_<label> (a mod's !nothit) are what that moment must NOT be. They join the ordinary-play pictures on the
 * other side of the margin, so a picture must look more like the moment than like ordinary play AND its look-alikes. A not_ label
 * is never a moment of its own.
 *
 * Shadow mode: until the streamer ticks "Count moments by itself" (watch overlay `detect`), a moment is a guess (counted: false).
 * Every moment is written to watch/detections.jsonl ({ at, label, margin, counted }) and raised as 'game.moment' with metadata.counted,
 * so an automation can say a guess in chat (mods correct it with !nothit) and another can count only the counted ones (index.js).
 *
 *   scoreFrame(vec, bank, k) → [{ label, pos, neg, margin }]   pure; bank = { normals: [vec], labels: { label: [vec] } }
 *   createGameWatchDetector({ dir?, embedder, settingsFor(profileId), onMoment(profileId, moment), now?, logger?, timers? })
 *     tick()  one pass (the timer calls it; tests call it directly)     start() / stop()
 *   DETECT  limits: tick 1 s, a picture counts while 4 s fresh, 8 examples and 10 ordinary pictures at least, k 3,
 *           new example fingerprints at most 25 a pass (a restart catches up in under a minute), 2,000 log lines kept
 * No picture or fingerprint leaves this server; nothing about the pictures is logged.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { mediaDir } from '../overlays/media.js';
import { NORMAL, LABEL, watchDir } from './frames.js';
import { cosine } from './embedder.js';

export const DETECT = Object.freeze({ tickMs: 1000, freshMs: 4000, minPositives: 8, minNormals: 10, k: 3, perPass: 25, logMax: 2000 });
export const DETECTIONS_FILE = 'detections.jsonl';
const stamp = (name) => { const m = /^(\d{13})-\d{1,6}\.jpg$/.exec(name); return m ? Number(m[1]) : null; };

function topMean(vec, list, k) {
    const sims = list.map((v) => cosine(vec, v)).sort((a, b) => b - a).slice(0, k);
    return sims.length ? sims.reduce((s, x) => s + x, 0) / sims.length : 0;
}

export function scoreFrame(vec, bank, k = DETECT.k) {
    const out = [];
    if (!bank || (bank.normals || []).length < DETECT.minNormals) return out;
    const labels = bank.labels || {};
    for (const [label, list] of Object.entries(labels)) {
        if (label.startsWith('not_') || list.length < DETECT.minPositives) continue;
        const pos = topMean(vec, list, k);
        const neg = topMean(vec, [...bank.normals, ...(labels[`not_${label}`] || [])], k);
        out.push({ label, pos, neg, margin: pos - neg });
    }
    return out.sort((a, b) => b.margin - a.margin);
}

export function createGameWatchDetector({ dir = null, embedder, settingsFor = async () => null, onMoment = async () => {}, now = () => Date.now(),
    logger = null, timers = { setInterval, clearInterval } } = {}) {
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[GameWatch] ${m}`, meta); } catch { /* ignore */ } };
    const base = () => dir || mediaDir();
    const names = async (d) => { try { return await fs.readdir(d); } catch { return []; } };
    const profiles = new Map();   // id → { lastFrame, cache: Map(file → vec), refreshedAt, lastFire: Map(label → ms) }
    let timer = null;
    let busy = false;

    function stateOf(pid) {
        let s = profiles.get(pid);
        if (!s) { s = { lastFrame: null, cache: new Map(), refreshedAt: 0, lastFire: new Map() }; profiles.set(pid, s); }
        return s;
    }

    /** Fingerprints of the saved examples: new files a few at a time, removed files dropped. */
    async function bankOf(pid, s) {
        const ex = path.join(watchDir(pid, base()), 'examples');
        const want = new Set();
        let budget = DETECT.perPass;
        const labels = {};
        let normals = [];
        for (const label of await names(ex)) {
            if (label !== NORMAL && !LABEL.test(label)) continue;
            const vecs = [];
            for (const n of await names(path.join(ex, label))) {
                if (stamp(n) == null) continue;
                const file = path.join(ex, label, n);
                want.add(file);
                let v = s.cache.get(file);
                if (!v && budget > 0) {
                    budget--;
                    try { v = await embedder.embed(await fs.readFile(file)); s.cache.set(file, v); } catch { /* unreadable: skipped */ }
                }
                if (v) vecs.push(v);
            }
            if (label === NORMAL) normals = vecs; else labels[label] = vecs;
        }
        for (const file of [...s.cache.keys()]) if (!want.has(file)) s.cache.delete(file);
        return { normals, labels };
    }

    async function record(pid, line) {
        const file = path.join(watchDir(pid, base()), DETECTIONS_FILE);
        try {
            await fs.appendFile(file, `${JSON.stringify(line)}\n`);
            if (Math.random() < 0.02) {   // now and then, keep only the newest lines
                const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
                if (lines.length > DETECT.logMax) await fs.writeFile(file, `${lines.slice(-Math.floor(DETECT.logMax / 2)).join('\n')}\n`);
            }
        } catch (err) { log('debug', 'could not write a detection', { error: err.message }); }
    }

    async function checkProfile(pid) {
        const recentDir = path.join(watchDir(pid, base()), 'recent');
        const frames = (await names(recentDir)).filter((n) => stamp(n) != null).sort();
        const newest = frames[frames.length - 1];
        const s = stateOf(pid);
        if (!newest || newest === s.lastFrame || now() - stamp(newest) > DETECT.freshMs) return;
        s.lastFrame = newest;
        const settings = await settingsFor(pid);
        if (!settings) return;   // no Game watcher overlay any more
        const bank = await bankOf(pid, s);
        if (bank.normals.length < DETECT.minNormals || !Object.values(bank.labels).some((l) => l.length >= DETECT.minPositives)) return;
        let vec;
        try { vec = await embedder.embed(await fs.readFile(path.join(recentDir, newest))); } catch { return; }
        const at = stamp(newest);
        for (const sc of scoreFrame(vec, bank)) {
            if (sc.margin < settings.threshold) continue;
            if (at - (s.lastFire.get(sc.label) ?? -Infinity) < settings.cooldownSec * 1000) continue;
            s.lastFire.set(sc.label, at);
            const moment = { at, label: sc.label, margin: Math.round(sc.margin * 1000) / 1000, counted: !!settings.detect };
            await record(pid, moment);
            try { await onMoment(pid, moment); } catch (err) { log('warn', 'moment not raised', { profileId: pid, error: err?.message }); }
        }
    }

    async function tick() {
        if (busy) return;
        busy = true;
        try {
            for (const entry of await names(base())) {
                if (!/^\d{1,15}$/.test(entry)) continue;
                try { await checkProfile(Number(entry)); } catch (err) { log('debug', 'check failed', { profileId: Number(entry), error: err?.message }); }
            }
        } finally { busy = false; }
    }

    return {
        tick,
        start() { if (!timer) timer = timers.setInterval(() => { void tick(); }, DETECT.tickMs); },
        stop() { if (timer) { timers.clearInterval(timer); timer = null; } },
        _profiles: profiles,
    };
}
