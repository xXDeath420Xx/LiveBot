/*
 * The transcript a captions session ends with, the one rule for where it may go, and what staff do with the stored ones. Used
 * at a regular end (core/voice-transcription-manager.js), after a restart (core/voice-transcription-restore.js) and on the
 * Voice transcription page (dashboard/routes/api/features/voice-transcripts.js).
 *
 * A transcript holds everything people said, so it goes to the channel the server has chosen for it when the session ends
 * and nowhere else; only a server that never chose one gets it where the captions went. When it cannot be posted then
 * (that channel is gone, the bot may not post in it, or the settings could not be read), it is never posted by itself
 * later; staff can post it by hand on the page.
 *
 * The text of every session stays in voice_transcription_segments until the server's keeping time is over (PAST_KEEPING) or
 * staff delete it. Whoever has opted out of transcription (/voice privacy opt-out) is left out from then on, also with what
 * they said before: in the file, on the page and in a download.
 *
 * voice_transcription_sessions.transcript_state (migration 580) is one of STATES:
 *   posted   it is in its channel
 *   kept     not posted, as above. A row says so from the end of the session until the message really is posted, so a
 *            restart in between does not lose it either.
 *   off      the server had posting switched off
 *   empty    nothing was said
 *
 *   transcriptText(info) / transcriptFile(info)       info = { channelName, guildName, id, startedAt, endedAt, starterName,
 *                                                     reason, segments: [{ offsetMs, name, text }] }
 *   summaryLine({ where, id, reason, minutes, count })
 *   transcriptTarget(config, guild, captions) → channel | null
 *   stateFor(config, count) → state                   what is stored when a session is closed; config null: unreadable
 *   closeSession(db, { id, endedAt, reason, count, state }) → was it still open    the end and that state in one write
 *   deliverTranscript({ db, logger, guild, config, captions, id, summary, info }) → state      after closeSession
 *   persist(logger, what, write)                      a write that must not be lost: tried again until the database answers
 *   loadPhrases(db, sessionId) → { segments, lastMs }         throws when they cannot be read; lastMs counts everybody
 *   storedSessions(db, guildId, { id, before, limit }) → rows, newest first      ended, and still within the keeping time.
 *                                                     phrases: how many there are to read
 *   storedInfo(db, guild, row, nameOf) → info         a stored one as info, for the file
 *   postKept({ db, logger, guild, channel, row, nameOf }) → posted    by hand; throws when the channel refuses
 *   removeSession({ db, logger, guild, row }) → { done, file }        the text, and what the bot had posted: the file, and
 *                                                     the summary under it (core/voice-summary.js). file: deleted, gone
 *                                                     (somebody had deleted it), left (Discord refused, or it is of another
 *                                                     bot), unknown (posted before migration 692) or none
 * Tested in tests/voice-transcript.test.js.
 */
import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';

export const STATES = Object.freeze({ POSTED: 'posted', KEPT: 'kept', OFF: 'off', EMPTY: 'empty' });
const truthy = v => v === 1 || v === true || v === '1';
const missingColumn = err => err?.code === 'ER_BAD_FIELD_ERROR';   // before migrations 580 and 692
/** Sessions s of a server with the settings c whose keeping time is over: not shown any more, and deleted every hour. */
export const PAST_KEEPING = 's.started_at < NOW() - INTERVAL COALESCE(c.retention_days, 30) DAY';

export function formatOffset(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return [h, m, sec].map(n => String(n).padStart(2, '0')).join(':');
}

export function transcriptText({ channelName, guildName, id, startedAt, endedAt, starterName, reason, segments }) {
    const lines = [
        `Voice transcript — #${channelName} in ${guildName} (session #${id})`,
        `Started ${new Date(startedAt).toISOString()} by ${starterName}`,
        `Ended ${new Date(endedAt).toISOString()} (${reason})`,
        'Speech-to-text by Whisper; errors are likely with names, slang and crosstalk.',
        '',
    ];
    const ordered = [...segments].sort((a, b) => a.offsetMs - b.offsetMs);
    for (const s of ordered) lines.push(`[${formatOffset(s.offsetMs)}] ${s.name}: ${s.text}`);
    if (!ordered.length) lines.push('(nothing was transcribed)');
    return lines.join('\n');
}

export function transcriptFile(info) {
    const stamp = new Date(info.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    return new AttachmentBuilder(Buffer.from(transcriptText(info), 'utf8'), {
        name: `transcript-${info.channelName.replace(/[^a-z0-9-]+/gi, '-')}-${stamp}.txt`,
    });
}

export function summaryLine({ where, id, reason, minutes, count }) {
    const what = `after ${minutes} min — ${count} phrase${count === 1 ? '' : 's'}.`;
    return reason === 'restart'
        ? `The bot restarted, which ended the transcription of ${where} (session #${id}) ${what}`
        : `⏹️ Transcription of ${where} ended (session #${id}, ${String(reason).replace('_', ' ')}) ${what}`;
}

function mayPost(channel, guild) {
    if (typeof channel?.send !== 'function') return false;
    const me = guild.members?.me;
    const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
    return perms ? perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles]) : true;
}

/** `captions`: the channel the session's captions went to. A chosen transcript channel is never replaced by it. */
export function transcriptTarget(config, guild, captions = null) {
    const channel = config.transcript_channel_id ? guild.channels.cache.get(String(config.transcript_channel_id)) : captions;
    return mayPost(channel, guild) ? channel : null;
}

const wait = ms => new Promise(r => setTimeout(r, ms));

/**
 * Store something about the end of a session. Three tries at once, then one every 30 seconds for an hour: a session whose
 * end is not stored looks like a running one to the next start of the bot.
 */
export async function persist(logger, what, write, { tries = 3, waitMs = 500 } = {}) {
    for (let i = 1; ; i++) {
        try { await write(); return true; }
        catch (err) {
            if (missingColumn(err)) return false;
            if (i < tries) { await wait(waitMs); continue; }
            logger.warn(`[Transcribe] ${what} could not be stored yet, trying again: ${err.message}`);
            break;
        }
    }
    const again = (left) => setTimeout(async () => {
        try { await write(); }
        catch (err) { if (left > 0) again(left - 1); else logger.error(`[Transcribe] ${what} was never stored: ${err.message}`); }
    }, 30_000).unref?.();
    again(120);
    return false;
}

export const stateFor = (config, count) => (!count ? STATES.EMPTY : config && !truthy(config.post_transcript) ? STATES.OFF : STATES.KEPT);

/** Throws when the database does not answer. The state is in the same write, so nothing can happen in between. */
export async function closeSession(db, { id, endedAt, reason, count, state }) {
    const close = async (extra, values) => (await db.execute(
        `UPDATE voice_transcription_sessions SET ended_at = ?, end_reason = ?, segment_count = ?${extra} WHERE id = ? AND ended_at IS NULL`,
        [endedAt, reason, count, ...values, id]))[0].affectedRows > 0;
    try { return await close(', transcript_state = ?', [state]); }
    catch (err) { if (!missingColumn(err)) throw err; }
    return close('', []);
}

const setState = (db, logger, id, state) => persist(logger, `What became of the transcript of session ${id}`,
    () => db.execute('UPDATE voice_transcription_sessions SET transcript_state = ? WHERE id = ?', [state, id]));

/** Where the file is (migration 692), so that it goes when staff delete the transcript. */
const setPlace = (db, logger, id, channel, message) => persist(logger, `Where the transcript of session ${id} was posted`,
    () => db.execute('UPDATE voice_transcription_sessions SET transcript_channel_id = ?, transcript_message_id = ? WHERE id = ?', [channel.id, message?.id ?? null, id]));

export async function deliverTranscript({ db, logger, guild, config, captions = null, id, summary, info }) {
    const state = stateFor(config, info.segments.length);
    if (!config) return state;   // nothing is posted by settings nobody has read
    const channel = transcriptTarget(config, guild, captions);
    if (!channel) {
        if (state === STATES.KEPT) {
            logger.warn(`[Transcribe] The transcript of session ${id} in ${guild.id} was kept and not posted: ${config.transcript_channel_id ? 'the chosen transcript channel is gone or the bot may not post in it' : 'there is no channel for it'}`);
        }
        return state;
    }
    const payload = { content: summary, allowedMentions: { parse: [] } };
    if (state === STATES.KEPT) payload.files = [transcriptFile(info)];
    let message;
    try {
        message = await channel.send(payload);
    } catch (err) {
        logger.warn(`[Transcribe] The transcript of session ${id} in ${guild.id} could not be posted (${err.message})${state === STATES.KEPT ? '; it is kept' : ''}`);
        return state;
    }
    if (state !== STATES.KEPT) return state;
    await setState(db, logger, id, STATES.POSTED);
    await setPlace(db, logger, id, channel, message);
    return STATES.POSTED;
}

export async function loadPhrases(db, sessionId) {
    const [rows] = await db.execute(
        `SELECT g.display_name, g.offset_ms, g.duration_ms, g.text, o.user_id IS NOT NULL AS opted_out
           FROM voice_transcription_segments g LEFT JOIN voice_transcription_optouts o ON o.user_id = g.user_id
          WHERE g.session_id = ? ORDER BY g.offset_ms, g.id`, [sessionId]);
    return {
        segments: rows.filter(s => !Number(s.opted_out)).map(s => ({ offsetMs: Number(s.offset_ms) || 0, name: s.display_name, text: s.text })),
        lastMs: rows.reduce((max, s) => Math.max(max, (Number(s.offset_ms) || 0) + (Number(s.duration_ms) || 0)), 0),
    };
}

export async function storedSessions(db, guildId, { id = null, before = null, limit = 50 } = {}) {
    const [rows] = await db.query(
        `SELECT s.* FROM voice_transcription_sessions s LEFT JOIN voice_transcription_config c ON c.guild_id = s.guild_id
          WHERE s.guild_id = ? AND s.ended_at IS NOT NULL AND NOT (${PAST_KEEPING})${id ? ' AND s.id = ?' : ''}${before ? ' AND s.id < ?' : ''}
          ORDER BY s.id DESC LIMIT ?`, [guildId, ...[id, before].filter(Boolean), limit]);
    if (!rows.length) return [];
    const [counts] = await db.query(
        `SELECT g.session_id, COUNT(*) AS n FROM voice_transcription_segments g LEFT JOIN voice_transcription_optouts o ON o.user_id = g.user_id
          WHERE g.session_id IN (?) AND o.user_id IS NULL GROUP BY g.session_id`, [rows.map(r => r.id)]);
    const phrases = new Map(counts.map(c => [String(c.session_id), Number(c.n)]));
    return rows.map(r => ({ ...r, phrases: phrases.get(String(r.id)) ?? 0 }));
}

export async function storedInfo(db, guild, row, nameOf) {
    const { segments } = await loadPhrases(db, row.id);
    return {
        channelName: guild.channels.cache.get(String(row.voice_channel_id))?.name || 'voice', guildName: guild.name, id: row.id,
        startedAt: new Date(row.started_at).getTime(), endedAt: new Date(row.ended_at).getTime(),
        starterName: nameOf(String(row.starter_user_id), guild), reason: row.end_reason === 'restart' ? 'the bot restarted' : row.end_reason, segments,
    };
}

export async function postKept({ db, logger, guild, channel, row, nameOf }) {
    const info = await storedInfo(db, guild, row, nameOf);
    // The state is taken first, so two clicks post it once; it goes back when the post fails.
    const [taken] = await db.execute("UPDATE voice_transcription_sessions SET transcript_state = 'posted' WHERE id = ? AND guild_id = ? AND transcript_state = 'kept'", [row.id, guild.id]);
    if (!taken.affectedRows) return false;
    const voice = guild.channels.cache.get(String(row.voice_channel_id));
    let message;
    try {
        message = await channel.send({
            content: `The transcript of ${voice ? `<#${voice.id}>` : 'a voice channel that is gone now'} from <t:${Math.floor(info.startedAt / 1000)}:f> (session #${row.id}).`,
            files: [transcriptFile(info)], allowedMentions: { parse: [] },
        });
    } catch (err) {
        await setState(db, logger, row.id, STATES.KEPT);
        throw err;
    }
    await setPlace(db, logger, row.id, channel, message);
    return true;
}

/** A message of the bot, when it is still there and its own. */
async function removeMessage(guild, channelId, messageId, logger) {
    try {
        const channel = guild.channels.cache.get(String(channelId)) ?? await guild.channels.fetch(String(channelId));
        const message = await channel.messages.fetch(String(messageId));
        if (message.author?.id !== guild.members.me?.id) return 'left';   // of the bot that was here before
        await message.delete();
        return 'deleted';
    } catch (err) {
        if (err?.code === 10003 || err?.code === 10008) return 'gone';   // the channel, or the message
        logger.warn(`[Transcribe] Message ${messageId} in ${guild.id} could not be deleted: ${err.message}`);
        return 'left';
    }
}

async function removePosted(guild, row, logger) {
    if (row.transcript_state && row.transcript_state !== STATES.POSTED) return 'none';
    if (!row.transcript_message_id) return 'unknown';
    const results = [];
    for (const id of [row.transcript_message_id, row.summary_message_id].filter(Boolean)) results.push(await removeMessage(guild, row.transcript_channel_id, id, logger));
    return ['left', 'deleted', 'gone'].find((r) => results.includes(r));
}

/** What was posted first: should the database not answer after that, the session still knows it and staff can try again. */
export async function removeSession({ db, logger, guild, row }) {
    const file = await removePosted(guild, row, logger);
    const [gone] = await db.execute(
        'DELETE s, g FROM voice_transcription_sessions s LEFT JOIN voice_transcription_segments g ON g.session_id = s.id WHERE s.id = ? AND s.guild_id = ?', [row.id, guild.id]);
    return { done: gone.affectedRows > 0, file };
}

export default { STATES, transcriptText, transcriptFile, summaryLine, transcriptTarget, stateFor, closeSession, deliverTranscript, persist, loadPhrases, storedSessions, storedInfo, postKept, removeSession, formatOffset };
