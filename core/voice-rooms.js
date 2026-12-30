/*
 * Voice rooms members make for themselves by joining the join-to-create channel (events/voiceStateUpdate.js, /voice). A
 * room has a record in temp_voice_channels and is deleted once nobody is in it:
 *   - when the last person leaves,
 *   - when the person it was made for had left before the bot could move them in,
 *   - at the start of the bot, for rooms that became empty while it was away (sweepRooms, per bot, events/ready.js).
 *
 * Who is in a room comes from the server's voice states (core/voice-people.js), never from channel.members.
 *
 *   ownerOverwrite(category, member)           what a new room gives the member it is made for
 *   saveRoom({ channelId, guildId, ownerId, creatorChannelId })
 *   roomOwner(channelId)                       whose room it is, or was a moment ago; null for any other channel
 *   isInRoom(guild, channelId, userId)
 *   removeRoomIfEmpty(guild, channelId, why)   → true when the room is gone. A channel that is no room of ours is left alone.
 *   handOverRoom(channel, room, member, why)   → { done }, or { missingRoles } or { late } when it is not handed over
 *   keptOut(channel, room, members)            → those of them the owner may not let in, because the server keeps them out
 *   sweepRooms(client, { skip })               → rooms removed
 * What its owner can do with it: core/voice-room-actions.js; the message with buttons in its chat: core/voice-room-panel.js.
 * Tested in tests/voice-rooms.test.js.
 */
import { OverwriteType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { statesIn } from './voice-people.js';
import { forgetVoiceStatus } from './voice-status.js';

const { ManageChannels, MoveMembers, ViewChannel, Connect, Speak } = PermissionFlagsBits;
const CONTROLS = { ManageChannels, MoveMembers };   // what makes somebody the owner, on Discord itself

export const isInRoom = (guild, channelId, userId) => statesIn(guild, channelId).some((s) => s.id === userId);

/** Somebody the category silences, by a role or by name, does not get their voice back by making a room. */
export function ownerOverwrite(category, member) {
    const mute = (id) => category.permissionOverwrites?.cache?.get(id)?.deny?.has(Speak) ?? false;
    const byName = mute(member.id);
    const byRole = [...member.roles.cache.keys()].some((id) => id !== member.guild.id && mute(id));
    return { id: member.id, allow: [ManageChannels, MoveMembers, ViewChannel, Connect, ...(byName || byRole ? [] : [Speak])], deny: byName ? [Speak] : [] };
}

const KEEP_MS = 10 * 60_000;
/** channel id -> { ownerId, at }: the record goes with the room, and the log of its end is written after that. The oldest first. */
const lately = new Map();
function noteRoom(channelId, ownerId) {
    const now = Date.now();
    lately.delete(String(channelId));
    lately.set(String(channelId), { ownerId: String(ownerId), at: now });
    for (const [id, room] of lately) { if (now - room.at < KEEP_MS) break; lately.delete(id); }
}

export async function roomOwner(channelId) {
    const [[room]] = await pool.execute('SELECT owner_id FROM temp_voice_channels WHERE channel_id = ?', [channelId]);
    if (room) return String(room.owner_id);
    const was = lately.get(String(channelId));
    return was && Date.now() - was.at < KEEP_MS ? was.ownerId : null;
}

export async function saveRoom({ channelId, guildId, ownerId, creatorChannelId }) {
    noteRoom(channelId, ownerId);
    try {
        await pool.execute('INSERT INTO temp_voice_channels (channel_id, guild_id, owner_id, creator_channel_id) VALUES (?, ?, ?, ?)', [channelId, guildId, ownerId, creatorChannelId]);
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;   // before migration 583
        await pool.execute('INSERT INTO temp_voice_channels (channel_id, guild_id, owner_id) VALUES (?, ?, ?)', [channelId, guildId, ownerId]);
    }
}

export async function removeRoomIfEmpty(guild, channelId, why = 'Everyone left') {
    const [[room]] = await pool.execute('SELECT owner_id, created_at FROM temp_voice_channels WHERE channel_id = ?', [channelId]);
    if (!room) return false;
    // Only Discord's "Unknown Channel" (10003) means gone: after a rate limit or a network error the record stays, or the
    // room would never be cleaned up.
    const channel = guild.channels.cache.get(channelId) ?? await guild.channels.fetch(channelId).catch((e) => (e.code === 10003 ? null : undefined));
    if (channel === undefined || (channel && statesIn(guild, channelId).length)) return false;
    noteRoom(channelId, room.owner_id);
    // The channel first: when the bot may not delete it, the record stays and the next start tries again.
    if (channel) await channel.delete('Temporary channel empty').catch((e) => { if (e.code !== 10003) throw e; });
    await pool.execute('DELETE FROM temp_voice_channels WHERE channel_id = ?', [channelId]);
    await forgetVoiceStatus(channelId);   // its topic went with it
    logger.info('[TempChannels] Removed an empty temp channel', { channelId, guildId: guild.id, why, existed: !!channel });
    if (channel) {
        void logFeatureEvent(() => guild, 'temp-channels.deleted', () => ({
            title: '🗑️ Temp Channel Deleted',
            fields: [
                ['Channel', `${channel.name} (${channelId})`],
                ['Owner', userLabel(room.owner_id)],
                ['Created', room.created_at ? `<t:${Math.floor(new Date(room.created_at).getTime() / 1000)}:R>` : null],
                ['Why', why],
            ],
        }));
    }
    return true;
}

/** The channel this room was made from; not known (any more): all of the server's. */
async function creatorsOf(room, guildId) {
    const [configs] = await pool.execute('SELECT creator_channel_id, required_role_id FROM temp_channel_config WHERE guild_id = ?', [guildId]);
    const from = configs.find((c) => c.creator_channel_id === room.creator_channel_id);
    return from ? [from] : configs;
}

/** The roles somebody needs to own this room. */
const rolesToOwn = async (room, guildId) => [...new Set((await creatorsOf(room, guildId)).map((c) => c.required_role_id).filter(Boolean))];

const ENTER = [ViewChannel, Connect];
const mayEnter = (place, member) => place.permissionsFor(member)?.has(ENTER) ?? false;

/**
 * An invitation is written into the room by name, and on Discord a name beats every role. So the owner may not invite whom
 * the server itself keeps out: by name or through a role (quarantined, muted) in the permissions of the category or of the
 * room, or because they can join neither the category nor the channel rooms are made from (not verified yet). A locked room,
 * and a category closed to everybody, are not that: there the invitation is the way in.
 */
export async function keptOut(channel, room, members) {
    const { guild, parent } = channel;
    const creators = (await creatorsOf(room, guild.id)).map((c) => guild.channels.cache.get(c.creator_channel_id));
    const doors = [parent, ...creators].filter(Boolean);
    return members.filter((member) => {
        const named = (o) => o.deny.any(ENTER) && (o.id === member.id || (o.id !== guild.id && member.roles.cache.has(o.id)));
        return [parent, channel].some((place) => place && !mayEnter(place, member) && [...place.permissionOverwrites.cache.values()].some(named))
            || !doors.some((place) => mayEnter(place, member));
    });
}

const moveRecord = async (channelId, from, to) => (await pool.execute(
    'UPDATE temp_voice_channels SET owner_id = ? WHERE channel_id = ? AND owner_id = ?', [to, channelId, from]))[0].affectedRows > 0;

/**
 * Make `member` the owner. `room` is the record as it was read: when somebody else became the owner since, nothing happens
 * ({ late }). Throws when Discord refuses the permissions; the room then has its former owner again.
 * Speak is not touched: a member who was silenced stays silent. The former owner keeps what /voice trust gives (they may
 * come back in), and the new owner can take that with /voice untrust.
 */
export async function handOverRoom(channel, room, member, why) {
    const missingRoles = (await rolesToOwn(room, channel.guild.id)).filter((id) => !member.roles.cache.has(id));
    if (missingRoles.length) return { missingRoles };
    if (!await moveRecord(channel.id, room.owner_id, member.id)) return { late: true };
    try {
        await channel.permissionOverwrites.edit(member.id, { ManageChannels: true, MoveMembers: true, ViewChannel: true, Connect: true }, { type: OverwriteType.Member, reason: why });
    } catch (err) {
        await moveRecord(channel.id, member.id, room.owner_id).catch((e) => logger.error(`[TempChannels] Room ${channel.id} could not be given back to its owner: ${e.message}`));
        throw err;
    }
    // Only the new owner has the controls now: also a former owner an earlier hand-over left them with. What the category
    // itself gives somebody stays, and so do the bot's own.
    for (const ow of channel.permissionOverwrites.cache.values()) {
        if (ow.type !== OverwriteType.Member || ow.id === member.id || ow.id === channel.client.user.id) continue;
        const category = channel.parent?.permissionOverwrites?.cache?.get(ow.id);
        const extra = Object.entries(CONTROLS).filter(([, bit]) => ow.allow.has(bit) && !category?.allow?.has(bit)).map(([name]) => [name, null]);
        if (!extra.length) continue;
        await channel.permissionOverwrites.edit(ow.id, Object.fromEntries(extra), { type: OverwriteType.Member, reason: why })
            .catch((err) => logger.warn(`[TempChannels] ${ow.id} keeps the controls of room ${channel.id}: ${err.message}`));
    }
    return { done: true };
}

/** `skip(guildId)`: another bot looks after that server. Rooms made in the last minute are still being moved into. */
export async function sweepRooms(client, { skip = null } = {}) {
    const [rows] = await pool.execute('SELECT channel_id, guild_id FROM temp_voice_channels WHERE created_at < NOW() - INTERVAL 1 MINUTE');
    let removed = 0;
    for (const row of rows) {
        const guild = client.guilds.cache.get(String(row.guild_id));
        if (!guild?.available || (skip && await skip(guild.id))) continue;
        try { if (await removeRoomIfEmpty(guild, String(row.channel_id), 'It was empty when the bot started')) removed++; }
        catch (err) { logger.warn(`[TempChannels] Could not remove the empty room ${row.channel_id} in ${guild.id}: ${err.message}`); }
    }
    return removed;
}

export default { ownerOverwrite, saveRoom, roomOwner, isInRoom, removeRoomIfEmpty, handOverRoom, keptOut, sweepRooms };
