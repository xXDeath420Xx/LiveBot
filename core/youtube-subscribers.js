/*
 * YouTube subscriber counts for the counter channels (core/stat-display-manager.js, stat type 'youtube_subscribers').
 *
 * YouTube gives everybody the rounded number: above 1,000 subscribers it is rounded down to three figures, also for the
 * channel's own owner, and a channel can hide it (developers.google.com/youtube/v3/docs/channels, read 2026-12-29).
 *
 *   lookUpChannel(input)    a link, an @handle or a channel id, once, when somebody adds a display
 *   refreshSubscribers()    every channel in use, 50 per call, once an hour, in the main bot process only
 *                           (jobs/stat-display-scheduler.js startYouTubeCounts). The number is kept in the display's own
 *                           config, where every bot process reads it, so nobody else asks YouTube
 *
 * Each call is channels.list, 1 unit of the project's daily allowance. It is counted beside the stream bot's own calls
 * (stream_bot_youtube_quota, profile 0: nobody's), and at 85% of the day we stop asking: the rest is for streamers' chat.
 *
 * Kick and TikTok are left out on purpose. Kick's API has no follower count (docs.kick.com/apis/channels: only paid
 * subscribers), and TikTok's is only given for an account whose owner signs in with TikTok.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { resolveYouTubeChannelId } from '../utils/platforms/youtube-resolve.js';
import { QUOTA_COST, youtubeBotConfig } from './stream-bot/youtube/config.js';
import { LEVELS, pacificDay, quotaTable } from './stream-bot/youtube/quota.js';

const API = 'https://www.googleapis.com/youtube/v3/channels';
const PER_CALL = 50;   // YouTube's own limit

/** What a person typed: { id } or { handle }, { page } for the older /c/ and /user/ addresses, or null. */
export function channelRef(input) {
    const s = String(input ?? '').trim();
    const id = s.match(/(?:^|youtube\.com\/channel\/)(UC[\w-]{22})(?:$|[/?#])/i)?.[1];
    if (id) return { id };
    const handle = s.match(/^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube\.com\/@([^/?#\s]+)/i)?.[1] ?? s.match(/^@?([\p{L}\p{N}._\u00b7-]{3,60})$/u)?.[1];
    if (handle) return { handle };
    return /^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube\.com\/(?:c|user)\/[^/?#\s]+/i.test(s) ? { page: s } : null;
}

/** Count one call, or false when today's allowance is nearly used. */
async function takeUnit(db) {
    const cost = QUOTA_COST['channels.list'];
    const day = pacificDay();
    const table = quotaTable(db);
    try {
        const used = (await table.load(day)).reduce((n, r) => n + Number(r.units), 0);
        if (used + cost > youtubeBotConfig().dailyUnits * LEVELS.critical) return false;
        await table.add(day, [{ profileId: 0, units: cost, calls: 1 }]);
    } catch (error) {
        if (error?.code !== 'ER_NO_SUCH_TABLE') throw error;   // without the stream bot's YouTube tables there is no count to keep
    }
    return true;
}

/** channels.list. Throws when YouTube could not be asked; the message never holds the address, which carries the key. */
async function readChannels(filter, { db = pool, key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch } = {}) {
    if (!key) throw new Error('no YouTube key');
    if (!await takeUnit(db)) throw new Error('today\'s YouTube allowance is nearly used');
    const res = await fetchImpl(`${API}?part=snippet,statistics&maxResults=${PER_CALL}&${filter}&key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`YouTube answered ${res.status}`);
    return ((await res.json())?.items || []).map((c) => {
        const count = c.statistics?.hiddenSubscriberCount ? NaN : Number(c.statistics?.subscriberCount ?? NaN);
        return { id: c.id, title: String(c.snippet?.title || '').slice(0, 100), subscribers: Number.isFinite(count) ? count : null };
    });
}

/** { id, title, subscribers } (subscribers null when the channel hides them), or null when there is no such channel. */
export async function lookUpChannel(input, options = {}) {
    const ref = channelRef(input);
    if (!ref) return null;
    const id = ref.page ? (await resolveYouTubeChannelId(ref.page).catch(() => null))?.channelId : ref.id;
    if (!id && !ref.handle) return null;
    return (await readChannels(id ? `id=${id}` : `forHandle=${encodeURIComponent(`@${ref.handle}`)}`, options))[0] || null;
}

const configOf = (row) => { try { return typeof row.config === 'string' ? JSON.parse(row.config) : row.config || {}; } catch { return {}; } };

/** Read every channel a display shows and keep the numbers. A call that fails leaves the numbers as they were. */
export async function refreshSubscribers(options = {}) {
    const db = options.db || pool;
    const [rows] = await db.execute("SELECT id, config FROM stat_display_channels WHERE stat_type = 'youtube_subscribers'");
    const displays = rows.map((row) => ({ id: row.id, config: configOf(row) })).filter((d) => d.config.youtube_channel_id);
    const ids = [...new Set(displays.map((d) => d.config.youtube_channel_id))];
    let changed = 0;
    for (let i = 0; i < ids.length; i += PER_CALL) {
        const part = ids.slice(i, i + PER_CALL);
        const found = new Map((await readChannels(`id=${part.join(',')}`, { ...options, db })).map((c) => [c.id, c]));
        for (const d of displays.filter((x) => part.includes(x.config.youtube_channel_id))) {
            const c = found.get(d.config.youtube_channel_id);   // missing: YouTube has no such channel any more
            const next = { ...d.config, youtube_name: c?.title || d.config.youtube_name, subscribers: c ? c.subscribers : null };
            if (next.subscribers === d.config.subscribers && next.youtube_name === d.config.youtube_name) continue;
            await db.execute('UPDATE stat_display_channels SET config = ? WHERE id = ?', [JSON.stringify(next), d.id]);
            changed++;
        }
    }
    if (changed) logger.info(`[YouTubeSubscribers] ${ids.length} channel(s) read, ${changed} display(s) changed`);
    return { channels: ids.length, changed };
}
