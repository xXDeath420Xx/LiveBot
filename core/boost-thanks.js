/**
 * Thanks for boosting the server (Welcome messages page, "Boost thanks"; welcome_settings.boost_*, migration 660).
 *
 *   a boost starts   one post in the chosen channel, made by the code of the welcome post (text or embed, banner, light designs), and
 *                    the extra role
 *   a boost ends     the extra role goes again, if the bot gave it
 *
 * guild_boosters has a row for each member who boosts a server that uses this, from when the bot noticed until the boost ends. That row
 * is what makes a boost count once: the member update (events/guildMemberUpdate.js, in the process that runs the server's bot) and the
 * hourly pass (jobs/boost-thanks-scheduler.js, in the bot process) both start with INSERT IGNORE, and only one of them gets in. The pass
 * finds what happened while the bot was away: it asks Discord about everybody with a row, and starts the boosters it knows without one.
 * Discord tells a bot that a member boosts, not how often, so a second boost of the same member is not thanked again.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { readableName } from '../utils/channel-name-style.js';
import { cardDesignColumns, designsInUse } from '../utils/welcome-card-palettes.js';
import { recordBotMessage } from './bot-messages.js';
import { renderWelcomePost } from './greeting-manager.js';
import { actorIn, refusePosting, refuseRole } from './staff-rights.js';

/** A boost up to this old is still thanked (the bot was away, or the server just switched this on); an older one only gets the role. */
export const LATE_MS = 24 * 60 * 60 * 1000;
export const BOOST_TEXT = Object.freeze({
    message: '{user.mention} boosted the server. Thank you.',
    title: 'Thank you, {user}',
    subtitle: '{server} has {boosts} boosts now',
    color: '#f47fff',
});
const GONE = new Set([10007, 10011, 10013]);   // Unknown Member, Role, User
const notMigrated = (err) => err?.code === 'ER_NO_SUCH_TABLE' || err?.code === 'ER_BAD_FIELD_ERROR';

/** The welcome_settings row of a server that thanks boosters, or null. */
async function settingsFor(guildId, db) {
    const [[row]] = await db.execute('SELECT * FROM welcome_settings WHERE guild_id = ?', [guildId]);
    return row && Number(row.boost_enabled) ? row : null;
}

/** The post for a member, as the server set it up. `s` is the welcome_settings row; `turn` picks the light design when several take turns. */
export async function boostPost(member, s, { turn = 0 } = {}) {
    const boosts = Number(member.guild.premiumSubscriptionCount) || 0;
    const designs = designsInUse({ card_pool: s.boost_card_pool, card_rotation: s.boost_card_rotation });
    const { payload } = await renderWelcomePost(member, {
        message: s.boost_message || BOOST_TEXT.message,
        message_type: s.boost_message_type === 'text' ? 'text' : 'embed',
        embed_color: s.boost_embed_color || BOOST_TEXT.color,
        banner_enabled: Number(s.boost_banner_enabled),
        card_title_text: s.boost_card_title || BOOST_TEXT.title,
        card_subtitle_text: s.boost_card_subtitle || BOOST_TEXT.subtitle,
        card_background_url: s.boost_card_background_url,
        card_style: s.boost_card_style,
    }, {
        look: {
            kind: 'boost',
            values: { boosts: String(boosts), level: String(Number(member.guild.premiumTier) || 0) },
            footer: `${readableName(member.guild.name)} • ${boosts} boost${boosts === 1 ? '' : 's'}`,
            design: designs[turn % designs.length],
        },
    });
    return { ...payload, allowedMentions: { parse: [], users: [member.id] } };
}

/** The columns the Welcome messages page saves for this section; none when the form did not have it (a page opened before the update). */
export function boostColumns(body, { channelOf, textOf, styleOf, colourOf, background }) {
    if (!body.boost_form) return [];
    const line = (raw) => String(raw ?? '').trim().slice(0, 255) || null;
    return [
        ['boost_enabled', body.boost_enabled ? 1 : 0],
        ['boost_channel_id', channelOf(body.boost_channel_id)],
        ['boost_message', textOf(body.boost_message)],
        ['boost_message_type', styleOf(body.boost_message_type)],
        ['boost_embed_color', colourOf(body.boost_embed_color)],
        ['boost_banner_enabled', body.boost_banner_enabled ? 1 : 0],
        ['boost_card_title', line(body.boost_card_title)],
        ['boost_card_subtitle', line(body.boost_card_subtitle)],
        ['boost_card_background_url', background],
        ...cardDesignColumns(body, 'boost_'),
        ['boost_role_id', /^\d{17,20}$/.test(String(body.boost_role_id ?? '')) ? String(body.boost_role_id) : null],
    ];
}

/**
 * Why this person may not save the boost section of the page, or null. The extra role has to be one they could give by hand, when they
 * choose it and when they switch this on with the role that is saved; a newly chosen channel one they can read and write in.
 * The post pings nobody but the booster. Without the server (`guild`) nothing can be checked, so a change is refused then.
 */
export async function refuseBoostForm({ body, saved, guild, userId }) {
    if (!body.boost_form) return null;
    const role = String(body.boost_role_id || ''), channel = String(body.boost_channel_id || '');
    const gives = role && (role !== String(saved?.boost_role_id ?? '') || (body.boost_enabled && !Number(saved?.boost_enabled)));
    const posts = channel && channel !== String(saved?.boost_channel_id ?? '');
    if (!gives && !posts) return null;
    if (!guild) return 'The bot is still connecting to this server, so the channel and the extra role for boosters could not be checked. Nothing was saved. Try again in a minute.';
    const actor = await actorIn(guild, userId);
    return (gives && refuseRole(actor, guild.roles.cache.get(role))) || (posts && await refusePosting(actor, guild.channels.cache.get(channel))) || null;
}

// ── the extra role ──────────────────────────────────────────────────────────────────────────
// guild_boosters.role_id names the role the bot gave and still has to take back. It is only cleared or replaced once that role is gone.

const noteRole = (member, roleId, db) => db.execute('UPDATE guild_boosters SET role_id = ? WHERE guild_id = ? AND user_id = ?', [roleId, member.guild.id, member.id]);

/** Take back a role the bot gave. A role or a member that no longer exists counts as done; any other refusal throws. */
async function takeRole(member, roleId, reason) {
    if (!roleId || !member.roles.cache.has(roleId)) return;
    await member.roles.remove(roleId, reason).catch((err) => { if (!GONE.has(Number(err?.code))) throw err; });
}

async function giveRole(member, roleId, db) {
    if (!roleId || member.roles.cache.has(roleId)) return;   // somebody who had the role before keeps it when the boost ends
    await noteRole(member, roleId, db);   // first, so a role that was given is always on record
    try {
        await member.roles.add(roleId, 'Boosts the server');
    } catch (err) {
        await noteRole(member, null, db);
        throw err;
    }
}

/** The server chose another extra role (or its first one): current boosters get that one instead. */
async function swapRole(member, had, wanted, db) {
    if (!member.guild.roles.cache.get(wanted)?.editable) return;   // deleted or above the bot: the page says so (core/perm-drift.js)
    try {
        if (had) {
            await takeRole(member, had, 'The server chose another role for boosters');
            await noteRole(member, null, db);
        }
        await giveRole(member, wanted, db);
    } catch (err) {
        logger.info(`[Boost] changing the extra role failed, tried again next hour: ${err.message}`, { guildId: member.guild.id, category: 'greeting' });
    }
}

// ── a boost starts ──────────────────────────────────────────────────────────────────────────

async function thank(member, s, db) {
    const channel = s.boost_channel_id ? member.guild.channels.cache.get(s.boost_channel_id) : null;
    if (!channel?.isTextBased?.()) return false;
    await db.execute('UPDATE welcome_settings SET boost_turn = boost_turn + 1 WHERE guild_id = ?', [member.guild.id]);
    const sent = await channel.send(await boostPost(member, s, { turn: Number(s.boost_turn) || 0 }));
    recordBotMessage({ guildId: member.guild.id, channelId: channel.id, messageId: sent?.id, templateKey: 'welcome.boosted', feature: 'welcome' });
    return true;
}

/** Take note of a boost and act on it, once. The post does not wait for the role, and one failing does not stop the other. */
async function start(member, s, { db, now }) {
    const since = member.premiumSinceTimestamp;
    const [claim] = await db.execute('INSERT IGNORE INTO guild_boosters (guild_id, user_id, boosting_since) VALUES (?, ?, ?)', [member.guild.id, member.id, new Date(since)]);
    if (!claim.affectedRows) return false;
    const failed = (what) => (err) => logger.warn(`[Boost] ${what} failed: ${err.message}`, { guildId: member.guild.id, category: 'greeting' });
    await giveRole(member, s.boost_role_id, db).catch(failed('giving the extra role'));
    const thanked = now - since < LATE_MS && await thank(member, s, db).catch(failed('the thank-you post'));
    logger.info(`[Boost] ${member.user?.tag ?? member.id} boosts the server${thanked ? ', thanked' : ''}`, { guildId: member.guild.id, category: 'greeting' });
    return true;
}

// ── a boost ends ────────────────────────────────────────────────────────────────────────────

/** Take the extra role back and forget the member. When Discord refuses, the row stays and the next pass tries again. */
async function end(member, roleId, db) {
    await takeRole(member, roleId, 'No longer boosts the server');
    await db.execute('DELETE FROM guild_boosters WHERE guild_id = ? AND user_id = ?', [member.guild.id, member.id]);
    logger.info(`[Boost] ${member.user?.tag ?? member.id} no longer boosts the server`, { guildId: member.guild.id, category: 'greeting' });
}

/**
 * events/guildMemberUpdate.js: one comparison for nearly every update. A member this process did not know (`partial`) and who does not boost
 * may have stopped just now; the hourly pass finds that out. Never throws.
 */
export async function onMemberUpdate(oldMember, newMember, { db = pool, now = Date.now() } = {}) {
    try {
        const boosts = newMember.premiumSinceTimestamp ?? null;
        const before = oldMember.partial ? undefined : oldMember.premiumSinceTimestamp ?? null;
        if (boosts === before) return;
        if (boosts === null) {
            if (before === undefined) return;
            const [[row]] = await db.execute('SELECT role_id FROM guild_boosters WHERE guild_id = ? AND user_id = ?', [newMember.guild.id, newMember.id]);
            if (row) await end(newMember, row.role_id, db);
            return;
        }
        if (before === undefined && now - boosts > LATE_MS) return;   // has been boosting for a while: nothing new
        const s = await settingsFor(newMember.guild.id, db);
        if (s) await start(newMember, s, { db, now });
    } catch (err) {
        if (!notMigrated(err)) logger.warn(`[Boost] ${err.message}`, { guildId: newMember.guild?.id, category: 'greeting' });
    }
}

// ── the hourly pass ─────────────────────────────────────────────────────────────────────────

/** One pass over the servers that have boosters on record or thank them. */
export async function runBoostPass({ db = pool, botManager = globalThis.botManager, now = Date.now() } = {}) {
    let known; let using;
    try {
        [known] = await db.execute('SELECT guild_id, user_id, role_id FROM guild_boosters');
        [using] = await db.execute('SELECT * FROM welcome_settings WHERE boost_enabled = 1');
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return;
    }
    const settings = new Map(using.map(s => [String(s.guild_id), s]));
    const rows = new Map();   // guild id -> [{ user_id, role_id }]
    for (const r of known) { const id = String(r.guild_id); if (!rows.has(id)) rows.set(id, []); rows.get(id).push(r); }
    for (const guildId of new Set([...rows.keys(), ...settings.keys()])) {
        const guild = botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
        if (!guild) continue;
        try {
            await passFor(guild, rows.get(guildId) || [], settings.get(guildId) || null, { db, now });
        } catch (err) {
            logger.info(`[Boost] pass skipped until the next hour: ${err.message}`, { guildId, category: 'greeting' });
        }
    }
}

async function passFor(guild, rows, s, { db, now }) {
    for (let i = 0; i < rows.length; i += 100) {
        const batch = rows.slice(i, i + 100);
        // Asked from Discord, not the member cache; somebody who left is simply not in the answer.
        const members = await guild.members.fetch({ user: batch.map(r => String(r.user_id)), force: true });
        for (const r of batch) {
            const member = members.get(String(r.user_id));
            if (!member) await gone(guild, r, db);
            else if (!member.premiumSinceTimestamp) await end(member, r.role_id, db).catch(err => logger.info(`[Boost] the extra role could not be taken back: ${err.message}`, { guildId: guild.id, category: 'greeting' }));
            else if (s?.boost_role_id && s.boost_role_id !== r.role_id) await swapRole(member, r.role_id, s.boost_role_id, db);
        }
    }
    if (!s) return;
    const known = new Set(rows.map(r => String(r.user_id)));
    // This only ever finds boosters, so a member list that is not complete costs nothing: the rest come with their next update.
    for (const member of guild.members.cache.values()) if (member.premiumSinceTimestamp && !known.has(member.id)) await start(member, s, { db, now });
}

/** Somebody left the server: sticky roles must not hand the extra role back when they return without a boost. */
async function gone(guild, row, db) {
    if (row.role_id) await (await import('./sticky-roles-manager.js')).forgetRole(guild.id, String(row.user_id), row.role_id);
    await db.execute('DELETE FROM guild_boosters WHERE guild_id = ? AND user_id = ?', [guild.id, row.user_id]);
}
