/*
 * Wave A: new posts in stream chat. CertiFried's existing feeds (core/twitter-feed.js through FxTwitter, core/bluesky-feed.js,
 * core/youtube-feed.js) already find new X and Bluesky posts and YouTube uploads for the Discord servers that follow them. After a
 * feed posts one in Discord it calls announceSocialPost(); every stream bot profile that listed that account under 'socialChat'
 * gets one chat line on its Twitch and/or Kick channel (by default only while live). Nothing new polls anything: an account
 * has to be followed by a CertiFried feed in some Discord server for its posts to be seen (the page says so).
 *
 *   announceSocialPost(post)   post = { kind: 'x' | 'bluesky' | 'youtube', handle, name, url, title }   fire and forget, never throws
 *   createSocialChat({ db, io, streamInfo, prefix, now, logger }) → { announce(post), profilesFor(kind, handle) }
 *   socialLine(template, post) {name} {url} {title} {kind}
 * Tested in tests/wave-a-basics.test.js with fakes.
 */
import { SOCIAL_KINDS } from './settings.js';

const CACHE_MS = 2 * 60_000;
const SEEN_MS = 24 * 3600_000;

export function socialLine(template, post) {
    return String(template || 'New post from {name}: {url}')
        .replace(/\{name\}/gi, String(post.name || post.handle || '').slice(0, 80))
        .replace(/\{url\}/gi, String(post.url || ''))
        .replace(/\{title\}/gi, String(post.title || '').slice(0, 200))
        .replace(/\{kind\}/gi, SOCIAL_KINDS[post.kind] || post.kind)
        .slice(0, 500);
}

export const normHandle = (h) => String(h || '').trim().replace(/^@/, '').toLowerCase();

export function createSocialChat({ db, io, streamInfo, prefix = 'stream_bot_', now = () => Date.now(), logger = null }) {
    let cache = null;           // { at, list: [{ profileId, cfg }] }
    const seen = new Map();     // 'pid|url' -> at
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotSocialChat] ${msg}`, meta); } catch { /* ignore */ } };

    async function configured() {
        if (cache && now() - cache.at < CACHE_MS) return cache.list;
        let list = [];
        try {
            const [rows] = await db.query(`SELECT id, JSON_EXTRACT(settings, '$.socialChat') AS sc FROM \`${prefix}profiles\` WHERE enabled = 1 AND JSON_UNQUOTE(JSON_EXTRACT(settings, '$.socialChat.enabled')) = 'true' LIMIT 2000`);
            list = rows.map((r) => { let c = r.sc; try { c = typeof c === 'string' ? JSON.parse(c) : c; } catch { c = null; } return c ? { profileId: Number(r.id), cfg: c } : null; }).filter(Boolean);
        } catch (err) { log('debug', 'profile list failed', { error: err?.message }); }
        cache = { at: now(), list };
        return list;
    }

    async function profilesFor(kind, handle) {
        const h = normHandle(handle);
        return (await configured()).filter((p) => (p.cfg.sources || []).some((s) => s.kind === kind && normHandle(s.handle) === h));
    }

    async function announce(post) {
        if (!post || !SOCIAL_KINDS[post.kind] || !post.url) return { sent: 0 };
        let sent = 0;
        for (const { profileId, cfg } of await profilesFor(post.kind, post.handle)) {
            const k = `${profileId}|${post.url}`;
            if (seen.has(k) && now() - seen.get(k) < SEEN_MS) continue;   // several servers follow the same account: one line
            seen.set(k, now());
            if (seen.size > 20_000) seen.clear();
            const channels = (await io.channelsFor(profileId).catch(() => [])).filter((c) => (c.platform === 'twitch' || c.platform === 'kick') && (cfg.platforms === 'all' || !cfg.platforms || cfg.platforms === c.platform));
            for (const c of channels) {
                if (cfg.onlyLive !== false) {
                    const info = await streamInfo.get({ profileId, platform: c.platform, channelId: String(c.platform_user_id) }).catch(() => null);
                    if (!info?.live) continue;
                }
                const r = await io.sendChat({ profileId, platform: c.platform, channelId: String(c.platform_user_id), login: c.login, text: socialLine(cfg.template, post) }).catch(() => ({ ok: false }));
                if (r?.ok) sent++;
            }
        }
        return { sent };
    }

    return { announce, profilesFor, forget() { cache = null; } };
}

let hook = null;
/** Set by attachChannelBasics() in the bot process; in other processes the call does nothing. */
export function setSocialChat(s) { hook = s; }
export function announceSocialPost(post) {
    try {
        const run = (h) => Promise.resolve(h?.announce(post)).catch(() => {});
        if (hook) { run(hook); return; }
        if (process.env.NODE_TEST_CONTEXT || process.env.CF_OFFLINE_MODE === '1') return;   // tests and staging: no stream bot to build
        // The feeds run in the bot process; the stream bot is built there on first use and sets the hook (attachChannelBasics).
        import('../index.js').then((m) => m.getStreamBot()).then(() => run(hook)).catch(() => {});
    } catch { /* never breaks a feed */ }
}

export default { createSocialChat, announceSocialPost, setSocialChat, socialLine };
