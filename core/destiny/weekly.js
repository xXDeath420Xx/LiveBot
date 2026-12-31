/*
 * The weekly reset of Destiny 2: what Bungie's public milestones say, as a post in a channel after each reset, and as /destiny weekly.
 *
 * Only what the milestones have: their names, the activities they name, and until when. What a vendor sells is not in them. Bungie has a
 * public address for vendors too, but marks it as a preview that leaves out whatever differs between characters, so it is not used.
 *
 * The week begins on the reset day, Tuesday, when the milestones say so: most of them share one start and one end, seven days apart. After a
 * reset Bungie can go on naming the old week for a while: then there is no week yet, and the next look asks again. Only when Bungie gives no
 * dates for hours is it Tuesday 17:00 UTC. What is over or has not begun is not in the list, whatever the answer says.
 * A server gets one post for a week (destiny_settings.last_week, taken before it is sent), and none for the week it switched the post on in.
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { askBungie, remember } from './bungie.js';
import { neededNames } from './definitions.js';
import { weeklyMessage } from './messages.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TUESDAY = 2;
const NO_DATES = 6 * HOUR;   // so long after a reset without a week in the answer, Bungie is not going to name one
const LATEST = 2 * DAY;   // a post that could not go out for longer than this is not sent any more

/** The Tuesday 17:00 UTC before `now`. */
export function lastTuesday(now) {
    const d = new Date(now);
    d.setUTCHours(17, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - TUESDAY + 7) % 7));
    return d.getTime() > now ? d.getTime() - 7 * DAY : d.getTime();
}

/** The week `now` is in: { from, to, key }, or null while Bungie has not named it. */
export function weekOf(milestones, now = Date.now()) {
    const votes = new Map();
    for (const m of Object.values(milestones || {})) {
        const from = Date.parse(m?.startDate || ''), to = Date.parse(m?.endDate || '');
        if (!(from <= now && now < to) || new Date(from).getUTCDay() !== TUESDAY || Math.abs(to - from - 7 * DAY) > 6 * HOUR) continue;
        votes.set(from, { from, to, n: (votes.get(from)?.n || 0) + 1 });
    }
    const [best] = [...votes.values()].sort((a, b) => b.n - a.n || b.from - a.from);
    if (!best && now - lastTuesday(now) < NO_DATES) return null;
    const from = best?.from ?? lastTuesday(now);
    return { from, to: best?.to ?? from + 7 * DAY, key: new Date(from).toISOString().slice(0, 10) };
}

/** What is on, in Bungie's order: [{ name, about, activities, until }]. Left out: what is over, what has not begun, and what has no name. */
export function whatIsOn(milestones, known, now = Date.now()) {
    const out = new Map();
    for (const m of Object.values(milestones || {}).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
        const [name, about] = known.milestones[m.milestoneHash] || [];
        if (!name || Date.parse(m.endDate || '') <= now || Date.parse(m.startDate || '') > now) continue;
        const row = out.get(name) || { name, about: about || null, activities: [], until: Date.parse(m.endDate || '') || null };
        for (const a of m.activities || []) {
            const called = known.raids[a.activityHash] || known.dungeons[a.activityHash] || known.activities[a.activityHash];
            if (called && called !== name && !row.activities.includes(called)) row.activities.push(called);
        }
        out.set(name, row);
    }
    return [...out.values()];
}

/** { week, on } of now. Throws a BungieError. */
export const thisWeek = ({ maxWait } = {}) => remember('weekly', 5 * 60_000, async () => {
    const known = await neededNames();
    const milestones = await askBungie('/Destiny2/Milestones/', { maxWait });
    return { week: weekOf(milestones), on: whatIsOn(milestones, known) };
});

/** Take a week for a server. False when it was taken before. */
async function take(guildId, key) {
    const [r] = await pool.execute('UPDATE destiny_settings SET last_week = ? WHERE guild_id = ? AND (last_week IS NULL OR last_week <> ?)', [key, guildId, key]);
    return r.affectedRows > 0;
}

/**
 * The post of this week for one server, if it is due. `send(channelId, message)` resolves with a sentence when the channel cannot be used and
 * throws when Discord did not take it. Says what happened.
 */
export async function postWeekIfDue(row, { week, on }, send, { now = Date.now() } = {}) {
    if (!week) return 'no week yet';
    if (!row.last_week) { await take(row.guild_id, week.key); return 'first'; }
    if (row.last_week >= week.key) return 'done';
    if (now - week.from > LATEST) { await take(row.guild_id, week.key); return 'too late'; }
    if (!on.length) return 'nothing';
    if (!await take(row.guild_id, week.key)) return 'done';
    const giveBack = () => pool.execute('UPDATE destiny_settings SET last_week = ? WHERE guild_id = ?', [row.last_week, row.guild_id]);
    try {
        const problem = await send(row.weekly_channel_id, weeklyMessage(row.guild_id, { week, on }));
        if (!problem) return 'posted';
        await giveBack();
        return 'no channel';
    } catch (err) {
        logger.warn(`[Destiny] ${row.guild_id}: the weekly post was not sent, trying again: ${err.message}`);
        await giveBack();
        return 'not sent';
    }
}
