/*
 * Which Discord member a streamer is.
 *
 * Until the end of December 2026 there was one answer for all servers (streamers.discord_user_id): whoever typed or claimed it in one
 * server was that streamer everywhere, with the live role, the pause when they left and the roles from Twitch. There are two now:
 *
 *   signed in    the person signed in to that account themselves (Twitch, Kick or YouTube). Counts in every server and beats the rest.
 *                streamers.discord_user_id with discord_link_source 'signin'; refreshSignIns() keeps it in step with the sign-ins.
 *   this server  subscriptions.linked_user_id, for that server only. link_source says how it came about:
 *                  staff  the server's staff said so
 *                  own    the member added the stream here as their own (sign-up, self-promo)
 *                  claim  the member said that a stream the server already followed is theirs
 *                  seen   Discord showed the member streaming on it
 *                  name   the names match, a guess
 *                  old    made before; how is not known
 *                  none   staff took the member off: nothing fills it in again by itself
 *                It gives the live role there. It never gives a moderator, VIP or other synced role (ROLE_LINK_SOURCES), and a claim
 *                never decides that the server stops following the stream when that member leaves (notClaimedSql).
 *
 * Staff can change their own server's link; everything else only fills an empty one. The links from before were copied to the servers
 * that followed the streamer then (adoptOldLinks), so they keep working where they worked and count nowhere new.
 *
 * Everything here still works on a database without migration 630: one link for all servers, but never written over.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const DISCORD_ID = /^[0-9]{17,20}$/;

/**
 * community_twitch_links.link_source values a synced role (moderator, VIP) may be given on: the member's own sign-in, or this
 * server's staff saying who it is on the Role sync page. A status Discord shows ('presence') is not enough: a changed Discord client
 * can show any channel.
 */
export const ROLE_LINK_SOURCES = Object.freeze(['oauth', 'admin', 'confirmed']);

let columns = false;   // true once migration 630's columns are there
async function hasColumns(db) {
    if (columns) return true;
    try { columns = (await db.query("SHOW COLUMNS FROM subscriptions LIKE 'linked_user_id'"))[0].length > 0; } catch { return false; }
    return columns;
}
export function _resetForTest() { columns = false; }

/**
 * SQL for the member a followed streamer is in that server, or NULL. For a query that has the subscription as `sub` and the
 * streamer as `s`.
 */
export async function linkedUserSql(sub = 'sub', s = 's', db = pool) {
    if (!(await hasColumns(db))) return `NULLIF(${s}.discord_user_id, '')`;
    // The last part: a link from before that adoptOldLinks has not copied yet.
    return `COALESCE(IF(${s}.discord_link_source = 'signin', ${s}.discord_user_id, NULL), ${sub}.linked_user_id, IF(${s}.discord_link_source IS NULL, NULLIF(${s}.discord_user_id, ''), NULL))`;
}

/** SQL for how that link came about: 'signin' or a link_source (see the top), or NULL. */
export async function linkSourceSql(sub = 'sub', s = 's', db = pool) {
    return (await hasColumns(db)) ? `IF(${s}.discord_link_source = 'signin', 'signin', ${sub}.link_source)` : 'NULL';
}

/** For the pause when a member leaves: not for a stream the server followed before that member said it was theirs. */
export async function notClaimedSql(sub = 'sub', db = pool) {
    return (await hasColumns(db)) ? ` AND COALESCE(${sub}.link_source, '') <> 'claim'` : '';
}

/** This server's answer for one streamer: { userId, source }. Without a member the source is 'none' (staff said nobody) or null. */
export async function serverLink(guildId, streamerId, db = pool) {
    const user = await linkedUserSql('sub', 's', db);
    const [rows] = await db.execute(
        `SELECT ${user} AS user_id, ${await linkSourceSql('sub', 's', db)} AS source FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
          WHERE sub.guild_id = ? AND sub.streamer_id = ? ORDER BY user_id IS NULL LIMIT 1`, [String(guildId), streamerId]);
    const userId = rows[0]?.user_id || null;
    return { userId, source: rows[0]?.source || (userId ? 'old' : null) };
}

/**
 * Say who a streamer is in one server that follows them. Only 'staff' may replace a link, and nobody one the person made by signing in.
 * @param {{ guildId: string, streamerId: number|string, userId: string|null, source: 'staff'|'own'|'claim'|'seen'|'name' }} link  userId null (staff only): no member
 * @returns {Promise<{ ok: boolean, userId: string|null, reason?: 'no_member'|'signed_in'|'taken' }>}  ok: the link is now the one asked for
 */
export async function linkInServer({ guildId, streamerId, userId, source }, db = pool) {
    const wanted = DISCORD_ID.test(String(userId ?? '')) ? String(userId) : null;
    if (!guildId || !streamerId || (!wanted && source !== 'staff')) return { ok: false, userId: null, reason: 'no_member' };
    const now = await serverLink(guildId, streamerId, db);
    if (now.source === 'signin') return { ok: now.userId === wanted, userId: now.userId, reason: 'signed_in' };
    if (source !== 'staff' && (now.userId ? now.userId !== wanted : now.source === 'none')) return { ok: false, userId: now.userId, reason: 'taken' };
    if (!(await hasColumns(db))) {
        if (wanted && !now.userId) await db.execute("UPDATE streamers SET discord_user_id = ? WHERE streamer_id = ? AND (discord_user_id IS NULL OR discord_user_id = '')", [wanted, streamerId]);
        return { ok: !now.userId || now.userId === wanted, userId: now.userId || wanted };
    }
    // A server can follow a streamer twice (once for a team): both rows say the same. The same member again keeps how it came about,
    // unless staff say yes to a guess.
    const same = now.userId === wanted && now.source !== 'name';
    const replace = source === 'staff' && !same;
    await db.execute(`UPDATE subscriptions SET linked_user_id = ?, link_source = ? WHERE guild_id = ? AND streamer_id = ?${replace ? '' : ' AND linked_user_id IS NULL'}`,
        [wanted, !wanted ? 'none' : same ? now.source : source, String(guildId), streamerId]);
    return { ok: true, userId: wanted };
}

/**
 * Staff say who one entry of the Streaming page is: for every account in its edit window that this server follows. Written when it was
 * changed, so saving another setting does not turn an old link into something staff said; saving a guess is saying yes to it.
 * @returns {Promise<number>} how many accounts have another link now
 */
export async function linkAccounts(guildId, { streamerId = null, subscriptionIds = [], discordUserId = null }, db = pool) {
    const ids = subscriptionIds.map(Number).filter(Number.isInteger);
    const [accounts] = await db.query(
        `SELECT DISTINCT streamer_id FROM subscriptions WHERE guild_id = ? AND (streamer_id = ?${ids.length ? ' OR subscription_id IN (?)' : ''})`,
        [String(guildId), streamerId, ...(ids.length ? [ids] : [])]);
    let changed = 0;
    for (const { streamer_id } of accounts) {
        const before = await serverLink(guildId, streamer_id, db);
        if (before.userId === discordUserId && before.source !== 'name') continue;
        if ((await linkInServer({ guildId, streamerId: streamer_id, userId: discordUserId, source: 'staff' }, db)).ok) changed++;
    }
    return changed;
}

/** A streamer followed twice in a server (a second Twitch team): the new row gets the link the other one has. */
export async function shareLinks(guildId, db = pool) {
    if (!(await hasColumns(db))) return;
    await db.execute(
        `UPDATE subscriptions a JOIN subscriptions b ON b.guild_id = a.guild_id AND b.streamer_id = a.streamer_id AND b.linked_user_id IS NOT NULL
            SET a.linked_user_id = b.linked_user_id, a.link_source = b.link_source WHERE a.guild_id = ? AND a.linked_user_id IS NULL`, [String(guildId)]);
}

// Every place somebody signs in to an account of their own.
const SIGN_INS = [
    "SELECT 'twitch' AS platform, twitch_user_id AS account_id, twitch_username AS login, discord_user_id AS user_id, last_checked AS signed_in FROM community_twitch_links WHERE link_source = 'oauth'",
    "SELECT 'twitch' AS platform, twitch_user_id AS account_id, twitch_username AS login, discord_user_id AS user_id, verified_at AS signed_in FROM twitch_oauth_accounts",
    "SELECT platform, platform_user_id AS account_id, platform_username AS login, owner_discord_id AS user_id, created_at AS signed_in FROM stream_platform_accounts WHERE platform IN ('twitch', 'kick', 'youtube')",
    "SELECT 'twitch' AS platform, g.twitch_user_id AS account_id, g.twitch_login AS login, p.owner_discord_id AS user_id, g.granted_at AS signed_in FROM stream_bot_twitch_grants g JOIN stream_bot_profiles p ON p.id = g.profile_id",
];
const accountKey = (platform, id) => `${String(platform).toLowerCase()}:${id}`;

/** The accounts people signed in to: Map '<platform>:<account id>' -> { platform, accountId, login, userId }. The newest sign-in wins. */
export async function signedInAccounts(db = pool) {
    const out = new Map();
    for (const sql of SIGN_INS) {
        let rows = [];
        try { [rows] = await db.query(sql); } catch (err) { if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(err.code)) throw err; }
        for (const r of rows) {
            if (!r.account_id || !DISCORD_ID.test(String(r.user_id ?? ''))) continue;
            const key = accountKey(r.platform, r.account_id), at = r.signed_in ? new Date(r.signed_in).getTime() || 0 : 0;
            if (!out.has(key) || out.get(key).at < at) out.set(key, { platform: String(r.platform).toLowerCase(), accountId: String(r.account_id), login: r.login || null, userId: String(r.user_id), at });
        }
    }
    return out;
}

/** The pairs this server's staff said no to ("Not the same" on the Role sync page, core/twitch-role-sync.js): 'member id:Twitch id'. */
export async function refusedLinks(guildId, db = pool) {
    try {
        const [rows] = await db.execute('SELECT discord_user_id, twitch_user_id FROM twitch_link_refusals WHERE guild_id = ?', [String(guildId)]);
        return new Set(rows.map((r) => `${r.discord_user_id}:${r.twitch_user_id}`));
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') return new Set();   // before migration 714
        throw err;
    }
}

/**
 * Which Twitch account each member is, for the roles a server takes over from Twitch (moderator, VIP). The surest link comes first.
 * One that staff refused is left out, unless the member signed in to that account or staff linked it by hand.
 *   trusted  the member signed in, or this server's staff said so on the Role sync page. A role is only ever given on such a link.
 *   kind     'signin', 'staff', 'seen' (Discord showed them streaming on it), 'guess' (from the name), 'streamer' (from the server's
 *            streamer list, however it got there)
 * @returns {Promise<Array<{ discord_user_id: string, twitch_user_id: string, twitch_username: string, kind: string, trusted: boolean, own: boolean }>>}
 *   own: a row of this server's Role sync page, which can be removed there
 */
export async function twitchMemberLinks(guildId, db = pool) {
    const KINDS = { oauth: 'signin', admin: 'staff', confirmed: 'staff', presence: 'seen' };
    const [rows] = await db.execute('SELECT discord_user_id, twitch_user_id, twitch_username, link_source FROM community_twitch_links WHERE guild_id = ? AND twitch_user_id IS NOT NULL', [String(guildId)]);
    const links = rows.filter((r) => DISCORD_ID.test(r.discord_user_id)).map((r) => ({
        discord_user_id: r.discord_user_id, twitch_user_id: String(r.twitch_user_id), twitch_username: r.twitch_username,
        kind: KINDS[r.link_source] || 'guess', trusted: ROLE_LINK_SOURCES.includes(r.link_source), own: true,
    }));
    // One sign-in counts in every server.
    for (const a of (await signedInAccounts(db)).values()) {
        if (a.platform === 'twitch') links.push({ discord_user_id: a.userId, twitch_user_id: a.accountId, twitch_username: a.login || a.accountId, kind: 'signin', trusted: true, own: false });
    }
    const linked = await linkedUserSql('sub', 's', db);
    const [followed] = await db.execute(
        `SELECT DISTINCT ${linked} AS discord_user_id, s.platform_user_id AS twitch_user_id, s.username AS twitch_username FROM streamers s JOIN subscriptions sub ON s.streamer_id = sub.streamer_id
          WHERE sub.guild_id = ? AND s.platform = 'twitch' AND ${linked} IS NOT NULL AND s.platform_user_id IS NOT NULL`, [String(guildId)]);
    for (const r of followed) links.push({ ...r, twitch_user_id: String(r.twitch_user_id), kind: 'streamer', trusted: false, own: false });
    const refused = await refusedLinks(guildId, db);
    return links.filter((l) => l.trusted || !refused.has(`${l.discord_user_id}:${l.twitch_user_id}`))
        .sort((a, b) => b.trusted - a.trusted || (a.kind === 'guess') - (b.kind === 'guess'));   // stable: otherwise the order above
}

/** Whether this member signed in to this streamer's account themselves: the only link another server may use. */
export async function isSignedIn(streamerId, userId, db = pool) {
    if (!streamerId || !userId || !(await hasColumns(db))) return false;
    const [rows] = await db.execute("SELECT 1 FROM streamers WHERE streamer_id = ? AND discord_user_id = ? AND discord_link_source = 'signin'", [streamerId, String(userId)]);
    return rows.length > 0;
}

/**
 * Bring the streamers in step with who signed in: a new sign-in counts everywhere, one that was taken back no longer does.
 * Runs with the stream check's clean-up, so a streamer added after the sign-in gets it too.
 */
export async function refreshSignIns(db = pool) {
    if (!(await hasColumns(db))) return 0;
    const accounts = await signedInAccounts(db);
    const ids = [...new Set([...accounts.values()].map((a) => a.accountId))];
    const [rows] = await db.query(
        `SELECT streamer_id, platform, platform_user_id, discord_user_id, discord_link_source FROM streamers WHERE discord_link_source = 'signin'${ids.length ? ' OR platform_user_id IN (?)' : ''}`, ids.length ? [ids] : []);
    let changed = 0;
    for (const r of rows) {
        const userId = accounts.get(accountKey(r.platform, r.platform_user_id))?.userId || null;
        const isMarked = r.discord_link_source === 'signin';
        if (userId ? isMarked && r.discord_user_id === userId : !isMarked) continue;
        await db.execute('UPDATE streamers SET discord_user_id = ?, discord_link_source = ? WHERE streamer_id = ?', [userId, userId ? 'signin' : 'old', r.streamer_id]);
        changed++;
    }
    if (changed) logger.info(`[StreamerLinks] ${changed} streamer(s) brought in step with who signed in`, { category: 'streams' });
    return changed;
}

/**
 * Copy the links from before to every server that follows the streamer now, once: from then on each server has its own. Nothing writes
 * such a link any more, so after the first run there is nothing left to copy.
 */
export async function adoptOldLinks(db = pool) {
    if (!(await hasColumns(db))) return 0;
    const [copied] = await db.query(
        `UPDATE subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id SET sub.linked_user_id = s.discord_user_id, sub.link_source = 'old'
          WHERE s.discord_link_source IS NULL AND s.discord_user_id REGEXP '^[0-9]{17,20}$' AND sub.linked_user_id IS NULL AND sub.link_source IS NULL`);
    await db.query("UPDATE streamers SET discord_link_source = 'old' WHERE discord_link_source IS NULL AND discord_user_id IS NOT NULL AND discord_user_id <> ''");
    if (copied.affectedRows) logger.info(`[StreamerLinks] ${copied.affectedRows} link(s) from before now belong to the server they work in`, { category: 'streams' });
    return copied.affectedRows;
}

export default { ROLE_LINK_SOURCES, linkedUserSql, linkSourceSql, notClaimedSql, serverLink, linkInServer, linkAccounts, shareLinks, signedInAccounts, refusedLinks, twitchMemberLinks, isSignedIn, refreshSignIns, adoptOldLinks };
