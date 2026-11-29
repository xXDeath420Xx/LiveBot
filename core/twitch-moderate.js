/*
 * EventSub channel.moderate v2 (Wave B, 2026-11-23): one notification for every moderator action in a channel. Subscribed by
 * core/twitch-eventsub-manager.js for broadcasters whose grant (the Stream bot grant or the server analytics grant, scope plan
 * 2026-11-23) holds every scope Twitch requires:
 *   moderator:read:blocked_terms, :chat_settings, :unban_requests, :banned_users, :chat_messages, :warnings (or their manage
 *   forms), moderator:read:moderators, moderator:read:vips   (MODERATE_V2_SCOPES)
 *
 *   moderateAction(e) → { action, broadcasterId, moderator: { id, login, name }, target: { id, login, name } | null,
 *                         seconds, reason, detail, sharedFrom }   pure; the action's own object is found by its name
 *   modActionRow(a)   → the twitch_mod_actions row (source 'moderate') or null for actions already recorded by their own
 *                       subscriptions (channel.ban, channel.unban, channel.chat.clear*), so Moderator activity on Twitch
 *                       Analytics never counts one action twice
 *   handleModerate(event, { db })   the EventSub handler: writes that row. The stream bot gets the same notification through
 *                       onTwitch and keeps it in the moderation log (core/stream-bot/moderation, event 'mod.action').
 * Tested in tests/wave-b-moderate.test.js.
 */
export const MODERATE_V2_SCOPES = Object.freeze([
    'moderator:read:blocked_terms', 'moderator:read:chat_settings', 'moderator:read:unban_requests', 'moderator:read:banned_users',
    'moderator:read:chat_messages', 'moderator:read:warnings', 'moderator:read:moderators', 'moderator:read:vips',
]);

const str = (v, n = 100) => (v == null || v === '' ? null : String(v).slice(0, n));
const FIELD = Object.freeze({
    add_blocked_term: 'automod_terms', add_permitted_term: 'automod_terms', remove_blocked_term: 'automod_terms', remove_permitted_term: 'automod_terms',
    approve_unban_request: 'unban_request', deny_unban_request: 'unban_request',
});
/** Actions their own subscriptions already record in twitch_mod_actions. */
export const ALREADY_RECORDED = Object.freeze(new Set(['ban', 'timeout', 'unban', 'untimeout', 'clear']));

export function moderateAction(e = {}) {
    const action = str(e.action, 48);
    if (!action || !e.broadcaster_user_id) return null;
    const p = e[FIELD[action] || action] || {};
    const target = p.user_id ? { id: String(p.user_id), login: str(p.user_login, 64), name: str(p.user_name || p.user_login, 80) } : null;
    let seconds = null;
    if (p.expires_at) seconds = Math.max(1, Math.round((Date.parse(p.expires_at) - Date.now()) / 1000));
    else if (p.wait_time_seconds != null) seconds = Number(p.wait_time_seconds);
    else if (p.follow_duration_minutes != null) seconds = Number(p.follow_duration_minutes) * 60;
    const detail = {};
    if (p.message_body) detail.message = str(p.message_body, 500);
    if (p.message_id) detail.messageId = str(p.message_id, 64);
    if (Array.isArray(p.terms)) detail.terms = p.terms.slice(0, 20).map((t) => str(t, 100));
    if (p.is_approved != null) detail.approved = !!p.is_approved;
    if (p.moderator_message) detail.note = str(p.moderator_message, 500);
    if (p.viewer_count != null) detail.viewers = Number(p.viewer_count);
    return {
        action, broadcasterId: String(e.broadcaster_user_id),
        moderator: { id: str(e.moderator_user_id, 64), login: str(e.moderator_user_login, 64), name: str(e.moderator_user_name || e.moderator_user_login, 80) },
        target, seconds: Number.isFinite(seconds) ? seconds : null, reason: str(p.reason, 500), detail,
        sharedFrom: e.source_broadcaster_user_id && String(e.source_broadcaster_user_id) !== String(e.broadcaster_user_id) ? String(e.source_broadcaster_user_id) : null,
    };
}

export function modActionRow(a) {
    if (!a || ALREADY_RECORDED.has(a.action)) return null;
    return [a.broadcasterId, a.action, a.moderator.id, a.moderator.login, a.target?.id || null, a.target?.login || null,
        a.seconds, a.reason, a.sharedFrom, Object.keys(a.detail).length ? JSON.stringify(a.detail).slice(0, 4000) : null];
}

export async function handleModerate(event, { db = null } = {}) {
    const a = moderateAction(event);
    const row = modActionRow(a);
    if (!row) return a ? 'moderate_already_recorded' : 'moderate_ignored';
    const pool = db || (await import('../utils/db.js')).default;
    try {
        await pool.execute(
            `INSERT INTO twitch_mod_actions
             (broadcaster_id, source, action, moderator_user_id, moderator_user_login, target_user_id, target_user_login,
              duration_seconds, reason, source_broadcaster_id, detail_json, occurred_at)
             VALUES (?, 'moderate', ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`, row);
    } catch (err) {
        try { (await import('../utils/logger.js')).default.warn(`[TwitchModerate] insert failed: ${err.message}`); } catch { /* ignore */ }
    }
    return 'moderate_ingested';
}

export default { MODERATE_V2_SCOPES, moderateAction, modActionRow, handleModerate, ALREADY_RECORDED };
