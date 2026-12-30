/*
 * Stand-ins for the Twitch extension's routes (dashboard/routes/studio-web-ext-setup.js, studio-web-ext-board.js, studio-web-tts.js):
 * a stream bot with the real text to speech module, a database that answers the leaderboard's reader from an array of viewers, and
 * extension tokens signed with a test secret. No database, no chat, no sound, no Twitch. Used by tests/ext-setup.test.js,
 * tests/wave-h-ext-board.test.js and scripts/twitch-host/check.mjs.
 */
import jwt from 'jsonwebtoken';
import { attachTts } from '../../core/stream-bot/tts/index.js';
import { createFeed } from '../../core/stream-bot/feed.js';

export const CHANNEL = '900000001';
export const UNLINKED = '900000050';
export const SECRET = Buffer.from('test-extension-secret-0123456789');
export const ORIGIN = 'https://7k7fn5nym3jx13sdl4d56yxlu0cytp.ext-twitch.tv';
const DAY = 86_400_000;

export const extToken = (claims = {}) => jwt.sign({ exp: Math.floor(Date.now() / 1000) + 600, opaque_user_id: 'U123', channel_id: CHANNEL, role: 'viewer', ...claims }, SECRET, { algorithm: 'HS256' });

export const VOICES = [
    { id: 'joe', label: 'Joe', engine: 'piper', licence: { kind: 'open', text: 'CC0' }, licenceLabel: 'Free to use', defaultTag: 'joe', defaultOn: true, defaultPremium: false },
    { id: 'amy', label: 'Amy', engine: 'piper', licence: { kind: 'open', text: 'CC0' }, licenceLabel: 'Free to use', defaultTag: 'amy', defaultOn: true, defaultPremium: true },
];

/** Viewer records of profile 7 as the stream bot stores them. */
export function viewers(now = Date.now()) {
    const v = (id, platform, uid, login, { points = 0, watch = 0, seenDaysAgo = 1, personId = null, rank = null } = {}) => ({
        id, profile_id: 7, platform, platform_user_id: uid, login, display_name: login[0].toUpperCase() + login.slice(1), points, watch_minutes: watch,
        person_id: personId, rank_name: rank, last_seen_at: new Date(now - seenDaysAgo * DAY), first_seen_at: new Date(now - 400 * DAY),
    });
    return [
        v(1, 'twitch', '900000002', 'juniper', { points: 500, watch: 600, rank: 'Regular' }),
        v(2, 'twitch', '900000003', 'rowan', { points: 900, watch: 100, seenDaysAgo: 20 }),
        v(3, 'kick', 'k-4', 'alder', { points: 300, watch: 900 }),
        v(4, 'youtube', 'UCaaaaaaaaaaaaaaaaaaaaaa', 'yt_viewer', { points: 0, watch: 5000 }),
        v(5, 'twitch', '900000005', 'nightbot', { points: 99999, watch: 99999 }),
        v(6, 'kick', 'k-6', 'juniper_kick', { points: 0, watch: 300, personId: 1 }),
        v(7, 'twitch', '900000007', 'fern', { points: 50, watch: 20, seenDaysAgo: 100 }),
    ];
}

/** A pool that answers the reader's statements (core/stream-bot/ext-board/index.js) from those records. */
export function viewerDb(rows, events = []) {
    const calls = [];
    const take = (params, sql) => {
        const p = [...params];
        const pid = p.shift();
        const since = /last_seen_at >= \?/.test(sql) ? p.shift() : null;
        return { pid, since, rest: p };
    };
    async function query(sql, params = []) {
        calls.push(sql);
        const s = sql.replace(/\s+/g, ' ');
        const notEx = (r, ex) => !ex.length || r.login == null || !ex.includes(r.login);
        if (/SUM\(watch_minutes\) AS value/.test(s)) {
            const { pid, since, rest } = take(params, s);
            const by = new Map();
            for (const r of rows.filter((x) => x.profile_id === pid && x.platform !== 'youtube' && (!since || x.last_seen_at >= since) && notEx(x, rest))) {
                const k = r.person_id || r.id;
                by.set(k, (by.get(k) || 0) + r.watch_minutes);
            }
            const n = Number(s.match(/LIMIT (\d+)/)[1]);
            return [[...by].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, n).map(([pidv, value]) => ({ pid: pidv, value }))];
        }
        if (/SELECT id, platform, login, display_name FROM/.test(s)) {
            const [pid, ...ids] = params;
            return [rows.filter((r) => r.profile_id === pid && ids.map(Number).includes(r.id))];
        }
        if (/person_id IS NULL AND platform <> 'youtube' AND points > 0/.test(s)) {
            const { pid, since, rest } = take(params, s);
            const n = Number(s.match(/LIMIT (\d+)/)[1]);
            return [rows.filter((r) => r.profile_id === pid && r.person_id == null && r.platform !== 'youtube' && r.points > 0 && (!since || r.last_seen_at >= since) && notEx(r, rest))
                .sort((a, b) => b.points - a.points || a.id - b.id).slice(0, n)];
        }
        if (/platform = 'twitch' AND platform_user_id = \?/.test(s)) return [rows.filter((r) => r.profile_id === params[0] && r.platform === 'twitch' && r.platform_user_id === params[1])];
        if (/\(id = \? OR person_id = \?\)/.test(s)) return [rows.filter((r) => r.profile_id === params[0] && (r.id === params[1] || r.person_id === params[2]))];
        if (/SUM\(watch_minutes\) AS w/.test(s)) {
            const [pid, ...rest] = params;
            const w = rest.pop();
            const by = new Map();
            for (const r of rows.filter((x) => x.profile_id === pid && x.platform !== 'youtube' && notEx(x, rest))) by.set(r.person_id || r.id, (by.get(r.person_id || r.id) || 0) + r.watch_minutes);
            return [[{ n: [...by.values()].filter((v) => v > w).length }]];
        }
        if (/COUNT\(\*\) AS n FROM .* person_id IS NULL AND platform <> 'youtube' AND points > \?/.test(s)) {
            const [pid, pts, ...rest] = params;
            return [[{ n: rows.filter((r) => r.profile_id === pid && r.person_id == null && r.platform !== 'youtube' && r.points > pts && notEx(r, rest)).length }]];
        }
        if (/type = 'mod.warning'/.test(s)) return [[{ n: events.filter((e) => e.type === 'mod.warning' && e.actor_id === params[1]).length }]];
        throw new Error(`unexpected SQL: ${s.slice(0, 120)}`);
    }
    return { query, calls };
}

/**
 * The stream bot of the channel CHANNEL (profile 7). settings: the profile's settings; soundPages: how many sound sources are open in
 * OBS; points: { viewer id: points }; roles: what the viewers' records say they are. → { sb, profile, saved: [[key, value]], calls: [['speak', text] | ['points', viewer, amount]], broken }
 */
export async function extBot({ settings = {}, enabled = true, tracking = true, soundPages = 1, points = { 900000002: 500 }, roles = [] } = {}) {
    const profile = { id: 7, enabled, ownerDiscordId: '100000000000000999', displayName: 'Maple Hollow', settings: { ...settings } };
    const chans = [{ platform: 'twitch', platform_user_id: CHANNEL, login: 'maplehollow_tv' }];
    const purse = new Map(Object.entries(points));
    const calls = [];
    const saved = [];
    const f = { profile, calls, saved, purse, broken: false, lookups: 0 };
    const sb = {
        store: {
            prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async () => structuredClone(profile), listChannels: async () => chans, listAutomations: async () => [],
            getTwitchGrant: async () => null, getSettingsKey: async (pid, k) => profile.settings[k] ?? null,
            setSettingsKey: async (pid, k, v) => { saved.push([k, structuredClone(v)]); profile.settings[k] = structuredClone(v); },
            profilesForChannel: async (p, id) => {
                f.lookups++;
                if (f.broken) throw new Error('the database does not answer');
                return p === 'twitch' && id === CHANNEL ? [{ profileId: 7 }] : [];
            },
        },
        feed: createFeed(), logger: null, pool: null, hub: { use: () => {}, handler: () => null },
        io: { channelsFor: async () => chans, sendChat: async () => ({ ok: true }), streamInfo: async () => ({ live: false }) },
        ingest: { internal: () => 1, allowInternal: () => {} },
        viewers: {
            service: {
                settingsFor: async () => ({ tracking, currency: 'acorns', ignore: ['nightbot'] }),
                ensureViewer: async (pid, ev) => ({ id: Number(ev.user.id) }),
                changePoints: async (pid, vid, amount, o) => {
                    const b = purse.get(String(vid)) ?? 0;
                    if (o.strict && b + amount < 0) return { ok: false, error: 'not_enough', balance: b };
                    purse.set(String(vid), b + amount);
                    calls.push(['points', vid, amount]);
                    return { ok: true, balance: b + amount };
                },
            },
            vstore: { byAccount: async (pid, p, id) => (purse.has(String(id)) ? { id: Number(id), login: 'juniper', name: 'Juniper', roles, points: purse.get(String(id)) } : null) },
        },
        community: { media: {
            say: async () => ({ ok: true }), speakParts: async (p, parts) => { calls.push(['speak', parts.map((x) => x.text || x.id).join('|')]); return { ok: true }; },
            broadcast: (pid, event, data) => { calls.push([event, data.action]); return 1; }, onAttach: () => {}, pageCount: () => soundPages, dropPending: () => {},
            ttsSettingsOf: async () => ({ mask: true, words: [], volume: 70 }), saveTtsSettings: async () => {},
        } },
        sounds: { list: async () => [], get: async () => null, filePath: () => '/nonexistent' },
        overlays: { service: { use: (p) => p.bind({ entry: () => null, sendAll: () => 0 }), status: () => ({}) }, ostore: { list: async () => [], get: async () => null } },
    };
    sb.tts = await attachTts(sb, { catalog: async () => VOICES, timers: false, tstore: { available: async () => false } });
    return Object.assign(f, { sb });
}
