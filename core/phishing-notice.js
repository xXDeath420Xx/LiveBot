/*
 * What people hear when the phishing protection took a message away.
 *
 *   the member   a DM, where the server wants one: phishing_config.dm_user (the Phishing links page) is 1 or 0, and NULL
 *                while nobody chose; then it is as the server's other filters do (tellsMember). At most one in ten
 *                minutes: a hacked account posts the same link in every channel.
 *   the staff    "This was wrong" on the alert, when a name on the phishing list was the reason (wrongButton). It asks why
 *                and sends a dispute to the bot's reviewers (interactions/buttons/domain_report.js, core/domain-reports.js).
 *                The name is read back from the card (disputedName), so it works without the detection log too.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const QUIET_MS = 10 * 60_000;
const told = new Map();   // guild:user -> when. One bot serves a server, so this process saw every copy.

/** Does this server want the member told? `config` is its phishing_config row (or null). */
export async function tellsMember(guildId, config) {
    const chosen = config?.dm_user;
    if (chosen !== null && chosen !== undefined) return !!Number(chosen);
    const [rows] = await pool.execute(
        `SELECT 1 FROM commission_spam_config WHERE guild_id = ? AND enabled = 1 AND dm_user = 1
         UNION ALL SELECT 1 FROM link_policy_config WHERE guild_id = ? AND enabled = 1 AND dm_user = 1 LIMIT 1`,
        [guildId, guildId]);
    return rows.length > 0;
}

/** Save the page's switch. While nobody has chosen and the box shows what that means here, it stays that way. */
export async function saveTellsMember(guildId, on) {
    const [rows] = await pool.execute('SELECT * FROM phishing_config WHERE guild_id = ?', [guildId]);
    if ((rows[0]?.dm_user ?? null) === null && await tellsMember(guildId, null) === !!on) return;
    await pool.execute('UPDATE phishing_config SET dm_user = ? WHERE guild_id = ?', [on ? 1 : 0, guildId]);
}

/**
 * The DM. The address is written as evil[.]example: the bot must never send a working link that is on a scam list.
 * @param {{ server:string, domain?:string|null, picture?:boolean, report?:boolean }} p  domain: null when a picture was the
 *        reason; picture: the link was in one; report: it looked like a report, so nothing is done to the member
 */
export function removedText({ server, domain = null, picture = false, report = false }) {
    const why = domain
        ? `${picture ? 'a picture in it showed' : 'it had'} a link to \`${String(domain).replaceAll('.', '[.]')}\`, which is on the list of known scam sites`
        : 'a picture in it looks like a known scam';
    return [
        `Your message in **${server}** was removed automatically because ${why}.`,
        report
            ? 'It reads like a report, so nothing else was done.'
            : 'If you did not send it, somebody else may be using your account. Change your Discord password.',
        domain
            ? 'If the site is safe, tell a moderator there. They can ask for the block to be lifted.'
            : 'If the picture is harmless, tell a moderator there.',
    ].join('\n');
}

/**
 * Tell the member that their message was removed, where the server wants that. Never throws (many people take no DMs).
 * @returns {Promise<boolean>} true when a DM went out
 */
export async function tellMember(message, config, { domain = null, picture = false, report = false } = {}) {
    const { guild, author } = message;
    const key = `${guild.id}:${author.id}`;
    const now = Date.now();
    try {
        if (now - (told.get(key) ?? 0) < QUIET_MS || !await tellsMember(guild.id, config)) return false;
        told.set(key, now);
        if (told.size > 2000) for (const [k, at] of told) if (now - at >= QUIET_MS) told.delete(k);
        await author.send({ content: removedText({ server: guild.name, domain, picture, report }), allowedMentions: { parse: [] } });
        return true;
    } catch (err) {
        logger.debug(`[PhishingNotice] ${author.id} not told in ${guild.id}: ${err.message}`);
        return false;
    }
}

const NAME_FIELD = 'Matched Domain';

/** The alert's field with the name that was on the list; the button reads it back. */
export const nameField = (domain) => ({ name: NAME_FIELD, value: `\`${domain}\``, inline: true });

/** The alert's buttons. */
export const wrongButton = () => [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('phish_wrong:1').setLabel('This was wrong').setStyle(ButtonStyle.Secondary))];

/** The listed name an alert is about, or null. */
export function disputedName(message) {
    const value = message?.embeds?.[0]?.fields?.find((f) => f.name === NAME_FIELD)?.value;
    return /^`([^`\s]+)`$/.exec(value || '')?.[1] ?? null;
}

export default { tellsMember, saveTellsMember, tellMember, removedText, nameField, wrongButton, disputedName };
