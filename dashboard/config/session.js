import session from 'express-session';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import crypto from 'crypto';
import { trackResponse } from './live-connections.js';

/** How often a session in use is written just to say so. */
const ACTIVITY_EVERY_MS = 60_000;

/**
 * MySQL Session Store for express-session
 * Stores sessions in database for persistence and management
 */
class MySQLSessionStore extends session.Store {
    constructor(options = {}) {
        super();
        this.tableName = options.tableName || 'tokes_web_sessions';
        this.cleanupInterval = options.cleanupInterval || 15 * 60 * 1000; // 15 minutes
        this.startCleanup();
    }

    /**
     * Start periodic cleanup of expired sessions
     */
    startCleanup() {
        // unref (H-821): the sweep must not keep a process alive on its own. The store is built when this module is
        // imported, so a test or script that imports a route using it never exited; the dashboard server keeps running.
        this.cleanupTimer = setInterval(() => {
            this.cleanup().catch(err => {
                logger.error('[SessionStore] Cleanup error', { error: err.message });
            });
        }, this.cleanupInterval);
        this.cleanupTimer.unref?.();
    }

    /**
     * Remove expired sessions
     */
    async cleanup() {
        try {
            const [result] = await pool.execute(
                `DELETE FROM ${this.tableName} WHERE expires_at < NOW()`
            );
            if (result.affectedRows > 0) {
                logger.debug('[SessionStore] Cleaned up expired sessions', { count: result.affectedRows });
            }
        } catch (error) {
            logger.error('[SessionStore] Cleanup failed', { error: error.message });
        }
    }

    /**
     * Get session by ID
     */
    async get(sessionId, callback) {
        try {
            const [[row]] = await pool.execute(
                `SELECT data FROM ${this.tableName} WHERE session_id = ? AND expires_at > NOW()`,
                [sessionId]
            );

            if (!row) {
                return callback(null, null);
            }

            const session = JSON.parse(row.data);
            session.stored = true;   // see set()
            callback(null, session);
        } catch (error) {
            logger.error('[SessionStore] Get session error', { error: error.message });
            callback(error);
        }
    }

    /**
     * Save/update session. One that was loaded from the table is only ever updated: a request (or a live stream) that is
     * still running when its session is signed out would otherwise write the deleted row back when it ends, in whichever
     * process it runs.
     */
    async set(sessionId, sessionData, callback) {
        if (sessionData.oneOff) return callback(null);   // see isOneOffVisit
        try {
            const { stored, ...content } = sessionData;
            const data = JSON.stringify(content);
            const maxAge = sessionData.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000;
            const expiresAt = new Date(Date.now() + maxAge);

            // Extract user info for logging/management
            // For Discord OAuth: passport.user is the full profile, extract .id
            // For Tokes OAuth: tokesUser.id is already the ID
            const userId = sessionData.tokesUser?.id || sessionData.passport?.user?.id || null;
            const userAgent = sessionData.userAgent || null;
            const ipAddress = sessionData.ipAddress || null;

            if (stored) {
                await pool.execute(
                    `UPDATE ${this.tableName}
                        SET data = ?, user_id = ?, user_agent = COALESCE(?, user_agent), ip_address = COALESCE(?, ip_address),
                            last_activity = NOW(), expires_at = ?
                      WHERE session_id = ?`,
                    [data, userId, userAgent, ipAddress, expiresAt, sessionId]
                );
                return callback(null);
            }
            await pool.execute(
                `INSERT INTO ${this.tableName}
                 (session_id, user_id, data, user_agent, ip_address, expires_at, last_activity)
                 VALUES (?, ?, ?, ?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE
                    data = VALUES(data),
                    user_id = VALUES(user_id),
                    user_agent = COALESCE(VALUES(user_agent), user_agent),
                    ip_address = COALESCE(VALUES(ip_address), ip_address),
                    last_activity = NOW(),
                    expires_at = VALUES(expires_at)`,
                [sessionId, userId, data, userAgent, ipAddress, expiresAt]
            );

            callback(null);
        } catch (error) {
            logger.error('[SessionStore] Set session error', { error: error.message });
            callback(error);
        }
    }

    /**
     * Destroy session
     */
    async destroy(sessionId, callback) {
        try {
            // Log the session destruction
            const [[session]] = await pool.execute(
                `SELECT user_id, ip_address FROM ${this.tableName} WHERE session_id = ?`,
                [sessionId]
            );

            if (session) {
                await pool.execute(
                    `INSERT INTO tokes_session_logs
                     (user_id, session_id, event_type, ip_address, details)
                     VALUES (?, ?, 'logout', ?, 'Session destroyed')`,
                    [session.user_id, sessionId, session.ip_address]
                );
            }

            await pool.execute(
                `DELETE FROM ${this.tableName} WHERE session_id = ?`,
                [sessionId]
            );

            callback(null);
        } catch (error) {
            logger.error('[SessionStore] Destroy session error', { error: error.message });
            callback(error);
        }
    }

    /**
     * Touch session (update expiry without changing data)
     */
    async touch(sessionId, sessionData, callback) {
        if (sessionData.oneOff) return callback(null);
        // Written less than a minute ago (sessionActivityMiddleware): the row, and its expiry, are current enough.
        if (Date.now() - (sessionData.lastActivity || 0) < ACTIVITY_EVERY_MS) return callback(null);
        try {
            const maxAge = sessionData.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000;
            const expiresAt = new Date(Date.now() + maxAge);

            await pool.execute(
                `UPDATE ${this.tableName}
                 SET expires_at = ?, last_activity = NOW()
                 WHERE session_id = ?`,
                [expiresAt, sessionId]
            );

            callback(null);
        } catch (error) {
            logger.error('[SessionStore] Touch session error', { error: error.message });
            callback(error);
        }
    }

    /**
     * Get all sessions (for admin management)
     */
    async all(callback) {
        try {
            const [rows] = await pool.execute(
                `SELECT session_id, user_id, user_agent, ip_address, created_at, last_activity, expires_at
                 FROM ${this.tableName}
                 WHERE expires_at > NOW()
                 ORDER BY last_activity DESC`
            );
            callback(null, rows);
        } catch (error) {
            callback(error);
        }
    }

    /**
     * Get session count
     */
    async length(callback) {
        try {
            const [[{ count }]] = await pool.execute(
                `SELECT COUNT(*) as count FROM ${this.tableName} WHERE expires_at > NOW()`
            );
            callback(null, count);
        } catch (error) {
            callback(error);
        }
    }

    /**
     * Clear all sessions
     */
    async clear(callback) {
        try {
            await pool.execute(`DELETE FROM ${this.tableName}`);
            callback(null);
        } catch (error) {
            callback(error);
        }
    }

    /**
     * A person's signed-in browsers, last used first (core/sign-ins.js). user_id is the Kick account when a session is
     * signed in with both, so the Discord sign-in inside the session counts too.
     */
    async signInsOf(userId) {
        const [rows] = await pool.execute(
            `SELECT session_id, COALESCE(user_agent, JSON_VALUE(data, '$.userAgent')) AS user_agent, created_at, last_activity
               FROM ${this.tableName}
              WHERE expires_at > NOW() AND user_id IS NOT NULL
                AND (user_id = CAST(? AS UNSIGNED) OR JSON_VALUE(data, '$.passport.user.id') = ?)
              ORDER BY last_activity DESC`,
            [String(userId), String(userId)]
        );
        return rows;
    }

    /** Sign the given browsers of a person out. The ids come from signInsOf. */
    async endSignIns(userId, sessionIds, reason) {
        const marks = sessionIds.map(() => '?').join(', ');
        await pool.execute(
            `INSERT INTO tokes_session_logs (user_id, session_id, event_type, ip_address, details)
             SELECT CAST(? AS UNSIGNED), session_id, 'force_logout', ip_address, ? FROM ${this.tableName} WHERE session_id IN (${marks})`,
            [String(userId), reason, ...sessionIds]
        );
        const [result] = await pool.execute(`DELETE FROM ${this.tableName} WHERE session_id IN (${marks})`, sessionIds);
        return result.affectedRows;
    }

    /** Which of these sessions are still signed in: a Set of ids (dashboard/config/live-connections.js). */
    async stillSignedIn(sessionIds) {
        const [rows] = await pool.execute(
            `SELECT session_id FROM ${this.tableName}
              WHERE user_id IS NOT NULL AND expires_at > NOW() AND session_id IN (${sessionIds.map(() => '?').join(', ')})`, sessionIds);
        return new Set(rows.map((r) => r.session_id));
    }
}

// Create singleton store instance
let sessionStore = null;

/**
 * Get or create session store instance
 */
export function getSessionStore() {
    if (!sessionStore) {
        sessionStore = new MySQLSessionStore();
    }
    return sessionStore;
}

/**
 * Session configuration options
 */
export const sessionConfig = {
    secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    store: getSessionStore(),
    cookie: {
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days for regular users
        secure: process.env.NODE_ENV === 'production',
        httpOnly: true,
        sameSite: 'lax'
    },
    name: 'certifried.sid',
    rolling: true // Reset cookie expiry on each request
};

/**
 * Admin session timeout (30 minutes of inactivity)
 */
export const ADMIN_INACTIVITY_TIMEOUT = 30 * 60 * 1000; // 30 minutes

/**
 * Regular user inactivity timeout (24 hours)
 */
export const USER_INACTIVITY_TIMEOUT = 24 * 60 * 60 * 1000; // 24 hours

/** Lifetime of a session with no signed-in user (rolling). */
export const ANON_SESSION_MAX_AGE = 24 * 60 * 60 * 1000;

// (CUBOT is a phone brand; its browsers are people.)
const ROBOT_UA = /(?<!cu)bot\b|crawl|spider|slurp|uptime|monitor|python-(?:urllib|requests)|go-http-client|^curl\/|^wget\//i;
/**
 * A visit by something that never signs in and never sends a cookie back: an uptime check, a crawler, a link preview, a
 * script. Each one was stored as a session nobody could ever use again: about 10,000 rows a day, 9 in 10 of them all,
 * most from this server's own uptime checks. Its session lasts for the request and is not written.
 */
export function isOneOffVisit(req) {
    return !req.headers?.cookie && ROBOT_UA.test(String(req.headers?.['user-agent'] || ''));
}

/**
 * Create session middleware
 */
export function createSessionMiddleware() {
    return session(sessionConfig);
}

/**
 * Session activity tracking middleware
 * Stores IP and user agent, checks for inactivity timeouts
 */
export function sessionActivityMiddleware(req, res, next) {
    if (!req.session) {
        return next();
    }

    if (isOneOffVisit(req)) req.session.oneOff = true;
    if (req.session.passport?.user) trackResponse(req.sessionID, res);

    // Store request metadata in session
    req.session.ipAddress = req.ip || req.connection?.remoteAddress;
    req.session.userAgent = req.headers['user-agent'];

    const now = Date.now();
    const lastActivity = req.session.lastActivity || now;

    // Check for admin inactivity timeout
    if (req.session.tokesUser) {
        const isAdmin = req.session.tokesUser.role === 'admin' || req.session.tokesUser.role === 'owner';
        const timeout = isAdmin ? ADMIN_INACTIVITY_TIMEOUT : USER_INACTIVITY_TIMEOUT;

        if (now - lastActivity > timeout) {
            // Session has been inactive too long
            const userId = req.session.tokesUser.id;
            const reason = isAdmin ? 'Admin inactivity timeout (30 min)' : 'User inactivity timeout (24h)';

            // Log the timeout
            pool.execute(
                `INSERT INTO tokes_session_logs
                 (user_id, session_id, event_type, ip_address, details)
                 VALUES (?, ?, 'timeout', ?, ?)`,
                [userId, req.sessionID, req.session.ipAddress, reason]
            ).catch(err => logger.error('[Session] Failed to log timeout', { error: err.message }));

            // Destroy the session
            return req.session.destroy((err) => {
                if (err) {
                    logger.error('[Session] Failed to destroy timed-out session', { error: err.message });
                }
                // Back to /kick (the only page that signs in with this session) to log in again.
                return res.redirect('/kick?error=session_timeout');
            });
        }
    }

    // Signed-out sessions (CSRF token, CAH guest name, card signers) live one day, rolling, instead of seven
    // (audit 2026-11-22 L21): every cookie-less visit made one, and they were 99% of tokes_web_sessions.
    // Signing in regenerates the session, which gets the normal seven days.
    if (!req.session.passport?.user && !req.session.tokesUser && req.session.cookie) {
        req.session.cookie.maxAge = ANON_SESSION_MAX_AGE;
    }

    // Last activity, to the minute. Each change of it writes the whole session (35 to 90 KB for someone signed in, and the
    // replication log holds the row before and after), which every single request used to do.
    if (!req.session.lastActivity || now - req.session.lastActivity >= ACTIVITY_EVERY_MS) req.session.lastActivity = now;

    next();
}

/**
 * Log session creation/login
 */
export async function logSessionEvent(userId, sessionId, eventType, ipAddress, userAgent, details = null) {
    try {
        await pool.execute(
            `INSERT INTO tokes_session_logs
             (user_id, session_id, event_type, ip_address, user_agent, details)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [userId, sessionId, eventType, ipAddress, userAgent, details]
        );
    } catch (error) {
        logger.error('[Session] Failed to log session event', { error: error.message, eventType });
    }
}

export default session;
