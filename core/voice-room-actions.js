/*
 * What can be done with a voice room somebody made for themselves (core/voice-rooms.js). The /voice commands
 * (commands/voice/voice.js) and the buttons in the room's chat (core/voice-room-panel.js) both come through here, so the
 * rules are the same: you have to be in the room, and only its owner can change it. Claiming is for anybody in it once the
 * owner has left. The owner cannot let in whom the server keeps out, nor lift what staff set for somebody in the room. What
 * the server has set for the command itself (core/command-access.js) both ask before they come here.
 *
 *   loadRoom(channelId) → record | null
 *   refusalFor(name, { channel, member }) → { room } | { text }     may they? text: what to tell them
 *   roomAction(name, { channel, member, value, targets }) → { text, done }
 *     name: rename (value: text) · limit (value: 0 to 99) · lock · unlock · topic (value: text, empty clears it) · trust,
 *     untrust, kick, transfer (targets: [{ id }]) · claim
 *   isLocked(channel)
 * Tested in tests/voice-room-buttons.test.js and tests/voice-rooms.test.js.
 */
import { escapeMarkdown, OverwriteType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { hasForeignInvite } from './invite-links.js';
import { waitOf, withoutWaiting } from './rest-patience.js';
import { handOverRoom, isInRoom, keptOut } from './voice-rooms.js';
import { MAX_STATUS, oneLine, setVoiceStatus } from './voice-status.js';
import { blockedWordIn } from './word-filter.js';

const { Connect, ViewChannel } = PermissionFlagsBits;
const at = (id) => `<@${id}>`;
const names = (people) => people.map(({ id }) => at(id)).join(', ');
const inWords = (ms) => `<t:${Math.ceil((Date.now() + ms) / 1000)}:R>`;
const deniesConnect = (place, id) => place?.permissionOverwrites?.cache?.get(id)?.deny?.has(Connect) ?? false;

export async function loadRoom(channelId) {
    const [rows] = await pool.execute('SELECT * FROM temp_voice_channels WHERE channel_id = ?', [channelId]);
    return rows[0] ?? null;
}

/** Closed by its owner, not by the category the room is in. */
export const isLocked = (channel) => deniesConnect(channel, channel.guild.roles.everyone.id) && !deniesConnect(channel.parent, channel.guild.roles.everyone.id);

export async function refusalFor(name, { channel, member }) {
    const room = await loadRoom(channel.id);
    if (!room) return { text: 'This isn\'t a temp voice channel — these controls only work on rooms created from the join-to-create channel.' };
    if (!isInRoom(channel.guild, channel.id, member.id)) return { text: 'You are not in this room. Join it first.' };
    if (name !== 'claim' && room.owner_id !== member.id) return { text: 'Only the owner of this room can do that. When the owner has left, anybody in it can claim it.' };
    return { room };
}

/** A name and a topic are read by the whole server, and no filter of Discord looks at them. */
async function notAllowed(guild, text) {
    if (await blockedWordIn(guild.id, text)) return 'That has a word this server does not allow. Choose another one.';
    if (await hasForeignInvite(guild, text)) return 'An invite to another server cannot be in the name or the topic of a room.';
    return null;
}

/** Why the room was not handed over (core/voice-rooms.js handOverRoom), or null. `who`: "You need" or "@somebody needs". */
function notHandedOver({ missingRoles, late }, who) {
    if (missingRoles) return `${who} the ${missingRoles.map((id) => `<@&${id}>`).join(' and ')} role to own this room, because the channel it was made from asks for it.`;
    if (late) return 'The room has a new owner already. `/voice info` shows who it is.';
    return null;
}

async function newOwner({ channel, room, member }, target, how, who) {
    const from = room.owner_id;
    const no = notHandedOver(await handOverRoom(channel, room, target, `${how} by ${member.user.tag} (/voice)`), who);
    if (no) return { text: no };
    void logFeatureEvent(() => channel.guild, 'temp-channels.transferred', () => ({
        title: '👑 Temp Channel Owner Changed',
        fields: [['Channel', `<#${channel.id}>`], ['New owner', userLabel(target)], ['Previous owner', userLabel(from)], ['How', how]],
    }));
    return null;
}

const ACTIONS = {
    async rename({ channel, member, value }) {
        const name = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);   // Discord's own limit
        if (!name) return { text: 'Type a name for the room.' };
        const no = await notAllowed(channel.guild, name);
        if (no) return { text: no };
        try { await withoutWaiting(`/channels/${channel.id}`, () => channel.setName(name, `Owner ${member.user.tag} renamed via /voice`)); }
        catch (err) {
            const waitMs = waitOf(err);
            if (!waitMs) throw err;
            return { text: `Discord allows two new names in ten minutes, and this room has had them. You can rename it again ${inWords(waitMs)}.` };
        }
        return { done: true, text: `Renamed to **${escapeMarkdown(name)}**.` };
    },

    async limit({ channel, member, value }) {
        const count = Number(String(value ?? '').trim() || NaN);
        if (!Number.isInteger(count) || count < 0 || count > 99) return { text: 'Type a number from 1 to 99, the most Discord allows, or 0 for no limit.' };
        await channel.setUserLimit(count, `Owner ${member.user.tag} via /voice limit`);
        return { done: true, text: count === 0 ? 'User limit removed.' : `User limit set to **${count}**.` };
    },

    async lock({ channel, member }) {
        await channel.permissionOverwrites.edit(channel.guild.roles.everyone, { Connect: false }, { reason: `Owner ${member.user.tag} locked via /voice` });
        return { done: true, refresh: true, text: '🔒 Room locked. Members already inside stay; no new joiners (unless trusted).' };
    },

    async unlock({ channel, member }) {
        // Never more open than the category it is in: a room among staff channels stays one.
        const everyone = channel.guild.roles.everyone;
        const closed = deniesConnect(channel.parent, everyone.id);
        await channel.permissionOverwrites.edit(everyone, { Connect: closed ? false : null }, { reason: `Owner ${member.user.tag} unlocked via /voice` });
        return { done: true, refresh: true, text: closed ? 'The category this room is in is closed to everyone, so the room is too. People you invite can join.' : '🔓 Room unlocked.' };
    },

    async topic({ channel, member, value }) {
        const text = oneLine(value);
        const no = text ? await notAllowed(channel.guild, text) : null;
        if (no) return { text: no };
        const r = await setVoiceStatus(channel, text, 'topic', `Owner ${member.user.tag} via /voice topic`);
        if (r.done) return { done: true, text: text ? 'The topic is set. It shows under the room in the channel list.' : 'The topic is cleared.' };
        if (r.missing) return { text: `The bot needs the permission ${r.missing.map((p) => `**${p}**`).join(' and ')} for that. An admin can give it to the bot's role in Server Settings, Roles.` };
        if (r.taken) return { text: 'Somebody has written a status under this room in Discord itself. Clear that one there first.' };
        if (r.waitMs) return { text: `Discord does not take another topic right now. Try again ${inWords(r.waitMs)}.` };
        return { text: 'Discord did not say what is written under the room now, so nothing was changed. Try again in a minute.' };
    },

    async trust({ channel, room, member, targets }) {
        const people = (await Promise.all(targets.map(({ id }) => channel.guild.members.fetch(id).catch(() => null)))).filter(Boolean);
        const out = await keptOut(channel, room, people);
        const invited = people.filter((who) => !out.includes(who)), unknown = targets.filter(({ id }) => !people.some((who) => who.id === id));
        for (const { id } of invited) await channel.permissionOverwrites.edit(id, { Connect: true, ViewChannel: true }, { type: OverwriteType.Member, reason: `Owner ${member.user.tag} trusted via /voice` });
        return { done: invited.length > 0, text: [
            invited.length && `${names(invited)} can join now, also while the room is locked.`,
            out.length && `Not invited: ${names(out)}. The permissions of this server keep them out of these rooms, and only its staff can change that.`,
            unknown.length && `Not found in this server: ${names(unknown)}.`,
        ].filter(Boolean).join('\n') };
    },

    /** Only what trust gave goes back to what the category says for that member. A mute or a block by staff stays. */
    async untrust({ channel, room, member, targets: [target] }) {
        if (target.id === room.owner_id) return { text: `${at(target.id)} is the owner of this room. \`/voice transfer\` hands it to somebody else.` };
        if (target.id === channel.client.user.id) return { text: 'The bot has to get into this room, so its permissions stay as they are.' };
        const now = channel.permissionOverwrites.cache.get(target.id), category = channel.parent?.permissionOverwrites?.cache?.get(target.id);
        const back = Object.fromEntries(Object.entries({ Connect, ViewChannel })
            .filter(([, bit]) => now?.allow.has(bit) && !category?.allow.has(bit))
            .map(([name, bit]) => [name, category?.deny.has(bit) ? false : null]));
        if (!Object.keys(back).length) return { text: `${at(target.id)} has no invitation to this room, so nothing was changed.` };
        await channel.permissionOverwrites.edit(target.id, back, { type: OverwriteType.Member, reason: `Owner ${member.user.tag} untrusted via /voice` });
        return { done: true, text: `🚫 Revoked ${at(target.id)}'s trust.` };
    },

    async kick({ channel, member, targets: [target] }) {
        if (!isInRoom(channel.guild, channel.id, target.id)) return { text: `${at(target.id)} isn't in this room.` };
        if (target.id === member.id) return { text: 'You can\'t kick yourself — use the leave button instead.' };
        await channel.guild.voiceStates.cache.get(target.id).disconnect(`Kicked by room owner ${member.user.tag}`);
        return { done: true, text: `👢 Kicked ${at(target.id)}.` };
    },

    async transfer(ctx) {
        const { channel, member, targets: [target] } = ctx;
        if (!isInRoom(channel.guild, channel.id, target.id)) return { text: `${at(target.id)} isn't in this room.` };
        if (target.id === member.id) return { text: 'You\'re already the owner.' };
        const no = await newOwner(ctx, await channel.guild.members.fetch(target.id), 'Transferred', `${at(target.id)} needs`);
        return no ?? { done: true, refresh: true, text: `👑 Ownership transferred to ${at(target.id)}.` };
    },

    async claim(ctx) {
        const { channel, room, member } = ctx;
        if (room.owner_id === member.id) return { text: 'You\'re already the owner.' };
        if (isInRoom(channel.guild, channel.id, room.owner_id)) return { text: 'The original owner is still in the room. They can `/voice transfer` if they want to hand it off.' };
        const no = await newOwner(ctx, member, 'Claimed — the previous owner had left', 'You need');
        return no ?? { done: true, refresh: true, text: `👑 You've claimed the room, ${at(member.id)}.` };
    },
};

/** `message`: the message with the buttons, when that is where it was pressed. */
export async function roomAction(name, { channel, member, value = null, targets = [], message = null }) {
    const { room, text } = await refusalFor(name, { channel, member });
    if (!room) return { text };
    const result = await ACTIONS[name]({ channel, room, member, value, targets });
    if (result.refresh) {
        const { refreshRoomPanel } = await import('./voice-room-panel.js');
        await refreshRoomPanel(channel, { message });
    }
    return result;
}

export { MAX_STATUS as MAX_TOPIC };
export default { loadRoom, isLocked, refusalFor, roomAction };
