/*
 * Stream highlights: rank the moments of one stream (pure, no I/O).
 *
 *   rankMoments({ startedAt, endedAt, minutes, events, audio, limit }) → [{ at: Date, offsetS, score, reasons[] }]
 *
 *   minutes  per-minute chat counts: { minute: Date|ms, lines, chatters, emotes, laugh, hype, caps, clip, topRepeat }
 *   events   stream bot events in the stream: { type, at, amount, currency, metadata }  (raid, sub, resub, gift_sub, cheer,
 *            bits.used, tip, charity, hype_train.begin / progress / end)
 *   audio    peaks from the owner's PC (local recording only): { at, kind: 'loud'|'laugh'|'shout'|'cheer', score 0..1 }
 *
 * Signals become scored points in time; points within CLUSTER_MS of each other are one moment (the strongest point
 * plus half of the rest), moments closer than MIN_GAP_MS keep only the stronger one, and the best `limit` are returned
 * in score order. Chat reacts after the thing it reacts to, so a chat point is placed CHAT_LEAD_MS before its minute's
 * middle. Every reason is a short label with no message text and no viewer names.
 *
 * Tested in tests/stream-highlights.test.js.
 */

export const CLUSTER_MS = 90_000;
export const MIN_GAP_MS = 120_000;
export const CHAT_LEAD_MS = 20_000;
export const DEFAULT_LIMIT = 20;
const MIN_LINES = 4;
const CHAT_KINDS = new Set(['chat', 'laugh', 'hype', 'emotes', 'clip', 'caps']);

const toMs = (v) => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime());
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function median(xs) {
    const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
    if (!a.length) return 0;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Chat minutes → points. The baseline is this stream's own median, so a quiet channel's spike counts as much as a big one's. */
export function chatPoints(minutes, { startMs, endMs }) {
    const inStream = minutes.map((m) => ({ ...m, ms: toMs(m.minute) })).filter((m) => m.ms >= startMs - 60_000 && m.ms <= endMs);
    if (!inStream.length) return [];
    const med = median(inStream.map((m) => Number(m.lines) || 0));
    const mad = median(inStream.map((m) => Math.abs((Number(m.lines) || 0) - med))) * 1.4826;
    const spread = Math.max(mad, Math.sqrt(Math.max(med, 1)), 1);
    const out = [];
    for (const m of inStream) {
        const n = Number(m.lines) || 0;
        if (n < MIN_LINES) continue;
        const reasons = [];
        let score = 0;
        const z = (n - med) / spread;
        if (z >= 1.5) {
            score += Math.min(z, 12) * 0.6;
            reasons.push({ kind: 'chat', label: med > 0 ? `Chat ${round(n / Math.max(med, 1), 1)}× busier than usual` : 'Chat suddenly busy' });
        }
        const weight = Math.min(1, n / 10);
        const laugh = Number(m.laugh) || 0;
        const hype = Number(m.hype) || 0;
        const emotes = Number(m.emotes) || 0;
        const top = Number(m.topRepeat) || 0;
        const clips = Number(m.clip) || 0;
        const caps = Number(m.caps) || 0;
        if (laugh / n >= 0.25 && laugh >= 3) { score += (laugh / n) * 4 * weight; reasons.push({ kind: 'laugh', label: `${Math.round((laugh / n) * 100)}% of chat laughing` }); }
        if (hype / n >= 0.25 && hype >= 3) { score += (hype / n) * 3 * weight; reasons.push({ kind: 'hype', label: `${Math.round((hype / n) * 100)}% of chat hyped` }); }
        const burst = top / n >= 0.4 && top >= 5;
        if ((emotes / n >= 1 && emotes >= 6) || burst) {
            score += Math.min(emotes / n, 4) * 0.6 * weight + (top / n) * 2;
            reasons.push({ kind: 'emotes', label: burst ? 'Emote burst (chat spamming the same thing)' : 'Emote burst' });
        }
        if (clips >= 2) { score += Math.min(clips, 6) * 0.5; reasons.push({ kind: 'clip', label: `${clips} people asked for a clip` }); }
        if (caps / n >= 0.3 && caps >= 3) { score += (caps / n) * 1.5 * weight; reasons.push({ kind: 'caps', label: 'Chat shouting in capitals' }); }
        if (score > 0 && reasons.length) out.push({ ms: m.ms + 30_000 - CHAT_LEAD_MS, score, reasons });
    }
    return out;
}

/** Support and community events → points. Amounts make bigger moments; names are never part of a reason. */
export function eventPoints(events, { startMs, endMs }) {
    const out = [];
    const add = (ms, score, kind, label) => { if (ms >= startMs && ms <= endMs + 60_000 && score > 0) out.push({ ms, score, reasons: [{ kind, label }] }); };
    for (const e of events || []) {
        const ms = toMs(e.at);
        const amount = Number(e.amount) || 0;
        const md = e.metadata || {};
        switch (e.type) {
            case 'raid': { const v = Number(md.viewers ?? amount) || 0; add(ms, 2 + Math.log10(v + 1) * 2, 'raid', `Raid (${v} viewer${v === 1 ? '' : 's'})`); break; }
            case 'gift_sub': { const c = Math.max(1, Number(md.count ?? amount) || 1); add(ms, 1 + Math.log2(c + 1), 'subs', `${c} gift sub${c === 1 ? '' : 's'}`); break; }
            case 'sub': if (!md.isGift) add(ms, 0.8, 'subs', 'New subscriber'); break;
            case 'resub': add(ms, 0.6, 'subs', 'Resubscription'); break;
            case 'cheer': case 'bits.used': if (amount >= 100) add(ms, Math.log10(amount) - 0.5, 'bits', `${amount} bits`); break;
            case 'tip': case 'charity': {
                if (/^[A-Z]{3}$/.test(String(e.currency || '')) && amount >= 5) add(ms, 1 + Math.log10(amount) * 1.5, 'tip', `${e.type === 'charity' ? 'Charity gift' : 'Tip'} of ${round(amount)} ${e.currency}`);
                break;
            }
            case 'hype_train.begin': add(ms, 1.5, 'hype_train', 'Hype train started'); break;
            case 'hype_train.progress': { const lvl = Number(md.level ?? amount) || 0; if (lvl >= 2) add(ms, lvl * 0.6, 'hype_train', `Hype train level ${lvl}`); break; }
            case 'hype_train.end': { const lvl = Number(md.level ?? amount) || 0; add(ms, 1 + lvl * 0.8, 'hype_train', `Hype train ended at level ${lvl || '?'}`); break; }
            default: break;
        }
    }
    return out;
}

const AUDIO_LABEL = { loud: 'Loud moment on stream', laugh: 'Laughter on stream', shout: 'Shouting on stream', cheer: 'Cheering on stream' };
const AUDIO_WEIGHT = { loud: 2, laugh: 3.5, shout: 3, cheer: 2.5 };

export function audioPoints(audio, { startMs, endMs }) {
    const out = [];
    for (const a of audio || []) {
        const ms = toMs(a.at);
        const k = AUDIO_LABEL[a.kind] ? a.kind : null;
        const s = Math.max(0, Math.min(1, Number(a.score) || 0));
        if (!k || !s || ms < startMs || ms > endMs + 60_000) continue;
        out.push({ ms, score: s * AUDIO_WEIGHT[k], reasons: [{ kind: `audio_${k}`, label: AUDIO_LABEL[k] }] });
    }
    return out;
}

export function rankMoments({ startedAt, endedAt, minutes = [], events = [], audio = [], limit = DEFAULT_LIMIT } = {}) {
    const startMs = toMs(startedAt);
    const endMs = toMs(endedAt ?? Date.now());
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
    const range = { startMs, endMs };
    const points = [...chatPoints(minutes, range), ...eventPoints(events, range), ...audioPoints(audio, range)].sort((a, b) => a.ms - b.ms);

    const clusters = [];   // a run of points, each within CLUSTER_MS of the one before
    for (const p of points) {
        const last = clusters[clusters.length - 1];
        if (last && p.ms - last.lastMs <= CLUSTER_MS) { last.points.push(p); last.lastMs = p.ms; } else clusters.push({ points: [p], lastMs: p.ms });
    }
    const moments = clusters.map((c) => {
        const sorted = [...c.points].sort((a, b) => b.score - a.score);
        const score = sorted[0].score + sorted.slice(1).reduce((s, p) => s + p.score * 0.5, 0);
        // An exact source (audio or an event) says where the moment is better than a chat minute does.
        const exact = sorted.find((p) => !p.reasons.every((r) => CHAT_KINDS.has(r.kind)));
        const ms = Math.max(startMs, (exact || sorted[0]).ms);
        const seen = new Set();
        const reasons = [];
        for (const p of sorted) for (const r of p.reasons) if (!seen.has(r.label)) { seen.add(r.label); reasons.push(r); }
        return { ms, score, reasons: reasons.slice(0, 6) };
    }).sort((a, b) => b.score - a.score);

    const kept = [];
    for (const m of moments) {
        if (kept.length >= limit) break;
        if (kept.some((k) => Math.abs(k.ms - m.ms) < MIN_GAP_MS)) continue;
        kept.push(m);
    }
    return kept.map((m) => ({ at: new Date(m.ms), offsetS: Math.max(0, Math.round((m.ms - startMs) / 1000)), score: round(m.score), reasons: m.reasons }));
}

/** 3725 → "1h2m5s" (Twitch's ?t= form), 65 → "1m5s". */
export function twitchTime(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h ? `${h}h` : ''}${h || m ? `${m}m` : ''}${s % 60}s`;
}
/** 3725 → "1:02:05", 65 → "1:05". */
export function clockTime(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
    return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
}

const DURATION = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
/** "3h12m5s" (Helix video duration) → seconds, or null. */
export function parseTwitchDuration(d) {
    const m = String(d || '').match(DURATION);
    if (!m || !m[0]) return null;
    return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

export default { rankMoments, chatPoints, eventPoints, audioPoints, twitchTime, clockTime, parseTwitchDuration, median };
