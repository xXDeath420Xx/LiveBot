/*
 * Stream bot Wave G (gap #14 with its pass-2 refinement): more chat games on loyalty points.
 *
 *   Instant, one viewer:  roulette, fishing, defuse the bomb, steal, lock box
 *   Group, points held:   hot potato, race betting, last viewer standing, the bet pool (open bets: escrow.js holds every stake
 *                         until the game ends, and gives it back if it is cancelled or cut off by a restart)
 *   Free, prize from the channel: hangman (!guess), word scramble and trivia (!quiz; answers are typed in chat)
 *
 *   createEconomyGames({ settingsOf, stateOf, saveState, viewersRef, escrow, io, raise, logger, now, rng, timers })
 *     run(profile, command, { ev, input }) → { reply, detail }   GAME_COMMAND_KEYS
 *     onChat(profileId, ev)                                     scramble and trivia answers
 *     status(profileId)                                         what is running, for Studio Web
 *     pool: open / close / settle / cancel (Studio Web buttons; moderators use !pool in chat)
 *     close()                                                   timers off (tests)
 *
 * Points move only through the viewer service (changePoints: history, rank-ups) and the escrow. YouTube viewers never earn or
 * spend points (YouTube API policy III.F.3.c): points games answer that in YouTube chat; in the free word games a YouTube
 * viewer can answer, and is named, but no points are paid. Nothing here touches money, Bits or channel points.
 * Tested in tests/wave-g-economy.test.js (seeded rng, fake points).
 */
import {
    rouletteBet, spinRoulette, rouletteColour, rouletteNet, castLine, BOMB_WIRES, cutWire, stealOutcome, lockboxCode, lockboxHits,
    potatoOutcome, parimutuel, runRace, lastStanding, normAnswer, scrambleWord, maskWord, hangmanGuess,
} from './rules.js';
import { GAME_SPECS } from './settings.js';
import { formatPoints } from '../viewers/settings.js';
import { replyInEventChat } from '../music/register.js';
import { POINTS_PLATFORMS, noRewards, YT_POINTS_REPLY } from '../youtube/policy.js';

export const GAME_COMMANDS = Object.freeze([
    { key: 'roulette', label: 'Roulette (!roulette 100 red)', game: 'roulette' },
    { key: 'fish', label: 'Fishing (!fish)', game: 'fish' },
    { key: 'bomb', label: 'Defuse the bomb (!bomb 100 blue)', game: 'bomb' },
    { key: 'steal', label: 'Steal (!steal @name 100)', game: 'steal' },
    { key: 'lockbox', label: 'Lock box (!lockbox 123)', game: 'lockbox' },
    { key: 'potato', label: 'Hot potato (!potato 100)', game: 'potato' },
    { key: 'race', label: 'Race betting (!race 100 3)', game: 'race' },
    { key: 'survive', label: 'Last viewer standing (!survive 100)', game: 'survive' },
    { key: 'pool', label: 'Bet pool; moderators: open, close, win, cancel (!pool)', game: 'pool' },
    { key: 'bet', label: 'Bet in the pool (!bet 1 100)', game: 'pool' },
    { key: 'hangman', label: 'Hangman; moderators: start, stop (!hangman)', game: 'hangman' },
    { key: 'guess', label: 'Guess a hangman letter or word (!guess e)', game: 'hangman' },
    { key: 'scramble', label: 'Word scramble; moderators: start, stop (!scramble)', game: 'scramble' },
    { key: 'quiz', label: 'Trivia for points; moderators: start, stop (!quiz)', game: 'quiz' },
]);
export const GAME_COMMAND_KEYS = Object.freeze(GAME_COMMANDS.map((c) => c.key));
const FREE_GAMES = new Set(['hangman', 'guess', 'scramble', 'quiz']);
const RUNNERS = Object.freeze(['Comet', 'Pebble', 'Thistle', 'Rocket', 'Biscuit', 'Juniper']);
const isMod = (ev) => (ev?.user?.roles || []).some((r) => r === 'broadcaster' || r === 'moderator');
export const POOL_LIMITS = Object.freeze({ question: 120, options: 6, option: 40 });

/** "Will we win? | yes | no" → { question, options } or null. */
export function parsePool(text) {
    const parts = String(text || '').split('|').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (parts.length < 3) return null;
    const question = parts[0].slice(0, POOL_LIMITS.question);
    const options = [...new Set(parts.slice(1).map((o) => o.slice(0, POOL_LIMITS.option)))].slice(0, POOL_LIMITS.options);
    return options.length >= 2 ? { question, options } : null;
}

export function createEconomyGames({ settingsOf, stateOf, saveState, viewersRef, escrow, io = null, raise = async () => {}, logger = null,
    now = () => Date.now(), rng = Math.random, timers = true } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotEconomy] ${msg}`, meta); } catch { /* ignore */ } };
    const svc = () => viewersRef?.current?.service || null;
    const vst = () => viewersRef?.current?.vstore || null;
    const cooldowns = new Map();   // `${pid}:${game}:${person}` → until
    const robbed = new Map();      // `${pid}:${person}` → until
    const rounds = new Map();      // `${pid}:${game}` → group round (potato, race, survive)
    const pools = new Map();       // pid → bet pool
    const words = new Map();       // `${pid}:${game}` → hangman / scramble / quiz round

    async function ready() { const v = vst(); return !!(svc() && v && await v.available()); }
    async function currency(pid) { try { return (await svc().settingsFor(pid)).currency || 'points'; } catch { return 'points'; } }
    async function me(pid, ev) { if (!ev?.user?.id || !POINTS_PLATFORMS.includes(ev.platform) || !svc()) return null; return svc().ensureViewer(pid, ev); }
    async function balance(pid, row) { return (await vst().person(pid, row.id))?.points || 0; }
    const person = (row) => String(row.personId || row.id);
    const nameOf = (row, ev) => ev?.user?.name || row?.name || row?.login || 'someone';
    const amountOf = (text, bal, max) => {
        const t = String(text ?? '').trim().toLowerCase().replace(/,/g, '');
        if (t === 'all') return Math.max(0, Math.min(Math.floor(bal), max ?? Infinity));
        return /^\d{1,12}$/.test(t) ? Number(t) : null;
    };
    /** owed: a stake that was taken before, with its winnings. */
    async function pay(pid, viewerId, delta, kind, note, strict = false, owed = false) {
        if (!delta) return { ok: true };
        return svc().changePoints(pid, viewerId, delta, { strict, kind, owed, note: String(note).slice(0, 200), actor: 'stream bot' });
    }
    async function say(pid, platform, text) {
        if (!io) return;
        try { await replyInEventChat(io, pid, { platform }, String(text).slice(0, 480)); } catch (err) { log('warn', 'chat failed', { error: err?.message }); }
    }
    async function announce(pid, platforms, text) { for (const p of platforms?.size ? platforms : new Set(['twitch'])) await say(pid, p, text); }
    const later = (ms, fn) => {
        if (!timers) return null;
        const t = setTimeout(() => { Promise.resolve(fn()).catch((err) => log('warn', 'timer failed', { error: err?.message })); }, ms);
        t.unref?.();
        return t;
    };
    const fire = (pid, game, ev, extra = {}) => {
        try {
            const r = raise(pid, { platform: ev?.platform || 'bot', type: 'economy.game', channelId: ev?.channelId ?? null, user: extra.user ?? ev?.user ?? null,
                amount: extra.amount ?? null, currency: 'points', message: extra.message ?? GAME_SPECS[game]?.label ?? game, raw: null, occurredAt: new Date(now()), dedupeKey: null,
                internal: true, metadata: { game, ...(extra.metadata || {}) } });
            r?.catch?.(() => {});
        } catch { /* best effort */ }
    };
    function onCooldown(pid, game, row, s) {
        const k = `${pid}:${game}:${person(row)}`;
        const until = cooldowns.get(k) || 0;
        if (until > now()) return Math.ceil((until - now()) / 1000);
        if (s.cooldownSec) { if (cooldowns.size > 50_000) cooldowns.clear(); cooldowns.set(k, now() + s.cooldownSec * 1000); }
        return 0;
    }
    const wait = (secs) => (secs >= 120 ? `${Math.ceil(secs / 60)} min` : `${secs} s`);

    // ── instant games ──
    async function roulette(pid, s, ev, args, cur) {
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const [a, b] = /^\d|^all$/i.test(String(args[0] || '')) ? [args[0], args[1]] : [args[1], args[0]];
        const pickBet = rouletteBet(b);
        const bal = await balance(pid, row);
        const bet = amountOf(a, bal, s.max);
        if (!pickBet || !bet || bet < s.min || bet > s.max) return { reply: `Bet ${formatPoints(s.min)} to ${formatPoints(s.max)} ${cur} on red, black, even, odd, low, high, green or a number 1-36, like this: !roulette 100 red` };
        if (bet > bal) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal)} ${cur}.` };
        const left = onCooldown(pid, 'roulette', row, s);
        if (left) return { reply: null, detail: `cooldown ${left}s` };
        const n = spinRoulette(rng);
        const net = rouletteNet(bet, pickBet, n);
        const r = await pay(pid, row.id, net, 'roulette', `Roulette: ${n} ${rouletteColour(n)} (${net >= 0 ? '+' : ''}${net})`, net < 0);
        if (!r.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(r.balance ?? bal)} ${cur}.` };
        if (net > 0) fire(pid, 'roulette', ev, { amount: net, metadata: { number: n } });
        return { reply: `The ball lands on ${n} ${rouletteColour(n)}. ${nameOf(row, ev)} ${net > 0 ? `wins ${formatPoints(net)}` : `loses ${formatPoints(bet)}`} ${cur} (now ${formatPoints(r.balance)}).` };
    }
    async function fish(pid, s, ev, args, cur) {
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const bal = await balance(pid, row);
        if (bal < s.cost) return { reply: `${nameOf(row, ev)}, bait costs ${formatPoints(s.cost)} ${cur} and you have ${formatPoints(bal)}.` };
        const left = onCooldown(pid, 'fish', row, s);
        if (left) return { reply: null, detail: `cooldown ${left}s` };
        const c = castLine(s.cost, rng);
        const r = await pay(pid, row.id, c.net, 'fishing', `Fishing: ${c.name} (${c.net >= 0 ? '+' : ''}${c.net})`, c.net < 0);
        if (!r.ok) return { reply: `${nameOf(row, ev)}, bait costs ${formatPoints(s.cost)} ${cur}.` };
        if (c.tier === 'legendary') fire(pid, 'fish', ev, { amount: c.back, message: c.name, metadata: { tier: c.tier } });
        const tierWord = { nothing: '', common: '', rare: 'A rare catch! ', legendary: 'LEGENDARY! ' }[c.tier];
        return { reply: c.back ? `${tierWord}${nameOf(row, ev)} reeled in ${c.name}, worth ${formatPoints(c.back)} ${cur} (now ${formatPoints(r.balance)}).` : `${nameOf(row, ev)} reeled in ${c.name}. The bait is gone.` };
    }
    async function bomb(pid, s, ev, args, cur) {
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const [a, w] = BOMB_WIRES.includes(String(args[0] || '').toLowerCase()) ? [args[1], args[0]] : [args[0], args[1]];
        const wire = String(w || '').toLowerCase();
        const bal = await balance(pid, row);
        const bet = amountOf(a, bal, s.max);
        if (!BOMB_WIRES.includes(wire) || !bet || bet < s.min || bet > s.max) return { reply: `Pick a wire (${BOMB_WIRES.join(', ')}) and bet ${formatPoints(s.min)} to ${formatPoints(s.max)} ${cur}, like this: !bomb 100 blue` };
        if (bet > bal) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal)} ${cur}.` };
        const left = onCooldown(pid, 'bomb', row, s);
        if (left) return { reply: null, detail: `cooldown ${left}s` };
        const o = cutWire(bet, wire, s.payout, rng);
        const r = await pay(pid, row.id, o.net, 'bomb', `Bomb: cut ${wire}, ${o.won ? 'defused' : 'boom'} (${o.net >= 0 ? '+' : ''}${o.net})`, o.net < 0);
        if (!r.ok) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(r.balance ?? bal)} ${cur}.` };
        return { reply: o.won ? `${nameOf(row, ev)} cut the ${wire} wire. The timer stops! +${formatPoints(o.net)} ${cur} (now ${formatPoints(r.balance)}).`
            : `${nameOf(row, ev)} cut the ${wire} wire. BOOM. It was the ${o.safe} one. -${formatPoints(bet)} ${cur} (now ${formatPoints(r.balance)}).` };
    }
    async function steal(pid, s, ev, args, cur) {
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const targetName = String(args[0] || '').replace(/^@/, '');
        if (!targetName) return { reply: 'Use it like this: !steal @name 100' };
        const target = await svc().findTarget(pid, ev, targetName);
        if (!target || noRewards(target.platform)) return { reply: `I have not seen ${targetName.slice(0, 25)} here yet.` };
        if (person(target) === person(row)) return { reply: 'You cannot steal from yourself.' };
        if (await svc().notCounted?.(pid, target)) return { reply: `${target.name} is not counted on this channel and has nothing to take.` };
        if ((target.roles || []).includes('broadcaster')) return { reply: 'The streamer\'s points are locked away.' };
        const mine = await balance(pid, row);
        const want = amountOf(args[1], mine, s.max);
        if (!want || want > s.max) return { reply: `Steal 1 to ${formatPoints(s.max)} ${cur}, like this: !steal @name 100` };
        if (want > mine) return { reply: `${nameOf(row, ev)}, you need ${formatPoints(want)} ${cur} to risk on it (you have ${formatPoints(mine)}).` };
        const rk = `${pid}:${person(target)}`;
        if ((robbed.get(rk) || 0) > now()) return { reply: `${target.name} is keeping a close eye on their points. Try someone else.` };
        const left = onCooldown(pid, 'steal', row, s);
        if (left) return { reply: null, detail: `cooldown ${left}s` };
        if (robbed.size > 20_000) robbed.clear();
        robbed.set(rk, now() + s.targetCooldownSec * 1000);
        const theirs = await balance(pid, target);
        const worked = stealOutcome(s.chance, rng);
        const who = nameOf(row, ev);
        if (worked) {
            const n = Math.min(want, theirs);
            if (!n) return { reply: `${who} sneaks up on ${target.name}… who has no ${cur} at all.` };
            const t = await vst().transfer(pid, target.id, row.id, n, { note: `${who} stole ${n} from ${target.name}`, actor: 'steal' });
            if (!t.ok) return { reply: `${who}'s steal fell through.` };
            return { reply: `${who} stole ${formatPoints(n)} ${cur} from ${target.name}!` };
        }
        const t = await vst().transfer(pid, row.id, target.id, want, { note: `${who} was caught stealing from ${target.name}`, actor: 'steal' });
        if (!t.ok) return { reply: `${who} was caught, but had nothing left to pay.` };
        return { reply: `${who} got caught and pays ${target.name} ${formatPoints(want)} ${cur}.` };
    }
    async function lockbox(pid, s, ev, args, cur) {
        const st = await stateOf(pid);
        if (!st.lockbox.code || st.lockbox.code.length !== s.digits) { st.lockbox = { code: lockboxCode(s.digits, rng), jackpot: s.seed, guesses: 0 }; await saveState(pid, st); }
        const guess = String(args[0] || '').trim();
        if (!guess) return { reply: `The lock box holds ${formatPoints(st.lockbox.jackpot)} ${cur}. Guess the ${s.digits}-digit code with !lockbox ${'1'.repeat(s.digits)} (${formatPoints(s.guessCost)} ${cur} a guess).` };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const hits = lockboxHits(st.lockbox.code, guess);
        if (hits == null) return { reply: `The code has ${s.digits} digits, like this: !lockbox ${'0'.repeat(s.digits)}` };
        const left = onCooldown(pid, 'lockbox', row, s);
        if (left) return { reply: null, detail: `cooldown ${left}s` };
        const r = await pay(pid, row.id, -s.guessCost, 'lockbox', `Lock box guess ${guess}`, true);
        if (!r.ok) return { reply: `${nameOf(row, ev)}, a guess costs ${formatPoints(s.guessCost)} ${cur}.` };
        const fresh = await stateOf(pid);
        if (fresh.lockbox.code !== st.lockbox.code) return { reply: `${nameOf(row, ev)}, someone just opened the box. Your guess goes into the new one.` };
        fresh.lockbox.jackpot += s.guessCost;
        fresh.lockbox.guesses += 1;
        if (hits === s.digits) {
            const won = fresh.lockbox.jackpot;
            fresh.lockbox = { code: lockboxCode(s.digits, rng), jackpot: s.seed, guesses: 0 };
            await saveState(pid, fresh);
            const p = await pay(pid, row.id, won, 'lockbox', `Opened the lock box (${guess})`, false, true);
            fire(pid, 'lockbox', ev, { amount: won, metadata: { code: guess } });
            return { reply: `CLICK. ${nameOf(row, ev)} opened the lock box with ${guess} and takes ${formatPoints(won)} ${cur}!${p.ok ? '' : ' (The points could not be paid; the streamer can add them.)'}` };
        }
        await saveState(pid, fresh);
        return { reply: `${guess}: ${hits} digit${hits === 1 ? '' : 's'} right and in place. The jackpot is ${formatPoints(fresh.lockbox.jackpot)} ${cur}.` };
    }

    // ── group games with held stakes ──
    async function joinRound(pid, game, s, ev, args, cur, { needSame = false, extra = null } = {}) {
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const key = `${pid}:${game}`;
        const r = rounds.get(key);
        const bal = await balance(pid, row);
        let stake = needSame && r ? r.stake : amountOf(args[0], bal, s.max);
        if (!stake || stake < s.min || stake > s.max) return { reply: `Put in ${formatPoints(s.min)} to ${formatPoints(s.max)} ${cur}, like this: ${GAME_SPECS[game].word} 100${game === 'race' ? ' 2' : ''}` };
        if (r?.players.has(person(row))) return { reply: `${nameOf(row, ev)}, you are already in.` };
        if (stake > bal) return { reply: `${nameOf(row, ev)}, you have ${formatPoints(bal)} ${cur}.` };
        const h = await escrow.hold(pid, row, stake, { kind: game, ref: `${game}:${pid}`, note: `${GAME_SPECS[game].label}: stake held`, actor: `chat:${ev.user.login || ''}` });
        if (!h.ok) return { reply: h.error === 'not_enough' ? `${nameOf(row, ev)}, you have ${formatPoints(h.balance)} ${cur}.` : `${nameOf(row, ev)}, your ${cur} could not be held just now.`, detail: h.error };
        let round = rounds.get(key);
        const starting = !round;
        if (!round) {
            round = { game, stake, players: new Map(), platforms: new Set(), endsAt: now() + s.joinSec * 1000, timer: null, s };
            rounds.set(key, round);
            round.timer = later(s.joinSec * 1000, () => finishRound(pid, game));
        }
        round.players.set(person(row), { key: person(row), row, name: nameOf(row, ev), stake, holdId: h.holdId, ...(extra || {}) });
        round.platforms.add(ev.platform);
        return { starting, round, row };
    }
    async function releaseAll(pid, players, why) { for (const p of players) await escrow.release(pid, p.holdId, why); }
    async function finishRound(pid, game) {
        const key = `${pid}:${game}`;
        const round = rounds.get(key);
        if (!round) return null;
        rounds.delete(key);
        if (round.timer) clearTimeout(round.timer);
        const cur = await currency(pid);
        const players = [...round.players.values()];
        const label = GAME_SPECS[game].label;
        if (players.length < 2 && game !== 'race') {
            await releaseAll(pid, players, `${label}: not enough players`);
            const text = `${label}: nobody else joined, so the stake went back.`;
            await announce(pid, round.platforms, text);
            return { text, refunded: players.length };
        }
        let text;
        const payouts = new Map();
        if (game === 'potato') {
            const o = potatoOutcome(players.map((p) => ({ key: p.key, stake: p.stake })), rng);
            for (const [k, v] of o.payouts) payouts.set(k, v);
            const burned = round.players.get(o.burned);
            text = `The potato went round ${o.passes} times and went off in ${burned.name}'s hands! ${burned.name} loses ${formatPoints(burned.stake)} ${cur}; ${players.length - 1} other${players.length === 2 ? '' : 's'} share it.`;
        } else if (game === 'survive') {
            const o = lastStanding(players.map((p) => p.key), rng);
            const pot = players.reduce((a, p) => a + p.stake, 0);
            for (const p of players) payouts.set(p.key, p.key === o.winner ? pot : 0);
            text = `${round.players.get(o.winner).name} is the last one standing after ${o.rounds.length} round${o.rounds.length === 1 ? '' : 's'} and takes ${formatPoints(pot)} ${cur}!`;
        } else {
            const n = round.s.racers;
            const o = runRace(n, rng);
            const result = parimutuel(players.map((p) => ({ key: p.key, option: p.runner, amount: p.stake })), o.winner);
            const runner = RUNNERS[o.winner];
            if (!result) {
                await releaseAll(pid, players, 'Race: nobody backed the winner');
                text = `${runner} (#${o.winner + 1}) wins the race! Nobody backed it, so every bet goes back.`;
                await announce(pid, round.platforms, text);
                fire(pid, game, null, { message: runner, metadata: { winner: o.winner + 1, bets: players.length } });
                return { text, refunded: players.length };
            }
            for (const [k, v] of result) payouts.set(k, v);
            const winners = players.filter((p) => payouts.get(p.key) > 0).map((p) => `${p.name} (+${formatPoints(payouts.get(p.key) - p.stake)})`);
            text = `${runner} (#${o.winner + 1}) wins the race! ${winners.join(', ')}.`;
        }
        for (const p of players) {
            await escrow.commit(pid, p.holdId);
            const back = payouts.get(p.key) || 0;
            if (back) await pay(pid, p.row.id, back, game, `${label}: paid out ${back}`, false, true).catch(() => null);
        }
        await announce(pid, round.platforms, text.slice(0, 480));
        fire(pid, game, null, { amount: Math.max(0, ...payouts.values()), metadata: { players: players.length } });
        return { text, payouts };
    }
    async function potato(pid, s, ev, args, cur) {
        const j = await joinRound(pid, 'potato', s, ev, args, cur, { needSame: true });
        if (!j.round) return j;
        return { reply: j.starting ? `${nameOf(j.row, ev)} heats up a potato for ${formatPoints(j.round.stake)} ${cur}. Join with !potato in the next ${s.joinSec} seconds.`
            : `${nameOf(j.row, ev)} joins the hot potato (${j.round.players.size} players).` };
    }
    async function race(pid, s, ev, args, cur) {
        const runner = Number(args[1]);
        if (!Number.isInteger(runner) || runner < 1 || runner > s.racers) {
            return { reply: `Back a runner 1 to ${s.racers} (${RUNNERS.slice(0, s.racers).map((r, i) => `${i + 1} ${r}`).join(', ')}), like this: !race 100 2` };
        }
        const j = await joinRound(pid, 'race', s, ev, args, cur, { extra: { runner: runner - 1 } });
        if (!j.round) return j;
        return { reply: j.starting ? `Race betting is open for ${s.joinSec} seconds: ${RUNNERS.slice(0, s.racers).map((r, i) => `${i + 1} ${r}`).join(', ')}. ${nameOf(j.row, ev)} backs ${RUNNERS[runner - 1]}.`
            : `${nameOf(j.row, ev)} backs ${RUNNERS[runner - 1]} (${j.round.players.size} bets).` };
    }
    async function survive(pid, s, ev, args, cur) {
        const j = await joinRound(pid, 'survive', s, ev, args, cur, { needSame: true });
        if (!j.round) return j;
        return { reply: j.starting ? `Last viewer standing: ${formatPoints(j.round.stake)} ${cur} to join, winner takes all. Type !survive in the next ${s.joinSec} seconds.`
            : `${nameOf(j.row, ev)} is in (${j.round.players.size} players).` };
    }

    // ── the bet pool ──
    async function poolOpen(profile, text, by, platform = 'twitch') {
        const pid = profile.id;
        if (pools.has(pid)) return { ok: false, error: 'A bet pool is already open. Settle or cancel it first.' };
        const p = parsePool(text);
        if (!p) return { ok: false, error: 'Write the question and 2 to 6 answers, like this: Will we win? | yes | no' };
        pools.set(pid, { ...p, bets: new Map(), open: true, platforms: new Set([platform]), by: String(by).slice(0, 100), openedAt: now() });
        const cur = await currency(pid);
        return { ok: true, text: `Bets are open: ${p.question} ${p.options.map((o, i) => `${i + 1}) ${o}`).join(' ')}. Bet ${cur} with !bet <number> <amount>.` };
    }
    async function poolClose(profile) {
        const p = pools.get(profile.id);
        if (!p) return { ok: false, error: 'No bet pool is open.' };
        p.open = false;
        const total = [...p.bets.values()].reduce((a, b) => a + b.amount, 0);
        return { ok: true, text: `Betting is closed: ${p.bets.size} bet${p.bets.size === 1 ? '' : 's'}, ${formatPoints(total)} ${await currency(profile.id)} in the pool.` };
    }
    async function poolSettle(profile, option) {
        const pid = profile.id;
        const p = pools.get(pid);
        if (!p) return { ok: false, error: 'No bet pool is open.' };
        const n = Number(option);
        if (!Number.isInteger(n) || n < 1 || n > p.options.length) return { ok: false, error: `Pick the answer that won: 1 to ${p.options.length}.` };
        pools.delete(pid);
        const bets = [...p.bets.values()];
        const cur = await currency(pid);
        const result = parimutuel(bets.map((b) => ({ key: b.key, option: b.option, amount: b.amount })), n - 1);
        if (!result) {
            await releaseAll(pid, bets, 'Bet pool: nobody picked the answer');
            const text = `The answer was ${p.options[n - 1]}. Nobody picked it, so every bet goes back.`;
            await announce(pid, p.platforms, text);
            return { ok: true, text, refunded: bets.length };
        }
        const winners = [];
        for (const b of bets) {
            await escrow.commit(pid, b.holdId);
            const back = result.get(b.key) || 0;
            if (back) { await pay(pid, b.row.id, back, 'pool', `Bet pool: ${p.options[n - 1]} won (${back})`, false, true).catch(() => null); winners.push(`${b.name} (+${formatPoints(back - b.amount)})`); }
        }
        const text = `The answer was ${p.options[n - 1]}! ${winners.length} winner${winners.length === 1 ? '' : 's'}: ${winners.slice(0, 10).join(', ')}${winners.length > 10 ? ', …' : ''}.`;
        await announce(pid, p.platforms, text.slice(0, 480));
        fire(pid, 'pool', null, { message: p.options[n - 1], amount: bets.reduce((a, b) => a + b.amount, 0), metadata: { question: p.question, winners: winners.length } });
        return { ok: true, text, winners: winners.length };
    }
    async function poolCancel(profile) {
        const p = pools.get(profile.id);
        if (!p) return { ok: false, error: 'No bet pool is open.' };
        pools.delete(profile.id);
        await releaseAll(profile.id, [...p.bets.values()], 'Bet pool cancelled');
        return { ok: true, text: `The bet pool was cancelled. ${p.bets.size} bet${p.bets.size === 1 ? '' : 's'} went back.` };
    }
    async function bet(pid, s, ev, args, cur) {
        const p = pools.get(pid);
        if (!p) return { reply: 'No bet pool is open right now.' };
        if (!p.open) return { reply: 'Betting is closed for this one.' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const out = await svc().notCounted?.(pid, row);
        if (out) return { reply: out };
        const opt = Number(args[0]);
        const bal = await balance(pid, row);
        const amount = amountOf(args[1], bal, s.max);
        if (!Number.isInteger(opt) || opt < 1 || opt > p.options.length || !amount || amount < s.min || amount > s.max) {
            return { reply: `Bet like this: !bet <1-${p.options.length}> <amount> (${formatPoints(s.min)} to ${formatPoints(s.max)} ${cur}).` };
        }
        if (p.bets.has(person(row))) return { reply: `${nameOf(row, ev)}, you already bet on ${p.options[p.bets.get(person(row)).option]}.` };
        const h = await escrow.hold(pid, row, amount, { kind: 'pool', ref: `pool:${pid}:${p.openedAt}`, note: `Bet pool: ${p.options[opt - 1]}`.slice(0, 200), actor: `chat:${ev.user.login || ''}` });
        if (!h.ok) return { reply: h.error === 'not_enough' ? `${nameOf(row, ev)}, you have ${formatPoints(h.balance)} ${cur}.` : `${nameOf(row, ev)}, your bet could not be held just now.` };
        if (!pools.has(pid) || pools.get(pid) !== p || !p.open) { await escrow.release(pid, h.holdId, 'Bet pool closed while betting'); return { reply: 'Betting just closed. Your points went back.' }; }
        p.bets.set(person(row), { key: person(row), row, name: nameOf(row, ev), option: opt - 1, amount, holdId: h.holdId });
        p.platforms.add(ev.platform);
        return { reply: `${nameOf(row, ev)} bets ${formatPoints(amount)} ${cur} on ${p.options[opt - 1]}.` };
    }
    async function poolCmd(profile, s, ev, args) {
        const sub = String(args[0] || '').toLowerCase();
        if (['open', 'close', 'win', 'cancel'].includes(sub)) {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            const rest = args.slice(1).join(' ');
            const o = sub === 'open' ? await poolOpen(profile, rest, ev?.user?.name || 'a moderator', ev.platform) : sub === 'close' ? await poolClose(profile) : sub === 'win' ? await poolSettle(profile, args[1]) : await poolCancel(profile);
            if (o.ok && sub === 'win') return { reply: null, detail: o.text };   // settling announces itself
            return { reply: o.ok ? o.text : o.error };
        }
        const p = pools.get(profile.id);
        if (!p) return { reply: 'No bet pool is open right now.' };
        const cur = await currency(profile.id);
        const totals = p.options.map((o, i) => `${i + 1}) ${o}: ${formatPoints([...p.bets.values()].filter((b) => b.option === i).reduce((a, b) => a + b.amount, 0))}`);
        return { reply: `${p.question} ${totals.join(', ')} ${cur}. ${p.open ? 'Bet with !bet <number> <amount>.' : 'Betting is closed.'}` };
    }

    // ── free word games ──
    function wordRound(pid, game) { return words.get(`${pid}:${game}`) || null; }
    async function endWordRound(pid, game, why) {
        const w = wordRound(pid, game);
        if (!w) return null;
        words.delete(`${pid}:${game}`);
        if (w.timer) clearTimeout(w.timer);
        if (why === 'time') await announce(pid, w.platforms, game === 'quiz' ? `Time is up! The answer was ${w.answers[0]}.` : `Time is up! The word was ${w.word}.`);
        return w;
    }
    async function award(pid, game, ev, prize, note) {
        if (!prize || noRewards(ev.platform)) return { paid: false };
        const row = await me(pid, ev);
        if (!row) return { paid: false };
        const r = await pay(pid, row.id, prize, game, note).catch(() => null);
        return { paid: !!r?.ok };
    }
    async function hangmanCmd(profile, s, ev, args, cur) {
        const pid = profile.id;
        const sub = String(args[0] || '').toLowerCase();
        const w = wordRound(pid, 'hangman');
        if (sub === 'start') {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            if (w) return { reply: `Hangman is on: ${maskWord(w.word, w.guessed)}` };
            const word = s.words[Math.floor(rng() * s.words.length)];
            words.set(`${pid}:hangman`, { word, guessed: new Set(), wrong: [], lives: s.lives, platforms: new Set([ev.platform]), prize: s.prize });
            return { reply: `Hangman! ${maskWord(word, new Set())} (${word.length} letters). Guess with !guess e or the whole word${s.prize ? ` for ${formatPoints(s.prize)} ${cur}` : ''}.` };
        }
        if (sub === 'stop') {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            const g = await endWordRound(pid, 'hangman', 'stop');
            return { reply: g ? `Hangman stopped. The word was ${g.word}.` : 'Hangman is not running.' };
        }
        return { reply: w ? `Hangman: ${maskWord(w.word, w.guessed)} · wrong: ${w.wrong.join(' ') || 'none'} (${w.lives - w.wrong.length} left)` : 'Hangman is not running.' };
    }
    async function guess(profile, s, ev, args, cur) {
        const pid = profile.id;
        const w = wordRound(pid, 'hangman');
        if (!w) return { reply: null, detail: 'hangman is not running' };
        const g = hangmanGuess(w, args.join(' '));
        if (g.kind === 'bad') return { reply: 'Guess one letter or the whole word, like this: !guess e' };
        if (g.kind === 'repeat') return { reply: `${String(args[0]).toLowerCase()} was already guessed. ${maskWord(w.word, w.guessed)}` };
        Object.assign(w, { guessed: g.state.guessed, wrong: g.state.wrong });
        w.platforms.add(ev.platform);
        const who = ev.user?.name || ev.user?.login || 'Someone';
        if (g.kind === 'solved') {
            await endWordRound(pid, 'hangman', 'solved');
            const a = await award(pid, 'hangman', ev, w.prize, `Hangman: solved ${w.word}`);
            fire(pid, 'hangman', ev, { amount: a.paid ? w.prize : 0, message: w.word });
            return { reply: `${who} solved it: ${w.word}!${a.paid ? ` +${formatPoints(w.prize)} ${cur}.` : ''}` };
        }
        if (g.kind === 'lost') { await endWordRound(pid, 'hangman', 'lost'); return { reply: `Out of guesses! The word was ${w.word}.` }; }
        return { reply: `${maskWord(w.word, w.guessed)} · wrong: ${w.wrong.join(' ') || 'none'} (${w.lives - w.wrong.length} left)` };
    }
    async function answerGame(profile, game, s, ev, args, cur) {
        const pid = profile.id;
        const sub = String(args[0] || '').toLowerCase();
        const w = wordRound(pid, game);
        if (sub === 'start') {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            if (w) return { reply: game === 'quiz' ? `Trivia is on: ${w.question}` : `Unscramble this: ${w.scrambled}` };
            const round = { platforms: new Set([ev.platform]), prize: s.prize, timer: null };
            if (game === 'quiz') { const item = s.questions[Math.floor(rng() * s.questions.length)]; round.question = item.q; round.answers = item.a; }
            else { round.word = s.words[Math.floor(rng() * s.words.length)]; round.scrambled = scrambleWord(round.word, rng); }
            words.set(`${pid}:${game}`, round);
            round.timer = later(s.answerSec * 1000, () => endWordRound(pid, game, 'time'));
            const prize = s.prize ? ` for ${formatPoints(s.prize)} ${cur}` : '';
            return { reply: game === 'quiz' ? `Trivia${prize}: ${round.question} Type the answer in chat (${s.answerSec} s).` : `Unscramble this${prize}: ${round.scrambled.toUpperCase()} (${s.answerSec} s). Type the word in chat.` };
        }
        if (sub === 'stop') {
            if (!isMod(ev)) return { reply: null, detail: 'moderators only' };
            const g = await endWordRound(pid, game, 'stop');
            return { reply: g ? (game === 'quiz' ? `Trivia stopped. The answer was ${g.answers[0]}.` : `Scramble stopped. The word was ${g.word}.`) : `${GAME_SPECS[game].label} is not running.` };
        }
        return { reply: w ? (game === 'quiz' ? `Trivia: ${w.question}` : `Unscramble this: ${w.scrambled.toUpperCase()}`) : `${GAME_SPECS[game].label} is not running.` };
    }
    /** Plain chat lines: the answer to a running scramble or trivia question wins it (first one only). */
    async function onChat(pid, ev) {
        if (!ev || ev.type !== 'chat' || !ev.user?.id || !['twitch', 'kick', 'youtube'].includes(ev.platform)) return null;
        for (const game of ['scramble', 'quiz']) {
            const w = wordRound(pid, game);
            if (!w) continue;
            w.platforms.add(ev.platform);
            const said = normAnswer(ev.message);
            const right = game === 'quiz' ? w.answers.some((a) => normAnswer(a) === said) : said === w.word;
            if (!right) continue;
            await endWordRound(pid, game, 'answered');
            const cur = await currency(pid);
            const a = await award(pid, game, ev, w.prize, game === 'quiz' ? `Trivia: ${w.question}` : `Scramble: ${w.word}`);
            const who = ev.user.name || ev.user.login;
            fire(pid, game, ev, { amount: a.paid ? w.prize : 0, message: game === 'quiz' ? w.answers[0] : w.word });
            const text = `${who} got it: ${game === 'quiz' ? w.answers[0] : w.word}!${a.paid ? ` +${formatPoints(w.prize)} ${cur}.` : noRewards(ev.platform) && w.prize ? ' (Points are Twitch and Kick only.)' : ''}`;
            await say(pid, ev.platform, text);
            return { game, winner: who, paid: a.paid };
        }
        return null;
    }

    async function run(profile, command, { ev, input = '' } = {}) {
        const pid = profile.id;
        const args = String(input || '').trim().split(/\s+/).filter(Boolean);
        const def = GAME_COMMANDS.find((c) => c.key === command);
        if (!def) return { reply: null, detail: `unknown command ${command}` };
        const all = await settingsOf(pid);
        const s = all.games[def.game];
        if (!s?.enabled) return { reply: null, detail: `${GAME_SPECS[def.game].label} is switched off` };
        const free = FREE_GAMES.has(command);
        if (!free && noRewards(ev?.platform)) return { reply: YT_POINTS_REPLY, detail: 'points games are Twitch and Kick only' };
        if (!free && !(await ready())) return { reply: null, detail: 'viewer points start after the next CertiFried update' };
        if (!free && ['potato', 'race', 'survive', 'bet'].includes(command) && !(await escrow.available())) return { reply: null, detail: 'held bets start after the next CertiFried update (migration 510)' };
        const cur = await currency(pid);
        switch (command) {
            case 'roulette': return roulette(pid, s, ev, args, cur);
            case 'fish': return fish(pid, s, ev, args, cur);
            case 'bomb': return bomb(pid, s, ev, args, cur);
            case 'steal': return steal(pid, s, ev, args, cur);
            case 'lockbox': return lockbox(pid, s, ev, args, cur);
            case 'potato': return potato(pid, s, ev, args, cur);
            case 'race': return race(pid, s, ev, args, cur);
            case 'survive': return survive(pid, s, ev, args, cur);
            case 'pool': return poolCmd(profile, s, ev, args);
            case 'bet': return bet(pid, s, ev, args, cur);
            case 'hangman': return hangmanCmd(profile, s, ev, args, cur);
            case 'guess': return guess(profile, s, ev, args, cur);
            case 'scramble': return answerGame(profile, 'scramble', s, ev, args, cur);
            case 'quiz': return answerGame(profile, 'quiz', s, ev, args, cur);
            default: return { reply: null, detail: `unknown command ${command}` };
        }
    }

    function status(profileId) {
        const pid = Number(profileId);
        const out = { rounds: [], pool: null, words: [] };
        for (const [k, r] of rounds) if (k.startsWith(`${pid}:`)) out.rounds.push({ game: r.game, label: GAME_SPECS[r.game].label, players: r.players.size, stake: r.stake, endsAt: new Date(r.endsAt).toISOString() });
        const p = pools.get(pid);
        if (p) out.pool = { question: p.question, open: p.open, options: p.options.map((o, i) => ({ n: i + 1, text: o, bets: [...p.bets.values()].filter((b) => b.option === i).length, points: [...p.bets.values()].filter((b) => b.option === i).reduce((a, b) => a + b.amount, 0) })) };
        for (const game of ['hangman', 'scramble', 'quiz']) { const w = wordRound(pid, game); if (w) out.words.push({ game, label: GAME_SPECS[game].label }); }
        return out;
    }

    return {
        run, onChat, status, finishRound,
        pool: { open: poolOpen, close: poolClose, settle: poolSettle, cancel: poolCancel },
        close() { for (const r of rounds.values()) clearTimeout(r.timer); for (const w of words.values()) clearTimeout(w.timer); rounds.clear(); words.clear(); pools.clear(); },
        _state: { rounds, pools, words, cooldowns },
    };
}

export default { createEconomyGames, GAME_COMMANDS, GAME_COMMAND_KEYS, parsePool };
