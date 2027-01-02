/**
 * Confessions that wait for staff ("Require approval" on the Confessions page): the card in the review channel with its
 * buttons, who may press them, and the decision itself, shared with the dashboard. Nothing here knows who sent one:
 * that stays in confession_senders, for server admins on the dashboard.
 *
 * confessions.approved: 0 waiting, 1 approved (message_id is the post), -1 rejected.
 * confessions.content_warning (migration 796): the warning a reviewer approved it with. The post then shows that line and hides the
 *   text behind spoiler marks. Empty for a plain approval.
 * confession_config.reviewer_role_ids (migration 796): roles whose members may decide from the card, as a JSON list of ids.
 * Both are read with SELECT *, so a database from before the migration has no warnings and no reviewer roles, and the rest works.
 */
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';
import { liveConfigAccess } from './protection-exempt.js';

const STATE = { 1: 'approved', '-1': 'rejected' };

/** The longest content warning, in characters. */
export const WARNING_MAX = 60;
export const REVIEWER_ROLES_MAX = 20;
export const REVIEW_REFUSAL = 'To approve or reject confessions you need **Manage Server**, a bot manager role, or one of the reviewer roles set on the Confessions page.';

/** Discord's limits: one description, and all the text of one message's embeds together. */
const DESCRIPTION_MAX = 4096, EMBEDS_MAX = 6000;
const ZERO_WIDTH = '\u200b';
/** Around each hidden part: the marks twice, and a zero-width space at either end. */
const MARKS = 6;

const TITLE = (number) => `📝 Confession #${number}`;
const FOOTER = 'Anonymous';

/** The anonymous post a confession becomes. */
export function confessionEmbed(guildId, number, text) {
    return new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle(TITLE(number))
        .setDescription(String(text || '').slice(0, DESCRIPTION_MAX))
        .setFooter({ text: FOOTER })
        .setTimestamp();
}

/**
 * What a reviewer typed as the warning, as one line: { warning } or { error }. Links have no place in it; the server's word and
 * link filters are asked by whoever takes it in (core/own-words.js for the form, the route for the dashboard).
 */
export function readWarning(raw) {
    const warning = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u2064\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!warning) return { error: 'Say what the warning is about, for example "self-harm".' };
    if (warning.length > WARNING_MAX) return { error: `A content warning can be up to ${WARNING_MAX} characters long. That one has ${warning.length}.` };
    if (/https?:\/\/|www\.|discord\.gg\b|discord(?:app)?\.com\/invite/i.test(warning)) return { error: 'A content warning cannot have a link in it.' };
    return { warning };
}

/** A reviewer's warning as plain words: a backslash before every character Discord would read as formatting, a link or a mention. */
export function plainWords(text) {
    return String(text ?? '').replace(/[\\*_~|`>#[\]()<]/g, '\\$&');
}

/**
 * A member's text so that it cannot end the spoiler it is put in. Two pipes in a row would close it early, so a zero-width space
 * goes between them. A backtick would start code, which not every Discord app hides inside a spoiler, so it becomes an apostrophe.
 */
export function spoilerSafe(text) {
    return String(text ?? '').replace(/`/g, "'").replace(/\|(?=\|)/g, `|${ZERO_WIDTH}`);
}

/** Without half of a character that takes two places (an emoji) at the end. */
const whole = (text) => text.replace(/[\ud800-\udbff]$/, '');

/** One part between the marks. A pipe at either end would join them, and a backslash at the end would escape the closing ones. */
const hidden = (part) => `||${part.startsWith('|') ? ZERO_WIDTH : ''}${part}${ZERO_WIDTH}||`;

/**
 * The hidden text in as many parts as it needs, each with its own marks so that none is cut off: the first has `firstRoom`
 * characters, the later ones a whole description, all together `totalRoom`. What is past that is left out, with an ellipsis.
 */
function hiddenParts(text, firstRoom, totalRoom) {
    const parts = [];
    let rest = spoilerSafe(text), left = totalRoom;
    while (rest) {
        const room = Math.min(parts.length ? DESCRIPTION_MAX : firstRoom, left) - MARKS;
        if (room < 2) break;
        const part = rest.length > room ? whole(rest.slice(0, room)) : rest;
        parts.push(part);
        rest = rest.slice(part.length);
        left -= part.length + MARKS;
    }
    if (rest && parts.length) parts.push(`${whole(parts.pop().slice(0, -1))}…`);
    return parts.map(hidden);
}

/**
 * The message a confession is posted as. With a warning: the same post, the warning in plain view and the text behind spoiler
 * marks, so nobody reads it by accident. Nothing in it pings.
 */
export function confessionPost(guildId, number, text, warning = null) {
    if (!warning) return { embeds: [confessionEmbed(guildId, number, text)], allowedMentions: { parse: [] } };
    const head = `**Content warning: ${plainWords(warning)}**\n\n`;
    const title = TITLE(number);
    const parts = hiddenParts(text, DESCRIPTION_MAX - head.length, EMBEDS_MAX - title.length - FOOTER.length - head.length);
    if (!parts.length) parts.push('');
    const color = themeColor(guildId, 'primary');
    const embeds = parts.map((part, n) => {
        const embed = new EmbedBuilder().setColor(color).setDescription(n ? part : `${head}${part}`.trimEnd());
        if (!n) embed.setTitle(title);
        if (n === parts.length - 1) embed.setFooter({ text: FOOTER }).setTimestamp();
        return embed;
    });
    return { embeds, allowedMentions: { parse: [] } };
}

/** What staff see in the review channel for a waiting confession. */
export function reviewCard(guildId, { id, number, text }) {
    const base = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');
    return {
        embeds: [new EmbedBuilder()
            .setColor(themeColor(guildId, 'warning'))
            .setTitle(`Confession #${number} is waiting for review`)
            .setURL(`${base}/manage/${guildId}?page=confessions`)
            .setDescription(String(text || '').slice(0, 4000))
            .setFooter({ text: 'Approve posts it without a name. With a warning, the text is hidden until a member clicks it. Reject keeps it private.' })],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`cfr:approve:${id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`cfr:warn:${id}`).setLabel('Approve with warning').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`cfr:reject:${id}`).setLabel('Reject').setStyle(ButtonStyle.Danger),
        )],
        allowedMentions: { parse: [] },
    };
}

/** The reviewer roles a server saved, as ids. None in a database from before migration 796. */
export function reviewerRoleIds(config) {
    const raw = config?.reviewer_role_ids;
    if (!raw) return [];
    try {
        const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(list) ? [...new Set(list.map(String))].filter((id) => /^\d{17,20}$/.test(id)) : [];
    } catch {
        return [];
    }
}

/** Those of the ids that count: a role that still exists, and neither @everyone nor the role of a bot or an integration. */
export function usableReviewerRoles(guild, ids) {
    return ids.filter((id) => {
        const role = guild?.roles?.cache?.get(id);
        return !!role && id !== guild.id && !role.managed;
    });
}

/**
 * Whether this member may approve or reject from the card: the people who may on the dashboard (Manage Server, or a bot manager
 * role), or a member with one of the server's reviewer roles. A reviewer role gives nothing else.
 */
export async function mayReview(guild, userId) {
    const access = await liveConfigAccess(guild, userId);
    if (access.ok) return true;
    if (!access.member) return false;
    const [[config]] = await pool.execute('SELECT * FROM confession_config WHERE guild_id = ?', [guild.id]);
    return usableReviewerRoles(guild, reviewerRoleIds(config)).some((id) => access.member.roles.cache.has(id));
}

/**
 * Approve (post it in the confession channel, with a content warning or without) or reject a waiting confession. Only one of two
 * decisions made in the same moment, from the card and from the dashboard, goes through, so it is never posted twice.
 * @param {object} p guild (live, null while the bot is not connected), guildId, confessionId, decision 'approve' | 'reject',
 *                   warning (with 'approve': a line from readWarning(), or nothing)
 * @returns {Promise<{ ok: true, number, warning } | { ok: false, status: number, error: string, decided?: 'approved'|'rejected', number?, warning? }>}
 */
export async function decideConfession({ guild, guildId, confessionId, decision, warning = null }) {
    const [[row]] = await pool.execute('SELECT * FROM confessions WHERE id = ? AND guild_id = ?', [confessionId, guildId]);
    if (!row) return { ok: false, status: 404, error: 'That confession no longer exists.' };
    const number = row.confession_number;
    const claim = async (to) => {
        const [res] = await pool.execute('UPDATE confessions SET approved = ? WHERE id = ? AND guild_id = ? AND approved = 0', [to, confessionId, guildId]);
        return res.affectedRows > 0;
    };
    const taken = async () => {
        const [[now]] = await pool.execute('SELECT * FROM confessions WHERE id = ? AND guild_id = ?', [confessionId, guildId]);
        const decided = STATE[now?.approved] ?? 'approved';
        const warned = decided === 'approved' && now?.content_warning ? String(now.content_warning) : null;
        return { ok: false, status: 409, error: `Confession #${number} was already ${decided}${warned ? ' with a warning' : ''}.`, decided, number, warning: warned };
    };

    if (decision === 'reject') return (await claim(-1)) ? { ok: true, number, warning: null } : taken();

    const [[config]] = await pool.execute('SELECT channel_id FROM confession_config WHERE guild_id = ?', [guildId]);
    if (!guild) return { ok: false, status: 503, error: 'The bot is not connected to this server right now.' };
    const channel = guild.channels.cache.get(config?.channel_id || row.channel_id);
    if (!channel?.isTextBased?.()) return { ok: false, status: 400, error: 'The confession channel is gone. Choose another one on the Confessions page first.' };
    if (!(await claim(1))) return taken();
    try {
        const message = await channel.send(confessionPost(guildId, number, row.content, warning));
        await pool.execute('UPDATE confessions SET message_id = ? WHERE id = ? AND guild_id = ?', [message.id, confessionId, guildId]);
        if (warning) {
            // It is posted either way. Without the column (before migration 796) the pages just do not show the warning.
            await pool.execute('UPDATE confessions SET content_warning = ? WHERE id = ? AND guild_id = ?', [warning, confessionId, guildId])
                .catch((err) => { if (err?.code !== 'ER_BAD_FIELD_ERROR') logger.warn('[Confessions] The content warning was not saved', { guildId, confessionId, error: err.message }); });
        }
        return { ok: true, number, warning: warning || null };
    } catch (err) {
        logger.warn('[Confessions] An approved confession could not be posted', { guildId, confessionId, error: err.message });
        await pool.execute('UPDATE confessions SET approved = 0 WHERE id = ? AND guild_id = ? AND message_id IS NULL', [confessionId, guildId]);
        return { ok: false, status: 502, error: `The bot could not post in #${channel.name}. Check that it may send messages there; the confession is still waiting.` };
    }
}
