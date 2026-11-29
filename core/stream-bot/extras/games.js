/*
 * Stream bot wave 3 (W3.8): auctions (!bid), emote bingo, vote kick and the extra currencies. Replaces Firebot's Bid game,
 * StreamElements' Emote Bingo and Votekick, and Firebot's "as many currencies as you wish".
 *
 *   createExtraGames({ store, viewersRef, cstore, io, raise, timeout, logger, now, rng, timers })
 *     run(profile, command, { ev, input })  → { reply, detail }     EXTRA_COMMANDS; currency commands are 'currency:<key>'
 *     onChat(profileId, ev)                 bingo guesses, vote-kick targets seen, chat earning of currencies
 *     settingsOf(pid) / saveSettings(pid, v) the profile settings key `extras` (settings.js)
 *     status(pid)                           { auction, bingo } for the More games page
 *     changeCurrency(pid, ev|viewer, key, delta, opts)  the "Give or take a currency" step and the condition
 *
 * Points move only through the viewer service's changePoints() (rank-ups, history), currencies through currency-store.js.
 * A bid is checked when made and paid when the auction closes, so an auction cut off by a restart charges nobody.
 * Only Twitch and Kick viewers take part (YouTube viewers earn nothing: YouTube API rule).
 * Tested in tests/stream-bot-wave3.test.js.
 */
import { extrasWithDefaults } from './settings.js';
import { formatPoints } from '../viewers/settings.js';
import { replyInEventChat } from '../music/register.js';
import { economyHooks, liveEscrow } from '../economy/hooks.js';

export const EXTRA_COMMANDS = Object.freeze([
    { key: 'bid', label: 'Bid in the auction (!bid 500)' },
    { key: 'auction', label: 'The auction; moderators: open <item>, close, cancel (!auction)' },
    { key: 'bingo', label: 'Emote bingo; moderators: start [prize], stop (!bingo)' },
    { key: 'votekick', label: 'Vote to time someone out (!votekick @name)' },
]);
export const EXTRA_KEYS = Object.freeze(EXTRA_COMMANDS.map((c) => c.key));
export const GAME_PLATFORMS = Object.freeze(['twitch', 'kick']);
const isMod = (ev) => (ev?.user?.roles || []).some((r) => r === 'broadcaster' || r === 'moderator');
const SETTINGS_MS = 15_000;
const EARN_EVERY_MS = 60_000;
const RECENT_MS = 15 * 60_000;

export function createExtraGames({ store, viewersRef, cstore = null, io = null, raise = async () => {}, timeout = null, logger = null,
    now = () => Date.now(), rng = Math.random, timers = true } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotExtras] ${msg}`, meta); } catch { /* ignore */ } };
    const cache = new Map();
    const auctions = new Map();   // pid → { item, bids: Map(viewerId → { row, amount, ev }), platforms: Set, endsAt, timer, by }
    const bingos = new Map();     // pid → { word, choices, prize, endsAt, timer, platforms }
    const votes = new Map();      // `${pid}:${platform}:${targetId}` → { voters: Map(voter → at), target }
    const kicked = new Map();     // same key → until (no second vote kick soon after)
    const recent = new Map();     // `${pid}:${platform}:${login}` → { id, name, login, roles, channelId, at }
    const earned = new Map();     // `${pid}:${viewer}:${key}` → at

    async function settingsOf(pid) {
        const hit = cache.get(Number(pid));
        if (hit && now() - hit.at < SETTINGS_MS) return hit.value;
        const value = extrasWithDefaults(await store.getSettingsKey(pid, 'extras').catch(() => null));
        cache.set(Number(pid), { at: now(), value });
        return value;
    }
    async function saveSettings(pid, value) {
        await store.setSettingsKey(pid, 'extras', extrasWithDefaults(value));
        cache.delete(Number(pid));
    }

    const svc = () => viewersRef?.current?.service || null;
    const vst = () => viewersRef?.current?.vstore || null;
    async function pointsReady() { const v = vst(); return !!(svc() && v && await v.available()); }
    async function me(pid, ev) {
        if (!ev?.user?.id || !GAME_PLATFORMS.includes(ev.platform) || !svc()) return null;
        return svc().ensureViewer(pid, ev);
    }
    async function pointName(pid) { try { return (await svc().settingsFor(pid)).currency || 'points'; } catch { return 'points'; } }
    async function points(pid, row) { return (await vst().person(pid, row.id))?.points || 0; }
    const nameOf = (row, ev) => ev?.user?.name || row?.display_name || row?.name || row?.login || 'someone';
    const whole = (t) => { const s = String(t ?? '').trim().replace(/,/g, ''); return /^\d{1,13}$/.test(s) ? Number(s) : null; };
    async function say(pid, platform, text, channelId = null) {
        if (!io) return;
        try { await replyInEventChat(io, pid, { platform, channelId }, text); } catch (err) { log('warn', 'chat failed', { error: err?.message }); }
    }
    async function announce(pid, platforms, text) { for (const p of platforms?.size ? platforms : new Set(['twitch'])) await say(pid, p, text); }
    const later = (ms, fn) => {
        if (!timers) return null;
        const t = setTimeout(() => { Promise.resolve(fn()).catch((err) => log('warn', 'timer failed', { error: err?.message })); }, ms);
        t.unref?.();
        return t;
    };
    const fireEvent = (pid, ev, type, extra) => raise(pid, { platform: ev?.platform || 'twitch', type, channelId: ev?.channelId ?? null, user: extra.user ?? null,
        amount: extra.amount ?? null, currency: extra.currency ?? null, message: extra.message ?? null, metadata: extra.metadata || {}, raw: null,
        occurredAt: new Date(now()), dedupeKey: null, internal: true }).catch?.(() => {});

    // ── auction ──
    async function openAuction(profile, s, ev, rest) {
        const pid = profile.id;
        if (!isMod(ev)) return { reply: null, detail: 'only moderators open an auction' };
        if (auctions.has(pid)) return { reply: `An auction for ${auctions.get(pid).item} is already open.` };
        let words = String(rest || '').trim().split(/\s+/).filter(Boolean);
        let secs = s.auction.durationSec;
        if (words.length && /^\d{2,4}$/.test(words[0])) { secs = Math.min(1800, Math.max(15, Number(words[0]))); words = words.slice(1); }
        const item = words.join(' ').slice(0, 100);
        if (!item) return { reply: 'Use it like this: !auction open 120 Pick the next game' };
        const cur = await pointName(pid);
        const a = { item, bids: new Map(), platforms: new Set([ev.platform]), endsAt: now() + secs * 1000, by: ev.user?.name || 'a moderator', timer: null };
        a.timer = later(secs * 1000, () => closeAuction(profile, 'time'));
        auctions.set(pid, a);
        return { reply: `Auction open for ${item}: bid with !bid and a number of ${cur} (at least ${formatPoints(s.auction.minBid)}). It closes in ${secs} seconds.` };
    }
    async function closeAuction(profile, why = 'closed') {
        const pid = profile.id;
        const a = auctions.get(pid);
        if (!a) return { reply: 'No auction is open.' };
        auctions.delete(pid);
        if (a.timer) clearTimeout(a.timer);
        const cur = await pointName(pid);
        const sorted = [...a.bids.values()].sort((x, y) => y.amount - x.amount || x.at - y.at);
        for (const b of sorted) {
            // Wave G: the leading bid is held (economy/hooks.js); keep it. Otherwise take the points now, as before.
            const r = b.holdId ? { ok: !!(await economyHooks.escrow?.commit(pid, b.holdId)) }
                : await svc().changePoints(pid, b.row.id, -b.amount, { strict: true, kind: 'auction', note: `Auction: ${a.item}`.slice(0, 200), actor: 'stream bot' });
            if (!r.ok) continue;
            await fireEvent(pid, b.ev, 'bid.won', { user: b.ev.user, amount: b.amount, currency: cur, message: a.item, metadata: { item: a.item, bid: b.amount, bids: a.bids.size } });
            const text = `${b.name} won ${a.item} for ${formatPoints(b.amount)} ${cur}.`;
            if (why === 'time') await announce(pid, a.platforms, text);
            return { reply: text };
        }
        const text = sorted.length ? `The auction for ${a.item} closed, but no bidder still had enough ${cur}.` : `The auction for ${a.item} closed with no bids.`;
        if (why === 'time') await announce(pid, a.platforms, text);
        return { reply: text };
    }
    async function bid(profile, s, ev, args) {
        const pid = profile.id;
        const a = auctions.get(pid);
        if (!a) return { reply: null, detail: 'no auction is open' };
        if (!(await pointsReady())) return { reply: null, detail: 'viewer points are not running' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no Twitch or Kick viewer for this event' };
        const cur = await pointName(pid);
        const n = whole(args[0]);
        const high = Math.max(0, ...[...a.bids.values()].map((b) => b.amount));
        if (!n || n < s.auction.minBid) return { reply: `Bid at least ${formatPoints(s.auction.minBid)} ${cur}, like this: !bid ${Math.max(s.auction.minBid, high + 1)}` };
        if (n <= high) return { reply: `${nameOf(row, ev)}, the highest bid is ${formatPoints(high)} ${cur}; bid more than that.` };
        const key = row.personId || row.id;
        const mineHeld = a.bids.get(key)?.holdId ? a.bids.get(key).amount : 0;
        const bal = await points(pid, row);
        if (n > bal + mineHeld) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal + mineHeld)} ${cur}.` };
        // Wave G: the leading bid is held, so the same points cannot back two bets; the bid it beats is given back.
        let holdId = null;
        const esc = await liveEscrow();
        if (esc) {
            const prevMine = a.bids.get(key);
            if (prevMine?.holdId) { await esc.release(pid, prevMine.holdId, `Auction: raised own bid on ${a.item}`.slice(0, 200)); prevMine.holdId = null; }
            const h = await esc.hold(pid, row, n, { kind: 'auction', ref: `auction:${pid}`, note: `Auction bid: ${a.item}`.slice(0, 200), actor: `chat:${ev.user?.login || ''}` });
            if (!h.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(h.balance ?? 0)} ${cur}.` };
            // Another bid (or the close) may have come in while this one was being held.
            const others = Math.max(0, ...[...a.bids.entries()].filter(([k]) => k !== key).map(([, b]) => b.amount));
            if (auctions.get(pid) !== a || n <= others) { await esc.release(pid, h.holdId, 'Auction: outbid while bidding'); return { reply: `${nameOf(row, ev)}, someone bid more just now. Your points went back.` }; }
            holdId = h.holdId;
            for (const [k, b] of a.bids) if (k !== key && b.holdId) { await esc.release(pid, b.holdId, `Auction: outbid on ${a.item}`.slice(0, 200)); b.holdId = null; }
        }
        a.bids.set(key, { row, amount: n, ev, name: nameOf(row, ev), at: now(), holdId });
        a.platforms.add(ev.platform);
        return { reply: `${nameOf(row, ev)} leads with ${formatPoints(n)} ${cur} for ${a.item}.` };
    }

    // ── emote bingo ──
    async function startBingo(profile, s, ev, rest) {
        const pid = profile.id;
        if (!isMod(ev)) return { reply: null, detail: 'only moderators start bingo' };
        if (bingos.has(pid)) return { reply: 'Emote bingo is already running: send the right emote to win.' };
        const prizeIn = whole(String(rest || '').trim().split(/\s+/)[0]);
        const prize = prizeIn != null ? Math.min(1_000_000, prizeIn) : s.bingo.prize;
        const choices = s.bingo.emotes;
        const word = choices[Math.floor(rng() * choices.length)];
        const b = { word, choices, prize, platforms: new Set([ev.platform]), endsAt: now() + s.bingo.durationSec * 1000, timer: null };
        b.timer = later(s.bingo.durationSec * 1000, async () => {
            if (bingos.get(pid) !== b) return;
            bingos.delete(pid);
            await announce(pid, b.platforms, `Nobody found it: the bingo emote was ${word}.`);
        });
        bingos.set(pid, b);
        const cur = await pointName(pid);
        return { reply: `Emote bingo! One of these is the winner: ${choices.join(' ')}. Send just that emote to win${prize ? ` ${formatPoints(prize)} ${cur}` : ''}.` };
    }
    async function stopBingo(profile, ev) {
        if (!isMod(ev)) return { reply: null, detail: 'only moderators stop bingo' };
        const b = bingos.get(profile.id);
        if (!b) return { reply: 'Emote bingo is not running.' };
        bingos.delete(profile.id);
        if (b.timer) clearTimeout(b.timer);
        return { reply: `Bingo stopped. The emote was ${b.word}.` };
    }
    async function bingoGuess(pid, ev) {
        const b = bingos.get(pid);
        if (!b || !GAME_PLATFORMS.includes(ev.platform) || !ev.user?.id) return;
        b.platforms.add(ev.platform);
        const words = String(ev.message || '').replace(/\[emote:\d+:([^\]]{1,60})\]/g, ' $1 ').trim().split(/\s+/);
        if (words.length !== 1 || words[0] !== b.word) return;
        bingos.delete(pid);
        if (b.timer) clearTimeout(b.timer);
        const cur = await pointName(pid);
        let paid = false;
        if (b.prize && await pointsReady()) {
            const row = await me(pid, ev);
            if (row) paid = (await svc().changePoints(pid, row.id, b.prize, { kind: 'bingo', note: `Emote bingo: ${b.word}`, actor: 'stream bot' })).ok;
        }
        await fireEvent(pid, ev, 'bingo.won', { user: ev.user, amount: b.prize, currency: cur, message: b.word, metadata: { emote: b.word, prize: b.prize } });
        await say(pid, ev.platform, `${ev.user.name || ev.user.login} found it: ${b.word}!${paid ? ` +${formatPoints(b.prize)} ${cur}.` : ''}`, ev.channelId);
    }

    // ── vote kick ──
    async function votekick(profile, s, ev, args) {
        const pid = profile.id;
        if (!GAME_PLATFORMS.includes(ev?.platform) || !ev.user?.id) return { reply: null, detail: 'vote kick is for Twitch and Kick chat' };
        const login = String(args[0] || '').replace(/^@/, '').toLowerCase();
        if (!login) return { reply: 'Use it like this: !votekick @name' };
        const t = recent.get(`${pid}:${ev.platform}:${login}`);
        if (!t || now() - t.at > RECENT_MS) return { reply: `${login.slice(0, 25)} has not chatted here in the last 15 minutes.` };
        if ((t.roles || []).some((r) => ['broadcaster', 'moderator', 'vip'].includes(r))) return { reply: 'Moderators, VIPs and the streamer cannot be vote kicked.' };
        if (String(t.id) === String(ev.user.id)) return { reply: null, detail: 'cannot vote against yourself' };
        const key = `${pid}:${ev.platform}:${t.id}`;
        if ((kicked.get(key) || 0) > now()) return { reply: `${t.name} was vote kicked a moment ago.` };
        const v = votes.get(key) || { voters: new Map(), target: t };
        for (const [voter, at] of v.voters) if (now() - at > s.votekick.windowSec * 1000) v.voters.delete(voter);
        v.voters.set(String(ev.user.id), now());
        votes.set(key, v);
        const n = v.voters.size;
        if (n < s.votekick.votes) return { reply: `Vote kick against ${t.name}: ${n} of ${s.votekick.votes}. Type !votekick @${t.login} within ${s.votekick.windowSec} seconds to agree.` };
        votes.delete(key);
        kicked.set(key, now() + 5 * 60_000);
        if (!timeout) return { reply: null, detail: 'timeouts are not available here' };
        const r = await timeout({ profileId: pid, platform: ev.platform, channelId: t.channelId || ev.channelId, userId: t.id, seconds: s.votekick.timeoutSec, reason: `Vote kick (${n} votes)` });
        if (!r?.ok) return { reply: null, detail: `the timeout failed: ${r?.error || 'unknown'}` };
        await fireEvent(pid, ev, 'votekick.passed', { user: { id: t.id, login: t.login, name: t.name, roles: t.roles || [] }, amount: n, currency: 'votes', metadata: { votes: n, seconds: s.votekick.timeoutSec } });
        return { reply: `${t.name} is timed out for ${s.votekick.timeoutSec} seconds by vote (${n} votes).` };
    }

    // ── currencies ──
    async function changeCurrency(pid, viewerId, key, delta, opts = {}) {
        if (!cstore || !(await cstore.available())) return { ok: false, error: 'extra currencies start after the next CertiFried update' };
        return cstore.change(pid, viewerId, key, delta, opts);
    }
    async function currencyCommand(profile, s, key, ev, args) {
        const pid = profile.id;
        const c = s.currencies.find((x) => x.key === key && x.enabled);
        if (!c) return { reply: null, detail: `there is no currency !${key}` };
        if (!cstore || !(await cstore.available())) return { reply: null, detail: 'extra currencies start after the next CertiFried update' };
        if (!(await pointsReady())) return { reply: null, detail: 'viewer records are not running' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no Twitch or Kick viewer for this event' };
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'top') {
            const list = await cstore.top(pid, key, 5);
            return { reply: list.length ? `Most ${c.name}: ${list.map((x, i) => `${i + 1}. ${x.name} (${formatPoints(x.balance)})`).join(', ')}` : `Nobody has any ${c.name} yet.` };
        }
        if (['give', 'add', 'remove'].includes(sub)) {
            const target = await svc().findTarget(pid, ev, String(args[1] || '').replace(/^@/, ''));
            const n = whole(args[2]);
            if (!target || !n) return { reply: `Use it like this: !${key} ${sub} @name 10` };
            if (sub !== 'give' && !isMod(ev)) return { reply: null, detail: 'only moderators add or remove' };
            if (sub === 'give') {
                if ((target.personId || target.id) === (row.personId || row.id)) return { reply: 'You cannot give to yourself.' };
                const from = await cstore.change(pid, row.id, key, -n, { strict: true });
                if (!from.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(from.balance)} ${c.name}.` };
                await cstore.change(pid, target.id, key, n);
                return { reply: `${nameOf(row, ev)} gave ${formatPoints(n)} ${c.name} to ${target.name}.` };
            }
            const r = await cstore.change(pid, target.id, key, sub === 'add' ? n : -n);
            return { reply: `${target.name} now has ${formatPoints(r.balance)} ${c.name}.` };
        }
        return { reply: `${nameOf(row, ev)}, you have ${formatPoints(await cstore.balance(pid, row.id, key))} ${c.name}.` };
    }

    async function run(profile, command, { ev, input = '' } = {}) {
        const s = await settingsOf(profile.id);
        const parts = String(input || '').trim().split(/\s+/).filter(Boolean);
        if (String(command).startsWith('currency:')) return currencyCommand(profile, s, String(command).slice(9), ev, parts);
        if (!GAME_PLATFORMS.includes(ev?.platform) && !ev?.test) return { reply: null, detail: 'these games are for Twitch and Kick chat' };
        switch (command) {
            case 'bid':
                if (!s.auction.enabled) return { reply: null, detail: 'auctions are turned off' };
                return bid(profile, s, ev, parts);
            case 'auction': {
                if (!s.auction.enabled) return { reply: 'Auctions are turned off on this channel.' };
                const sub = (parts[0] || '').toLowerCase();
                if (sub === 'open' || sub === 'start') return openAuction(profile, s, ev, parts.slice(1).join(' '));
                if (sub === 'close' || sub === 'end') return isMod(ev) ? closeAuction(profile) : { reply: null, detail: 'only moderators close an auction' };
                if (sub === 'cancel') {
                    if (!isMod(ev)) return { reply: null, detail: 'only moderators cancel an auction' };
                    const a = auctions.get(profile.id);
                    if (!a) return { reply: 'No auction is open.' };
                    auctions.delete(profile.id);
                    if (a.timer) clearTimeout(a.timer);
                    for (const b of a.bids.values()) if (b.holdId) await economyHooks.escrow?.release(profile.id, b.holdId, `Auction cancelled: ${a.item}`.slice(0, 200));
                    return { reply: `The auction for ${a.item} was cancelled. Nobody pays.` };
                }
                const a = auctions.get(profile.id);
                if (!a) return { reply: 'No auction is open.' };
                const high = [...a.bids.values()].sort((x, y) => y.amount - x.amount)[0];
                return { reply: `Auction: ${a.item}. ${high ? `${high.name} leads with ${formatPoints(high.amount)}.` : 'No bids yet.'} ${Math.max(0, Math.ceil((a.endsAt - now()) / 1000))} seconds left.` };
            }
            case 'bingo': {
                if (!s.bingo.enabled) return { reply: 'Emote bingo is turned off on this channel.' };
                const sub = (parts[0] || '').toLowerCase();
                if (sub === 'start') return startBingo(profile, s, ev, parts.slice(1).join(' '));
                if (sub === 'stop') return stopBingo(profile, ev);
                const b = bingos.get(profile.id);
                return { reply: b ? `Emote bingo is on: one of ${b.choices.join(' ')} wins.` : 'Emote bingo is not running.' };
            }
            case 'votekick':
                if (!s.votekick.enabled) return { reply: null, detail: 'vote kick is turned off' };
                return votekick(profile, s, ev, parts);
            default:
                return { reply: null, detail: `unknown command ${command}` };
        }
    }

    async function onChat(pid, ev) {
        if (!ev || ev.type !== 'chat' || !GAME_PLATFORMS.includes(ev.platform) || !ev.user?.id) return;
        const login = String(ev.user.login || '').toLowerCase();
        if (login) {
            if (recent.size > 20_000) recent.clear();
            recent.set(`${pid}:${ev.platform}:${login}`, { id: String(ev.user.id), name: ev.user.name || login, login, roles: ev.user.roles || [], channelId: ev.channelId, at: now() });
        }
        if (bingos.has(pid)) await bingoGuess(pid, ev);
        const s = await settingsOf(pid);
        const earners = s.currencies.filter((c) => c.enabled && c.perMessage > 0);
        if (!earners.length || !cstore || !(await cstore.available()) || !svc()) return;
        let row = null;
        for (const c of earners) {
            const k = `${pid}:${ev.platform}:${ev.user.id}:${c.key}`;
            const last = earned.get(k);
            if (last != null && now() - last < EARN_EVERY_MS) continue;
            if (earned.size > 50_000) earned.clear();
            earned.set(k, now());
            row ||= await me(pid, ev);
            if (row) await cstore.change(pid, row.id, c.key, c.perMessage);
        }
    }

    return {
        run, onChat, settingsOf, saveSettings, changeCurrency,
        status(pid) {
            const a = auctions.get(Number(pid));
            const b = bingos.get(Number(pid));
            const high = a ? [...a.bids.values()].sort((x, y) => y.amount - x.amount)[0] : null;
            return {
                auction: a ? { item: a.item, bids: a.bids.size, high: high ? { name: high.name, amount: high.amount } : null, endsAt: new Date(a.endsAt).toISOString() } : null,
                bingo: b ? { choices: b.choices, prize: b.prize, endsAt: new Date(b.endsAt).toISOString() } : null,
            };
        },
        closeAuction: (profile) => closeAuction(profile),
        _state: { auctions, bingos, votes, recent },
    };
}

export default { createExtraGames, EXTRA_COMMANDS, EXTRA_KEYS, GAME_PLATFORMS };
