/*
 * Stream bot Wave G (gap #15): point drops. While the channel is live, now and then (a random wait between the streamer's
 * minimum and maximum), a drop lands in chat: the first N Twitch or Kick viewers to type its word get the points. A moderator
 * can drop one with !drop [amount], the streamer from Studio Web, and an automation with the "Drop points in chat" step.
 * The "Point drop" trigger fires when one lands (for an alert or overlay automation).
 *
 *   createDrops({ settingsOf, profilesWithDrops, channelsOf, isLive, viewersRef, io, raise, logger, now, rng })
 *     tick()                       every 30 s: drops that are due on live channels; drops whose claim time ran out end
 *     drop(profile, { amount, by, platform })   one now → { ok, word, amount } | { ok: false, error }
 *     onChat(profileId, ev)        a claim: the word, exactly, from a Twitch or Kick viewer, once per person
 *     status(profileId)            the open drop and the next one's time
 *
 * YouTube viewers never claim (YouTube API policy III.F.3.c: no rewards for chatting); a YouTube line with the word is ignored
 * without an answer, so a drop costs no YouTube quota. Points only; nothing here touches money.
 */
import { formatPoints } from '../viewers/settings.js';
import { POINTS_PLATFORMS } from '../youtube/policy.js';

const isMod = (ev) => (ev?.user?.roles || []).some((r) => r === 'broadcaster' || r === 'moderator');

export function nextDropAt(s, now, rng) {
    const lo = s.minMinutes;
    const hi = Math.max(lo, s.maxMinutes);
    return now + Math.round((lo + rng() * (hi - lo)) * 60_000);
}

export function createDrops({ settingsOf, profilesWithDrops = async () => [], profileOf = async () => null, channelsOf, isLive = async () => true, viewersRef,
    io = null, raise = async () => {}, logger = null, now = () => Date.now(), rng = Math.random } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotDrops] ${msg}`, meta); } catch { /* ignore */ } };
    const svc = () => viewersRef?.current?.service || null;
    const open = new Map();   // pid → { word, amount, claimers, until, claimed: Map(person → name), platforms }
    const next = new Map();   // pid → time of the next automatic drop

    async function say(pid, text, platforms = null) {
        if (!io) return;
        try {
            for (const c of (await channelsOf(pid)).filter((x) => POINTS_PLATFORMS.includes(x.platform) && (!platforms || platforms.has(x.platform)))) {
                await io.sendChat({ profileId: pid, platform: c.platform, channelId: c.platform_user_id, login: c.login, text: String(text).slice(0, 480) }).catch(() => null);
            }
        } catch (err) { log('debug', 'chat failed', { error: err?.message }); }
    }
    async function currency(pid) { try { return (await svc().settingsFor(pid)).currency || 'points'; } catch { return 'points'; } }

    async function drop(profile, { amount = null, by = 'stream bot', claimers = null } = {}) {
        const pid = profile.id;
        const s = (await settingsOf(pid)).drops;
        if (open.has(pid)) return { ok: false, error: 'A drop is already waiting to be claimed.' };
        if (!svc()) return { ok: false, error: 'Loyalty points are not running yet.' };
        const n = amount != null && Number.isFinite(Number(amount)) && Number(amount) > 0 ? Math.min(1_000_000, Math.round(Number(amount))) : s.amount;
        const word = s.words[Math.min(s.words.length - 1, Math.floor(rng() * s.words.length))];
        const d = { word, amount: n, claimers: claimers ? Math.min(50, Math.max(1, Math.round(Number(claimers)))) : s.claimers, until: now() + s.claimSec * 1000, claimed: new Map(), by: String(by).slice(0, 100) };
        open.set(pid, d);
        next.set(pid, nextDropAt(s, now(), rng));
        const cur = await currency(pid);
        await say(pid, `A supply drop landed! The first ${d.claimers} to type ${word} get ${formatPoints(n)} ${cur}.`);
        try { await raise(pid, { platform: 'bot', type: 'economy.drop', channelId: null, user: null, amount: n, currency: 'points', message: word, raw: null, occurredAt: new Date(now()), dedupeKey: null, internal: true, metadata: { word, amount: n, claimers: d.claimers, by: d.by } }); } catch { /* best effort */ }
        return { ok: true, word, amount: n, claimers: d.claimers };
    }

    async function finish(pid, why) {
        const d = open.get(pid);
        if (!d) return null;
        open.delete(pid);
        const cur = await currency(pid);
        const names = [...d.claimed.values()];
        await say(pid, names.length ? `The drop is gone. ${names.join(', ')} got ${formatPoints(d.amount)} ${cur}.` : `Nobody grabbed the drop (${d.word}) in time.`);
        return { why, claimed: names.length };
    }

    async function onChat(pid, ev) {
        const d = open.get(Number(pid));
        if (!d || !ev || ev.type !== 'chat' || !ev.user?.id) return null;
        if (String(ev.message || '').trim().toLowerCase() !== d.word) return null;
        if (!POINTS_PLATFORMS.includes(ev.platform)) return { ignored: 'youtube' };
        if (d.until < now()) { await finish(Number(pid), 'time'); return null; }
        const row = await svc()?.ensureViewer(Number(pid), ev);
        if (!row) return null;
        const key = String(row.personId || row.id);
        if (d.claimed.has(key)) return { already: true };
        d.claimed.set(key, ev.user.name || ev.user.login);
        const r = await svc().changePoints(Number(pid), row.id, d.amount, { kind: 'drop', note: `Point drop (${d.word})`, actor: 'stream bot' }).catch(() => null);
        if (!r?.ok) { d.claimed.delete(key); return null; }
        if (d.claimed.size >= d.claimers) await finish(Number(pid), 'full');
        return { claimed: true, amount: d.amount };
    }

    async function tick() {
        for (const [pid, d] of open) if (d.until < now()) await finish(pid, 'time');
        let list = [];
        try { list = await profilesWithDrops(); } catch { list = []; }
        for (const pid of list) {
            const s = (await settingsOf(pid).catch(() => null))?.drops;
            if (!s?.enabled || open.has(pid)) continue;
            if (!next.has(pid)) { next.set(pid, nextDropAt(s, now(), rng)); continue; }
            if (next.get(pid) > now()) continue;
            const profile = await profileOf(pid);
            if (!profile?.enabled) continue;
            if (!(await isLive(profile).catch(() => false))) { next.set(pid, nextDropAt(s, now(), rng)); continue; }
            await drop(profile, { by: 'timer' }).catch((err) => log('warn', 'drop failed', { error: err?.message }));
        }
    }

    return {
        drop, onChat, tick, finish,
        /** !drop [amount] from a moderator. */
        async command(profile, ev, input = '') {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            const amount = /^\d{1,7}$/.test(String(input || '').trim().split(/\s+/)[0] || '') ? Number(String(input).trim().split(/\s+/)[0]) : null;
            const r = await drop(profile, { amount, by: ev?.user?.name || 'a moderator' });
            return r.ok ? { reply: null, detail: `dropped ${r.amount} (${r.word})` } : { reply: r.error };
        },
        status(pid) {
            const d = open.get(Number(pid));
            return { open: d ? { word: d.word, amount: d.amount, claimers: d.claimers, claimed: d.claimed.size, until: new Date(d.until).toISOString() } : null,
                next: next.has(Number(pid)) ? new Date(next.get(Number(pid))).toISOString() : null };
        },
        _state: { open, next },
    };
}

export default { createDrops, nextDropAt };
