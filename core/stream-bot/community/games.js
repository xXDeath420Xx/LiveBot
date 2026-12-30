/*
 * Stream bot chat games on loyalty points (W2.9; design §15): slots, duels, heists, the viewer line-up and raffles with
 * tickets. Replaces the StreamElements / Streamlabs / Firebot minigames, viewer queue and point raffles.
 *
 *   createGames({ store, viewersRef, io, logger, now, rng, timers, onLineupChange })
 *     run(profile, command, { ev, input }) → { reply, detail }      the chat commands (GAME_COMMANDS)
 *     settingsOf(profileId) / saveSettings(profileId, value)        Community, Chat games (profile settings key `games`)
 *     lineup: state(profileId) → { v, open, liveSize, playing, list }, setOpen(profile, open), nextGroup(profile, { size, expect }),
 *             rotate(profile, { expect }), clear(profile), remove(profile, key), move(profile, key, spot), play(profile, key),
 *             add(profile, { name, note }), apply(profile, body) → { status: 200|400|409, ok, note?, error? } (the dashboard),
 *             discord.join(profile, member, note) / discord.leave(profile, member) / discord.pos(profile, member)
 *               → { result, spot?, total?, cap?, error? }: a Discord member ({ id, login, name }) in the line-up panel's channel or
 *               on its buttons (./lineup-discord.js words the replies). The chat's rules and its serialised read-modify-write,
 *               platform 'discord'; "already in line", "not in line" and "closed" are answered from a plain read, without the lock.
 *     raffle: status(profileId), open(profile, opts, by), draw(profile, by), cancel(profile, by)
 *     heistStatus(profileId)
 *
 * Points move only through the viewer service's changePoints() (core/stream-bot/viewers), so rank-ups and the history work
 * as for every other change. Wave G (gap #56): once the escrow table exists (migration 510, economy/hooks.js), a heist stake,
 * a duel stake and raffle tickets are HELD when the bet is made (taken, so the same points cannot back two bets) and kept or
 * given back when the game ends; a restart gives back whatever was still held. Before that table exists, bets are checked
 * when made and settled when the game ends, as before. Points are a free channel tally; nothing here involves money.
 *
 * The line-up (who plays with the streamer next; the model is ./lineup.js) is kept in the profile settings under
 * `viewerQueue`, so it survives a restart. Every change to it runs one at a time per profile (a promise chain here, and
 * store.updateSettingsKey's row lock across processes), and onLineupChange(profileId) is called after each change that
 * was stored (the Discord panel listens), never for a read or a no-op. Dashboard changes point at people by their stable
 * key, never a list position, and "next" / "rotate" carry the playing group the moderator saw (`expect`), so a double
 * click or a second open dashboard gets a 409 instead of skipping a group. In chat, a second `!lineup next` / `!rotate`
 * within ADVANCE_GAP_MS of the first (two moderators typing it at once) is ignored without a reply. YouTube entries go
 * 30 days after they joined (lineup.js): any change stores the line-up without them, and so does a no-op that finds one.
 * Duels, heists and raffles are short and live in memory.
 * Every game is off until the streamer turns it on; the line-up is closed until a moderator opens it.
 */
import { gamesWithDefaults, spin, slotsResult, slotsNet, heistOutcome, drawRaffle, HEIST_LABEL } from './settings.js';
import { formatPoints } from '../viewers/settings.js';
import { replyInEventChat } from '../music/register.js';
import { POINTS_PLATFORMS, noRewards, YT_POINTS_REPLY } from '../youtube/policy.js';
import { CHAT_MAX as YT_CHAT_MAX } from '../youtube/config.js';
import { economyHooks, liveEscrow } from '../economy/hooks.js';
import {
    lineupOf, toStored, entryKey, cleanNote, cleanAddName, findByName, positionOf, join as luJoin, leave as luLeave, removeKey,
    nextGroup, rotate as luRotate, moveTo, toPlaying, addManual, setOpen as luSetOpen, clearAll, youtubeExpired, LINEUP_CAP, PLAYING_CAP,
} from './lineup.js';

export const GAME_COMMANDS = Object.freeze([
    { key: 'slots', label: 'Slots (!slots 100)' },
    { key: 'duel', label: 'Challenge to a duel (!duel @name 100)' },
    { key: 'accept', label: 'Accept a duel (!accept)' },
    { key: 'decline', label: 'Decline a duel (!decline)' },
    { key: 'heist', label: 'Start or join a heist (!heist 100)' },
    { key: 'join', label: 'Join the line-up, with a note such as your game name (!join name)' },
    { key: 'leave', label: 'Leave the line-up (!leave)' },
    { key: 'lineup', label: 'The line-up; moderators: open, close, next, rotate, remove, move, add, clear (!lineup)' },
    { key: 'pos', label: 'Your spot in the line-up (!pos)' },
    { key: 'rotate', label: 'Moderators: send the playing group to the back (!rotate)' },
    { key: 'move', label: 'Moderators: move someone in the line-up (!move @name 3)' },
    { key: 'add', label: 'Moderators: add someone by name (!add name note)' },
    { key: 'ticket', label: 'Buy raffle tickets (!ticket 3)' },
    { key: 'raffle', label: 'The raffle; moderators: open, draw, cancel (!raffle)' },
]);
export const GAME_KEYS = Object.freeze(GAME_COMMANDS.map((c) => c.key));
const VIEWER_PLATFORMS = POINTS_PLATFORMS;            // points games and raffles (YouTube API policy III.F.3.c)
const LINEUP_PLATFORMS = ['twitch', 'kick', 'youtube']; // the line-up costs nothing, so YouTube may join it
const LINEUP_COMMANDS = Object.freeze(['join', 'leave', 'lineup', 'pos', 'rotate', 'move', 'add']);
const isMod = (ev) => (ev?.user?.roles || []).some((r) => r === 'broadcaster' || r === 'moderator');
const SETTINGS_CACHE_MS = 15_000;
const ADVANCE_GAP_MS = 3000; // chat next/rotate: a second one this soon after the first is the same intent, not another group

export function createGames({ store, viewersRef, io = null, logger = null, now = () => Date.now(), rng = Math.random, timers = true, onLineupChange = () => {} } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotGames] ${msg}`, meta); } catch { /* ignore */ } };
    const cache = new Map();
    const duels = new Map();     // `${pid}:${platform}:${targetUserId}` → duel
    const heists = new Map();    // pid → { entries: Map, platforms: Set, endsAt, timer, target }
    const cooldowns = new Map(); // pid → heist cooldown until
    const raffles = new Map();   // pid → { cost, winners, maxTickets, entries: Map, timer, openedAt }

    async function settingsOf(profileId) {
        const hit = cache.get(Number(profileId));
        if (hit && now() - hit.at < SETTINGS_CACHE_MS) return hit.value;
        const value = gamesWithDefaults(await store.getSettingsKey(profileId, 'games').catch(() => null));
        cache.set(Number(profileId), { at: now(), value });
        return value;
    }
    async function saveSettings(profileId, value) {
        await store.setSettingsKey(profileId, 'games', gamesWithDefaults(value));
        cache.delete(Number(profileId));
    }

    // ── points ──
    const svc = () => viewersRef?.current?.service || null;
    const vst = () => viewersRef?.current?.vstore || null;
    async function ready() { const v = vst(); return !!(svc() && v && await v.available()); }
    async function currency(pid) { try { return (await svc().settingsFor(pid)).currency || 'points'; } catch { return 'points'; } }
    async function me(pid, ev) {
        if (!ev?.user?.id || !VIEWER_PLATFORMS.includes(ev.platform)) return null;
        return svc().ensureViewer(pid, ev);
    }
    async function balance(pid, row) { return (await vst().person(pid, row.id))?.points || 0; }
    async function change(pid, row, delta, kind, note, actor, strict = false, owed = false) {   // owed: winnings of a stake taken before
        if (!delta) return { ok: true, balance: await balance(pid, row) };
        return svc().changePoints(pid, row.id, delta, { strict, kind, owed, note: String(note).slice(0, 200), actor: String(actor || 'stream bot').slice(0, 100) });
    }
    const nameOf = (row, ev) => ev?.user?.name || row?.name || row?.login || 'someone';
    const amountOf = (text, bal) => {
        const t = String(text ?? '').trim().toLowerCase().replace(/,/g, '');
        if (t === 'all') return Math.max(0, Math.floor(bal));
        return /^\d{1,12}$/.test(t) ? Number(t) : null;
    };

    async function say(profileId, platform, text) {
        if (!io) return;
        try { await replyInEventChat(io, profileId, { platform }, text); } catch (err) { log('warn', 'chat failed', { error: err?.message }); }
    }
    async function announce(profileId, platforms, text) {
        for (const p of platforms && platforms.size ? platforms : new Set(['twitch'])) await say(profileId, p, text);
    }

    // ── slots ──
    async function slots(pid, s, ev, args, cur) {
        if (!s.slots.enabled) return { reply: 'Slots are turned off on this channel.' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const bal = await balance(pid, row);
        let bet = amountOf(args[0], bal);
        if (bet != null && String(args[0]).toLowerCase() === 'all') bet = Math.min(bet, s.slots.max);
        if (!bet || bet < s.slots.min || bet > s.slots.max) return { reply: `Bet ${formatPoints(s.slots.min)} to ${formatPoints(s.slots.max)} ${cur}, like this: !slots 100` };
        if (bet > bal) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal)} ${cur}.` };
        const reels = spin(s.slots.symbols, rng);
        const res = slotsResult(reels, s);
        const net = slotsNet(bet, res.multiplier);
        const r = await change(pid, row, net, 'slots', `Slots: ${reels.join(' ')} (${net >= 0 ? '+' : ''}${net})`, `chat:${ev.user.login || ''}`, net < 0);
        if (!r.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(r.balance ?? bal)} ${cur}.` };
        const line = reels.join(' | ');
        if (net > 0) return { reply: `${nameOf(row, ev)} spun ${line} and won ${formatPoints(net)} ${cur} (now ${formatPoints(r.balance)}).` };
        if (net === 0) return { reply: `${nameOf(row, ev)} spun ${line} and got their ${formatPoints(bet)} ${cur} back.` };
        return { reply: `${nameOf(row, ev)} spun ${line} and lost ${formatPoints(bet)} ${cur} (now ${formatPoints(r.balance)}).` };
    }

    // ── duels ──
    function sweepDuels() {
        for (const [k, d] of duels) {
            if (d.until > now()) continue;
            duels.delete(k);
            if (d.holdId) economyHooks.escrow?.release(Number(k.split(':')[0]), d.holdId, 'Duel not answered').catch?.(() => {});
        }
    }
    /** Hold a stake when the escrow is there: { ok, holdId } (holdId null without it), or { ok: false, balance }. */
    async function holdStake(pid, row, amount, kind, note, login) {
        const esc = await liveEscrow();
        if (!esc) return { ok: true, holdId: null };
        const h = await esc.hold(pid, row, amount, { kind, ref: `${kind}:${pid}`, note, actor: `chat:${login || ''}` });
        return h.ok ? { ok: true, holdId: h.holdId } : { ok: false, balance: h.balance ?? 0 };
    }
    async function duel(pid, s, ev, args, cur) {
        if (!s.duel.enabled) return { reply: 'Duels are turned off on this channel.' };
        sweepDuels();
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const targetName = String(args[0] || '').replace(/^@/, '');
        if (!targetName) return { reply: 'Use it like this: !duel @name 100' };
        const target = await svc().findTarget(pid, ev, targetName);
        if (!target || target.platform !== ev.platform) return { reply: `I have not seen ${targetName.slice(0, 25)} here yet.` };
        if (String(target.platformUserId) === String(ev.user.id) || (target.personId || target.id) === (row.personId || row.id)) return { reply: 'You cannot duel yourself.' };
        const notThem = await svc().notCounted?.(pid, target);
        if (notThem) return { reply: notThem };
        const bal = await balance(pid, row);
        const bet = amountOf(args[1], bal);
        if (!bet || bet < s.duel.min || bet > s.duel.max) return { reply: `Bet ${formatPoints(s.duel.min)} to ${formatPoints(s.duel.max)} ${cur}, like this: !duel @name 100` };
        if (bet > bal) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal)} ${cur}.` };
        const key = `${pid}:${ev.platform}:${target.platformUserId}`;
        if (duels.has(key)) return { reply: `${target.name} already has a duel waiting.` };
        const h = await holdStake(pid, row, bet, 'duel', `Duel with ${target.name}: stake held`, ev.user.login);
        if (!h.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(h.balance)} ${cur}.` };
        duels.set(key, { from: row, fromName: nameOf(row, ev), fromUserId: String(ev.user.id), to: target, bet, until: now() + s.duel.expirySec * 1000, holdId: h.holdId });
        return { reply: `${target.name}, ${nameOf(row, ev)} challenges you to a duel for ${formatPoints(bet)} ${cur}. Type !accept within ${s.duel.expirySec} seconds, or !decline.` };
    }
    async function answerDuel(pid, s, ev, accept, cur) {
        sweepDuels();
        if (!ev?.user?.id) return { reply: null, detail: 'no viewer for this event' };
        const key = `${pid}:${ev.platform}:${ev.user.id}`;
        const d = duels.get(key);
        if (!d) return { reply: null, detail: 'no duel waiting' };
        duels.delete(key);
        const who = ev.user.name || d.to.name;
        const back = (why) => (d.holdId ? economyHooks.escrow?.release(pid, d.holdId, why) : null);
        if (!accept) { await back('Duel declined'); return { reply: `${who} declined the duel with ${d.fromName}.` }; }
        if (!s.duel.enabled) { await back('Duels turned off'); return { reply: 'Duels are turned off on this channel.' }; }
        if (d.holdId) {
            // Held stakes (Wave G): the challenger's is already held; hold the answer's, then the winner gets both.
            const h = await holdStake(pid, d.to, d.bet, 'duel', `Duel with ${d.fromName}: stake held`, ev.user.login);
            if (!h.ok || !h.holdId) { await back('Duel not accepted'); return { reply: `${who}, you need ${formatPoints(d.bet)} ${cur} to accept.` }; }
            const fromWins = rng() < 0.5;
            const [winner, wHold, lHold, wName, lName] = fromWins ? [d.from, d.holdId, h.holdId, d.fromName, who] : [d.to, h.holdId, d.holdId, who, d.fromName];
            await economyHooks.escrow.commit(pid, lHold);
            await economyHooks.escrow.release(pid, wHold, 'Duel won: stake back');
            await change(pid, winner, d.bet, 'duel', `Won a duel against ${lName}`, 'duel', false, true);
            return { reply: `${wName} won the duel against ${lName} and takes ${formatPoints(d.bet)} ${cur}.` };
        }
        const [a, b] = [await balance(pid, d.from), await balance(pid, d.to)];
        if (a < d.bet) return { reply: `${d.fromName} no longer has ${formatPoints(d.bet)} ${cur}, so the duel is off.` };
        if (b < d.bet) return { reply: `${who}, you need ${formatPoints(d.bet)} ${cur} to accept.` };
        const fromWins = rng() < 0.5;
        const [winner, loser, wName, lName] = fromWins ? [d.from, d.to, d.fromName, who] : [d.to, d.from, who, d.fromName];
        const took = await change(pid, loser, -d.bet, 'duel', `Lost a duel to ${wName}`, 'duel', true);
        if (!took.ok) return { reply: `${lName} no longer has the ${cur}, so the duel is off.` };
        await change(pid, winner, d.bet, 'duel', `Won a duel against ${lName}`, 'duel', false, true);
        return { reply: `${wName} won the duel against ${lName} and takes ${formatPoints(d.bet)} ${cur}.` };
    }

    // ── heists ──
    async function finishHeist(pid) {
        const h = heists.get(pid);
        if (!h) return null;
        heists.delete(pid);
        clearTimeout(h.timer);
        const s = await settingsOf(pid);
        cooldowns.set(pid, now() + s.heist.cooldownMin * 60_000);
        const cur = await currency(pid);
        const list = [...h.entries.values()];
        const out = heistOutcome(list.map((e) => ({ key: e.key, bet: e.bet })), { heist: { target: h.target } }, rng);
        const got = []; const caught = [];
        for (const r of out.results) {
            const e = h.entries.get(r.key);
            const note = `Heist on the ${out.target}: ${r.escaped ? 'escaped' : 'caught'} (${r.net >= 0 ? '+' : ''}${r.net})`;
            let c;
            if (e.holdId) {
                // Held stake (Wave G): the stake stays taken; an escape pays the stake back plus the winnings.
                await economyHooks.escrow?.commit(pid, e.holdId);
                c = e.bet + r.net > 0 ? await change(pid, e.row, e.bet + r.net, 'heist', note, 'heist', false, true).catch(() => null) : { ok: true };
            } else c = await change(pid, e.row, r.net, 'heist', note, 'heist', false, true).catch(() => null);
            if (!c?.ok) continue;
            (r.escaped ? got : caught).push(`${e.name} (${r.net >= 0 ? '+' : ''}${formatPoints(r.net)})`);
        }
        const text = got.length
            ? `The heist on the ${out.target} is over: ${got.length} of ${list.length} got away. ${got.join(', ')}.${caught.length ? ` Caught: ${caught.join(', ')}.` : ''}`
            : `The heist on the ${out.target} failed: everyone was caught and lost their ${cur}.`;
        await announce(pid, h.platforms, text.slice(0, 480));
        return { text, results: out.results };
    }
    async function heist(pid, s, ev, args, cur) {
        if (!s.heist.enabled) return { reply: 'Heists are turned off on this channel.' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const bal = await balance(pid, row);
        let bet = amountOf(args[0], bal);
        if (bet != null && String(args[0]).toLowerCase() === 'all') bet = Math.min(bet, s.heist.max);
        if (!bet || bet < s.heist.min || bet > s.heist.max) return { reply: `Bet ${formatPoints(s.heist.min)} to ${formatPoints(s.heist.max)} ${cur}, like this: !heist 100` };
        if (bet > bal) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal)} ${cur}.` };
        const key = String(row.personId || row.id);
        let h = heists.get(pid);
        if (!h) {
            const until = cooldowns.get(pid) || 0;
            if (until > now()) return { reply: `The crew is lying low. The next heist can start in ${Math.ceil((until - now()) / 60_000)} min.` };
            const held = await holdStake(pid, row, bet, 'heist', 'Heist: stake held', ev.user.login);
            if (!held.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(held.balance)} ${cur}.` };
            h = heists.get(pid);
            if (h) { if (held.holdId) await economyHooks.escrow?.release(pid, held.holdId, 'Heist: joined twice at once'); return { reply: `${nameOf(row, ev)}, a heist just started: type !heist <amount> again to join it.` }; }
            h = { entries: new Map(), platforms: new Set(), endsAt: now() + s.heist.joinSec * 1000, target: s.heist.target, timer: null };
            heists.set(pid, h);
            if (timers) { h.timer = setTimeout(() => { finishHeist(pid).catch((err) => log('warn', 'heist failed', { error: err?.message })); }, s.heist.joinSec * 1000); h.timer.unref?.(); }
            h.entries.set(key, { key, row, name: nameOf(row, ev), bet, holdId: held.holdId });
            h.platforms.add(ev.platform);
            return { reply: `${nameOf(row, ev)} is planning a heist on the ${HEIST_LABEL[h.target]}. Join with !heist <amount> in the next ${s.heist.joinSec} seconds.` };
        }
        if (h.entries.has(key)) return { reply: `${nameOf(row, ev)}, you are already in this heist.` };
        const held = await holdStake(pid, row, bet, 'heist', 'Heist: stake held', ev.user.login);
        if (!held.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(held.balance)} ${cur}.` };
        if (heists.get(pid) !== h || h.entries.has(key)) { if (held.holdId) await economyHooks.escrow?.release(pid, held.holdId, 'Heist: already over'); return { reply: `${nameOf(row, ev)}, that heist is already over.` }; }
        h.entries.set(key, { key, row, name: nameOf(row, ev), bet, holdId: held.holdId });
        h.platforms.add(ev.platform);
        return { reply: `${nameOf(row, ev)} joined the heist with ${formatPoints(bet)} ${cur} (${h.entries.size} in the crew).` };
    }

    // ── the line-up (pure model: ./lineup.js) ──
    // Every change goes through mutate(): one promise chain per profile in this process (so a burst of !join does not
    // hold a pool connection each while they wait), then the store's row-locked read-modify-write when it has one (so
    // another process writing the same profile cannot lose a change either).
    const chains = new Map(); // pid → the tail of that profile's chain (never rejects); deleted when idle
    function serial(pid, fn) {
        const key = Number(pid);
        const run = (chains.get(key) || Promise.resolve()).then(fn);
        const tail = run.then(() => {}, () => {});
        chains.set(key, tail);
        tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
        return run;
    }
    function notifyChange(pid) {
        const fail = (err) => log('warn', 'onLineupChange failed', { profileId: pid, error: err?.message });
        try { const p = onLineupChange(pid); if (p && typeof p.catch === 'function') p.catch(fail); } catch (err) { fail(err); }
    }
    const noProfile = (pid) => Object.assign(new Error(`stream bot profile ${Number(pid)} not found`), { code: 'NO_PROFILE' });
    /**
     * reducer(state, settings) → a lineup.js result ({ state, changed, … }); resolves to that result once it is stored.
     * Rejects with code NO_PROFILE when the profile row is gone (nothing stored, onLineupChange not called).
     */
    async function mutate(pid, reducer) {
        const s = await settingsOf(pid);
        let cleaned = false; // YouTube entries past their 30 days were left out: store that even when the reducer changed nothing
        const step = (raw) => {
            const t = now();
            const st = lineupOf(raw, { now: t });
            const r = reducer(st, s);
            cleaned = youtubeExpired(raw, { now: t }) > 0;
            return { r, value: r.changed || cleaned ? toStored(r.state || st) : undefined };
        };
        const out = await serial(pid, async () => {
            if (typeof store.updateSettingsKey === 'function') {
                const res = await store.updateSettingsKey(pid, 'viewerQueue', (raw) => {
                    const { r, value } = step(raw);
                    return { value, result: r };
                }, { withRow: true });
                if (!res?.found) throw noProfile(pid);
                return res.result;
            }
            const { r, value } = step(await store.getSettingsKey(pid, 'viewerQueue'));
            if (value !== undefined) await store.setSettingsKey(pid, 'viewerQueue', value);
            return r;
        });
        if (out?.changed || cleaned) notifyChange(pid);
        return out;
    }
    async function lineupState(pid) {
        const [raw, s] = await Promise.all([store.getSettingsKey(pid, 'viewerQueue'), settingsOf(pid)]);
        return { ...lineupOf(raw, { now: now() }), liveSize: s.lineup.liveSize };
    }
    // Chat next/rotate: when the last one was typed, per profile (any moderator; the dashboard has its expect token instead).
    const lastAdvance = new Map();
    function advancedJustNow(pid) {
        const k = Number(pid); const t = now();
        const prev = lastAdvance.get(k);
        if (prev !== undefined && t - prev >= 0 && t - prev < ADVANCE_GAP_MS) return true;
        lastAdvance.set(k, t);
        if (lastAdvance.size > 1000) for (const [key, at] of lastAdvance) if (t - at >= ADVANCE_GAP_MS) lastAdvance.delete(key);
        return false;
    }

    const PLATFORM_TAG = { kick: 'Kick', youtube: 'YouTube', discord: 'Discord' };
    /** "Name (note) (Kick)": the note (already one clean line, no links) tells the streamer who to invite in the game. */
    const lineupLabel = (e) => `${e.name}${e.note ? ` (${e.note})` : ''}${PLATFORM_TAG[e.platform] ? ` (${PLATFORM_TAG[e.platform]})` : ''}`;
    const labels = (list) => list.map(lineupLabel);

    // Chat replies that list people fit the platform's message limit: a character budget per reply, shared by its lists.
    const CHAT_LIMITS = { twitch: 500, kick: 500, youtube: YT_CHAT_MAX };
    const REPLY_MAX = 450;
    const budgetFor = (platform) => Math.min(REPLY_MAX, (CHAT_LIMITS[platform] ?? REPLY_MAX + 20) - 20);
    const countText = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;
    const andMore = (m) => ` and ${m} more`;
    /** As many labels as fit in `room` ("A, B and 3 more"); none fit → none(total) ("3 people"). */
    function fitList({ labels: items, total = items.length, more = andMore, none = countText }, room) {
        let out = ''; let shown = 0;
        for (const item of items) {
            const next = `${out}${shown ? ', ' : ''}${item}`;
            const left = total - shown - 1;
            if (next.length + (left > 0 ? more(left).length : 0) > room) break;
            out = next; shown++;
        }
        if (!shown && total) return none(total);
        return shown < total ? out + more(total - shown) : out;
    }
    /** What a later list keeps back: room for its first person (up to a third of the reply), at least its short form. */
    const keepFor = (l, budget) => {
        const total = l.total ?? l.labels.length;
        const short = (l.none || countText)(total).length;
        const first = l.labels.length ? l.labels[0].length + (total > 1 ? (l.more || andMore)(total - 1).length : 0) : short;
        return Math.max(short, Math.min(first, Math.floor(budget / 3)));
    };
    /**
     * parts: fixed strings and lists ({ labels, total?, more?, none? }) laid out in `budget` characters. The lists fill
     * in order from one shared budget; each later list keeps back room for its first person (keepFor).
     */
    function fitReply(budget, parts) {
        const lists = parts.filter((p) => typeof p !== 'string');
        let room = budget - parts.reduce((a, p) => a + (typeof p === 'string' ? p.length : 0), 0);
        return parts.map((p) => {
            if (typeof p === 'string') return p;
            const reserve = lists.slice(lists.indexOf(p) + 1).reduce((a, l) => a + keepFor(l, budget), 0);
            const text = fitList(p, room - reserve);
            room -= text.length;
            return text;
        }).join('');
    }
    const nextText = (r, st, budget) => (r.playing.length ? fitReply(budget, ['Playing now: ', { labels: labels(r.playing) }, `. ${st.list.length} waiting in line.`]) : 'Nobody is in the line-up.');
    /** Who of the group that played went to the back: with a short line some of them play again, and are not named. */
    function rotateText(r, budget) {
        if (!r.changed) return r.state.playing.length + r.state.list.length ? 'Nobody else is waiting, so the same group keeps playing.' : 'Nobody is in the line-up.';
        const now = new Set(r.playing.map((e) => e.key));
        const back = r.back.filter((e) => !now.has(e.key));
        return back.length ? fitReply(budget, ['Back of the line: ', { labels: labels(back) }, '. Playing now: ', { labels: labels(r.playing) }, '.']) : nextText(r, r.state, budget);
    }
    /** A name typed by a moderator, echoed only when it is a plain name (never a link or markup). */
    const notInLineup = (typed) => { const n = cleanAddName(typed); return n ? `${n} is not in the line-up.` : 'That person is not in the line-up.'; };
    const STALE = 'The line-up changed. Here is the new one.';
    const GONE = 'That person is no longer in the line-up.';
    const sizeArg = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 1 ? Math.min(100, n) : null; };

    /** `who` is { key } (the dashboard: a stable key, never a list position) or { name } (a moderator typing @name). */
    const findWho = (st, who) => (who.key !== undefined ? [...st.playing, ...st.list].find((x) => x.key === who.key) || null : findByName(st, who.name));

    // The line-up actions, shared by chat and the dashboard. Each resolves to the reducer result plus `text` (the reply).
    const act = {
        setOpen: (pid, open) => mutate(pid, (st) => ({ ...luSetOpen(st, open === true), text: open === true ? 'The line-up is open: type !join to get in.' : 'The line-up is closed.' })),
        clear: (pid) => mutate(pid, (st) => ({ ...clearAll(st), text: 'The line-up is empty now.' })),
        next: (pid, { size, expect, budget = REPLY_MAX } = {}) => mutate(pid, (st, s) => {
            const r = nextGroup(st, sizeArg(size) ?? s.lineup.liveSize, { expect });
            return { ...r, text: r.stale ? STALE : nextText(r, r.state, budget) };
        }),
        rotate: (pid, { size, expect, budget = REPLY_MAX } = {}) => mutate(pid, (st, s) => {
            const r = luRotate(st, sizeArg(size) ?? s.lineup.liveSize, { expect });
            return { ...r, text: r.stale ? STALE : rotateText(r, budget) };
        }),
        remove: (pid, who) => mutate(pid, (st) => {
            const e = findWho(st, who);
            if (!e) return { state: st, changed: false, missing: true };
            return { ...removeKey(st, e.key), text: `Took ${e.name} out of the line-up.` };
        }),
        /** `clamp` (chat): a spot past the end means the end. Without it (dashboard) the spot must be 1 to the last one. */
        move: (pid, who, spot, { clamp = false } = {}) => mutate(pid, (st) => {
            const e = findWho(st, who);
            if (!e) return { state: st, changed: false, missing: true };
            const most = st.list.length + (st.list.some((x) => x.key === e.key) ? 0 : 1);
            const want = clamp ? Math.min(most, Math.max(1, Math.round(Number(spot)) || 1)) : Number(spot);
            if (!Number.isInteger(want) || want < 1 || want > most) return { state: st, changed: false, badSpot: true, most };
            const r = moveTo(st, e.key, want);
            return { ...r, text: `Moved ${e.name} to #${r.spot}.` };
        }),
        play: (pid, key) => mutate(pid, (st) => {
            if (st.playing.some((x) => x.key === key)) return { state: st, changed: false, text: '' };
            const e = st.list.find((x) => x.key === key);
            if (!e) return { state: st, changed: false, missing: true };
            if (st.playing.length >= PLAYING_CAP) return { state: st, changed: false, full: true };
            return { ...toPlaying(st, key), text: `${e.name} is playing now.` };
        }),
        add: (pid, { name, note }) => {
            const n = cleanNote(note);
            if (!n.ok) return { changed: false, error: n.error };
            return mutate(pid, (st) => {
                const r = addManual(st, { name, note: n.note }, { now });
                const typed = cleanAddName(name);
                const who = (typed && [...st.playing, ...st.list].find((x) => x.key === entryKey('manual', typed.toLowerCase()))?.name) || typed;
                const text = r.result === 'added' ? `Added ${who} to the line-up at #${r.spot}.`
                    : r.result === 'already' ? `${who} is already in the line-up.`
                        : r.result === 'full' ? `The line-up is full (${LINEUP_CAP}).` : null;
                return { ...r, text };
            });
        },
    };

    async function lineupCmd(pid, s, ev, args) {
        const sub = String(args[0] || '').toLowerCase();
        if (['open', 'close', 'clear', 'next', 'rotate', 'remove', 'move', 'add'].includes(sub)) return modCmd(pid, ev, sub, args.slice(1));
        const st = await lineupState(pid);
        const playing = st.playing.length ? ['Playing now: ', { labels: labels(st.playing) }, '. '] : [];
        if (!st.list.length) return { reply: fitReply(budgetFor(ev?.platform), [...playing, st.open ? 'The line-up is open and empty: type !join to get in.' : 'The line-up is closed.']) };
        const mine = ev?.user?.id ? st.list.findIndex((e) => e.key === entryKey(ev.platform, String(ev.user.id))) : -1;
        const head = { labels: st.list.slice(0, 5).map((e, i) => `${i + 1}. ${lineupLabel(e)}`), total: st.list.length, more: () => ', …', none: () => '…' };
        return { reply: fitReply(budgetFor(ev?.platform), [...playing, `Line-up (${st.list.length}): `, head, `.${mine >= 0 ? ` You are #${mine + 1}.` : ''}`]) };
    }
    /** The moderator line-up commands: `!lineup <sub> …`, and !rotate, !move, !add on their own. */
    async function modCmd(pid, ev, sub, rest) {
        if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
        const who = String(rest[0] || '').replace(/^@/, '').trim();
        const budget = budgetFor(ev?.platform);
        switch (sub) {
            case 'open': case 'close': return { reply: (await act.setOpen(pid, sub === 'open')).text };
            case 'clear': return { reply: (await act.clear(pid)).text };
            case 'next': case 'rotate':
                if (advancedJustNow(pid)) return { reply: null, detail: `ignored: a moderator moved the line-up on less than ${ADVANCE_GAP_MS / 1000} s ago` };
                return { reply: (sub === 'next' ? await act.next(pid, { size: rest[0], budget }) : await act.rotate(pid, { budget })).text };
            case 'remove': {
                if (!who) return { reply: 'Use it like this: !lineup remove @name' };
                const r = await act.remove(pid, { name: who });
                return { reply: r.missing ? notInLineup(who) : r.text };
            }
            case 'move': {
                if (!who || !/^\d{1,3}$/.test(String(rest[1] || ''))) return { reply: 'Use it like this: !move @name 3' };
                const r = await act.move(pid, { name: who }, Number(rest[1]), { clamp: true });
                return { reply: r.missing ? notInLineup(who) : r.text };
            }
            case 'add': {
                if (!cleanAddName(rest[0])) return { reply: 'Use it like this: !add name note' };
                const r = await act.add(pid, { name: rest[0], note: rest.slice(1).join(' ') });
                return { reply: r.error || r.text };
            }
            default: return { reply: null, detail: `unknown line-up command ${sub}` };
        }
    }
    async function join(pid, s, ev, input) {
        if (!ev?.user?.id || !LINEUP_PLATFORMS.includes(ev.platform)) return { reply: null, detail: 'no viewer for this event' };
        const name = String(ev.user.name || ev.user.login).slice(0, 60);
        const note = cleanNote(input);
        if (!note.ok) return { reply: note.error };
        // Members do not go first on YouTube: that would reward a YouTube membership (III.F.3.c). lineup.js enforces it too.
        const sub = !noRewards(ev.platform) && (ev.user.roles || []).includes('subscriber');
        const entry = { platform: ev.platform, id: String(ev.user.id), login: String(ev.user.login || '').toLowerCase(), name, note: note.note, sub };
        const r = await mutate(pid, (st, cfg) => {
            const out = luJoin(st, entry, { max: cfg.lineup.max, subsFirst: cfg.lineup.subsFirst, requireNote: cfg.lineup.requireNote, now });
            // The cap that applied: the streamer's waiting-list size, or the line-up's own 500 (playing + waiting).
            if (out.result === 'full') out.cap = st.list.length >= Math.min(cfg.lineup.max, LINEUP_CAP) ? Math.min(cfg.lineup.max, LINEUP_CAP) : LINEUP_CAP;
            return out;
        });
        switch (r.result) {
            case 'joined': return { reply: `${name} joined the line-up at #${r.spot}.` };
            case 'updated': return { reply: `${name}, your note is saved. You are #${r.spot}.` };
            case 'already': return { reply: `${name}, you are #${r.spot} in the line-up.` };
            case 'playing': return { reply: `${name}, you are playing now.` };
            case 'need_note': return { reply: `${name}, add a note to join, like this: !join YourGameName` };
            case 'full': return { reply: `The line-up is full (${r.cap ?? Math.min(s.lineup.max, LINEUP_CAP)}).` };
            default: return { reply: 'The line-up is closed.' };
        }
    }
    async function leave(pid, s, ev) {
        if (!ev?.user?.id) return { reply: null, detail: 'no viewer for this event' };
        const r = await mutate(pid, (st) => luLeave(st, { platform: ev.platform, id: String(ev.user.id) }));
        if (!r.changed) return { reply: null, detail: 'not in the line-up' };
        return { reply: `${ev.user.name || ev.user.login} left the line-up.` };
    }
    async function pos(pid, ev) {
        if (!ev?.user?.id || !LINEUP_PLATFORMS.includes(ev.platform)) return { reply: null, detail: 'no viewer for this event' };
        const name = String(ev.user.name || ev.user.login).slice(0, 60);
        const p = positionOf(await lineupState(pid), { platform: ev.platform, id: String(ev.user.id) });
        if (!p) return { reply: `${name}, you are not in the line-up. Type !join to get in.` };
        return { reply: p.where === 'playing' ? `${name}, you are playing now.` : `${name}, you are #${p.spot} of ${p.total}.` };
    }

    // A Discord member in the panel's channel or on its buttons (./lineup-discord.js). Only these take platform 'discord':
    // chat events never do, so a Twitch or Kick !join, !leave or !pos is unchanged. Results only; lineup-discord.js words them.
    const discordMember = (m) => ({ id: String(m?.id ?? ''), login: String(m?.login || '').toLowerCase().slice(0, 60), name: String(m?.name || m?.login || '').slice(0, 60) });
    const noProfileResult = (err) => { if (err?.code === 'NO_PROFILE') return { result: 'no_profile' }; throw err; };
    const discordLineup = {
        join: async (profile, member, note = '') => {
            const m = discordMember(member);
            if (!m.id) return { result: 'none' };
            const n = cleanNote(note);
            if (!n.ok) return { result: 'bad_note', error: n.error };
            const key = entryKey('discord', m.id);
            try {
                // A plain read first: already in line with nothing to change, or a closed line-up, needs no row lock.
                const st = await lineupState(profile.id);
                const pi = st.playing.findIndex((e) => e.key === key);
                if (pi >= 0) return { result: 'playing', spot: pi + 1 };
                const li = st.list.findIndex((e) => e.key === key);
                if (li >= 0 && (!n.note || n.note === st.list[li].note)) return { result: 'already', spot: li + 1 };
                if (li < 0 && !st.open) return { result: 'closed' };
                const entry = { platform: 'discord', id: m.id, login: m.login, name: m.name, note: n.note, sub: false };
                const r = await mutate(profile.id, (cur, cfg) => {
                    const out = luJoin(cur, entry, { max: cfg.lineup.max, subsFirst: cfg.lineup.subsFirst, requireNote: cfg.lineup.requireNote, now });
                    if (out.result === 'full') out.cap = cur.list.length >= Math.min(cfg.lineup.max, LINEUP_CAP) ? Math.min(cfg.lineup.max, LINEUP_CAP) : LINEUP_CAP;
                    return out;
                });
                return { result: r.result, spot: r.spot ?? null, ...(r.cap ? { cap: r.cap } : {}) };
            } catch (err) { return noProfileResult(err); }
        },
        leave: async (profile, member) => {
            const m = discordMember(member);
            if (!m.id) return { result: 'none' };
            try {
                if (!positionOf(await lineupState(profile.id), { platform: 'discord', id: m.id })) return { result: 'not_in' };
                const r = await mutate(profile.id, (st) => luLeave(st, { platform: 'discord', id: m.id }));
                return { result: r.changed ? 'left' : 'not_in' };
            } catch (err) { return noProfileResult(err); }
        },
        pos: async (profile, member) => {
            const m = discordMember(member);
            if (!m.id) return { result: 'none' };
            const p = positionOf(await lineupState(profile.id), { platform: 'discord', id: m.id });
            if (!p) return { result: 'not_in' };
            return p.where === 'playing' ? { result: 'playing' } : { result: 'pos', spot: p.spot, total: p.total };
        },
    };

    /**
     * The dashboard's line-up actions: { action, key, spot, name, note, expect } → { status, ok, note } or { status, ok: false, error }.
     * 400 bad input or the person is gone, 409 a stale `expect` (next/rotate), 404 the profile itself is gone.
     */
    async function apply(profile, body) {
        try { return await applyAction(profile, body); } catch (err) {
            if (err?.code === 'NO_PROFILE') return { status: 404, ok: false, error: 'This stream bot profile no longer exists.' };
            throw err;
        }
    }
    async function applyAction(profile, body) {
        const b = body && typeof body === 'object' ? body : {};
        const pid = profile.id;
        const key = typeof b.key === 'string' ? b.key.slice(0, 200) : '';
        const expect = typeof b.expect === 'string' ? b.expect : undefined;
        const ok = (r) => ({ status: 200, ok: true, note: r.text || '' });
        const bad = (error, status = 400) => ({ status, ok: false, error });
        let r;
        switch (String(b.action || '')) {
            case 'open': case 'close': return ok(await act.setOpen(pid, b.action === 'open'));
            case 'clear': return ok(await act.clear(pid));
            case 'next': r = await act.next(pid, { expect }); return r.stale ? bad(STALE, 409) : ok(r);
            case 'rotate': r = await act.rotate(pid, { expect }); return r.stale ? bad(STALE, 409) : ok(r);
            case 'remove': r = key ? await act.remove(pid, { key }) : { missing: true }; return r.missing ? bad(GONE) : ok(r);
            case 'move':
                r = key ? await act.move(pid, { key }, b.spot === '' || b.spot === null || b.spot === undefined ? NaN : Number(b.spot)) : { missing: true };
                if (r.missing) return bad(GONE);
                return r.badSpot ? bad(`Pick a spot from 1 to ${r.most}.`) : ok(r);
            case 'play':
                r = key ? await act.play(pid, key) : { missing: true };
                if (r.missing) return bad(GONE);
                return r.full ? bad(`The playing group is full (${PLAYING_CAP}).`) : ok(r);
            case 'add':
                r = await act.add(pid, { name: b.name, note: b.note });
                if (r.error) return bad(r.error);
                if (r.result === 'bad_name') return bad('Type a name of 1 to 25 letters, numbers, spaces, _ . or -.');
                return r.result === 'added' ? ok(r) : bad(r.text);
            default: return bad('Unknown action.');
        }
    }

    // ── raffles ──
    async function raffleOpen(profile, { cost, winners, maxTickets, autoDrawSec } = {}, by = 'a moderator') {
        const pid = profile.id;
        if (raffles.has(pid)) return { ok: false, error: 'A raffle is already open.' };
        const s = await settingsOf(pid);
        const r = {
            cost: Number.isFinite(Number(cost)) && cost !== '' && cost != null ? Math.max(0, Math.round(Number(cost))) : s.raffle.ticketCost,
            winners: Number.isFinite(Number(winners)) && winners ? Math.min(20, Math.max(1, Math.round(Number(winners)))) : s.raffle.winners,
            maxTickets: Number.isFinite(Number(maxTickets)) && maxTickets ? Math.min(1000, Math.max(1, Math.round(Number(maxTickets)))) : s.raffle.maxTickets,
            entries: new Map(), platforms: new Set(), timer: null, openedAt: now(), openedBy: String(by).slice(0, 100),
        };
        const auto = autoDrawSec != null && autoDrawSec !== '' ? Math.min(3600, Math.max(0, Math.round(Number(autoDrawSec) || 0))) : s.raffle.autoDrawSec;
        raffles.set(pid, r);
        if (auto && timers) { r.timer = setTimeout(() => { raffleDraw(profile, 'the timer').catch((err) => log('warn', 'raffle draw failed', { error: err?.message })); }, auto * 1000); r.timer.unref?.(); }
        const cur = await currency(pid);
        const text = `A raffle is open: ${r.cost ? `${formatPoints(r.cost)} ${cur} a ticket` : 'tickets are free'}, up to ${r.maxTickets} each, ${r.winners} winner${r.winners === 1 ? '' : 's'}. Type !ticket or !ticket 3.${r.cost ? ' Tickets are paid when the winners are drawn.' : ''}${auto ? ` Drawn in ${auto >= 120 ? `${Math.round(auto / 60)} min` : `${auto} seconds`}.` : ''}`;
        return { ok: true, text };
    }
    async function raffleDraw(profile, by = 'a moderator') {
        const pid = profile.id;
        const r = raffles.get(pid);
        if (!r) return { ok: false, error: 'No raffle is open.' };
        raffles.delete(pid);
        clearTimeout(r.timer);
        const cur = await currency(pid);
        const paid = [];
        for (const e of r.entries.values()) {
            const cost = r.cost * e.tickets;
            if (e.holds?.length) {
                // Held when the tickets were bought (Wave G): keep them now.
                for (const id of e.holds) await economyHooks.escrow?.commit(pid, id);
            } else if (cost) {
                const c = await change(pid, e.row, -cost, 'raffle', `${e.tickets} raffle ticket${e.tickets === 1 ? '' : 's'}`, `raffle (${by})`, true).catch(() => null);
                if (!c?.ok) continue;
            }
            paid.push(e);
        }
        const won = drawRaffle(paid.map((e) => ({ key: e.key, tickets: e.tickets, name: e.name })), r.winners, rng);
        const text = !r.entries.size ? 'The raffle closed with no entries.'
            : !won.length ? `Nobody in the raffle had enough ${cur} for their tickets, so there is no winner.`
                : `Raffle winner${won.length === 1 ? '' : 's'}: ${won.map((w) => w.name).join(', ')}. ${paid.length} ${paid.length === 1 ? 'person' : 'people'} took part.`;
        await announce(pid, r.platforms, text);
        return { ok: true, text, winners: won.map((w) => w.name), entries: paid.length };
    }
    async function raffleCancel(profile) {
        const r = raffles.get(profile.id);
        if (!r) return { ok: false, error: 'No raffle is open.' };
        raffles.delete(profile.id);
        clearTimeout(r.timer);
        for (const e of r.entries.values()) for (const id of e.holds || []) await economyHooks.escrow?.release(profile.id, id, 'Raffle cancelled');
        return { ok: true, text: 'The raffle was cancelled. Nobody paid for their tickets.' };
    }
    function raffleStatus(profileId) {
        const r = raffles.get(Number(profileId));
        if (!r) return null;
        return { cost: r.cost, winners: r.winners, maxTickets: r.maxTickets, entries: r.entries.size, tickets: [...r.entries.values()].reduce((a, e) => a + e.tickets, 0),
            names: [...r.entries.values()].slice(0, 100).map((e) => ({ name: e.name, tickets: e.tickets })), openedAt: new Date(r.openedAt).toISOString() };
    }
    async function ticket(pid, profile, ev, args, cur) {
        const r = raffles.get(pid);
        if (!r) return { reply: 'No raffle is open right now.' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const want = args[0] ? Number(String(args[0]).replace(/,/g, '')) : 1;
        if (!Number.isInteger(want) || want < 1) return { reply: 'Use it like this: !ticket or !ticket 3' };
        const key = String(row.personId || row.id);
        const e = r.entries.get(key) || { key, row, name: nameOf(row, ev), tickets: 0 };
        const total = Math.min(r.maxTickets, e.tickets + want);
        if (total === e.tickets) return { reply: `${e.name}, you have the most tickets allowed (${r.maxTickets}).` };
        const bal = await balance(pid, row);
        const extra = r.cost * (total - e.tickets);
        const owed = e.holds?.length ? extra : r.cost * total;
        if (owed > bal) return { reply: `${e.name}, ${total} ticket${total === 1 ? '' : 's'} cost ${formatPoints(r.cost * total)} ${cur} and you have ${formatPoints(bal + (e.holds?.length ? r.cost * e.tickets : 0))}.` };
        let held = false;
        if (extra > 0 && (e.holds?.length || !e.tickets)) {
            // Wave G: with the escrow table, the tickets are paid (held) now and given back if the raffle is cancelled.
            const h = await holdStake(pid, row, extra, 'raffle', `${total - e.tickets} raffle ticket${total - e.tickets === 1 ? '' : 's'}`, ev.user.login);
            if (!h.ok) return { reply: `${e.name}, you have ${formatPoints(h.balance)} ${cur}.` };
            if (h.holdId) { if (raffles.get(pid) !== r) { await economyHooks.escrow?.release(pid, h.holdId, 'Raffle already drawn'); return { reply: 'That raffle just closed. Your points went back.' }; } e.holds = [...(e.holds || []), h.holdId]; held = true; }
        }
        e.tickets = total;
        r.entries.set(key, e);
        r.platforms.add(ev.platform);
        return { reply: `${e.name} has ${total} ticket${total === 1 ? '' : 's'}${r.cost ? ` (${formatPoints(r.cost * total)} ${cur}, ${held || e.holds?.length ? 'held until the draw' : 'paid at the draw'})` : ''}.` };
    }
    async function raffleCmd(pid, profile, ev, args, cur) {
        const sub = String(args[0] || '').toLowerCase();
        if (['open', 'start', 'draw', 'end', 'cancel'].includes(sub)) {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            const by = ev?.user?.name || 'a moderator';
            if (sub === 'open' || sub === 'start') { const o = await raffleOpen(profile, { cost: args[1], winners: args[2] }, by); return { reply: o.ok ? o.text : o.error }; }
            if (sub === 'cancel') { const o = await raffleCancel(profile); return { reply: o.ok ? o.text : o.error }; }
            const o = await raffleDraw(profile, by);
            return o.ok ? { reply: null, detail: o.text } : { reply: o.error };   // the draw announces itself
        }
        const st = raffleStatus(pid);
        if (!st) return { reply: 'No raffle is open right now.' };
        return { reply: `The raffle is open: ${st.cost ? `${formatPoints(st.cost)} ${cur} a ticket` : 'free tickets'}, ${st.entries} ${st.entries === 1 ? 'person' : 'people'} with ${st.tickets} ticket${st.tickets === 1 ? '' : 's'}. Type !ticket to enter.` };
    }

    async function run(profile, command, { ev, input = '' } = {}) {
        const pid = profile.id;
        const args = String(input || '').trim().split(/\s+/).filter(Boolean);
        const s = await settingsOf(pid);
        if (LINEUP_COMMANDS.includes(command)) {   // free on every platform, YouTube included: before the points check
            try {
                if (command === 'join') return await join(pid, s, ev, input);
                if (command === 'leave') return await leave(pid, s, ev);
                if (command === 'pos') return await pos(pid, ev);
                if (command === 'lineup') return await lineupCmd(pid, s, ev, args);
                return await modCmd(pid, ev, command, args);   // rotate, move, add
            } catch (err) {
                if (err?.code === 'NO_PROFILE') return { reply: null, detail: 'this stream bot profile no longer exists' };
                throw err;
            }
        }
        if (noRewards(ev?.platform)) return { reply: YT_POINTS_REPLY, detail: 'points games and raffles are Twitch and Kick only' };
        if (!(await ready())) return { reply: null, detail: 'viewer points start after the next CertiFried update' };
        const cur = await currency(pid);
        switch (command) {
            case 'slots': return slots(pid, s, ev, args, cur);
            case 'duel': return duel(pid, s, ev, args, cur);
            case 'accept': return answerDuel(pid, s, ev, true, cur);
            case 'decline': return answerDuel(pid, s, ev, false, cur);
            case 'heist': return heist(pid, s, ev, args, cur);
            case 'ticket': return ticket(pid, profile, ev, args, cur);
            case 'raffle': return raffleCmd(pid, profile, ev, args, cur);
            default: return { reply: null, detail: `unknown command ${command}` };
        }
    }

    return {
        run, settingsOf, saveSettings, finishHeist,
        heistStatus: (profileId) => { const h = heists.get(Number(profileId)); return h ? { target: HEIST_LABEL[h.target], crew: h.entries.size, endsAt: new Date(h.endsAt).toISOString() } : null; },
        lineup: {
            state: lineupState,
            setOpen: (profile, open) => act.setOpen(profile.id, open === true),
            nextGroup: (profile, { size, expect } = {}) => act.next(profile.id, { size, expect }),
            rotate: (profile, { expect } = {}) => act.rotate(profile.id, { expect }),
            clear: (profile) => act.clear(profile.id),
            remove: (profile, key) => act.remove(profile.id, { key: String(key ?? '') }),
            move: (profile, key, spot) => act.move(profile.id, { key: String(key ?? '') }, spot),
            play: (profile, key) => act.play(profile.id, String(key ?? '')),
            add: (profile, { name, note } = {}) => act.add(profile.id, { name, note }),
            apply,
            discord: discordLineup,
        },
        raffle: { status: raffleStatus, open: raffleOpen, draw: raffleDraw, cancel: raffleCancel },
        announce,
        close() { for (const h of heists.values()) clearTimeout(h.timer); for (const r of raffles.values()) clearTimeout(r.timer); heists.clear(); raffles.clear(); duels.clear(); },
        _state: { duels, heists, raffles, cooldowns, chains },
    };
}

export default { createGames, GAME_COMMANDS, GAME_KEYS };
