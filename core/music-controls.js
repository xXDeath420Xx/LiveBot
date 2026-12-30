/*
 * What somebody may do with the music, and doing it, outside of the commands: the player panel in Discord
 * (core/music-panel.js), a vote to skip (core/music-vote.js) and the web player (core/music-web.js). `queue` is
 * discord-player's queue of the server. Tested in tests/music-panel-rules.test.js,
 * tests/music-vote.test.js and tests/music-web.test.js.
 */
import logger from '../utils/logger.js';
import { checkMusicPermissions } from '../utils/music_helpers.js';
import { voiceToolHolding } from './music-leave-policy.js';
import { pinnedRefusalForMember } from './voice-pin.js';

/**
 * Why this member may not, or null. The rules of /music: Music is on, the DJ role, /voice join.
 *   view     look at the queue: every listener may
 *   add      add songs
 *   control  pause, skip, stop, volume and the like: from the channel the music plays in
 *   vote     ask the others to skip: every listener, from the channel the music plays in
 * `who` is an interaction, or anything else with a guild and a member of it.
 */
export async function musicRefusal(who, kind) {
    const { guild, member } = who;
    // Pinned (/voice join): only someone in the pinned channel; everyone else is told where the bot is pinned and how to
    // unpin it (the same reply /music gives).
    const pinned = pinnedRefusalForMember(who.guildId ?? guild.id, member, kind === 'add' ? 'music' : 'the music controls');
    if (pinned) return pinned;
    const own = member?.voice?.channel;
    if (!own) return 'You must be in a voice channel to use music controls.';
    const may = await checkMusicPermissions(who, { anyChannel: true, requireDJ: kind === 'add' || kind === 'control' });
    if (!may.permitted) return may.message;
    const playsIn = guild.members.me?.voice?.channelId;
    if ((kind === 'control' || kind === 'vote') && playsIn && playsIn !== own.id) return `The music plays in <#${playsIn}>. Join that channel to ${kind === 'vote' ? 'vote' : 'use these buttons'}.`;
    return null;
}

/** Skip at once. When the AI DJ's playlist ends with that, it makes the next one. @returns {boolean} something was skipped */
export function skipNow(queue, djManager = global.djManager) {
    if (!queue?.currentTrack) return false;
    const last = queue.tracks.size === 0;
    try { queue.node.skip(); } catch (err) {
        logger.error(`[Music] Skipping failed: ${err.message}`);
        queue.node.stop();
    }
    if (last && queue.metadata?.djMode && djManager) {
        setTimeout(() => djManager.onQueueEnd(queue).catch((err) => logger.error(`[Music] AI DJ after a skip: ${err.message}`)), 500).unref?.();
    }
    return true;
}

/**
 * Stop, and leave the channel. While a recording, a transcription, the chat reader or a pin needs the channel, only the
 * music ends (no AI DJ refill, no repeat). @returns {Promise<string|null>} what keeps the bot there
 */
export async function stopMusic(queue, guildId) {
    const tool = await voiceToolHolding(guildId);
    if (!tool) { queue.delete(); return null; }
    if (queue.metadata?.djMode) queue.setMetadata({ ...queue.metadata, djMode: false, favoritesSeed: false });
    queue.setRepeatMode(0);
    queue.node.stop();
    return tool;
}
