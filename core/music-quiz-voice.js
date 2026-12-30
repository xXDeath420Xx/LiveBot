/*
 * The sound of the music quiz (commands/games/arcade-musicquiz-handler.js): the first seconds of each song, in the voice
 * channel of whoever starts the quiz.
 *
 *   quizVoiceFor(interaction, { wanted })       { channel }, or { why } when it stays a title quiz (a sentence, or null)
 *   openQuizVoice({ client, guild, channel })
 *     .prepare(song)   find the song and cut the piece, in the background
 *     .play(song)      { stop } once it can be heard, or null: no sound for this round
 *     .close()         the quiz is over: the bot leaves again when it came for the quiz
 *
 * It takes what playing music takes: music switched on in the server, and a member who may use the player. It never gets in
 * the way of music: nothing is played while a song plays, is paused or waits, and a piece is over the moment music starts
 * (playFileInVoice in core/voice-reader-manager.js). The bot is not taken out of another voice channel for it, and once
 * somebody has disconnected it, it stays out. Chat is not read aloud during the quiz.
 *
 * Songs come from where the music bot's songs come from (core/stream-bot/music/resolve.js: the catalogue search, then the
 * YouTube route). The Spotify player is never used, so nothing on a stream is interrupted either. The pieces are temporary
 * files, deleted after use.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { checkMusicPermissions, getMusicConfig } from '../utils/music_helpers.js';
import { holdVoice, releaseVoice, leaveIfIdle, musicIsOn } from './music-leave-policy.js';
import { getGuildConnection, getGuildQueue } from './voice-connection-share.js';
import { isMusicBusy, playFileInVoice, quietReader, disownReaderConnection } from './voice-reader-manager.js';
import { peopleIn } from './voice-people.js';
import { createResolver } from './stream-bot/music/resolve.js';

export const PIECE_SECONDS = 15;
const VOLUME = 0.8;                  // what /music play starts with
const PREPARE_LIMIT_MS = 12_000;     // a round waits this long for its piece
const START_LIMIT_MS = 10_000;       // ... and this long for the voice connection
const CUT_LIMIT_MS = 30_000;
const HOLD = 'music quiz';

let resolver = null;
async function findAudio({ artist, song }) {
    resolver ??= createResolver({ logger });
    const found = await resolver.lookup({ kind: 'search', query: `${artist} ${song}` });
    return found.ok ? (await resolver.audioFor(found.items[0])).url : null;
}

/** The first seconds of the audio behind `url` as a temporary Ogg file. */
export function cutPiece(url, { seconds = PIECE_SECONDS } = {}) {
    const file = path.join(os.tmpdir(), `cf-quiz-${randomUUID()}.ogg`);
    return new Promise((resolve, reject) => {
        const p = spawn('nice', ['-n', '10', process.env.FFMPEG_PATH || 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-t', String(seconds), '-i', url, '-vn', '-af', `volume=${VOLUME},afade=t=out:st=${seconds - 1}:d=1`,
            '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-b:a', '96k', file], { stdio: ['ignore', 'ignore', 'pipe'] });
        let said = '';
        const timer = setTimeout(() => p.kill('SIGKILL'), CUT_LIMIT_MS);
        const finish = (error) => {
            clearTimeout(timer);
            if (!error) return resolve(file);
            fs.unlink(file, () => {});
            reject(error);
        };
        p.stderr.on('data', (d) => { said = (said + d).slice(-300); });
        p.on('error', finish);
        p.on('close', (code) => finish(code === 0 ? null : new Error(said.replaceAll(url, 'the audio').trim() || `ffmpeg ended with ${code}`)));
    });
}

// Looked up through one object so tests can swap them.
const deps = {
    findAudio, cutPiece, playFileInVoice, quietReader, getMusicConfig, checkMusicPermissions, getGuildConnection, getGuildQueue, isMusicBusy, leaveIfIdle,
    unlink: (file) => fs.promises.unlink(file).catch(() => {}),
};
export function _setQuizVoiceDepsForTests(over) { Object.assign(deps, over); }

const quizzes = new Set();           // servers with a quiz that has sound; one at a time each

const musicOn = (client, guild) => deps.isMusicBusy(guild) || musicIsOn(deps.getGuildQueue(client, guild.id));

/** `promise`, or null when it takes longer than `ms`. */
function within(promise, ms) {
    let timer;
    return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, null); })]).finally(() => clearTimeout(timer));
}

export async function quizVoiceFor(interaction, { wanted = true } = {}) {
    if (!wanted) return { why: null };
    const { client, guild } = interaction;
    const channel = interaction.member?.voice?.channel;
    if (!channel) return { why: 'Join a voice channel before you start the quiz, and I play the songs there.' };
    const me = guild.members.me;
    const here = me?.voice?.channelId ?? null;
    const maySpeak = channel.type === ChannelType.GuildVoice && channel.id !== guild.afkChannelId
        && !!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])
        && (here === channel.id || channel.joinable !== false);
    if (!maySpeak) return { why: `I cannot join <#${channel.id}> or speak there.` };
    if (!(await deps.getMusicConfig(guild.id))?.enabled) return { why: 'Music is switched off in this server.' };
    if (!(await deps.checkMusicPermissions(interaction)).permitted) return { why: 'Only members who may play music here can have the songs played.' };
    if (here && here !== channel.id) return { why: `I am in <#${here}> already.` };
    if (quizzes.has(guild.id)) return { why: 'I am playing the songs of another quiz already.' };
    if (musicOn(client, guild)) return { why: 'Music is on already.' };
    return { channel };
}

export function openQuizVoice({ client, guild, channel }) {
    const cameForThis = !deps.getGuildConnection(client, guild.id);
    const pieces = new Map();        // song -> its file (a promise; null when there is none)
    let heard = false, last = null;
    quizzes.add(guild.id);
    holdVoice(guild.id, HOLD);
    deps.quietReader(guild.id, true);

    function prepare(song) {
        if (!song || pieces.has(song)) return pieces.get(song) ?? null;
        const piece = (async () => { const url = await deps.findAudio(song); return url ? deps.cutPiece(url) : null; })().catch((err) => {
            logger.warn(`[MusicQuiz] No sound for "${song.song}" by ${song.artist}: ${err.message}`);
            return null;
        });
        pieces.set(song, piece);
        return piece;
    }

    function mayPlay() {
        const here = guild.members.me?.voice?.channelId ?? null;
        if (here ? here !== channel.id : heard) return false;        // moved, or disconnected by somebody
        return !musicOn(client, guild) && peopleIn(guild, channel.id).length > 0;
    }

    async function play(song) {
        if (!mayPlay()) return null;
        const file = await within(prepare(song), PREPARE_LIMIT_MS);
        if (!file || !mayPlay()) return null;
        pieces.delete(song);                                         // the player deletes it
        last = deps.playFileInVoice({ client, guild, channel, file });
        if (await within(last.started, START_LIMIT_MS)) { heard = true; return last; }
        last.stop();
        return null;
    }

    async function close() {
        quizzes.delete(guild.id);
        releaseVoice(guild.id, HOLD);
        deps.quietReader(guild.id, false);
        for (const piece of pieces.values()) piece.then((file) => file && deps.unlink(file));
        pieces.clear();
        last?.stop();
        if (!heard || !cameForThis) return;
        await within(last.done, 2_000);
        await new Promise(setImmediate);                             // the reader's queue has moved on
        disownReaderConnection(guild.id);                            // no "five more minutes in case somebody writes"
        const queue = deps.getGuildQueue(client, guild.id);
        if (queue) await deps.leaveIfIdle(queue, { reason: 'music quiz over' });
    }

    return { channel, prepare, play, close };
}

export default { quizVoiceFor, openQuizVoice, PIECE_SECONDS };
