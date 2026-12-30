/*
 * The line under a voice channel in the channel list (Discord: voice channel status). We use it for the song while music plays
 * (core/music-voice-status.js) and for the topic of somebody's own voice room (core/voice-room-actions.js).
 *
 * What a person wrote there stays. Discord does not send the line with the channel, so it is asked for over the gateway
 * (Request Channel Info) the first time a server needs it; from then on Discord reports every change. When it cannot be read,
 * nothing is written. What we wrote is kept in voice_channel_status (migration 691), so that only our own line is ever
 * replaced or cleared, also after a restart.
 *
 *   watchVoiceStatus(client)                      once per bot, before it logs in (core/bot-manager.js)
 *   missingFor(channel) → names                   what the bot lacks to write there; Manage Channels only when it is not in it
 *   setVoiceStatus(channel, text, kind) → { done } | { missing } | { taken } | { unknown } | { waitMs }
 *   clearVoiceStatus(channel, kind) → the same    nothing happens when the line is not ours, or of another kind
 *   ourLines(kind) → [{ guild_id, channel_id }]   what we wrote, for the clean-up after a restart
 *   forgetVoiceStatus(channelId)                  the channel is gone
 * kind: 'song' or 'topic'. A song never replaces a topic; a topic replaces a song. Tested in tests/voice-status.test.js.
 */
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { waitOf, withoutWaiting } from './rest-patience.js';

export const MAX_STATUS = 500;   // Discord's own limit
const REQUEST_CHANNEL_INFO = 43;
const ANSWER_MS = 5_000;

const known = new WeakMap();     // client -> Map(guild id -> Map(channel id -> line)). A server is in it once Discord has answered.
const waiting = new WeakMap();   // client -> Map(guild id -> { promise, resolve })

/** One line without breaks, and without mentions: "<@123>" would show as somebody's name. Emoji of the server stay. */
export const oneLine = (text) => String(text ?? '').replace(/<(@[!&]?|#|\/|t:|id:)([^<>]{0,120})>/g, '$1$2').replace(/\s+/g, ' ').trim().slice(0, MAX_STATUS);
const same = (a, b) => oneLine(a).normalize('NFC') === oneLine(b).normalize('NFC');

export function watchVoiceStatus(client) {
    const lines = new Map(), asked = new Map();
    known.set(client, lines);
    waiting.set(client, asked);
    client.ws.on('CHANNEL_INFO', (data) => {
        const guildId = String(data?.guild_id);
        lines.set(guildId, new Map((data?.channels ?? []).filter((c) => c.status).map((c) => [String(c.id), c.status])));
        asked.get(guildId)?.resolve(lines.get(guildId));
    });
    client.ws.on('VOICE_CHANNEL_STATUS_UPDATE', (data) => {
        const server = lines.get(String(data?.guild_id));
        if (data?.status) server?.set(String(data.id), data.status); else server?.delete(String(data?.id));
    });
    // A new session: changes made in between were not reported, so every server is asked again.
    client.on('shardReady', () => lines.clear());
}

/** The lines of a server, or null when Discord does not answer. */
async function read(guild) {
    const lines = known.get(guild.client)?.get(guild.id);
    if (lines) return lines;
    const asked = waiting.get(guild.client);
    if (!asked) return null;
    let entry = asked.get(guild.id);
    if (!entry) {
        entry = {};
        entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
        asked.set(guild.id, entry);
        const timer = setTimeout(() => entry.resolve(null), ANSWER_MS);
        timer.unref?.();
        entry.promise.finally(() => { clearTimeout(timer); asked.delete(guild.id); });
        try { guild.shard.send({ op: REQUEST_CHANNEL_INFO, d: { guild_id: guild.id, fields: ['status'] } }); }
        catch (err) { logger.debug(`[VoiceStatus] could not ask for the lines of ${guild.id}: ${err.message}`); entry.resolve(null); }
    }
    return entry.promise;
}

export function missingFor(channel) {
    const me = channel.guild.members.me;
    const may = me ? channel.permissionsFor(me) : null;
    const need = [['SetVoiceChannelStatus', 'Set Voice Channel Status']];
    if (me?.voice?.channelId !== channel.id) need.push(['ManageChannels', 'Manage Channels']);
    return need.filter(([flag]) => !may?.has(PermissionFlagsBits[flag])).map(([, label]) => label);
}

const missingTable = (err) => err?.code === 'ER_NO_SUCH_TABLE';   // before migration 691

async function ours(channelId) {
    const [rows] = await pool.execute('SELECT status, kind FROM voice_channel_status WHERE channel_id = ?', [channelId]);
    return rows[0] ?? null;
}

export async function forgetVoiceStatus(channelId) {
    await pool.execute('DELETE FROM voice_channel_status WHERE channel_id = ?', [channelId]).catch((err) => { if (!missingTable(err)) logger.debug(`[VoiceStatus] ${err.message}`); });
}

export async function ourLines(kind) {
    try { return (await pool.execute('SELECT guild_id, channel_id FROM voice_channel_status WHERE kind = ?', [kind]))[0]; }
    catch (err) { if (missingTable(err)) return []; throw err; }
}

/** One write per channel at a time: the song that ends must not overtake the one that starts. */
const lanes = new Map();
function inLine(channelId, fn) {
    const job = (lanes.get(channelId) ?? Promise.resolve()).then(fn, fn);
    const tail = job.catch(() => {});
    lanes.set(channelId, tail);
    tail.then(() => { if (lanes.get(channelId) === tail) lanes.delete(channelId); });
    return job;
}

async function write(channel, text, reason) {
    const path = `/channels/${channel.id}/voice-status`;
    try { await withoutWaiting(path, () => channel.client.rest.put(path, { body: { status: text || null }, reason })); }
    catch (err) {
        const waitMs = waitOf(err);
        if (waitMs) return { waitMs };
        if (err?.code === 50013 || err?.code === 50001) return { missing: missingFor(channel) };
        throw err;
    }
    const lines = known.get(channel.client)?.get(channel.guild.id);
    if (text) lines?.set(channel.id, text); else lines?.delete(channel.id);
    return { done: true };
}

/** The line now, and whether it is ours. { unknown } when either cannot be read. */
async function look(channel) {
    const mine = await ours(channel.id);
    const lines = await read(channel.guild);
    if (!lines) return { unknown: true };
    const line = lines.get(channel.id) ?? null;
    return { line, mine: mine && line && same(line, mine.status) ? mine : null, stored: !!mine };
}

export function setVoiceStatus(channel, text, kind, reason = undefined) {
    return inLine(channel.id, async () => {
        if (channel.type === ChannelType.GuildStageVoice) return { unknown: true };   // a stage has no such line
        const status = oneLine(text);
        if (!status) return clearNow(channel, kind, reason);
        const missing = missingFor(channel);
        if (missing.length) return { missing };
        const now = await look(channel).catch((err) => { if (missingTable(err)) return { unknown: true }; throw err; });
        if (now.unknown) return { unknown: true };
        if (now.line && !now.mine) return { taken: true };                          // a person's, or another bot's
        if (now.mine?.kind === 'topic' && kind === 'song') return { taken: true };
        if (now.mine && now.mine.kind === kind && same(now.line, status)) return { done: true };
        // Stored first: a restart in between must find it, and a line that is not there does no harm.
        await pool.execute(
            `INSERT INTO voice_channel_status (channel_id, guild_id, kind, status) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE kind = VALUES(kind), status = VALUES(status), set_at = CURRENT_TIMESTAMP`, [channel.id, channel.guild.id, kind, status]);
        const result = await write(channel, status, reason);
        if (!result.done) {
            if (now.mine) await pool.execute('UPDATE voice_channel_status SET kind = ?, status = ? WHERE channel_id = ?', [now.mine.kind, now.mine.status, channel.id]);
            else await forgetVoiceStatus(channel.id);
        }
        return result;
    });
}

async function clearNow(channel, kind, reason) {
    const now = await look(channel).catch((err) => { if (missingTable(err)) return { line: null, mine: null }; throw err; });
    if (now.unknown) return { unknown: true };
    if (!now.mine) {
        if (now.stored) await forgetVoiceStatus(channel.id);                        // somebody has changed or cleared it since
        return now.line ? { taken: true } : { done: true };
    }
    if (now.mine.kind !== kind) return { taken: true };
    const missing = missingFor(channel);
    if (missing.length) return { missing };
    const result = await write(channel, null, reason);
    if (result.done) await forgetVoiceStatus(channel.id);
    return result;
}

export const clearVoiceStatus = (channel, kind, reason = undefined) => inLine(channel.id, () => clearNow(channel, kind, reason));

export default { watchVoiceStatus, missingFor, setVoiceStatus, clearVoiceStatus, ourLines, forgetVoiceStatus, oneLine, MAX_STATUS };
