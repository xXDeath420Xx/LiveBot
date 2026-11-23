/*
 * Stream bot wave 3 (W3.8): settings of the extra chat games and currencies (profile settings key `extras`). Pure.
 *
 *   auction     !auction <item> opens one (moderators), !bid 500 bids; the highest bid that can still pay wins when it closes
 *   bingo       !bingo start [prize] (moderators) hides one emote of the list; the first chatter to send it wins the prize
 *   votekick    !votekick @name: enough different viewers within the window time the person out (never a moderator)
 *   currencies  up to 5 extra currencies besides the points: name, chat command, what a chat message earns (once a minute)
 *   combo       whether the bot says "5x Kappa combo!" in chat when an emote combo ends (the trigger works either way)
 *
 * Every game is off until the streamer turns it on. Points and these currencies are a free channel tally with no money value.
 * Twitch and Kick only: YouTube viewers earn nothing here (YouTube API rule, design §13).
 */
export const LIMITS = Object.freeze({
    bid: [1, 1_000_000_000], auctionSec: [15, 1800], bingoSec: [30, 1800], prize: [0, 1_000_000], emotes: [2, 30],
    votes: [2, 100], voteWindow: [15, 600], timeout: [10, 3600], currencies: 5, earn: [0, 1000],
});
export const CURRENCY_KEY = /^[a-z][a-z0-9_]{1,19}$/;
const RESERVED = new Set(['points', 'bid', 'auction', 'bingo', 'votekick', 'gamble', 'slots', 'duel', 'heist', 'give', 'top']);

const clampInt = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const bool = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
const words = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map((x) => String(x).trim()).filter((x) => x && x.length <= 60);

export const DEFAULTS = Object.freeze({
    auction: { enabled: false, minBid: 10, durationSec: 120 },
    bingo: { enabled: false, emotes: ['Kappa', 'PogChamp', 'LUL', 'BibleThump', 'Kreygasm', 'NotLikeThis'], prize: 100, durationSec: 300 },
    votekick: { enabled: false, votes: 5, windowSec: 60, timeoutSec: 60 },
    currencies: [],
    combo: { announce: false, min: 3 },
});

export function extrasWithDefaults(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const a = r.auction || {};
    const b = r.bingo || {};
    const v = r.votekick || {};
    const c = r.combo || {};
    const em = [...new Set(words(b.emotes))].slice(0, LIMITS.emotes[1]);
    return {
        auction: { enabled: bool(a.enabled), minBid: clampInt(a.minBid, LIMITS.bid, DEFAULTS.auction.minBid), durationSec: clampInt(a.durationSec, LIMITS.auctionSec, DEFAULTS.auction.durationSec) },
        bingo: { enabled: bool(b.enabled), emotes: em.length >= LIMITS.emotes[0] ? em : [...DEFAULTS.bingo.emotes], prize: clampInt(b.prize, LIMITS.prize, DEFAULTS.bingo.prize), durationSec: clampInt(b.durationSec, LIMITS.bingoSec, DEFAULTS.bingo.durationSec) },
        votekick: { enabled: bool(v.enabled), votes: clampInt(v.votes, LIMITS.votes, DEFAULTS.votekick.votes), windowSec: clampInt(v.windowSec, LIMITS.voteWindow, DEFAULTS.votekick.windowSec), timeoutSec: clampInt(v.timeoutSec, LIMITS.timeout, DEFAULTS.votekick.timeoutSec) },
        currencies: (Array.isArray(r.currencies) ? r.currencies : []).filter((x) => x && CURRENCY_KEY.test(String(x.key))).slice(0, LIMITS.currencies).map((x) => ({
            key: String(x.key), name: String(x.name || x.key).trim().slice(0, 30) || String(x.key), enabled: x.enabled !== false && bool(x.enabled ?? true),
            perMessage: clampInt(x.perMessage, LIMITS.earn, 0),
        })),
        combo: { announce: bool(c.announce), min: clampInt(c.min, [2, 100], 3) },
    };
}

/** Validate what the More games page sends. → { ok, errors[], value } */
export function validateExtras(body) {
    const errors = [];
    const b = body && typeof body === 'object' ? body : {};
    const list = Array.isArray(b.currencies) ? b.currencies : [];
    if (list.length > LIMITS.currencies) errors.push(`At most ${LIMITS.currencies} extra currencies.`);
    const seen = new Set();
    for (const c of list.slice(0, LIMITS.currencies)) {
        const key = String(c?.key ?? '').trim().toLowerCase();
        if (!CURRENCY_KEY.test(key)) errors.push(`Currency "${String(c?.name || key).slice(0, 30)}": the command is 2 to 20 letters, numbers or _, starting with a letter.`);
        else if (RESERVED.has(key)) errors.push(`!${key} is already a command; pick another word for that currency.`);
        else if (seen.has(key)) errors.push(`!${key} is used for two currencies.`);
        seen.add(key);
        if (!String(c?.name ?? '').trim()) errors.push('Every currency needs a name, such as gems.');
    }
    const em = words(b.bingo?.emotes);
    if (b.bingo && em.length < LIMITS.emotes[0]) errors.push(`Emote bingo needs at least ${LIMITS.emotes[0]} emotes.`);
    if (em.length > LIMITS.emotes[1]) errors.push(`Emote bingo takes at most ${LIMITS.emotes[1]} emotes.`);
    const value = extrasWithDefaults({ ...b, currencies: list.map((c) => ({ ...c, key: String(c?.key ?? '').trim().toLowerCase() })) });
    return { ok: !errors.length, errors, value };
}

export default { LIMITS, DEFAULTS, extrasWithDefaults, validateExtras, CURRENCY_KEY };
