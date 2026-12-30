/*
 * An X account that nobody can read any more: renamed, deleted, suspended or private.
 *
 * One failed check says nothing (the free reader answers "not found" for real accounts in runs, utils/platforms/twitter-api.js), and
 * a day in which no account could be read says nothing about one of them. So the day is counted from the first failed check at
 * which another account could be read (twitter_feeds.failing_since, migration 791). A good check ends it, and so does an hour in
 * which nobody can be read. It is kept with the feed: a restart does not lose it, and a feed that is added again starts anew.
 *
 * After such a day
 *   - each server that follows the account reads so once in its log (tellServers); the feed's row on the page and the overview say
 *     all the time that it cannot be read (core/feed-problems.js),
 *   - it is asked every four hours instead of every five minutes (core/feeds/x-poller.js). The first check that works ends all this.
 * Before migration 791 none of it happens.
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { logFeatureEvent } from '../feature-log.js';
import { MIN_FAILS, snapshot } from './feed-health.js';

export const GONE_AFTER_MS = 86_400_000;
export const ASK_GONE_EVERY_MS = 4 * 3600_000;
const OTHERS_READ_MS = 3600_000;
/** An account nobody has asked for that long is not followed any more, though feed-health.js still remembers it. A gone one is asked more often. */
const STILL_ASKED_MS = 5 * 3600_000;

/** Can the accounts next to this one be read? true, false, or null when that is not known: after a start, or without others. */
export function othersReadable(user, now = Date.now(), sources = snapshot()) {
    const others = sources.filter((s) => s.platform === 'twitter' && s.key !== `twitter:${user}`
        && now - Math.max(s.lastOk ?? 0, s.lastFail ?? 0) < STILL_ASKED_MS);
    if (others.some((s) => s.lastOk != null && now - s.lastOk < OTHERS_READ_MS)) return true;
    return others.length && others.every((s) => s.fails >= MIN_FAILS) ? false : null;
}

/** Since when these feeds of one account have been failing alone, in ms, or null while it is not a whole day. */
export function goneSince(feeds, now = Date.now()) {
    const since = Math.min(...feeds.map((f) => (f.failing_since ? new Date(f.failing_since).getTime() : Infinity)));
    return now - since >= GONE_AFTER_MS ? since : null;
}

/** Write down what one check of an account means for its feeds; the rows are brought up to date too. */
export async function noteCheck(user, feeds, ok, { db = pool, now = Date.now() } = {}) {
    const known = feeds.filter((f) => f.failing_since !== undefined);
    const others = ok ? null : othersReadable(user, now);
    const since = ok || others === false ? null : others ? new Date(now) : undefined;   // undefined: not known, so nothing changes
    const change = since === undefined ? [] : known.filter((f) => (since ? !f.failing_since : f.failing_since));
    if (!change.length) return;
    try {
        await db.execute(`UPDATE twitter_feeds SET failing_since = ? WHERE id IN (${change.map(() => '?').join(', ')})`, [since, ...change.map((f) => f.id)]);
        for (const f of change) f.failing_since = since;
    } catch (err) {
        logger.warn(`[TwitterFeed] could not note the check of @${user}: ${err.message}`);
    }
}

const goneEntry = (user, feed, since) => ({
    title: 'X account cannot be read',
    description: `No posts of @${user} have been readable for a day. The account may be renamed, private, suspended or deleted. Check the name on the Social feeds page, and add the new name or remove the feed.`,
    fields: [['Account', `@${user}`], ['Posts to', `<#${feed.channel_id}>`], ['Since', `<t:${Math.floor(since / 1000)}:f>`]],
    footer: 'The bot looks again every few hours and goes on by itself when the account can be read.',
});
const inLog = (guild, entry) => logFeatureEvent(() => guild, 'system.feedGone', () => entry);

/** Say it once in the log of each server. `served`: [feed row, client]. */
export async function tellServers(user, served, { db = pool, log = inLog, now = Date.now() } = {}) {
    for (const [feed, client] of served) {
        const guild = client?.guilds?.cache?.get(feed.guild_id);
        const since = goneSince([feed], now);
        if (!guild || !since) continue;
        if (feed.gone_told_at && new Date(feed.gone_told_at).getTime() > since) continue;   // told since it was last read
        try {
            // First written down, then said: two checks at once must not say it twice.
            const [r] = await db.execute('UPDATE twitter_feeds SET gone_told_at = ? WHERE id = ? AND (gone_told_at IS NULL OR gone_told_at <= ?)', [new Date(now), feed.id, new Date(since)]);
            if (!r?.affectedRows) continue;
            void log(guild, goneEntry(user, feed, since));
            logger.info(`[TwitterFeed] @${user} is gone: ${feed.guild_id} was told`);
        } catch (err) {
            logger.warn(`[TwitterFeed] could not tell ${feed.guild_id} that @${user} is gone: ${err.message}`);
        }
    }
}

export default { goneSince, noteCheck, othersReadable, tellServers, GONE_AFTER_MS, ASK_GONE_EVERY_MS };
