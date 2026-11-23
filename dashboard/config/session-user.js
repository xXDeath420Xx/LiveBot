/*
 * What passport keeps in the dashboard session for a Discord sign-in (privacy 2026-11-22): the Discord OAuth access
 * token is sealed (utils/secret-field.js) before the session store writes it to tokes_web_sessions.data, and opened
 * again when a request loads the session, so req.user.accessToken works as before (guild refresh, CAH guild list).
 * Sessions written before this hold the plain token and keep working; the migration seals them.
 */
import { sealSecret, openSecret } from '../../utils/secret-field.js';

export const SEALED_TOKEN_FIELD = 'accessTokenSealed';

/** The user object as stored: accessToken replaced by its sealed form. */
export async function toStoredUser(user) {
    if (!user || typeof user !== 'object' || !user.accessToken) return user;
    const { accessToken, ...rest } = user;
    return { ...rest, [SEALED_TOKEN_FIELD]: await sealSecret(accessToken) };
}

/** The user object for the request: the sealed token opened (dropped if no key opens it). */
export async function fromStoredUser(obj) {
    if (!obj || typeof obj !== 'object' || !obj[SEALED_TOKEN_FIELD]) return obj;
    const { [SEALED_TOKEN_FIELD]: sealed, ...rest } = obj;
    try { return { ...rest, accessToken: await openSecret(sealed) }; } catch { return rest; }
}

export function serializeSessionUser(user, done) {
    toStoredUser(user).then((stored) => done(null, stored), (err) => done(err));
}

export function deserializeSessionUser(obj, done) {
    fromStoredUser(obj).then((user) => done(null, user), (err) => done(err));
}

export default { serializeSessionUser, deserializeSessionUser, toStoredUser, fromStoredUser, SEALED_TOKEN_FIELD };
