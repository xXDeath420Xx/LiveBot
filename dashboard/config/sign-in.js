/*
 * The end of a Discord sign-in (/auth/discord/callback).
 *
 * Passport starts a new session when someone signs in, so an id from before the sign-in is worthless afterwards. That also
 * drops everything the old session held, so what has to survive is read first. It used to be read afterwards: every
 * sign-in ended on the start page, whatever page it had started from.
 */
import { DEVICE_COOKIE, DEVICE_COOKIE_MS, deviceId, noteSignIn } from '../../core/sign-ins.js';

/** Where the sign-in started; it takes nothing else into the new session. */
export function carriedOver(session) {
    return { returnTo: typeof session?.returnTo === 'string' ? session.returnTo : null };
}

/** Sign the person in and send them where they were going. `onError(err)` answers when passport cannot store the session. */
export function finishSignIn(req, res, user, { onError, note = noteSignIn } = {}) {
    const { returnTo } = carriedOver(req.session);
    req.logIn(user, (err) => {
        if (err) return onError(err);
        const userAgent = req.headers['user-agent'] || null;
        Object.assign(req.session, { loginAt: Date.now(), userAgent, ipAddress: req.ip });
        const device = deviceId(req.cookies?.[DEVICE_COOKIE]);
        res.cookie(DEVICE_COOKIE, device, { maxAge: DEVICE_COOKIE_MS, httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
        note({ user, device, userAgent });
        return res.redirect(returnTo || '/home');
    });
}

export default { finishSignIn, carriedOver };
