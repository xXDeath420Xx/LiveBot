/**
 * Command Handler for CertiFriedUtility Bot
 * Processes incoming messages and routes to appropriate commands
 */

import logger from '../../utils/logger.js';
import pool from '../../utils/db.js';
import { getCommand, incrementCustomCommandUse } from './command-registry.js';
import { processTemplate } from './template-processor.js';
import { runAutoResponders } from './auto-responder.js';
import { checkFirstChatter } from './first-chatter.js';
import { tryEnterGiveaway, getActiveGiveaway, shouldTellGiveaway, refusalLine, giveaways as liveGiveaways } from './giveaway.js';
import { countMessage } from './chat-stats.js';
import { runKickAutomod } from './kick-automod.js';
import { trustedFor, gateFor } from '../../core/stream-bot/moderation/chat-hooks.js';
import { resolveChannel } from './defender/channel-tokens.js';
import { addedByStreamBot } from './chat-channels.js';
import { deleteMessage as kickDeleteMessage } from './defender/kick-moderation.js';
import { enforcer } from './defender/index.js';
import { levelOf as viewerOptOut } from '../../core/viewer-optouts.js';  // core/viewer-optouts.js: viewers who chose on /privacy/viewer
import { resolveDefenderCommand, meetsMinRole, resolvePermissionContext } from './defender/commands/index.js';
import { isGameSwitchedOff } from './game-switches.js';
import { isOwnBotSync, ownBotReply } from '../../core/stream-bot/channel-basics/bot-accounts.js';
import { EDIT_WORDS, runChatEdit, profileForChannelRow } from './command-edit.js';
import { isExpired, whenAllows, createCrowdGate, styleText } from './command-options.js';
import { renderCommandReply } from './command-reply.js';
import { lineupJoinOn } from './lineup-join.js';

// Wave H (#45): "fires after N viewers type it" counts, in memory.
const crowdGate = createCrowdGate();
const sbOf = async () => (await import('../../core/stream-bot/index.js')).getStreamBot();
/** Is the channel live? true / false, or null when it cannot be read (a live-only command then still answers). */
async function liveState(platform, channelId) {
    try { const i = await (await sbOf()).streamInfo.get({ profileId: null, platform, channelId: String(channelId) }); return i ? !!i.live : null; } catch { return null; }
}
/**
 * Wave H (#45) reply styles. reply(text, { replyTo }) is the channel's sender (own bot first, then the shared bot); a threaded
 * reply needs the viewer's message id. A whisper goes from the streamer's Twitch account (user:manage:whispers); when it cannot,
 * the answer is an @mention in chat instead, so the viewer always gets it.
 */
function styledReply(style, { reply, platform, channelId, userId, username, messageId }) {
    if (!style || style === 'plain' || typeof reply !== 'function') return reply;
    return async (text) => {
        if (style === 'reply' && messageId) return reply(text, { replyTo: String(messageId) });
        if (style === 'whisper' && platform === 'twitch' && /^\d{1,20}$/.test(String(userId))) {
            try {
                const sb = await sbOf();
                const [p] = await sb.store.profilesForChannel(platform, String(channelId));
                if (p?.profileId && sb.basics?.tools) { await sb.basics.tools.whisper(p.profileId, String(userId), String(text)); return undefined; }
            } catch (_) { /* fall back to a mention */ }
        }
        return reply(styleText('mention', text, username));
    };
}

// Cooldown tracking (in memory; a restart clears them, which only ever lets a command through early).
//   userCooldowns:    `${channelId}-${commandKey}-${userId}` -> last use  (each command's own cooldown)
//   anyUserCooldowns: `${channelId}-${userId}`               -> last use  (channel "Per-user cooldown")
//   globalCooldowns:  channelId                               -> last use  (channel "Global cooldown")
const userCooldowns = new Map();
const anyUserCooldowns = new Map();
const globalCooldowns = new Map();
const COOLDOWN_PRUNE_AT = 5000;
const COOLDOWN_KEEP_MS = 10 * 60 * 1000; // longer than any cooldown the pages allow (300 s per user)

/**
 * Get channel configuration from database
 */
async function getChannelConfig(platform, channelId) {
    try {
        const [rows] = await pool.execute(
            `SELECT * FROM tokes_channels
             WHERE platform = ? AND channel_id = ? AND is_enabled = 1`,
            [platform, channelId]
        );
        return rows[0] || null;
    } catch (error) {
        logger.error('[CommandHandler] Failed to get channel config', { error: error.message });
        return null;
    }
}

/** Seconds from a tokes_channels cooldown column (NULL / junk = 0, i.e. off). */
function cooldownSeconds(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Is this use blocked by a cooldown? Three apply, any one blocks:
 *   - the command's own cooldown, per user (command / channel override / custom command);
 *   - the channel's "Global cooldown": after anyone's command, no command runs in the channel for that long;
 *   - the channel's "Per-user cooldown": after a viewer's command, that viewer waits that long before any command.
 * The channel values come from the Kick/Twitch channel page (tokes_channels.cooldown_global / cooldown_user).
 * Mods and the broadcaster are never checked (see the caller).
 */
function isOnCooldown(channelId, commandKey, userId, commandCooldown, channelCooldowns = {}, now = Date.now()) {
    const cooldownMs = cooldownSeconds(commandCooldown) * 1000;
    if (cooldownMs && now - (userCooldowns.get(`${channelId}-${commandKey}-${userId}`) || 0) < cooldownMs) {
        return true;
    }

    const globalMs = cooldownSeconds(channelCooldowns.global) * 1000;
    if (globalMs && now - (globalCooldowns.get(String(channelId)) || 0) < globalMs) {
        return true;
    }

    const perUserMs = cooldownSeconds(channelCooldowns.user) * 1000;
    if (perUserMs && now - (anyUserCooldowns.get(`${channelId}-${userId}`) || 0) < perUserMs) {
        return true;
    }

    return false;
}

function pruneCooldowns(map, now) {
    if (map.size < COOLDOWN_PRUNE_AT) return;
    for (const [key, at] of map) {
        if (now - at > COOLDOWN_KEEP_MS) map.delete(key);
    }
}

/**
 * Set cooldowns after command execution
 */
function setCooldowns(channelId, commandKey, userId, now = Date.now()) {
    userCooldowns.set(`${channelId}-${commandKey}-${userId}`, now);
    anyUserCooldowns.set(`${channelId}-${userId}`, now);
    globalCooldowns.set(String(channelId), now);
    pruneCooldowns(userCooldowns, now);
    pruneCooldowns(anyUserCooldowns, now);
    pruneCooldowns(globalCooldowns, now);
}

/**
 * Get or create user profile
 */
async function getOrCreateProfile(platform, userId, displayName) {
    try {
        // Try to get existing profile
        let [rows] = await pool.execute(
            `SELECT * FROM tokes_profiles
             WHERE platform = ? AND platform_user_id = ?`,
            [platform, userId]
        );

        if (rows.length > 0) {
            // Update display name if changed
            if (rows[0].display_name !== displayName) {
                await pool.execute(
                    `UPDATE tokes_profiles SET display_name = ?, last_active = NOW()
                     WHERE id = ?`,
                    [displayName, rows[0].id]
                );
                rows[0].display_name = displayName;
            }
            return rows[0];
        }

        // Create new profile (marked as claimed since they're actively using the bot)
        const [result] = await pool.execute(
            `INSERT INTO tokes_profiles (platform, platform_user_id, display_name, is_claimed, last_active)
             VALUES (?, ?, ?, 1, NOW())`,
            [platform, userId, displayName]
        );

        return {
            id: result.insertId,
            platform,
            platform_user_id: userId,
            display_name: displayName,
            lifetime_tokes: 0,
            today_tokes: 0,
            current_streak: 0,
            best_streak: 0,
            xp: 0,
            level: 1,
            is_claimed: 1
        };

    } catch (error) {
        logger.error('[CommandHandler] Failed to get/create profile', { error: error.message });
        return null;
    }
}

/**
 * Get or create channel stats for user
 */
async function getOrCreateChannelStats(channelDbId, userId, displayName) {
    try {
        let [rows] = await pool.execute(
            `SELECT * FROM tokes_channel_stats
             WHERE channel_id = ? AND platform_user_id = ?`,
            [channelDbId, userId]
        );

        if (rows.length > 0) {
            return rows[0];
        }

        // Create new channel stats
        const [result] = await pool.execute(
            `INSERT INTO tokes_channel_stats (channel_id, platform_user_id, display_name, last_active)
             VALUES (?, ?, ?, NOW())`,
            [channelDbId, userId, displayName]
        );

        return {
            id: result.insertId,
            channel_id: channelDbId,
            platform_user_id: userId,
            display_name: displayName,
            tokes: 0,
            sessions_joined: 0,
            trivia_wins: 0
        };

    } catch (error) {
        logger.error('[CommandHandler] Failed to get/create channel stats', { error: error.message });
        return null;
    }
}

/**
 * Wave A loop guard: true when this chat line came from the streamer's own bot account and must not be acted on. A separate bot
 * account: every line (a reply loop with an auto-responder). The channel's OWN account linked as the bot (replies post as the
 * streamer): only the echoes of what CertiFried sent (core/stream-bot/channel-basics/self-echo.js), so the streamer's own
 * commands still work.
 */
export function ignoreOwnBotLine({ platform, channelId, userId, messageId = null, message = '', sourceMessageId = null, sourceChannelId = null } = {}) {
    return isOwnBotSync(platform, userId, { channelId: channelId != null ? String(channelId) : null, messageId: messageId || null, text: message ?? '',
        sourceMessageId: sourceMessageId || null, sourceChannelId: sourceChannelId != null ? String(sourceChannelId) : null });
}

/**
 * Process an incoming message
 */
export async function handleMessage(context) {
    const {
        platform,        // 'twitch' or 'kick'
        channelId,       // Platform channel ID
        channelName,     // Channel display name
        userId,          // Platform user ID
        username,        // User display name
        message,         // Raw message text
        messageId,       // Platform message id (Kick chat message UUID; Twitch tags.id): delete fallback, threaded replies
        sourceMessageId = null,  // Twitch shared chat: the source line's id (tags source-id) and channel (source-room-id)
        sourceChannelId = null,
        isBroadcaster,   // Is user the channel owner
        isMod,           // Is user a moderator
        isVip = false,         // Is user a VIP (Twitch badge / Kick badge; giveaway rules and filter exemptions)
        isSubscriber = false,  // Is user a subscriber (founders included)
        reply: sharedReply     // Function to send reply: (text) => void (CertiFried's shared bot account)
    } = context;

    // Wave A: the streamer's own bot account (core/stream-bot/channel-basics/bot-accounts.js). Its own lines come back through
    // the shared bot's chat connection: never act on them (a reply loop with an auto-responder); when it is the channel's own
    // account, only the echoes of CertiFried's sends (ignoreOwnBotLine). Replies go out as the own bot when one is linked and
    // working, otherwise as the shared bot, as before.
    if (ignoreOwnBotLine({ platform, channelId, userId, messageId, message, sourceMessageId, sourceChannelId })) return;
    const reply = typeof sharedReply === 'function' && (platform === 'twitch' || platform === 'kick')
        ? ownBotReply(platform, channelId, sharedReply) : sharedReply;

    // Kick Defender: ban-on-event. Runs BEFORE channel-config / prefix checks so
    // banlisted users are handled even when they aren't issuing a command and even
    // in channels with no games config. No-ops for non-kick / non-enrolled channels.
    try {
        const result = await enforcer.check({ platform, channelId, userId, username, messageId, content: message, isMod, isBroadcaster, reply });
        if (result.acted) return; // user was banned / message deleted; stop processing
    } catch (err) {
        // Never let defender errors break normal chat handling.
        logger.error('[KBD] enforcer.check failed', { error: err.message });
    }

    // Get channel config
    const channel = await getChannelConfig(platform, channelId);
    if (!channel) {
        return; // Channel not registered or disabled
    }

    // Parse the channel's feature flags ONCE — every opt-in chat feature below
    // gates on this. Absent/unparseable = all extras off (everything is opt-in).
    let channelFeats = null;
    try {
        const featsRaw = channel.features_enabled;
        channelFeats = featsRaw ? (typeof featsRaw === 'string' ? JSON.parse(featsRaw) : featsRaw) : null;
    } catch (_) { /* malformed JSON = features off */ }

    // Engagement analytics: OPT-IN (features_enabled.analytics === true).
    // In-memory daily message counter, flushed every 60s. Off by default.
    if (channelFeats?.analytics === true) {
        countMessage(channel.id);
    }

    // Content automod (Kick): caps/links/symbols/length filters from the
    // channel's features_enabled.automod settings. Runs on EVERY message (incl.
    // commands) so a spammy command line is also caught. Deletes via the owner's
    // token. No-op unless the channel has automod rules enabled.
    if (platform === 'kick') {
        const actioned = await runKickAutomod({
            channelPk: channel.id, channelId, userId, messageId, message, username, isMod, isBroadcaster, isVip, isSubscriber, channelName, reply,
            deleteMessage: async (msgId) => {
                const ch = await resolveChannel(channelId);
                if (ch?.token) await kickDeleteMessage(msgId, ch.token);
            }
        });
        if (actioned) return; // message removed; stop processing
    }

    // core/viewer-optouts.js: a viewer who opted out of everything on /privacy/viewer. The moderation above has run; nothing
    // below keeps anything about them (welcome rows, giveaway entries, Tokes profiles and game stats), so the bot ignores them.
    if (viewerOptOut(platform, userId) === 'all') return;

    // First-time chatter welcome: configurable via features_enabled.welcome_message.
    // Fires once per user per channel (backed by tokes_channel_stats), runs for
    // commands too — a first message that's "!lit" still gets the greeting.
    try {
        const welcome = channelFeats?.welcome_message;
        if (welcome && typeof reply === 'function' && !isBroadcaster) {
            if (await checkFirstChatter(channel.id, userId, username)) {
                reply(processTemplate(String(welcome).slice(0, 500), { username, channel_name: channelName }));
            }
        }
    } catch (err) {
        logger.warn('[Welcome] first-chatter check failed', { error: err.message });
    }

    const prefix = channel.command_prefix || '!';

    // Wave G giveaway modes (services/certifried-bot/giveaway.js): who chatted (in memory, for the chatters mode and !winner), the
    // drawn winner claiming by saying anything, and the number mode's guesses. Runs for every line, commands too; never breaks chat.
    try {
        const roles = { broadcaster: !!isBroadcaster, mod: !!isMod, vip: !!isVip, sub: !!isSubscriber };
        liveGiveaways.noteChat(channel.id, userId, username, roles);
        const line = await liveGiveaways.onMessage(channel.id, userId, username, message, roles);
        if (line && typeof reply === 'function') reply(line);
    } catch (_) { /* giveaways must never break chat */ }

    // Wave B (core/stream-bot/moderation): the participation gate holds back commands from accounts that are too new or have too
    // little watch time here (the streamer's Studio Web Moderation page). Moderators, the broadcaster and the exempt groups pass.
    if (message.startsWith(prefix) && !isBroadcaster && !isMod) {
        const roles = [isVip ? 'vip' : null, isSubscriber ? 'subscriber' : null].filter(Boolean);
        const g = await gateFor({ platform, channelId, userId, login: username, roles });
        if (g?.blocked) return;
    }

    // Check if message starts with prefix
    if (!message.startsWith(prefix)) {
        // Not a command — give keyword auto-responders a chance to reply.
        await runAutoResponders(
            { channelPk: channel.id, channelName, username, message, reply },
            processTemplate
        );
        return;
    }

    // Parse command and args
    const withoutPrefix = message.slice(prefix.length);
    const parts = withoutPrefix.split(/\s+/);
    const commandName = parts[0].toLowerCase();
    const args = parts.slice(1);

    // Defender commands: self-contained in-memory dispatch with manager/admin
    // tiers, BEFORE the DB-backed registry. Returns when handled.
    // Kick only (owner decision 2026-12-09): they are Kick Defender's commands, and on Twitch !ping, !join, !kbd-info and
    // !check-ban answered every viewer ahead of the channel's "Chat commands" switch. On Twitch the line goes on below.
    // The same on a Kick channel the stream bot added, until its owner switches Kick Defender on.
    const defCmd = platform === 'kick' && !addedByStreamBot(channel) ? resolveDefenderCommand(commandName) : null;
    // The stream bot's line-up answers !join in this channel (its "Games: !join" automation is on): Defender's !join (an
    // "enroll your channel" line) stays quiet, so the viewer gets one reply, the line-up's (lineup-join.js, cached 30 s).
    // Only for the literal !join: the line-up automation matches "!join", so with another prefix (?join) Defender still answers.
    if (defCmd && commandName === 'join' && prefix === '!' && await lineupJoinOn(platform, channelId)) return;
    if (defCmd) {
        const permCtx = await resolvePermissionContext({ platform, userId, isBroadcaster });
        if (!meetsMinRole(defCmd.minRole, permCtx)) {
            return; // silently ignore unauthorized defender command
        }
        const defCtx = { platform, channelId, channelName, userId, username, args, message, reply, isBroadcaster, isMod, permCtx };
        try {
            await defCmd.handler(defCtx);
        } catch (err) {
            logger.error('[KBD] defender command failed', { command: commandName, error: err.message });
        }
        return; // handled; do not fall through to games/custom commands
    }

    // Wave H (#44): !addcmd, !editcmd, !delcmd and !cmd on|off, through the same store as Studio Web (command-edit.js). Silent
    // unless the streamer switched chat editing on (features_enabled.chat_cmd_edit); then moderators (or only the broadcaster).
    if (EDIT_WORDS.includes(commandName)) {
        try {
            const line = await runChatEdit(commandName, args, { db: pool, channelRowId: channel.id, features: channelFeats, platform, userId, username,
                isBroadcaster: !!isBroadcaster, isMod: !!isMod, profileId: await profileForChannelRow(pool, channel.id) });
            if (line !== null) {
                if (line && typeof reply === 'function') reply(line);
                return;
            }
        } catch (err) {
            logger.warn('[CommandHandler] chat command edit failed', { error: err.message });
            return;
        }
    }

    // Get command from registry (handles global config, channel overrides, and custom commands)
    // Giveaway entry: if the typed command matches the channel's active
    // giveaway keyword, record the entry. Reply only on FIRST entry (no spam).
    // Runs regardless of the commands master switch — starting a giveaway IS
    // the opt-in.
    try {
        const entered = await tryEnterGiveaway(channel.id, commandName, userId, username,
            { broadcaster: !!isBroadcaster, mod: !!isMod, vip: !!isVip, sub: !!isSubscriber });
        if (entered) {
            if (typeof reply === 'function') {
                if (entered === 'entered') reply(`@${username} you're entered! 🎉`);
                // Refused entries (Studio Web giveaway rules) are answered once per viewer per giveaway.
                else {
                    const g = await getActiveGiveaway(channel.id);
                    const line = refusalLine(entered, g?.rules, username);
                    if (line && shouldTellGiveaway(g?.id, userId, entered)) reply(line);
                }
            }
            return;
        }
    } catch (_) { /* giveaways must never break chat */ }

    // Chat commands master switch: OPT-IN (features_enabled.commands === true).
    // Most channels run us for protection, not games — built-in and custom
    // commands stay silent until the owner flips this on. Defender/protection
    // commands (dispatched above) are NOT gated: they're the core product.
    if (channelFeats?.commands !== true) {
        return;
    }

    const command = await getCommand(channel.id, commandName, { feats: channelFeats });
    if (!command) {
        return; // Command not found or disabled
    }

    // Game switches on the channel pages (Tokes, Daily spark, Smoke sessions, Strains, Trivia; all off until switched on):
    // getCommand already skips an off game's names, this is the backstop. A game that is off keeps all of its commands silent. Custom commands never belong to a game.
    if (!command.isCustom && isGameSwitchedOff(channelFeats, command.key)) {
        return;
    }

    // Check permission requirements
    if (command.broadcasterOnly && !isBroadcaster) {
        return; // Broadcaster only command
    }
    // Wave B trusted viewers: a non-moderator the streamer trusts with this command (title, game) counts as a moderator for it.
    const trusted = !isBroadcaster && !isMod && ['title', 'game'].includes(command.key) && args.length
        ? await trustedFor({ platform, channelId, userId, login: username, command: command.key }) : false;
    if (command.modOnly && !isBroadcaster && !isMod && !trusted) {
        return; // Mod only command
    }

    // Wave H (#45) options: an end date, live-only / offline-only, and "fires after N viewers type it".
    const opts = command.options || null;
    if (opts) {
        if (isExpired(opts)) return;
        if (opts.when && opts.when !== 'any' && !whenAllows(opts, await liveState(platform, channelId))) return;
        if (opts.crowd?.count && !crowdGate.hit(`${channel.id}:${command.key}`, userId, opts.crowd)) return;
    }

    // Check cooldowns (bypass for mods/broadcasters)
    if (!isBroadcaster && !isMod) {
        if (isOnCooldown(channel.id, command.key, userId, command.cooldown,
            { global: channel.cooldown_global, user: channel.cooldown_user })) {
            return; // Silently ignore cooldown
        }
    }

    // Get/create user profile and channel stats
    const profile = await getOrCreateProfile(platform, userId, username);
    const channelStats = await getOrCreateChannelStats(channel.id, userId, username);

    if (!profile || !channelStats) {
        return;
    }

    // Build command context
    const cmdContext = {
        platform,
        channel,
        channelId,
        channelName,
        userId,
        username,
        profile,
        channelStats,
        args,
        rawMessage: message,
        isBroadcaster,
        isMod: isMod || trusted,
        reply: styledReply(opts?.reply, { reply, platform, channelId, userId, username, messageId }),
        commandName,
        commandConfig: command
    };

    try {
        if (command.isCustom) {
            // Handle custom command - just process template and reply
            // Wave H (#46): variable pack 2 ({{math:…}}, {{chatter}}, {{command:name}} …) around the classic {{variables}}.
            const response = await renderCommandReply(command.response, cmdContext);
            await cmdContext.reply(response);

            // Increment use count
            await incrementCustomCommandUse(command.customId);
        } else if (command.handler) {
            // Execute built-in command handler
            await command.handler(cmdContext);
        }

        // Set cooldowns after successful command
        if (!isBroadcaster && !isMod) {
            setCooldowns(channel.id, command.key, userId);
        }

        // Log command usage
        await pool.execute(
            `INSERT INTO tokes_activity_log (channel_id, platform, event_type, actor, details)
             VALUES (?, ?, 'command', ?, ?)`,
            [channel.id, platform, username, `!${commandName} ${args.join(' ')}`.trim()]
        );

    } catch (error) {
        logger.error('[CommandHandler] Command execution failed', {
            command: commandName,
            error: error.message
        });
    }
}

export { getOrCreateProfile, getOrCreateChannelStats };
// For tests (tests/kick/command-cooldowns.test.js).
export { isOnCooldown as _isOnCooldown, setCooldowns as _setCooldowns };
