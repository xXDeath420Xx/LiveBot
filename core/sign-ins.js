/*
 * Your sign-ins (/settings/sign-ins, dashboard/routes/sign-ins.js): the browsers signed in to the dashboard with a
 * person's Discord account, signing them out, and a Discord message when a browser they have not used before signs in.
 *
 * Sessions live in the session store (dashboard/config/session.js). A session id is a key to the account, so it never
 * leaves the server: pages and requests name a sign-in by handleOf(id).
 *
 * A browser is recognised by a random id in a cookie of its own (cf_device). dashboard_devices (migration 567) keeps only
 * that id's hash, for each person who signed in with it. Someone's first browser is recorded without a message.
 */
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { browserName } from './browser-name.js';
import { getPreferences } from './user-preferences.js';

export const DEVICE_COOKIE = 'cf_device';
/** 400 days, the longest a browser keeps a cookie. dashboard_devices rows go after the same time without a sign-in. */
export const DEVICE_COOKIE_MS = 400 * 24 * 60 * 60 * 1000;
const PAGE_URL = 'https://certifriedmultitool.com/settings/sign-ins';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const handleOf = (sessionId) => sha256(`sign-in ${sessionId}`).slice(0, 32);

/** The person's sign-ins, the current browser first, then by last use: { id, name, signedInAt, lastUsedAt, current }. */
export async function listSignIns(store, userId, currentSessionId) {
    const rows = await store.signInsOf(userId);
    return rows.map((r) => ({
        id: handleOf(r.session_id), name: browserName(r.user_agent),
        signedInAt: r.created_at ? new Date(r.created_at) : null, lastUsedAt: r.last_activity ? new Date(r.last_activity) : null,
        current: r.session_id === currentSessionId,
    })).sort((a, b) => Number(b.current) - Number(a.current));
}

/** End one sign-in by its handle. Only the person's own are looked at; the current browser has Log out for that. */
export async function signOut(store, userId, handle, currentSessionId) {
    const row = (await store.signInsOf(userId)).find((r) => handleOf(r.session_id) === handle);
    if (!row) return { ended: 0 };
    if (row.session_id === currentSessionId) return { ended: 0, current: true };
    return { ended: await store.endSignIns(userId, [row.session_id], 'Signed out from Your sign-ins') };
}

/** End every sign-in but the current one. */
export async function signOutOthers(store, userId, currentSessionId) {
    const ids = (await store.signInsOf(userId)).map((r) => r.session_id).filter((id) => id !== currentSessionId);
    return { ended: ids.length ? await store.endSignIns(userId, ids, 'Signed out everywhere else from Your sign-ins') : 0 };
}

/** The browser's own id: the one in its cookie, or a new one for it to keep. */
export function deviceId(cookieValue) {
    return /^[A-Za-z0-9_-]{43}$/.test(String(cookieValue || '')) ? String(cookieValue) : crypto.randomBytes(32).toString('base64url');
}

/** Record a sign-in from this browser. `isNew`: the person has signed in before, but not from here. */
export async function rememberDevice({ userId, device, userAgent }) {
    const hash = sha256(device);
    const [seen] = await pool.execute('SELECT device_hash = ? AS same FROM dashboard_devices WHERE user_id = ?', [hash, String(userId)]);
    await pool.execute(
        `INSERT INTO dashboard_devices (user_id, device_hash, name) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), last_seen = CURRENT_TIMESTAMP`, [String(userId), hash, browserName(userAgent)]);
    return { isNew: seen.length > 0 && !seen.some((r) => Number(r.same) === 1) };
}

export function newSignInText(userAgent, at = Date.now()) {
    return `**New sign-in to your CertiFried dashboard**\n${browserName(userAgent)}, <t:${Math.floor(at / 1000)}:f>\n\n`
        + `If this was you, there is nothing to do. If it was not, sign that browser out at ${PAGE_URL} and change your Discord password: the dashboard signs in with Discord.\n`
        + '-# You can turn these messages off on the same page.';
}

/** The main bot, then the bots in servers the person manages: a bot can only message someone it shares a server with. */
function botsFor(user) {
    const m = globalThis.botManager;
    const all = [m?.getDefaultClient?.(), ...(user?.guilds || []).map((g) => m?.getClientForGuild?.(String(g?.id)))];
    return [...new Set(all)].filter((c) => c?.users?.fetch).slice(0, 5);
}

async function sendMessage(user, content) {
    for (const client of botsFor(user)) {
        try {
            await (await client.users.fetch(String(user.id))).send({ content, allowedMentions: { parse: [] } });
            return true;
        } catch { /* closed DMs, or no shared server with this bot: try the next */ }
    }
    return false;
}

/** After a sign-in. Never throws and never holds the sign-in up: the caller does not wait for it. */
export async function noteSignIn({ user, device, userAgent, send = sendMessage }) {
    try {
        const { isNew } = await rememberDevice({ userId: user.id, device, userAgent });
        if (!isNew || (await getPreferences(user.id)).signInMessages === false) return { isNew, sent: false };
        return { isNew, sent: await send(user, newSignInText(userAgent)) };
    } catch (err) {
        logger.warn('[SignIns] Could not record a sign-in', { error: err.message });
        return { isNew: false, sent: false };
    }
}

export default { listSignIns, signOut, signOutOthers, noteSignIn, rememberDevice, deviceId, handleOf, newSignInText, DEVICE_COOKIE, DEVICE_COOKIE_MS };
