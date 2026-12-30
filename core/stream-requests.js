/*
 * "Get your stream announced": a member presses a button, pastes a link to their channel, staff say yes or no, and the
 * member gets the answer. One of the four ways onto the streamer list, next to the sign-up channel
 * (events/streamSignupTracker.js), self-promo (core/self-promo-handler.js) and auto-track (events/presenceUpdate.js).
 *
 *   settings               the `stream-requests` spec (core/feature-config-spec.js), off until somebody switches it on
 *   stream_requests        one row per request, kept 180 days (migration 715)
 *   stream_request_panels  the message with the button; `from_before` while a server whose button is older than this page
 *                          has not looked at who may answer (approversUnseen)
 *
 * The buttons (interactions/buttons/stream_requests.js), the Streamer sign-up page (dashboard/routes/api/features/
 * stream-requests.js) and /admin setup-requests all use the functions here. Who may answer is asked at the moment of the
 * answer (core/staff-rights.js): the button stays in the channel while people and roles change.
 *
 * An approved request says who the streamer is, in this server only (core/streamer-links.js): staff said so.
 *
 * Somebody who uses the sign-up channel for a channel that is not known to be theirs lands here too (askForSignUp), also in a
 * server where requests are off.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionFlagsBits, escapeMarkdown } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { channelUrl } from '../utils/channel-url.js';
import { resolveStreamerIdentity, upsertStreamerByIdentity } from '../utils/platforms/resolve-identity.js';
import { resolveYouTubeChannelId, youtubeHandles } from '../utils/platforms/youtube-resolve.js';
import { parseStreamUrl } from '../utils/stream-url-parser.js';
import { getConfig, isEnabledValue, setConfig } from './feature-config.js';
import { themeColor } from './guild-theme.js';
import { pausedPlatformText } from './paused-platforms.js';
import { isManager } from './protection-exempt.js';
import { looksLikeOwnedChannel } from './self-promo-handler.js';
import { actorIn } from './staff-rights.js';
import { streamEndForNew } from './stream-end-defaults.js';
import { findBlockedStreamer, isDiscordUserBlocked } from './streamer-blocklist.js';
import { restartSubscriptions } from './streamer-departure.js';
import { linkInServer, serverLink } from './streamer-links.js';

export const FEATURE = 'stream-requests';
export const SITE_NAMES = Object.freeze({ twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', tiktok: 'TikTok' });
export const NOTE_MAX = 500;
export const REASON_MAX = 300;
const NO_PINGS = { parse: [] };

const no = (text, more = {}) => ({ ok: false, text, ...more });
const yes = (text, more = {}) => ({ ok: true, text, ...more });
const guildOf = (guildId) => globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;
const name = (r) => `**${escapeMarkdown(r.username)}** on ${SITE_NAMES[r.platform] || r.platform}`;

function idList(value) {
    if (Array.isArray(value)) return value.map(String);
    try { const list = JSON.parse(value || '[]'); return Array.isArray(list) ? list.map(String) : []; } catch { return []; }
}

export async function settingsOf(guildId) {
    const c = await getConfig(FEATURE, guildId);
    return {
        on: isEnabledValue(c.enabled), panelChannel: c.panel_channel_id || null, requestsChannel: c.requests_channel_id || null,
        announceChannel: c.announce_channel_id || null, roles: idList(c.approver_roles), pingRole: c.ping_role_id || null,
    };
}

// ── who may answer ──────────────────────────────────────────────────────────────────────────

/** Why this person may not answer requests here, or null. Whoever may set up the bot, and the roles the server chose. */
export async function whyNotAnswer(guild, userId, { member = null } = {}) {
    const actor = await actorIn(guild, userId, { member });
    if (!actor) return 'You are not in this server, or Discord did not answer just now. Try again in a moment.';
    if (actor.free || actor.permissions?.has?.(PermissionFlagsBits.ManageGuild) || await isManager(actor.member)) return null;
    const { roles } = await settingsOf(guild.id);
    if (roles.some((r) => actor.member?.roles?.cache?.has(r))) return null;
    return 'Only staff can answer requests: people who manage the server, and the roles chosen for it on the dashboard.';
}

// ── the message with the button ─────────────────────────────────────────────────────────────

export function panelPayload(guildId) {
    return {
        embeds: [new EmbedBuilder()
            .setColor(themeColor(guildId, 'primary'))
            .setTitle('Get your stream announced')
            .setDescription('Do you stream on Twitch, Kick, YouTube or TikTok? Press the button and paste a link to your channel. Staff look at every request, and you get the answer by direct message.')],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stream_request_open').setLabel('Ask for announcements').setStyle(ButtonStyle.Primary))],
        allowedMentions: NO_PINGS,
    };
}

async function savePanel(guildId, channelId, messageId, { fromBefore = false } = {}) {
    await pool.execute(
        `INSERT INTO stream_request_panels (guild_id, channel_id, message_id, from_before) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id), message_id = VALUES(message_id)`, [guildId, channelId, messageId, fromBefore ? 1 : 0]);
}

/** Is a message with the button known here: { channel_id, message_id } or null. */
export async function panelOf(guildId) {
    const [rows] = await pool.execute('SELECT channel_id, message_id FROM stream_request_panels WHERE guild_id = ?', [guildId]);
    return rows[0]?.message_id ? rows[0] : null;
}

/**
 * Until migration 715 everybody who could see a request could approve it; now it takes staff. A server whose button is from
 * then is told so on the page and in the overview's "need attention" (core/settings-agreement.js), until somebody has saved
 * the settings of the requests, with or without a role in "Who else can answer".
 */
export async function approversUnseen(guildId) {
    const [rows] = await pool.execute('SELECT from_before FROM stream_request_panels WHERE guild_id = ?', [guildId]);
    return !!Number(rows[0]?.from_before);
}
export async function approversSeen(guildId) {
    await pool.execute('UPDATE stream_request_panels SET from_before = 0 WHERE guild_id = ?', [guildId]);
}

const messageAt = async (guild, channelId, messageId) => {
    const channel = guild.channels.cache.get(String(channelId)) ?? await guild.channels.fetch(String(channelId)).catch(() => null);
    return channel?.messages?.fetch ? channel.messages.fetch(String(messageId)).catch(() => null) : null;
};

/**
 * Bring the message with the button in line with the settings: one message in the chosen channel while requests are on,
 * none while they are off. Returns a sentence for the person who saved ('' when there is nothing to say).
 */
export async function syncPanel(guildId) {
    const s = await settingsOf(guildId);
    const guild = guildOf(guildId);
    const known = await panelOf(guildId);
    const wanted = s.on ? s.panelChannel : null;
    if (!guild) return wanted || known ? 'The bot is not available right now, so the message with the button changes the next time you save.' : '';

    if (known && known.channel_id !== wanted) {
        const old = await messageAt(guild, known.channel_id, known.message_id);
        await old?.delete?.().catch(() => {});
        await pool.execute('UPDATE stream_request_panels SET channel_id = NULL, message_id = NULL WHERE guild_id = ?', [guildId]);   // the row stays: from_before
        if (!wanted) return 'The message with the button was taken down.';
    }
    if (!s.on) return '';
    if (!wanted || !s.requestsChannel) return 'Choose a channel for the button and one for the requests: until then nobody can ask.';

    const channel = guild.channels.cache.get(wanted) ?? await guild.channels.fetch(wanted).catch(() => null);
    if (!channel?.isTextBased?.()) return 'The channel for the button does not exist any more. Choose another one.';
    const can = channel.permissionsFor?.(guild.members.me);
    const missing = ['ViewChannel', 'SendMessages', 'EmbedLinks'].filter((p) => can && !can.has(PermissionFlagsBits[p]));
    if (missing.length) return `The button is not posted: the bot needs ${missing.map((p) => p.replace(/([a-z])([A-Z])/g, '$1 $2')).join(', ')} in #${channel.name}.`;
    try {
        const here = known?.channel_id === wanted ? await messageAt(guild, wanted, known.message_id) : null;
        if (here) { await here.edit(panelPayload(guildId)); return ''; }
        const posted = await channel.send(panelPayload(guildId));
        await savePanel(guildId, wanted, posted.id);
        return `The message with the button is in #${channel.name}.`;
    } catch (error) {
        logger.warn(`[StreamRequests] the button could not be posted in ${guildId}: ${error.message}`);
        return 'Discord did not take the message with the button. Try again in a minute.';
    }
}

/** /admin setup-requests: the same settings as the page, and the message with the button. */
export async function switchOn(guildId, { panelChannelId, requestsChannelId, by = null }) {
    await setConfig(FEATURE, guildId, { enabled: 1, panel_channel_id: panelChannelId, requests_channel_id: requestsChannelId }, by);
    const said = await syncPanel(guildId);
    return await approversUnseen(guildId) ? `${said} Moderators can approve again once you add their role on the Streamer sign-up page.`.trim() : said;
}

/**
 * A button from before the page existed (/admin setup-requests, until migration 715) says itself where requests go. A
 * server that posted one has requests in use: its choice becomes the settings, once. Returns whether it did.
 */
export async function adoptOldPanel({ guildId, channelId, messageId, requestsChannelId }) {
    const [[saved]] = await pool.execute('SELECT 1 AS yes FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [guildId, FEATURE]);
    if (saved || !/^\d{15,25}$/.test(String(requestsChannelId))) return false;
    await savePanel(guildId, channelId, messageId, { fromBefore: true });   // first: when it fails, the next press tries the whole takeover again
    await setConfig(FEATURE, guildId, { enabled: 1, panel_channel_id: channelId, requests_channel_id: requestsChannelId });
    logger.info(`[StreamRequests] ${guildId}: the button posted earlier is in use, settings taken over`);
    return true;
}

// ── asking ──────────────────────────────────────────────────────────────────────────────────

/** YouTube's older addresses, with a name that is not the handle: lookUp() goes by the whole address. */
const OLD_YOUTUBE = /^https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:c|user)\/([^/?#\s]+)/i;

/** A link to a channel that can be announced, with or without https:// : { platform, username, address } or { error }. */
export function readLink(text) {
    const raw = String(text || '').trim();
    const address = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const old = OLD_YOUTUBE.exec(address);
    const found = old ? { platform: 'youtube', username: old[1] } : parseStreamUrl(address);
    if (!found) return { error: 'That is not a link to a channel. It looks like https://twitch.tv/yourname. Kick, YouTube and TikTok work too.' };
    if (SITE_NAMES[found.platform]) return { platform: found.platform, username: found.username, address };
    return { error: pausedPlatformText(found.platform) || 'Streams on that site cannot be announced. Twitch, Kick, YouTube and TikTok can.' };
}

/** The account behind a name, or null. A YouTube channel is known by its id, not by what its address says; its handle is the name. */
async function lookUp({ platform, username, address }) {
    if (platform !== 'youtube') return resolveStreamerIdentity(platform, username);
    const id = (await resolveYouTubeChannelId(address || username).catch(() => null))?.channelId;
    return id ? { platformUserId: id, canonicalUsername: (await youtubeHandles([id])).get(id) || username, profileImageUrl: null } : null;
}

/**
 * What this server knows of the account: is it announced already, and whose is it. A sign-in to the account by its owner
 * counts in every server, anything else only here (core/streamer-links.js).
 */
async function knownHere(guildId, r) {
    // YouTube channels added before their id was looked up have the handle in its place.
    const [[streamer]] = await pool.execute(
        'SELECT * FROM streamers WHERE platform = ? AND platform_user_id IN (?, ?)', [r.platform, r.platform_user_id, r.platform === 'youtube' ? r.username : r.platform_user_id]);
    if (!streamer) return { announced: false, owner: null, signedIn: false };
    const [subs] = await pool.execute('SELECT paused, departed_reason FROM subscriptions WHERE guild_id = ? AND streamer_id = ?', [guildId, streamer.streamer_id]);
    const signedIn = streamer.discord_link_source === 'signin';
    return {
        announced: subs.some((s) => !Number(s.paused) && s.departed_reason !== 'manual'), signedIn,
        owner: signedIn ? streamer.discord_user_id : subs.length ? (await serverLink(guildId, streamer.streamer_id)).userId : null,
    };
}

const NOT_HERE = 'This server does not announce that channel. Ask staff if you think that is a mistake.';
const blockedHere = async (guildId, userId, r) => await isDiscordUserBlocked(guildId, userId)
    || !!(await findBlockedStreamer(guildId, { platform: r.platform, platformUserId: r.platform_user_id, username: r.username }));

const openRow = async (id, guildId) => (await pool.execute('SELECT * FROM stream_requests WHERE id = ? AND guild_id = ?', [id, guildId]))[0][0] || null;

/**
 * Save a member's request and show it to staff. `text` is for the member either way.
 * @param {{ guild: object, user: object, member?: object, link: string, note?: string|null }} asked
 */
export async function ask({ guild, user, member = null, link, note = null }, { find = lookUp } = {}) {
    const s = await settingsOf(guild.id);
    if (!s.on) return no('This server does not take requests at the moment.');
    const read = readLink(link);
    if (read.error) return no(read.error);
    const site = SITE_NAMES[read.platform];
    const account = await find(read);
    if (!account) return no(`${site} did not show a channel called "${escapeMarkdown(read.username)}". Check the link. If it is right, try again in a few minutes.`);
    const r = { platform: read.platform, platform_user_id: String(account.platformUserId).slice(0, 100), username: String(account.canonicalUsername).slice(0, 100) };

    if (await blockedHere(guild.id, user.id, r)) return no(NOT_HERE);
    const known = await knownHere(guild.id, r);
    if (known.announced) return no(`${name(r)} is announced here already.`);
    const others = !!known.owner && known.owner !== user.id;
    if (others && known.signedIn) return no(`Somebody else has signed in to ${name(r)} as their own, so it cannot be announced as yours.`);
    const [[waiting]] = await pool.execute(
        "SELECT id, username, platform FROM stream_requests WHERE guild_id = ? AND user_id = ? AND platform = ? AND status = 'open'", [guild.id, user.id, r.platform]);
    if (waiting) return no(`Your request for ${name(waiting)} is still with staff. You get the answer by direct message.`);

    const [saved] = await pool.execute(
        'INSERT INTO stream_requests (guild_id, user_id, platform, platform_user_id, username, note, doubt) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [guild.id, user.id, r.platform, r.platform_user_id, r.username, String(note || '').trim().slice(0, NOTE_MAX) || null,
            others ? 'linked' : looksLikeOwnedChannel(member || { user }, r.username) ? null : 'name']);
    const request = await openRow(saved.insertId, guild.id);
    await showToStaff(guild, request, s);
    return yes(`Thank you. Staff look at ${name(r)}, and you get the answer by direct message. If yours are closed, press the button again later to read it.`, { id: saved.insertId });
}

/**
 * A sign-up (core/stream-signup.js) of a channel that is not known to be this member's: the same row, message and answer as a
 * request. `channelId`: where the sign-up announces. Without a channel for requests it waits on the page only, and the overview
 * says so (core/settings-agreement.js).
 */
export async function askForSignUp({ guild, user, member = null, platform, identity, channelId }) {
    const r = { platform, platform_user_id: String(identity.platformUserId).slice(0, 100), username: String(identity.canonicalUsername).slice(0, 100) };
    if (await blockedHere(guild.id, user.id, r)) return no(NOT_HERE);
    const known = await knownHere(guild.id, r);
    if (known.signedIn && known.owner !== user.id) return no(`Somebody else has signed in to ${name(r)} as their own, so it cannot be announced as yours.`);
    const waits = `Staff check that ${name(r)} is yours before it is announced. You get the answer by direct message.`;
    const [[waiting]] = await pool.execute(
        "SELECT id, username, platform, platform_user_id FROM stream_requests WHERE guild_id = ? AND user_id = ? AND platform = ? AND status = 'open'", [guild.id, user.id, r.platform]);
    // The same channel again is still waiting; another one is not taken before that is answered.
    if (waiting) return no(`Your sign-up for ${name(waiting)} is still with staff. You get the answer by direct message.`, { waiting: waiting.platform_user_id === r.platform_user_id });
    const [saved] = await pool.execute(
        'INSERT INTO stream_requests (guild_id, user_id, platform, platform_user_id, username, doubt, announce_channel_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [guild.id, user.id, r.platform, r.platform_user_id, r.username, looksLikeOwnedChannel(member || { user }, r.username) ? null : 'name', channelId]);
    await showToStaff(guild, await openRow(saved.insertId, guild.id), await settingsOf(guild.id));
    return yes(waits, { waiting: true });
}

/** Why staff should look twice before they say that the channel is this member's (stream_requests.doubt). */
export const DOUBTS = Object.freeze({
    name: 'Their Discord name does not look like the name of the channel. Check that it is theirs.',
    linked: 'So far this channel is linked to another member here. Approve only if it belongs to the person who asks: from then on it is linked to them.',
});

/** The message staff see: who asks for what, and while it is open the buttons. */
export function requestCard(guildId, r, { ping = null } = {}) {
    const open = r.status === 'open';
    const url = channelUrl(r.platform, r.username);
    const lines = [`<@${r.user_id}> asks for **${url ? `[${escapeMarkdown(r.username)}](${url})` : escapeMarkdown(r.username)}** on ${SITE_NAMES[r.platform] || r.platform} to be announced here.`];
    if (open && r.announce_channel_id) lines.push('', `They used the sign-up channel, and the bot does not know yet that this channel is theirs. Once approved it is announced in <#${r.announce_channel_id}>, or where you have it already if this server follows it.`);
    if (r.note) lines.push('', `> ${escapeMarkdown(r.note).replace(/\n/g, '\n> ')}`);
    if (open && DOUBTS[r.doubt]) lines.push('', DOUBTS[r.doubt]);
    if (!open) lines.push('', `${r.status === 'approved' ? 'Approved' : 'Refused'}${r.decided_by ? ` by <@${r.decided_by}>` : ''}${r.reason ? `: ${escapeMarkdown(r.reason)}` : ''}`);
    const button = (id, label, style) => new ButtonBuilder().setCustomId(`${id}:${r.id}`).setLabel(label).setStyle(style);
    return {
        content: open && ping ? `<@&${ping}>` : '',
        embeds: [new EmbedBuilder()
            .setColor(themeColor(guildId, open ? 'primary' : r.status === 'approved' ? 'success' : 'danger'))
            .setTitle('Stream request').setDescription(lines.join('\n')).setTimestamp(new Date(r.created_at || Date.now()))],
        components: open ? [new ActionRowBuilder().addComponents(
            button('stream_request_yes', 'Approve', ButtonStyle.Success), button('stream_request_no', 'Refuse', ButtonStyle.Danger))] : [],
        allowedMentions: open && ping ? { parse: [], roles: [ping] } : NO_PINGS,
    };
}

async function showToStaff(guild, r, s) {
    const channel = s.requestsChannel ? guild.channels.cache.get(s.requestsChannel) ?? await guild.channels.fetch(s.requestsChannel).catch(() => null) : null;
    const message = await channel?.send?.(requestCard(guild.id, r, { ping: s.pingRole })).catch((e) => { logger.warn(`[StreamRequests] request ${r.id} not posted: ${e.message}`); });
    if (message) await pool.execute('UPDATE stream_requests SET card_channel_id = ?, card_message_id = ? WHERE id = ?', [channel.id, message.id, r.id]);
}

// ── answering ───────────────────────────────────────────────────────────────────────────────

/** Put the channel on the server's list, or start it again when it was paused or taken off before, as this member's stream. */
async function follow(guildId, r, channelId) {
    const streamerId = await upsertStreamerByIdentity(pool, r.platform, { platformUserId: r.platform_user_id, canonicalUsername: r.username, profileImageUrl: null });
    const [[there]] = await pool.execute('SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ?', [guildId, streamerId]);
    if (there) {
        await restartSubscriptions(guildId, { streamerId });
        if (channelId && !r.announce_channel_id) await pool.execute('UPDATE subscriptions SET announcement_channel_id = ? WHERE guild_id = ? AND streamer_id = ?', [channelId, guildId, streamerId]);
    } else {
        const end = await streamEndForNew(guildId);
        await pool.execute(
            'INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, delete_on_end, edit_on_end) VALUES (?, ?, ?, ?, ?)',
            [guildId, streamerId, channelId, end.delete_on_end, end.edit_on_end]);
    }
    await linkInServer({ guildId, streamerId, userId: r.user_id, source: 'staff' });
}

/** What the member reads about their request. */
export function answerPayload(guild, r) {
    const approved = r.status === 'approved';
    return {
        embeds: [new EmbedBuilder()
            .setColor(themeColor(guild.id, approved ? 'success' : 'primary'))
            .setTitle(approved ? 'Your stream is announced from now on' : 'Your request was not accepted')
            .setDescription([
                approved ? `**${escapeMarkdown(guild.name)}** posts when ${name(r)} goes live.` : `**${escapeMarkdown(guild.name)}** does not announce ${name(r)}.`,
                r.reason ? `Staff wrote: ${escapeMarkdown(r.reason)}` : null,
            ].filter(Boolean).join('\n'))],
        allowedMentions: NO_PINGS,
    };
}

async function tell(guild, r) {
    const user = await guild.client.users.fetch(r.user_id).catch(() => null);
    const sent = await Promise.resolve(user?.send?.(answerPayload(guild, r))).then((m) => !!m, () => false);
    if (sent) await pool.execute('UPDATE stream_requests SET answered = 1 WHERE id = ?', [r.id]);
    return sent;
}

/** The newest answer this member could not be sent (closed direct messages); the button shows it the next time. */
export async function unreadAnswer(guildId, userId) {
    const [rows] = await pool.execute(
        "SELECT * FROM stream_requests WHERE guild_id = ? AND user_id = ? AND status <> 'open' AND answered = 0 ORDER BY id DESC LIMIT 1", [guildId, userId]);
    return rows[0] || null;
}
export async function markRead(guildId, userId) {
    await pool.execute("UPDATE stream_requests SET answered = 1 WHERE guild_id = ? AND user_id = ? AND status <> 'open'", [guildId, userId]);
}

/**
 * Say yes or no. The caller has asked whyNotAnswer() first. The first answer counts: the row changes hands in one
 * statement, so two people pressing at once do not both answer.
 */
export async function answer({ guild, id, approve, by, reason = null }) {
    const r = await openRow(id, guild.id);
    if (!r) return no('That request does not exist any more.');
    if (r.status !== 'open') { await redraw(guild, r); return no(`This request was ${r.status} already${r.decided_by ? ` by <@${r.decided_by}>` : ''}.`); }

    // 10007 Unknown Member, 10013 Unknown User: they left. Any other failure is Discord's, and the answer goes ahead.
    const left = await guild.members.fetch(r.user_id).then(() => false, (e) => e?.code === 10007 || e?.code === 10013);
    const status = approve && !left ? 'approved' : 'refused';
    const why = left ? 'they left the server' : String(reason || '').trim().slice(0, REASON_MAX) || null;
    const [claimed] = await pool.execute(
        "UPDATE stream_requests SET status = ?, decided_by = ?, decided_at = NOW(), reason = ? WHERE id = ? AND status = 'open'", [status, by, why, r.id]);
    if (!claimed.affectedRows) return no('Somebody else answered this request just now.');

    if (status === 'approved') {
        try {
            await follow(guild.id, r, r.announce_channel_id || (await settingsOf(guild.id)).announceChannel);
        } catch (error) {
            logger.error('[StreamRequests] could not follow an approved streamer', { guildId: guild.id, request: r.id, error: error.message });
            await pool.execute("UPDATE stream_requests SET status = 'open', decided_by = NULL, decided_at = NULL, reason = NULL WHERE id = ?", [r.id]);
            return no('That could not be saved. Try again in a minute.');
        }
    }
    const now = { ...r, status, decided_by: by, reason: why };
    await redraw(guild, now);
    if (left) return no(`They are not in this server any more, so the request for ${name(r)} was closed.`);
    const told = await tell(guild, now);
    logger.info(`[StreamRequests] ${guild.id}: request ${r.id} ${status}`);
    return yes(`${status === 'approved' ? `${name(r)} is on the streamer list now.` : `The request for ${name(r)} was refused.`} ${told ? 'They got a direct message.' : 'Their direct messages are closed: they see the answer when they press the button again.'}`);
}

async function redraw(guild, r) {
    if (!r.card_message_id) return;
    const message = await messageAt(guild, r.card_channel_id, r.card_message_id);
    await message?.edit?.(requestCard(guild.id, r)).catch(() => {});
}

/**
 * A request message from before migration 715 carries the request in its fields. Saved once, so it can be answered; returns its
 * id. It was typed freely then, so the channel is looked for by the link, by a link in the wrong box, and by site and name.
 * To approve it, the channel has to be found (null when it is not: the message stays open). Refusing needs no channel.
 */
export async function importOldRequest(guildId, { userId, platform, username, link, note, channelId, messageId, approve }, { find = lookUp } = {}) {
    const [[known]] = await pool.execute('SELECT id FROM stream_requests WHERE guild_id = ? AND card_message_id = ?', [guildId, messageId]);
    if (known) return known.id;
    const typed = Object.keys(SITE_NAMES).find((p) => String(platform || '').toLowerCase().replace(/[^a-z]/g, '').includes(p));
    const called = String(username || '').trim().replace(/^@/, '');
    let r = approve ? null : { platform: typed || 'unknown', platform_user_id: called || '-', username: called || '-' };
    for (const guess of approve ? [readLink(link), readLink(called), { platform: typed, username: called }] : []) {
        const account = guess.platform && guess.username ? await find(guess) : null;
        if (!account) continue;
        r = { platform: guess.platform, platform_user_id: String(account.platformUserId), username: String(account.canonicalUsername || guess.username) };
        break;
    }
    if (!r) return null;
    const [saved] = await pool.execute(
        'INSERT INTO stream_requests (guild_id, user_id, platform, platform_user_id, username, note, card_channel_id, card_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [guildId, userId, r.platform, r.platform_user_id.slice(0, 100), r.username.slice(0, 100), String(note || '').slice(0, NOTE_MAX) || null, channelId, messageId]);
    return saved.insertId;
}

/** For the page: what waits for an answer, and the last ones answered. */
export async function listRequests(guildId, { answered = 20 } = {}) {
    const [open] = await pool.execute("SELECT * FROM stream_requests WHERE guild_id = ? AND status = 'open' ORDER BY id", [guildId]);
    const [done] = await pool.execute(`SELECT * FROM stream_requests WHERE guild_id = ? AND status <> 'open' ORDER BY id DESC LIMIT ${Number(answered)}`, [guildId]);
    const view = (r) => ({
        id: r.id, user_id: r.user_id, platform: r.platform, site: SITE_NAMES[r.platform] || r.platform, username: r.username, url: channelUrl(r.platform, r.username),
        note: r.note || null, doubt: r.status === 'open' ? DOUBTS[r.doubt] || null : null, signup: !!r.announce_channel_id, at: r.created_at, status: r.status, reason: r.reason || null, decided_by: r.decided_by || null,
    });
    return { open: open.map(view), answered: done.map(view) };
}
