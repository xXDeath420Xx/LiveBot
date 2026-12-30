/*
 * "Tell me next time": a button under go-live posts. A member who presses it is mentioned when that streamer goes live again in this
 * server; pressing it again takes it back. The mentions stand in the ping message that goes out with the post (utils/announcer.js), next to
 * the role a server mentions there. Nobody ever gets a direct message.
 *
 *   guilds.go_live_tell_me   the server's switch (Live alert style page). Off until staff turn it on; without migration 710 it is off.
 *   go_live_pings            the choices: server, streamer, member
 *
 * Mentioned are only people who chose it, are in the server and can see the channel. The bot does not know all members by heart (a
 * server's own bot keeps 200), so Discord is asked for exactly these.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { ON_LIST_SQL } from './streamer-departure.js';

export const TELL_ME_PREFIX = 'golive_tell:';
export const TELL_ME_LABEL = 'Tell me next time';
/** The list of a member's own choices, with a button to take each one back. */
export const CHOICES_URL = `${(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '')}/settings#go-live-mentions`;
const PLATFORMS = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', tiktok: 'TikTok' };
export const platformName = (p) => PLATFORMS[p] || String(p || '');

/** Before migration 710 there is neither the switch nor the table: the feature is off. */
const notThereYet = (e) => e?.code === 'ER_BAD_FIELD_ERROR' || e?.code === 'ER_NO_SUCH_TABLE';

// ── the server's switch ─────────────────────────────────────────────────────────────────────────

const TTL_MS = 60_000;
const switches = new Map(); // guildId -> { on, at }

/** Is the button on in this server? null when the database does not have the switch yet. */
export async function tellMeSwitch(guildId) {
    const hit = switches.get(String(guildId));
    if (hit && Date.now() - hit.at < TTL_MS) return hit.on;
    let on = false;
    try {
        const [rows] = await pool.execute('SELECT go_live_tell_me FROM guilds WHERE guild_id = ?', [String(guildId)]);
        on = Number(rows[0]?.go_live_tell_me) === 1;
    } catch (e) {
        if (!notThereYet(e)) { logger.warn(`[TellMe] The switch of ${guildId} could not be read: ${e.message}`, { category: 'streams', guildId }); return false; }
        on = null;
    }
    if (switches.size > 2000) switches.clear();
    switches.set(String(guildId), { on, at: Date.now() });
    return on;
}

const forgetSwitchHere = (guildId) => { switches.delete(String(guildId)); };
/** Tests: every made-up server starts anew. */
export const _resetForTest = () => { switches.clear(); told.clear(); };
const FORGET = 'core/go-live-pings.js#forgetSwitch';
registerInvalidator(FORGET, forgetSwitchHere);

/** Staff turn the button on or off. The choices stay when it is off, so nobody has to choose again. */
export async function setTellMeSwitch(guildId, on) {
    await pool.execute('INSERT INTO guilds (guild_id, go_live_tell_me) VALUES (?, ?) ON DUPLICATE KEY UPDATE go_live_tell_me = VALUES(go_live_tell_me)', [String(guildId), on ? 1 : 0]);
    forgetSwitchHere(guildId);
    publishInvalidate(FORGET, [String(guildId)]);
}

// ── the button and the choices ──────────────────────────────────────────────────────────────────

export const tellMeRow = (streamerId) => new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${TELL_ME_PREFIX}${streamerId}`).setLabel(TELL_ME_LABEL).setStyle(ButtonStyle.Secondary));

/**
 * A member presses the button: chosen, or taken back when it was chosen before.
 * @returns {Promise<{ chosen: boolean, name: string } | { problem: 'off'|'not-followed', name?: string }>}
 */
export async function toggleTellMe({ guildId, streamerId, userId }) {
    const key = [String(guildId), Number(streamerId) || 0, String(userId)];
    const [[streamer]] = await pool.execute('SELECT username, platform FROM streamers WHERE streamer_id = ?', [key[1]]);
    const name = streamer?.username || 'this streamer';
    const [gone] = await pool.execute('DELETE FROM go_live_pings WHERE guild_id = ? AND streamer_id = ? AND user_id = ?', key);
    if (gone.affectedRows) return { chosen: false, name };
    if (!(await tellMeSwitch(guildId))) return { problem: 'off' };
    const [followed] = await pool.execute(`SELECT 1 FROM subscriptions sub WHERE sub.guild_id = ? AND sub.streamer_id = ? AND ${ON_LIST_SQL} LIMIT 1`, [key[0], key[1]]);
    if (!followed.length) return { problem: 'not-followed', name };
    await pool.execute('INSERT IGNORE INTO go_live_pings (guild_id, streamer_id, user_id) VALUES (?, ?, ?)', key);
    return { chosen: true, name };
}

/** Everything one member chose, for their settings page and /privacy: by server, then by streamer. */
export async function choicesOf(userId) {
    try {
        const [rows] = await pool.execute(
            `SELECT c.guild_id, c.streamer_id, s.username, s.platform, g.guild_name, g.go_live_tell_me
               FROM go_live_pings c JOIN streamers s ON s.streamer_id = c.streamer_id LEFT JOIN guilds g ON g.guild_id = c.guild_id
              WHERE c.user_id = ? ORDER BY g.guild_name, s.username`, [String(userId)]);
        return rows.map((r) => ({
            guildId: String(r.guild_id), guildName: r.guild_name || 'A server', streamerId: String(r.streamer_id), name: r.username,
            platform: platformName(r.platform), on: Number(r.go_live_tell_me) === 1,
        }));
    } catch (e) {
        if (notThereYet(e)) return [];
        throw e;
    }
}

/** A member takes one choice back on their settings page, or leaves a server (no streamer: all of that server). Returns how many went. */
export async function forgetTellMe({ userId, guildId, streamerId = null }) {
    try {
        const [r] = streamerId === null
            ? await pool.execute('DELETE FROM go_live_pings WHERE guild_id = ? AND user_id = ?', [String(guildId), String(userId)])
            : await pool.execute('DELETE FROM go_live_pings WHERE guild_id = ? AND streamer_id = ? AND user_id = ?', [String(guildId), Number(streamerId) || 0, String(userId)]);
        return r.affectedRows;
    } catch (e) {
        if (notThereYet(e)) return 0;
        throw e;
    }
}

/** Choices for streamers a server no longer has, not even under "Recently removed" (daily, jobs/streamer-departure-sweeper.js). */
export async function forgetUnfollowed({ db = pool } = {}) {
    try {
        const [r] = await db.execute(
            'DELETE c FROM go_live_pings c LEFT JOIN subscriptions s ON s.guild_id = c.guild_id AND s.streamer_id = c.streamer_id WHERE s.subscription_id IS NULL');
        return r.affectedRows;
    } catch (e) {
        if (notThereYet(e)) return 0;
        throw e;
    }
}

/** How much a server uses it, for the staff page: numbers only. */
export async function tellMeUse(guildId) {
    const [[n]] = await pool.execute('SELECT COUNT(DISTINCT user_id) AS members, COUNT(DISTINCT streamer_id) AS streamers FROM go_live_pings WHERE guild_id = ?', [String(guildId)]);
    return { members: Number(n?.members) || 0, streamers: Number(n?.streamers) || 0 };
}

// ── who is mentioned ────────────────────────────────────────────────────────────────────────────

const AT_ONCE = 100;           // ids per question to Discord, and names one message may mention
const MAX_LENGTH = 2000;       // characters of one message
const WAIT_MS = 8000;          // a go-live post does not wait longer for the names

// Who was told about which stream already: one mention per person and stream, in however many channels a server posts it, and also when
// a post is made anew because somebody deleted it.
const told = new Map();        // `${guildId}:${streamerId}` -> { start, at, ids: Set }
const SAME_STREAM_MS = 3_600_000;   // for a platform that does not say when the stream began

function toldAbout(guildId, streamerId, startedAt) {
    const key = `${guildId}:${streamerId}`, start = startedAt ? new Date(startedAt).getTime() : null;
    let t = told.get(key);
    if (!t || (start ? t.start !== start : Date.now() - t.at > SAME_STREAM_MS)) {
        told.delete(key);
        told.set(key, t = { start, at: Date.now(), ids: new Set() });
        if (told.size > 5000) told.delete(told.keys().next().value);
    }
    return t.ids;
}

/** Their message could not be sent: they may be told in the next channel. */
export function notTold({ guildId, streamerId, people }) {
    for (const id of people) told.get(`${guildId}:${streamerId}`)?.ids.delete(id);
}

/**
 * The people to mention for this streamer in this channel: chose it, still in the server, can see the channel, not told yet about this
 * stream. Somebody who left while the bot was away is forgotten here.
 */
export async function peopleToTell({ channel, streamerId, startedAt = null }) {
    const guild = channel?.guild;
    if (!guild || !streamerId) return [];
    try {
        const [rows] = await pool.execute('SELECT user_id FROM go_live_pings WHERE guild_id = ? AND streamer_id = ? ORDER BY created_at, user_id', [guild.id, Number(streamerId)]);
        const ids = rows.map((r) => String(r.user_id)), here = new Map(), left = [];
        for (let i = 0; i < ids.length; i += AT_ONCE) {
            const part = ids.slice(i, i + AT_ONCE);
            const found = await guild.members.fetch({ user: part, time: WAIT_MS }).catch((e) => {
                logger.warn(`[TellMe] Discord did not say who of ${part.length} people is in ${guild.id}: ${e.message}. Only those the bot knows are mentioned`, { category: 'streams', guildId: guild.id });
                return null;
            });
            for (const id of part) {
                const member = (found || guild.members.cache).get(id);
                if (member) here.set(id, member); else if (found) left.push(id);
            }
        }
        for (const userId of left) await forgetTellMe({ userId, guildId: guild.id }).catch(() => {});
        const already = toldAbout(guild.id, streamerId, startedAt);
        const people = ids.filter((id) => here.has(id) && !already.has(id) && channel.permissionsFor(here.get(id))?.has(PermissionFlagsBits.ViewChannel));
        for (const id of people) already.add(id);
        return people;
    } catch (e) {
        if (!notThereYet(e)) logger.warn(`[TellMe] Who wants to be told in ${guild.id} could not be read: ${e.message}`, { category: 'streams', guildId: guild.id });
        return [];
    }
}

/**
 * The ping messages for one go-live post: the server's own mention (a role, @everyone or nothing) first, then the people. As many messages
 * as it takes: one holds 100 names and 2000 characters. Each says exactly whom it may notify.
 * @param {{ mention?: string|null, people?: string[] }} who
 */
export function pingMessages({ mention = null, people = [] } = {}) {
    const out = [];
    const start = (text) => {
        const role = text?.match(/^<@&(\d{17,20})>$/)?.[1];
        const m = { content: text || '', allowedMentions: { parse: text === '@everyone' ? ['everyone'] : [], roles: role ? [role] : [], users: [] } };
        out.push(m);
        return m;
    };
    let now = mention ? start(mention) : null;
    for (const id of new Set(people)) {
        const name = `<@${id}>`;
        if (!now || now.allowedMentions.users.length >= AT_ONCE || now.content.length + 1 + name.length > MAX_LENGTH) now = start(null);
        now.content += now.content ? ` ${name}` : name;
        now.allowedMentions.users.push(id);
    }
    return out;
}

export default { tellMeSwitch, setTellMeSwitch, tellMeRow, toggleTellMe, choicesOf, forgetTellMe, forgetUnfollowed, tellMeUse, peopleToTell, notTold, pingMessages };
