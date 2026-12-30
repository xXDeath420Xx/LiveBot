/*
 * Voice channel transcription: live captions + a finished transcript, speech-to-text on the
 * local Whisper servers (utils/whisper-stt.js). No audio is written to disk or kept anywhere —
 * each phrase is decoded in memory, transcribed, and discarded; only the text is stored.
 *
 * Consent is built in, not optional:
 *   - Only staff start a session (Manage Server, or the guild's configured starter role).
 *   - Starting posts a notice in the voice channel's own chat AND the caption channel. When captions are translated the
 *     notice says their text goes to Google Translate, also when that is switched on while a session runs. When the server
 *     has a summary written at the end (core/voice-summary.js), the notice says that too; switched on later, it counts from
 *     the next session on.
 *   - Anyone joining mid-session gets the notice too (no ping).
 *   - `/voice privacy opt-out` is global and immediate: an opted-out member's packets are never
 *     decoded, in any server, including a stream that is mid-sentence when they opt out.
 *     Whoever opted out before a session ends is not in its transcript either, also not with what they said before that.
 *   - Transcripts are deleted after the guild's retention period (default 30 days), and go to the channel the server
 *     chose for them and nowhere else (core/voice-transcript.js).
 *   - Captions somebody stopped stay stopped, also when the bot restarts at that moment: the wish to stop is stored first.
 *
 * A bot restart ends the session, but not silently: core/voice-transcription-restore.js posts the transcript from the
 * stored phrases and starts captions again when they were running and people are still there.
 *
 * One session per guild, riding the guild's shared voice session (core/voice-connection-share.js)
 * so music and the chat reader keep working while it runs.
 */

import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { PermissionFlagsBits } from 'discord.js';
import { createRequire } from 'node:module';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { displayNameFor } from '../utils/display-name.js';
import { VoiceReceiver, ensureSodium } from './voice-receiver.js';
import { acquireVoice, redeafen, waitReady } from './voice-connection-share.js';
import { transcribePcm, transcribePcmDetailed, whisperAvailable, downmixTo16kMono, rmsLevel, isFiller } from '../utils/whisper-stt.js';
import { CaptionPoster } from './voice-caption-poster.js';
import { translationsFor, resolveLanguage, createPostQueue, phraseWhisper, audienceLanguages, startNotice, joinNotice, TRANSLATED_NOW_NOTICE } from './translate/captions.js';
import { createOptOutState } from './voice-optouts.js';
import { closeSession, deliverTranscript, PAST_KEEPING, persist, stateFor, summaryLine } from './voice-transcript.js';
import { MAX_SESSION_MS, recoverSessions, closeAbandoned } from './voice-transcription-restore.js';
import { forgetSummaries, promiseSummary, startSummaries } from './voice-summary.js';
import { isBotState, peopleIn } from './voice-people.js';

const require = createRequire(import.meta.url);
const { OpusEncoder } = require('mediaplex');   // mediaplex's encoder also decodes

const CONFIG_TTL_MS = 60_000;
const MIN_PHRASE_MS = 450;          // shorter than this is a cough, a click, or "uh"
const MIN_RMS = 0.006;              // below this the clip is mic hiss, not speech
const SILENCE_END_MS = 900;         // a pause this long ends a phrase
const MAX_PHRASE_MS = 12_000;       // a monologue is captioned in chunks as it goes, so a long talker isn't 20 s behind
const EMPTY_STOP_MS = 60_000;       // nobody (human) left in the channel for this long → stop
const DRAIN_TIMEOUT_MS = 20_000;
const SETTINGS_REFRESH_MS = 30_000;    // translated captions switched on or off mid-session apply within this
const TRANSLATE_TIMEOUT_MS = 4_000;   // a slow translation posts the caption without it, never holds it up
const SETTINGS_TRIES = 3;               // at the end of a session, before its transcript is kept instead of posted
const SETTINGS_RETRY_MS = 1_000;
const RECOVER_FIRST_MS = 20_000;       // after a restart: once saved pins and the first music restore have had their go
const RECOVER_RETRY_MS = 30_000;
const RECOVER_GIVE_UP_MS = 10 * 60_000;
const OWN_BOT_WAIT_MS = 3 * 60_000;    // how long the server's own bot gets to come online before another one may speak
const TRANSLATION_DOWN_NOTICE = 'Translated captions are unavailable right now; captions will be in English only.';

const DEFAULTS = {
    enabled: 1,
    caption_channel_id: null,
    live_captions: 1,
    caption_style: 'webhook',
    skip_filler: 1,
    post_transcript: 1,
    transcript_channel_id: null,
    summary: 0,
    model: 'fast',
    starter_role_id: null,
    retention_days: 30,
};

const configCache = new Map();      // guildId -> { value, expires }
const optOuts = createOptOutState();   // userIds, loaded at init and kept in step by setOptOut() (and the cache bus)
const OPTOUT_RETRY_MS = 30_000;
let optOutRetryAt = 0;
let cleanupTimer = null;

const sessions = new Map();         // guildId -> Session
const starting = new Set();         // guildIds with a start under way (automatic captions and a restart can meet)
const interrupted = new Map();      // guildId -> row of a session a restart ended and nothing has picked up yet
/** end_reason of a session a person ended on purpose (/voice transcribe stop, /voice disconnect). */
const BY_HAND = ['stopped', 'disconnected'];

const truthy = v => v === 1 || v === true || v === '1';

/**
 * The server's settings as they are now, or an error when they cannot be read: for what must not rest on a guess, such as
 * which channel a transcript may go to.
 */
export async function readTranscriptionConfig(guildId) {
    const value = { ...DEFAULTS };
    const [rows] = await pool.execute('SELECT * FROM voice_transcription_config WHERE guild_id = ?', [guildId]);
    if (rows[0]) for (const [k, v] of Object.entries(rows[0])) if (v !== null && v !== undefined) value[k] = v;
    configCache.set(guildId, { value, expires: Date.now() + CONFIG_TTL_MS });
    return value;
}

export async function getTranscriptionConfig(guildId) {
    const hit = configCache.get(guildId);
    if (hit && hit.expires > Date.now()) return hit.value;
    try {
        return await readTranscriptionConfig(guildId);
    } catch (err) {
        logger.warn(`[Transcribe] Could not read config for ${guildId}: ${err.message}`);
    }
    const value = { ...DEFAULTS };
    configCache.set(guildId, { value, expires: Date.now() + CONFIG_TTL_MS });
    return value;
}

function invalidateTranscriptionConfigInProcess(guildId) {
    configCache.delete(guildId);
}

async function loadOptOuts() {
    if (optOuts.loaded) return;
    try {
        const [rows] = await pool.execute('SELECT user_id FROM voice_transcription_optouts');
        optOuts.load(rows.map(r => r.user_id));
    } catch (err) {
        logger.error(`[Transcribe] Could not load opt-outs: ${err.message}`);
        throw err;   // never transcribe without knowing who refused
    }
}

export function isOptedOut(userId) {
    return optOuts.has(userId);
}

/**
 * For the translation paths: true when the member opted out OR the opt-out list has never loaded in this
 * process (fail closed). While it has not loaded, a reload is retried at most every 30 seconds.
 */
export function isOptedOutStrict(userId) {
    if (!optOuts.loaded && Date.now() >= optOutRetryAt) {
        optOutRetryAt = Date.now() + OPTOUT_RETRY_MS;
        loadOptOuts().catch(() => {});
    }
    return optOuts.strict(userId);
}

function applyOptOutInProcess(userId, optedOut) {
    userId = String(userId);
    if (optedOut) {
        optOuts.add(userId);
        for (const session of sessions.values()) session.dropUser(userId);
    } else {
        optOuts.remove(userId);
    }
}

/** Opt a member out (or back in) everywhere. Takes effect on live sessions immediately. */
export async function setOptOut(userId, optedOut) {
    userId = String(userId);
    if (optedOut) {
        await pool.execute('INSERT IGNORE INTO voice_transcription_optouts (user_id) VALUES (?)', [userId]);
    } else {
        await pool.execute('DELETE FROM voice_transcription_optouts WHERE user_id = ?', [userId]);
    }
    applyOptOutInProcess(userId, optedOut);
    if (optedOut) await forgetSummaries(pool, userId).catch(err => logger.warn(`[Transcribe] Summaries of calls with ${userId} were not dropped: ${err.message}`));
    // Every other process (bot, custom-bot workers, dashboard) keeps its own copy of the list.
    publishInvalidate('core/voice-transcription-manager.js#applyOptOut', [userId, !!optedOut]);
}
registerInvalidator('core/voice-transcription-manager.js#applyOptOut', applyOptOutInProcess);

/** May this member start/stop sessions here? */
export async function canControl(member) {
    if (!member) return false;
    if (member.permissions?.has(PermissionFlagsBits.ManageGuild)) return true;
    const cfg = await getTranscriptionConfig(member.guild.id);
    return !!cfg.starter_role_id && member.roles?.cache?.has(String(cfg.starter_role_id));
}

class Session {
    constructor({ client, channel, connection, created, config, translation = null, captionChannel, starter, rowId, summary = false, maxMs = MAX_SESSION_MS }) {
        this.client = client;
        this.guild = channel.guild;
        this.channel = channel;
        this.connection = connection;
        this.createdConnection = created;
        this.config = config;
        this.translation = translation;         // { languages } when translated captions are on, else null
        this.captionChannel = captionChannel;
        this.starter = starter;
        this.rowId = rowId;
        this.summary = summary;                 // one is written when it ends, and people are told so
        this.startedAt = Date.now();
        this.segments = [];                     // { offsetMs, name, text, userId }
        this.postQueue = createPostQueue();     // keeps captions in speech order while translations resolve
        this.pending = new Set();               // in-flight transcriptions
        this.captions = truthy(config.live_captions) && captionChannel
            ? new CaptionPoster({ channel: captionChannel, client, style: config.caption_style })
            : null;
        this.settingsCheckedAt = Date.now();    // the translation settings were just read by startSession
        this.settingsCheck = null;
        this.multiAvailable = !!translation;    // checked again with the settings
        this.parakeetAvailable = false;         // set by startSession, checked again with the settings
        this.notified = new Set([starter.id]);
        this.emptySince = null;
        this.stopping = false;

        this.receiver = new VoiceReceiver(connection);
        this.receiver.on('unsubscribedAudio', userId => this.onSpeakingStart(userId));
        // Pipeline counters, so "captions aren't appearing" can be traced to the stage that stops.
        this.phraseStats = { phrases: 0, tooShort: 0, tooQuiet: 0, transcribed: 0, empty: 0, failed: 0, undecodable: 0 };
        // From the end of a phrase to its caption being queued for Discord: the delay people notice.
        this.latency = { count: 0, totalMs: 0, maxMs: 0 };
        this.prefsCache = new Map();            // userId -> { at, prefs }
        this.audienceCache = null;              // { at, list }
        this.maxTimer = setTimeout(() => stopSession(this.guild.id, 'time_limit'), maxMs);
        this.healthTimer = setTimeout(() => this.healthCheck(), 30_000);
    }

    /** One line describing where audio stops, for /voice transcribe status and the logs. */
    diagnostics() {
        const r = this.receiver.stats, p = this.phraseStats;
        return `udp ${r.udpPackets}, opus ${r.opusPackets}, unmapped ${r.unmappedPackets}, mapped ${r.mappedPackets}, `
            + `decrypted ${r.pushedPackets}, decrypt-fail ${this.receiver.decryptFailures}, speakers known ${this.receiver.tracker.map.size} · `
            + `phrases ${p.phrases} (short ${p.tooShort}, quiet ${p.tooQuiet}, undecodable frames ${p.undecodable}), `
            + `transcribed ${p.transcribed}, empty ${p.empty}, failed ${p.failed}`
            + (this.latency.count ? ` · caption delay avg ${(this.latency.totalMs / this.latency.count / 1000).toFixed(1)} s, max ${(this.latency.maxMs / 1000).toFixed(1)} s` : '');
    }

    /** Thirty seconds in, say plainly in the log if audio is not making it through. */
    healthCheck() {
        if (this.stopping) return;
        const r = this.receiver.stats;
        const humans = peopleIn(this.guild, this.channel.id).length;
        let problem = null;
        if (r.udpPackets === 0) problem = 'no voice packets at all (bot deafened, or not really connected?)';
        else if (r.mappedPackets === 0 && r.unmappedPackets > 0) problem = 'packets arrive but no speaker is identified (SSRC announcements missed)';
        else if (r.mappedPackets > 0 && r.pushedPackets === 0) problem = 'packets identified but none decrypt (transport/DAVE)';
        if (problem && humans > 0) logger.warn(`[Transcribe] Session ${this.rowId} in ${this.guild.id}: ${problem} — ${this.diagnostics()}`);
        else logger.info(`[Transcribe] Session ${this.rowId} health: ${this.diagnostics()}`);
    }

    dropUser(userId) {
        const stream = this.receiver.subscriptions.get(userId);
        if (stream) {
            stream.optedOut = true;
            stream.destroy();
        }
    }

    onSpeakingStart(userId) {
        if (this.stopping || isOptedOut(userId) || this.receiver.isSubscribed(userId)) return;
        const state = this.guild.voiceStates.cache.get(userId);
        if (state?.channelId !== this.channel.id || isBotState(state, this.client)) return;   // other bots are music, not people

        const startedAt = Date.now();
        const stream = this.receiver.subscribe(userId, { silenceMs: SILENCE_END_MS, maxMs: MAX_PHRASE_MS });
        const decoder = new OpusEncoder(48000, 2);
        const chunks = [];
        let decodeErrors = 0;

        stream.on('data', packet => {
            if (stream.optedOut || isOptedOut(userId)) return;
            try { chunks.push(decoder.decode(packet)); }
            catch { decodeErrors++; this.phraseStats.undecodable++; }   // one corrupt frame is not the sentence
        });
        stream.once('end', () => {
            if (stream.optedOut || isOptedOut(userId) || !chunks.length) return;
            const endedAt = Date.now();
            const job = this.speaker(userId).then(who => who && this.transcribePhrase(who, startedAt, Buffer.concat(chunks), endedAt))
                .catch(err => { this.phraseStats.failed++; logger.warn(`[Transcribe] Phrase failed in ${this.guild.id}: ${err.message}`); })
                .finally(() => this.pending.delete(job));
            this.pending.add(job);
            if (decodeErrors > 5) logger.debug(`[Transcribe] ${decodeErrors} undecodable frames from ${userId}`);
        });
        stream.once('error', err => logger.debug(`[Transcribe] Stream error for ${userId}: ${err.message}`));
    }

    /** Whose phrase this is. Somebody who has only listened for a while may have to be looked up; the audio does not wait. */
    async speaker(userId) {
        return this.guild.members.cache.get(userId)
            ?? await this.guild.members.fetch(userId).catch(() => this.client.users?.cache?.get(userId) ?? null);
    }

    async transcribePhrase(member, startedAt, pcm48kStereo, endedAt = Date.now()) {
        this.phraseStats.phrases++;
        const durationMs = Math.round((pcm48kStereo.length / 4 / 48000) * 1000);
        if (durationMs < MIN_PHRASE_MS) { this.phraseStats.tooShort++; return; }
        const mono = downmixTo16kMono(pcm48kStereo);
        if (rmsLevel(mono) < MIN_RMS) { this.phraseStats.tooQuiet++; return; }

        await this.refreshSettings();
        // A member's saved language is passed to whisper instead of auto-detecting a short phrase, and decides the
        // model: German through the English-only model comes out as unrelated English (phraseWhisper).
        const prefs = await this.userPrefs(member.id);
        const route = phraseWhisper({
            translating: !!this.translation, savedLanguage: prefs.language, multiAvailable: this.multiAvailable,
            model: this.config.model, englishModel: this.config.english_model,
            parakeetAvailable: this.parakeetAvailable, serverLanguages: this.translation?.languages ?? [],
        });
        const whisperLang = route.whisperLang;
        const text = route.model === 'multilingual'
            ? (await transcribePcmDetailed(mono, 'multilingual', { language: route.language })).text
            : await transcribePcm(mono, route.model);
        // Claim this phrase's place in the posting order the moment transcription returns, so a later
        // phrase with a faster translation can never post ahead of it.
        const slot = this.translation ? this.postQueue.claim() : null;
        try {
            if (!text) { this.phraseStats.empty++; return; }
            if (isOptedOut(member.id)) return;
            this.phraseStats.transcribed++;

            const name = displayNameFor(member);
            const offsetMs = Math.max(0, startedAt - this.startedAt);
            this.segments.push({ offsetMs, name, text, userId: member.id });

            pool.execute(
                'INSERT INTO voice_transcription_segments (session_id, user_id, display_name, offset_ms, duration_ms, text) VALUES (?, ?, ?, ?, ?, ?)',
                [this.rowId, member.id, name.slice(0, 100), offsetMs, durationMs, text]
            ).catch(err => logger.warn(`[Transcribe] Could not store segment: ${err.message}`));

            // Filler ("mm-hmm", "yeah") stays in the transcript but not in the live channel — it is most
            // of what a conversation produces and all of what makes captions unreadable.
            if (this.captions && !(truthy(this.config.skip_filler) && isFiller(text))) {
                const { lang: detected, translations } = this.translation && !prefs.opted_out && !isOptedOutStrict(member.id)
                    ? await this.translateCaption(text, whisperLang, prefs.language)
                    : { lang: null, translations: [] };
                if (slot) await slot.turn;
                if (isOptedOut(member.id)) return;
                this.captions.add({ name, avatarURL: member.displayAvatarURL({ size: 128 }), text, translations });
                const waited = Date.now() - endedAt;
                this.latency.count++; this.latency.totalMs += waited; this.latency.maxMs = Math.max(this.latency.maxMs, waited);
                this.speakTranslated(member, detected, translations);
            }
        } finally {
            slot?.done();
        }
    }

    /** Say something in the voice channel's own chat and in the caption channel. Never throws, never pings. */
    async tellChannels(content) {
        const channels = [this.channel, this.captionChannel].filter(Boolean);
        for (const ch of new Map(channels.map(c => [c.id, c])).values()) {
            await ch.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
        }
    }

    /**
     * Read the server's translation settings again at most every SETTINGS_REFRESH_MS, so translated captions turned
     * on (or off) on the dashboard during a session apply to it, instead of only to the next session.
     */
    async refreshSettings() {
        if (Date.now() - this.settingsCheckedAt < SETTINGS_REFRESH_MS) return;
        this.settingsCheck ??= (async () => {
            try {
                const { getTranslationConfig } = await import('./translate/config.js');
                const tc = await getTranslationConfig(this.guild.id);
                this.multiAvailable = await whisperAvailable('multilingual');
                this.parakeetAvailable = await whisperAvailable('parakeet');
                const want = !!(tc?.enabled && tc.voice_captions && this.captions && (this.multiAvailable || this.parakeetAvailable));
                const was = !!this.translation;
                this.translation = want
                    ? { languages: tc.languages, voice_speak: !!tc.voice_speak, voice_speak_language: tc.voice_speak_language || 'en' }
                    : null;
                if (want !== was) logger.info(`[Transcribe] Translated captions turned ${want ? 'on' : 'off'} during session ${this.rowId} in ${this.guild.id}`);
                if (want && !was) await this.tellChannels(TRANSLATED_NOW_NOTICE);
            } catch (err) {
                logger.debug(`[Transcribe] Could not re-read translation settings for ${this.guild.id}: ${err.message}`);
            } finally {
                this.settingsCheckedAt = Date.now();
                this.settingsCheck = null;
            }
        })();
        await this.settingsCheck;
    }

    /** A member's saved translation language and opt-out, read at most every SETTINGS_REFRESH_MS. */
    async userPrefs(userId) {
        const hit = this.prefsCache.get(userId);
        if (hit && Date.now() - hit.at < SETTINGS_REFRESH_MS) return hit.prefs;
        let prefs = {};
        try {
            const { getUserPrefs } = await import('./translate/config.js');
            prefs = (await getUserPrefs(userId)) || {};
        } catch (err) {
            logger.debug(`[Transcribe] Could not read translation prefs for ${userId}: ${err.message}`);
        }
        this.prefsCache.set(userId, { at: Date.now(), prefs });
        return prefs;
    }

    /** The languages this call's captions are translated into (audienceLanguages), re-read with the settings. */
    async audience(languages) {
        if (this.audienceCache && Date.now() - this.audienceCache.at < SETTINGS_REFRESH_MS && this.audienceCache.of === languages) {
            return this.audienceCache.list;
        }
        const ids = peopleIn(this.guild, this.channel.id).map(s => s.id);
        const saved = await Promise.all(ids.map(id => this.userPrefs(id).then(p => (p.opted_out ? undefined : p.language ?? null))));
        const speak = this.translation?.voice_speak ? this.translation.voice_speak_language : null;
        const list = audienceLanguages(languages, saved.filter(l => l !== undefined), speak);
        this.audienceCache = { at: Date.now(), of: languages, list };
        return list;
    }

    /**
     * Read the phrase aloud in the server's speak language when that is on. Fire and forget: a caption is
     * never held up by speech, and no failure here may reach the caller.
     */
    speakTranslated(member, detected, translations) {
        const { voice_speak, voice_speak_language } = this.translation ?? {};
        if (!voice_speak || !voice_speak_language || !detected || detected === voice_speak_language) return;
        const hit = translations.find(t => t.lang === voice_speak_language);
        if (!hit) return;
        import('./translate/voice-speak.js')
            .then(({ speakTranslation }) => speakTranslation({
                guild: this.guild, channel: this.channel, text: hit.text,
                lang: voice_speak_language, detected, authorId: member.id,
            }))
            .catch(err => logger.debug(`[Transcribe] Spoken translation failed in ${this.guild.id}: ${err.message}`));
    }

    /** Detected language and translations of one phrase into the other server languages. Always resolves; no translations on trouble. */
    async translateCaption(text, whisperLang, savedLanguage = null) {
        try {
            const { translate, detect } = (await import('./translate/translator.js'));
            const { languages } = this.translation;
            const work = (async () => {
                const lang = await resolveLanguage(text, whisperLang, languages, detect, savedLanguage);
                const translations = await translationsFor(text, lang, await this.audience(languages),
                    (t, o) => translate(t, { ...o, guildId: this.guild.id, priority: 'background', bucket: 'voice' }),
                    { speakLang: this.translation.voice_speak ? this.translation.voice_speak_language : null });
                return { lang, translations };
            })();
            let timer;
            const timeout = new Promise(r => { timer = setTimeout(() => r({ lang: null, translations: [] }), TRANSLATE_TIMEOUT_MS); });
            return await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
        } catch (err) {
            logger.debug(`[Transcribe] Caption translation failed in ${this.guild.id}: ${err.message}`);
            return { lang: null, translations: [] };
        }
    }

    async noticeJoin(member) {
        if (this.notified.has(member.id) || member.user.bot) return;
        this.notified.add(member.id);
        const content = joinNotice({ name: displayNameFor(member), optedOut: isOptedOut(member.id), translated: !!this.translation, summary: this.summary });
        await this.channel.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
    }

    /** The server's settings as they are now, or null when they cannot be read after a few tries. */
    async settingsNow() {
        for (let attempt = 1; ; attempt++) {
            try { return await readTranscriptionConfig(this.guild.id); }
            catch (err) {
                if (attempt < SETTINGS_TRIES) { await new Promise(r => setTimeout(r, SETTINGS_RETRY_MS)); continue; }
                logger.warn(`[Transcribe] The settings of ${this.guild.id} could not be read at the end of session ${this.rowId}, so its transcript is stored and not posted: ${err.message}`);
                return null;
            }
        }
    }

    /** @returns {Promise<string|null>} what became of the transcript (core/voice-transcript.js STATES) */
    async stop(reason) {
        if (this.stopping) return null;
        this.stopping = true;
        clearTimeout(this.maxTimer);
        clearTimeout(this.healthTimer);
        // Written down before anything else happens: should the bot restart while the last phrases are finished, the next
        // start posts the transcript and never brings the captions back (core/voice-transcription-restore.js).
        await persist(logger, `That session ${this.rowId} was stopped`,
            () => pool.execute('UPDATE voice_transcription_sessions SET end_reason = ? WHERE id = ? AND ended_at IS NULL', [reason, this.rowId]));

        // Finish every open phrase so the last thing said still makes the transcript.
        for (const stream of this.receiver.subscriptions.values()) stream.finish?.();
        await new Promise(r => setTimeout(r, 200));
        await Promise.race([
            Promise.allSettled([...this.pending]),
            new Promise(r => setTimeout(r, DRAIN_TIMEOUT_MS)),
        ]);
        this.receiver.destroy();
        await this.captions?.close();

        // The channel for the transcript may have been changed, or posting switched off, while the session ran: only the
        // settings as they are now count. When they cannot be read, it is not posted, also not later: staff do that by hand.
        const endedAt = new Date();
        const config = await this.settingsNow();
        const segments = this.segments.filter(s => !isOptedOut(s.userId));   // as core/voice-transcript.js loadPhrases does
        let transcript = stateFor(config, segments.length);
        await persist(logger, `The end of session ${this.rowId}`,   // a later try stores what has become of the transcript by then
            () => closeSession(pool, { id: this.rowId, endedAt, reason, count: segments.length, state: transcript }));
        transcript = await deliverTranscript({
            db: pool, logger, guild: this.guild, config, captions: this.captionChannel, id: this.rowId,
            summary: summaryLine({ where: this.channel, id: this.rowId, reason, minutes: Math.max(1, Math.round((Date.now() - this.startedAt) / 60000)), count: segments.length }),
            info: {
                channelName: this.channel.name, guildName: this.guild.name, id: this.rowId, startedAt: this.startedAt, endedAt: endedAt.getTime(),
                starterName: displayNameFor(this.starter, this.guild), reason, segments,
            },
        });
        await this.channel.send({ content: '⏹️ Transcription has stopped in this channel.', allowedMentions: { parse: [] } }).catch(() => {});

        // Stop listening. Leave unless something else still needs the voice session (music, camp, a
        // recording, the chat reader, 24/7 — core/music-leave-policy.js decides); otherwise hand it back
        // deafened so they carry on untouched. A running recording needs the bot to keep hearing.
        const player = this.client.player || global.player;
        const queue = player?.nodes?.get(this.guild.id);
        let left = false;
        if (queue) {
            try {
                const { leaveIfIdle } = await import('./music-leave-policy.js');
                left = await leaveIfIdle(queue, { reason: 'transcription ended', player });
            } catch (err) {
                logger.warn(`[Transcribe] Leave check failed in ${this.guild.id}: ${err.message}`);
            }
        }
        if (!left) {
            const { isRecording } = await import('./voice-recorder.js');
            if (!isRecording(this.guild.id)) redeafen(this.connection);
        }
        logger.info(`[Transcribe] Session ${this.rowId} ended in ${this.guild.id}: ${reason}, ${segments.length} segments, transcript ${transcript} — ${this.diagnostics()}`);
        return transcript;
    }
}

/** The row of a new session. caption_channel_id (migration 580) is where a restart finds the channel that was chosen. */
async function insertSession(guildId, channelId, starterId, captionChannelId) {
    try {
        const [res] = await pool.execute(
            'INSERT INTO voice_transcription_sessions (guild_id, voice_channel_id, starter_user_id, caption_channel_id) VALUES (?, ?, ?, ?)',
            [guildId, channelId, starterId, captionChannelId]);
        return res.insertId;
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
        const [res] = await pool.execute(
            'INSERT INTO voice_transcription_sessions (guild_id, voice_channel_id, starter_user_id) VALUES (?, ?, ?)',
            [guildId, channelId, starterId]);
        return res.insertId;
    }
}

/**
 * Start transcribing `channel`. resumedAfterMs: a restart ended the session that began that long ago, and this one goes on.
 * @returns {Promise<Session>}
 * @throws Error with a user-presentable message
 */
export async function startSession({ client, channel, starter, captionChannel = null, resumedAfterMs = 0 }) {
    const guildId = channel.guild.id;
    if (sessions.has(guildId)) {
        const s = sessions.get(guildId);
        throw new Error(`Already transcribing ${s.channel} — stop that first.`);
    }
    if (starting.has(guildId)) throw new Error('Captions are already starting here.');
    starting.add(guildId);
    try {
        return await openSession({ client, channel, starter, captionChannel, resumedAfterMs });
    } finally {
        starting.delete(guildId);
    }
}

async function openSession({ client, channel, starter, captionChannel, resumedAfterMs }) {
    const guildId = channel.guild.id;
    const config = await readTranscriptionConfig(guildId).catch((err) => {
        logger.warn(`[Transcribe] Could not read the settings of ${guildId} for a start: ${err.message}`);
        throw new Error('The transcription settings could not be read. Try again in a minute.');
    });
    if (!truthy(config.enabled)) throw new Error('Transcription is turned off for this server on the dashboard.');

    const me = channel.guild.members.me;
    const perms = me ? channel.permissionsFor(me) : null;
    if (!perms?.has(PermissionFlagsBits.Connect)) throw new Error(`I don't have permission to join ${channel}.`);

    let model = config.model === 'accurate' ? 'accurate' : 'fast';
    const englishModel = model;   // members who saved English stay on it even with translated captions
    const captionStyle = config.caption_style === 'compact' ? 'compact' : 'webhook';

    const resolve = id => (id ? channel.guild.channels.cache.get(String(id)) ?? null : null);
    const captions = resolve(config.caption_channel_id) ?? captionChannel;

    // Translated captions: read the server's translation settings once. If the multilingual whisper
    // is down, caption in the guild's own model instead and say so once.
    let translation = null;
    let translationDown = false;
    try {
        const { getTranslationConfig } = await import('./translate/config.js');
        const tc = await getTranslationConfig(guildId);
        if (tc?.enabled && tc.voice_captions && truthy(config.live_captions) && captions?.isTextBased?.()) {
            // Parakeet or multilingual whisper: either can hear the languages (phraseWhisper picks per phrase).
            const multi = await whisperAvailable('multilingual');
            if (multi || await whisperAvailable('parakeet')) {
                translation = { languages: tc.languages, voice_speak: !!tc.voice_speak, voice_speak_language: tc.voice_speak_language || 'en' };
                model = multi ? 'multilingual' : 'parakeet';
            } else {
                translationDown = true;
            }
        }
    } catch (err) {
        logger.warn(`[Transcribe] Could not read translation config for ${guildId}: ${err.message}`);
    }

    if (!(await whisperAvailable(model))) {
        throw new Error('The speech-to-text service is offline right now. Try again shortly.');
    }
    await loadOptOuts();
    await ensureSodium();

    if (truthy(config.live_captions) && !captions?.isTextBased?.()) {
        throw new Error('No caption channel is set. Pick one on the dashboard or run the command from the channel captions should go to.');
    }

    // A recording holds the voice session: transcribe alongside it in that channel, never drag it elsewhere.
    const { getRecording } = await import('./voice-recorder.js');
    const recording = getRecording(guildId);
    if (recording && !recording.stopping && recording.channel?.id && recording.channel.id !== channel.id) {
        throw new Error(`A voice recording is running in ${recording.channel} — transcribe there, or stop the recording first.`);
    }

    const { connection, created } = await acquireVoice(client, channel, { selfDeaf: false, allowMove: true });

    const rowId = await insertSession(guildId, channel.id, starter.id, captions?.id ?? null);
    const summary = truthy(config.summary) && await promiseSummary(pool, rowId).catch(() => false);

    const session = new Session({
        client, channel, connection, created, config: { ...config, model, english_model: englishModel, caption_style: captionStyle }, translation,
        captionChannel: captions, starter, rowId, summary,
        maxMs: Math.max(60_000, MAX_SESSION_MS - resumedAfterMs),
    });
    // Members who saved another language are heard by the multilingual model even without translated captions.
    if (!translation) session.multiAvailable = await whisperAvailable('multilingual');
    session.parakeetAvailable = await whisperAvailable('parakeet');
    sessions.set(guildId, session);

    if (session.receiver.needsFreshNetworking) {
        // This connection's speaker announcements happened before anything was tracking them.
        // A fresh voice session makes Discord announce everyone again (a sub-second audio blip).
        logger.info(`[Transcribe] Refreshing voice networking in ${guildId} so speakers are re-announced`);
        connection.configureNetworking();
        await waitReady(connection).catch(err => logger.warn(`[Transcribe] Voice refresh did not settle: ${err.message}`));
    }

    await session.tellChannels(startNotice({ channel, starter: displayNameFor(starter, channel.guild), sessionId: rowId, translated: !!translation, summary, resumed: resumedAfterMs > 0 }));

    if (translationDown && captions) {
        await captions.send({ content: TRANSLATION_DOWN_NOTICE, allowedMentions: { parse: [] } }).catch(() => {});
    }

    logger.info(`[Transcribe] Session ${rowId} started in ${guildId} #${channel.name} by ${starter.id} (model ${model})`);
    return session;
}

/** Ends the running session. @returns {Promise<false|{ transcript: string|null }>} false when none runs; see STATES */
export async function stopSession(guildId, reason = 'stopped') {
    const session = sessions.get(guildId);
    if (!session) return false;
    sessions.delete(guildId);
    try {
        return { transcript: await session.stop(reason) };
    } catch (err) {
        logger.error(`[Transcribe] Error stopping session in ${guildId}: ${err.message}`, { stack: err.stack });
    }
    return { transcript: null };
}

export function getSession(guildId) {
    return sessions.get(guildId) ?? null;
}

/** The session a restart just ended here and that would go on in a moment (its row), or null. */
export function getInterrupted(guildId) {
    return interrupted.get(String(guildId)) ?? null;
}

/** Somebody stops captions right after a restart, before they came back: they do not. The transcript is still posted. */
export async function cancelInterrupted(guildId, reason = 'stopped') {
    const row = interrupted.get(String(guildId));
    if (!row) return false;
    row.cancelled = reason;
    await pool.execute('UPDATE voice_transcription_sessions SET end_reason = ? WHERE id = ? AND ended_at IS NULL', [reason, row.id])
        .catch(err => logger.warn(`[Transcribe] Could not note that session ${row.id} was stopped: ${err.message}`));
    return true;
}

/** Did a person end this server's last session on purpose? Throws when that cannot be read. */
export async function lastStoppedByHand(guildId) {
    const [rows] = await pool.execute('SELECT end_reason FROM voice_transcription_sessions WHERE guild_id = ? ORDER BY id DESC LIMIT 1', [guildId]);
    return BY_HAND.includes(rows[0]?.end_reason);
}

/**
 * voiceStateUpdate hook: join notices, auto-stop when the bot is pulled out or the room empties,
 * and keep the bot undeafened if something else (music, camp) re-deafened it mid-session.
 */
export async function handleVoiceStateUpdate(oldState, newState) {
    const guildId = newState.guild?.id;
    const session = guildId && sessions.get(guildId);
    if (!session || session.stopping) return;
    const botId = newState.client.user?.id;

    if (newState.id === botId) {
        if (!newState.channelId || newState.channelId !== session.channel.id) {
            return stopSession(guildId, 'bot_moved');
        }
        if (newState.selfDeaf) {
            try { session.connection.rejoin({ channelId: session.channel.id, selfDeaf: false, selfMute: false }); } catch {}
        }
        return;
    }

    if (newState.channelId === session.channel.id && oldState.channelId !== session.channel.id && newState.member) {
        session.noticeJoin(newState.member);
    }
    if (oldState.channelId === session.channel.id && newState.channelId !== session.channel.id) {
        session.receiver.subscriptions.get(newState.id)?.finish();
    }

    const humans = peopleIn(session.guild, session.channel.id).length;
    if (humans === 0 && !session.emptySince) {
        session.emptySince = Date.now();
        setTimeout(() => {
            const s = sessions.get(guildId);
            if (s === session && s.emptySince && peopleIn(s.guild, s.channel.id).length === 0) stopSession(guildId, 'channel_empty');
        }, EMPTY_STOP_MS);
    } else if (humans > 0) {
        session.emptySince = null;
    }
}

/** Delete transcripts past each guild's retention period. */
async function purgeExpired() {
    try {
        const [res] = await pool.execute(`
            DELETE seg FROM voice_transcription_segments seg
            JOIN voice_transcription_sessions s ON s.id = seg.session_id
            LEFT JOIN voice_transcription_config c ON c.guild_id = s.guild_id
            WHERE ${PAST_KEEPING}`);
        const [res2] = await pool.execute(`
            DELETE s FROM voice_transcription_sessions s
            LEFT JOIN voice_transcription_config c ON c.guild_id = s.guild_id
            WHERE s.ended_at IS NOT NULL AND ${PAST_KEEPING}`);
        if (res.affectedRows || res2.affectedRows) {
            logger.info(`[Transcribe] Retention purge removed ${res.affectedRows} segments, ${res2.affectedRows} sessions`);
        }
    } catch (err) {
        logger.warn(`[Transcribe] Retention purge failed: ${err.message}`);
    }
}

/** The client that serves this guild here, once it is online: the server's own bot, or after a while any bot in it. */
function clientFor(guildId, botId, waitedMs, fallback) {
    const bm = global.botManager;
    const online = c => (c && !c.isRemote && c.isReady?.() && c.guilds?.cache?.has(guildId) ? c : null);
    const own = botId ? online(bm?.getClient?.(botId)) : null;
    if (own || (botId && waitedMs < OWN_BOT_WAIT_MS)) return own;
    return online(bm ? bm.getLocalClientForGuild?.(guildId) : fallback);
}

/** Sessions the last run left open (a restart kills them without stop()): core/voice-transcription-restore.js. */
async function recoverInterrupted(client) {
    // Only sessions of guilds whose bot runs in THIS process (reliability phase 3: a custom-bot worker restarting must
    // not end the bot process's live sessions, nor the other way round). Without workers that is every session.
    const { ownedGuildPredicate } = await import('./bot-workers.js');
    const owns = await ownedGuildPredicate({ db: pool });
    const [open] = await pool.execute('SELECT * FROM voice_transcription_sessions WHERE ended_at IS NULL');
    const mine = open.filter((r) => owns(r.guild_id));
    if (!mine.length) return;
    let rows = mine;
    for (const row of rows) interrupted.set(String(row.guild_id), row);
    const done = row => { if (interrupted.get(String(row.guild_id)) === row) interrupted.delete(String(row.guild_id)); };
    logger.info(`[Transcribe] ${rows.length} session(s) were interrupted by the restart: ${rows.map(r => r.id).join(', ')}`);
    const [bots] = await pool.query('SELECT guild_id, bot_id FROM guild_bot_mapping WHERE guild_id IN (?)', [rows.map(r => r.guild_id)]).catch(() => [[]]);
    const botOf = new Map(bots.map(b => [String(b.guild_id), String(b.bot_id)]));
    const since = Date.now();
    const pass = async () => {
        try {
            rows = await recoverSessions(rows, {
                db: pool, logger, now: Date.now, readConfig: readTranscriptionConfig, getSession, mayStart: canControl, startSession, stopSession, nameOf: displayNameFor, done,
                clientFor: guildId => clientFor(guildId, botOf.get(guildId) ?? null, Date.now() - since, client),
            });
            if (!rows.length) return;
            if (Date.now() - since > RECOVER_GIVE_UP_MS) {
                logger.warn(`[Transcribe] ${rows.length} interrupted session(s) could not be picked up; closing them without posting anything`);
                const again = await closeAbandoned(rows, { db: pool, logger, readConfig: readTranscriptionConfig });
                rows.filter(r => !again.includes(r)).forEach(done);
                rows = again;
                if (!rows.length) return;
            }
        } catch (err) { logger.warn(`[Transcribe] Picking up interrupted sessions failed: ${err.message}`); }
        setTimeout(pass, RECOVER_RETRY_MS).unref?.();
    };
    setTimeout(pass, RECOVER_FIRST_MS).unref?.();
}

/** Once per process: opt-outs, sessions a restart interrupted, the retention sweep, the summaries. */
export async function initTranscription({ client = null } = {}) {
    if (cleanupTimer) return;
    await loadOptOuts().catch(() => {});
    await recoverInterrupted(client).catch(err => logger.warn(`[Transcribe] Could not look for interrupted sessions: ${err.message}`));
    await purgeExpired();
    cleanupTimer = setInterval(purgeExpired, 60 * 60_000);
    cleanupTimer.unref?.();
    startSummaries({
        db: pool, logger, readConfig: readTranscriptionConfig,
        ownerLive: async () => (await import('./highlights/index.js')).ownerLiveQuery(pool),
        guildHere: guildId => clientFor(guildId, null, 0, client)?.guilds.cache.get(guildId) ?? null,
    });
}

export { Session as _SessionForTests };

export default {
    startSession, stopSession, getSession, getInterrupted, cancelInterrupted, lastStoppedByHand, setOptOut, isOptedOut, isOptedOutStrict, canControl,
    getTranscriptionConfig, readTranscriptionConfig, invalidateTranscriptionConfig, handleVoiceStateUpdate, initTranscription,
};

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateTranscriptionConfig(...args) { const r = invalidateTranscriptionConfigInProcess(...args); publishInvalidate('core/voice-transcription-manager.js#invalidateTranscriptionConfig', args); return r; }
registerInvalidator('core/voice-transcription-manager.js#invalidateTranscriptionConfig', invalidateTranscriptionConfigInProcess);
