/*
 * Roles for as long as somebody is in a voice channel (29 December 2026). A server chooses a role and where it counts: in every voice
 * channel, or only in some voice channels and categories. The bot gives the role to whoever is there, and takes it back when they are not.
 *
 *   voice_roles         one row per server and role. places NULL = every voice channel, else the ids of channels and categories
 *   voice_role_grants   who has such a role from the bot right now. Only those are taken back: a role somebody already had stays theirs
 *
 * What counts is where somebody is when the bot looks, not what it was told in between. So a quick in and out does nothing, and the same
 * look at everybody puts right what happened during a restart, and what a changed setting means for the people in voice now:
 *
 *   noteVoiceMove(oldState, newState)   events/voiceStateUpdate.js: this member, a moment later. Never throws, never waits
 *   startVoiceRoles(client, { skip })   events/ready.js, every bot: all of its servers now and every 5 minutes
 *   voiceRolesChanged(guildId)          after a save (Utilities page): the bot that serves the server looks at once
 *
 * The AFK channel only counts when it is chosen itself. Bots never get a role. Tested in tests/voice-roles.test.js.
 */
import { ChannelType } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { publishInvalidate, registerInvalidator } from './cache-bus.js';
import { channelName } from './hidden-channels.js';
import { isQuarantined } from './quarantine.js';
import { cannotGive, refuseReward } from './reward-roles.js';
import { quietRoleChange } from './quiet-role-changes.js';
import { forgetRole } from './sticky-roles-manager.js';
import { isBotState } from './voice-people.js';

const SWEEP_MS = 5 * 60_000;
const RULES_MS = 5 * 60_000;
const SETTLE_MS = 1000;      // long enough for join-to-create: in the creator channel for a moment, then moved to the room
const SAY_AGAIN_MS = 60 * 60_000;
const PLACES = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildCategory]);
// Whoever can join the channel gets the role, so never one that runs the server.
const SAFE = { noStaff: true };
// Discord's answers
const NOT_HERE = new Set([10007, 10013]);   // Unknown Member, Unknown User: they left the server
const NO_ROLE = 10011;                      // Unknown Role

// ── what a server chose ───────────────────────────────────────────────────────

/** Rows, or none as long as migration 702 has not run. */
async function rowsOf(sql, params = []) {
    try {
        return (await pool.execute(sql, params))[0];
    } catch (err) {
        if (err?.code === 'ER_NO_SUCH_TABLE') return [];
        throw err;
    }
}

const ruleFromRow = (row) => ({ roleId: String(row.role_id), places: row.places === null ? null : String(row.places).split(',').filter(Boolean) });

const ruleCache = new Map();   // guildId -> { rules, until }
let changes = 0;               // how often one was forgotten: what was read before a change is not kept after it
async function rulesOf(guildId) {
    const hit = ruleCache.get(guildId);
    if (hit && hit.until > Date.now()) return hit.rules;
    const before = changes;
    const rules = (await rowsOf('SELECT role_id, places FROM voice_roles WHERE guild_id = ?', [guildId])).map(ruleFromRow);
    if (before === changes) ruleCache.set(guildId, { rules, until: Date.now() + RULES_MS });
    return rules;
}

/** The roles that go with this voice channel. */
export function rolesFor(rules, guild, channelId) {
    const category = guild.channels.cache.get(channelId)?.parentId;
    return rules.filter(({ places }) => places?.includes(channelId)
        || (channelId !== guild.afkChannelId && (places === null || places.includes(category)))).map((r) => r.roleId);
}

/** For the page: { roleId, places, now: how many have it from the bot, problem: why the bot cannot give it, or null }. */
export async function listVoiceRoles(guildId, guild = null) {
    const [rows] = await pool.execute(
        `SELECT r.role_id, r.places, (SELECT COUNT(*) FROM voice_role_grants g WHERE g.guild_id = r.guild_id AND g.role_id = r.role_id) AS now_n
           FROM voice_roles r WHERE r.guild_id = ? ORDER BY r.created_at, r.role_id`, [String(guildId)]);
    return rows.map((row) => ({
        ...ruleFromRow(row), now: Number(row.now_n) || 0,
        problem: guild ? cannotGive(guild.roles.cache.get(String(row.role_id)), SAFE) : null,
    }));
}

/** The page's form as { rule }, or { error }: a sentence for the page. */
export function voiceRoleFromForm(body, guild) {
    const roleId = String(body?.role_id ?? '').trim();
    if (roleId === guild.id || !guild.roles.cache.has(roleId)) return { error: 'Choose a role of this server.' };
    if (body.scope === 'all') return { rule: { roleId, places: null } };
    const places = [...new Set([body.place_ids].flat().map((id) => String(id ?? '')))].filter((id) => PLACES.has(guild.channels.cache.get(id)?.type));
    if (!places.length) return { error: 'Choose at least one voice channel or category, or pick Every voice channel.' };
    return { rule: { roleId, places } };
}

/** null, or why this person cannot set it: it has to be a role they could give by hand (core/reward-roles.js). */
export async function saveVoiceRole(guild, userId, { roleId, places }) {
    const no = await refuseReward(guild, userId, roleId, SAFE);
    if (no) return no;
    await pool.execute(
        'INSERT INTO voice_roles (guild_id, role_id, places) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE places = VALUES(places)',
        [guild.id, roleId, places === null ? null : places.join(',')]);
    voiceRolesChanged(guild.id);
    return null;
}

export async function removeVoiceRole(guildId, roleId) {
    await pool.execute('DELETE FROM voice_roles WHERE guild_id = ? AND role_id = ?', [String(guildId), String(roleId ?? '')]);
    voiceRolesChanged(String(guildId));
}

// ── giving and taking back ────────────────────────────────────────────────────

const grantsOf = async (guildId, userId) => (await rowsOf('SELECT role_id FROM voice_role_grants WHERE guild_id = ? AND user_id = ?', [guildId, userId])).map((r) => String(r.role_id));
const forgetGrant = (guildId, userId, roleId) => pool.execute('DELETE FROM voice_role_grants WHERE guild_id = ? AND user_id = ? AND role_id = ?', [guildId, userId, roleId]);

/** The roles a member has only because they are in voice: nobody should write them down as theirs (quarantine). */
export const rolesFromVoice = async (guildId, userId) => new Set(await grantsOf(guildId, userId));

const said = new Map();   // `${guildId}:${roleId}` -> ms
function sayOnce(guild, roleId, why) {
    const key = `${guild.id}:${roleId}`;
    if (Date.now() - (said.get(key) ?? 0) < SAY_AGAIN_MS) return;
    said.set(key, Date.now());
    logger.warn(`[VoiceRoles] ${why}`, { guildId: guild.id, roleId });
}

async function give(guild, userId, roleId, channel) {
    const role = guild.roles.cache.get(roleId);
    const no = cannotGive(role, SAFE);
    if (no) { sayOnce(guild, roleId, no); return false; }
    // Written down first. The bot may stop between the two, and a role nobody wrote down would never be taken back.
    await pool.execute('INSERT IGNORE INTO voice_role_grants (guild_id, user_id, role_id) VALUES (?, ?, ?)', [guild.id, userId, roleId]);
    quietRoleChange(guild.id, userId, roleId);
    try {
        await guild.members.addRole({ user: userId, role, reason: `In a voice channel${channel ? ` (${channelName(channel)})` : ''}: Voice channel roles on the Utilities page` });
        return true;
    } catch (err) {
        // Discord said no: they do not have it. After anything else (no answer) they might, so the record stays.
        if (Number(err?.code) >= 10_000) await forgetGrant(guild.id, userId, roleId);
        sayOnce(guild, roleId, `Could not give "${role.name}": ${err.message}`);
        return false;
    }
}

async function takeBack(guild, userId, roleId) {
    const role = guild.roles.cache.get(roleId);
    let taken = false;
    if (role) {
        // The record stays, and the next look tries again.
        if (!role.editable) { sayOnce(guild, roleId, `Cannot take "${role.name}" back: it is above the bot's own role, or the bot has no Manage Roles`); return false; }
        quietRoleChange(guild.id, userId, roleId);
        try {
            await guild.members.removeRole({ user: userId, role, reason: 'No longer in the voice channel: Voice channel roles on the Utilities page' });
            taken = true;
        } catch (err) {
            const code = Number(err?.code);
            if (!NOT_HERE.has(code) && code !== NO_ROLE) { sayOnce(guild, roleId, `Could not take "${role.name}" back: ${err.message}`); return false; }
            // Sticky roles saved what they had when they left. This one does not come back with them.
            if (NOT_HERE.has(code)) await forgetRole(guild.id, userId, roleId);
        }
    }
    await forgetGrant(guild.id, userId, roleId);
    return taken;
}

/** One member: what they should have where they are now, against what the bot gave them. Returns the number of role changes. */
async function putRight(guild, userId) {
    const [rules, given] = [await rulesOf(guild.id), await grantsOf(guild.id, userId)];
    if (!guild.available) return 0;   // an outage: nobody is known to be anywhere
    const state = guild.voiceStates.cache.get(userId);
    const due = state?.channelId && !isBotState(state) ? rolesFor(rules, guild, state.channelId) : [];
    let changes = 0;
    for (const roleId of given) if (!due.includes(roleId) && await takeBack(guild, userId, roleId)) changes++;
    const missing = due.filter((id) => !given.includes(id));
    if (!missing.length || await isQuarantined(guild.id, userId)) return changes;
    const cached = guild.members.cache.get(userId);
    const member = cached && !cached.partial ? cached : await guild.members.fetch(userId);
    for (const roleId of missing) if (!member.roles.cache.has(roleId) && await give(guild, userId, roleId, state.channel)) changes++;
    return changes;
}

const looking = new Map();   // `${guildId}:${userId}` -> { again, done }
/** One look at a time per member. Whoever asks meanwhile gets another look afterwards, which sees the newest state. */
function look(guild, userId, waitMs = 0) {
    const key = `${guild.id}:${userId}`;
    const busy = looking.get(key);
    if (busy) { busy.again = true; return busy.done; }
    const job = { again: false };
    looking.set(key, job);
    job.done = (async () => {
        let changes = 0;
        try {
            if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
            do { job.again = false; changes += await putRight(guild, userId); } while (job.again);
        } catch (err) {
            if (!NOT_HERE.has(Number(err?.code))) logger.warn(`[VoiceRoles] ${err.message}`, { guildId: guild.id, userId });
        } finally {
            looking.delete(key);
        }
        return changes;
    })();
    return job.done;
}

/** Somebody joined, left or changed the voice channel. The promise is for tests. */
export function noteVoiceMove(oldState, newState, { settleMs = SETTLE_MS } = {}) {
    if (oldState.channelId === newState.channelId || !newState.guild || isBotState(newState)) return null;
    const hit = ruleCache.get(newState.guild.id);
    // No such roles here. What was given before they were removed is taken back by the sweep.
    if (hit && hit.until > Date.now() && !hit.rules.length) return null;
    return look(newState.guild, newState.id, settleMs);
}

/** Everybody in a server: whoever has such a role from the bot, and whoever is in voice. Returns the number of role changes. */
export async function sweepVoiceRoles(guild) {
    const rules = await rulesOf(guild.id);
    const given = (await rowsOf('SELECT user_id, role_id FROM voice_role_grants WHERE guild_id = ?', [guild.id])).map((g) => `${g.user_id} ${g.role_id}`);
    if (!guild.available || !(rules.length || given.length)) return 0;
    const due = [...guild.voiceStates.cache.values()].filter((s) => s.channelId && !isBotState(s))
        .flatMap((s) => rolesFor(rules, guild, s.channelId).map((roleId) => `${s.id} ${roleId}`));
    const [has, should] = [new Set(given), new Set(due)];
    const differs = [...given.filter((k) => !should.has(k)), ...due.filter((k) => !has.has(k))];
    let changes = 0;
    for (const userId of new Set(differs.map((k) => k.split(' ')[0]))) changes += await look(guild, userId);
    if (changes) logger.info(`[VoiceRoles] ${changes} role change(s) after a look at everybody`, { guildId: guild.id });
    return changes;
}

// ── every bot of this process ─────────────────────────────────────────────────

const bots = new Map();   // client -> skip(guildId): another bot serves that server
let timer = null;
let sweeping = false;

/** This bot's own servers, when it is the one that serves them. */
async function sweepBot(client, skip, guildIds) {
    if (client.token === null) bots.delete(client);   // destroyed: this bot was taken off
    for (const guildId of bots.has(client) ? guildIds : []) {
        const guild = client.isReady() ? client.guilds.cache.get(String(guildId)) : null;
        if (!guild || await skip?.(guild.id)) continue;
        await sweepVoiceRoles(guild).catch((err) => logger.warn(`[VoiceRoles] ${err.message}`, { guildId: guild.id }));
    }
}

async function sweepAll() {
    if (sweeping) return;
    sweeping = true;
    try {
        const rows = await rowsOf('SELECT guild_id FROM voice_roles UNION SELECT guild_id FROM voice_role_grants');
        for (const [client, skip] of bots) await sweepBot(client, skip, rows.map((r) => r.guild_id));
    } catch (err) {
        logger.warn(`[VoiceRoles] sweep failed: ${err.message}`);
    } finally {
        sweeping = false;
    }
}

export function startVoiceRoles(client, { skip = null } = {}) {
    bots.set(client, skip);
    timer ??= setInterval(sweepAll, SWEEP_MS);
    timer.unref?.();
    return rowsOf('SELECT guild_id FROM voice_roles UNION SELECT guild_id FROM voice_role_grants')
        .then((rows) => sweepBot(client, skip, rows.map((r) => r.guild_id)));
}

function changedHere(guildId) {
    changes++;
    ruleCache.delete(guildId);
    for (const [client, skip] of bots) sweepBot(client, skip, [guildId]).catch((err) => logger.warn(`[VoiceRoles] ${err.message}`, { guildId }));
}
/** Every process forgets what it knew, and the bot that serves the server looks at everybody in voice there (core/cache-bus.js). */
export function voiceRolesChanged(guildId) {
    changedHere(guildId);
    publishInvalidate('core/voice-roles.js#changed', [guildId]);
}
registerInvalidator('core/voice-roles.js#changed', changedHere);

export default { rolesFor, listVoiceRoles, voiceRoleFromForm, saveVoiceRole, removeVoiceRole, rolesFromVoice, noteVoiceMove, sweepVoiceRoles, startVoiceRoles, voiceRolesChanged };
