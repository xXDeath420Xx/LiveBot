/*
 * One of the server's own Discord sounds, played by the bot (/soundboard-play, typed). Discord plays it for everybody in a voice
 * channel, but only for somebody who is in that channel and neither deafened nor muted
 * (https://docs.discord.com/developers/resources/soundboard, Send Soundboard Sound). The bot is deafened whenever it plays
 * music. So it comes in, or takes the deafening off, plays the sound and goes back to how it was.
 *
 *   playServerSound(client, channel, sound) → null when it plays, or the sentence that says why not
 * It never leaves another channel for this. Tested in tests/server-sound.test.js.
 */
import { PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { leaveIfIdle } from './music-leave-policy.js';
import { acquireVoice, getGuildConnection, redeafen } from './voice-connection-share.js';
import { isRecording } from './voice-recorder.js';

const SOUND_MS = 6_000;   // a sound lasts 5.2 seconds at most
const SEEN_MS = 3_000;    // how long Discord may take to show the bot in the channel, or no longer deafened
const NEEDS = [['Connect', 'Connect'], ['Speak', 'Speak'], ['UseSoundboard', 'Use Soundboard']];

const before = new Map();   // guild id -> how it was before the first sound: { joined, deaf, timer }

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Does something need the bot to hear? A recording or captions, also when they have started since. */
async function listeningNow(guildId) {
    return isRecording(guildId) || !!(await import('./voice-transcription-manager.js')).getSession(guildId);
}

async function goBack(client, guildId, listening) {
    const was = before.get(guildId);
    before.delete(guildId);
    const queue = client.player?.nodes?.get(guildId);
    if (was.joined && queue && await leaveIfIdle(queue, { reason: 'the sound is over', player: client.player })) return;
    if ((was.joined || was.deaf) && !await listening(guildId)) redeafen(getGuildConnection(client, guildId));
}

export async function playServerSound(client, channel, sound, { listening = listeningNow } = {}) {
    const { guild } = channel;
    const may = channel.permissionsFor(guild.members.me);
    const missing = NEEDS.filter(([flag]) => !may?.has(PermissionFlagsBits[flag])).map(([, name]) => `**${name}**`);
    if (missing.length) return `The bot needs ${missing.join(' and ')} in ${channel} for that. An admin can give it to the bot's role.`;

    const deaf = getGuildConnection(client, guild.id)?.joinConfig?.selfDeaf ?? false;
    let joined;
    try { ({ created: joined } = await acquireVoice(client, channel, { selfDeaf: false, allowMove: false })); }
    catch (err) { return `The bot could not come into ${channel}: ${err.message}.`; }
    const was = before.get(guild.id) ?? { joined, deaf };   // a second sound soon after the first: it goes back to before the first
    clearTimeout(was.timer);
    was.timer = setTimeout(() => goBack(client, guild.id, listening).catch((err) => logger.warn(`[ServerSound] ${guild.id}: ${err.message}`)), SOUND_MS + SEEN_MS);
    before.set(guild.id, was);

    const state = () => guild.voiceStates.cache.get(client.user.id);
    for (let waited = 0; waited < SEEN_MS && (state()?.channelId !== channel.id || state().selfDeaf); waited += 100) await wait(100);
    if (state()?.serverMute || state()?.serverDeaf || state()?.suppress) return 'The bot is muted or deafened by this server, and Discord plays no sound from it then.';
    try {
        await channel.sendSoundboardSound(sound);
        return null;
    } catch (err) {
        logger.warn(`[ServerSound] ${guild.id}: ${err.message}`);
        return `Discord did not play it: ${err.message}`;
    }
}

export default { playServerSound };
