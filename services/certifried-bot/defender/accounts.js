/**
 * Which account is meant, in Kick Defender. A number or a name says nothing without its platform: on the other one it is somebody else's.
 */
import pool from '../../../utils/db.js';

/** The owner of the bot: one account on Twitch and one on Kick, by number (.env). */
const OWNERS = { twitch: () => process.env.TOKES_OWNER_ID, kick: () => process.env.TOKES_KICK_OWNER_ID };
export function isBotOwner(platform, platformId) {
    const owner = Object.hasOwn(OWNERS, platform) ? OWNERS[platform]() : null;
    return Boolean(owner) && String(owner) === String(platformId);
}

/**
 * The account behind a field "Kick username or user id" → { id, name } or { error }. A name counts only as the name on Kick: anybody can sign
 * in from Twitch under the name of a Kick streamer. Who means such an account, or one of several with that name, gives its number.
 */
export async function findAccount(text, db = pool) {
    const wanted = String(text ?? '').trim().replace(/^@/, '').slice(0, 100);
    if (/^\d+$/.test(wanted)) {
        const [[byId]] = await db.execute('SELECT id, primary_name FROM tokes_users WHERE id = ?', [wanted]);
        if (byId) return { id: byId.id, name: byId.primary_name };
    }
    const [rows] = await db.execute(
        `SELECT u.id, u.primary_name, pc.platform
           FROM tokes_users u JOIN tokes_platform_connections pc ON pc.user_id = u.id
          WHERE LOWER(pc.platform_name) = LOWER(?) ORDER BY u.id LIMIT 20`, [wanted]);
    if (!rows.length) return { error: `No account found matching "${wanted}". They must have signed in at least once.` };
    const onKick = rows.filter((r) => r.platform === 'kick');
    if (onKick.length === 1) return { id: onKick[0].id, name: onKick[0].primary_name };
    const which = (onKick.length ? onKick : rows).map((r) => `${r.id} (${r.platform === 'kick' ? 'Kick' : 'Twitch'})`).join(', ');
    return { error: `${onKick.length ? 'Several accounts were' : 'Nobody on Kick is'} called "${wanted}" here. If you mean one of these, enter its user id: ${which}.` };
}
