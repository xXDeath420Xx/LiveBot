/*
 * Stale review cards (2026-11-22).
 *
 * The review queue is name_filter_reviews (kinds name, avatar, message, nsfw_avatar, nsfw_image; status 'pending'
 * until staff decide). Message-threat rows also have a mod review card in the server's log channel: the
 * phishing_detections row named by filter_id keeps the card's channel and message in evidence.card
 * (core/message-threats.js rememberCard), with Ban / Dismiss buttons.
 *
 * Daily at 05:40 UTC, every row still pending 7 days after it was found is closed:
 *   name_filter_reviews   status 'skipped', decided_by 'auto-7d', decided_at NOW(), detail 'closed after 7 days without
 *                         action' (only while still pending, so a staff decision that lands first wins)
 *   its card (message)    edited: the title ends ": closed after 7 days without action", a "Then" field says so and the
 *                         buttons are removed; evidence gets superseded_at (so later automatic actions leave it alone)
 *                         and stale_closed_at. A card older than EDIT_MAX_DAYS, or one that cannot be fetched or edited
 *                         (deleted, channel gone, bot no longer in the server), is left as it is.
 * Mondays at 09:30 UTC every server with rows closed this way in the last 7 days gets ONE summary in its log channel
 * (action automod.reviewsClosed). Nothing new in the database: the closed rows are the record.
 * Runs only in the bot process (index.js, with the other global schedulers). Tested in tests/stale-review-cards.test.js.
 */
import cron from '../core/schedule.js';
import { EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';

export const STALE_DAYS = 7;
export const EDIT_MAX_DAYS = 30;
export const CLOSED_BY = 'auto-7d';
export const CLOSED_TEXT = 'closed after 7 days without action';
const BATCH = 2000;
const LOG = '[StaleReviews]';
const KIND_LABEL = { name: 'Name filter', avatar: 'Avatar protection', message: 'Message threats', nsfw_avatar: 'NSFW avatars', nsfw_image: 'NSFW images' };

async function defaultDb() { return (await import('../utils/db.js')).default; }
function defaultGuild(guildId) {
    const bm = global.botManager;
    const c = bm?.getClientForGuild?.(guildId);
    return c?.guilds?.cache?.get(guildId) || null;
}

/** Pure: the card title once closed ("🚩 Message threat: left up" -> "Message threat: closed after 7 days ..."). */
export function closedTitle(title) {
    const base = String(title || 'Review').replace(/^🚩\s*/, '');
    const head = base.includes(':') ? base.replace(/:\s*[^:]*$/, '') : base;
    return `${head}: ${CLOSED_TEXT}`.slice(0, 256);
}

/**
 * Edit one card. Returns 'edited' | 'too-old' | 'missing' (cannot fetch / edit: left as it is).
 * @param {import('discord.js').Guild|null} guild
 */
export async function closeCard(guild, ref, { foundAt = null, now = Date.now() } = {}) {
    if (!ref?.channelId || !ref?.messageId) return 'missing';
    if (foundAt && now - new Date(foundAt).getTime() > EDIT_MAX_DAYS * 86_400_000) return 'too-old';
    if (!guild) return 'missing';
    try {
        const ch = guild.channels?.cache?.get(ref.channelId) || await guild.channels?.fetch?.(ref.channelId).catch(() => null);
        const msg = await ch?.messages?.fetch?.(ref.messageId).catch(() => null);
        const original = msg?.embeds?.[0];
        if (!original) return 'missing';
        const embed = EmbedBuilder.from(original).setColor(0x95A5A6).setTitle(closedTitle(original.title))
            .addFields({ name: 'Then', value: `No staff action for ${STALE_DAYS} days, so this review was closed. The member can still be acted on from the dashboard.`, inline: false });
        await msg.edit({ embeds: [embed], components: [] });
        return 'edited';
    } catch {
        return 'missing';
    }
}

/**
 * One daily pass. Returns { closed, cards: { edited, tooOld, missing }, guilds }.
 * @param {{ db?: object, getGuild?: (id:string) => any, now?: number }} o
 */
export async function closeStaleReviews({ db = null, getGuild = defaultGuild, now = Date.now() } = {}) {
    const pool = db || await defaultDb();
    const out = { closed: 0, cards: { edited: 0, tooOld: 0, missing: 0 }, guilds: new Set() };
    const [rows] = await pool.execute(
        `SELECT guild_id, user_id, kind, filter_id, found_at FROM name_filter_reviews
          WHERE status = 'pending' AND found_at < NOW() - INTERVAL ${STALE_DAYS} DAY ORDER BY found_at LIMIT ${BATCH}`);
    for (const r of rows) {
        const [res] = await pool.execute(
            `UPDATE name_filter_reviews SET status = 'skipped', decided_by = ?, decided_at = NOW(), detail = ?
              WHERE guild_id = ? AND user_id = ? AND kind = ? AND status = 'pending'`,
            [CLOSED_BY, CLOSED_TEXT, r.guild_id, r.user_id, r.kind]);
        if (!res?.affectedRows) continue;   // staff decided in the meantime
        out.closed++;
        out.guilds.add(r.guild_id);
        if (r.kind !== 'message' || !r.filter_id) continue;
        let ref = null;
        try {
            const [[d]] = await pool.execute(
                `SELECT JSON_UNQUOTE(JSON_EXTRACT(evidence, '$.card.channel')) AS ch, JSON_UNQUOTE(JSON_EXTRACT(evidence, '$.card.message')) AS msg,
                        JSON_EXTRACT(evidence, '$.superseded_at') AS sup, created_at
                   FROM phishing_detections WHERE id = ? AND guild_id = ?`, [r.filter_id, r.guild_id]);
            if (d?.ch && d?.msg && d.ch !== 'null' && (d.sup == null || d.sup === 'null')) ref = { channelId: d.ch, messageId: d.msg, createdAt: d.created_at };
        } catch { ref = null; }
        if (!ref) continue;
        const result = await closeCard(getGuild(r.guild_id), ref, { foundAt: ref.createdAt || r.found_at, now });
        if (result === 'edited') out.cards.edited++; else if (result === 'too-old') out.cards.tooOld++; else out.cards.missing++;
        await pool.execute(
            `UPDATE phishing_detections SET evidence = JSON_SET(COALESCE(evidence, '{}'), '$.superseded_at', ?, '$.stale_closed_at', ?, '$.stale_card', ?)
              WHERE id = ? AND guild_id = ?`,
            [new Date(now).toISOString(), new Date(now).toISOString(), result, r.filter_id, r.guild_id]).catch(() => {});
    }
    if (out.closed) {
        logger.info(`${LOG} closed ${out.closed} review(s) pending over ${STALE_DAYS} days in ${out.guilds.size} server(s); cards edited ${out.cards.edited}, left as they are ${out.cards.tooOld + out.cards.missing}`,
            { category: 'moderation', closed: out.closed, guilds: out.guilds.size, ...out.cards });
    }
    return { ...out, guilds: out.guilds.size };
}

/** Pure: rows (guild_id, kind, n) -> Map guildId -> { total, byKind }. */
export function summarise(rows) {
    const m = new Map();
    for (const r of rows || []) {
        const g = m.get(r.guild_id) || { total: 0, byKind: {} };
        const n = Number(r.n) || 0;
        g.total += n;
        g.byKind[r.kind] = (g.byKind[r.kind] || 0) + n;
        m.set(r.guild_id, g);
    }
    return m;
}

/** The weekly summary: one log post per server with rows closed in the last 7 days. Returns the servers posted to. */
export async function sendWeeklySummaries({ db = null, getGuild = defaultGuild, post = null } = {}) {
    const pool = db || await defaultDb();
    const [rows] = await pool.execute(
        `SELECT guild_id, kind, COUNT(*) AS n FROM name_filter_reviews
          WHERE decided_by = ? AND decided_at > NOW() - INTERVAL 7 DAY GROUP BY guild_id, kind`, [CLOSED_BY]);
    const send = post || (async (guild, details) => {
        const { logFeatureEvent } = await import('../core/feature-log.js');
        return logFeatureEvent(() => guild, 'automod.reviewsClosed', () => details);
    });
    let posted = 0;
    for (const [guildId, s] of summarise(rows)) {
        const guild = getGuild(guildId);
        if (!guild) continue;
        const parts = Object.entries(s.byKind).map(([k, n]) => [KIND_LABEL[k] || k, n]);
        try {
            await send(guild, {
                title: '🗂️ Stale reviews closed this week',
                description: `${s.total} review${s.total === 1 ? '' : 's'} had no staff action for ${STALE_DAYS} days and ${s.total === 1 ? 'was' : 'were'} closed. Their cards say so and no longer have buttons. Closed reviews are listed on each protection's dashboard page (status Skipped).`,
                fields: [...parts, ['Closed', s.total]],
            });
            posted++;
        } catch (err) { logger.debug(`${LOG} summary for ${guildId} failed: ${err.message}`); }
    }
    if (posted) logger.info(`${LOG} weekly summary posted to ${posted} server(s)`, { category: 'moderation', servers: posted });
    return posted;
}

let tasks = [];
export function startStaleReviewCards() {
    if (tasks.length || process.env.STALE_REVIEWS === '0') return;
    const run = (fn, what) => () => fn().catch(err => logger.warn(`${LOG} ${what} failed: ${err.message}`, { category: 'moderation' }));
    tasks.push(cron.schedule('40 5 * * *', run(closeStaleReviews, 'daily close'), { name: 'stale-reviews', timezone: 'UTC' }));
    tasks.push(cron.schedule('30 9 * * 1', run(sendWeeklySummaries, 'weekly summary'), { name: 'stale-reviews-week', again: false, timezone: 'UTC' }));
}
export function stopStaleReviewCards() { for (const t of tasks) t.stop(); tasks = []; }
