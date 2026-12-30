/*
 * Example data for Twitch's reviewers (SBOT-12, extension 1.1.0). Twitch checks an extension on its own test channels. Those have no
 * CertiFried account, so the leaderboard and text to speech would be empty there, and Twitch asks for a simulated environment in that
 * case (dev.twitch.tv/docs/extensions/review/submission-best-practices, "Build proper testing functionality").
 *
 * In a test or review state of the extension its config view offers this for a channel that is not linked: made-up viewers and a
 * message queue behind the same switches as on a real channel. The released panel ignores these answers (they carry example: true,
 * frontend/greenhouse/src/lib/ext-api.js), and a linked channel never gets them.
 *
 *   createExtExample({ now, nameOf }) → { start(channelId), stop(channelId), get(channelId) → room | null }
 *   room.on = { board, tts, approval }                    the switches
 *   room.boardConfig(token) / leaders(query) / card(token)    the answers of studio-web-ext-board.js
 *   room.ttsConfig(token) / send(token, { text, voice })      the answers of studio-web-tts.js
 *   room.view() → { review, held, waiting, playing, recent }  as tts/queue.js view()
 *   room.act('approve' | 'reject' | 'skip', id) → boolean     skip without an id stops the message being read
 *
 * Memory only: no database, no sound, no chat. A room ends twelve hours after its last use or with a restart; there are at most 50
 * rooms with 20 messages each. The only Twitch call is the sender's name, once per viewer (Twitch rule 7.3 wants it shown).
 */
import { BOARD_PERIODS, BOARD_KINDS, PERIOD_LABELS, KIND_LABELS, BOARD_DEFAULTS } from '../ext-board/index.js';
import { TTS2_DEFAULTS } from '../tts/settings.js';
import { prepareSpeech } from '../community/speech.js';

export const EXAMPLE_LIMITS = Object.freeze({ rooms: 50, messages: 20, idleMs: 12 * 3600_000, readMs: 6000, recentMs: 10 * 60_000, balance: 1000 });
// name, points, minutes watched
const VIEWERS = Object.freeze([['Juniper', 5230, 2940], ['Rowan', 4110, 3320], ['Alder', 3675, 1510], ['Fern', 2980, 2210], ['Wren', 2140, 1890],
    ['Hazel', 1725, 960], ['Linden', 1310, 1240], ['Sorrel', 905, 430], ['Aspen', 640, 515], ['Clover', 215, 120]]);
const SEEN = Object.freeze({ stream: 5, week: 8, month: 9, all: 10 });   // how many of them were there in the period
const VOICES = Object.freeze([{ tag: 'joe', label: 'Joe', premium: false, isDefault: true }, { tag: 'amy', label: 'Amy', premium: false, isDefault: false },
    { tag: 'alan', label: 'Alan', premium: true, isDefault: false }]);
const CURRENCY = 'points';
const COST = TTS2_DEFAULTS.sources.extension;
const WAITS = new Set(['review', 'waiting']);

/** A viewer's Twitch name, with the app token. */
export async function twitchName(userId) {
    try {
        const { getAccessToken } = await import('../../../utils/platforms/twitch.js');
        const res = await fetch(`https://api.twitch.tv/helix/users?id=${encodeURIComponent(userId)}`, { signal: AbortSignal.timeout(4000),
            headers: { 'Client-Id': process.env.TWITCH_CLIENT_ID || '', Authorization: `Bearer ${await getAccessToken()}` } });
        const u = (await res.json())?.data?.[0];
        return u?.display_name || u?.login || null;
    } catch { return null; }
}

function createRoom({ now, nameOf }) {
    const on = { board: false, tts: false, approval: TTS2_DEFAULTS.review.approval };
    const spent = new Map();   // viewer id -> points used
    const names = new Map();
    let items = [];
    let seq = 0;
    const balance = (id) => EXAMPLE_LIMITS.balance - (spent.get(id) || 0);
    async function named(id) {
        if (!names.has(id)) names.set(id, (await nameOf(id)) || `Viewer ${id.slice(-4)}`);
        return names.get(id);
    }
    /** One message after the other, each "read" for a few seconds. */
    function step() {
        const t = now();
        for (;;) {
            const reading = items.find((i) => i.status === 'playing');
            if (reading && t < reading.until) break;
            if (reading) { reading.status = 'played'; continue; }
            const next = items.find((i) => i.status === 'waiting');
            if (!next) break;
            Object.assign(next, { status: 'playing', until: t + EXAMPLE_LIMITS.readMs });
        }
        items = items.filter((i) => i.status !== 'played' || t - i.until < EXAMPLE_LIMITS.recentMs);
    }
    return {
        on,
        boardConfig: (t) => (!on.board ? { ok: true, enabled: false } : {
            ok: true, enabled: true, example: true, periods: [...BOARD_DEFAULTS.periods], kinds: [...BOARD_KINDS], size: BOARD_DEFAULTS.size, needsIdentity: !t.userId, currency: CURRENCY,
            labels: { periods: PERIOD_LABELS, kinds: KIND_LABELS } }),
        leaders({ period, kind } = {}) {
            if (!on.board) return { ok: true, enabled: false };
            const p = BOARD_PERIODS.includes(period) ? period : 'stream';
            const k = BOARD_KINDS.includes(kind) ? kind : 'points';
            const at = k === 'watch' ? 2 : 1;
            return { ok: true, example: true, period: p, kind: k, list: VIEWERS.slice(0, SEEN[p]).sort((a, b) => b[at] - a[at]).map((v, i) => ({ place: i + 1, name: v[0], platform: 'twitch', value: v[at] })) };
        },
        async card(t) {
            if (!on.board) return { ok: true, enabled: false };
            const points = balance(t.userId);
            return { ok: true, example: true, known: true, currency: CURRENCY, card: { name: await named(t.userId), points, watchMinutes: 75,
                place: VIEWERS.filter((v) => v[1] > points).length + 1, watchPlace: VIEWERS.length + 1, rank: 'Regular', tier: null } };
        },
        ttsConfig: (t) => (!on.tts ? { ok: true, enabled: false } : {
            ok: true, enabled: true, example: true, needsIdentity: !t.userId, known: !!t.userId, balance: t.userId ? balance(t.userId) : null, currency: CURRENCY,
            cost: COST.cost, premiumCost: COST.premiumCost, caps: { ...TTS2_DEFAULTS.caps }, voices: VOICES.map((v) => ({ ...v })), sounds: [], review: on.approval !== 'none' }),
        async send(t, { text, voice } = {}) {
            // The same word filter as on a real channel (tts/index.js accept).
            const words = prepareSpeech(String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, TTS2_DEFAULTS.caps.chars), { mask: true, maxChars: TTS2_DEFAULTS.caps.chars });
            if (!on.tts) return { ok: false, error: 'off', message: 'Text to speech from this panel is switched off.' };
            if (!words) return { ok: false, error: 'invalid', message: 'Type a message.' };
            step();
            if (items.filter((i) => WAITS.has(i.status)).length >= EXAMPLE_LIMITS.messages) return { ok: false, error: 'full', message: 'The queue is full. Try again in a minute.' };
            const cost = VOICES.find((v) => v.tag === voice)?.premium ? COST.premiumCost : COST.cost;
            if (balance(t.userId) < cost) return { ok: false, error: 'points', message: `That message costs ${cost} points and you have ${balance(t.userId)}.` };
            const name = await named(t.userId);
            spent.set(t.userId, (spent.get(t.userId) || 0) + cost);
            const status = on.approval === 'all' || (on.approval === 'viewers' && t.role === 'viewer') ? 'review' : 'waiting';
            items.push({ id: `x${(++seq).toString(36)}`, source: 'extension', platform: 'twitch', user: { name, login: null }, display: words, cost, status, at: new Date(now()).toISOString(), viewer: t.userId });
            step();
            return { ok: true, example: true, status, cost, balance: balance(t.userId) };
        },
        view() {
            step();
            const of = (s) => items.filter((i) => i.status === s);
            return { review: of('review'), held: [], waiting: of('waiting'), playing: of('playing'), recent: of('played').reverse() };
        },
        act(action, id) {
            step();
            const it = id ? items.find((i) => i.id === id && WAITS.has(i.status)) : items.find((i) => i.status === 'playing');
            if (!it || (!id && action !== 'skip')) return false;
            if (action === 'approve') { it.status = 'waiting'; step(); return true; }
            items = items.filter((i) => i !== it);
            if (id) spent.set(it.viewer, (spent.get(it.viewer) || 0) - it.cost);   // not read: the points go back
            step();
            return true;
        },
    };
}

export function createExtExample({ now = () => Date.now(), nameOf = twitchName } = {}) {
    const rooms = new Map();   // channel id -> { at, room }, the one used longest ago first
    function get(channelId) {
        const key = String(channelId);
        const hit = rooms.get(key);
        if (!hit) return null;
        rooms.delete(key);
        if (now() - hit.at > EXAMPLE_LIMITS.idleMs) return null;
        hit.at = now();
        rooms.set(key, hit);
        return hit.room;
    }
    return {
        get,
        start(channelId) {
            const had = get(channelId);
            if (had) return had;
            while (rooms.size >= EXAMPLE_LIMITS.rooms) rooms.delete(rooms.keys().next().value);
            const room = createRoom({ now, nameOf });
            rooms.set(String(channelId), { at: now(), room });
            return room;
        },
        stop: (channelId) => rooms.delete(String(channelId)),
    };
}

/** The process-wide one: the config view switches it on, the leaderboard and text to speech routes answer from it. */
export const extExample = createExtExample();

export default { createExtExample, extExample, twitchName, EXAMPLE_LIMITS };
