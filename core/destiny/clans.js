/*
 * The Destiny 2 clans of a server: staff name them on the page, /destiny clan shows who is in them and who is online, and a channel can hear
 * who joined and who left (clan_posts).
 *
 * Joins and leaves: jobs/destiny-scheduler.js compares each clan's members with the ones of the last look (destiny_clan_members). The first
 * look only takes them down. Somebody counts as gone when they are missing twice in a row, and a list that Bungie has not finished is not
 * looked at: half an answer would announce that half the clan left. Whether it is finished says `hasMore` and nothing else, as the
 * specification asks. Nothing is kept about members while the switch is off, nor of a clan that could not be looked at for a day
 * (forgetWhatIsOff in posts.js): whoever came or went in the meantime is not announced later.
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { askBungie, BungieError, remember } from './bungie.js';
import { bungieName } from './career.js';

const MINUTE = 60_000;
const CLAN = 1;            // GroupType.Clan
const MAX_PAGES = 6;       // 50 on each; a clan has 100 members at most
export const MAX_CLANS = 5;

/** What somebody typed: { id } from a number or a bungie.net address of the clan, or { name }; null when it is neither. */
export function parseClan(text) {
    const s = String(text || '').trim();
    const id = /^https?:\/\/(?:www\.)?bungie\.net\/\S*?(?:groupid=|clan\/profile\/|clan\/)(\d{1,19})(?!\d)/i.exec(s)?.[1] ?? /^\d{3,19}$/.exec(s)?.[0];
    if (id) return { id };
    return s && s.length <= 100 && !/^https?:/i.test(s) ? { name: s } : null;
}

const shapeClan = (g) => ({ id: String(g.groupId), name: String(g.name || 'A clan').slice(0, 100), tag: g.clanInfo?.clanCallsign?.slice(0, 20) || null, members: Number(g.memberCount) || 0, motto: g.motto || null });

/** A clan by number, address or name. Bungie also has groups that are no clans. Throws a BungieError. */
export async function findClan(text, { maxWait } = {}) {
    const asked = parseClan(text);
    if (!asked) throw new BungieError('not_found', { message: 'Give the name of the clan, its number, or the address of its page on Bungie.net.' });
    const answer = await askBungie(asked.id ? `/GroupV2/${asked.id}/` : '/GroupV2/NameV2/', { body: asked.id ? null : { groupName: asked.name, groupType: CLAN }, maxWait })
        .catch((err) => { throw err.kind === 'not_found' ? new BungieError('not_found', { message: 'Bungie knows no clan with that name or number.' }) : err; });
    if (answer?.detail?.groupType !== CLAN) throw new BungieError('not_found', { message: 'Bungie knows no clan with that name or number.' });
    return shapeClan(answer.detail);
}

/** The clan somebody is in, or null. */
export const clanOf = (who, { maxWait } = {}) => remember(`clan-of:${who.type}:${who.id}`, 10 * MINUTE, async () => {
    const answer = await askBungie(`/GroupV2/User/${Number(who.type)}/${who.id}/0/${CLAN}/`, { maxWait });
    const group = answer?.results?.[0]?.group;
    return group ? shapeClan(group) : null;
});

/** The ranks of a clan (RuntimeGroupMemberType). Bungie asks nobody to keep its numbers, so what is stored is the word. */
const RANKS = { 5: 'founder', 4: 'acting_founder', 3: 'admin', 2: 'member', 1: 'beginner' };
export const RANK_LABELS = Object.freeze({ founder: 'Founder', acting_founder: 'Acting founder', admin: 'Admin', member: 'Member', beginner: 'Beginner' });

/** One page of members as [{ id, name, online, since }], `since` being when they came online or went offline. */
export const shapeMembers = (page) => (page?.results || []).filter((m) => m.destinyUserInfo?.membershipId).map((m) => ({
    id: String(m.destinyUserInfo.membershipId), name: bungieName(m.destinyUserInfo), online: m.isOnline === true, since: Number(m.lastOnlineStatusChange) * 1000 || null,
    rank: RANKS[m.memberType] || null, joined: Date.parse(m.joinDate || '') || null,
}));

/** Everybody in a clan: { members, complete }. A row without an account in the game counts as sent, and is nobody. */
export const membersOf = (clanId, { maxWait } = {}) => remember(`members:${clanId}`, 2 * MINUTE, async () => {
    const members = new Map();
    let sent = 0, total = null, ended = false;
    for (let page = 1; page <= MAX_PAGES && !ended; page++) {
        const answer = await askBungie(`/GroupV2/${clanId}/Members/?currentpage=${page}`, { maxWait });
        sent += (answer?.results || []).length;
        if (answer?.useTotalResults === true && Number.isInteger(answer.totalResults)) total = answer.totalResults;
        for (const m of shapeMembers(answer)) members.set(m.id, m);
        ended = answer?.hasMore === false;
        if (!ended && answer?.hasMore !== true) break;   // it does not say
    }
    return { members: [...members.values()], complete: ended && sent > 0 && !(total > sent) };
});

/** The clans one player is in, asked for that player and not remembered: [{ id, rank }]. Their own answer counts more than a list they are missing in. */
export async function clansOfPlayer(who, { maxWait } = {}) {
    const answer = await askBungie(`/GroupV2/User/${Number(who.type)}/${who.id}/0/${CLAN}/`, { maxWait });
    if (!Array.isArray(answer?.results) || answer.hasMore) throw new BungieError('failed');
    return answer.results.filter((r) => r.group?.groupId).map((r) => ({ id: String(r.group.groupId), rank: RANKS[r.member?.memberType] || null }));
}

// ── the clans of a server ───────────────────────────────────────────────────────────────────

export async function clansOf(guildId) {
    const [rows] = await pool.execute('SELECT * FROM destiny_clans WHERE guild_id = ? ORDER BY added_at, clan_id', [guildId]);
    return rows;
}

export async function addClan(guildId, text) {
    const clan = await findClan(text);
    const now = await clansOf(guildId);
    if (now.some((c) => c.clan_id === clan.id)) throw new BungieError('double', { message: `${clan.name} is in the list already.` });
    if (now.length >= MAX_CLANS) throw new BungieError('full', { message: `A server can have ${MAX_CLANS} clans here. Remove one first.` });
    await pool.execute('INSERT INTO destiny_clans (guild_id, clan_id, name, tag, members) VALUES (?, ?, ?, ?, ?)', [guildId, clan.id, clan.name, clan.tag, clan.members]);
    return clan;
}

export async function removeClan(guildId, clanId) {
    await forgetMembers(guildId, clanId);
    await pool.execute('DELETE FROM destiny_clan_roles WHERE guild_id = ? AND clan_id = ?', [guildId, clanId]);
    const [r] = await pool.execute('DELETE FROM destiny_clans WHERE guild_id = ? AND clan_id = ?', [guildId, clanId]);
    return r.affectedRows > 0;
}

// ── who joined, who left ────────────────────────────────────────────────────────────────────

/**
 * Compare a clan with the last look. before: rows of destiny_clan_members, now: members of today.
 * joined and left are for the post; missing, back and renamed only change the rows.
 */
export function compareMembers(before, now) {
    const had = new Map(before.map((m) => [m.membership_id, m]));
    const has = new Map(now.map((m) => [m.id, m]));
    const gone = before.filter((m) => !has.has(m.membership_id));
    return {
        joined: now.filter((m) => !had.has(m.id)),
        left: gone.filter((m) => m.missing_since),
        missing: gone.filter((m) => !m.missing_since),
        back: now.filter((m) => had.get(m.id)?.missing_since),
        renamed: now.filter((m) => had.has(m.id) && had.get(m.id).name !== m.name),
    };
}

/** Forget who was in a clan. The next look takes everybody down again without a word. */
export async function forgetMembers(guildId, clanId) {
    await pool.execute('DELETE FROM destiny_clan_members WHERE guild_id = ? AND clan_id = ?', [guildId, clanId]);
    await pool.execute('UPDATE destiny_clans SET seeded_at = NULL WHERE guild_id = ? AND clan_id = ?', [guildId, clanId]);
}

/** Does Bungie still know this clan? Asked by its number when its list cannot be had. False only for a plain "no such clan". */
export async function stillThere(clanId, { maxWait } = {}) {
    try { await findClan(clanId, { maxWait }); return true; } catch (err) {
        if (err.kind === 'not_found') return false;
        throw err;
    }
}

const TOO_MANY = 3;
/** Note that a look did not work. After a few in a row the page says so. */
export async function noteMiss(row, problem) {
    const misses = (Number(row.misses) || 0) + 1;
    await pool.execute('UPDATE destiny_clans SET tried_at = NOW(), misses = ?, problem = ? WHERE guild_id = ? AND clan_id = ?', [misses, misses >= TOO_MANY ? problem.slice(0, 255) : row.problem ?? null, row.guild_id, row.clan_id]);
}

/**
 * Look at one clan of one server. `post({ clan, joined, left })` sends it and resolves with a sentence when it cannot be posted for a reason
 * that stays (no channel); when it throws, nothing is written down, and the next look finds the same changes.
 */
export async function lookAtClan(row, post, { maxWait } = {}) {
    const { guild_id: g, clan_id: c } = row;
    const { members, complete } = await membersOf(c, { maxWait });
    if (!complete) {
        await noteMiss(row, 'Bungie has sent only a part of the list of members for a while. Joins and leaves wait until it is whole.');
        return 'incomplete';
    }
    const [before] = await pool.execute('SELECT membership_id, name, missing_since FROM destiny_clan_members WHERE guild_id = ? AND clan_id = ?', [g, c]);
    const d = compareMembers(before, members);
    const first = !row.seeded_at;
    let problem = null;
    if (!first && (d.joined.length || d.left.length)) problem = await post({ clan: row, joined: d.joined, left: d.left }) || null;

    for (const m of d.joined) await pool.execute('INSERT IGNORE INTO destiny_clan_members (guild_id, clan_id, membership_id, name) VALUES (?, ?, ?, ?)', [g, c, m.id, m.name]);
    for (const m of d.left) await pool.execute('DELETE FROM destiny_clan_members WHERE guild_id = ? AND clan_id = ? AND membership_id = ?', [g, c, m.membership_id]);
    for (const m of d.missing) await pool.execute('UPDATE destiny_clan_members SET missing_since = NOW() WHERE guild_id = ? AND clan_id = ? AND membership_id = ?', [g, c, m.membership_id]);
    for (const m of new Set([...d.back, ...d.renamed])) await pool.execute('UPDATE destiny_clan_members SET missing_since = NULL, name = ? WHERE guild_id = ? AND clan_id = ? AND membership_id = ?', [m.name, g, c, m.id]);
    await pool.execute('UPDATE destiny_clans SET members = ?, seeded_at = COALESCE(seeded_at, NOW()), checked_at = NOW(), tried_at = NOW(), misses = 0, problem = ? WHERE guild_id = ? AND clan_id = ?', [members.length, problem, g, c]);
    if (problem) logger.info(`[Destiny] ${g}: joins and leaves of a clan were not posted`);
    return first ? 'first' : d.joined.length || d.left.length ? (problem ? 'no channel' : 'posted') : 'same';
}
