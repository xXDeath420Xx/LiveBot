/*
 * Pinning the bot to one voice channel: /voice join (and /joinvc where that shortcut is registered).
 *
 * One pin per guild, shared by everything that uses the guild's voice session (music, the chat reader,
 * transcription, recording; core/voice-connection-share.js). While a guild is pinned:
 *   - nothing moves the bot: GuildQueue#connect to another channel is refused (installPinGuards), and so is
 *     discord-player's play() for a member in another voice channel, with a reply that says where the bot is
 *     pinned and how to unpin it;
 *   - nothing leaves: the pin holds the connection for core/music-leave-policy.js (holdVoice 'pin'), the chat
 *     reader's idle and alone timers are off, and /music stop ends the music only;
 *   - the reader speaks only in the pinned channel (core/voice-reader-manager.js resolveTarget).
 *
 * The pin ends when:
 *   - the person who pinned it, or staff (Manage Server or Move Members), runs /voice leave or /voice disconnect;
 *   - nobody but bots is left in the pinned channel for EMPTY_GRACE_MS (a quick rejoin cancels it);
 *   - someone moves or disconnects the bot, or the channel is deleted (the gateway shows the bot out of it).
 * A dropped connection (network, a Discord voice server change, a queue destroyed by an error) is not an
 * ending: the bot rejoins the pinned channel after REJOIN_DELAY_MS while people are still in it. The
 * reconciler (jobs/voice-camp-reconciler.js) re-checks every pin every 2 minutes for drops no event reported.
 *
 * Pins are kept in voice_pins (migration 489) so a bot restart rejoins the channel if people are still there
 * (restorePins, run when each bot is ready). The table is keyed on guild and holds the pinner's id.
 */
import { PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { acquireVoice, getGuildQueue } from './voice-connection-share.js';
import { holdVoice, releaseVoice, leaveIfIdle } from './music-leave-policy.js';

export const EMPTY_GRACE_MS = 30_000;
export const REJOIN_DELAY_MS = 3_000;
export const MAX_REJOIN_TRIES = 5;
export const PIN_HOLD = 'pin';
const LOG = '[VoicePin]';

/** guildId -> { guildId, channelId, pinnedBy, botId, client, pinnedAt, emptyTimer, rejoinTimer, tries, connection, onConn } */
const pins = new Map();

let deps = {
    acquire: acquireVoice,
    getQueue: getGuildQueue,
    hold: holdVoice,
    release: releaseVoice,
    leaveIfIdle,
    db: pool,
    transcriptionChannel: async (guildId) => {
        const t = await import('./voice-transcription-manager.js');
        return t.getSession(guildId)?.channel?.id ?? null;
    },
    readerDisown: async (guildId) => {
        const r = await import('./voice-reader-manager.js');
        r.disownReaderConnection?.(guildId);
    },
    readerSkip: async (guildId) => {
        const r = await import('./voice-reader-manager.js');
        r.skipReader?.(guildId);
    },
};

/** Tests: replace voice, DB and timer-free collaborators. Pass null to restore nothing (keeps current). */
export function _setPinDeps(next) { deps = { ...deps, ...next }; }
/** Tests: forget every pin and its timers. */
export function _resetPins() {
    for (const p of pins.values()) clearTimers(p);
    pins.clear();
}

export class PinnedError extends Error {
    constructor(pin, what = 'that') {
        super(pinnedMessage(pin, what));
        this.name = 'PinnedError';
        this.code = 'VOICE_PINNED';
        this.pin = pin;
    }
}

function clearTimers(p) {
    clearTimeout(p.emptyTimer); p.emptyTimer = null;
    clearTimeout(p.rejoinTimer); p.rejoinTimer = null;
}

const humansIn = (channel) => {
    const members = channel?.members;
    if (!members) return 0;
    let n = 0;
    for (const m of members.values()) if (!m.user?.bot) n++;
    return n;
};

/** The pin for this guild ({ channelId, pinnedBy, pinnedAt, botId }) or null. */
export function getPin(guildId) {
    const p = guildId && pins.get(String(guildId));
    return p ? { guildId: p.guildId, channelId: p.channelId, pinnedBy: p.pinnedBy, pinnedAt: p.pinnedAt, botId: p.botId } : null;
}

export function isPinned(guildId) { return !!(guildId && pins.has(String(guildId))); }

/** The pin when it is for a different channel than `channelId`, else null. */
export function pinnedElsewhere(guildId, channelId) {
    const p = getPin(guildId);
    return p && String(channelId || '') !== p.channelId ? p : null;
}

/** What a member hears when the pin turns their request down. */
export function pinnedMessage(pin, what = 'that') {
    return `📌 I'm pinned in <#${pin.channelId}> (by <@${pin.pinnedBy}>), so I won't leave it for another voice channel. `
        + `Join <#${pin.channelId}> to use ${what} there, or unpin me with \`/voice leave\` `
        + '(the person who pinned me, or staff with **Manage Server** or **Move Members**).';
}

/** The reply for a request from `channelId` while the guild is pinned elsewhere, else null. */
export function pinnedRefusal(guildId, channelId, what = 'music') {
    const p = pinnedElsewhere(guildId, channelId);
    return p ? pinnedMessage(p, what) : null;
}

/**
 * The reply for a member using music (the panel buttons and forms, the song request channel) while the guild is
 * pinned and they are not in the pinned channel: in another voice channel, or in none. Null when the guild is
 * not pinned or they are sitting in the pinned channel.
 */
export function pinnedRefusalForMember(guildId, member, what = 'music') {
    const p = getPin(guildId);
    if (!p) return null;
    const here = member?.voice?.channelId ?? member?.voice?.channel?.id ?? null;
    return here && String(here) === p.channelId ? null : pinnedMessage(p, what);
}

/** A PinnedError from the guards (player.play, GuildQueue#connect): its message is the whole reply. */
export const isPinnedError = (err) => err?.code === 'VOICE_PINNED';

// Discord's voice-based channel types: GuildVoice (2) and GuildStageVoice (13).
export const VOICE_CHANNEL_TYPES = [2, 13];
const isVoiceChannel = (c) => (typeof c?.isVoiceBased === 'function' ? c.isVoiceBased() : VOICE_CHANNEL_TYPES.includes(c?.type));

/**
 * A voice or stage channel named by typed text (`/voice join Chill Lounge`): an exact name first, then the same
 * name in any case, then a name that starts with the text, if only one does. Leading `#`, quotes and repeated
 * spaces are ignored. Returns { channel } or { channel: null, matches } (several fit; matches is empty when
 * none does).
 */
export function matchVoiceChannel(channels, text) {
    const query = String(text ?? '').trim().replace(/^#/, '').replace(/^(["'])(.*)\1$/, '$2').replace(/\s+/g, ' ').trim();
    if (!query) return { channel: null, matches: [] };
    const all = [...(channels?.values?.() ?? [])].filter(isVoiceChannel);
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const lower = query.toLowerCase();
    for (const fits of [
        (c) => norm(c.name) === query,
        (c) => norm(c.name).toLowerCase() === lower,
        (c) => norm(c.name).toLowerCase().startsWith(lower),
    ]) {
        const hits = all.filter(fits);
        if (hits.length === 1) return { channel: hits[0], matches: hits };
        if (hits.length > 1) return { channel: null, matches: hits };
    }
    return { channel: null, matches: [] };
}

function perms(member, fallback = null) {
    return member?.permissions ?? fallback ?? null;
}

/** Staff for pinning: Manage Server or Move Members (guild-wide). */
export function isPinStaff(member, fallbackPerms = null) {
    const p = perms(member, fallbackPerms);
    return !!(p?.has?.(PermissionFlagsBits.ManageGuild) || p?.has?.(PermissionFlagsBits.MoveMembers));
}

/**
 * May `member` pin the bot to `channel`? Anyone sitting in that channel who has Connect there, or staff for
 * any channel. Returns { ok: true, as: 'member'|'staff' } or { ok: false, reason }.
 */
export function canPin(member, channel, fallbackPerms = null) {
    if (!channel?.isVoiceBased?.()) return { ok: false, reason: 'That isn\'t a voice channel.' };
    const inIt = member?.voice?.channelId === channel.id;
    const connect = channel.permissionsFor?.(member)?.has?.(PermissionFlagsBits.Connect) ?? true;
    if (inIt && connect) return { ok: true, as: 'member' };
    if (isPinStaff(member, fallbackPerms)) return { ok: true, as: 'staff' };
    return {
        ok: false,
        reason: `Join <#${channel.id}> first: you can pin me to a voice channel you're in. `
            + 'Staff (**Manage Server** or **Move Members**) can pin me to any channel.',
    };
}

/** May `member` unpin (or re-pin elsewhere)? The person who pinned it, or staff. */
export function canUnpin(member, pin, fallbackPerms = null) {
    if (!pin) return true;
    return String(member?.id ?? member?.user?.id ?? '') === String(pin.pinnedBy) || isPinStaff(member, fallbackPerms);
}

async function persist(p) {
    try {
        await deps.db.execute(
            `INSERT INTO voice_pins (guild_id, bot_id, channel_id, pinned_by, pinned_at)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE bot_id = VALUES(bot_id), channel_id = VALUES(channel_id),
                pinned_by = VALUES(pinned_by), pinned_at = VALUES(pinned_at), updated_at = CURRENT_TIMESTAMP`,
            [p.guildId, p.botId, p.channelId, p.pinnedBy, new Date(p.pinnedAt)]);
    } catch (err) {
        logger.warn(`${LOG} could not save the pin for ${p.guildId}: ${err.message}`);
    }
}

async function forget(guildId) {
    try {
        await deps.db.execute('DELETE FROM voice_pins WHERE guild_id = ?', [String(guildId)]);
    } catch (err) {
        logger.warn(`${LOG} could not delete the pin for ${guildId}: ${err.message}`);
    }
}

/** Watch the live connection: a drop that isn't the bot being moved or kicked is rejoined. */
function watchConnection(p, connection) {
    if (p.connection && p.onConn) p.connection.off?.('stateChange', p.onConn);
    p.connection = connection || null;
    if (!connection?.on) return;
    p.onConn = (_old, next) => {
        if (next?.status === 'destroyed' || next?.status === 'disconnected') scheduleRejoin(p.guildId, `connection ${next.status}`);
    };
    connection.on('stateChange', p.onConn);
}

/**
 * Pin the bot to `channel` for `member`. Moves it there first if it is idle elsewhere (an earlier pin is
 * replaced only when canUnpin allows it; the caller checks). Throws with a sentence for the member on failure.
 * @returns {Promise<{ channelId: string, previous: string|null, empty: boolean }>}
 */
export async function pinChannel({ client, channel, member }) {
    const guildId = String(channel.guild.id);
    const transcribing = await deps.transcriptionChannel(guildId).catch(() => null);
    if (transcribing && transcribing !== channel.id) {
        throw new Error(`Live transcription is running in <#${transcribing}>. Stop it with \`/voice transcribe stop\` first, or pin me there.`);
    }
    const me = channel.guild.members?.me;
    const mine = me ? channel.permissionsFor?.(me) : null;
    if (mine && !(mine.has(PermissionFlagsBits.ViewChannel) && mine.has(PermissionFlagsBits.Connect))) {
        throw new Error(`I don't have permission to connect to <#${channel.id}>.`);
    }

    const before = pins.get(guildId) || null;
    const previous = before?.channelId ?? null;
    // Set the pin before moving, so the bot's own move is not read as "someone moved me".
    const p = before || { guildId, emptyTimer: null, rejoinTimer: null, tries: 0, connection: null, onConn: null };
    const saved = before ? { ...before } : null;
    Object.assign(p, {
        channelId: channel.id, pinnedBy: String(member.id), botId: String(client.user?.id ?? ''), client,
        pinnedAt: Date.now(), tries: 0,
    });
    clearTimers(p);
    pins.set(guildId, p);
    deps.hold(guildId, PIN_HOLD);

    try {
        const { connection } = await deps.acquire(client, channel, { selfDeaf: !transcribing, allowMove: true });
        watchConnection(p, connection);
    } catch (err) {
        if (saved) { Object.assign(p, saved); pins.set(guildId, p); }
        else { pins.delete(guildId); deps.release(guildId, PIN_HOLD); }
        // acquireVoice says "I'm already busy in #x" while music plays elsewhere
        throw new Error(/busy/i.test(err.message)
            ? `${err.message}. Stop the music there first (\`/music stop\`), then pin me again.`
            : `I couldn't join <#${channel.id}>: ${err.message}`);
    }
    await deps.readerDisown(guildId).catch(() => {});
    await persist(p);
    const empty = humansIn(channel) === 0;
    if (empty) startEmptyGrace(p);
    logger.info(`${LOG} guild ${guildId}: pinned to ${channel.id} by ${p.pinnedBy}${previous && previous !== channel.id ? ` (was ${previous})` : ''}`);
    return { channelId: channel.id, previous, empty };
}

/** End the pin (the bot stays where it is; the caller leaves if it wants to). Returns the pin it ended. */
export async function unpin(guildId, reason = 'unpinned') {
    const key = String(guildId);
    const p = pins.get(key);
    if (!p) return null;
    clearTimers(p);
    if (p.connection && p.onConn) p.connection.off?.('stateChange', p.onConn);
    pins.delete(key);
    deps.release(key, PIN_HOLD);
    await forget(key);
    logger.info(`${LOG} guild ${key}: pin to ${p.channelId} ended (${reason})`);
    return { guildId: key, channelId: p.channelId, pinnedBy: p.pinnedBy };
}

/** Unpin, then leave unless music or another voice tool still needs the connection (the normal rules). */
async function endAndLeave(guildId, reason) {
    const p = pins.get(String(guildId));
    if (!p) return;
    const client = p.client;
    await unpin(guildId, reason);
    await deps.readerSkip(guildId).catch(() => {});
    const queue = deps.getQueue(client, guildId);
    if (queue) await deps.leaveIfIdle(queue, { reason: `pinned channel: ${reason}`, requireEmpty: true }).catch(() => {});
}

function startEmptyGrace(p) {
    if (p.emptyTimer) return;
    p.emptyTimer = setTimeout(() => {
        p.emptyTimer = null;
        if (pins.get(p.guildId) !== p) return;
        const channel = p.client?.guilds?.cache?.get(p.guildId)?.channels?.cache?.get(p.channelId);
        if (channel && humansIn(channel) > 0) return;
        endAndLeave(p.guildId, 'everyone left').catch(err => logger.warn(`${LOG} leave failed in ${p.guildId}: ${err.message}`));
    }, EMPTY_GRACE_MS);
    p.emptyTimer.unref?.();
}

/**
 * voiceStateUpdate. Members leaving or joining the pinned channel start or cancel the empty grace; the bot
 * itself showing up outside the pinned channel (moved, disconnected, channel deleted) ends the pin.
 */
export function handlePinVoiceState(oldState, newState) {
    const guildId = String(newState?.guild?.id ?? oldState?.guild?.id ?? '');
    const p = guildId && pins.get(guildId);
    if (!p) return;
    // Another bot of ours in the same guild sees these events too; only the pinned bot's client acts.
    if (p.client && newState.client && newState.client !== p.client) return;
    const userId = String(newState.id ?? newState.member?.id ?? '');

    if (userId === p.botId) {
        if (newState.channelId === p.channelId) return;            // our own join or rejoin
        const deleted = !newState.guild?.channels?.cache?.has?.(p.channelId);
        const why = deleted ? 'the channel was deleted'
            : newState.channelId ? `someone moved me to ${newState.channelId}` : 'someone disconnected me';
        unpin(guildId, why).catch(() => {});
        return;
    }
    if (oldState.channelId !== p.channelId && newState.channelId !== p.channelId) return;
    const channel = newState.guild?.channels?.cache?.get(p.channelId);
    if (!channel) return;
    if (humansIn(channel) > 0) { clearTimeout(p.emptyTimer); p.emptyTimer = null; }
    else startEmptyGrace(p);
}

/**
 * The voice session went away without the gateway showing the bot out of the channel (network, voice
 * server change, a queue deleted by an error path): rejoin while people are still in it.
 */
export function scheduleRejoin(guildId, why = 'connection lost') {
    const p = pins.get(String(guildId));
    if (!p || p.rejoinTimer) return;
    p.rejoinTimer = setTimeout(() => {
        p.rejoinTimer = null;
        rejoin(p, why).catch(err => logger.warn(`${LOG} rejoin failed in ${p.guildId}: ${err.message}`));
    }, REJOIN_DELAY_MS);
    p.rejoinTimer.unref?.();
}

async function rejoin(p, why) {
    if (pins.get(p.guildId) !== p) return false;
    const guild = p.client?.guilds?.cache?.get(p.guildId);
    const channel = guild?.channels?.cache?.get(p.channelId);
    if (!channel) { await unpin(p.guildId, 'the channel is gone'); return false; }
    const where = guild.members?.me?.voice?.channelId ?? null;
    if (where && where !== p.channelId) { await unpin(p.guildId, `I'm in ${where} now`); return false; }
    if (humansIn(channel) === 0) { await endAndLeave(p.guildId, 'nobody left to rejoin for'); return false; }
    const queue = deps.getQueue(p.client, p.guildId);
    const live = queue?.connection && queue.connection.state?.status !== 'destroyed'
        && queue.connection.state?.status !== 'disconnected';
    if (live && where === p.channelId) return false;               // already back
    try {
        const { connection } = await deps.acquire(p.client, channel, { selfDeaf: true, allowMove: true });
        watchConnection(p, connection);
        p.tries = 0;
        logger.info(`${LOG} guild ${p.guildId}: rejoined pinned channel ${p.channelId} (${why})`);
        return true;
    } catch (err) {
        p.tries++;
        logger.warn(`${LOG} guild ${p.guildId}: rejoin ${p.tries}/${MAX_REJOIN_TRIES} failed: ${err.message}`);
        if (p.tries < MAX_REJOIN_TRIES) scheduleRejoin(p.guildId, why);
        return false;
    }
}

/** Reconciler: put every pinned bot of this process back in its channel if it silently fell out. */
export async function reconcilePins() {
    let rejoined = 0;
    for (const p of [...pins.values()]) {
        p.tries = 0;
        if (await rejoin(p, 'reconcile').catch(() => false)) rejoined++;
    }
    return rejoined;
}

/**
 * On ready: rejoin the pins saved for this bot when people are still in the channel; drop the rest.
 * @returns {Promise<{ restored: number, dropped: number }>}
 */
export async function restorePins(client) {
    const botId = String(client?.user?.id ?? '');
    if (!botId) return { restored: 0, dropped: 0 };
    let rows = [];
    try {
        [rows] = await deps.db.execute('SELECT guild_id, channel_id, pinned_by, pinned_at FROM voice_pins WHERE bot_id = ?', [botId]);
    } catch (err) {
        logger.warn(`${LOG} could not read saved pins for ${botId}: ${err.message}`);
        return { restored: 0, dropped: 0 };
    }
    let restored = 0, dropped = 0;
    for (const row of rows || []) {
        const guildId = String(row.guild_id);
        const guild = client.guilds?.cache?.get(guildId);
        if (!guild) continue;                                       // another process may serve it
        const channel = guild.channels?.cache?.get(String(row.channel_id));
        if (!channel?.isVoiceBased?.() || humansIn(channel) === 0) {
            await forget(guildId); dropped++; continue;
        }
        const member = guild.members?.cache?.get(String(row.pinned_by)) ?? { id: String(row.pinned_by) };
        try {
            await pinChannel({ client, channel, member });
            const p = pins.get(guildId);
            if (p && row.pinned_at) { p.pinnedAt = new Date(row.pinned_at).getTime() || p.pinnedAt; }
            restored++;
        } catch (err) {
            logger.warn(`${LOG} guild ${guildId}: could not restore the pin to ${row.channel_id}: ${err.message}`);
        }
    }
    if (restored || dropped) logger.info(`${LOG} bot ${botId}: restored ${restored} pin(s), dropped ${dropped}`);
    return { restored, dropped };
}

/**
 * Make the pin binding for every path that joins or moves voice (once per player):
 *  - GuildQueue#connect to another channel throws PinnedError (camp, queue restore, the reader, transcription,
 *    recording and request channels all go through it);
 *  - player.play() for a member in another voice channel throws PinnedError, whose message is the reply;
 *  - a queue deleted while pinned (an error path, discord-player after a dropped connection) is rejoined.
 */
export function installPinGuards(player, GuildQueue = null) {
    if (!player || player.__pinGuards) return;
    player.__pinGuards = true;
    const proto = GuildQueue?.prototype;
    if (proto && !proto.__pinGuarded) {
        proto.__pinGuarded = true;
        const connect = proto.connect;
        proto.connect = async function pinnedConnect(channelLike, options) {
            const guildId = this.guild?.id;
            const id = typeof channelLike === 'string' ? channelLike : channelLike?.id;
            const p = guildId && getPin(guildId);
            if (p && id && String(id) !== p.channelId) throw new PinnedError(p, 'voice');
            return connect.call(this, channelLike, options);
        };
    }
    const play = player.play.bind(player);
    player.play = async function pinnedPlay(channel, query, options) {
        const guildId = channel?.guild?.id;
        const id = typeof channel === 'string' ? channel : channel?.id;
        const p = guildId && getPin(guildId);
        if (p && id && String(id) !== p.channelId) throw new PinnedError(p, 'music');
        return play(channel, query, options);
    };
    player.events?.on?.('queueDelete', (queue) => {
        const guildId = queue?.guild?.id;
        if (guildId && isPinned(guildId)) scheduleRejoin(guildId, 'voice session ended');
    });
}

export default {
    getPin, isPinned, pinnedElsewhere, pinnedRefusal, pinnedRefusalForMember, isPinnedError, matchVoiceChannel,
    pinnedMessage, canPin, canUnpin, isPinStaff,
    pinChannel, unpin, handlePinVoiceState, scheduleRejoin, reconcilePins, restorePins, installPinGuards,
    EMPTY_GRACE_MS, REJOIN_DELAY_MS, PinnedError,
};
