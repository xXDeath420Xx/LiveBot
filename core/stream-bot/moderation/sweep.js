/*
 * Sweep (gap #6, "nuke" elsewhere): remove, or time out, everyone who said a phrase in the last N seconds, with a preview, an
 * undo and an optional "keep sweeping" window. In CertiFried's own words.
 *
 *   createRecentChat({ maxPerProfile, keepMs, now })    the look-back buffer: recent chat lines per profile, in memory only
 *     .add(profileId, line)  line: { platform, channelId, messageId, user: { id, login, name, roles[] }, text, at }
 *     .since(profileId, ms) → lines (oldest first)       .size(profileId)
 *   compilePattern(input, { regex }) → { ok, test(text), label, error }   plain words match anywhere, ignoring case and
 *                                      look-alike letters; a regular expression is refused when it is long or could run away
 *   matchLines({ lines, pattern, exclude, isTrusted, watchMinutes }) → { hits[], skipped: { mod, vip, sub, trusted, watch } }
 *   planActions({ hits, action, seconds, caps }) → { deletes[], timeouts[], capped }   one timeout per viewer, deletes per line
 *   createSweeper({ recent, mod, log, settings, now })  the live side (index.js wires mod / log)
 *     .preview(profile, { pattern, regex, lookbackSeconds })
 *     .run(profile, { pattern, regex, lookbackSeconds, action, seconds, keepSeconds, blockTerm, blockMinutes, actor })
 *     .onChat(profile, line)     a new line while a sweep keeps going: the same action
 *     .undo(profile, logId, { actor })   timeouts lifted, the blocked term removed (deletes cannot come back)
 *     .active(profileId)         sweeps still keeping on
 *
 * Who is never touched: the broadcaster and moderators. By the sweep settings: VIPs, subscribers, trusted viewers, and viewers
 * with at least N watch minutes. YouTube costs quota, so a sweep acts on at most 25 YouTube lines and 10 YouTube viewers.
 * The buffer keeps at most 10 minutes and 4 000 lines per profile, in memory: a restart forgets it. Tested in tests/wave-b-sweep.test.js.
 */
import { foldLookalikes } from '../../../services/certifried-bot/filter-addons.js';

export const SWEEP_CAPS = Object.freeze({ total: 300, youtubeDeletes: 25, youtubeTimeouts: 10 });
export const BUFFER = Object.freeze({ maxPerProfile: 4000, keepMs: 10 * 60_000 });

export function createRecentChat({ maxPerProfile = BUFFER.maxPerProfile, keepMs = BUFFER.keepMs, now = () => Date.now() } = {}) {
    const byProfile = new Map();
    const trim = (list) => { const t = now(); while (list.length && (list.length > maxPerProfile || t - list[0].at > keepMs)) list.shift(); };
    return {
        add(profileId, line) {
            if (!line || !line.text) return;
            const k = Number(profileId);
            if (!byProfile.has(k)) byProfile.set(k, []);
            const list = byProfile.get(k);
            list.push({ ...line, at: line.at || now() });
            trim(list);
        },
        since(profileId, ms) {
            const list = byProfile.get(Number(profileId)) || [];
            trim(list);
            const from = now() - ms;
            return list.filter((l) => l.at >= from);
        },
        markRemoved(profileId, messageIds) {
            const set = new Set(messageIds);
            for (const l of byProfile.get(Number(profileId)) || []) if (set.has(l.messageId)) l.removed = true;
        },
        size: (profileId) => (byProfile.get(Number(profileId)) || []).length,
    };
}

// A regular expression with a quantified group that itself repeats ("(a+)+", "(\w*)*") can take forever on a long line.
const RISKY = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;

export function compilePattern(input, { regex = false } = {}) {
    const raw = String(input ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (raw.length < 2) return { ok: false, error: 'Type at least 2 characters to sweep for.' };
    if (raw.length > 200) return { ok: false, error: 'A sweep phrase is at most 200 characters.' };
    if (regex) {
        if (RISKY.test(raw)) return { ok: false, error: 'That pattern repeats a repeating group, which can freeze the bot. Simplify it.' };
        let re;
        try { re = new RegExp(raw, 'iu'); } catch { return { ok: false, error: 'That is not a valid pattern.' }; }
        if (re.test('')) return { ok: false, error: 'That pattern matches every message.' };
        return { ok: true, label: `/${raw}/`, test: (t) => re.test(String(t || '').slice(0, 600)) };
    }
    const lower = raw.toLowerCase();
    const folded = foldLookalikes(raw);
    return { ok: true, label: raw, test: (t) => { const s = String(t || ''); return s.toLowerCase().includes(lower) || (folded.length >= 2 && foldLookalikes(s).includes(folded)); } };
}

const hasRole = (u, r) => Array.isArray(u?.roles) && u.roles.includes(r);

/** Lines that match, minus the people a sweep never touches (and those the settings leave alone). */
export async function matchLines({ lines = [], pattern, exclude = {}, isTrusted = () => false, watchMinutes = async () => 0 }) {
    const skipped = { mod: 0, vip: 0, sub: 0, trusted: 0, watch: 0 };
    const hits = [];
    const watchCache = new Map();
    for (const l of lines) {
        if (l.removed || !pattern.test(l.text)) continue;
        const u = l.user || {};
        if (hasRole(u, 'broadcaster') || hasRole(u, 'moderator')) { skipped.mod++; continue; }
        if (exclude.vip && hasRole(u, 'vip')) { skipped.vip++; continue; }
        if (exclude.sub && (hasRole(u, 'subscriber') || hasRole(u, 'founder') || hasRole(u, 'member'))) { skipped.sub++; continue; }
        if (exclude.trusted && isTrusted(l.platform, u)) { skipped.trusted++; continue; }
        if (Number(exclude.watchMinutes) > 0 && u.id) {
            const k = `${l.platform}:${u.id}`;
            if (!watchCache.has(k)) watchCache.set(k, Number(await watchMinutes(l.platform, u.id)) || 0);
            if (watchCache.get(k) >= Number(exclude.watchMinutes)) { skipped.watch++; continue; }
        }
        hits.push(l);
    }
    return { hits, skipped };
}

/** What a sweep will do: a timeout once per viewer (it removes their lines on Twitch and Kick), else a delete per line. */
export function planActions({ hits = [], action = 'delete', seconds = 60, caps = SWEEP_CAPS }) {
    const deletes = [];
    const timeouts = [];
    const seen = new Set();
    let capped = false;
    let yd = 0;
    let yt = 0;
    for (const l of hits) {
        if (deletes.length + timeouts.length >= caps.total) { capped = true; break; }
        if (action === 'timeout' && l.user?.id) {
            const k = `${l.platform}:${l.channelId}:${l.user.id}`;
            if (seen.has(k)) continue;
            if (l.platform === 'youtube' && yt >= caps.youtubeTimeouts) { capped = true; continue; }
            seen.add(k);
            if (l.platform === 'youtube') yt++;
            timeouts.push({ platform: l.platform, channelId: l.channelId, user: l.user, seconds, line: l });
        } else if (l.messageId) {
            if (l.platform === 'youtube' && yd >= caps.youtubeDeletes) { capped = true; continue; }
            if (l.platform === 'youtube') yd++;
            deletes.push({ platform: l.platform, channelId: l.channelId, messageId: l.messageId, user: l.user, line: l });
        }
    }
    return { deletes, timeouts, capped };
}

const view = (l) => ({ platform: l.platform, user: l.user?.name || l.user?.login || 'someone', login: l.user?.login || null, text: String(l.text).slice(0, 300), at: new Date(l.at).toISOString(), messageId: l.messageId || null });

/**
 * mod: { delete(platform, channelId, messageId, line), timeout(platform, channelId, user, seconds, line), unban(platform, channelId, userId),
 *        blockTerm(profile, text) → id, unblockTerm(profile, id) } — every call resolves to { ok, error }.
 * log: { add(profileId, row) → id, get(profileId, id), markUndone(profileId, id, detail) }.
 */
export function createSweeper({ recent, mod, log, isTrusted = () => false, watchMinutes = async () => 0, now = () => Date.now() }) {
    const keeping = new Map();   // profileId -> [{ id, pattern, action, seconds, until, exclude, done:Set }]

    async function preview(profile, { pattern, regex = false, lookbackSeconds = 60, exclude = {} }) {
        const p = compilePattern(pattern, { regex });
        if (!p.ok) return { ok: false, error: p.error };
        const lines = recent.since(profile.id, Math.max(5, Math.min(600, Number(lookbackSeconds) || 60)) * 1000);
        const m = await matchLines({ lines, pattern: p, exclude, isTrusted: (pl, u) => isTrusted(profile, pl, u), watchMinutes: (pl, id) => watchMinutes(profile, pl, id) });
        const users = new Set(m.hits.map((l) => `${l.platform}:${l.user?.id || l.user?.login}`));
        return { ok: true, label: p.label, lines: m.hits.length, viewers: users.size, skipped: m.skipped, scanned: lines.length, sample: m.hits.slice(-50).map(view) };
    }

    async function act(profile, plan) {
        const done = { deleted: 0, timedOut: 0, failed: 0, errors: [] };
        const undo = [];
        for (const d of plan.deletes) {
            const r = await mod.delete(d.platform, d.channelId, d.messageId, d.line).catch((e) => ({ ok: false, error: e?.message }));
            if (r?.ok) done.deleted++; else { done.failed++; if (r?.error && done.errors.length < 3) done.errors.push(r.error); }
        }
        for (const t of plan.timeouts) {
            const r = await mod.timeout(t.platform, t.channelId, t.user, t.seconds, t.line).catch((e) => ({ ok: false, error: e?.message }));
            if (r?.ok) { done.timedOut++; if (t.platform !== 'youtube') undo.push({ platform: t.platform, channelId: String(t.channelId), userId: String(t.user.id), login: t.user.login || null }); } else { done.failed++; if (r?.error && done.errors.length < 3) done.errors.push(r.error); }
        }
        recent.markRemoved(profile.id, [...plan.deletes.map((d) => d.messageId), ...plan.timeouts.map((t) => t.line?.messageId)].filter(Boolean));
        return { done, undo };
    }

    async function run(profile, o = {}) {
        const p = compilePattern(o.pattern, { regex: !!o.regex });
        if (!p.ok) return { ok: false, error: p.error };
        const exclude = o.exclude || {};
        const lines = recent.since(profile.id, Math.max(5, Math.min(600, Number(o.lookbackSeconds) || 60)) * 1000);
        const m = await matchLines({ lines, pattern: p, exclude, isTrusted: (pl, u) => isTrusted(profile, pl, u), watchMinutes: (pl, id) => watchMinutes(profile, pl, id) });
        const action = o.action === 'timeout' ? 'timeout' : 'delete';
        const seconds = Math.max(1, Math.min(1_209_600, Math.round(Number(o.seconds) || 60)));
        const plan = planActions({ hits: m.hits, action, seconds });
        const { done, undo } = await act(profile, plan);
        let term = null;
        if (o.blockTerm && !o.regex) {
            const r = await mod.blockTerm(profile, String(o.pattern).trim()).catch((e) => ({ ok: false, error: e?.message }));
            term = r?.ok ? { id: r.id, text: String(o.pattern).trim(), minutes: Number(o.blockMinutes) || 60 } : { error: r?.error || 'Twitch did not add the blocked term' };
        }
        const keepSeconds = Math.max(0, Math.min(600, Number(o.keepSeconds) || 0));
        const detail = { pattern: p.label, regex: !!o.regex, action, seconds: action === 'timeout' ? seconds : null, lookbackSeconds: Number(o.lookbackSeconds) || 60,
            matched: m.hits.length, skipped: m.skipped, ...done, capped: plan.capped, keepSeconds, term, users: plan.timeouts.map((t) => t.user?.login).filter(Boolean).slice(0, 100) };
        const id = await log.add(profile.id, { kind: 'sweep', action, detail, undo: { timeouts: undo, termId: term?.id || null }, actor: o.actor || null,
            expiresAt: term?.id ? new Date(now() + term.minutes * 60_000) : null });
        if (keepSeconds > 0) {
            const list = (keeping.get(profile.id) || []).filter((k) => k.until > now());
            list.push({ id, pattern: p, action, seconds, until: now() + keepSeconds * 1000, exclude, extra: { deleted: 0, timedOut: 0 } });
            keeping.set(profile.id, list);
        }
        return { ok: true, id, ...detail };
    }

    async function onChat(profile, line) {
        const list = (keeping.get(profile.id) || []).filter((k) => k.until > now());
        if (!list.length) { keeping.delete(profile.id); return null; }
        keeping.set(profile.id, list);
        for (const k of list) {
            const m = await matchLines({ lines: [line], pattern: k.pattern, exclude: k.exclude, isTrusted: (pl, u) => isTrusted(profile, pl, u), watchMinutes: (pl, id) => watchMinutes(profile, pl, id) });
            if (!m.hits.length) continue;
            const plan = planActions({ hits: m.hits, action: k.action, seconds: k.seconds });
            const { done, undo } = await act(profile, plan);
            k.extra.deleted += done.deleted;
            k.extra.timedOut += done.timedOut;
            if (undo.length) await log.addUndo?.(profile.id, k.id, undo).catch(() => {});
            return { sweepId: k.id, ...done };
        }
        return null;
    }

    async function undo(profile, id, { actor = null } = {}) {
        const row = await log.get(profile.id, id);
        if (!row || row.kind !== 'sweep') return { ok: false, error: 'That sweep is not in your log.' };
        if (row.undoneAt) return { ok: false, error: 'That sweep was already undone.' };
        let lifted = 0;
        let failed = 0;
        for (const t of row.undo?.timeouts || []) {
            const r = await mod.unban(t.platform, t.channelId, t.userId).catch((e) => ({ ok: false, error: e?.message }));
            if (r?.ok) lifted++; else failed++;
        }
        let termRemoved = false;
        if (row.undo?.termId && !row.expiredAt) {
            const r = await mod.unblockTerm(profile, row.undo.termId).catch(() => ({ ok: false }));
            termRemoved = !!r?.ok;
        }
        // A sweep that is still keeping on stops.
        keeping.set(profile.id, (keeping.get(profile.id) || []).filter((k) => k.id !== id));
        await log.markUndone(profile.id, id, { lifted, failed, termRemoved, actor });
        return { ok: true, lifted, failed, termRemoved, note: row.detail?.deleted ? 'Removed messages cannot be brought back; timeouts were lifted.' : null };
    }

    return {
        preview, run, onChat, undo,
        active: (profileId) => (keeping.get(Number(profileId)) || []).filter((k) => k.until > now()).map((k) => ({ id: k.id, pattern: k.pattern.label, until: new Date(k.until).toISOString(), ...k.extra })),
        stop(profileId) { keeping.delete(Number(profileId)); },
    };
}

export default { createRecentChat, compilePattern, matchLines, planActions, createSweeper, SWEEP_CAPS, BUFFER };
