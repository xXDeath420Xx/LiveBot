/*
 * Lyrics that follow the song, in Discord: the Lyrics button of the player panel and of /music lyrics. The person who presses
 * it gets a message only they see, with the line that is sung now in the middle. It is edited when the line changes, one edit
 * at a time and never two within MIN_GAP_MS, so a fast song skips lines instead of running into Discord's limits.
 *
 * It follows on to the next song and ends when the person presses Stop, leaves the voice channel, when the music ends, or
 * after FOLLOW_MS: Discord lets a private answer be changed for 15 minutes. One timer for all open views, none without.
 * Tested in tests/music-lyrics-live.test.js.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown } from 'discord.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';
import { musicRefusal } from './music-controls.js';
import { lineAt, lyricsFor, LyricsBusy, parseSynced, songOf } from './music-lyrics.js';
import { plainTitle } from './music-queue-snapshot.js';

export const TICK_MS = 500, MIN_GAP_MS = 1_500, FOLLOW_MS = 14 * 60_000;
const AHEAD_MS = 400;             // an edit takes a moment to arrive
const PAUSE_BETWEEN_MS = 20_000;  // the next song may still be loading
const BEFORE = 2, AFTER = 5;

const views = new Map();   // `${guildId}:${userId}` -> view
let ticker = null;

/** Songs without words: speech of the AI DJ, sound clips. */
const isSong = (track) => !!track && !track.metadata?.isDJCommentary && !track.metadata?.isSkipBanter && /^https?:/i.test(track.url || '');
const queueOf = (view) => (view.client.player || global.player)?.nodes?.get(view.guildId) ?? null;
const positionOf = (queue) => { try { return Number(queue.node.getTimestamp()?.current?.value) || 0; } catch { return 0; } };

export const LYRICS_OPEN = 'music_lyrics_open', LYRICS_STOP = 'music_lyrics_stop', LYRICS_ALL = 'music_lyrics_all';
export const lyricsButton = () => new ButtonBuilder().setCustomId(LYRICS_OPEN).setLabel('Lyrics').setStyle(ButtonStyle.Secondary);

/** As much of a text as fits into one embed, cut at a line. */
export function fitted(text, max = 4000) {
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    return `${cut.slice(0, Math.max(cut.lastIndexOf('\n'), max - 200))}\n...`;
}

function around(lines, at) {
    const from = Math.max(0, at - BEFORE), shown = lines.slice(from, Math.max(0, at) + AFTER + 1);
    return shown.map(({ text }, i) => (from + i === at ? `> **${escapeMarkdown(text) || '...'}**` : escapeMarkdown(text) || '...')).join('\n');
}

/** What the message says now. The text without times stands still and carries no Stop button. */
function drawn(view) {
    const embed = new EmbedBuilder().setColor(themeColor(view.guildId)).setTitle((view.title || 'Lyrics').slice(0, 256));
    const by = view.words?.source ? `Lyrics from ${view.words.source}.` : '';
    if (view.lines) {
        embed.setDescription(around(view.lines, view.at).slice(0, 4096) || '...');
        embed.setFooter({ text: `${by} ${view.over || 'They follow the song for up to 15 minutes.'}`.trim() });
    } else {
        embed.setDescription(view.words?.instrumental ? 'This song has no words.' : view.words?.plain ? fitted(escapeMarkdown(view.words.plain)) : view.note || 'Nobody has the lyrics of this song.');
        embed.setFooter({ text: `${by} ${view.over || (view.words?.plain ? 'Without times, so the text stands still. The next song is shown when it starts.' : 'The next song is shown when it starts.')}`.trim() });
    }
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(LYRICS_STOP).setLabel('Stop').setStyle(ButtonStyle.Secondary));
    if (view.lines) row.addComponents(new ButtonBuilder().setCustomId(LYRICS_ALL).setLabel('Whole text').setStyle(ButtonStyle.Secondary));
    return { content: '', embeds: [embed], components: view.over ? [] : [row], allowedMentions: { parse: [] } };
}

async function show(view) {
    view.busy = true;
    view.last = Date.now();
    try { await view.edit(drawn(view)); } catch (err) {
        logger.debug(`[Lyrics] A view in ${view.guildId} ended: ${err.message}`);
        drop(view);
    } finally { view.busy = false; }
}
function drop(view) {
    if (views.get(view.key) === view) views.delete(view.key);
    if (!views.size && ticker) { clearInterval(ticker); ticker = null; }
}
/** The last edit: what is on it stays, without buttons. */
async function end(view, why) {
    if (view.over) return;
    view.over = why;
    drop(view);
    await show(view);
}

/** Words for the song that plays now. */
async function load(view, track) {
    view.trackId = track.id;
    Object.assign(view, { title: plainTitle(track), words: null, lines: null, note: null, at: -1 });
    let words = null, note = null;
    try { words = await view.find(songOf(track)); } catch (err) {
        note = 'The lyrics service does not answer right now. Try again in a minute.';
        if (!(err instanceof LyricsBusy)) logger.warn(`[Lyrics] ${err.message}`);
    }
    if (view.trackId !== track.id) return false;   // another song has started meanwhile
    const lines = words?.synced ? parseSynced(words.synced) : [];
    Object.assign(view, { words, note, lines: lines.length ? lines : null });
    return true;
}

async function step(view, now) {
    if (view.busy || view.over) return;
    if (now >= view.until) return end(view, 'Press Lyrics again to go on.');
    const queue = queueOf(view), track = queue?.currentTrack ?? null;
    const room = queue?.channel?.id ?? null;
    if (room && view.member.voice?.channelId !== room) return end(view, 'You left the voice channel.');
    if (!isSong(track)) {
        view.quiet ??= now;
        if (now - view.quiet > PAUSE_BETWEEN_MS) return end(view, 'The music has ended.');
        return undefined;
    }
    view.quiet = null;
    if (track.id !== view.trackId) {
        view.busy = true;
        let current = false;
        try { current = await load(view, track); } finally { view.busy = false; }
        if (current && !view.over) { if (view.lines) view.at = lineAt(view.lines, positionOf(queue) + AHEAD_MS); await show(view); }
        return undefined;
    }
    if (!view.lines || now - view.last < MIN_GAP_MS) return undefined;
    const at = lineAt(view.lines, positionOf(queue) + AHEAD_MS);
    if (at === view.at) return undefined;
    view.at = at;
    return show(view);
}

/** Once every TICK_MS while somebody has lyrics open. */
export async function tick(now = Date.now()) {
    await Promise.all([...views.values()].map((v) => step(v, now).catch((err) => { logger.warn(`[Lyrics] ${err.message}`); drop(v); })));
}

const say = (i, content) => i.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });

/** The Lyrics button. Pressed again it starts afresh, and the message from before stands still. */
export async function openLyrics(interaction, { find = lyricsFor } = {}) {
    const no = await musicRefusal(interaction, 'view');
    if (no) return say(interaction, no);
    const { guildId, member } = interaction;
    const view = {
        key: `${guildId}:${member.id}`, guildId, member, client: interaction.client, find, until: Date.now() + FOLLOW_MS, last: 0, busy: true, over: null, trackId: null,
        edit: (m) => interaction.editReply(m),
    };
    const queue = queueOf(view), track = queue?.currentTrack;
    if (!isSong(track)) return say(interaction, 'No song is playing right now.');
    await interaction.deferReply({ ephemeral: true });
    const old = views.get(view.key);
    views.set(view.key, view);
    if (old) void end(old, 'You opened the lyrics again.');
    if (!ticker) { ticker = setInterval(() => { void tick(); }, TICK_MS); ticker.unref?.(); }
    try { await load(view, track); } finally { view.busy = false; }
    if (view.lines) view.at = lineAt(view.lines, positionOf(queue) + AHEAD_MS);
    return show(view);
}

/** Stop, and the whole text. @returns {Promise<boolean>} false: not one of these buttons */
export async function handleLyricsButton(interaction) {
    if (interaction.customId === LYRICS_OPEN) { await openLyrics(interaction); return true; }
    const view = views.get(`${interaction.guildId}:${interaction.member?.id}`);
    if (interaction.customId === LYRICS_STOP) {
        await interaction.deferUpdate();
        if (view) await end(view, 'Stopped.');
        else await interaction.editReply({ components: [] });   // the bot restarted since
        return true;
    }
    if (interaction.customId === LYRICS_ALL) {
        const text = view?.words?.plain;
        await interaction.reply(text
            ? { embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId)).setTitle(view.title.slice(0, 256)).setDescription(fitted(escapeMarkdown(text))).setFooter({ text: `Lyrics from ${view.words.source}.` })], ephemeral: true, allowedMentions: { parse: [] } }
            : { content: 'These lyrics are closed. Press Lyrics on the player panel again.', ephemeral: true });
        return true;
    }
    return false;
}

/** Tests. */
export const _views = views;
