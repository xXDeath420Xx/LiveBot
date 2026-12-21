/*
 * Knock to join (2026-12-20). Someone types "Knock knock" in a voice channel's built-in chat before joining. They can
 * already open the channel (only people who can see a channel can post in its chat): a knock is courtesy, asking the
 * people in a call that may look private whether it is OK to come in. The people in the call rarely watch that chat,
 * so in a server that turns it on (core/voice-knock-config.js, dashboard Utilities page) the bot answers the knock:
 *
 *   - a card in that chat: "🚪 Name is knocking. Come in?" with Come in / Not now buttons;
 *   - a ping to the call: the temp room's owner when they are in it, otherwise up to 5 people in the call. Users only,
 *     never roles or @everyone;
 *   - "Name is knocking." said in the call (core/voice-reader-manager.js#speakTextInVoice): never over music, never
 *     moving the bot out of another call, never for a member who opted out of voice tools.
 *
 * The answer edits the card and pings the knocker, so they know whether to hop in. Who may answer: in a temp room
 * whose owner is in the call, the owner; anywhere else anyone in the call (or anyone with Move Members). The one
 * permission change: a temp room's owner answering Come in while the room is /voice lock-ed for the knocker also
 * trusts them, exactly as /voice trust does (the overwrite goes with the room).
 *
 * Its own MessageCreate listener (events/voiceKnock.js), like the reader: messageCreate.js returns early for many
 * things. Nothing is logged to log channels and nobody is DMed (the owner's servers dislike log spam).
 */
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getKnockConfig } from './voice-knock-config.js';

export const COOLDOWN_MS = 2 * 60_000;
export const CARD_TTL_MS = 10 * 60_000;
const MAX_MENTIONS = 5;
const COLOUR = 0xE0A458;

// ── pure rules (tests/voice-knock.test.js) ─────────────────────────────────────────────────────────────────────────

/** "knock knock", "Knock, knock!", "*knock knock*", "🚪 KNOCK KNOCK can I join" — the message must start with it. */
const KNOCK = /^[\s\p{P}\p{S}]*knock[\s\p{P}]*knock(?![\p{L}\p{N}])/iu;
export function isKnockText(text) {
    return typeof text === 'string' && KNOCK.test(text);
}

/** Who the card pings: the temp room's owner when they are in the call, else the people in it (at most 5). */
export function pingsFor({ tempOwnerId = null, inCall = [] }) {
    if (tempOwnerId && inCall.includes(tempOwnerId)) return [tempOwnerId];
    return inCall.slice(0, MAX_MENTIONS);
}

/** Who may answer: the temp room's owner while they are in the call; otherwise anyone in the call, or Move Members. */
export function canAnswer({ userId, tempOwnerId = null, inCall = [], canMove = false }) {
    if (tempOwnerId && inCall.includes(tempOwnerId)) return userId === tempOwnerId;
    return inCall.includes(userId) || userId === tempOwnerId || Boolean(canMove);
}

const lastKnock = new Map();   // "guild:channel:user" -> ms
/** True (and noted) when this knock is not within COOLDOWN_MS of the same person's last knock on that channel. */
export function takeKnockSlot(key, now = Date.now()) {
    const prev = lastKnock.get(key);
    if (prev && now - prev < COOLDOWN_MS) return false;
    lastKnock.set(key, now);
    if (lastKnock.size > 5000) for (const [k, t] of lastKnock) if (now - t >= COOLDOWN_MS) lastKnock.delete(k);
    return true;
}
export function _resetKnockForTests() { lastKnock.clear(); }

/** The card posted as a reply to the knock. */
export function buildKnockCard({ knockerId, knockerName, channelId, mentionIds = [] }) {
    return {
        content: mentionIds.length ? mentionIds.map(id => `<@${id}>`).join(' ') : undefined,
        embeds: [new EmbedBuilder().setColor(COLOUR).setDescription(`🚪 **${knockerName}** is knocking. Come in?`)],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`vknock_in:${channelId}:${knockerId}`).setLabel('Come in').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`vknock_no:${channelId}:${knockerId}`).setLabel('Not now').setStyle(ButtonStyle.Secondary),
        )],
        allowedMentions: { users: mentionIds, roles: [], parse: [], repliedUser: false },
    };
}

/** The answered (or expired) card: the outcome, no buttons. `notifyId` pings the knocker with the answer. */
export function settledCard(knockerName, outcome, notifyId = null) {
    return {
        content: notifyId ? `<@${notifyId}>` : null,
        embeds: [new EmbedBuilder().setColor(COLOUR).setDescription(`🚪 **${knockerName}** knocked.\n${outcome}`)],
        components: [],
        allowedMentions: notifyId ? { users: [notifyId], roles: [], parse: [] } : { parse: [] },
    };
}

// ── reading the room ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The humans in a voice channel, from the guild's voice states rather than channel.members: custom bots cache only
 * 200 members per server (core/bot-manager.js makeCache), so channel.members can miss people in a big server.
 */
export async function callMembers(channel) {
    const states = [...channel.guild.voiceStates.cache.values()].filter(vs => vs.channelId === channel.id);
    const out = [];
    for (const vs of states) {
        const member = vs.member ?? await channel.guild.members.fetch(vs.id).catch(() => null);
        if (member && !member.user?.bot) out.push(member);
    }
    return out;
}

async function tempOwnerOf(channelId) {
    try {
        const [rows] = await pool.execute('SELECT owner_id FROM temp_voice_channels WHERE channel_id = ?', [String(channelId)]);
        return rows[0]?.owner_id ? String(rows[0].owner_id) : null;
    } catch { return null; }
}

const clean = (s) => String(s ?? '').replace(/[*_`~|>\\]/g, '');
const nameOf = (member) => clean(member?.displayName || member?.user?.globalName || member?.user?.username).slice(0, 64) || 'Someone';

// ── the knock ──────────────────────────────────────────────────────────────────────────────────────────────────────

const cardTimers = new Map();   // card message id -> timeout

/** A knock from outside the call, in a server that has Knock to join on? (The reader then stays quiet.) */
export async function isKnockFromOutside(message) {
    if (!message.guild || !message.channel?.isVoiceBased?.() || !isKnockText(message.content)) return false;
    if (message.member?.voice?.channelId === message.channel.id) return false;
    return (await getKnockConfig(message.guild.id)).enabled;
}

export async function handleKnockMessage(message) {
    try {
        if (!message.guild || message.author?.bot || message.system) return;
        const channel = message.channel;
        if (!channel?.isVoiceBased?.() || !isKnockText(message.content)) return;
        const config = await getKnockConfig(message.guild.id);
        if (!config.enabled) return;
        const knocker = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!knocker || knocker.voice?.channelId === channel.id) return;

        const inCall = await callMembers(channel);
        if (!inCall.length) return;   // nobody there to answer
        if (!takeKnockSlot(`${message.guild.id}:${channel.id}:${knocker.id}`)) return;

        const tempOwnerId = await tempOwnerOf(channel.id);
        const mentionIds = pingsFor({ tempOwnerId, inCall: inCall.map(m => m.id) });
        const knockerName = nameOf(knocker);
        const sent = await message.reply(buildKnockCard({ knockerId: knocker.id, knockerName, channelId: channel.id, mentionIds }))
            .catch(err => { logger.warn(`[VoiceKnock] Could not post the knock card in ${channel.id}: ${err.message}`); return null; });
        if (sent) {
            const timer = setTimeout(() => {
                cardTimers.delete(sent.id);
                sent.edit(settledCard(knockerName, 'Nobody answered. Knock again in a bit.')).catch(() => {});
            }, CARD_TTL_MS);
            timer.unref?.();
            cardTimers.set(sent.id, timer);
        }

        if (config.speak) await sayKnock(message.client, channel, knocker, knockerName);
    } catch (err) {
        logger.warn(`[VoiceKnock] handleKnockMessage failed: ${err.message}`);
    }
}

async function sayKnock(client, channel, knocker, knockerName) {
    try {
        const me = channel.guild.members.me;
        // One voice connection per server: never pull the bot out of another call to say it.
        if (me?.voice?.channelId && me.voice.channelId !== channel.id) return;
        if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) return;
        const { isOptedOut } = await import('./voice-transcription-manager.js');
        if (isOptedOut(knocker.id)) return;
        const reader = await import('./voice-reader-manager.js');
        const { speakableName } = await import('../utils/speech-text.js');
        const spoken = (await reader.getUserSpokenName(knocker.id).catch(() => null)) || speakableName(knockerName) || 'Someone';
        const voice = await pickKnockVoice(channel.guild.id, reader);
        await reader.speakTextInVoice({ client, guild: channel.guild, channel, text: `${spoken} is knocking.`, voice, authorId: knocker.id });
    } catch (err) {
        logger.debug(`[VoiceKnock] Could not say the knock in ${channel.id}: ${err.message}`);
    }
}

/** The server's reader voice, else its TTS default, else Ryan. Never a voice trained from a real person. */
async function pickKnockVoice(guildId, reader) {
    const { getVoiceInfo } = await import('../utils/piper-tts.js');
    const { getConfig: getTtsConfig } = await import('./tts-config.js');
    const [rc, tts] = await Promise.all([reader.getReaderConfig(guildId).catch(() => ({})), getTtsConfig(guildId).catch(() => ({}))]);
    for (const v of [rc?.voice, tts?.default_voice]) {
        const info = v ? getVoiceInfo(v) : null;
        if (info && !info.ownerId) return v;
    }
    return 'ryan';
}

// ── the buttons (interactions/buttons/voice_knock.js) ─────────────────────────────────────────────────────────────

const EPHEMERAL = { flags: 64 };

export async function handleKnockButton(interaction) {
    const [prefix, channelId, knockerId] = interaction.customId.split(':');
    const comeIn = prefix === 'vknock_in';
    const guild = interaction.guild;
    if (!guild) return interaction.reply({ content: 'This only works in a server.', ...EPHEMERAL });

    const channel = guild.channels.cache.get(channelId) ?? await guild.channels.fetch(channelId).catch(() => null);
    const knocker = await guild.members.fetch(knockerId).catch(() => null);
    const knockerName = nameOf(knocker);
    if (!channel?.isVoiceBased?.()) return interaction.update(settledCard(knockerName, 'That voice channel is gone.'));
    if (!knocker) return interaction.update(settledCard(knockerName, 'They have left the server.'));
    if (Date.now() - interaction.message.createdTimestamp > CARD_TTL_MS) {
        return interaction.update(settledCard(knockerName, 'Nobody answered. Knock again in a bit.'));
    }

    const [inCallMembers, tempOwnerId] = await Promise.all([callMembers(channel), tempOwnerOf(channel.id)]);
    const inCall = inCallMembers.map(m => m.id);
    const allowed = canAnswer({
        userId: interaction.user.id, tempOwnerId, inCall,
        canMove: Boolean(channel.permissionsFor(interaction.member)?.has(PermissionFlagsBits.MoveMembers)),
    });
    if (!allowed) {
        const who = tempOwnerId && inCall.includes(tempOwnerId) ? 'the room\'s owner' : 'someone in the call';
        return interaction.reply({ content: `Only ${who} can answer this knock.`, ...EPHEMERAL });
    }

    const t = cardTimers.get(interaction.message.id);
    if (t) { clearTimeout(t); cardTimers.delete(interaction.message.id); }
    const by = clean(interaction.member?.displayName || interaction.user.username) || 'Someone';

    if (!comeIn) return interaction.update(settledCard(knockerName, `${by} said not right now. Try again later.`, knocker.id));
    if (knocker.voice?.channelId === channel.id) return interaction.update(settledCard(knockerName, 'They are already in.'));

    // A /voice lock-ed temp room: its owner's "Come in" trusts them, as /voice trust does.
    let note = '';
    if (tempOwnerId && interaction.user.id === tempOwnerId && !channel.permissionsFor(knocker)?.has(PermissionFlagsBits.Connect)) {
        try {
            await channel.permissionOverwrites.edit(knocker.id, { Connect: true, ViewChannel: true },
                { reason: `Knock to join: owner ${interaction.user.tag} said come in` });
        } catch (err) {
            logger.warn(`[VoiceKnock] Could not trust ${knocker.id} in ${channel.id}: ${err.message}`);
            note = ' The room is locked and I could not unlock it for them; use /voice trust.';
        }
    }
    return interaction.update(settledCard(knockerName, `✅ ${by} said come in. Join <#${channel.id}> whenever you're ready.${note}`, knocker.id));
}
