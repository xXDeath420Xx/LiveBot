/*
 * "Also add the next streams to Discord events" (Twitch schedules page): the streams of a schedule as events in the server, in step with it.
 *
 *   twitch_schedule_sync_config.discord_events   the switch of one schedule. Off until staff turn it on; without migration 711 it is off
 *   twitch_schedule_events                       which event belongs to which planned stream. Only events in it are ever changed or cancelled
 *
 * Every stream that is still to come has one event. A new time or title changes it. It is cancelled when the streamer takes the stream out,
 * and when staff switch this off, pause the schedule or remove it. Left alone: an event that has begun, an event somebody made by hand (the
 * same stream does not get a second one), and one that staff deleted, which is not made again. What staff change in an event stays until
 * the streamer changes the same thing.
 *
 * core/twitch-schedule-manager.js calls syncEvents after every look at the schedule, and only when Twitch answered: no answer is not "nothing
 * planned". The bot process and the website can do so at the same moment; the key of the table lets only one of them make an event.
 */
import {
    GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel, GuildScheduledEventRecurrenceRuleFrequency, GuildScheduledEventStatus,
} from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { toPlain } from '../utils/channel-name-style.js';
import { mayChange, missingPermissions } from './bot-permissions.js';
import { logFeatureEvent } from './feature-log.js';

/** Discord's own limit: events that are planned or running, per server, whoever made them. */
export const OPEN_EVENTS_LIMIT = 100;
const FULL = 30038;                              // "Maximum number of guild scheduled events reached (100)"
const NOT_ALLOWED = new Set([50001, 50013]);
const GONE = new Set([10070, 180000]);           // Unknown Guild Scheduled Event; cannot update a finished event
const SOON_MS = 60_000;                          // Discord takes no event that starts in the past
const UNFINISHED_MS = 5 * 60_000;                // a row without an event for this long: the process stopped while making it
const SAME_TIME_MS = 15 * 60_000;                // an event by hand this close to a stream of the same streamer is that stream
const NO_END_MS = 2 * 3_600_000;                 // Discord wants an end; a day staff filled in may have none
const DAY_MS = 86_400_000;
const MARK = 'stream schedule. This event changes with it.';

const { Scheduled, Active, Canceled } = GuildScheduledEventStatus;
/** Before migration 711 there is neither the switch nor the table: the feature is off. */
const notThereYet = (e) => e?.code === 'ER_BAD_FIELD_ERROR' || e?.code === 'ER_NO_SUCH_TABLE';
const toMs = (v) => (v == null ? NaN : new Date(v).getTime());
const cut = (text, max) => { const c = [...String(text)]; return c.length > max ? `${c.slice(0, max - 1).join('')}…` : c.join(''); };

/** What the event of a planned stream shows. */
export function eventOf(segment, username) {
    const start = toMs(segment.start_time), end = toMs(segment.end_time), title = toPlain(segment.title || '').replace(/\s+/g, ' ').trim();
    return {
        name: cut(title ? `${username}: ${title}` : `${username} on Twitch`, 100),
        description: `${segment.category?.name ? `${cut(segment.category.name, 200)}\n\n` : ''}From ${username}'s ${MARK}`,
        location: `https://twitch.tv/${username}`,
        start, end: end > start ? end : start + NO_END_MS,
    };
}

/** An event this file made. Its coming and going is one line in the server log per change of the schedule, not one per event. */
export const isScheduleEvent = (event) => !!event?.creatorId && event.creatorId === event.client?.user?.id && !!event.description?.includes(MARK);

/** Does this event stand for a stream at that time? One that repeats every day or week does for every later stream at the same time of day. */
function covers(event, start) {
    const from = event.scheduledStartTimestamp, away = Math.abs(from - start);
    if (away <= SAME_TIME_MS) return true;
    const days = Math.round((start - from) / DAY_MS), rule = event.recurrenceRule;
    if (!rule || days < 1 || Math.abs(start - from - days * DAY_MS) > SAME_TIME_MS + 3_600_000) return false;   // an hour for summer time
    return rule.frequency === GuildScheduledEventRecurrenceRuleFrequency.Daily || (rule.frequency === GuildScheduledEventRecurrenceRuleFrequency.Weekly && days % 7 === 0);
}
const mentions = (event, username) => new RegExp(`(^|[^a-z0-9_])${username.replace(/\W/g, '')}([^a-z0-9_]|$)`, 'i')
    .test([event.name, event.description, event.entityMetadata?.location].filter(Boolean).join(' '));

// ── the switch ──────────────────────────────────────────────────────────────────────────────────

/** Staff turn it on or off for one schedule. False before the migration. */
export async function setDiscordEvents(syncId, guildId, on) {
    try {
        await pool.execute('UPDATE twitch_schedule_sync_config SET discord_events = ?, events_problem = NULL, events_waiting = 0 WHERE id = ? AND guild_id = ? AND discord_events <> ?',
            [on ? 1 : 0, syncId, String(guildId), on ? 1 : 0]);
        return true;
    } catch (e) {
        if (notThereYet(e)) return false;
        throw e;
    }
}

/** What the page says about each schedule of a server: Map<schedule id, coming events>. */
export async function eventCounts(guildId) {
    try {
        const [rows] = await pool.execute(
            'SELECT sync_id, COUNT(*) AS n FROM twitch_schedule_events WHERE guild_id = ? AND event_id IS NOT NULL AND removed = 0 AND starts_at > NOW() GROUP BY sync_id', [String(guildId)]);
        return new Map(rows.map((r) => [Number(r.sync_id), Number(r.n)]));
    } catch (e) {
        if (notThereYet(e)) return new Map();
        throw e;
    }
}

// ── one server after the other ──────────────────────────────────────────────────────────────────

const chains = new Map(); // guild id -> the last piece of work: one at a time, so the number of open events is right
function inTurn(guildId, work) {
    const next = (chains.get(guildId) || Promise.resolve()).then(work).catch((e) => {
        logger.warn(`[ScheduleEvents] ${guildId}: ${e.message}`, { category: 'twitch', guildId });
        return null;
    });
    chains.set(guildId, next);
    return next.finally(() => { if (chains.get(guildId) === next) chains.delete(guildId); });
}

const guildOf = async (client, id) => client?.guilds?.cache?.get(id) || await client?.guilds?.fetch?.(id).catch(() => null) || null;
async function rightsIn(guild) {
    const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
    return { create: !missingPermissions(me, null, ['CreateEvents']).length, change: !me || mayChange(me, 'Events', me.id) };   // not known: Discord decides
}

const forget = (row) => pool.execute('DELETE FROM twitch_schedule_events WHERE guild_id = ? AND streamer_id = ? AND segment_id = ?', [row.guild_id, row.streamer_id, row.segment_id]);
/** Cancelled now, or no longer there to cancel. */
async function cancel(guild, eventId) {
    try {
        await guild.scheduledEvents.edit(eventId, { status: Canceled, reason: 'No longer in the Twitch schedule' });
    } catch (e) {
        if (!GONE.has(e.code)) throw e;
    }
}

/**
 * Bring the events of one schedule in step with it.
 * @param {{ client, sync: { id, guild_id, streamer_id, username }, segments: object[], calledOff?: object[], listedUntil?: number }} job
 *   segments: every planned stream the schedule shows; calledOff: single dates the streamer cancelled; listedUntil: later streams are not known
 * @returns {Promise<{ made, changed, cancelled, waiting, problem }|null>} null when there was nothing to do or Discord did not answer
 */
export const syncEvents = (job) => inTurn(String(job.sync.guild_id), () => run(job));

async function run({ client, sync, segments, calledOff = [], listedUntil = Infinity }) {
    let row;
    try {
        [[row]] = await pool.execute('SELECT discord_events, is_enabled, events_problem, events_waiting FROM twitch_schedule_sync_config WHERE id = ?', [sync.id]);
    } catch (e) {
        if (notThereYet(e)) return null;
        throw e;
    }
    if (!Number(row?.discord_events) || !Number(row.is_enabled)) return null;
    const guildId = String(sync.guild_id), streamerId = Number(sync.streamer_id), guild = await guildOf(client, guildId);
    if (!guild) return null;
    const may = await rightsIn(guild), out = { made: 0, changed: 0, cancelled: 0, waiting: 0, problem: may.create ? null : 'permission' };
    const open = new Map([...(await guild.scheduledEvents.fetch()).values()].filter((e) => e.status === Scheduled || e.status === Active).map((e) => [e.id, e]));
    const [rows] = await pool.execute('SELECT * FROM twitch_schedule_events WHERE guild_id = ? AND streamer_id = ?', [guildId, streamerId]);

    const now = Date.now(), planned = new Map(segments.filter((s) => s.id && s.start_time).map((s) => [String(s.id), eventOf(s, sync.username)]));
    const off = new Set(calledOff.map((s) => String(s.id)));
    const done = new Set();          // streams that need no new event
    const otherTimes = [];           // streams another schedule of the same streamer made events for
    const known = new Set(rows.map((r) => r.event_id).filter(Boolean));

    for (const r of rows) {
        const key = r.segment_id, start = toMs(r.starts_at), p = planned.get(key);
        if (!r.event_id) {
            if (now - toMs(r.touched_at) < UNFINISHED_MS) { done.add(key); continue; }     // being made right now
            const ours = [...open.values()].find((e) => !known.has(e.id) && isScheduleEvent(e) && e.scheduledStartTimestamp === start && mentions(e, sync.username));
            if (!ours) { await forget(r); continue; }                                      // made below
            await keep({ ...r, event_id: ours.id }, p || eventOf({ start_time: r.starts_at }, sync.username));
            known.add(ours.id); done.add(key);
            continue;
        }
        if (Number(r.sync_id) !== Number(sync.id)) { done.add(key); otherTimes.push(start); continue; }
        const event = open.get(r.event_id), cancelledStream = !p && (off.has(key) || start < listedUntil || key.startsWith('custom:'));
        if (start <= now || event?.status === Active) { done.add(key); continue; }         // it has begun
        if (Number(r.removed) || !event) {
            if (cancelledStream) await forget(r);
            else if (!Number(r.removed)) await pool.execute('UPDATE twitch_schedule_events SET removed = 1 WHERE guild_id = ? AND streamer_id = ? AND segment_id = ?', [guildId, streamerId, key]);
            done.add(key);
            continue;
        }
        const was = JSON.parse(r.shown || '{}');
        if (p ? p.start <= now + SOON_MS && p.start !== was.start : cancelledStream) {      // taken out, or moved to a time that is over
            if (!may.change) continue;
            await cancel(guild, r.event_id);
            await forget(r);
            open.delete(r.event_id);
            out.cancelled++;
            if (p) done.add(key);
            continue;
        }
        done.add(key);
        if (!p || p.start <= now + SOON_MS || !may.change) continue;                       // further ahead than Twitch lists, or about to begin
        const change = {};
        for (const k of ['name', 'description']) if (p[k] !== was[k]) change[k] = p[k];
        if (p.location !== was.location) change.entityMetadata = { location: p.location };
        if (p.start !== was.start || p.end !== was.end) Object.assign(change, { scheduledStartTime: new Date(p.start), scheduledEndTime: new Date(p.end) });
        if (!Object.keys(change).length) continue;
        await guild.scheduledEvents.edit(r.event_id, { ...change, reason: 'Changed in the Twitch schedule' });
        await keep(r, p);
        out.changed++;
    }

    for (const [key, p] of [...planned].sort((a, b) => a[1].start - b[1].start)) {
        if (done.has(key) || p.start <= now + SOON_MS || otherTimes.some((t) => Math.abs(t - p.start) <= SAME_TIME_MS)) continue;
        if ([...open.values()].some((e) => !known.has(e.id) && covers(e, p.start) && mentions(e, sync.username))) continue;   // made by hand
        if (!may.create) break;
        if (out.problem === 'full' || open.size >= OPEN_EVENTS_LIMIT) { out.problem = 'full'; out.waiting++; continue; }
        const mine = { guild_id: guildId, streamer_id: streamerId, segment_id: key };
        const [reserved] = await pool.execute('INSERT IGNORE INTO twitch_schedule_events (guild_id, streamer_id, segment_id, sync_id, starts_at) VALUES (?, ?, ?, ?, ?)',
            [guildId, streamerId, key, sync.id, new Date(p.start)]);
        if (!reserved.affectedRows) continue;                                              // the other process is making it
        try {
            const event = await guild.scheduledEvents.create({
                name: p.name, description: p.description, scheduledStartTime: new Date(p.start), scheduledEndTime: new Date(p.end),
                privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly, entityType: GuildScheduledEventEntityType.External, entityMetadata: { location: p.location },
                reason: `Twitch schedule of ${sync.username}`,
            });
            await keep({ ...mine, event_id: event.id }, p);
            known.add(event.id);
            open.set(event.id, event);
            out.made++;
        } catch (e) {
            await forget(mine);
            if (e.code === FULL) { out.problem = 'full'; out.waiting++; continue; }
            if (NOT_ALLOWED.has(e.code)) { out.problem = 'permission'; break; }
            logger.warn(`[ScheduleEvents] Discord did not take an event for ${sync.username}: ${e.message}`, { category: 'twitch', guildId, code: e.code });
            if (!(e.status >= 400 && e.status < 500) || e.status === 429) break;           // Discord is busy or away: the rest at the next look
        }
    }

    if ((row.events_problem || null) !== out.problem || Number(row.events_waiting) !== out.waiting) {
        await pool.execute('UPDATE twitch_schedule_sync_config SET events_problem = ?, events_waiting = ? WHERE id = ?', [out.problem, out.waiting, sync.id]);
    }
    report(guild, sync.username, out);
    return out;
}

/** The row knows its event and what we wrote into it. */
const keep = (r, p) => pool.execute('UPDATE twitch_schedule_events SET event_id = ?, starts_at = ?, shown = ?, touched_at = NOW() WHERE guild_id = ? AND streamer_id = ? AND segment_id = ?',
    [r.event_id, new Date(p.start), JSON.stringify(p), r.guild_id, r.streamer_id, r.segment_id]);

function report(guild, username, { made, changed, cancelled }) {
    if (!made && !changed && !cancelled) return;
    logger.info(`[ScheduleEvents] ${username} in ${guild.id}: ${made} made, ${changed} changed, ${cancelled} cancelled`, { category: 'twitch', guildId: guild.id });
    void logFeatureEvent(() => guild, 'twitch-schedule.events', () => ({
        title: 'Discord Events from a Twitch Schedule',
        description: `The events of this server follow **${username || 'a streamer'}**'s Twitch schedule.`,
        fields: [['Added', made || null], ['Changed', changed || null], ['Cancelled', cancelled || null]],
    }));
}

/**
 * Cancel the coming events of schedules that no longer keep them: switched off, paused or removed. Every five minutes for the servers of this
 * bot, and at once for the server whose settings were just saved.
 */
export async function cancelLeftovers(client, { guildId = null } = {}) {
    let rows;
    try {
        await pool.execute('DELETE FROM twitch_schedule_events WHERE starts_at < NOW() - INTERVAL 1 DAY');
        [rows] = await pool.execute(
            `SELECT e.guild_id, e.streamer_id, e.segment_id, e.event_id, e.starts_at, e.removed, s.username FROM twitch_schedule_events e
               LEFT JOIN twitch_schedule_sync_config c ON c.id = e.sync_id AND c.is_enabled = 1 AND c.discord_events = 1 LEFT JOIN streamers s ON s.streamer_id = e.streamer_id
              WHERE c.id IS NULL${guildId ? ' AND e.guild_id = ?' : ''}`, guildId ? [String(guildId)] : []);
    } catch (e) {
        if (notThereYet(e)) return 0;
        throw e;
    }
    let cancelled = 0;
    for (const id of new Set(rows.map((r) => r.guild_id))) {
        const guild = client?.guilds?.cache?.get(id), serves = global.botManager?.getClientForGuild?.(id);
        if (!guild || (serves && serves !== client)) continue;                             // another bot's server, or no bot of ours is there any more
        await inTurn(id, async () => {
            if (!(await rightsIn(guild)).change) return;                                   // when it has the permission again
            const open = await guild.scheduledEvents.fetch(), counts = new Map();
            for (const r of rows.filter((x) => x.guild_id === id)) {
                const coming = r.event_id && !Number(r.removed) && toMs(r.starts_at) > Date.now() && open.get(r.event_id)?.status === Scheduled;
                if (coming) { await cancel(guild, r.event_id); counts.set(r.username, (counts.get(r.username) || 0) + 1); cancelled++; }
                await forget(r);
            }
            for (const [username, n] of counts) report(guild, username, { made: 0, changed: 0, cancelled: n });
        });
    }
    return cancelled;
}

/** Tests: everything started so far is done. */
export const settled = () => Promise.all([...chains.values()]);

export default { syncEvents, cancelLeftovers, setDiscordEvents, eventCounts, eventOf, isScheduleEvent, settled };
