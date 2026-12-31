/*
 * Which Bungie name belongs to a member, for one server, and the leaderboards made of them.
 *
 * There are two kinds. Typed: the member says so, nobody proves it, and next to a career it reads "says that this is their account".
 * Confirmed: they signed in with Bungie once (signin.js, destiny_accounts), and this server has the same account. Only a confirmed one ever
 * gives a role (roles.js). A name can be linked once in a server; a confirmed owner takes it from whoever typed it, and nobody can type it
 * after that. In which servers it is shown is the member's choice either way, and staff can remove a link from their server.
 * On a leaderboard is who linked in that server, has not left it (memberLeft, memberBack, and once a day for what was missed), and has not opted out of
 * leaderboards (/privacy opt-out).
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { forgetRole } from '../sticky-roles-manager.js';
import { BungieError, stopsAll } from './bungie.js';
import { boardNumbers, findPlayer, profileOf } from './career.js';
import { accountOfMember, PAGE, siteUrl } from './signin.js';
import { clean } from './text.js';

const KEEP_LEFT_DAYS = 30;
const READ_AGAIN_HOURS = 12;
export const KD_MATCHES = 50;   // with a handful of matches a K/D says nothing, and would always be first

const whoOf = (row) => ({ type: Number(row.membership_type), id: String(row.membership_id), name: row.bungie_name });

/** SQL: is this link the account its member signed in to? */
const CONFIRMED = 'EXISTS (SELECT 1 FROM destiny_accounts a WHERE a.user_id = l.user_id AND a.membership_id = l.membership_id)';

export async function linkOf(guildId, userId) {
    const [[row]] = await pool.execute(`SELECT l.*, ${CONFIRMED} AS confirmed FROM destiny_links l WHERE l.guild_id = ? AND l.user_id = ? AND l.left_at IS NULL`, [guildId, userId]);
    return row ? { ...row, confirmed: Number(row.confirmed) === 1, who: whoOf(row) } : null;
}

/**
 * Show an account of this member in this server: the one they signed in to when `text` is empty, else the Bungie name they typed.
 * Returns { who, confirmed }. Throws a BungieError with a sentence for the member.
 */
export async function linkMember(guildId, userId, text = null) {
    const mine = await accountOfMember(userId);
    if (!text && !mine) throw new BungieError('no_account', { message: 'Give your Bungie name, or sign in with Bungie first.' });
    const who = text ? await findPlayer(text) : mine.who;
    if (mine && who.id !== mine.who.id) throw new BungieError('taken', { message: `You signed in with Bungie as ${clean(mine.who.name)}, so that is the account that is shown. To change it, sign in with the other one or remove it: ${siteUrl()}${PAGE}` });
    const [[owner]] = await pool.execute('SELECT user_id FROM destiny_accounts WHERE membership_id = ? AND user_id <> ?', [who.id, userId]);
    if (owner) throw new BungieError('taken', { message: `Somebody has signed in with Bungie as ${clean(who.name)}, so it is theirs. If it is yours, sign in with Bungie yourself: ${siteUrl()}${PAGE}` });
    const taken = () => new BungieError('taken', { message: `Somebody in this server already says that ${clean(who.name)} is theirs. If it is yours, sign in with Bungie to take it over, or ask the staff to remove that link.` });
    // Who left has no claim any more; neither has who only typed it when the owner comes.
    await pool.execute(`DELETE FROM destiny_links WHERE guild_id = ? AND membership_id = ? AND user_id <> ?${mine ? '' : ' AND left_at IS NOT NULL'}`, [guildId, who.id, userId]);
    const [[other]] = await pool.execute('SELECT user_id FROM destiny_links WHERE guild_id = ? AND membership_id = ? AND user_id <> ?', [guildId, who.id, userId]);
    if (other) throw taken();
    // The numbers belong to the account: another account starts without any.
    const same = (col) => `${col} = IF(membership_id = VALUES(membership_id), ${col}, NULL)`;
    try {
        await pool.execute(
            `INSERT INTO destiny_links (guild_id, user_id, membership_type, membership_id, bungie_name) VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE ${['played_ms', 'minutes', 'raid_clears', 'dungeon_clears', 'pvp_matches', 'pvp_wins', 'pvp_kd', 'synced_at', 'tried_at'].map(same).join(', ')},
                problem = NULL, left_at = NULL, linked_at = NOW(), membership_type = VALUES(membership_type), membership_id = VALUES(membership_id), bungie_name = VALUES(bungie_name)`,
            [guildId, userId, who.type, who.id, who.name]);
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') throw taken();   // two at once
        throw err;
    }
    return { who, confirmed: !!mine };
}

export async function unlinkMember(guildId, userId) {
    const [r] = await pool.execute('DELETE FROM destiny_links WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
    return r.affectedRows > 0;
}

export async function linksOf(guildId) {
    const [rows] = await pool.execute(`SELECT l.user_id, l.bungie_name, l.linked_at, l.synced_at, l.problem, ${CONFIRMED} AS confirmed FROM destiny_links l WHERE l.guild_id = ? AND l.left_at IS NULL ORDER BY l.bungie_name LIMIT 1000`, [guildId]);
    return rows;
}

// ── the numbers ─────────────────────────────────────────────────────────────────────────────

const NUMBERS = ['minutes', 'raid_clears', 'dungeon_clears', 'pvp_matches', 'pvp_wins', 'pvp_kd'];
const none = Object.fromEntries([...NUMBERS, 'played_ms'].map((k) => [k, null]));

/** Read one account again and write its numbers to every server where somebody linked it. */
export async function readAccount(row, { maxWait = 30_000 } = {}) {
    let who = whoOf(row);
    let id = String(row.membership_id);
    const write = (fields, { read = false } = {}) => pool.execute(
        `UPDATE destiny_links SET ${Object.keys(fields).map((k) => `${k} = ?`).join(', ')}, tried_at = NOW()${read ? ', synced_at = NOW()' : ''} WHERE membership_id = ?`, [...Object.values(fields), id]);
    try {
        const profile = await profileOf(who, { titles: false, maxWait }).catch(async (err) => {
            // Cross save was switched on or moved: the same name now has another account that counts. One somebody signed in to is not
            // moved by its name: they can sign in again.
            if (err.kind !== 'not_found') throw err;
            const [[proven]] = await pool.execute('SELECT 1 FROM destiny_accounts WHERE membership_id = ?', [id]);
            if (proven) throw new BungieError('moved');
            const now = await findPlayer(who.name, { maxWait });
            if (now.id === who.id) throw err;
            who = now;
            return profileOf(who, { titles: false, maxWait });
        });
        if (who.id !== id) {
            await pool.execute('UPDATE IGNORE destiny_links SET membership_type = ?, membership_id = ?, synced_at = NULL WHERE membership_id = ?', [who.type, who.id, id]);
            // Where another member already has the new account, the old row stays behind: it has had its turn, and says why it has no numbers.
            await write({ ...none, problem: 'taken' });
            id = who.id;
        }
        const fields = { minutes: profile.minutes || null, played_ms: profile.played, bungie_name: profile.name || who.name, problem: null };
        const [[before]] = await pool.execute('SELECT SUM(synced_at IS NULL) AS unread, MIN(played_ms) AS played FROM destiny_links WHERE membership_id = ?', [id]);
        if (profile.played && Number(before?.unread) === 0 && Number(before.played) === profile.played) { await write(fields, { read: true }); return 'same'; }
        await write({ ...fields, ...await boardNumbers(who, { maxWait }) }, { read: true });
        return 'read';
    } catch (err) {
        if (stopsAll(err)) throw err;
        if (!(err instanceof BungieError)) logger.warn(`[Destiny] an account could not be read: ${err.message}`);
        // Private now: what was read before is not shown on any longer.
        await write({ ...(err.kind === 'private' ? { ...none, synced_at: null } : {}), problem: err.kind || 'failed' });
        return 'problem';
    }
}

/** The accounts whose turn it is, in servers where Destiny is on. */
export async function dueAccounts(limit) {
    const [rows] = await pool.query(
        `SELECT l.membership_id, MIN(l.membership_type) AS membership_type, MIN(l.bungie_name) AS bungie_name, MIN(COALESCE(l.tried_at, '2000-01-01')) AS turn
           FROM destiny_links l JOIN destiny_settings s ON s.guild_id = l.guild_id AND s.enabled = 1
          WHERE l.left_at IS NULL AND (l.tried_at IS NULL OR l.tried_at < NOW() - INTERVAL ${READ_AGAIN_HOURS} HOUR)
          GROUP BY l.membership_id ORDER BY turn LIMIT ?`, [Number(limit)]);
    return rows;
}

// ── leaderboards ────────────────────────────────────────────────────────────────────────────

const count = (one, many) => (n) => `${Number(n).toLocaleString('en-US')} ${Number(n) === 1 ? one : many}`;
/** The boards: the column, what has to be true for a row to be on it, and how a value reads. */
export const BOARDS = Object.freeze({
    raids: { label: 'Raid clears', column: 'raid_clears', text: count('clear', 'clears') },
    dungeons: { label: 'Dungeon clears', column: 'dungeon_clears', text: count('clear', 'clears') },
    kd: { label: 'Kills per death in the Crucible', column: 'pvp_kd', where: `l.pvp_matches >= ${KD_MATCHES}`, text: (n) => Number(n).toFixed(2), note: `From ${KD_MATCHES} matches on.` },
    wins: { label: 'Crucible matches won', column: 'pvp_wins', text: count('win', 'wins') },
    time: { label: 'Time played', column: 'minutes', text: (n) => count('hour', 'hours')(Math.round(n / 60)), note: 'The characters somebody has now, time in orbit included.' },
});

/** [{ user_id, bungie_name, confirmed, value }], best first. */
export async function leaderboard(guildId, board, { limit = 10 } = {}) {
    const b = BOARDS[board];
    const [rows] = await pool.query(
        `SELECT l.user_id, l.bungie_name, ${CONFIRMED} AS confirmed, l.${b.column} AS value FROM destiny_links l
          WHERE l.guild_id = ? AND l.left_at IS NULL AND l.${b.column} > 0 ${b.where ? `AND ${b.where}` : ''}
            AND NOT EXISTS (SELECT 1 FROM user_privacy_settings p WHERE p.user_id = l.user_id AND p.opt_out_leaderboards = 1)
          ORDER BY l.${b.column} DESC, l.linked_at LIMIT ?`, [guildId, Number(limit)]);
    return rows;
}

// ── people who leave ────────────────────────────────────────────────────────────────────────

const guildOf = (guildId) => globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;

/**
 * A member has left (events/guildMemberRemove.js, after sticky roles were saved): they are on no leaderboard any more, and a role their clan
 * gave them does not come back with them unless they are in the clan then.
 */
export async function memberLeft(guildId, userId) {
    await pool.execute('UPDATE destiny_links SET left_at = NOW() WHERE guild_id = ? AND user_id = ? AND left_at IS NULL', [guildId, userId]);
    const [given] = await pool.execute('SELECT role_id FROM destiny_role_grants WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
    if (!given.length) return;
    await pool.execute('DELETE FROM destiny_role_grants WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
    for (const { role_id: roleId } of given) await forgetRole(guildId, userId, roleId);
}

/** A member is in the server again (events/guildMemberAdd.js): what they had linked there is theirs again. True when there was something. */
export async function memberBack(guildId, userId) {
    const [r] = await pool.execute('UPDATE destiny_links SET left_at = NULL WHERE guild_id = ? AND user_id = ? AND left_at IS NOT NULL', [guildId, userId]);
    return r.affectedRows > 0;
}

/** Once a day, for what was missed: who left a server is shown nowhere there, and is forgotten after 30 days. Who came back is there again. */
export async function sweepLinks({ guildFor = guildOf } = {}) {
    const [servers] = await pool.query('SELECT DISTINCT guild_id FROM destiny_links');
    for (const { guild_id: g } of servers) {
        const guild = guildFor(g);
        if (!guild) continue;
        const [rows] = await pool.execute('SELECT user_id, left_at FROM destiny_links WHERE guild_id = ?', [g]);
        const here = new Set();
        try {
            for (let i = 0; i < rows.length; i += 100) (await guild.members.fetch({ user: rows.slice(i, i + 100).map((r) => r.user_id), time: 20_000 })).forEach((_, id) => here.add(id));
        } catch (err) {
            logger.warn(`[Destiny] ${g}: the members could not be read: ${err.message}`);
            continue;   // nobody is gone because Discord did not answer
        }
        for (const r of rows) {
            if (here.has(r.user_id) === !r.left_at) continue;
            await pool.execute(`UPDATE destiny_links SET left_at = ${r.left_at ? 'NULL' : 'NOW()'} WHERE guild_id = ? AND user_id = ?`, [g, r.user_id]);
        }
    }
    // Typed in the moment in which its owner signed in.
    await pool.query('DELETE l FROM destiny_links l JOIN destiny_accounts a ON a.membership_id = l.membership_id AND a.user_id <> l.user_id');
    const [r] = await pool.query(`DELETE FROM destiny_links WHERE left_at < NOW() - INTERVAL ${KEEP_LEFT_DAYS} DAY`);
    return r.affectedRows;
}
