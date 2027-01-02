import { EmbedBuilder, ChannelType, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';

/**
 * Feature detection definitions.
 * Each entry maps a feature name to a query that checks if it's enabled for a guild.
 * The query should return at least one row if the feature is active.
 *
 * `hint` says how to set it up: `slash` is a real slash command path (picked from the / menu), `page` a dashboard
 * page (its title in core/manage-nav.js) where there is no setup command. tests/orientation-commands.test.js checks
 * that every command the guide names exists, as slash or as text, in the form it is named (H-717).
 *
 * `group` picks the "to set up" list a feature is shown in: 'safety' (protection and logs) or 'more'. Within a
 * group the order is the order below. The first ones in each group are the steps of the dashboard's setup
 * checklist (core/setup-checklist.js RECOMMENDED: what new servers set up first, 2026-11-20 data), in its order.
 * Refreshed 2026-11-20: raid detection, self-bot detection, the join gate, verification, free games, Critters
 * and counting added; the list is split in two so neither field reaches Discord's 1,024-character limit.
 */
export const FEATURE_CHECKS = [
    // ── safety and logs ──
    {
        name: 'Logging / Audit Trail',
        emoji: '📝',
        group: 'safety',
        query: 'SELECT guild_id FROM logging_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/manage logs-setup apply' }
    },
    {
        name: 'Raid Detection',
        emoji: '🚧',
        group: 'safety',
        query: 'SELECT guild_id FROM raid_detection_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/protection raid enable' }
    },
    {
        name: 'Phishing Protection',
        emoji: '🚨',
        group: 'safety',
        query: 'SELECT guild_id FROM phishing_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { page: 'Phishing links' }
    },
    {
        name: 'Self-bot Detection',
        emoji: '🤖',
        group: 'safety',
        query: 'SELECT guild_id FROM selfbot_detection_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/utilities selfbot enable' }
    },
    {
        name: 'Global Ban Network',
        emoji: '🌐',
        group: 'safety',
        query: 'SELECT guild_id FROM global_ban_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/protection globalban enable' }
    },
    {
        name: 'Anti-Nuke Protection',
        emoji: '☢️',
        group: 'safety',
        query: 'SELECT guild_id FROM anti_nuke_config WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/protection antinuke enable' }
    },
    {
        name: 'Join Gate',
        emoji: '🚪',
        group: 'safety',
        query: `SELECT guild_id FROM join_gate_config WHERE guild_id = ? AND (age_gate_enabled = 1 OR rejoin_limit_enabled = 1
            OR spammer_enabled = 1 OR name_filters_enabled = 1 OR avatar_enabled = 1) LIMIT 1`,
        hint: { slash: '/protection joingate enable' }
    },
    {
        name: 'Verification',
        emoji: '✅',
        group: 'safety',
        query: 'SELECT guild_id FROM verify_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/admin verification setup' }
    },
    {
        name: 'Moderation Tools',
        emoji: '🛡️',
        group: 'safety',
        query: 'SELECT guild_id FROM moderation_config WHERE guild_id = ? LIMIT 1',
        hint: { page: 'Moderation' }
    },
    // ── more ──
    {
        name: 'Welcome & Goodbye',
        emoji: '👋',
        group: 'more',
        query: 'SELECT guild_id FROM welcome_settings WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/manage welcome set-welcome' }
    },
    {
        name: 'Ticketing System',
        emoji: '🎫',
        group: 'more',
        query: 'SELECT panel_id FROM ticket_panels WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/support ticket setup' }
    },
    {
        name: 'Stream Announcements',
        emoji: '📡',
        group: 'more',
        query: `SELECT 1 FROM (
            SELECT guild_id FROM subscriptions WHERE guild_id = ?
            UNION ALL
            SELECT guild_id FROM self_promo_config WHERE guild_id = ? AND enabled = 1
            UNION ALL
            SELECT guild_id FROM guild_streamer_auto_track WHERE guild_id = ? AND enabled = 1
        ) t LIMIT 1`,
        params: 3,
        hint: { slash: '/socials streamer add' }
    },
    {
        name: 'Leveling & Rank Cards',
        emoji: '📈',
        group: 'more',
        query: 'SELECT guild_id FROM level_config WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/level setup' }
    },
    {
        name: 'Reaction Roles',
        emoji: '🎭',
        group: 'more',
        query: 'SELECT id FROM reaction_role_panels WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/manage roles create-panel' }
    },
    {
        name: 'Self-Promo Tracking',
        emoji: '📣',
        group: 'more',
        query: 'SELECT guild_id FROM self_promo_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/systems selfpromo setup' }
    },
    {
        name: 'Community Support',
        emoji: '🤝',
        group: 'more',
        query: 'SELECT guild_id FROM community_support_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/systems community setup' }
    },
    {
        name: 'Free Games Alerts',
        emoji: '🎁',
        group: 'more',
        query: 'SELECT guild_id FROM free_games_subscriptions WHERE guild_id = ? AND is_enabled = 1 LIMIT 1',
        hint: { slash: '/alerts freegames subscribe' }
    },
    {
        name: 'Economy System',
        emoji: '💰',
        group: 'more',
        query: 'SELECT guild_id FROM economy_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { page: 'Economy' }
    },
    {
        name: 'Critters',
        emoji: '🐾',
        group: 'more',
        query: 'SELECT guild_id FROM critter_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { page: 'Critters' }
    },
    {
        name: 'Counting',
        emoji: '🔢',
        group: 'more',
        query: 'SELECT guild_id FROM counting_channels WHERE guild_id = ? AND is_active = 1 LIMIT 1',
        hint: { page: 'Counting' }
    },
    {
        name: 'Starboard',
        emoji: '⭐',
        group: 'more',
        query: 'SELECT guild_id FROM starboard_config WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/community starboard setup' }
    },
    {
        name: 'Birthday Celebrations',
        emoji: '🎂',
        group: 'more',
        query: 'SELECT guild_id FROM birthday_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/engage birthday setup' }
    },
    {
        name: 'Suggestions',
        emoji: '💡',
        group: 'more',
        query: 'SELECT guild_id FROM suggestion_config WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/engage suggest setup' }
    },
    {
        name: 'Music Playback',
        emoji: '🎵',
        group: 'more',
        query: 'SELECT guild_id FROM music_config WHERE guild_id = ? LIMIT 1',
        hint: { slash: '/music play' }
    },
    {
        name: 'VC Sound Drops',
        emoji: '🔊',
        group: 'more',
        query: 'SELECT guild_id FROM vc_sound_config WHERE guild_id = ? AND enabled = 1 LIMIT 1',
        hint: { slash: '/admin vcsounds enable' }
    },
    {
        name: 'Auto Publisher',
        emoji: '📤',
        group: 'more',
        query: 'SELECT guild_id FROM auto_publisher_config WHERE guild_id = ? AND is_enabled = 1 LIMIT 1',
        hint: { slash: '/alerts autopublish enable' }
    },
    {
        name: 'Confessions',
        emoji: '🤫',
        group: 'more',
        query: 'SELECT guild_id FROM confession_config WHERE guild_id = ? LIMIT 1',
        hint: { page: 'Confessions' }
    }
];

/** The two "to set up" fields, in embed order. */
export const SETUP_GROUPS = [
    { id: 'safety', title: '🛡️ Safety and Logs to Set Up' },
    { id: 'more', title: '⚙️ More to Set Up' },
];

/**
 * The "Always Available" lines. `slash`: picked from the / menu. `typed`: text commands (not registered with
 * Discord since the slash/text split, docs/command-split-2026-11-18.md), typed as a message that starts with /.
 * `where`: no command, said in words (a dashboard page or a website).
 */
export const ALWAYS_AVAILABLE = [
    { emoji: '🎲', title: 'Fun & Games', text: 'jokes, 8ball, memes, Cards Against Humanity and word games', typed: ['/8ball', '/meme', '/cah', '/wordgame'] },
    { emoji: '🐾', title: 'Critters & Collecting', text: 'catch and battle critters for acorns, collect cats and go fishing', typed: ['/owo', '/cat', '/fish'] },
    { emoji: '⚔️', title: 'D&D RPG', text: '5e characters, dice, combat, spells, dungeons, party and PvP', typed: ['/rpg'] },
    { emoji: '💰', title: 'Economy & Arcade', text: 'currency, shop, pets, gambling and arcade games, including Greenhouse Tycoon', typed: ['/economy', '/arcade'] },
    { emoji: '🎵', title: 'Music & Voice', text: 'a full music player with an AI DJ, and tools for your own voice channel', slash: ['/music'], typed: ['/voice'] },
    { emoji: '🔧', title: 'Utility', text: 'translate, QR codes, unit and currency converters, colours, AFK and more', typed: ['/tools'] },
    { emoji: '📅', title: 'Info & Schedules', text: 'server and member info, and event schedules', typed: ['/server info', '/user profile info'], slash: ['/schedule'] },
    { emoji: '📺', title: 'For Streamers', text: 'the Stream bot runs chat commands, timers, alerts and overlays on your own Twitch and Kick channel, and the CertiFried Studio app links it to OBS and your lights', where: 'Set it up on the dashboard\'s Stream bot page' },
];

const codeList = (list) => {
    const items = list.map(c => `\`${c}\``);
    return items.length > 1 ? `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}` : items[0];
};

/** One "to set up" line: the setup command, or the dashboard page when there is no command. */
export function hintText(hint) {
    if (hint?.slash) return `\`${hint.slash}\``;
    if (hint?.page) return `dashboard, ${hint.page} page`;
    return 'dashboard';
}

/** One "Always Available" line, saying which commands are picked from the / menu and which are typed. */
export function alwaysAvailableLine(item) {
    const parts = [];
    if (item.slash?.length) parts.push(`pick ${codeList(item.slash)} from the / menu`);
    if (item.typed?.length) parts.push(`type ${codeList(item.typed)} as a message`);
    const how = parts.join('; ') || item.where || '';
    return `${item.emoji} **${item.title}**: ${item.text}.${how ? ` ${how.charAt(0).toUpperCase()}${how.slice(1)}.` : ''}`;
}

/**
 * Detect which features are enabled for a guild
 * @returns {{ enabled: Array, available: Array }}
 */
async function detectFeatures(guildId) {
    const enabled = [];
    const available = [];

    await Promise.all(FEATURE_CHECKS.map(async (feature) => {
        try {
            const paramCount = feature.params || 1;
            const params = Array(paramCount).fill(guildId);
            const [rows] = await pool.execute(feature.query, params);
            if (rows.length > 0) {
                enabled.push(feature);
            } else {
                available.push(feature);
            }
        } catch {
            // Table might not exist yet — treat as not enabled
            available.push(feature);
        }
    }));

    return { enabled, available };
}

/**
 * Build the orientation embed for a guild
 */
// Discord embed field values cap at 1024 chars — truncate on a line boundary so the embed never fails to build.
function capValue(s) {
    if (!s) return s;
    if (s.length <= 1024) return s;
    const cut = s.lastIndexOf('\n', 1000);
    return s.slice(0, cut > 0 ? cut : 1000) + '\n… use `/help` for the rest';
}

/** Lines packed into embed field values of at most 1,024 characters, never splitting a line. */
export function packLines(lines, max = 1024) {
    const out = [];
    let cur = '';
    for (const line of lines) {
        const next = cur ? `${cur}\n${line}` : line;
        if (next.length > max && cur) { out.push(cur); cur = line; } else cur = next;
    }
    if (cur) out.push(capValue(cur));
    return out;
}

export async function buildOrientationEmbed(client, guildId, { detect = detectFeatures } = {}) {
    const guild = client.guilds.cache.get(guildId);
    const botName = client.user.displayName || client.user.username;
    const { enabled, available } = await detect(guildId);

    const embed = new EmbedBuilder()
        .setAuthor({
            name: `${botName} — Server Guide`,
            iconURL: client.user.displayAvatarURL()
        })
        .setColor(themeColor(guildId, 'primary'))
        .setThumbnail(guild?.iconURL({ size: 128 }) || null)
        .setDescription(
            `Hey${guild ? ` **${guild.name}**` : ''}! Here's what I'm set up to do in this server.\n` +
            `Use \`/help\` to explore all commands.`
        )
        .setFooter({ text: `Use /help for the full command list • Last updated` })
        .setTimestamp();

    // Enabled features
    if (enabled.length > 0) {
        const lines = [...enabled].sort((a, b) => FEATURE_CHECKS.indexOf(a) - FEATURE_CHECKS.indexOf(b)).map(f => `${f.emoji} **${f.name}**`);
        embed.addFields({
            name: '\u2705 Active Features',
            value: capValue(lines.join('\n')),
            inline: false
        });
    }

    // Available but not configured: two lists (safety and logs, then the rest), each in FEATURE_CHECKS order
    // (detectFeatures fills its arrays in the order the queries finish).
    const order = (f) => FEATURE_CHECKS.indexOf(f);
    for (const group of SETUP_GROUPS) {
        const lines = available.filter(f => (f.group || 'more') === group.id).sort((a, b) => order(a) - order(b))
            .map(f => `${f.emoji} ${f.name}: ${hintText(f.hint)}`);
        if (!lines.length) continue;
        embed.addFields({
            name: group.title,
            value: capValue(lines.join('\n')),
            inline: false
        });
    }

    // Always-available features
    // More than one field's worth (1,024 characters): whole lines go into a second field rather than being cut.
    packLines(ALWAYS_AVAILABLE.map(alwaysAvailableLine)).forEach((value, i) => embed.addFields({
        name: i === 0 ? '\uD83C\uDF1F Always Available' : '\uD83C\uDF1F Always Available (continued)',
        value,
        inline: false
    }));

    const dashboardUrl = process.env.DASHBOARD_URL || 'https://certifriedmultitool.com/';

    // The guides on the website (dashboard/content/guides): one per feature, with screenshots.
    embed.addFields({
        name: '\uD83D\uDCD6 Guides',
        value: `Step-by-step guides with screenshots for each feature, and a search for any setting or command: [open the guides](${dashboardUrl}docs/guides).`,
        inline: false
    });

    // Against_The_Tide stream team invite — any CertiFried user is welcome to apply.
    embed.addFields({
        name: '🌊 Join the Against_The_Tide Stream Team',
        value:
            'Stream on **Twitch, Kick, or YouTube?** Any CertiFried user is welcome to apply to our stream team, ' +
            `**Against_The_Tide**. Open a quick private application on the [dashboard](${dashboardUrl}stream-team) ` +
            '(no Discord login required) or in a server\'s stream-team-signup channel.\n' +
            '🔗 [twitch.tv/team/against_the_tide](https://www.twitch.tv/team/against_the_tide)',
        inline: false
    });

    // Dashboard link
    embed.addFields({
        name: '\uD83C\uDF10 Dashboard',
        value: `[Manage your server settings online](${dashboardUrl}manage/${guildId})`,
        inline: false
    });

    return embed;
}

/**
 * Post or update the orientation message in a channel.
 * Upserts the orientation_config record.
 */
export async function postOrientationMessage(client, guildId, channelId, { fresh = false } = {}) {
    const embed = await buildOrientationEmbed(client, guildId);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return null;

    // Cache misses are normal for channels nobody has spoken in since the last
    // restart. Falling straight to null here reported "failed to post" for a
    // channel that was perfectly fine.
    // silent: a channel that cannot be fetched is one the guide cannot be posted in; the caller is told null.
    const channel = guild.channels.cache.get(channelId)
        || await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased?.()) return null;

    // Check for existing message
    const [existing] = await pool.execute(
        'SELECT message_id, channel_id FROM orientation_config WHERE guild_id = ?',
        [guildId]
    );

    const oldChannelId = existing[0]?.channel_id;
    const oldMessageId = existing[0]?.message_id;

    if (oldMessageId) {
        const oldChannel = oldChannelId === channelId
            ? channel
            // silent: without the old channel the old copy is left where it is and the new one is posted
            : (guild.channels.cache.get(oldChannelId) || await guild.channels.fetch(oldChannelId).catch(() => null));

        // A different target channel is an explicit "put it HERE". Editing the
        // old copy in its old channel and then recording the new channel id was
        // the worst of both: the message never moved, and the config lied about
        // where it lived.
        const moving = oldChannelId !== channelId;

        if (fresh || moving) {
            // The old copy has to go — otherwise the guild ends up with two
            // orientation embeds.
            if (oldChannel) {
                await oldChannel.messages.delete(oldMessageId).catch(() => {
                    // silent: already gone, or we lost access. Either way, post the new one.
                });
            }
        } else {
            // Editing in place is the right default: it keeps the message at
            // its pinned/linked position and avoids spamming the channel every
            // time a feature is toggled.
            try {
                if (oldChannel) {
                    const oldMsg = await oldChannel.messages.fetch(oldMessageId);
                    if (oldMsg) {
                        await oldMsg.edit({ embeds: [embed] });
                        return { message: oldMsg, action: 'edited' };
                    }
                }
            } catch {
                // Message was deleted or channel inaccessible — send a new one
            }
        }
    }

    // Send new message
    const msg = await channel.send({ embeds: [embed] });

    await pool.execute(`
        INSERT INTO orientation_config (guild_id, channel_id, message_id)
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE
            channel_id = VALUES(channel_id),
            message_id = VALUES(message_id)
    `, [guildId, channelId, msg.id]);

    return { message: msg, action: 'posted' };
}

/**
 * The dashboard's Orientation page saved a different guide channel (orientation_config.channel_id is
 * already written by then). Deletes the guide from where it was and posts it in the new channel, or
 * removes the config when the channel was cleared. Without this the row named the new channel while
 * the message stayed in the old one, so /systems orientation update could no longer find it.
 * @returns {Promise<{ action: 'posted'|'failed'|'removed'|'unavailable', channelId?: string }>}
 */
export async function moveOrientationMessage(client, guildId, { fromChannelId = null, messageId = null, toChannelId = null } = {},
    { db = pool, post = postOrientationMessage } = {}) {
    const guild = client?.guilds?.cache?.get(guildId);
    if (!guild) return { action: 'unavailable' };
    if (fromChannelId && messageId) {
        // silent: (both lines) the old copy is tidied away when it can be; the move goes on either way
        const old = guild.channels.cache.get(fromChannelId) || await guild.channels.fetch(fromChannelId).catch(() => null);
        if (old?.messages) await old.messages.delete(messageId).catch(() => {});
    }
    if (!toChannelId) {
        await db.execute('DELETE FROM orientation_config WHERE guild_id = ?', [guildId]);
        return { action: 'removed' };
    }
    await db.execute('UPDATE orientation_config SET message_id = NULL WHERE guild_id = ?', [guildId]);
    const result = await post(client, guildId, toChannelId).catch((err) => {
        logger.warn(`[Orientation] could not post the guide in ${guildId}: ${err.message}`);
        return null;
    });
    return { action: result ? 'posted' : 'failed', channelId: toChannelId };
}

/** The save message for moveOrientationMessage's result. */
export function describeOrientationMove(result) {
    switch (result?.action) {
        case 'posted': return ' The guide was posted in the new channel.';
        case 'failed': return ' The guide could not be posted there. Check that the bot can see and send messages in that channel, then save again.';
        case 'removed': return ' The guide message was removed.';
        case 'unavailable': return ' The bot is not available right now, so the guide was not moved. Use /systems orientation post to post it.';
        default: return '';
    }
}

/** A claim on the guide that has no message after this long was left behind (a crash, a failed post), and is free. */
export const STALE_CLAIM_MINUTES = 5;
const STALE = `updated_at < NOW() - INTERVAL ${STALE_CLAIM_MINUTES} MINUTE`;
/** Discord's answers for "that message is not there" and "that channel is not there". */
const NOT_THERE = new Set([10008, 10003]);

/** The ids of our own bots, as far as this process knows them: a guide by any of them is ours. */
function ourBots(client) {
    const ids = new Set([client?.user?.id].filter(Boolean).map(String));
    const all = global.botManager?.allClientValues?.() || global.botManager?.clients?.values?.() || [];
    for (const c of all) if (c?.user?.id) ids.add(String(c.user.id));
    return ids;
}

/** Is that message one of our guides (buildOrientationEmbed): by its author and the fixed parts of the embed. */
function isGuide(message, ours) {
    const embed = message?.embeds?.[0];
    const e = embed?.data ?? embed;
    return !!e && ours.has(String(message.author?.id)) && / — Server Guide$/.test(e.author?.name ?? '') && /^Use \/help for the full command list/.test(e.footer?.text ?? '');
}

/**
 * A guide of ours that is in the channel already, or null. A post whose record could not be written leaves
 * one behind: it is put on record again and not posted a second time.
 */
async function guideAlreadyIn(client, channel) {
    if (!channel?.messages?.fetch) return null;
    try {
        const recent = await channel.messages.fetch({ limit: 50 });
        const ours = ourBots(client);
        return [...recent.values()].find((m) => isGuide(m, ours)) ?? null;
    } catch (err) {
        logger.debug(`[Orientation] ${channel.guildId ?? channel.guild?.id}: #${channel.name} could not be read for an existing guide: ${err.message}`);
        return null;
    }
}

/** The recorded guide message: 'there', 'gone' (Discord says so, or its channel is gone), or 'unknown'. */
async function recordedGuide(guild, row) {
    let channel = guild.channels.cache.get(row.channel_id);
    if (!channel) {
        try { channel = await guild.channels.fetch(row.channel_id); } catch (err) { if (!NOT_THERE.has(Number(err?.code))) return 'unknown'; }
        if (!channel) return 'gone';
    }
    try {
        await channel.messages.fetch(row.message_id);
        return 'there';
    } catch (err) {
        return NOT_THERE.has(Number(err?.code)) ? 'gone' : 'unknown';
    }
}

/**
 * The guide when a bot joins a server, or finds itself in one when the process starts: one for a server.
 *
 * events/guildCreate.js called postOrientationMessage for every server at every start. That edits the guide in
 * place, and posts a new one whenever the edit fails: for a guide another of our bots wrote (a server with two
 * of them got a second guide at each start), after any failed request, and in another channel when the one it
 * would choose today is not the one the guide is in.
 *
 * Now a guide is posted only where there is none to keep:
 *   - no record: the first one;
 *   - a record whose message is gone, when the bot was really added again (`rejoin`): a new one. At a plain
 *     start the record is left as it is;
 *   - a record with no message that is older than STALE_CLAIM_MINUTES: a claim that was never finished.
 * Whoever changes the record first posts, so two bots or two processes that start together post one. And
 * before posting, the channel is searched for a guide of ours that is there already.
 *
 * → { action: 'kept' }              a guide is on record (or being posted): brought up to date, nothing posted
 * → { action: 'posted', channel }   a new one
 * → { action: 'found', channel }    one that was in the channel already is on record again
 * → { action: 'none' }              no channel to post in
 */
export async function orientationOnJoin(client, guild, { rejoin = false } = {}) {
    const [rows] = await pool.execute(
        `SELECT channel_id, message_id, (message_id IS NULL AND ${STALE}) AS stale FROM orientation_config WHERE guild_id = ?`, [guild.id]);
    const row = rows[0];
    const usable = (ch) => (ch && ch.type === ChannelType.GuildText && ch.permissionsFor(guild.members.me)?.has(PermissionsBitField.Flags.SendMessages) ? ch : null);
    let channel;
    let claim;

    if (row?.message_id) {
        const state = rejoin ? await recordedGuide(guild, row) : 'kept';
        if (state !== 'gone') {
            if (state !== 'unknown') await updateOrientationMessage(client, guild.id);
            return { action: 'kept' };
        }
        channel = findSuitableChannel(guild);
        if (!channel) return { action: 'none' };
        // The record is emptied only if it still names the message that is gone.
        [claim] = await pool.execute(
            'UPDATE orientation_config SET channel_id = ?, message_id = NULL, updated_at = NOW() WHERE guild_id = ? AND message_id = ?', [channel.id, guild.id, row.message_id]);
    } else if (row) {
        if (!Number(row.stale)) return { action: 'kept' };
        // The channel somebody chose for it, while the bot can still write there.
        channel = usable(guild.channels.cache.get(row.channel_id)) ?? findSuitableChannel(guild);
        if (!channel) return { action: 'none' };
        [claim] = await pool.execute(
            `UPDATE orientation_config SET channel_id = ?, updated_at = NOW() WHERE guild_id = ? AND message_id IS NULL AND ${STALE}`, [channel.id, guild.id]);
    } else {
        channel = findSuitableChannel(guild);
        if (!channel) return { action: 'none' };
        [claim] = await pool.execute(
            'INSERT IGNORE INTO orientation_config (guild_id, channel_id, message_id) VALUES (?, ?, NULL)', [guild.id, channel.id]);
    }
    if (claim?.affectedRows !== 1) return { action: 'kept' };

    try {
        const there = await guideAlreadyIn(client, channel);
        if (there) {
            await pool.execute('UPDATE orientation_config SET channel_id = ?, message_id = ? WHERE guild_id = ?', [channel.id, there.id, guild.id]);
            await updateOrientationMessage(client, guild.id);
            return { action: 'found', channel: channel.name };
        }
        const posted = await postOrientationMessage(client, guild.id, channel.id);
        if (!posted) throw new Error(`#${channel.name} could not be used`);
        return { action: 'posted', channel: channel.name };
    } catch (err) {
        // Not finished: the claim goes, so the next join or start tries again. If even that fails, the claim
        // is free again after STALE_CLAIM_MINUTES.
        await pool.execute('DELETE FROM orientation_config WHERE guild_id = ? AND message_id IS NULL', [guild.id])
            .catch((e) => logger.warn(`[Orientation] ${guild.id}: the guide was not posted and its empty record could not be removed: ${e.message}`));
        throw err;
    }
}

/**
 * Update an existing orientation message in-place with fresh feature data.
 * Returns true if updated, false if no existing message found.
 */
export async function updateOrientationMessage(client, guildId) {
    const [rows] = await pool.execute(
        'SELECT channel_id, message_id FROM orientation_config WHERE guild_id = ?',
        [guildId]
    );

    if (rows.length === 0 || !rows[0].message_id) return false;

    const guild = client.guilds.cache.get(guildId);
    if (!guild) return false;

    const channel = guild.channels.cache.get(rows[0].channel_id);
    if (!channel) return false;

    try {
        const msg = await channel.messages.fetch(rows[0].message_id);
        const embed = await buildOrientationEmbed(client, guildId);
        await msg.edit({ embeds: [embed] });
        return true;
    } catch {
        logger.warn(`[Orientation] Could not update message for guild ${guildId} — message may have been deleted`);
        return false;
    }
}


/**
 * Refresh every server's existing guide message in place (owner request 2026-11-20).
 * Edits only: a server whose message was deleted, or whose bot is not in the server, is skipped and
 * nothing new is posted. Each server uses its own bot (custom bots included), because only the bot
 * that posted a message can edit it. Paced at one edit every 1.5 s.
 * @returns {Promise<{ total: number, updated: number, skipped: number, failed: number }>}
 */
export async function refreshAllOrientationMessages({ getClient = (id) => global.botManager?.getClientForGuild?.(id) || global.client || null, gapMs = 1500 } = {}) {
    const [rows] = await pool.execute('SELECT guild_id FROM orientation_config WHERE message_id IS NOT NULL');
    const out = { total: rows.length, updated: 0, skipped: 0, failed: 0 };
    for (const { guild_id: guildId } of rows) {
        const client = getClient(guildId);
        if (!client?.guilds?.cache?.has(guildId)) { out.skipped++; continue; }
        try {
            if (await updateOrientationMessage(client, guildId)) out.updated++;
            else out.skipped++;
        } catch (err) {
            out.failed++;
            logger.warn('[Orientation] refresh-all failed for a guild', { guildId, error: err?.message });
        }
        await new Promise((r) => setTimeout(r, gapMs));
    }
    logger.info('[Orientation] refresh-all finished', out);
    return out;
}

/**
 * Runs refreshAllOrientationMessages once whenever data/requests/orientation-refresh-all.request exists
 * (checked every 60 s), writes the counts to orientation-refresh-all.result.json and removes the request.
 */
export function startOrientationRefreshWatcher({ dir = new URL('../data/requests/', import.meta.url) } = {}) {
    let busy = false;
    const timer = setInterval(async () => {
        if (busy) return;
        const fs = await import('node:fs/promises');
        const req = new URL('orientation-refresh-all.request', dir);
        try { await fs.access(req); } catch { return; }
        busy = true;
        try {
            await fs.unlink(req).catch(() => {});   // silent: a request file that is already gone was taken by another process
            const result = await refreshAllOrientationMessages();
            await fs.writeFile(new URL('orientation-refresh-all.result.json', dir), JSON.stringify({ ...result, finishedAt: new Date().toISOString() }, null, 2));
        } catch (err) {
            logger.warn('[Orientation] refresh-all request failed', { error: err?.message });
        } finally { busy = false; }
    }, 60_000);
    timer.unref?.();
    return () => clearInterval(timer);
}

/**
 * Remove the orientation message and clear config for a guild.
 */
export async function removeOrientationMessage(client, guildId) {
    const [rows] = await pool.execute(
        'SELECT channel_id, message_id FROM orientation_config WHERE guild_id = ?',
        [guildId]
    );

    if (rows.length > 0 && rows[0].message_id) {
        const guild = client.guilds.cache.get(guildId);
        if (guild) {
            try {
                const channel = guild.channels.cache.get(rows[0].channel_id);
                if (channel) {
                    const msg = await channel.messages.fetch(rows[0].message_id);
                    await msg.delete();
                }
            } catch {
                // Already deleted — that's fine
            }
        }
    }

    await pool.execute('DELETE FROM orientation_config WHERE guild_id = ?', [guildId]);
}

/**
 * Find a suitable channel to post the orientation message in a guild.
 * Only targets dedicated bot/staff/admin channels — never public channels.
 * Returns null if no suitable channel found (admin can manually /orientation post #channel).
 */
export function findSuitableChannel(guild) {
    const canSend = (ch) =>
        ch.type === ChannelType.GuildText &&
        ch.permissionsFor(guild.members.me)?.has(PermissionsBitField.Flags.SendMessages);

    // Only post to dedicated bot/staff/admin channels (checked in priority order)
    const preferredKeywords = [
        'orientation',
        'bot-orientation',
        'bot-info',
        'bot-commands',
        'bot-spam',
        'dev-test',
        'admin',
        'moderator-only',
        'mod-chat',
        'commands',
    ];

    for (const keyword of preferredKeywords) {
        const match = guild.channels.cache.find(
            ch => canSend(ch) && ch.name.toLowerCase().includes(keyword)
        );
        if (match) return match;
    }

    // No suitable channel — skip this guild
    return null;
}
