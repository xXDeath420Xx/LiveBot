// /movie (and /watch) with Watch Together, the Discord Activity (docs/activities.md).
//
// A server whose Cinema page says "Watch Together" (cinema_config.watch_mode = 'activity') no longer starts the Go Live
// stream: the same pickers run, and their Start button launches the Activity in the member's voice channel with the
// title already chosen (an intent the Activity picks up when it opens; core/activities/intents.js). LAUNCH_ACTIVITY is
// the interaction's reply, so it must come within Discord's 3 seconds.
// /movie is a text command (core/command-registration.js): a typed message cannot launch an Activity, so /movie open
// answers with a button that does.
// A server run by a custom-branded bot: that bot is another Discord application and cannot open CertiFried's Activity,
// so it says how to open it from the voice channel (members add CertiFried to their own account once, User Install);
// a title picked with /movie play is still saved as the intent and starts when they open it.
// status, stop, skip and queue work in every process: what is playing is read from the saved sessions, and a request goes
// to the process that runs the film (core/activities/watch/registry.js).
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } from 'discord.js';
import { activityConfig, activityProblem } from '../../core/activities/config.js';
import { setIntent } from '../../core/activities/intents.js';
import { liveSessions, requestWatch, waitForWatch } from '../../core/activities/watch/registry.js';
import { createJellyfinMedia } from '../../core/activities/watch/jellyfin-media.js';
import { USER_INSTALL_URL } from '../../core/activities/watch/guild-config.js';
import { canControl } from '../cinema/state.js';

const NOT_READY = 'Watch Together (the Discord Activity) is not switched on yet. Ask the bot owner.';

export const activitiesReady = () => !activityProblem(activityConfig());

/** Did this interaction come to another application (a custom-branded bot) than the one the Activity belongs to? */
export function fromOtherApp(interaction, appId = activityConfig().appId) {
    return !!appId && !!interaction?.applicationId && String(interaction.applicationId) !== String(appId);
}

/**
 * What a custom-branded bot says instead of opening the Activity. saved: true when a pick waits there, 'lost' when it could not be
 * handed over (the message bus is down).
 */
export function openItYourself(kind = 'watch', { saved = false } = {}) {
    const what = kind === 'greenhouse' ? 'Greenhouse Tycoon' : 'Watch Together';
    const lost = saved === 'lost';
    if (lost) saved = false;
    return [
        `${saved ? 'Your pick is saved for 10 minutes. ' : lost ? 'Your pick could not be saved, so choose the title again in the Activity. ' : ''}This server's bot can't open ${what} itself. In your voice channel, press the Activities button (the rocket), find **CertiFried** and open it${saved ? '; your pick starts there' : ''}.`,
        `Not in the list? Add CertiFried to your Discord account once (no server permissions needed): <${USER_INSTALL_URL}>`,
    ].join('\n');
}

/** The button that opens an Activity: activity_open:watch | activity_open:greenhouse. */
export function openActivityRow(kind = 'watch') {
    return new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId(`activity_open:${kind}`)
        .setStyle(ButtonStyle.Success)
        .setLabel(kind === 'greenhouse' ? 'Play Greenhouse Tycoon' : 'Open Watch Together'));
}

function inVoice(interaction) {
    const vc = interaction.member?.voice?.channel;
    return !!vc && vc.isVoiceBased?.();
}

async function launch(interaction, { kind = 'watch', saved = false } = {}) {
    if (fromOtherApp(interaction)) {
        await interaction.reply({ content: openItYourself(kind, { saved }), ephemeral: true }).catch(() => {});
        return true;
    }
    try {
        await interaction.launchActivity();
        return true;
    } catch (e) {
        const msg = /activit|embedded/i.test(String(e?.message)) ? NOT_READY : 'Discord would not open the Activity. Try again.';
        await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
        return true;
    }
}

/** The activity_open:<kind> button. */
export async function handleActivityOpen(interaction) {
    if (!interaction.customId?.startsWith('activity_open:')) return false;
    if (!activitiesReady()) { await interaction.reply({ content: NOT_READY, ephemeral: true }); return true; }
    const kind = interaction.customId.split(':')[1] === 'greenhouse' ? 'greenhouse' : 'watch';
    if (!interaction.guildId || !inVoice(interaction)) {
        await interaction.reply({ content: 'Join a voice channel first, then press the button again.', ephemeral: true });
        return true;
    }
    if (kind === 'greenhouse') setIntent(interaction.guildId, interaction.user.id, { kind: 'greenhouse' });
    return launch(interaction, { kind });
}

/**
 * The cinema picker's Start button in a Watch Together server: remember the pick, launch the Activity.
 * sel: { itemId, audioIndex, subIndex, queue: [{ itemId, label }] | null, libraryId, clear() }
 */
export async function launchWatchFromPicker(interaction, sel) {
    if (!activitiesReady()) { await interaction.reply({ content: NOT_READY, ephemeral: true }); return true; }
    if (!inVoice(interaction)) {
        await interaction.reply({ content: 'Join a voice channel first: Watch Together opens in the channel you are in.', ephemeral: true });
        return true;
    }
    // The server's chosen library (the Activity checks again before it plays). Skipped when Jellyfin is slow: the
    // launch must answer within Discord's 3 seconds.
    if (sel.libraryId) {
        const check = createJellyfinMedia({ cfg: activityConfig() }).getItem(sel.itemId, sel.libraryId).then(() => 'ok', (e) => (e?.code === 'NOT_FOUND' ? 'missing' : 'unknown'));
        const verdict = await Promise.race([check, new Promise((r) => setTimeout(() => r('slow'), 1500))]);
        if (verdict === 'missing') {
            await interaction.reply({ content: 'That title is not in the library this server watches from.', ephemeral: true });
            return true;
        }
    }
    const saved = setIntent(interaction.guildId, interaction.user.id, {
        kind: 'watch', itemId: sel.itemId,
        audioIndex: Number.isInteger(sel.audioIndex) ? sel.audioIndex : null,
        subIndex: Number.isInteger(sel.subIndex) ? sel.subIndex : null,
        queue: Array.isArray(sel.queue) && sel.queue.length > 1 ? sel.queue.slice(0, 200) : null,
    });
    sel.clear?.();
    return launch(interaction, { saved: saved || 'lost' });
}

export const UNREACHABLE = 'Watch Together cannot be reached from here right now. Use the buttons in the Activity, or try again in a minute.';
/** How long to look for the next title: the film library can take a few seconds to start one. */
export const NEXT_WAIT = Object.freeze({ tries: 25, everyMs: 400 });

/** Which of several: the one in the member's own voice channel, else the only one. null: they have to say which. */
export function pickSession(sessions, member) {
    const here = member?.voice?.channelId ?? member?.voice?.channel?.id ?? null;
    return sessions.find((s) => here && s.channelId === here) || (sessions.length === 1 ? sessions[0] : null);
}

export const WHICH_ONE = 'More than one film is playing here. Join the voice channel of the one you mean and try again.';

/** /movie and /watch in a Watch Together server (config: the cinema_config row). The last argument: tests. */
export async function handleMovieActivity(interaction, sub, config, { read = liveSessions, request = requestWatch, wait = waitForWatch } = {}) {
    if (sub === 'open') {
        if (!activitiesReady()) return interaction.reply({ content: NOT_READY, ephemeral: true });
        if (fromOtherApp(interaction)) return interaction.reply({ content: openItYourself('watch') });
        return interaction.reply({ content: '🎬 Watch Together opens in your voice channel. Everyone in the channel can join it from the Activity button.', components: [openActivityRow('watch')] });
    }
    if (!['status', 'stop', 'skip', 'queue'].includes(sub)) return null; // 'play': the caller runs the usual pickers; their Start button launches the Activity

    const say = (content) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
    let here;
    try { here = await read(interaction.guildId); } catch { return say('What is playing could not be read just now. Try again in a minute.'); }
    const name = (s) => `**${escapeMarkdown(s.label)}**`;
    if (sub === 'status') {
        if (!here.length) return say('Nothing is playing. Use `/movie open` (or `/movie play`) to start Watch Together.');
        const lines = here.map((s) => {
            const facts = [s.watching === null ? null : `${s.watching} watching`, s.label && s.paused ? 'paused' : null].filter(Boolean);
            return `🎬 ${s.label ? name(s) : 'Watch Together (nothing picked yet)'}${s.channelId ? ` in <#${s.channelId}>` : ''}${facts.length ? `: ${facts.join(', ')}` : ''}`;
        });
        return say(lines.join('\n').slice(0, 1900));
    }
    const playing = here.filter((s) => s.label);
    if (sub === 'queue') {
        if (!playing.length) return say('Nothing is playing in this server.');
        const s = pickSession(playing, interaction.member);
        if (!s) return say(WHICH_ONE);
        const next = s.queue.slice(s.queueIndex + 1);
        if (!next.length) return say(`Nothing is queued after ${name(s)}.`);
        const list = next.slice(0, 10).map((label, i) => `${i + 1}. ${escapeMarkdown(label)}`.slice(0, 150));
        return say([`Playing ${name(s)}. Up next:`, ...list, ...(next.length > 10 ? [`and ${next.length - 10} more`] : [])].join('\n').slice(0, 1900));
    }

    const running = sub === 'stop' ? here : playing;
    if (!running.length) return say('Nothing is playing in this server.');
    const mine = running.filter((s) => canControl(interaction.member, { started_by: s.hostId }, config));
    if (!mine.length) return say(`Only the host or a mod can ${sub === 'stop' ? 'stop Watch Together' : 'skip to the next title'}.`);
    // The film may run in another process: ask it, then look until it happened (that can take longer than Discord waits for a reply).
    const wanted = sub === 'stop' ? mine : [pickSession(mine, interaction.member)];
    if (!wanted[0]) return say(WHICH_ONE);
    if (sub === 'skip' && wanted[0].queueIndex + 1 >= wanted[0].queue.length) return say(`Nothing is queued after ${name(wanted[0])}.`);
    await interaction.deferReply({ ephemeral: true });
    const answer = (content) => interaction.editReply({ content, allowedMentions: { parse: [] } });
    const asked = wanted.filter((s) => request(s.id, sub === 'stop' ? 'stop' : 'next'));
    if (!asked.length) return answer(UNREACHABLE);
    if (sub === 'stop') {
        const done = await wait(interaction.guildId, (list) => !list.some((s) => asked.some((x) => x.id === s.id)));
        const what = asked.length === 1 ? 'Watch Together' : `${asked.length} Watch Together sessions`;
        return answer(done ? `⏹ Stopped ${what}.` : `Asked ${what} to stop. If it is still running in a few seconds, use **Stop for everyone** in the Activity.`);
    }
    const [s] = asked;
    const up = escapeMarkdown(s.queue[s.queueIndex + 1]);
    const done = await wait(interaction.guildId, (list) => list.find((x) => x.id === s.id)?.queueIndex !== s.queueIndex, NEXT_WAIT);
    return answer(done ? `⏭ Now playing **${up}**.` : `Asked for **${up}**. It can take a few seconds to start; if it does not, skip in the Activity's Queue tab.`);
}

