/*
 * Roles for the members of a server's Destiny 2 clans (clan_roles_enabled, off until a server switches it on).
 *
 *   destiny_clan_roles    the role of a clan for everybody in it ('all') and, if wanted, for a rank
 *   destiny_role_grants   who has such a role from the bot. Only those are ever taken back: a role somebody already had stays theirs
 *
 * Only for members who signed in with Bungie (signin.js): what somebody types proves nothing, and anybody could type the name of the founder.
 * Never a role with staff permissions, whoever chooses it; a role that got some later is not given out any further.
 *
 * Giving:  the list of the clan has them, or their own answer names the clan.
 *          The record is written before Discord is asked and says yes only after Discord did (given_at). One without a yes is looked at
 *          again: they do not have the role, then it is given; they have it, then nobody knows from whom, and it counts as theirs.
 * Taking:  their own answer (clansOfPlayer) names the clan no more, in two looks in a row. A clan whose list is not whole, a rank Bungie does
 *          not name, an error, a pause, a private account, an account that moved (cross save) or a clan that no longer exists is no answer:
 *          nothing changes. For a clan that is gone, the page asks staff what becomes of its roles.
 *          Who has no confirmed account in the server any more loses the role with the next look, also while all this is switched off: they
 *          took the link out, lost it to its owner, or had their data deleted, and every place where they do that says so.
 * Quarantine takes these roles away with the others and does not put them on its list (rolesFromClans, takenAway): after the release the next
 * look gives them to whoever is in the clan then.
 * Switched off, a clan removed, another role chosen: nothing happens by itself. The page says how many still have a role from the bot and asks
 * whether they keep it (settle 'keep': the record goes, the role is theirs) or not ('take': the next look takes it back).
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { isQuarantined } from '../quarantine.js';
import { cannotGive, powersOf, refuseReward } from '../reward-roles.js';
import { forgetRole } from '../sticky-roles-manager.js';
import { BungieError, notReady, remember, stopsAll } from './bungie.js';
import { profileOf } from './career.js';
import { clansOfPlayer, membersOf, RANK_LABELS, stillThere } from './clans.js';

export const RANKS = Object.freeze(['all', ...Object.keys(RANK_LABELS)]);
const ASK_AGAIN_MS = 3 * 3_600_000;   // somebody who is in no list and has no role is asked about this rarely
const GONE = new Set([10007, 10013]);  // Unknown Member, Unknown User
const REASON = 'Destiny 2 clan roles (dashboard, Destiny 2)';

const guildOf = (guildId) => globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;
const rowsOf = async (sql, params) => (await pool.execute(sql, params))[0];

// ── what a server chose ─────────────────────────────────────────────────────────────────────

/** Why the bot does not give this role to a clan, or null. */
export function notForAClan(role) {
    const no = cannotGive(role, { noStaff: true });
    if (no) return no;
    const powers = powersOf(role);
    return powers.length ? `"${role.name}" comes with ${powers.join(', ')}. The bot gives no staff permissions for being in a clan. Choose another role.` : null;
}

/** { [clanId]: { all: roleId, founder: roleId, ... } } */
export async function clanRolesOf(guildId) {
    const out = {};
    for (const r of await rowsOf('SELECT r.clan_id, r.rank_name, r.role_id FROM destiny_clan_roles r JOIN destiny_clans c ON c.guild_id = r.guild_id AND c.clan_id = r.clan_id WHERE r.guild_id = ?', [guildId])) (out[r.clan_id] ??= {})[r.rank_name] = String(r.role_id);
    return out;
}

/** How many members have a role from the bot because of a clan; with `roleIds` one of these. Those that are already to be taken back do not count. */
export async function givenCount(guildId, roleIds = null) {
    if (roleIds && !roleIds.length) return 0;
    const [[r]] = await pool.query(`SELECT COUNT(DISTINCT user_id) AS n FROM destiny_role_grants WHERE guild_id = ? AND take_back = 0${roleIds ? ' AND role_id IN (?)' : ''}`, [guildId, ...(roleIds ? [roleIds] : [])]);
    return Number(r.n);
}

/** What becomes of roles that were given: 'keep' or 'take'. */
export async function settle(guildId, what, roleIds = null) {
    if (roleIds && !roleIds.length) return;
    const where = `guild_id = ?${roleIds ? ' AND role_id IN (?)' : ''}`;
    const params = [guildId, ...(roleIds ? [roleIds] : [])];
    if (what === 'keep') await pool.query(`DELETE FROM destiny_role_grants WHERE ${where} AND take_back = 0`, params);
    else if (what === 'take') await pool.query(`UPDATE destiny_role_grants SET take_back = 1 WHERE ${where}`, params);
    else throw new Error(`settle: ${what}`);
}

/** The roles only this clan gives, of `roles` ({ rank: roleId }). */
async function onlyHere(guildId, clanId, roles) {
    const elsewhere = new Set(Object.entries(await clanRolesOf(guildId)).filter(([id]) => id !== clanId).flatMap(([, r]) => Object.values(r)));
    return [...new Set(Object.values(roles))].filter((id) => !elsewhere.has(id));
}

/** The roles that would be given by nobody any more when this clan goes. */
export const rolesOfClan = async (guildId, clanId) => onlyHere(guildId, clanId, (await clanRolesOf(guildId))[clanId] || {});

/**
 * Save the roles of one clan. wanted: { all, founder, ... }, empty for none. `old`: what becomes of the roles that are not chosen any more.
 * { error } a sentence, { ask: { count } } when `old` is needed first, or { saved: true }.
 */
export async function saveClanRoles(guild, userId, clanId, wanted, old = null) {
    const [clan] = await rowsOf('SELECT 1 FROM destiny_clans WHERE guild_id = ? AND clan_id = ?', [guild.id, clanId]);
    if (!clan) return { error: 'That clan is not in the list any more. Reload the page.' };
    const was = (await clanRolesOf(guild.id))[clanId] || {};
    const now = Object.fromEntries(RANKS.map((rank) => [rank, String(wanted?.[rank] ?? '').trim()]).filter(([, id]) => id));
    for (const [rank, id] of Object.entries(now)) {
        if (was[rank] === id) continue;   // what is set stays, whoever saves the rest
        const no = (id === guild.id ? 'Choose a role other than @everyone.' : null) || await refuseReward(guild, userId, id, { noStaff: true }) || notForAClan(guild.roles.cache.get(id));
        if (no) return { error: no };
    }
    const kept = new Set(Object.values(now));
    const dropped = (await onlyHere(guild.id, clanId, was)).filter((id) => !kept.has(id));
    const count = await givenCount(guild.id, dropped);
    if (count && old !== 'keep' && old !== 'take') return { ask: { count } };
    if (count) await settle(guild.id, old, dropped);
    for (const rank of RANKS) {
        if (now[rank]) await pool.execute('INSERT INTO destiny_clan_roles (guild_id, clan_id, rank_name, role_id) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE role_id = VALUES(role_id)', [guild.id, clanId, rank, now[rank]]);
        else if (was[rank]) await pool.execute('DELETE FROM destiny_clan_roles WHERE guild_id = ? AND clan_id = ? AND rank_name = ?', [guild.id, clanId, rank]);
    }
    // Chosen again before the next look: those who were to lose it keep it.
    if (kept.size) await pool.query('UPDATE destiny_role_grants SET take_back = 0 WHERE guild_id = ? AND role_id IN (?)', [guild.id, [...kept]]);
    return { saved: true };
}

// ── giving and taking back ──────────────────────────────────────────────────────────────────

const forget = (guildId, userId, roleId) => pool.execute('DELETE FROM destiny_role_grants WHERE guild_id = ? AND user_id = ? AND role_id = ?', [guildId, userId, roleId]);

async function memberOf(guild, userId, { force = false } = {}) {
    try { return await guild.members.fetch(force ? { user: userId, force: true } : userId); } catch (err) {
        if (GONE.has(Number(err?.code))) return null;
        throw err;
    }
}

/** The roles a member has because of a clan: nobody should write them down as theirs (quarantine). None while the tables are not there. */
export async function rolesFromClans(guildId, userId) {
    const rows = await rowsOf('SELECT role_id FROM destiny_role_grants WHERE guild_id = ? AND user_id = ?', [guildId, userId]).catch((err) => { if (notReady(err)) return []; throw err; });
    return new Set(rows.map((r) => String(r.role_id)));
}
/** Quarantine has taken all roles away: the records of these go too. */
export const takenAway = (guildId, userId) => pool.execute('DELETE FROM destiny_role_grants WHERE guild_id = ? AND user_id = ?', [guildId, userId]).catch((err) => { if (!notReady(err)) throw err; });

const confirmGiven = (guildId, userId, roleId) => pool.execute('UPDATE destiny_role_grants SET given_at = NOW() WHERE guild_id = ? AND user_id = ? AND role_id = ?', [guildId, userId, roleId]);

/** `record`: the row of an earlier try that Discord never answered. */
async function give(guild, userId, roleId, record = null) {
    const role = guild.roles.cache.get(roleId);
    if (notForAClan(role)) return false;   // the page says why
    const member = await memberOf(guild, userId, { force: !!record });
    if (!member || await isQuarantined(guild.id, userId)) return false;
    if (member.roles.cache.has(roleId)) {
        // From the try that got no answer, or from somebody's hand meanwhile: it is not ours to take.
        if (record) await forget(guild.id, userId, roleId);
        return false;
    }
    // Written down first: the bot may stop between the two, and a role nobody wrote down would never be taken back.
    if (!record) {
        const [r] = await pool.execute('INSERT IGNORE INTO destiny_role_grants (guild_id, user_id, role_id) VALUES (?, ?, ?)', [guild.id, userId, roleId]);
        if (!r.affectedRows) return false;   // another look is at it
    }
    try {
        await member.roles.add(roleId, `In the clan: ${REASON}`);
    } catch (err) {
        logger.warn(`[Destiny] ${guild.id}: a clan role could not be given: ${err.message}`);
        if (Number(err?.code) >= 10_000) { await forget(guild.id, userId, roleId); return false; }   // Discord said no
        // No answer. A moment later it can be seen whether it was done; if not even that, the next look comes back to it.
        const now = await memberOf(guild, userId, { force: true }).catch(() => null);
        if (!now?.roles.cache.has(roleId)) return false;
    }
    await confirmGiven(guild.id, userId, roleId);
    return true;
}

async function takeBack(guild, { user_id: userId, role_id: roleId, given_at: givenAt }, why) {
    if (givenAt && guild.roles.cache.has(roleId)) {
        const member = await memberOf(guild, userId);
        if (!member) await forgetRole(guild.id, userId, roleId);   // sticky roles: it does not come back with them
        else if (member.roles.cache.has(roleId)) {
            try { await member.roles.remove(roleId, `${why}: ${REASON}`); } catch (err) {
                logger.warn(`[Destiny] ${guild.id}: a clan role could not be taken back, trying again: ${err.message}`);
                return false;   // the record stays
            }
        }
    }
    await forget(guild.id, userId, roleId);
    return true;
}

/** What one player's own answer says: Map clan id -> rank. Null when it says nothing (private, moved, an error about them). */
async function askedDirectly(who, options, fresh) {
    const ask = async () => new Map((await clansOfPlayer(who, options)).map((c) => [c.id, c.rank]));
    try {
        if (!fresh) return await remember(`in-clans:${who.type}:${who.id}`, ASK_AGAIN_MS, ask);
        // A role hangs on this answer. An account that cross save has moved is in no clan, and its owner may be in one all the same.
        await profileOf(who, { titles: false, ...options });
        return await ask();
    } catch (err) {
        if (stopsAll(err)) throw err;
        if (err.kind === 'not_found') await pool.execute("UPDATE destiny_links SET problem = 'moved' WHERE membership_id = ?", [who.id]);
        else if (!(err instanceof BungieError)) logger.warn(`[Destiny] the clans of a player could not be read: ${err.message}`);
        return null;
    }
}

/** The members of one clan of a server with their ranks, or null when there is no whole list. Notes a clan that is gone, for the page. */
async function listOf(guildId, clanId, options) {
    const note = (gone) => pool.execute(`UPDATE destiny_clans SET gone_since = ${gone ? 'COALESCE(gone_since, NOW())' : 'NULL'} WHERE guild_id = ? AND clan_id = ? AND gone_since IS ${gone ? '' : 'NOT '}NULL`, [guildId, clanId]);
    try {
        const answer = await membersOf(clanId, options).catch((err) => { if (err.kind === 'not_found') return null; throw err; });
        if (answer?.members.length) await note(false);
        else if (!await stillThere(clanId, options)) await note(true);
        return answer?.complete ? new Map(answer.members.map((m) => [m.id, m.rank])) : null;
    } catch (err) {
        if (stopsAll(err)) throw err;
        return null;
    }
}

/**
 * One look at a server, or with `only` at one member of it. { given, taken }. Throws when Bungie stops everything; then nobody lost a role
 * because of it.
 */
export async function lookAtRoles(guild, { on = true, maxWait, only = null } = {}) {
    const g = guild.id, done = { given: 0, taken: 0 }, options = { maxWait };
    const mine = (rows) => (only ? rows.filter((r) => r.user_id === only) : rows);
    const grants = mine(await rowsOf('SELECT user_id, role_id, given_at, missing_since, take_back FROM destiny_role_grants WHERE guild_id = ?', [g]));
    const proven = new Map(mine(await rowsOf(
        `SELECT l.user_id, a.membership_type, a.membership_id, a.bungie_name FROM destiny_links l
           JOIN destiny_accounts a ON a.user_id = l.user_id AND a.membership_id = l.membership_id WHERE l.guild_id = ? AND l.left_at IS NULL`, [g]))
        .map((r) => [r.user_id, { type: Number(r.membership_type), id: String(r.membership_id), name: r.bungie_name }]));
    // What needs no answer of Bungie: staff decided, or the account is not theirs or not shown here any more.
    for (const x of grants) {
        const why = Number(x.take_back) ? 'Decided on the dashboard' : proven.has(x.user_id) ? null : 'No confirmed Bungie account in this server any more';
        if (why && await takeBack(guild, x, why)) done.taken++;
    }
    const byClan = on && proven.size ? await clanRolesOf(g) : {};
    if (!Object.keys(byClan).length) return done;
    const mapped = new Set(Object.values(byClan).flatMap((r) => Object.values(r)));
    const open = grants.filter((r) => !Number(r.take_back) && proven.has(r.user_id) && mapped.has(r.role_id));

    const lists = new Map();
    for (const clanId of Object.keys(byClan)) lists.set(clanId, await listOf(g, clanId, options));
    for (const [userId, who] of proven) {
        const has = open.filter((r) => r.user_id === userId);
        const due = new Set(), unsure = new Set();
        let own;   // their own answer, asked once and only when a list does not have them
        for (const [clanId, roles] of Object.entries(byClan)) {
            const list = lists.get(clanId);
            const byRank = Object.entries(roles).filter(([rank]) => rank !== 'all').map(([, id]) => id);
            let rank = list?.get(who.id);
            if (!list) { Object.values(roles).forEach((id) => unsure.add(id)); continue; }
            if (!list.has(who.id)) {
                own ??= { answer: await askedDirectly(who, options, has.length > 0) };
                if (!own.answer) { Object.values(roles).forEach((id) => unsure.add(id)); continue; }
                if (!own.answer.has(clanId)) continue;
                rank = own.answer.get(clanId);
            }
            if (roles.all) due.add(roles.all);
            if (!rank) byRank.forEach((id) => unsure.add(id));
            else if (roles[rank]) due.add(roles[rank]);
        }
        for (const roleId of due) {
            const record = has.find((r) => r.role_id === roleId);
            if (!record?.given_at && await give(guild, userId, roleId, record)) done.given++;
        }
        for (const x of has) {
            const row = [g, userId, x.role_id];
            if (due.has(x.role_id)) { if (x.missing_since) await pool.execute('UPDATE destiny_role_grants SET missing_since = NULL WHERE guild_id = ? AND user_id = ? AND role_id = ?', row); continue; }
            if (unsure.has(x.role_id)) continue;
            if (!x.missing_since) await pool.execute('UPDATE destiny_role_grants SET missing_since = NOW() WHERE guild_id = ? AND user_id = ? AND role_id = ?', row);
            else if (await takeBack(guild, x, 'No longer in the clan or of that rank')) done.taken++;
        }
    }
    return done;
}

/** A member came back and their link with them: their roles need not wait for the next look at everybody. */
export async function lookAtMember(guild, userId) {
    const [on] = await rowsOf('SELECT 1 FROM destiny_settings WHERE guild_id = ? AND enabled = 1 AND clan_roles_enabled = 1', [guild.id]);
    return on ? lookAtRoles(guild, { only: userId }) : { given: 0, taken: 0 };
}

/** Every server with roles to give or to take back. */
export async function runRoles({ guildFor = guildOf, maxWait } = {}) {
    const rows = await rowsOf(
        `SELECT s.guild_id, s.enabled = 1 AND s.clan_roles_enabled = 1 AS is_on FROM destiny_settings s
          WHERE (s.enabled = 1 AND s.clan_roles_enabled = 1) OR EXISTS (SELECT 1 FROM destiny_role_grants g WHERE g.guild_id = s.guild_id)`, []);
    const done = { given: 0, taken: 0 };
    let stopped = false;   // Bungie answers nobody now: only what needs no answer is still done
    for (const row of rows) {
        const guild = guildFor(row.guild_id);
        if (!guild || guild.available === false) continue;   // an outage: nobody is known to be anywhere
        try {
            const r = await lookAtRoles(guild, { on: Number(row.is_on) === 1 && !stopped, maxWait });
            done.given += r.given; done.taken += r.taken;
        } catch (err) {
            if (stopsAll(err)) { stopped = true; continue; }
            logger.warn(`[Destiny] ${row.guild_id}: the clan roles could not be looked at: ${err.message}`);
        }
    }
    if (done.given || done.taken) logger.info(`[Destiny] clan roles: ${done.given} given, ${done.taken} taken back`);
    return done;
}
