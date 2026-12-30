/*
 * /voice join | leave | disconnect — pin the bot to a voice channel (core/voice-pin.js) and make it leave.
 * /voice reader | transcribe | privacy — chat-to-voice and live transcription.
 * /voice stay — keep the bot in a voice channel (core/voice-stay.js; the dashboard's Stay in voice page).
 * The managers do the work (core/voice-reader-manager.js, core/voice-transcription-manager.js);
 * this file is argument handling and the replies people see.
 */

import { ChannelType, PermissionFlagsBits } from 'discord.js';
import logger from '../../utils/logger.js';
import { getVoiceInfo } from '../../utils/piper-tts.js';
import { getReaderConfig, saveReaderConfig, skipReader, getUserVoice, setUserVoice, getUserSpokenName, setUserSpokenName } from '../../core/voice-reader-manager.js';
import { speakableName } from '../../utils/speech-text.js';
import { cleanName } from '../../core/spoken-names.js';
import { blockedWordIn } from '../../core/word-filter.js';
import { getGuildQueue } from '../../core/voice-connection-share.js';
import {
    startSession, stopSession, getSession, getInterrupted, cancelInterrupted, setOptOut, isOptedOut, canControl, getTranscriptionConfig,
} from '../../core/voice-transcription-manager.js';
import { STATES as TRANSCRIPT } from '../../core/voice-transcript.js';
import { whisperAvailable } from '../../utils/whisper-stt.js';
import { getPin, canPin, canUnpin, pinChannel, unpin, EMPTY_GRACE_MS, matchVoiceChannel, VOICE_CHANNEL_TYPES } from '../../core/voice-pin.js';
import { handleAutocomplete as ttsVoiceAutocomplete } from '../tools/tools-tts-handler.js';
import { getStay, setStay, describeStay, applyStayNow, getSettings as getStaySettings, saveSettings as saveStaySettings, suppressAutoCaption } from '../../core/voice-stay.js';
import { PLACES, mayVoiceSpeak, refusalText } from '../../core/voice-clone/personal-voices.js';

const EPHEMERAL = 64;
const truthy = v => v === 1 || v === true || v === '1';

function idList(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v.map(String);
    try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : []; } catch { return String(v).split(',').filter(Boolean); }
}

/** A voice that may be picked now (Kokoro voices only while the Kokoro model is installed). */
function usableVoice(voice) {
    const info = getVoiceInfo(voice);
    return !!info && info.installed !== false;
}

/** "Michael (Kokoro, US)" for a Kokoro voice, the id for a Piper one. */
function voiceName(voice) {
    return getVoiceInfo(voice)?.displayName || voice;
}

function isManager(interaction) {
    return interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
}

// ── reader ────────────────────────────────────────────────────────────────────────────

async function readerEnable(interaction) {
    if (!isManager(interaction)) {
        return interaction.reply({ content: 'You need **Manage Server** to set up the chat reader.', flags: EPHEMERAL });
    }
    const guildId = interaction.guild.id;
    const current = await getReaderConfig(guildId);
    const patch = { enabled: 1 };

    const textChannel = interaction.options.getChannel('text_channel');
    const voiceChannel = interaction.options.getChannel('voice_channel');
    const voice = interaction.options.getString('voice');
    const readNames = interaction.options.getBoolean('read_names');
    const followAuthor = interaction.options.getBoolean('follow_author');
    const requireInVoice = interaction.options.getBoolean('require_in_voice');
    const reactions = interaction.options.getBoolean('reactions');

    if (textChannel) {
        const list = idList(current.text_channels);
        if (!list.includes(textChannel.id)) list.push(textChannel.id);
        patch.text_channels = JSON.stringify(list);
    }
    if (voiceChannel) patch.voice_channel_id = voiceChannel.id;
    if (voice) {
        if (!usableVoice(voice)) {
            return interaction.reply({ content: `No voice called **${voice}** — see \`/tools tts voices\`.`, flags: EPHEMERAL });
        }
        // The server's voice reads everybody: a voice made from a member only where they allowed that.
        const may = await mayVoiceSpeak(voice, { place: PLACES.CHAT_READER, guild: interaction.guild });
        if (!may.ok) return interaction.reply({ content: refusalText(may.reason), flags: EPHEMERAL });
        patch.voice = voice;
    }
    if (readNames !== null) patch.read_names = readNames ? 1 : 0;
    if (followAuthor !== null) patch.follow_author = followAuthor ? 1 : 0;
    if (requireInVoice !== null) patch.require_in_voice = requireInVoice ? 1 : 0;
    if (reactions !== null) patch.reactions = reactions ? 1 : 0;

    await saveReaderConfig(guildId, patch);
    return interaction.reply({ content: `✅ Chat reader is **on**.\n${await describeReader(interaction.guild)}`, flags: EPHEMERAL });
}

async function readerDisable(interaction) {
    if (!isManager(interaction)) {
        return interaction.reply({ content: 'You need **Manage Server** to change the chat reader.', flags: EPHEMERAL });
    }
    const textChannel = interaction.options.getChannel('text_channel');
    if (textChannel) {
        const current = await getReaderConfig(interaction.guild.id);
        const list = idList(current.text_channels).filter(id => id !== textChannel.id);
        await saveReaderConfig(interaction.guild.id, { text_channels: list.length ? JSON.stringify(list) : null });
        return interaction.reply({ content: `Stopped reading ${textChannel}.\n${await describeReader(interaction.guild)}`, flags: EPHEMERAL });
    }
    await saveReaderConfig(interaction.guild.id, { enabled: 0 });
    skipReader(interaction.guild.id);
    return interaction.reply({ content: '⏹️ Chat reader is **off**.', flags: EPHEMERAL });
}

async function describeReader(guild) {
    const cfg = await getReaderConfig(guild.id);
    const channels = idList(cfg.text_channels);
    const lines = [
        `**Status:** ${truthy(cfg.enabled) ? 'on' : 'off'}`,
        channels.length
            ? `**Reads:** ${channels.map(id => `<#${id}>`).join(', ')}`
            : '**Reads:** each voice channel\'s own chat, into that voice channel',
    ];
    if (channels.length) {
        lines.push(truthy(cfg.follow_author)
            ? `**Speaks in:** the author's voice channel${cfg.voice_channel_id ? `, otherwise <#${cfg.voice_channel_id}>` : ''}`
            : `**Speaks in:** ${cfg.voice_channel_id ? `<#${cfg.voice_channel_id}>` : '⚠️ no voice channel set — add one with `voice_channel`'}`);
    }
    lines.push(`**Voice:** ${cfg.voice ? voiceName(cfg.voice) : 'server default'} (members can pick their own with \`/voice reader my-voice\`) · **Names:** ${truthy(cfg.read_names) ? 'read' : 'not read'} · **Author must be in voice:** ${truthy(cfg.require_in_voice) ? 'yes' : 'no'} · **🗣/🙊 reactions:** ${truthy(cfg.reactions) ? 'on' : 'off'}`);
    lines.push('It stays quiet while music is playing. More options on the dashboard (Voice Chat Reader).');
    return lines.join('\n');
}

const PIN_RULES = 'Anyone in a voice channel can pin me to it; staff (**Manage Server** or **Move Members**) can pin me to any channel. '
    + 'Only the person who pinned me, or staff, can unpin me.';

const MAX_LISTED = 5;
/**
 * The channel /voice join was given: the slash option, or for the typed form a #mention, an ID or a name.
 * A typed name (spaces allowed: `/voice join Chill Lounge`) is looked up among voice and stage channels: the
 * exact name, then the same name in any case, then the one channel whose name starts with it (matchVoiceChannel).
 * Returns { channel } (null: none given, use the caller's channel) or { reply } when the typed words name no
 * voice channel, several, or a channel that is not a voice channel.
 */
function pickJoinChannel(interaction) {
    const raw = typeof interaction.options.getRaw === 'function' ? interaction.options.getRaw('channel') : null;
    const isRef = raw != null && /^(<#\d+>|\d{17,20})$/.test(raw.trim());
    if (raw != null && !isRef) {
        const { channel, matches } = matchVoiceChannel(interaction.guild?.channels?.cache, raw);
        if (channel) return { channel };
        const shown = raw.trim().replace(/`/g, '').slice(0, 100);
        if (matches.length) {
            const list = matches.slice(0, MAX_LISTED).map((c) => `<#${c.id}>`).join(', ');
            return { reply: `More than one voice channel matches \`${shown}\`: ${list}${matches.length > MAX_LISTED ? ', ...' : ''}. Type more of the name, or pick it with \`#\`.` };
        }
        return { reply: `I can't find a voice channel called \`${shown}\`. Type its name as it appears in the channel list, or pick it with \`#\`.` };
    }
    const picked = interaction.options.getChannel('channel');
    if (picked && !(typeof picked.isVoiceBased === 'function' ? picked.isVoiceBased() : VOICE_CHANNEL_TYPES.includes(picked.type))) {
        return { reply: `<#${picked.id}> isn't a voice channel. Name a voice or stage channel, or leave it out to use the one you're in.` };
    }
    return { channel: picked ?? null };
}

/**
 * /voice join [channel] (and /joinvc): pin the bot to a voice channel. It stays there (no idle leave, no
 * following the reader's authors, music from other channels turned down) until /voice leave by the pinner or
 * staff, or until nobody is left in the channel for EMPTY_GRACE_MS.
 */
async function join(interaction) {
    const guild = interaction.guild;
    const found = pickJoinChannel(interaction);
    if (found.reply) return interaction.reply({ content: found.reply, flags: EPHEMERAL, allowedMentions: { parse: [] } });
    const picked = found.channel;
    const channel = picked ? (guild.channels.cache.get(picked.id) ?? picked) : interaction.member?.voice?.channel;
    if (!channel) {
        return interaction.reply({ content: 'Join a voice channel first, or name one: `/voice join channel:#room`.', flags: EPHEMERAL });
    }
    const allowed = canPin(interaction.member, channel, interaction.memberPermissions);
    if (!allowed.ok) return interaction.reply({ content: allowed.reason, flags: EPHEMERAL, allowedMentions: { parse: [] } });

    const current = getPin(guild.id);
    if (current?.channelId === channel.id) {
        return interaction.reply({
            content: `📌 I'm already pinned in <#${channel.id}> (by <@${current.pinnedBy}>). \`/voice leave\` unpins me.`,
            flags: EPHEMERAL, allowedMentions: { parse: [] },
        });
    }
    if (current && !canUnpin(interaction.member, current, interaction.memberPermissions)) {
        return interaction.reply({
            content: `📌 I'm pinned in <#${current.channelId}> by <@${current.pinnedBy}>. Only they or staff (**Manage Server** or **Move Members**) can move or unpin me.`,
            flags: EPHEMERAL, allowedMentions: { parse: [] },
        });
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    try {
        const { previous, empty } = await pinChannel({ client: interaction.client, channel, member: interaction.member });
        const grace = Math.round(EMPTY_GRACE_MS / 1000);
        const lines = [
            `📌 Pinned to <#${channel.id}>${previous && previous !== channel.id ? ` (moved from <#${previous}>)` : ''}.`,
            `I'll stay until you or staff run \`/voice leave\`, or everyone leaves the channel (I wait ${grace} seconds in case someone is just rejoining).`,
            'While I\'m pinned, music and the chat reader only use this channel, and requests from other voice channels are turned down.',
            empty ? `-# Nobody is in <#${channel.id}> yet, so I'll leave in ${grace} seconds unless someone joins.` : null,
            `-# ${PIN_RULES}`,
        ];
        return interaction.editReply({ content: lines.filter(Boolean).join('\n'), allowedMentions: { parse: [] } });
    } catch (err) {
        logger.warn(`[VoicePin] /voice join failed in ${guild.id}: ${err.message}`);
        return interaction.editReply({ content: `❌ ${err.message}`, allowedMentions: { parse: [] } });
    }
}

/** What became of the transcript of a session that was just stopped (core/voice-transcript.js), as one sentence. */
function transcriptSentence(state) {
    if (state === TRANSCRIPT.POSTED) return 'The transcript has been posted.';
    if (state === TRANSCRIPT.EMPTY) return 'Nothing was said, so there is no transcript.';
    if (state === TRANSCRIPT.OFF) return 'Transcripts are not posted in this server.';
    if (state === TRANSCRIPT.KEPT) return 'The transcript is kept but not posted: I could not use the channel for it or read this server\'s settings. On the dashboard, under Voice transcription, staff can download it or post it.';
    return '';
}

/** Captions a restart interrupted and that would come back in a moment: whoever may stop them can say no. */
async function stopInterrupted(interaction, reason) {
    const row = getInterrupted(interaction.guild.id);
    if (!row || row.cancelled) return false;
    if (String(row.starter_user_id) !== interaction.user.id && !(await canControl(interaction.member))) return false;
    suppressAutoCaption(interaction.guild.id);
    return cancelInterrupted(interaction.guild.id, reason);
}

/** /voice leave and /voice disconnect: unpin (pinner or staff) and leave. */
async function disconnect(interaction) {
    const guild = interaction.guild;
    const pin = getPin(guild.id);
    const botChannel = guild.members.me?.voice?.channel;
    const heldBackText = ' The captions my restart interrupted will not start again.';
    if (!botChannel && !pin) {
        const heldBack = await stopInterrupted(interaction, 'disconnected');
        return interaction.reply({ content: `I'm not in a voice channel here.${heldBack ? heldBackText : ''}`, flags: EPHEMERAL });
    }

    if (pin && !canUnpin(interaction.member, pin, interaction.memberPermissions)) {
        return interaction.reply({
            content: `📌 I'm pinned in <#${pin.channelId}> by <@${pin.pinnedBy}>. Only they or staff (**Manage Server** or **Move Members**) can unpin me.`,
            flags: EPHEMERAL, allowedMentions: { parse: [] },
        });
    }
    const sameRoom = botChannel && interaction.member?.voice?.channelId === botChannel.id;
    if (!pin && !sameRoom && !isManager(interaction)) {
        return interaction.reply({ content: `Join ${botChannel} to disconnect me, or ask someone with **Manage Server**.`, flags: EPHEMERAL });
    }
    const queue = getGuildQueue(interaction.client, guild.id);
    if (queue?.isPlaying() && queue.currentTrack) {
        return interaction.reply({ content: 'Music is playing — stop it with the music controls first.', flags: EPHEMERAL });
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    // Unpin first, so the pin does not read our own leave as a dropped connection and rejoin.
    if (pin) await unpin(guild.id, `/voice leave by ${interaction.user.id}`);
    if (!botChannel) return interaction.editReply(`📌 Unpinned from <#${pin.channelId}>.`);
    suppressAutoCaption(guild.id);
    const hadSession = await stopSession(guild.id, 'disconnected');
    const heldBack = !hadSession && await cancelInterrupted(guild.id, 'disconnected');   // making me leave ends captions, also ones about to come back
    skipReader(guild.id);
    try { queue?.delete(); } catch { guild.members.me?.voice?.disconnect().catch(() => {}); }
    if (!queue) await guild.members.me?.voice?.disconnect().catch(() => {});
    const stayed = await getStay(guild.id).catch(() => null);
    const back = stayed?.mode === 'channel'
        ? ` I come back to <#${stayed.channelId}> within two minutes, because the bot is set to stay there — \`/voice stay off:true\` stops that.`
        : '';
    return interaction.editReply({ content: `👋 ${pin ? 'Unpinned and disconnected' : 'Disconnected'} from ${botChannel}.${hadSession ? ` Transcription stopped. ${transcriptSentence(hadSession.transcript)}` : ''}${heldBack ? heldBackText : ''}${back}`, allowedMentions: { parse: [] } });
}

/**
 * /voice stay [channel] [anywhere] [off] [captions] — the dashboard's Stay in voice page as a command.
 * No options: show the current choice.
 */
async function stay(interaction) {
    const guild = interaction.guild;
    const channel = interaction.options.getChannel('channel');
    const off = interaction.options.getBoolean('off');
    const anywhere = interaction.options.getBoolean('anywhere');
    const captions = interaction.options.getBoolean('captions');
    const changing = channel || off || anywhere || captions !== null;

    if (!changing) {
        const current = await getStay(guild.id);
        const s = await getStaySettings(guild.id, { fresh: true });
        const lines = [`**Stay in voice:** the bot ${describeStay(current)}.`];
        if (current.mode === 'channel') lines.push(`**Live captions when someone joins:** ${s.autoCaptions ? 'on' : 'off'}`);
        lines.push('-# Change it with `/voice stay channel:#room`, `anywhere:true` or `off:true`, or on the dashboard (Voice and music → Stay in voice).');
        return interaction.reply({ content: lines.join('\n'), flags: EPHEMERAL, allowedMentions: { parse: [] } });
    }
    if (!isManager(interaction)) {
        return interaction.reply({ content: 'You need **Manage Server** to change where the bot stays.', flags: EPHEMERAL });
    }
    if ([channel, off, anywhere].filter(Boolean).length > 1) {
        return interaction.reply({ content: 'Pick one: a `channel`, `anywhere:true` or `off:true`.', flags: EPHEMERAL });
    }
    if (channel && !VOICE_CHANNEL_TYPES.includes(channel.type)) {
        return interaction.reply({ content: 'Pick a voice channel.', flags: EPHEMERAL });
    }
    if (channel) {
        const me = guild.members.me;
        const perms = me ? channel.permissionsFor(me) : null;
        if (!perms?.has(PermissionFlagsBits.ViewChannel) || !perms?.has(PermissionFlagsBits.Connect)) {
            return interaction.reply({ content: `I can't join ${channel} — give me **View Channel** and **Connect** there first.`, flags: EPHEMERAL });
        }
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    const lines = [];
    let current = await getStay(guild.id);
    if (channel || off || anywhere) {
        const mode = channel ? 'channel' : (anywhere ? 'last' : 'off');
        current = await setStay(guild.id, mode, channel?.id ?? null);
        const now = await applyStayNow(guild.id, current, { client: interaction.client });
        lines.push(`✅ The bot ${describeStay(current)}.${now}`);
        logger.info(`[VoiceStay] ${guild.id} set to ${mode}${channel ? ` ${channel.id}` : ''} by ${interaction.user.id}`);
    }
    if (captions !== null) {
        await saveStaySettings(guild.id, { autoCaptions: captions }, interaction.user.id);
        lines.push(captions
            ? (current.mode === 'channel'
                ? '🔴 Live captions now start when someone joins that channel. Everyone there is told, and `/voice privacy opt-out` keeps anyone out.'
                : '🔴 Live captions are set to start automatically, but only once the bot stays in a set channel: `/voice stay channel:#room`.')
            : 'Live captions no longer start by themselves.');
    }
    return interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
}

async function readerStatus(interaction) {
    return interaction.reply({ content: await describeReader(interaction.guild), flags: EPHEMERAL, allowedMentions: { parse: [] } });
}

async function readerMyVoice(interaction) {
    const voice = interaction.options.getString('voice');
    if (interaction.options.getBoolean('clear') || voice === 'clear') {
        await setUserVoice(interaction.user.id, null);
        return interaction.reply({ content: 'Cleared — your messages use the server\'s reader voice again.', flags: EPHEMERAL });
    }
    if (!voice) {
        const current = await getUserVoice(interaction.user.id);
        return interaction.reply({
            content: current
                ? `Your reader voice is **${voiceName(current)}**. Pick another with \`voice\`, or \`/voice reader my-voice clear:true\` to use the server's.`
                : 'You\'re using the server\'s reader voice. Pick your own with the `voice` option — `/tools tts preview` to hear them.',
            flags: EPHEMERAL,
        });
    }
    if (!usableVoice(voice)) {
        return interaction.reply({ content: `No voice called **${voice}** — see \`/tools tts voices\`.`, flags: EPHEMERAL });
    }
    const may = await mayVoiceSpeak(voice, { place: PLACES.CHAT_READER, speakerId: interaction.user.id, guild: interaction.guild });
    if (!may.ok) return interaction.reply({ content: refusalText(may.reason), flags: EPHEMERAL });
    await setUserVoice(interaction.user.id, voice);
    const elsewhere = may.personal && may.ownerId !== interaction.user.id ? 'in the servers where its owner allows it' : 'in every server with the reader on';
    return interaction.reply({ content: `🗣️ Your messages will be read as **${voiceName(voice)}**, ${elsewhere}.`, flags: EPHEMERAL });
}

/** /setnick and /voice reader my-name: the name the bot says for somebody. One name for every server. */
export async function handleMyName(interaction) {
    const say = (content) => interaction.reply({ content, flags: EPHEMERAL, allowedMentions: { parse: [] } });
    const typed = interaction.options.getString('name');
    const auto = speakableName(interaction.member?.displayName || interaction.user.username) || 'Someone';
    if (interaction.options.getBoolean('clear') || /^\s*reset\s*$/i.test(typed || '')) {
        await setUserSpokenName(interaction.user.id, null);
        return say(`Done. The bot says your Discord name again, here **${auto}**.`);
    }
    if (!typed) {
        const current = await getUserSpokenName(interaction.user.id);
        return say(current
            ? `The bot calls you **${current}** when it reads messages aloud, in every server. Change it with \`/setnick name:\`, or go back to **${auto}** with \`/setnick name:reset\`.`
            : `The bot calls you **${auto}** here when it reads messages aloud. Choose another name with \`/setnick name:Otto\`, spelled the way it sounds.`);
    }
    const name = cleanName(typed);
    if (!name) return say('That needs at least one letter. Spell your name the way it sounds.');
    if (await blockedWordIn(interaction.guild.id, name).catch(() => null)) return say('That has a word this server does not allow. Choose another one.');
    await setUserSpokenName(interaction.user.id, name);
    const config = await getReaderConfig(interaction.guild.id);
    const here = !Number(config.enabled) ? ' This server does not have messages read aloud at the moment.'
        : !Number(config.read_names) ? ' This server has no names said.'
            : !Number(config.chosen_names) ? ' This server has everybody called by their Discord name, so you hear it in other servers.' : '';
    return say(`Saved. When the bot reads your messages aloud, it says "**${name}** says", in every server.${here}`);
}

async function readerSkip(interaction) {
    const perms = interaction.memberPermissions;
    if (!perms?.has(PermissionFlagsBits.ManageGuild) && !perms?.has(PermissionFlagsBits.MuteMembers)) {
        return interaction.reply({ content: 'You need **Mute Members** to skip the reader.', flags: EPHEMERAL });
    }
    skipReader(interaction.guild.id);
    return interaction.reply({ content: '⏭️ Skipped — anything queued was cleared.', flags: EPHEMERAL });
}

// ── transcribe ────────────────────────────────────────────────────────────────────────

async function transcribeStart(interaction) {
    if (!(await canControl(interaction.member))) {
        return interaction.reply({ content: 'Only staff can start transcription (**Manage Server**, or the server\'s transcription role).', flags: EPHEMERAL });
    }
    const channel = interaction.options.getChannel('channel') ?? interaction.member?.voice?.channel;
    if (!channel?.isVoiceBased?.()) {
        return interaction.reply({ content: 'Join a voice channel first, or pick one with `channel`.', flags: EPHEMERAL });
    }
    const captionOption = interaction.options.getChannel('captions');
    const captionChannel = captionOption ?? (interaction.channel?.isTextBased?.() ? interaction.channel : null);

    await interaction.deferReply({ flags: EPHEMERAL });
    try {
        // Resolve through the client that owns this guild so the voice adapter is the right bot's.
        const session = await startSession({
            client: interaction.client,
            channel,
            starter: interaction.member,
            captionChannel,
        });
        const where = session.captionChannel ? ` Captions → ${session.captionChannel}.` : '';
        return interaction.editReply(`🔴 Transcribing ${channel}.${where} Everyone in the channel has been told, and \`/voice transcribe stop\` ends it.`);
    } catch (err) {
        logger.warn(`[Transcribe] Start failed in ${interaction.guild.id}: ${err.message}`);
        return interaction.editReply(`❌ ${err.message}`);
    }
}

async function transcribeStop(interaction) {
    const session = getSession(interaction.guild.id);
    if (!session) {
        const heldBack = await stopInterrupted(interaction, 'stopped');
        return interaction.reply({ content: heldBack
            ? 'I have just restarted, and the captions from before will not start again. If this server posts transcripts, the one up to then follows.'
            : 'Nothing is being transcribed in this server.', flags: EPHEMERAL });
    }
    // The person who started it can always stop it, as can staff.
    if (session.starter.id !== interaction.user.id && !(await canControl(interaction.member))) {
        return interaction.reply({ content: 'Only staff or the person who started it can stop transcription.', flags: EPHEMERAL });
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    suppressAutoCaption(interaction.guild.id);
    const ended = await stopSession(interaction.guild.id, 'stopped');
    return interaction.editReply(`⏹️ Transcription stopped. ${transcriptSentence(ended?.transcript)}`.trim());
}

async function transcribeStatus(interaction) {
    const session = getSession(interaction.guild.id);
    const cfg = await getTranscriptionConfig(interaction.guild.id);
    const model = cfg.model === 'accurate' ? 'accurate' : 'fast';
    const online = await whisperAvailable(model);
    const lines = [];
    if (session) {
        const mins = Math.round((Date.now() - session.startedAt) / 60000);
        lines.push(`🔴 Transcribing ${session.channel} for ${mins} min — ${session.segments.length} phrase(s) so far.`);
        if (await canControl(interaction.member)) lines.push(`-# Pipeline: ${session.diagnostics()}`);
    } else {
        const paused = getInterrupted(interaction.guild.id);
        lines.push(paused && !paused.cancelled ? 'I have just restarted; the captions from before are being picked up.' : 'Not transcribing right now.');
    }
    lines.push(`**Allowed here:** ${truthy(cfg.enabled) ? 'yes' : 'no (turned off on the dashboard)'}`);
    lines.push(`**Speech model:** ${model} (${online ? 'online' : '⚠️ offline'})`);
    lines.push(`**Captions:** ${cfg.caption_channel_id ? `<#${cfg.caption_channel_id}>` : 'the channel you start it from'}`);
    lines.push(`**Transcripts kept:** ${cfg.retention_days} days`);
    return interaction.reply({ content: lines.join('\n'), flags: EPHEMERAL, allowedMentions: { parse: [] } });
}

// ── privacy ───────────────────────────────────────────────────────────────────────────

async function privacy(interaction, sub) {
    if (sub === 'status') {
        return interaction.reply({
            content: isOptedOut(interaction.user.id)
                ? '🔕 You are **opted out** — your voice is never transcribed and your messages are never read aloud, in any server.'
                : '🔔 You can be transcribed when staff start a session in a channel you\'re in, and the chat reader may read your messages aloud. `/voice privacy opt-out` stops both, everywhere.',
            flags: EPHEMERAL,
        });
    }
    const out = sub === 'opt-out';
    await setOptOut(interaction.user.id, out);
    return interaction.reply({
        content: out
            ? '🔕 Opted out. Your voice won\'t be transcribed and your messages won\'t be read aloud, in any server — this already applies right now. What was written down of you before is no longer shown to anybody, except in what is already posted in a channel.'
            : '🔔 Opted back in. You may be transcribed when staff start a session, and the chat reader may read your messages aloud.',
        flags: EPHEMERAL,
    });
}

/** @returns {Promise<boolean>} whether this interaction was a voice-tools subcommand */
export async function handleVoiceTools(interaction) {
    const group = interaction.options.getSubcommandGroup(false);
    const sub = interaction.options.getSubcommand();
    if (!group && (sub === 'disconnect' || sub === 'leave')) {
        await disconnect(interaction);
        return true;
    }
    if (!group && sub === 'join') {
        await join(interaction);
        return true;
    }
    if (!group && sub === 'stay') {
        await stay(interaction);
        return true;
    }
    if (!['reader', 'transcribe', 'privacy'].includes(group)) return false;

    if (group === 'reader') {
        if (sub === 'enable') await readerEnable(interaction);
        else if (sub === 'disable') await readerDisable(interaction);
        else if (sub === 'skip') await readerSkip(interaction);
        else if (sub === 'my-voice') await readerMyVoice(interaction);
        else if (sub === 'my-name') await handleMyName(interaction);
        else await readerStatus(interaction);
    } else if (group === 'transcribe') {
        if (sub === 'start') await transcribeStart(interaction);
        else if (sub === 'stop') await transcribeStop(interaction);
        else await transcribeStatus(interaction);
    } else {
        await privacy(interaction, sub);
    }
    return true;
}

/** Adds the reader/transcribe/privacy groups to the /voice builder. */
export function addVoiceToolGroups(builder) {
    const voiceTypes = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
    const textTypes = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice];
    return builder
        .addSubcommand(s => s
            .setName('join').setDescription('Pin the bot to a voice channel: it stays until /voice leave or everyone leaves.')
            .addChannelOption(o => o.setName('channel').setDescription('Voice channel (default: the one you\'re in).').addChannelTypes(...voiceTypes)))
        .addSubcommand(s => s
            .setName('stay').setDescription('Keep the bot in voice for the reader, captions and music. No options: show the setting.')
            .addChannelOption(o => o.setName('channel').setDescription('Voice channel to always stay in.').addChannelTypes(...voiceTypes))
            .addBooleanOption(o => o.setName('anywhere').setDescription('Stay wherever it was last used, with no set channel.'))
            .addBooleanOption(o => o.setName('off').setDescription('Stop staying: leave when nothing needs voice.'))
            .addBooleanOption(o => o.setName('captions').setDescription('Start live captions when someone joins the stay channel.')))
        .addSubcommand(s => s.setName('leave').setDescription('Unpin the bot and make it leave voice (same as /voice disconnect).'))
        .addSubcommand(s => s.setName('disconnect').setDescription('Make the bot leave voice (stops the reader and any transcription).'))
        .addSubcommandGroup(g => g
            .setName('reader').setDescription('Read a text channel aloud in voice.')
            .addSubcommand(s => s
                .setName('enable').setDescription('Turn the chat reader on, optionally adding a channel to read.')
                .addChannelOption(o => o.setName('text_channel').setDescription('A text channel to read (default: each voice channel\'s own chat).').addChannelTypes(...textTypes))
                .addChannelOption(o => o.setName('voice_channel').setDescription('Where to speak when the author isn\'t in voice.').addChannelTypes(...voiceTypes))
                .addStringOption(o => o.setName('voice').setDescription('Voice to read with (Piper, or the more natural Kokoro voices).').setAutocomplete(true))
                .addBooleanOption(o => o.setName('read_names').setDescription('Say who wrote each message.'))
                .addBooleanOption(o => o.setName('follow_author').setDescription('Speak in the voice channel the author is in.'))
                .addBooleanOption(o => o.setName('require_in_voice').setDescription('Only read people who are in that voice channel.'))
                .addBooleanOption(o => o.setName('reactions').setDescription('React 🗣️ while reading and 🙊 when done.')))
            .addSubcommand(s => s
                .setName('disable').setDescription('Turn the reader off, or stop reading one channel.')
                .addChannelOption(o => o.setName('text_channel').setDescription('Stop reading just this channel.').addChannelTypes(...textTypes)))
            .addSubcommand(s => s.setName('skip').setDescription('Stop the message being read and clear the queue.'))
            .addSubcommand(s => s
                .setName('my-voice').setDescription('Pick the voice your own messages are read in (every server).')
                .addStringOption(o => o.setName('voice').setDescription('Voice name — leave empty to see your current one.').setAutocomplete(true))
                .addBooleanOption(o => o.setName('clear').setDescription('Go back to the server\'s voice.')))
            .addSubcommand(s => s
                .setName('my-name').setDescription('How the reader says your name (every server).')
                .addStringOption(o => o.setName('name').setDescription('Spell it how it sounds, e.g. Kay-oss. Empty shows the current one.').setMaxLength(64))
                .addBooleanOption(o => o.setName('clear').setDescription('Go back to your display name.')))
            .addSubcommand(s => s.setName('status').setDescription('Show how the reader is set up.')))
        .addSubcommandGroup(g => g
            .setName('transcribe').setDescription('Live captions and a transcript of a voice channel.')
            .addSubcommand(s => s
                .setName('start').setDescription('Start transcribing a voice channel (staff).')
                .addChannelOption(o => o.setName('channel').setDescription('Voice channel (default: the one you\'re in).').addChannelTypes(...voiceTypes))
                .addChannelOption(o => o.setName('captions').setDescription('Where live captions go (default: here).').addChannelTypes(...textTypes)))
            .addSubcommand(s => s.setName('stop').setDescription('Stop transcribing and post the transcript.'))
            .addSubcommand(s => s.setName('status').setDescription('Is anything being transcribed?')))
        .addSubcommandGroup(g => g
            .setName('privacy').setDescription('Keep yourself out of transcription and the chat reader.')
            .addSubcommand(s => s.setName('opt-out').setDescription('Never transcribe me or read my messages aloud, in any server.'))
            .addSubcommand(s => s.setName('opt-in').setDescription('Allow transcription and the chat reader for me again.'))
            .addSubcommand(s => s.setName('status').setDescription('Am I opted out?')));
}

export async function voiceToolsAutocomplete(interaction) {
    // my-voice reads only the member's own messages; the server's voice reads everybody's.
    const mine = interaction.options.getSubcommand(false) === 'my-voice';
    return ttsVoiceAutocomplete(interaction, { place: PLACES.CHAT_READER, speakerId: mine ? interaction.user.id : null, guild: interaction.guild });
}
