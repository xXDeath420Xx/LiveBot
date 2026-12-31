/*
 * Proof that a Bungie account is somebody's own: they sign in with Bungie once (dashboard/routes/link-bungie.js).
 *
 * BUNGIE_CLIENT_ID belongs to the same application as the key: client type Public, so there is no secret and Bungie sends no refresh token,
 * and no additional scope. Because nothing but the code stands between a sign-in and a link, the state is strict (link-bungie.js): random,
 * used once, ten minutes, bound to the browser's session and the Discord account that started. Only our server exchanges the code. Every
 * application may ask GetMembershipsForCurrentUser, "sufficient to determine that a user has control of a particular account", and that is
 * the one thing asked. The token lives in one variable for that call and is written nowhere.
 * Without the id, or without https, the sign-in is not offered and everything else works as before.
 *
 * A proven account belongs to the person, not to a server: destiny_accounts. It beats a name that was typed, in every server: confirmAccount()
 * takes it from whoever only said that it was theirs. Where it is shown is still for the person to say, server by server (destiny_links).
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { askBungie, BungieError, isSetUp, seams, USER_AGENT } from './bungie.js';
import { accountsThatCount, playedLast } from './career.js';

const AUTHORIZE = 'https://www.bungie.net/en/oauth/authorize';
const TOKEN = 'https://www.bungie.net/Platform/App/OAuth/token/';
const TIMEOUT_MS = 15_000;
export const PAGE = '/link/bungie';

const env = (name) => String(process.env[name] || '').trim();
export const siteUrl = () => (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
/** The address that has to be entered at Bungie, letter for letter. */
export const redirectUrl = () => `${siteUrl()}${PAGE}/callback`;
export const canSignIn = () => isSetUp() && /^\d{1,12}$/.test(env('BUNGIE_CLIENT_ID')) && siteUrl().startsWith('https://');

/** Where the person signs in. No scope: Bungie refuses requests that name one. */
export const authorizeUrl = (state) => `${AUTHORIZE}?${new URLSearchParams({ client_id: env('BUNGIE_CLIENT_ID'), response_type: 'code', state })}`;

/** The token for a code. Bungie's error texts are never passed on: they are about its database. */
async function tokenFor(code) {
    let res, body;
    try {
        res = await seams.fetch(TOKEN, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT, Accept: 'application/json' },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: env('BUNGIE_CLIENT_ID') }).toString(),
            redirect: 'manual',   // a redirect would carry the code to wherever it points
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        body = await res.json().catch(() => null);
    } catch (err) {
        logger.warn(`[Destiny] the sign-in could not be finished: no answer (${err?.cause?.code || err?.name || 'error'})`);
        throw new BungieError('failed');
    }
    if (res.status === 200 && typeof body?.access_token === 'string' && body.access_token) return body.access_token;
    const error = /^[a-z_]{1,40}$/.test(body?.error) ? body.error : 'none';
    // The code was used, or took too long: the person can start again. Everything else is about our entry at Bungie, or Bungie itself.
    if (error === 'invalid_grant' || error === 'invalid_request') throw new BungieError('expired', { message: 'That sign-in took too long or was used already. Start again.' });
    logger.error(`[Destiny] Bungie refused the sign-in of our application: HTTP ${res.status}, ${error}`);
    throw new BungieError('failed', { message: 'Bungie did not finish the sign-in. Try again later.' });
}

/** Use up a code that arrived with a refusal: exchanged, and the token thrown away unread. */
export async function burnCode(code) {
    if (canSignIn()) await tokenFor(code);
}

/** Whose account the code belongs to: the player, as findPlayer() has them. The token ends with this function. */
export async function whoSignedIn(code) {
    if (!canSignIn()) throw new BungieError('not_set_up', { message: 'Signing in with Bungie is not set up on this site yet.' });
    const answer = await askBungie('/User/GetMembershipsForCurrentUser/', { bearer: await tokenFor(code), maxWait: 10_000 });
    const cards = answer?.destinyMemberships || [];
    const primary = cards.filter((c) => String(c.membershipId) === String(answer?.primaryMembershipId ?? ''));
    const accounts = accountsThatCount(primary.length ? primary : cards);
    if (!accounts.length) throw new BungieError('not_found', { message: 'That Bungie account has no Destiny 2 account, so there is nothing to link.' });
    return playedLast(accounts);
}

/** The proven account of a person: { who, since }, or null. */
export async function accountOfMember(userId, db = pool) {
    try {
        const [[row]] = await db.execute('SELECT * FROM destiny_accounts WHERE user_id = ?', [String(userId)]);
        return row ? { who: { type: Number(row.membership_type), id: String(row.membership_id), name: row.bungie_name }, since: row.confirmed_at } : null;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') return null;   // before migration 794
        throw err;
    }
}

const NUMBERS = 'played_ms = NULL, minutes = NULL, raid_clears = NULL, dungeon_clears = NULL, pvp_matches = NULL, pvp_wins = NULL, pvp_kd = NULL, synced_at = NULL, tried_at = NULL, problem = NULL';

/**
 * Write down that this account is this person's. Whoever had it before, typed or proven, no longer has it anywhere; the servers in which the
 * person had linked a name show this one from now on. Returns how many other people lost it.
 */
export async function confirmAccount(userId, who) {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        await conn.execute('DELETE FROM destiny_accounts WHERE membership_id = ? AND user_id <> ?', [who.id, userId]);
        const [lost] = await conn.execute('DELETE FROM destiny_links WHERE membership_id = ? AND user_id <> ?', [who.id, userId]);
        await conn.execute(
            `INSERT INTO destiny_accounts (user_id, membership_type, membership_id, bungie_name) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE membership_type = VALUES(membership_type), membership_id = VALUES(membership_id), bungie_name = VALUES(bungie_name), confirmed_at = NOW()`,
            [userId, who.type, who.id, who.name]);
        await conn.execute(`UPDATE destiny_links SET ${NUMBERS}, membership_type = ?, membership_id = ?, bungie_name = ? WHERE user_id = ? AND membership_id <> ?`, [who.type, who.id, who.name, userId, who.id]);
        await conn.commit();
        return lost.affectedRows;
    } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
    } finally { conn.release(); }
}

/** Forget the account and every server it was shown in. Roles a clan gave are taken back with the next look (roles.js). */
export async function forgetAccount(userId, db = pool) {
    await db.execute('DELETE FROM destiny_links WHERE user_id = ?', [String(userId)]);
    await db.execute('DELETE FROM destiny_accounts WHERE user_id = ?', [String(userId)]).catch((err) => { if (err.code !== 'ER_NO_SUCH_TABLE') throw err; });
}
