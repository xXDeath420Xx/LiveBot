/*
 * YouTube push through WebSub / PubSubHubbub (feed-latency work, 2026-11-21).
 *
 * YouTube publishes every channel's upload feed through Google's hub (https://pubsubhubbub.appspot.com). We
 * subscribe each channel our youtube_feeds follow, with the callback
 *   <DASHBOARD_URL>/webhooks/youtube/websub          (dashboard/routes/webhooks/youtube-websub.js)
 * The hub calls back with a GET to verify (we echo hub.challenge only for channels we follow), then POSTs an
 * Atom entry whenever the channel publishes (or edits) a video. Each POST is signed: X-Hub-Signature is
 * sha1=HMAC-SHA1(body, secret). The secret is YOUTUBE_WEBSUB_SECRET when set, otherwise derived from the bot's
 * encryption key (never stored or logged).
 *
 * A push only says "this channel has video X": the existing checker (core/youtube-feed.js) still decides what
 * is new (its seen-ids list), so an edit of an old video posts nothing, and the 15-minute poll stays as the
 * catch-up and verification path (Data API -> RSS -> channel page). Quota: a push costs one playlistItems call
 * (1 unit), the same as one poll of that channel.
 *
 * Leases: the hub grants up to ~10 days. renewAll() runs at start and every 6 hours and re-subscribes any
 * channel whose lease (kept in feed_push_state, set when the hub verifies) ends within 2 days or is unknown.
 */
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';
import { reportOk, reportFail } from './feed-health.js';

export const HUB = 'https://pubsubhubbub.appspot.com/subscribe';
export const LEASE_SECONDS = 864000; // 10 days, the hub's usual maximum
const RENEW_BEFORE_MS = 2 * 86400_000;
export const UC = /^UC[A-Za-z0-9_-]{22}$/;

export function topicFor(channelId) {
    return `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;
}

/** Pure: the channel id in a hub topic URL, or null. */
export function channelFromTopic(topic) {
    try {
        const u = new URL(String(topic));
        if (u.hostname !== 'www.youtube.com' || u.pathname !== '/xml/feeds/videos.xml') return null;
        const id = u.searchParams.get('channel_id');
        return UC.test(id || '') ? id : null;
    } catch { return null; }
}

export function callbackUrl(base = process.env.DASHBOARD_URL) {
    if (!base) return null;
    return `${String(base).replace(/\/+$/, '')}/webhooks/youtube/websub`;
}

let derived = null;
export function websubSecret(env = process.env) {
    if (env.YOUTUBE_WEBSUB_SECRET) return env.YOUTUBE_WEBSUB_SECRET;
    if (derived) return derived;
    const base = env.BOT_ENCRYPTION_KEY || env.TWITCH_EVENTSUB_SECRET || env.SESSION_SECRET;
    if (!base) return null;
    derived = crypto.createHmac('sha256', String(base)).update('youtube-websub-v1').digest('hex');
    return derived;
}

/** Pure: does X-Hub-Signature match the raw body? Accepts sha1= (the hub's) and sha256=. Constant-time. */
export function verifySignature(rawBody, header, secret) {
    if (!secret || !header) return false;
    const m = String(header).trim().match(/^(sha1|sha256)=([0-9a-f]+)$/i);
    if (!m) return false;
    const want = crypto.createHmac(m[1].toLowerCase(), secret).update(rawBody).digest();
    const got = Buffer.from(m[2], 'hex');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const tag = (xml, name) => {
    const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
    return m ? m[1].trim() : null;
};
const unescape = (s) => s == null ? s : s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/**
 * Pure: the entries of a hub notification. Deleted videos arrive as <at:deleted-entry> and are ignored.
 * @returns {Array<{videoId, channelId, title, published, updated, url}>}
 */
export function parseNotification(xml) {
    const out = [];
    const body = String(xml || '');
    for (const m of body.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        const e = m[1];
        const videoId = tag(e, 'yt:videoId');
        const channelId = tag(e, 'yt:channelId');
        if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId) || !UC.test(channelId || '')) continue;
        const link = e.match(/<link[^>]*href="([^"]+)"/)?.[1] || `https://www.youtube.com/watch?v=${videoId}`;
        out.push({ videoId, channelId, title: unescape(tag(e, 'title')) || '', published: tag(e, 'published'), updated: tag(e, 'updated'), url: unescape(link) });
    }
    return out;
}

/**
 * @param {object} d
 * @param {object} d.db
 * @param {(channelId, opts) => Promise<number>} d.onVideo   core/youtube-feed.js checkYouTubeFeedsForChannel
 * @param {typeof fetch} [d.fetchImpl]
 */
export function createYouTubeWebSub({ db, onVideo, fetchImpl = globalThis.fetch, log = logger, now = () => Date.now() } = {}) {
    const leaseKey = (id) => `youtube:websub:${id}`;
    const stats = { notifications: 0, verified: 0, subscribeErrors: 0, lastNotificationAt: null };

    async function followed() {
        const [rows] = await db.execute(`SELECT DISTINCT youtube_channel_id AS id FROM youtube_feeds WHERE youtube_channel_id REGEXP '^UC[A-Za-z0-9_-]{22}$'`);
        return new Set(rows.map(r => r.id));
    }

    async function subscribe(channelId, mode = 'subscribe') {
        const cb = callbackUrl();
        const secret = websubSecret();
        if (!cb || !secret) throw new Error('DASHBOARD_URL or a secret is missing');
        const form = new URLSearchParams({
            'hub.callback': cb, 'hub.topic': topicFor(channelId), 'hub.mode': mode, 'hub.verify': 'async',
            'hub.lease_seconds': String(LEASE_SECONDS), 'hub.secret': secret,
        });
        const res = await fetchImpl(HUB, { method: 'POST', body: form, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15000) });
        if (res.status !== 202 && res.status !== 204) {
            const text = await res.text().catch(() => '');
            throw new Error(`hub answered ${res.status} ${text.slice(0, 120)}`);
        }
        return true;
    }

    /**
     * Subscribe every followed channel whose lease is unknown or ends within 2 days. force (self-heal,
     * core/feeds/self-heal.js): every followed channel, whatever its lease. Returns { renewed, failed, total }.
     */
    async function renewAll({ force = false } = {}) {
        let ids;
        try { ids = [...await followed()]; } catch (err) { log.debug?.(`[YouTubeWebSub] cannot list channels: ${err.message}`); return { renewed: 0, failed: 0, total: 0, error: err.message }; }
        let renewed = 0, failed = 0;
        for (const id of ids) {
            let until = 0;
            if (!force) {
                try {
                    const [rows] = await db.execute('SELECT v FROM feed_push_state WHERE k = ?', [leaseKey(id)]);
                    until = Number(rows[0]?.v) || 0;
                } catch { until = 0; }
                if (until - now() > RENEW_BEFORE_MS) continue;
            }
            try { await subscribe(id); renewed++; }
            catch (err) {
                stats.subscribeErrors++; failed++;
                reportFail('youtube:websub', err.message, { platform: 'youtube', label: 'YouTube WebSub (push)' });
                log.warn?.(`[YouTubeWebSub] subscribe ${id} failed: ${err.message}`);
            }
        }
        if (renewed) log.info?.(`[YouTubeWebSub] (re)subscribed ${renewed} of ${ids.length} channel(s)${force ? ' (all, self-heal)' : ''}; the hub verifies each one by calling back`);
        return { renewed, failed, total: ids.length };
    }

    /** The hub's verification GET. Returns { status, body }. */
    async function verify(query) {
        const mode = query['hub.mode'];
        const challenge = query['hub.challenge'];
        const channelId = channelFromTopic(query['hub.topic']);
        if (!challenge || !channelId || !['subscribe', 'unsubscribe'].includes(mode)) return { status: 404, body: 'unknown' };
        if (mode === 'subscribe') {
            let ok = false;
            try { ok = (await followed()).has(channelId); } catch { ok = false; }
            if (!ok) return { status: 404, body: 'not followed' };
            const lease = Math.min(Number(query['hub.lease_seconds']) || LEASE_SECONDS, 40 * 86400);
            try {
                await db.execute('INSERT INTO feed_push_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [leaseKey(channelId), String(now() + lease * 1000)]);
            } catch (err) { log.debug?.(`[YouTubeWebSub] lease save failed: ${err.message}`); }
            stats.verified++;
            reportOk('youtube:websub', { platform: 'youtube', label: 'YouTube WebSub (push)' });
            log.info?.(`[YouTubeWebSub] hub verified ${channelId} for ${Math.round(lease / 86400)} days`);
        }
        return { status: 200, body: String(challenge) };
    }

    /** A signed notification. Returns what was handled (the route has already answered the hub). */
    async function notify(rawBody, signature) {
        const secret = websubSecret();
        if (!verifySignature(rawBody, signature, secret)) return { ok: false, reason: 'bad signature' };
        const detectedAt = now();
        stats.notifications++;
        stats.lastNotificationAt = detectedAt;
        reportOk('youtube:websub', { platform: 'youtube', label: 'YouTube WebSub (push)' });
        const entries = parseNotification(rawBody.toString('utf8'));
        const follow = await followed().catch(() => new Set());
        for (const e of entries) {
            if (!follow.has(e.channelId)) continue;
            log.info?.(`[YouTubeWebSub] push: ${e.channelId} video ${e.videoId}`);
            await onVideo(e.channelId, { path: 'push', detectedAt, pushed: e }).catch(err => log.error?.(`[YouTubeWebSub] handling ${e.videoId} failed: ${err.message}`));
        }
        return { ok: true, entries: entries.length };
    }

    let timer = null;
    return {
        subscribe, renewAll, verify, notify, stats: () => ({ ...stats }),
        start() {
            if (timer) return;
            renewAll().catch(() => {});
            timer = setInterval(() => { renewAll().catch(() => {}); }, 6 * 3600_000);
            timer.unref?.();
        },
        stop() { if (timer) clearInterval(timer); timer = null; },
    };
}

let instance = null;
/** The process-wide instance (set by the scheduler, used by the route). */
export function setWebSub(x) { instance = x; }
export function getWebSub() { return instance; }
