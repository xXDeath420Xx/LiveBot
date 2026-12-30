/*
 * Chat-to-voice: read a text channel aloud in voice with the Piper voices the AI DJ uses.
 *
 * One row per guild in voice_reader_config:
 *   text_channels     channels to read. EMPTY means "each voice channel's own built-in chat is
 *                     read into that voice channel" — the natural default, no setup beyond enabling.
 *   voice_channel_id  where to speak when follow_author is off (or the author isn't in voice).
 *   follow_author     speak in the voice channel the author is sitting in.
 *   require_in_voice  only read people who are actually in the target voice channel, so someone
 *                     outside can't talk into a room they aren't in.
 *
 * Pinned (/voice join, core/voice-pin.js): the reader speaks only in the pinned channel. A message that would
 * be read into another voice channel is skipped when its author sits in another voice channel (or it was posted
 * in another voice channel's chat), because the people in the pinned room would hear someone who isn't there.
 * A message whose author is in no voice channel and would have gone to the server's reader channel
 * (voice_channel_id, require_in_voice off) is read into the pinned channel instead. The idle and alone leave
 * timers are off while pinned; the pin has its own (everyone gone for 30 s).
 *
 * The reader never talks over music. It borrows the guild's shared voice connection
 * (core/voice-connection-share.js) only while nothing else is playing, then hands it straight
 * back to whatever audio player had it — discord-player subscribes its player once and never
 * again, so failing to restore it would silence the next song.
 *
 * Voices are Piper's or Kokoro's (`kokoro_*`). A Kokoro message is spoken sentence by sentence as
 * each one is synthesised (utils/piper-worker.js synthesizeFastStream), so a long message starts
 * after its first sentence rather than after all of it.
 */

import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createAudioPlayer, createAudioResource } from 'discord-player';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getVoiceInfo } from '../utils/piper-tts.js';
import { synthesizeFastStream } from '../utils/piper-worker.js';

const { createChunkStream } = createRequire(import.meta.url)('../utils/kokoro-logic.cjs');
const unlinkQuietly = (file) => { fs.promises.unlink(file).catch(() => {}); };
import { speakableBody, speakableName } from '../utils/speech-text.js';
import { getConfig as getTtsConfig } from './tts-config.js';
import { displayNameFor } from '../utils/display-name.js';
import { acquireVoice, getGuildConnection, isConnectionBusy } from './voice-connection-share.js';
import { getSession as getTranscriptionSession, isOptedOut } from './voice-transcription-manager.js';
import { PLACES, canSpeakNow, voiceRules, _setPersonalVoiceDepsForTests } from './voice-clone/personal-voices.js';
import { getPin, isPinned } from './voice-pin.js';
import { peopleIn } from './voice-people.js';
import { channelName } from './hidden-channels.js';
import { blockedWordIn } from './word-filter.js';
import { getUserSpokenName, getUserVoice, setUserSpokenName, setUserVoice } from './spoken-names.js';

/** Tests: replace the record of a voice made from a real person (core/voice-clone/personal-voices.js voiceRules). */
export function setOwnVoiceRulesForTests(fn) { _setPersonalVoiceDepsForTests({ rules: fn }); }
// A typed command is never read aloud (core/prefix-command-manager.js#isCommandMessage). Loaded on first use:
// that module pulls in the whole command layer. Tests swap it.
let commandCheck = async (message) => (await import('./prefix-command-manager.js')).isCommandMessage(message);
export function setCommandCheckForTests(fn) { commandCheck = fn; }

const CONFIG_TTL_MS = 60_000;
const MAX_QUEUE = 8;
const DELETE_GRACE_MS = 1_200;       // let automod remove a message before we read it out
const NAME_REPEAT_WINDOW_MS = 30_000;
const PLAY_TIMEOUT_MS = 45_000;
const IDLE_LEAVE_MS = 5 * 60_000;    // leave a connection the reader opened after this long with nothing to say
const ALONE_LEAVE_MS = 15_000;       // ...or this soon after everyone else has left the channel
const REACT_SPEAKING = '🗣️';
const REACT_DONE = '🙊';

const DEFAULTS = {
    enabled: 0,
    text_channels: null,
    voice_channel_id: null,
    follow_author: 1,
    voice: null,
    read_names: 1,
    chosen_names: 1,
    require_in_voice: 1,
    max_length: 600,
    allowed_roles: null,
    skip_links: 1,
    reactions: 1,
};

const configCache = new Map();       // guildId -> { value, expires }
const guildState = new Map();        // guildId -> { queue: [], busy, player, lastQueued, lastQueuedAt }

const truthy = v => v === 1 || v === true || v === '1';

function idList(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v.map(String);
    const s = String(v).trim();
    if (s.startsWith('[')) { try { return JSON.parse(s).map(String); } catch { return []; } }
    return s.split(',').map(x => x.trim()).filter(Boolean);
}

export { getUserSpokenName, getUserVoice, setUserSpokenName, setUserVoice };

export async function getReaderConfig(guildId) {
    const hit = configCache.get(guildId);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = { ...DEFAULTS };
    try {
        const [rows] = await pool.execute('SELECT * FROM voice_reader_config WHERE guild_id = ?', [guildId]);
        if (rows[0]) for (const [k, v] of Object.entries(rows[0])) if (v !== null && v !== undefined) value[k] = v;
    } catch (err) {
        logger.warn(`[VoiceReader] Could not read config for ${guildId}: ${err.message}`);
    }
    configCache.set(guildId, { value, expires: Date.now() + CONFIG_TTL_MS });
    return value;
}

function invalidateReaderConfigInProcess(guildId) {
    configCache.delete(guildId);
}

/**
 * The name somebody chose (/setnick), where it may be said: a server can have Discord names only ("Use the names members choose"
 * on the Voice chat reader page), and a name with a word its filter does not allow is never said there. Null: say the Discord name.
 */
export async function chosenNameIn(guildId, userId) {
    const name = await getUserSpokenName(userId);
    if (!name || !truthy((await getReaderConfig(guildId)).chosen_names)) return null;
    return await blockedWordIn(guildId, name).catch(() => null) ? null : name;
}

/** The chosen names of the people a message mentions: "Hi @xX_Kha0s_Xx" is read "Hi Otto". */
async function chosenNamesIn(message) {
    const ids = [...new Set([...message.content.matchAll(/<@!?(\d{17,20})>/g)].map((m) => m[1]))].slice(0, 20);
    return new Map(await Promise.all(ids.map(async (id) => [id, await chosenNameIn(message.guild.id, id)])));
}

/** Save selected columns (commands use this; the dashboard writes the same table). */
export async function saveReaderConfig(guildId, patch) {
    const allowed = Object.keys(DEFAULTS);
    const cols = Object.keys(patch).filter(k => allowed.includes(k));
    if (!cols.length) return;
    const values = cols.map(k => patch[k]);
    await pool.execute(
        `INSERT INTO voice_reader_config (guild_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
         ON DUPLICATE KEY UPDATE ${cols.map(k => `${k} = VALUES(${k})`).join(', ')}`,
        [guildId, ...values]
    );
    invalidateReaderConfig(guildId);
}

/**
 * Turn a Discord message into something worth hearing — see utils/speech-text.js for the rules
 * (fancy fonts, emoji, chat shorthand, line breaks as pauses, cut at sentence ends).
 */
export function speakableText(message, { skipLinks = true, maxLength = 600, names = null } = {}) {
    const guild = message.guild;
    return speakableBody(message.content, {
        skipLinks,
        maxLength,
        resolve: {
            user: id => names?.get(id) || displayNameFor(id, guild),
            role: id => guild?.roles?.cache?.get(id)?.name,
            channel: id => channelName(guild?.channels?.cache?.get(id), undefined),
        },
    });
}

/** The author's name as it should be said: the one they chose, else the cleaned display name. */
async function spokenNameFor(message) {
    const chosen = await chosenNameIn(message.guild.id, message.author.id);
    if (chosen) return chosen;
    return speakableName(displayNameFor(message.member ?? message.author, message.guild))
        || speakableName(message.author.globalName)
        || speakableName(message.author.username)
        || 'Someone';
}

// The connection/render/play primitives, looked up through one object so tests can swap them.
const speechDeps = { renderAudio, playOnce, acquireVoice, getGuildConnection, isConnectionBusy };
export function _setSpeechDepsForTests(over) { Object.assign(speechDeps, over); }
/** Tests: drop every guild's queue and state. */
export function _resetReaderForTests() { guildState.clear(); }
export const _readerStateForTests = (guildId) => stateFor(guildId);

function stateFor(guildId) {
    let s = guildState.get(guildId);
    if (!s) {
        s = { queue: [], busy: false, player: null, lastQueued: null, lastQueuedAt: 0, idleTimer: null, ownsConnection: false };
        guildState.set(guildId, s);
    }
    return s;
}

/**
 * Where should this message be spoken? Returns the voice channel, or null when it shouldn't be.
 */
function resolveTarget(message, config) {
    const guild = message.guild;
    const authorVoice = message.member?.voice?.channel ?? null;
    const readChannels = idList(config.text_channels);

    let target = null;
    if (readChannels.length) {
        if (!readChannels.includes(message.channel.id)) return null;
        target = truthy(config.follow_author) && authorVoice
            ? authorVoice
            : (config.voice_channel_id ? guild.channels.cache.get(String(config.voice_channel_id)) : null);
    } else if (message.channel.isVoiceBased?.()) {
        // No list configured: a voice channel's built-in chat is read into that voice channel.
        target = message.channel;
    }

    if (!target?.isVoiceBased?.()) return null;
    if (truthy(config.require_in_voice) && authorVoice?.id !== target.id) return null;
    return pinnedTarget(guild, target, authorVoice, message.channel);
}

/** While pinned, where the message goes instead (see the header): the pinned channel, or nowhere. */
export function pinnedTarget(guild, target, authorVoice, sourceChannel = null) {
    const pin = getPin(guild?.id);
    if (!pin || target.id === pin.channelId) return target;
    if (authorVoice && authorVoice.id !== pin.channelId) return null;            // they sit in another room
    if (sourceChannel?.isVoiceBased?.() && sourceChannel.id !== pin.channelId) return null;  // another room's chat
    const pinned = guild.channels?.cache?.get(pin.channelId);
    return pinned?.isVoiceBased?.() ? pinned : null;
}

const quietIn = new Set();           // servers where the reader keeps quiet for now
/** While a music quiz plays its songs nothing is read aloud: that would be every guess, and the next song would wait for it. */
export function quietReader(guildId, quiet) { if (quiet) quietIn.add(guildId); else quietIn.delete(guildId); }

/** messageCreate entry point. Never throws; never blocks the rest of message handling. */
export async function handleReaderMessage(message) {
    try {
        if (!message.guild || message.author.bot || message.system || !message.content) return;
        if (quietIn.has(message.guild.id)) return;
        // /voice privacy opt-out keeps a member out of every voice tool: never transcribed, never read aloud.
        if (isOptedOut(message.author.id)) return;
        // "/voice disconnect" typed in the voice chat used to be read out, which pulled the bot straight back in.
        if (await commandCheck(message)) return;
        const config = await getReaderConfig(message.guild.id);
        if (!truthy(config.enabled)) return;

        const roles = idList(config.allowed_roles);
        if (roles.length && !roles.some(r => message.member?.roles?.cache?.has(r))) return;

        const target = resolveTarget(message, config);
        if (!target) return;

        const body = speakableText(message, { skipLinks: truthy(config.skip_links), maxLength: config.max_length, names: await chosenNamesIn(message) });
        if (!body || !/[\p{L}\p{N}]/u.test(body)) return;

        // Everything awaited happens before the queue is touched, so the name-once rule and the
        // queue itself see messages in one consistent order.
        const voice = await pickVoice(message, config);
        const intro = truthy(config.read_names) ? await introFor(message, voice) : null;

        const state = stateFor(message.guild.id);
        if (state.queue.length >= MAX_QUEUE) {
            logger.debug(`[VoiceReader] Queue full in ${message.guild.id}; dropped a message`);
            return;
        }
        // Name once per run of messages from the same person, decided in queue order.
        const repeatName = state.lastQueued === message.author.id && Date.now() - state.lastQueuedAt < NAME_REPEAT_WINDOW_MS;
        state.lastQueued = message.author.id;
        state.lastQueuedAt = Date.now();
        const spoken = intro && !repeatName ? `${intro}: ${body}` : body;

        // Start synthesising now, so the next message is ready the moment this one finishes.
        // Failures surface when the item is spoken.
        const item = { message, target, config, chunks: renderAudio(spoken, voice, whereOf(message)) };
        state.queue.push(item);
        drain(message.guild.id).catch(err => logger.warn(`[VoiceReader] Drain error in ${message.guild.id}: ${err.message}`));
    } catch (err) {
        logger.warn(`[VoiceReader] handleReaderMessage failed: ${err.message}`);
    }
}

async function drain(guildId) {
    const state = stateFor(guildId);
    if (state.busy) return;
    state.busy = true;
    try {
        while (state.queue.length) {
            const item = state.queue.shift();
            await (item.run ? item.run(state) : speakItem(state, item)).catch(err =>
                logger.warn(`[VoiceReader] Could not ${item.file ? 'play a sound' : `read ${item.message ? `message ${item.message.id}` : 'spoken text'}`} in ${guildId}: ${err.message}`));
        }
    } finally {
        state.busy = false;
    }
}

/** The member's own voice wins, then the server's reader voice, then the server's TTS default. */
async function pickVoice(message, config) {
    const tts = await getTtsConfig(message.guild.id).catch(() => ({}));
    const candidates = [await getUserVoice(message.author.id), config.voice, tts.default_voice, 'ryan'];
    for (const v of candidates) {
        if (!v || !getVoiceInfo(v)) continue;
        if (await ownVoiceUsable(message, v)) return v;
    }
    return 'ryan';
}

/** Whose words these are and where they are heard, for the voices made from a real person. */
const whereOf = (message) => ({ place: PLACES.CHAT_READER, speakerId: message.author.id, guild: message.guild });

/**
 * A voice trained from a real person reads that person's own messages; other people's messages only if its owner
 * opted in (features.viewerText) and this is the owner's own server (they own it or can manage it). Owner decision
 * 2026-11-21. A suspended or withdrawn voice reads nothing, and neither does one whose clips cannot be marked now.
 */
export async function ownVoiceUsable(message, voice) {
    return canSpeakNow(voice, whereOf(message));
}

/**
 * What goes before the message. A custom voice trained on someone (Bear's 'bear') speaking that
 * person's own message says "I said" rather than "Bear says" — it is their voice, after all.
 */
export async function introFor(message, voice) {
    const ownerId = voice ? getVoiceInfo(voice)?.ownerId : null;
    // "I said" is a per-voice toggle (features.iSaid, set by the voice owner or the CertiFried owner); a voice without a
    // record keeps the earlier behaviour (on).
    if (ownerId && ownerId === message.author.id && ((await voiceRules(voice))?.iSaid ?? true)) return 'I said';
    return `${await spokenNameFor(message)} says`;
}

/**
 * Returns a chunk stream of WAV files at once (one per sentence for Kokoro, one for Piper). `where` is for a voice made
 * from a real person (whereOf); without it, as for a knock or a spoken translation, such a voice is never used.
 */
function renderAudio(spoken, voice, where = null) {
    const out = createChunkStream();
    (async () => {
        const src = synthesizeFastStream(spoken, voice, { where });
        for await (const file of src) out.push(file);
        out.end(src.error && !out.produced ? src.error : null);
    })().catch(err => out.end(err));
    return out;
}

async function speakItem(state, { message, target, config, chunks }) {
    const reader = chunks[Symbol.asyncIterator]();
    const [first] = await Promise.all([reader.next(), new Promise(r => setTimeout(r, DELETE_GRACE_MS))]);
    let wavPath = first.done ? null : first.value;
    try {
        if (!wavPath) return;
        // A message automod (or a mod) removed in the meantime must not be read out.
        const cached = message.channel.messages?.cache;
        if (cached && !cached.has(message.id)) return;
        // They may have opted out while this was waiting in the queue.
        if (isOptedOut(message.author.id)) return;

        const react = truthy(config.reactions);
        const first = wavPath;
        wavPath = null;   // from here joinAndPlay owns the file
        const outcome = await joinAndPlay(state, message.client, target, message.guild.id, reader, first, {
            onPlaying: async () => { if (react) await message.react(REACT_SPEAKING).catch(() => {}); },
        });
        if (outcome === null) return;
        if (react) {
            await message.reactions.cache.get(REACT_SPEAKING)?.users.remove(message.client.user.id).catch(() => {});
            // 🙊 only when it was read to the end — a skip or music cutting in leaves no "done" mark.
            if (outcome === 'finished') await message.react(REACT_DONE).catch(() => {});
        }
    } finally {
        if (wavPath) unlinkQuietly(wavPath);
        // Sentences not read (skipped, interrupted, or still being made) are deleted as they land.
        chunks.discard(unlinkQuietly);
        scheduleIdleLeave(message.client, message.guild.id, state);
    }
}

/** True while music (or anything else) owns the guild's voice connection, so speech must stay quiet. */
export function isMusicBusy(guild) {
    const existing = speechDeps.getGuildConnection(guild.client, guild.id);
    return !!(existing && speechDeps.isConnectionBusy(existing, stateFor(guild.id).player));
}

/** Items the reader still has to say in this guild: the one being spoken plus those waiting. */
export function pendingSpeech(guild) {
    const state = guildState.get(guild.id);
    return state ? state.queue.length + (state.busy ? 1 : 0) : 0;
}

/**
 * Say `text` in `voice` in the voice channel `channel`, through the reader's own per-guild queue,
 * connection sharing and player, so it never overlaps a read chat message and yields to music.
 * Resolves true when it was played to the end, false when skipped, interrupted or not possible.
 */
export function speakTextInVoice({ client, guild, channel, text, voice, authorId = null }) {
    const state = stateFor(guild.id);
    if (state.queue.length >= MAX_QUEUE) return Promise.resolve(false);
    return new Promise((resolve) => {
        const chunks = speechDeps.renderAudio(text, voice);
        state.queue.push({
            chunks,
            cancel: () => resolve(false),
            run: async (st) => {
                try { resolve(await speakText(st, { client, guild, channel, chunks, authorId })); }
                catch (err) { resolve(false); throw err; }
            },
        });
        drain(guild.id);
    });
}

/** Reads a spoken item (not a chat message). True when it was played to the end. */
async function speakText(state, { client, guild, channel, chunks, authorId }) {
    const reader = chunks[Symbol.asyncIterator]();
    let first = null;
    try {
        const r = await reader.next();
        first = r.done ? null : r.value;
        if (!first) return false;
        // They may have opted out while this was waiting in the queue.
        if (authorId && isOptedOut(authorId)) return false;
        const file = first;
        first = null;
        return (await joinAndPlay(state, client, channel, guild.id, reader, file)) === 'finished';
    } finally {
        if (first) unlinkQuietly(first);
        chunks.discard(unlinkQuietly);
        scheduleIdleLeave(client, guild.id, state);
    }
}

const ONE_FILE = { next: async () => ({ done: true, value: undefined }) };

/**
 * Play one short sound file in `channel` (the music quiz, core/music-quiz-voice.js) through the reader's queue, connection
 * sharing and player: after what is being read, never over music, and over the moment music starts. The bot is not taken
 * out of another voice channel for it. The file is deleted afterwards, played or not.
 * Returns { started, done, stop }: `started` is true once it can be heard and false when it will not be, `done` resolves
 * when it is over.
 */
export function playFileInVoice({ client, guild, channel, file }) {
    const state = stateFor(guild.id);
    let heard, over, phase = 'waiting', stopped = false;     // waiting, running (joining or playing), over
    const started = new Promise((resolve) => { heard = resolve; });
    const done = new Promise((resolve) => { over = resolve; });
    const end = () => { phase = 'over'; heard(false); over(); };
    const item = {
        file,
        chunks: { discard: (drop) => drop(file) },
        cancel: end,
        run: async (st) => {
            phase = 'running';
            try {
                await joinAndPlay(st, client, channel, guild.id, ONE_FILE, file, { allowMove: false, onPlaying: () => (stopped ? false : heard(true)) });
            } finally {
                end();
                scheduleIdleLeave(client, guild.id, st);
            }
        },
    };
    const drop = () => { item.chunks.discard(unlinkQuietly); end(); };
    if (state.queue.length >= MAX_QUEUE) drop();
    else { state.queue.push(item); drain(guild.id); }
    return {
        started,
        done,
        stop() {
            stopped = true;                                     // while it is still joining: onPlaying says no
            if (phase === 'running') { state.interrupted = true; state.player?.stop(true); }
            else if (phase === 'waiting') { state.queue.splice(state.queue.indexOf(item), 1); drop(); }
        },
    };
}

/**
 * The reader's shared join-and-play path: stay quiet when music is playing, join (or share) the voice
 * connection, then play the WAV chunks one after another. Returns 'finished' / 'interrupted', or null
 * when nothing was played. Owns (and deletes) every file it is handed or pulls from `reader`.
 * `onPlaying` runs once the connection is ours, just before the first chunk plays; it can still say no (false).
 */
async function joinAndPlay(state, client, target, guildId, reader, firstWav, { onPlaying, allowMove = true } = {}) {
    let wavPath = firstWav;
    try {
        const existing = speechDeps.getGuildConnection(client, guildId);
        if (existing && speechDeps.isConnectionBusy(existing, state.player)) return null;   // music is playing — stay quiet

        const transcribing = getTranscriptionSession(guildId);
        clearTimeout(state.idleTimer);
        const { connection, created } = await speechDeps.acquireVoice(client, target, {
            // Never deafen a connection the transcriber or a recording is listening on.
            selfDeaf: !transcribing && existing?.joinConfig?.selfDeaf !== false,
            // Don't drag the bot out of a room that is being transcribed.
            allowMove: allowMove && !transcribing,
        });
        if (created) state.ownsConnection = true;
        if (speechDeps.isConnectionBusy(connection, state.player)) return null;

        if (await onPlaying?.() === false) return null;
        // Sentence by sentence: the next one is usually ready before this one ends.
        let outcome = 'finished';
        while (wavPath) {
            outcome = await speechDeps.playOnce(state, connection, wavPath);
            unlinkQuietly(wavPath);
            wavPath = null;
            if (outcome !== 'finished') break;
            const next = await reader.next();
            if (!next.done) wavPath = next.value;
        }
        return outcome;
    } finally {
        if (wavPath) unlinkQuietly(wavPath);
    }
}

/**
 * If the reader is the reason the bot is in voice, don't sit there forever after the chat goes
 * quiet. Anything else holding the session (music, camp, a transcription) keeps it.
 */
function scheduleIdleLeave(client, guildId, state) {
    clearTimeout(state.idleTimer);
    if (!state.ownsConnection || isPinned(guildId)) return;   // a pinned bot stays (core/voice-pin.js)
    state.idleTimer = setTimeout(() => {
        if (state.busy || state.queue.length || getTranscriptionSession(guildId)) return;
        const queue = (client.player || global.player)?.nodes?.get(guildId);
        if (!queue || queue.isPlaying() || queue.tracks?.size || queue.metadata?.camp) {
            state.ownsConnection = false;
            return;
        }
        try { queue.delete(); } catch (err) { logger.debug(`[VoiceReader] Idle leave failed: ${err.message}`); }
        state.ownsConnection = false;
    }, IDLE_LEAVE_MS);
    state.idleTimer.unref?.();
}

/** Tests: run the reader's idle-leave timer for a guild with a given state ({ ownsConnection, ... }). */
export function _scheduleIdleLeaveForTests(client, guildId, state) { scheduleIdleLeave(client, guildId, state); return state; }

function playOnce(state, connection, wavPath) {
    if (!state.player) {
        state.player = createAudioPlayer();
        state.player.on('error', err => logger.warn(`[VoiceReader] Player error: ${err.message}`));
    }
    const player = state.player;
    const previous = connection.state?.subscription?.player;
    const restore = previous && previous !== player ? previous : null;

    state.interrupted = false;
    return new Promise((resolve) => {
        let done = false;
        const finish = (outcome = 'finished') => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            player.off('stateChange', onState);
            restore?.off('stateChange', onRestoreState);
            // Hand the connection back so the next song actually reaches the channel.
            if (restore && connection.state?.status !== 'destroyed') connection.subscribe(restore);
            resolve(state.interrupted ? 'interrupted' : outcome);
        };
        const onState = (oldS, newS) => {
            if (newS.status === 'idle' && oldS.status !== 'idle') finish();
        };
        // Music started while we were mid-sentence: yield immediately.
        const onRestoreState = (_o, newS) => {
            if (newS.status === 'playing' || newS.status === 'buffering') { player.stop(true); finish('interrupted'); }
        };
        const timer = setTimeout(() => { player.stop(true); finish('interrupted'); }, PLAY_TIMEOUT_MS);

        player.on('stateChange', onState);
        restore?.on('stateChange', onRestoreState);
        connection.subscribe(player);
        player.play(createAudioResource(wavPath));
    });
}

/**
 * True while the reader needs the voice connection: it is speaking, has lines waiting, or it brought
 * the bot in (its own idle/alone timers then decide when to leave). core/music-leave-policy.js asks this
 * before leaving at the end of a music queue.
 */
export function readerHoldsVoice(guildId) {
    const state = guildState.get(guildId);
    return !!(state && (state.ownsConnection || state.busy || state.queue.length));
}

/** The pin took over the connection: the reader's own idle/alone leave no longer applies to it. */
export function disownReaderConnection(guildId) {
    const state = guildState.get(guildId);
    if (!state) return;
    clearTimeout(state.idleTimer);
    state.ownsConnection = false;
}

/** Stop anything being read in this guild and clear its queue. */
export function skipReader(guildId) {
    const state = guildState.get(guildId);
    if (!state) return false;
    // Queued items were already synthesised (or are being); drop their files as they land.
    for (const item of state.queue.splice(0)) { item.chunks.discard(unlinkQuietly); item.cancel?.(); }
    state.interrupted = true;
    state.player?.stop(true);
    return true;
}

/**
 * Leave the voice channel the reader brought the bot into once nobody else is in it — the same
 * "don't sit alone in a room" behaviour as Scriptly. Music, camp and transcription keep their own
 * rules and are never cut off by this.
 */
export function handleReaderVoiceState(oldState, newState) {
    const guildId = newState.guild?.id;
    const state = guildId && guildState.get(guildId);
    if (!state?.ownsConnection) return;
    if (isPinned(guildId)) return;                            // the pin decides when to leave
    const me = newState.guild.members.me;
    const channel = me?.voice?.channel;
    if (!channel) { state.ownsConnection = false; return; }
    if (oldState.channelId !== channel.id && newState.channelId !== channel.id) return;
    if (peopleIn(newState.guild, channel.id).length) return;

    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
        const live = newState.guild.members.me?.voice?.channel;
        if (!live || peopleIn(newState.guild, live.id).length) return scheduleIdleLeave(newState.client, guildId, state);
        if (getTranscriptionSession(guildId)) return;
        const queue = (newState.client.player || global.player)?.nodes?.get(guildId);
        if (!queue || queue.isPlaying() || queue.tracks?.size || queue.metadata?.camp) { state.ownsConnection = false; return; }
        skipReader(guildId);
        try { queue.delete(); } catch (err) { logger.debug(`[VoiceReader] Alone-leave failed: ${err.message}`); }
        state.ownsConnection = false;
    }, ALONE_LEAVE_MS);
    state.idleTimer.unref?.();
}

export default {
    handleReaderMessage, getReaderConfig, saveReaderConfig, invalidateReaderConfig, speakableText, skipReader,
    getUserVoice, setUserVoice, getUserSpokenName, setUserSpokenName, handleReaderVoiceState,
};

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateReaderConfig(...args) { const r = invalidateReaderConfigInProcess(...args); publishInvalidate('core/voice-reader-manager.js#invalidateReaderConfig', args); return r; }
registerInvalidator('core/voice-reader-manager.js#invalidateReaderConfig', invalidateReaderConfigInProcess);
