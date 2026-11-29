/*
 * Stream bot Wave G (gaps #41 and #56): loyalty tiers, the free season pass, scheduled point resets and !link.
 *
 *   Tiers      named tiers, each with its own earn multiplier for watch-time points: reached by watch hours or points, or
 *              given by hand (Studio Web, !tier @name gold 30, or an automation) for N days. The highest multiplier that
 *              applies counts; the subscriber multiplier still applies on top.
 *   Season pass  free: XP for minutes watched and messages sent (Twitch and Kick; never bought, never for YouTube), tiers with
 *              a badge, a store item into the inventory, or bonus points. A season lasts N days; the next starts by itself.
 *   Resets     off, monthly (UTC) or when a season ends: every person's points go down to the share the streamer keeps (0-90 %).
 *              Never while points are held for an open bet (it waits for the next check).
 *   !link      one person, two accounts: on Twitch "!link kick:theirkickname", then on Kick "!link twitch:theirtwitchname" within
 *              10 minutes. Both accounts have to type it themselves, so nobody can link someone else. The Kick record's points move
 *              to the Twitch one once (no double counting: watch time and messages stay on each record and are added up where a
 *              person is shown; the inventory and season XP move across once). A YouTube account can be linked; it never earns.
 *
 *   createLoyalty({ estore, viewersRef, settingsOf, stateOf, saveState, store, raise, logger, now })
 *     multiplier(profileId, totals)       the watch-time hook: Map(personId → { watch, points }) → Map(personId → multiplier)
 *     onWatch(profileId, platform, rows, minutes) / onChat(profileId, ev)   season XP
 *     run(profile, command, { ev, input }) → { reply, detail }            !tier, !pass, !link
 *     tick()                              hourly: scheduled resets and season changes
 *     resetNow(profile, by) / newSeason(profile) / grant(profile, viewerRow, tierKey, days, by)
 * Tested in tests/wave-g-economy.test.js.
 */
import { tierFor, passTierIndex, passTiersCrossed, resetDue } from './rules.js';
import { formatPoints, formatWatch } from '../viewers/settings.js';
import { POINTS_PLATFORMS, noRewards } from '../youtube/policy.js';

export const LOYALTY_COMMANDS = Object.freeze([
    { key: 'tier', label: 'Your loyalty tier; moderators: !tier @name tier days' },
    { key: 'pass', label: 'Your season pass (!pass)' },
    { key: 'link', label: 'Link your Twitch and Kick accounts (!link kick:name)' },
]);
export const LOYALTY_COMMAND_KEYS = Object.freeze(LOYALTY_COMMANDS.map((c) => c.key));
const LINK_MS = 10 * 60_000;
const XP_MESSAGE_MS = 60_000;
const isMod = (ev) => (ev?.user?.roles || []).some((r) => r === 'broadcaster' || r === 'moderator');
const PLATFORM_WORDS = Object.freeze({ twitch: 'twitch', kick: 'kick', youtube: 'youtube', yt: 'youtube', tw: 'twitch' });

/** "kick:name" / "twitch:@name" → { platform, login } */
export function parseLinkTarget(text) {
    const m = String(text || '').trim().toLowerCase().match(/^([a-z]{2,7}):@?([a-z0-9_.-]{1,40})$/);
    if (!m || !PLATFORM_WORDS[m[1]]) return null;
    return { platform: PLATFORM_WORDS[m[1]], login: m[2] };
}
/** A season's key: when it started, to the minute (UTC), such as 202611231405. */
const seasonKey = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, '');

export function createLoyalty({ estore, cstore = null, viewersRef, settingsOf, stateOf, saveState, raise = async () => {}, logger = null, now = () => Date.now() } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotLoyalty] ${msg}`, meta); } catch { /* ignore */ } };
    const svc = () => viewersRef?.current?.service || null;
    const vst = () => viewersRef?.current?.vstore || null;
    const pending = new Map();   // `${pid}:${platform}:${login}` → { fromPlatform, fromLogin, fromRow, at }
    const lastXp = new Map();    // `${pid}:${person}` → time of the last message XP
    const person = (row) => row.personId || row.id;

    async function multiplier(profileId, totals) {
        const out = new Map();
        const s = await settingsOf(profileId);
        if (!s.tiers.length || !(await estore.available())) return out;
        const grants = s.tiers.some((t) => t.basis === 'grant') ? await estore.activeGrants(profileId, [...totals.keys()]) : new Map();
        for (const [pid, t] of totals) {
            const tier = tierFor(s.tiers, { watchMinutes: t.watch, points: t.points, grants: grants.get(Number(pid)) || [] });
            if (tier && tier.multiplier !== 1) out.set(pid, tier.multiplier);
        }
        return out;
    }

    async function tierOf(profileId, row) {
        const s = await settingsOf(profileId);
        if (!s.tiers.length) return null;
        const p = await vst().person(profileId, row.id);
        const grants = (await estore.activeGrants(profileId, [person(row)])).get(Number(person(row))) || [];
        return tierFor(s.tiers, { watchMinutes: p.totals.watchMinutes, points: p.points, grants });
    }

    // ── season pass ──
    async function season(profileId, s) {
        const st = await stateOf(profileId);
        if (st.season.key && st.season.endsAt && st.season.endsAt > now()) return st.season;
        const start = now();
        const next = { key: seasonKey(start), startedAt: start, endsAt: start + s.pass.seasonDays * 86_400_000 };
        if (st.season.key === next.key) next.key = `${next.key}b`;   // a new season started by hand in the same minute
        // The season that just ended is remembered, so a "reset when a season ends" still runs after the next one started.
        await saveState(profileId, { ...st, season: next, prevSeasonEndsAt: st.season.endsAt || st.prevSeasonEndsAt || null });
        return next;
    }
    async function reward(profileId, viewerId, t, seasonKey_) {
        const r = t.reward;
        if (r.kind === 'points') await svc()?.changePoints(profileId, viewerId, r.amount, { kind: 'pass', note: `Season pass: ${t.name}`, actor: 'stream bot' }).catch(() => null);
        else if (r.kind === 'item') {
            const item = cstore ? await cstore.getItem(profileId, r.itemId).catch(() => null) : null;
            await estore.addItem(profileId, viewerId, { itemId: r.itemId, name: item?.name || t.name, qty: 1, source: 'pass' });
        }
        await estore.setPassTier(profileId, viewerId, seasonKey_, t.index, r.kind === 'badge' ? r.badge : undefined);
        try { raise(profileId, { platform: 'bot', type: 'pass.tier', channelId: null, user: null, amount: t.xp, currency: null, message: t.name, raw: null, occurredAt: new Date(now()), dedupeKey: null, internal: true, metadata: { tier: t.name, index: t.index + 1, reward: r.kind, viewerId } })?.catch?.(() => {}); } catch { /* best effort */ }
    }
    async function addXp(profileId, awards) {
        if (!awards.size) return [];
        const s = await settingsOf(profileId);
        if (!s.pass.enabled || !(await estore.available())) return [];
        const se = await season(profileId, s);
        const changed = await estore.addXp(profileId, se.key, awards);
        for (const c of changed) for (const t of passTiersCrossed(s.pass.tiers, c.before, c.after)) await reward(profileId, c.viewerId, t, se.key).catch((err) => log('warn', 'pass reward failed', { error: err?.message }));
        return changed;
    }
    async function onWatch(profileId, platform, rows, minutes) {
        if (!POINTS_PLATFORMS.includes(platform)) return [];
        const s = await settingsOf(profileId);
        if (!s.pass.enabled || !s.pass.xpPerMinute) return [];
        const awards = new Map();
        for (const r of rows || []) if (r && !noRewards(r.platform)) awards.set(person(r), (awards.get(person(r)) || 0) + minutes * s.pass.xpPerMinute);
        return addXp(profileId, awards);
    }
    async function onChat(profileId, ev) {
        if (!ev || ev.type !== 'chat' || !ev.user?.id || !POINTS_PLATFORMS.includes(ev.platform) || !svc()) return null;
        const s = await settingsOf(profileId);
        if (!s.pass.enabled || !s.pass.xpPerMessage) return null;
        const row = await svc().ensureViewer(profileId, ev);
        if (!row) return null;
        const k = `${profileId}:${person(row)}`;
        if (now() - (lastXp.get(k) || 0) < XP_MESSAGE_MS) return null;
        if (lastXp.size > 50_000) lastXp.clear();
        lastXp.set(k, now());
        return addXp(profileId, new Map([[person(row), s.pass.xpPerMessage]]));
    }

    // ── resets ──
    async function resetNow(profile, by = 'the streamer', { keepPercent = null } = {}) {
        const pid = profile.id;
        const s = await settingsOf(pid);
        if (await estore.countOpen(pid)) return { ok: false, error: 'Points are held for a bet that is still open. Finish or cancel it first.' };
        const n = await estore.resetPoints(pid, keepPercent ?? s.reset.keepPercent, { actor: String(by).slice(0, 100) });
        await saveState(pid, { ...(await stateOf(pid)), lastResetAt: now() });
        log('info', 'points reset', { profileId: pid, people: n });
        return { ok: true, people: n };
    }
    async function tick(profileIds = []) {
        let done = 0;
        for (const pid of profileIds) {
            try {
                const s = await settingsOf(pid);
                if (s.reset.mode === 'off') continue;
                const st = await stateOf(pid);
                if (s.reset.mode === 'monthly' && !st.lastResetAt) { await saveState(pid, { ...st, lastResetAt: now() }); continue; }   // starts the clock
                const ended = st.season.endsAt && st.season.endsAt <= now() ? st.season.endsAt : st.prevSeasonEndsAt;
                if (!resetDue(s.reset, st, now(), ended)) continue;
                const r = await resetNow({ id: pid }, `scheduled reset (${s.reset.mode})`);
                if (r.ok) done++;
            } catch (err) { log('warn', 'reset check failed', { profileId: pid, error: err?.message }); }
        }
        return done;
    }

    // ── linking ──
    async function link(profile, ev, text) {
        const pid = profile.id;
        if (!(await settingsOf(pid)).link.enabled) return { reply: null, detail: 'account linking is switched off' };
        if (!ev?.user?.id || !['twitch', 'kick', 'youtube'].includes(ev.platform) || !svc()) return { reply: null, detail: 'no viewer for this event' };
        const t = parseLinkTarget(text);
        const who = ev.user.name || ev.user.login;
        if (!t || t.platform === ev.platform) return { reply: `Link your other account like this: !link ${ev.platform === 'kick' ? 'twitch' : 'kick'}:yourname, then type the same the other way round in that chat.` };
        const me = await svc().ensureViewer(pid, ev);
        if (!me) return { reply: null, detail: 'no viewer record' };
        const myLogin = String(ev.user.login || '').toLowerCase();
        // The other side asked first and named this account: finish it.
        const waiting = pending.get(`${pid}:${ev.platform}:${myLogin}`);
        if (waiting && waiting.fromPlatform === t.platform && waiting.fromLogin === t.login && now() - waiting.at < LINK_MS) {
            pending.delete(`${pid}:${ev.platform}:${myLogin}`);
            const other = await vst().get(pid, waiting.fromRow.id);
            if (!other) return { reply: 'That account is gone. Start again.' };
            const [a, b] = other.platform === 'twitch' ? [other, me] : me.platform === 'twitch' ? [me, other] : [other, me];
            const r = await vst().link(pid, a.id, b.id, { actor: `chat:${myLogin}` });
            if (!r.ok) return { reply: r.error === 'already_linked' ? `${who}, one of these accounts is already linked. The streamer can undo it on the Viewers page.` : 'Those accounts could not be linked.' };
            return { reply: `${who}: your ${a.platform === 'kick' ? 'Kick' : a.platform === 'youtube' ? 'YouTube' : 'Twitch'} and ${b.platform === 'kick' ? 'Kick' : b.platform === 'youtube' ? 'YouTube' : 'Twitch'} accounts are now one${r.moved ? `; ${formatPoints(r.moved)} points moved across` : ''}.` };
        }
        if (pending.size > 10_000) pending.clear();
        pending.set(`${pid}:${t.platform}:${t.login}`, { fromPlatform: ev.platform, fromLogin: myLogin, fromRow: me, at: now() });
        return { reply: `${who}: now type !link ${ev.platform}:${myLogin} in ${t.platform === 'kick' ? 'Kick' : t.platform === 'youtube' ? 'YouTube' : 'Twitch'} chat as ${t.login} within 10 minutes.` };
    }

    async function grant(profile, row, tierKey, days, by) {
        const s = await settingsOf(profile.id);
        const t = s.tiers.find((x) => x.key === tierKey || x.name.toLowerCase() === String(tierKey).toLowerCase());
        if (!t) return { ok: false, error: `There is no tier called ${String(tierKey).slice(0, 30)}.` };
        if (noRewards(row.platform)) return { ok: false, error: 'YouTube accounts cannot get a tier that earns points.' };
        const r = await estore.grantTier(profile.id, person(row), t.key, { days, by });
        return { ok: true, tier: t, until: r.until };
    }

    async function run(profile, command, { ev, input = '' } = {}) {
        const pid = profile.id;
        const args = String(input || '').trim().split(/\s+/).filter(Boolean);
        if (command === 'link') return link(profile, ev, args[0]);
        if (noRewards(ev?.platform)) return { reply: 'Tiers and the season pass are on Twitch and Kick only. YouTube does not allow rewards for watching or chatting.', detail: 'Twitch and Kick only' };
        if (!(await estore.available()) || !svc()) return { reply: null, detail: 'starts after the next CertiFried update' };
        const s = await settingsOf(pid);
        const me = await svc().ensureViewer(pid, ev);
        if (!me) return { reply: null, detail: 'no viewer for this event' };
        const who = ev.user.name || ev.user.login;
        if (command === 'tier') {
            if (!s.tiers.length) return { reply: null, detail: 'no tiers set up' };
            if (args.length >= 2 && isMod(ev)) {
                const target = await svc().findTarget(pid, ev, args[0]);
                if (!target) return { reply: `I have not seen ${args[0].replace(/^@/, '').slice(0, 25)} here yet.` };
                const days = /^\d{1,4}$/.test(args[2] || '') ? Number(args[2]) : null;
                const r = await grant(profile, target, args[1], days, `chat:${ev.user.login || who}`);
                return { reply: r.ok ? `${target.name} is now ${r.tier.name}${r.until ? ` until ${r.until.toISOString().slice(0, 10)}` : ''} (${r.tier.multiplier}x points).` : r.error };
            }
            const t = await tierOf(pid, me);
            const next = s.tiers.filter((x) => x.basis !== 'grant' && (!t || x.multiplier > t.multiplier)).sort((a, b) => a.multiplier - b.multiplier)[0];
            return { reply: `${who}: ${t ? `${t.name} (${t.multiplier}x points)` : 'no tier yet'}.${next ? ` Next: ${next.name} at ${next.basis === 'points' ? `${formatPoints(next.min)} points` : `${formatWatch(next.min * 60)} watched`}.` : ''}` };
        }
        if (command === 'pass') {
            if (!s.pass.enabled) return { reply: null, detail: 'the season pass is switched off' };
            const se = await season(pid, s);
            const p = await estore.passOf(pid, person(me), se.key);
            const i = passTierIndex(s.pass.tiers, p.xp);
            const next = s.pass.tiers[i + 1];
            const days = Math.max(0, Math.ceil((se.endsAt - now()) / 86_400_000));
            return { reply: `${who}: ${s.pass.name}, ${formatPoints(p.xp)} XP${i >= 0 ? `, tier ${i + 1} (${s.pass.tiers[i].name})` : ''}${p.badge ? ` · ${p.badge}` : ''}.${next ? ` Next tier at ${formatPoints(next.xp)} XP.` : ' Every tier reached!'} ${days} day${days === 1 ? '' : 's'} left. It is free: watch and chat to earn XP.` };
        }
        return { reply: null, detail: `unknown command ${command}` };
    }

    return {
        multiplier, onWatch, onChat, run, tick, resetNow, grant, tierOf, season, addXp,
        async newSeason(profile) {
            const s = await settingsOf(profile.id);
            const st = await stateOf(profile.id);
            await saveState(profile.id, { ...st, season: { ...st.season, endsAt: now() } });   // ends the current one; season() starts the next
            return season(profile.id, s);
        },
        _state: { pending, lastXp },
    };
}

export default { createLoyalty, LOYALTY_COMMANDS, LOYALTY_COMMAND_KEYS, parseLinkTarget };
