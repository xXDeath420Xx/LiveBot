/**
 * The stored transcripts of captioned calls (core/voice-transcript.js), for the list on the Voice transcription page. The
 * parent router lets in the server's staff only (apiCheckGuildAdmin). A transcript is what was said in a channel, so each of
 * them gets those of the voice channels they may enter in Discord (core/staff-rights.js canReadChannel), and no others.
 *   GET    /api/guilds/:guildId/voice-transcripts?before=<id>    { transcripts: [...], hidden, older }    newest first, with the summary
 *                                                                (core/voice-summary.js) where there is one
 *   GET    /api/guilds/:guildId/voice-transcripts/:id/phrases    { phrases: [{ at, name, text }] }
 *   GET    /api/guilds/:guildId/voice-transcripts/:id            the transcript as a .txt file
 *   POST   /api/guilds/:guildId/voice-transcripts/:id/post       { message }    one the bot did not post by itself
 *   DELETE /api/guilds/:guildId/voice-transcripts/:id            { message }    the text, the summary, and what the bot had posted
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { displayNameFor } from '../../../../utils/display-name.js';
import { actorIn, canReadChannel } from '../../../../core/staff-rights.js';
import { formatOffset, loadPhrases, postKept, removeSession, storedInfo, storedSessions, transcriptTarget, transcriptText } from '../../../../core/voice-transcript.js';

const router = express.Router({ mergeParams: true });
const PAGE = 50;
const GONE = 'That transcript is no longer here. Somebody has deleted it, or its keeping time is over.';
const guildOf = (guildId) => global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;
const channelName = (guild, id) => guild.channels.cache.get(String(id))?.name || null;

/** Answers for the routes below; an error becomes one plain sentence. */
const handle = (what, fn) => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
        const guild = guildOf(req.params.guildId);
        if (!guild) return res.status(503).json({ error: 'The bot is not online in this server right now. Try again in a minute.' });
        const actor = await actorIn(guild, req.user.id);
        await fn(req, res, { guild, maySee: (row) => canReadChannel(actor, String(row.voice_channel_id)) });
    } catch (error) {
        logger.error(`[VoiceTranscripts API] ${what} failed`, { guildId: req.params.guildId, error: error.message });
        res.status(500).json({ error: `Could not ${what}. Try again in a minute.` });
    }
};

router.get('/', handle('load the transcripts', async (req, res, { guild, maySee }) => {
    const before = /^\d{1,10}$/.test(req.query.before ?? '') ? Number(req.query.before) : null;
    const rows = await storedSessions(pool, guild.id, { before, limit: PAGE + 1 });
    const page = rows.slice(0, PAGE), may = new Map();
    for (const r of page) if (!may.has(r.voice_channel_id)) may.set(r.voice_channel_id, await maySee(r));
    const shown = page.filter((r) => may.get(r.voice_channel_id));
    res.json({
        transcripts: shown.map((r) => ({
            id: r.id, channel: channelName(guild, r.voice_channel_id), starter: String(r.starter_user_id), startedAt: r.started_at, endedAt: r.ended_at,
            reason: r.end_reason, phrases: r.phrases, state: r.transcript_state ?? null, postedIn: r.transcript_channel_id ? channelName(guild, r.transcript_channel_id) : null,
            summary: r.summary_state === 'done' ? r.summary : null, summaryComing: r.summary_state === 'wanted',
        })),
        hidden: page.length - shown.length,
        older: rows.length > PAGE ? page.at(-1).id : null,
    });
}));

/** A route for one transcript: this server's, still kept, and of a voice channel this person can see. */
const handleOne = (what, fn) => handle(what, async (req, res, { guild, maySee }) => {
    const [row] = /^\d{1,10}$/.test(req.params.id) ? await storedSessions(pool, guild.id, { id: Number(req.params.id) }) : [];
    if (!row) return res.status(404).json({ error: GONE });
    if (!await maySee(row)) return res.status(403).json({ error: 'You cannot see that voice channel in Discord, so you cannot see what was said there.' });
    return fn(req, res, { guild, row });
});

router.get('/:id/phrases', handleOne('load the transcript', async (req, res, { row }) => {
    const { segments } = await loadPhrases(pool, row.id);
    res.json({ phrases: segments.map((s) => ({ at: formatOffset(s.offsetMs), name: s.name, text: s.text })) });
}));

router.get('/:id', handleOne('load the transcript', async (req, res, { guild, row }) => {
    const text = transcriptText(await storedInfo(pool, guild, row, displayNameFor));
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="transcript-${row.id}.txt"`);
    res.send(text);
}));

router.post('/:id/post', handleOne('post the transcript', async (req, res, { guild, row }) => {
    // Loaded on use: the dashboard has no need of the voice code otherwise.
    const { readTranscriptionConfig } = await import('../../../../core/voice-transcription-manager.js');
    const config = await readTranscriptionConfig(guild.id);
    const channel = Number(config.post_transcript) && config.transcript_channel_id ? transcriptTarget(config, guild) : null;
    if (!channel) return res.status(400).json({ error: 'Switch on "Post the transcript when a session ends", choose a transcript channel the bot can post in and save, or download it.' });
    let posted;
    try { posted = await postKept({ db: pool, logger, guild, channel, row, nameOf: displayNameFor }); }
    catch (error) {
        logger.warn(`[VoiceTranscripts API] Session ${row.id} in ${guild.id} could not be posted: ${error.message}`);
        return res.status(502).json({ error: `The bot could not post in #${channel.name}. The transcript is still here.` });
    }
    if (!posted) return res.status(409).json({ error: 'That transcript has been posted already.' });
    res.locals.changeSummary = `Posted the transcript of session #${row.id} in #${channel.name}`;
    res.json({ success: true, message: `Posted in #${channel.name}.`, postedIn: channel.name });
}));

router.delete('/:id', handleOne('delete the transcript', async (req, res, { guild, row }) => {
    const { done, file } = await removeSession({ db: pool, logger, guild, row });
    if (!done) return res.status(404).json({ error: GONE });
    const where = channelName(guild, row.transcript_channel_id), at = where ? ` in #${where}` : '';
    // Recent changes on the page (core/dashboard-changes.js) puts the name of who did it in front.
    res.locals.changeSummary = `Deleted the transcript of session #${row.id} (${channelName(guild, row.voice_channel_id) ?? 'a voice channel that is gone'}, ${new Date(row.started_at).toISOString().slice(0, 10)})${file === 'deleted' ? ` and its file${at}` : ''}`;
    res.json({ success: true, message: {
        none: 'Deleted.',
        deleted: `Deleted, also the file${at}.`,
        gone: 'Deleted. The file the bot had posted was gone already.',
        left: `Deleted here. The bot could not delete what it had posted${at}: delete that message in Discord.`,
        unknown: 'Deleted here. If this transcript was posted in a channel, delete that message in Discord: the bot did not note down which one it is.',
    }[file] });
}));

export default router;
