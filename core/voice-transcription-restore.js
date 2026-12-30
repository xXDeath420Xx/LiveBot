/*
 * Live captions and their transcript across a bot restart (core/voice-transcription-manager.js holds the sessions).
 *
 * A session lives in memory and its phrases in voice_transcription_segments, so a restart used to end it without a word:
 * no transcript, no message, 0 phrases on the dashboard. Now the start-up looks for sessions the last run left open and,
 * as soon as the server's bot is back online:
 *
 *   1. reads the server's settings and the stored phrases. Until both can be read nothing is decided, and the next pass
 *      tries again: "could not read" is never taken for "nothing set".
 *   2. closes the row with the real number of phrases (that claims it: nothing is posted twice).
 *   3. hands the transcript to core/voice-transcript.js, which knows the only channel it may go to.
 *   4. starts captions again, but only when mayResume() says so: the session was running normally until the restart
 *      (Session.stop() writes end_reason down before anything else, so captions somebody stopped never come back), the
 *      feature is still on, the person who started them may still start them, people are in the channel, and it was not
 *      long ago. It is a normal start (startSession): same notice, same opt-outs, and captions only where they went before.
 *
 *   recoverSessions(rows, deps) → rows to try again
 * Tested in tests/voice-transcription-restore.test.js.
 */
import { closeSession, deliverTranscript, loadPhrases, stateFor, summaryLine } from './voice-transcript.js';
import { peopleIn } from './voice-people.js';

export const MAX_SESSION_MS = 4 * 60 * 60_000;
export const RESUME_WITHIN_MS = 30 * 60_000;

const truthy = v => v === 1 || v === true || v === '1';
const time = (v) => { const t = v instanceof Date ? v.getTime() : new Date(v).getTime(); return Number.isFinite(t) ? t : Date.now(); };

/**
 * May captions start again after a restart? 'yes', or why not:
 *   stopped      somebody (or a time limit, or the empty channel) had ended the session, or did so since
 *   empty        nobody is in the channel
 *   running      they already run again
 *   off          captions were switched off for this server
 *   automatic    the bot had started them itself (core/voice-stay.js): that decides again on its own settings
 *   not_allowed  the person who started them has left or may no longer start them
 *   limit        one session may not run longer than this
 *   quiet        nothing was said for a while: the bot may have been away for hours
 */
export function mayResume({ stopped, humans, running, enabled, automatic, starterAllowed, startedAt, lastSignAt, now }) {
    if (stopped) return 'stopped';
    if (!humans) return 'empty';
    if (running) return 'running';
    if (!enabled) return 'off';
    if (automatic) return 'automatic';
    if (!starterAllowed) return 'not_allowed';
    if (now - startedAt >= MAX_SESSION_MS) return 'limit';
    if (now - lastSignAt > RESUME_WITHIN_MS) return 'quiet';
    return 'yes';
}

/** The line in the voice channel's own chat when captions do not start again; null when nobody is there or they run. */
export function stoppedLine(verdict) {
    if (verdict === 'empty' || verdict === 'running') return null;
    if (verdict === 'stopped') return '⏹️ Transcription has stopped in this channel.';
    const again = verdict === 'off' || verdict === 'automatic' ? '' : ' Staff can start it again with `/voice transcribe start`.';
    return `Transcription has stopped in this channel because the bot restarted.${again}`;
}

async function recoverOne(row, client, deps) {
    const { db, logger, now } = deps;
    // Read again: it may have been stopped since the bot came up. Everything below up to the UPDATE throws on a database
    // problem, and the row is then tried again.
    const [[session]] = await db.execute('SELECT * FROM voice_transcription_sessions WHERE id = ? AND ended_at IS NULL', [row.id]);
    if (!session) return;
    const guild = client.guilds.cache.get(String(session.guild_id));
    const config = await deps.readConfig(guild.id);
    const { segments, lastMs } = await loadPhrases(db, session.id);

    const channel = guild.channels.cache.get(String(session.voice_channel_id)) ?? null;
    const find = id => (id ? guild.channels.cache.get(String(id)) ?? null : null);
    const startedAt = time(session.started_at);
    const lastSignAt = startedAt + lastMs;
    const endedAt = segments.length ? Math.min(lastSignAt, now()) : now();
    const reason = row.cancelled || session.end_reason || 'restart';

    if (!await closeSession(db, { id: session.id, endedAt: new Date(endedAt), reason, count: segments.length, state: stateFor(config, segments.length) })) return;

    const starterId = String(session.starter_user_id);
    const starter = guild.members.cache.get(starterId) ?? await guild.members.fetch(starterId).catch(() => null);
    const captions = find(config.caption_channel_id) ?? find(session.caption_channel_id);
    const state = await deliverTranscript({
        db, logger, guild, config, captions, id: session.id,
        summary: summaryLine({ where: channel ? `${channel}` : 'a voice channel that is gone now', id: session.id, reason, minutes: Math.max(1, Math.round((endedAt - startedAt) / 60_000)), count: segments.length }),
        info: {
            channelName: channel?.name || 'voice', guildName: guild.name, id: session.id, startedAt, endedAt,
            starterName: deps.nameOf(starter ?? starterId, guild), reason: reason === 'restart' ? 'the bot restarted' : reason, segments,
        },
    });

    let verdict = mayResume({
        stopped: !!row.cancelled || reason !== 'restart',
        humans: channel ? peopleIn(guild, channel.id).length : 0,
        running: !!deps.getSession(guild.id), enabled: truthy(config.enabled), automatic: starterId === client.user?.id,
        starterAllowed: !!starter && await deps.mayStart(starter), startedAt, lastSignAt, now: now(),
    });
    if (verdict === 'yes') {
        try {
            await deps.startSession({ client, channel, starter, captionChannel: find(session.caption_channel_id), resumedAfterMs: now() - startedAt });
            // Stopped while they were starting: that wins.
            if (row.cancelled) await deps.stopSession(guild.id, row.cancelled);
        } catch (err) { verdict = `failed (${err.message})`; }
    }
    logger.info(`[Transcribe] Session ${session.id} in ${guild.id} after the restart: ${segments.length} phrases, transcript ${state}, captions ${verdict === 'yes' ? 'started again' : `not started again: ${verdict}`}`);
    const line = verdict === 'yes' ? null : stoppedLine(verdict);
    if (line) await channel.send({ content: line, allowedMentions: { parse: [] } }).catch(() => {});
}

/**
 * One pass over the sessions a restart left open. deps: { db, logger, now, clientFor(guildId), readConfig(guildId) (throws
 * when it cannot be read), getSession(guildId), mayStart(member), startSession(opts), stopSession(guildId, reason),
 * nameOf(member | id, guild) }. row.cancelled: somebody asked for a stop since the bot came up.
 * Returns the rows to try again: their bot is not online yet, or the database did not answer.
 */
export async function recoverSessions(rows, deps) {
    const again = [];
    for (const row of rows) {
        const client = deps.clientFor(String(row.guild_id));
        if (!client) { again.push(row); continue; }
        try {
            await recoverOne(row, client, deps);
            deps.done?.(row);
        } catch (err) {
            again.push(row);
            deps.logger.warn(`[Transcribe] Session ${row.id} could not be picked up after the restart; trying again: ${err.message}`);
        }
    }
    return again;
}

/**
 * Sessions whose bot never came back: closed with their phrase count, nothing is posted. Staff find the transcript on the
 * page unless the server has posting switched off. Returns the rows to try again: the database did not answer.
 */
export async function closeAbandoned(rows, { db, logger, readConfig }) {
    const again = [];
    for (const row of rows) {
        try {
            const config = await readConfig(String(row.guild_id)).catch(() => null);
            const [[{ n }]] = await db.execute('SELECT COUNT(*) AS n FROM voice_transcription_segments WHERE session_id = ?', [row.id]);
            const count = Number(n) || 0;
            await closeSession(db, { id: row.id, endedAt: new Date(), reason: row.cancelled || row.end_reason || 'restart', count, state: stateFor(config, count) });
        } catch (err) {
            again.push(row);
            logger.warn(`[Transcribe] Session ${row.id} could not be closed yet; trying again: ${err.message}`);
        }
    }
    return again;
}
