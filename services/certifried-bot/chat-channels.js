/*
 * CertiFried's chat bot channel list (tokes_channels): the one place a streamer's own channel is added to it.
 *
 *   ensureChatChannel(db, { platform, ownerId, connectionId, channelId, channelName, defenderEnabled = 0, featuresEnabled = null })
 *       → { id, created, enabled }
 *     Keyed on (platform, channel_id). An existing row gets owner_id, connection_id and channel_name refreshed (ownerId or
 *     connectionId null: only the name); is_enabled, defender_enabled and features_enabled are never changed there, so a channel
 *     the streamer switched off stays off and her settings stay hers. A new row: is_enabled = 1, command_prefix '!', the given
 *     defender flag and features_enabled (JSON, or NULL). Throws on a database error (the callers below swallow it).
 *     Used by Kick sign-in (dashboard/routes/auth-tokes-bot.js ensureKickChannel) and ensureTwitchChatChannel.
 *
 *   ensureTwitchChatChannel({ twitchUserId, login, displayName }, { db, bot, log }) → { ok, id?, created?, joinRequested?, error? }
 *     Owner decision 2026-12-09: a Twitch channel connected to the stream bot (dashboard/routes/auth-twitch-streambot.js) gets
 *     the chat bot, so ready-made commands (!uptime, !redeems …) can be switched on for it. Nothing answers by itself: ready-made
 *     commands wait for the channel's "Chat commands" switch and their own switch (command-handler.js, command-registry.js
 *     builtinOn), Kick Defender's chat commands are Kick only, and a new row starts with features_enabled
 *     {"emote_filter": false} so the Twitch emote-only filter (automod.js twitchDecision) stays off until she turns it on.
 *     The chat bot user and connection (tokes_users / tokes_platform_connections) are found by the Twitch id; when there are
 *     none they are made without a token (access_token '', the column is NOT NULL): the stream bot grant's token is never
 *     copied here, and core/twitch-token-validator.js leaves such rows out. An existing row with no sign-in for that id keeps its
 *     owner (only its name is refreshed). A row made here that was switched off (pauseProvisionedChatChannel: the channel was
 *     unlinked, the only thing that switches these rows off) is switched back on, with its commands as they were; any other
 *     switched-off row stays off, unless the caller passes reEnable: true because the channel was on this profile's list of
 *     unlinked channels (core/stream-bot/unlinked-chat-channels.js; the row's connection may have gained a token since). Then the running chat bot (globalThis.certiFriedBot; `bot` in tests) is asked to join, best effort and
 *     not awaited: that only works when this code runs in the bot process. The dashboard is a separate process with no chat bot,
 *     so the bot's own 60-second sync of tokes_channels (TwitchBot.syncChannels) makes the join (and the leave below) take
 *     effect from any process. Never throws: errors are logged and { ok: false } returned.
 *
 *   Kick has one sign-in for both (dashboard/routes/auth-tokes-bot.js): started on Stream bot > Connections it makes the row with
 *     NEW_KICK_FEATURES, chat commands and Kick Defender off. addedByStreamBot(row): such a row while Kick Defender is off, so
 *     nothing but the stream bot uses it.
 *
 *   pauseProvisionedChatChannel(db, { platform, channelId }, { bot, log }) → { paused }
 *     When the channel is unlinked from the stream bot (dashboard/routes/stream-bot.js): a row the stream bot made is switched off
 *     (is_enabled = 0) and the bot leaves; the row, its commands, switches and stats, and its user and connection stay,
 *     so linking the channel again brings them back. A row on another sign-in with a token is not touched.
 *   resumeChatChannel(db, { platform, channelId })   linked again: back on (Kick; for Twitch see reEnable above)
 *
 *   removeProvisionedChatChannel(db, { platform, channelId }, { bot, log }) → { deleted }
 *     The delete, for the stream bot /privacy delete (core/stream-bot/privacy.js) only; only the rows the stream bot made, never
 *     another sign-in with a token. See its comment.
 *
 * Tested in tests/twitch-chat-channel.test.js, tests/twitch-chat-channel-privacy.test.js (throwaway MariaDB),
 * tests/twitch-chat-channel-source.test.js and tests/kick-sign-in.test.js.
 */
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';

const LOG = '[ChatChannels]';
/** features_enabled for a channel the stream bot adds: the emote-only filter off (it defaults to on when the key is absent). */
export const NEW_TWITCH_FEATURES = Object.freeze({ emote_filter: false });
/** Who made the row; everything in features_enabled is off until switched on. */
export const NEW_KICK_FEATURES = Object.freeze({ added_by: 'stream_bot' });

export function addedByStreamBot(row) {
    if (row?.platform !== 'kick' || Number(row.defender_enabled) === 1) return false;
    let f = row.features_enabled;
    try { if (typeof f === 'string') f = JSON.parse(f); } catch { return false; }
    return f?.added_by === NEW_KICK_FEATURES.added_by;
}

export async function ensureChatChannel(db, { platform, ownerId, connectionId, channelId, channelName, defenderEnabled = 0, featuresEnabled = null }) {
    const [[existing]] = await db.execute(
        'SELECT id, is_enabled FROM tokes_channels WHERE platform = ? AND channel_id = ? LIMIT 1',
        [platform, channelId]
    );
    if (existing) {
        if (ownerId != null && connectionId != null) {
            await db.execute(
                'UPDATE tokes_channels SET owner_id = ?, connection_id = ?, channel_name = ? WHERE id = ?',
                [ownerId, connectionId, channelName, existing.id]
            );
        } else {
            await db.execute('UPDATE tokes_channels SET channel_name = ? WHERE id = ?', [channelName, existing.id]);
        }
        return { id: Number(existing.id), created: false, enabled: Number(existing.is_enabled) === 1 };
    }
    const [r] = await db.execute(
        `INSERT INTO tokes_channels
            (owner_id, connection_id, platform, channel_id, channel_name, is_enabled, defender_enabled, command_prefix, features_enabled)
         VALUES (?, ?, ?, ?, ?, 1, ?, '!', ?)`,
        [ownerId, connectionId, platform, channelId, channelName, defenderEnabled ? 1 : 0, featuresEnabled == null ? null : JSON.stringify(featuresEnabled)]
    );
    return { id: Number(r.insertId), created: true, enabled: true };
}

/** A chat bot user + Twitch connection with no token, in one transaction when the pool gives connections. */
async function createTokenlessTwitchUser(db, twitchUserId, name) {
    const c = typeof db.getConnection === 'function' ? await db.getConnection() : null;
    const q = c || db;
    try {
        if (c) await c.beginTransaction();
        // No e-mail stored (privacy 2026-11-22), as for every chat bot user.
        const [u] = await q.execute('INSERT INTO tokes_users (primary_name) VALUES (?)', [name]);
        const [pc] = await q.execute(
            "INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token) VALUES (?, 'twitch', ?, ?, '')",
            [u.insertId, twitchUserId, name]
        );
        if (c) await c.commit();
        return { ownerId: Number(u.insertId), connectionId: Number(pc.insertId) };
    } catch (err) {
        if (c) await c.rollback().catch(() => {});
        throw err;
    } finally {
        c?.release?.();
    }
}

export async function ensureTwitchChatChannel(arg = {}, opts = {}) {
    let log = logger;
    try {
        // Destructured in here so null or junk arguments are a { ok: false } like any other failure, never a throw.
        const { twitchUserId, login, displayName } = arg || {};
        const { db = realPool, bot, reEnable = false } = opts || {};
        if (opts?.log) log = opts.log;
        const channelId = String(twitchUserId ?? '');
        const channelName = String(login || '').trim().toLowerCase();
        if (!/^\d{1,20}$/.test(channelId) || !/^[a-z0-9_]{1,25}$/.test(channelName)) return { ok: false, error: 'not a Twitch channel' };
        const name = String(displayName || login).slice(0, 100);

        const [[conn]] = await db.execute(
            "SELECT id, user_id, access_token = '' AS tokenless FROM tokes_platform_connections WHERE platform = 'twitch' AND platform_id = ? LIMIT 1",
            [channelId]
        );
        let owner = conn ? { ownerId: Number(conn.user_id), connectionId: Number(conn.id) } : null;
        if (!owner) {
            const [[row]] = await db.execute("SELECT id FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ? LIMIT 1", [channelId]);
            if (!row) owner = await createTokenlessTwitchUser(db, channelId, name);
        }
        const r = await ensureChatChannel(db, {
            platform: 'twitch', ownerId: owner?.ownerId ?? null, connectionId: owner?.connectionId ?? null,
            channelId, channelName, defenderEnabled: 0, featuresEnabled: NEW_TWITCH_FEATURES,
        });
        if (r.created) log.info?.(`${LOG} Twitch channel added to the chat bot (commands off until switched on)`, { channelRow: r.id });
        // Linked again after an unlink: the row comes back on, commands as they were. Either it is still the tokenless row made
        // here (its connection is conn), or the caller says the channel was on this profile's list of unlinked channels
        // (reEnable: the row was switched off by that unlink, even if its connection has since gained a token). Never otherwise.
        let reEnabled = false;
        if (!r.created && !r.enabled) {
            let u = null;
            if (conn && Number(conn.tokenless) === 1) [u] = await db.execute('UPDATE tokes_channels SET is_enabled = 1 WHERE id = ? AND connection_id = ?', [r.id, conn.id]);
            else if (reEnable === true) [u] = await db.execute('UPDATE tokes_channels SET is_enabled = 1 WHERE id = ? AND is_enabled = 0', [r.id]);
            reEnabled = Number(u?.affectedRows || 0) === 1;
            if (reEnabled) { r.enabled = true; log.info?.(`${LOG} Twitch channel back on the chat bot after a new link`, { channelRow: r.id }); }
        }

        let joinRequested = false;
        const b = bot === undefined ? globalThis.certiFriedBot : bot;
        if (r.enabled && typeof b?.joinChannel === 'function') {
            try {
                Promise.resolve(b.joinChannel('twitch', channelName))
                    .catch((err) => log.warn?.(`${LOG} chat bot join failed (it joins on its next start)`, { error: err?.message }));
                joinRequested = true;
            } catch (err) {
                log.warn?.(`${LOG} chat bot join failed (it joins on its next start)`, { error: err?.message });
            }
        }
        return { ok: true, id: r.id, created: r.created, reEnabled, joinRequested };
    } catch (err) {
        log.error?.(`${LOG} ensureTwitchChatChannel failed (non-fatal)`, { error: err?.message });
        return { ok: false, error: err?.message || 'failed' };
    }
}

/** The bot leaves a channel: not awaited, never throws. */
function leave(bot, platform, name, log) {
    const b = bot === undefined ? globalThis.certiFriedBot : bot;
    if (typeof b?.leaveChannel !== 'function') return false;
    try {
        Promise.resolve(b.leaveChannel(String(platform), String(name)))
            .catch((err) => log.warn?.(`${LOG} chat bot leave failed`, { error: err?.message }));
        return true;
    } catch (err) {
        log.warn?.(`${LOG} chat bot leave failed`, { error: err?.message });
        return false;
    }
}

/**
 * The row the stream bot made for this very channel, or null: its connection is the tokenless one, or it came from the Kick
 * sign-in on Connections (addedByStreamBot).
 */
async function provisionedRow(db, { platform, channelId }) {
    const [rows] = await db.query(`SELECT c.id, c.platform, c.channel_name, c.defender_enabled, c.features_enabled, pc.id AS conn_id, pc.user_id, pc.access_token = '' AS tokenless
        FROM tokes_channels c JOIN tokes_platform_connections pc ON pc.id = c.connection_id
        WHERE c.platform = ? AND c.channel_id = ? AND pc.platform = c.platform AND pc.platform_id = c.channel_id`,
    [String(platform), String(channelId)]);
    const row = rows?.[0];
    return row && (Number(row.tokenless) === 1 || addedByStreamBot(row)) ? row : null;
}

/**
 * Unlinked from the stream bot: switch the row made for this channel off and leave its chat. The row and everything under it
 * (commands, switches, stats), the connection and the user stay, so ensureTwitchChatChannel (Twitch) or resumeChatChannel (Kick)
 * switches it back on when the channel is linked again. Throws on a database error.
 *
 *   pauseProvisionedChatChannel(db, { platform, channelId }, { bot, log }) → { paused }
 */
export async function pauseProvisionedChatChannel(db, { platform, channelId }, { bot, log = logger } = {}) {
    const row = await provisionedRow(db, { platform, channelId });
    if (!row) return { paused: false };
    await db.query('UPDATE tokes_channels SET is_enabled = 0 WHERE id = ?', [row.id]);
    log.info?.(`${LOG} chat bot channel switched off (unlinked from the stream bot; commands kept)`, { channelRow: Number(row.id) });
    leave(bot, platform, row.channel_name, log);
    return { paused: true };
}

/** Linked again after an unlink that switched its row off (it was on the profile's list of unlinked channels). */
export async function resumeChatChannel(db, { platform, channelId }) {
    await db.query('UPDATE tokes_channels SET is_enabled = 1 WHERE platform = ? AND channel_id = ? AND is_enabled = 0', [String(platform), String(channelId)]);
}

/**
 * Delete the row the stream bot made for a channel (provisionedRow), for the stream bot /privacy delete (the profile is going).
 * The connection goes when no other channel row uses it, the user when no connection and no channel of theirs is left. A row on
 * another sign-in with a token (the streamer's own chat bot sign-in, a channel with Kick Defender on) is never touched, and
 * neither are its connection or user. The chat bot leaves the channel (not awaited). Uses db.query only.
 *
 *   removeProvisionedChatChannel(db, { platform, channelId }, { bot, log }) → { deleted: { table: n } }   throws on a database error
 */
export async function removeProvisionedChatChannel(db, { platform, channelId }, { bot, log = logger } = {}) {
    const deleted = {};
    const count = (t, r) => { const k = Number(r?.affectedRows || 0); if (k) deleted[t] = (deleted[t] || 0) + k; };
    const row = await provisionedRow(db, { platform, channelId });
    if (!row) return { deleted };
    count('tokes_channels', (await db.query('DELETE FROM tokes_channels WHERE id = ?', [row.id]))[0]);
    const [[used]] = await db.query('SELECT COUNT(*) AS n FROM tokes_channels WHERE connection_id = ? OR bot_connection_id = ?', [row.conn_id, row.conn_id]);
    if (!Number(used?.n)) count('tokes_platform_connections', (await db.query(`DELETE FROM tokes_platform_connections WHERE id = ?${Number(row.tokenless) === 1 ? " AND access_token = ''" : ''}`, [row.conn_id]))[0]);
    const [[left]] = await db.query(`SELECT (SELECT COUNT(*) FROM tokes_platform_connections WHERE user_id = ?)
        + (SELECT COUNT(*) FROM tokes_channels WHERE owner_id = ?) AS n`, [row.user_id, row.user_id]);
    if (!Number(left?.n)) count('tokes_users', (await db.query("DELETE FROM tokes_users WHERE id = ? AND role = 'user'", [row.user_id]))[0]);
    log.info?.(`${LOG} chat bot channel the stream bot added was removed`, { channelRow: Number(row.id) });
    leave(bot, platform, row.channel_name, log);
    return { deleted };
}

export default { ensureChatChannel, ensureTwitchChatChannel, addedByStreamBot, pauseProvisionedChatChannel, resumeChatChannel, removeProvisionedChatChannel, NEW_TWITCH_FEATURES, NEW_KICK_FEATURES };
