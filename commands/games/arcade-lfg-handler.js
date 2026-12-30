import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { channelIn } from '../../utils/guild-channel.js';
import { displayNameFor } from '../../utils/display-name.js';
import { themeColor } from '../../core/guild-theme.js';
import { namesFor } from '../../core/user-resolve.js';
import { getConfig as getFeatureConfig } from '../../core/feature-config.js';
import { openedFrom } from '../../core/pressed-component.js';
import { modalForm } from '../../core/modal-form.js';

/** Statuses a post can be acted on in: 'full' still lets members leave and the host close it. */
const LIVE_STATUSES = ['open', 'full'];
const DEFAULT_EXPIRE_HOURS = 12;

/** The LFG & Music Quiz page's auto-close setting, clamped to the page's 1-168 hours. Pure. */
export function lfgExpireHours(cfg) {
    const n = Math.trunc(Number(cfg?.lfg_expire_hours));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 168) : DEFAULT_EXPIRE_HOURS;
}

/** True when the bot can post an LFG card (embed + buttons) in this channel. */
function canPostIn(channel) {
    if (!channel?.isTextBased?.() || !channel.guild) return false;
    const me = channel.guild.members.me;
    const perms = me ? channel.permissionsFor(me) : null;
    return !!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]);
}

/**
 * Where a new post goes: the page's LFG channel when it is set and usable, else the channel the command
 * was used in. Returns { channel, configuredButUnusable }.
 */
function resolveLfgChannel(interaction, cfg) {
    const id = cfg?.lfg_channel_id ? String(cfg.lfg_channel_id) : null;
    if (!id) return { channel: interaction.channel, configuredButUnusable: false };
    const configured = interaction.guild.channels.cache.get(id) || null;
    if (canPostIn(configured)) return { channel: configured, configuredButUnusable: false };
    return { channel: interaction.channel, configuredButUnusable: true };
}

/**
 * Show a post as closed: status field, red, buttons disabled. Used by the Close button, /arcade lfg close
 * and the auto-close sweep (jobs/lfg-expiry.js). Never throws; false when the message is gone.
 */
export async function markLfgMessageClosed(client, post, label = 'Closed') {
    try {
        const channel = await channelIn(client, post.guild_id, post.channel_id);
        const msg = channel?.messages ? await channel.messages.fetch(post.message_id).catch(() => null) : null;
        if (!msg?.embeds?.[0]) return false;
        const embed = EmbedBuilder.from(msg.embeds[0]).setColor(themeColor(post.guild_id, 'danger'));
        if (embed.data.fields?.[1]) embed.data.fields[1].value = label;
        const rows = msg.components.map(r => {
            const row = ActionRowBuilder.from(r);
            row.components.forEach(c => c.setDisabled?.(true));
            return row;
        });
        await msg.edit({ embeds: [embed], components: rows });
        return true;
    } catch (err) {
        logger.warn('[LFG] Could not mark a post closed', { postId: post.id, error: err.message });
        return false;
    }
}

/** The roster line under a post: who is in the group, host first (at most 25 mentions, well under a field's 1024). */
export function rosterText(userIds) {
    const ids = [...new Set((userIds || []).map(String))].slice(0, 25);
    return ids.length ? ids.map((id) => `<@${id}>`).join(', ') : 'Nobody yet';
}
const ROSTER_FIELD = '📋 Group';
/** Set (or add) the roster field on an LFG embed, found by name so the older positional fields stay where they are. */
function setRoster(embed, userIds) {
    const fields = embed.data.fields || [];
    const at = fields.findIndex((f) => f.name === ROSTER_FIELD);
    const field = { name: ROSTER_FIELD, value: rosterText(userIds), inline: false };
    if (at >= 0) fields[at] = field; else embed.addFields(field);
}
async function participantIds(lfgId) {
    const [rows] = await pool.execute('SELECT user_id FROM lfg_participants WHERE lfg_id = ? ORDER BY id ASC', [lfgId]);
    return rows.map((r) => r.user_id);
}

export async function handleCreate(interaction) {
    return postLfg(interaction, {
        game: interaction.options.getString('game'),
        activity: interaction.options.getString('activity'),
        maxPlayers: interaction.options.getInteger('players'),
        description: interaction.options.getString('description') || 'No additional details',
        timeStr: interaction.options.getString('time'),
    });
}

/**
 * Post an LFG card (the slash command and the sign-up panel's form both come here).
 * `pingRoleId` (the panel's button, e.g. a "Raids" role) is pinged instead of the page's ping role when it still exists.
 */
export async function postLfg(interaction, { game, activity, maxPlayers, description, timeStr, pingRoleId: askedPing = null, separate = false }) {
    // LFG & Music Quiz page: LFG channel, ping role, auto-close hours.
    const cfg = await getFeatureConfig('arcade', interaction.guildId);
    const { channel: target, configuredButUnusable } = resolveLfgChannel(interaction, cfg);
    const roleOk = (id) => id && interaction.guild.roles.cache.has(String(id));
    const pingRoleId = roleOk(askedPing) ? String(askedPing)
        : roleOk(cfg.lfg_ping_role_id) ? String(cfg.lfg_ping_role_id) : null;
    const hours = lfgExpireHours(cfg);
    // A ping only notifies on a new message, never on the edit of a deferred reply, and a post in another
    // channel is a new message anyway: both are sent with channel.send and the member gets a private link.
    // The panel's form always posts the card as its own message (never as the reply to the form).
    const postSeparately = separate || target.id !== interaction.channelId || !!pingRoleId;

    await interaction.deferReply({ ephemeral: postSeparately });

    try {
        const closesAt = Math.floor(Date.now() / 1000) + hours * 3600;
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle(`🎮 LFG: ${game}`)
            .setDescription(`**Activity:** ${activity.charAt(0).toUpperCase() + activity.slice(1)}\n**Description:** ${description}`)
            .addFields(
                { name: '👥 Players', value: `1/${maxPlayers}`, inline: true },
                { name: '🎯 Status', value: 'Open', inline: true }
            )
            .setAuthor({
                name: displayNameFor(interaction.user, interaction.guild),
                iconURL: interaction.user.displayAvatarURL()
            })
            .setFooter({ text: 'Click Join to participate!' })
            .setTimestamp();

        if (timeStr) {
            embed.addFields({ name: '🕐 Start Time', value: timeStr, inline: true });
        }
        embed.addFields({ name: '⏳ Closes', value: `<t:${closesAt}:R>`, inline: true });
        setRoster(embed, [interaction.user.id]);

        const row = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder().setCustomId('lfg_join').setLabel('Join').setStyle(ButtonStyle.Success).setEmoji('✅'),
                new ButtonBuilder().setCustomId('lfg_leave').setLabel('Leave').setStyle(ButtonStyle.Danger).setEmoji('❌'),
                new ButtonBuilder().setCustomId('lfg_close').setLabel('Close').setStyle(ButtonStyle.Secondary).setEmoji('🔒')
            );

        let message;
        if (postSeparately) {
            message = await target.send({
                content: pingRoleId ? `<@&${pingRoleId}>` : undefined,
                embeds: [embed],
                components: [row],
                allowedMentions: { parse: [], roles: pingRoleId ? [pingRoleId] : [] },
            });
        } else {
            message = await interaction.editReply({ embeds: [embed], components: [row] });
        }

        const [result] = await pool.execute(
            `INSERT INTO lfg_posts (guild_id, channel_id, message_id, creator_id, game_name, activity_type, description, max_players, current_players, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
            [interaction.guild.id, target.id, message.id, interaction.user.id, game, activity, description, maxPlayers, hours]
        );

        await pool.execute(
            'INSERT INTO lfg_participants (lfg_id, user_id) VALUES (?, ?)',
            [result.insertId, interaction.user.id]
        );

        if (postSeparately) {
            const note = configuredButUnusable
                ? '\n(The LFG channel set on the dashboard is missing or I cannot post there, so it went in this channel.)'
                : '';
            await interaction.editReply({ content: `✅ Your LFG post is up in <#${target.id}>: ${message.url}${note}` });
        }
    } catch (error) {
        console.error('[LFG Command Error]', error);
        const replyMethod = interaction.deferred ? 'editReply' : 'reply';
        return interaction[replyMethod]({ content: '❌ An error occurred while creating the LFG post.', ephemeral: true });
    }
}

export async function handleListLfg(interaction) {
    await interaction.deferReply();

    try {
        const [posts] = await pool.execute(
            `SELECT * FROM lfg_posts
             WHERE guild_id = ? AND status = 'open' AND (expires_at IS NULL OR expires_at > NOW())
             ORDER BY created_at DESC
             LIMIT 10`,
            [interaction.guild.id]
        );

        if (posts.length === 0) {
            return interaction.editReply({ content: 'No active LFG posts found. Create one with `/arcade lfg create`!' });
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('🎮 Active LFG Posts')
            .setTimestamp();

        const name = await namesFor(interaction.guild, interaction.client, posts.map((post) => post.creator_id));
        const postList = posts.map((post) => `**${post.game_name}** - ${post.activity_type}\n` +
            `Players: ${post.current_players}/${post.max_players} | Host: ${name(post.creator_id)}\n` +
            `[Jump to Post](https://discord.com/channels/${post.guild_id}/${post.channel_id}/${post.message_id})`);

        embed.setDescription(postList.join('\n\n'));

        return interaction.editReply({ embeds: [embed] });
    } catch (error) {
        console.error('[LFG Command Error]', error);
        return interaction.editReply({ content: '❌ An error occurred while listing LFG posts.', ephemeral: true });
    }
}

export async function handleClose(interaction) {
    await interaction.deferReply({ ephemeral: true });

    try {
        const [posts] = await pool.execute(
            `SELECT * FROM lfg_posts WHERE guild_id = ? AND creator_id = ? AND status IN ('open', 'full')`,
            [interaction.guild.id, interaction.user.id]
        );

        if (posts.length === 0) {
            return interaction.editReply({ content: '❌ You don\'t have any active LFG posts to close.' });
        }

        await pool.execute(
            `UPDATE lfg_posts SET status = 'closed' WHERE guild_id = ? AND creator_id = ? AND status IN ('open', 'full')`,
            [interaction.guild.id, interaction.user.id]
        );
        const client = global.botManager?.getClientForGuild?.(interaction.guild.id) || interaction.client;
        for (const post of posts) await markLfgMessageClosed(client, post, 'Closed');

        return interaction.editReply({ content: `✅ Closed ${posts.length} LFG ${posts.length === 1 ? 'post' : 'posts'}.` });
    } catch (error) {
        console.error('[LFG Command Error]', error);
        return interaction.editReply({ content: '❌ An error occurred while closing your LFG posts.', ephemeral: true });
    }
}

/**
 * Take a seat in a group or give it back, under the post's row lock: people who press in the same moment are handled one after the
 * other, so the last seat goes to one of them and a double click counts once.
 * @returns {Promise<{ no: string } | { count: number }>}
 */
async function changeSeat(postId, userId, join) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [[now]] = await connection.execute('SELECT * FROM lfg_posts WHERE id = ? FOR UPDATE', [postId]);
        const [[seat]] = await connection.execute('SELECT id FROM lfg_participants WHERE lfg_id = ? AND user_id = ?', [postId, userId]);
        const no = join
            ? (seat ? '❌ You are already in this group!' : now.status !== 'open' || now.current_players >= now.max_players ? '❌ This group is full!' : null)
            : (seat ? null : '❌ You are not in this group!');
        if (no) { await connection.rollback(); return { no }; }
        const count = now.current_players + (join ? 1 : -1);
        if (join) await connection.execute('INSERT INTO lfg_participants (lfg_id, user_id) VALUES (?, ?)', [postId, userId]);
        else await connection.execute('DELETE FROM lfg_participants WHERE id = ?', [seat.id]);
        await connection.execute('UPDATE lfg_posts SET current_players = ?, status = ? WHERE id = ?', [count, count >= now.max_players ? 'full' : 'open', postId]);
        await connection.commit();
        return { count };
    } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
}

export async function handleButton(interaction) {
    try {
        const messageId = interaction.message.id;

        const [[post]] = await pool.execute(
            'SELECT * FROM lfg_posts WHERE message_id = ?',
            [messageId]
        );

        // 'full' posts stay live: members can still leave and the host can close them.
        const expired = post?.expires_at && new Date(post.expires_at).getTime() <= Date.now();
        if (!post || !LIVE_STATUSES.includes(post.status) || expired) {
            return interaction.reply({ content: '❌ This LFG post is no longer active.', ephemeral: true });
        }

        if (interaction.customId === 'lfg_join') {
            const { no, count } = await changeSeat(post.id, interaction.user.id, true);
            if (no) return interaction.reply({ content: no, ephemeral: true });

            const embed = EmbedBuilder.from(interaction.message.embeds[0]);
            embed.data.fields[0].value = `${count}/${post.max_players}`;
            if (count >= post.max_players) embed.data.fields[1].value = 'Full';
            setRoster(embed, await participantIds(post.id));

            await interaction.update({ embeds: [embed] });
            return interaction.followUp({ content: `✅ You joined the group! (${count}/${post.max_players})`, ephemeral: true });

        } else if (interaction.customId === 'lfg_leave') {
            if (interaction.user.id === post.creator_id) {
                return interaction.reply({ content: '❌ You can\'t leave your own group! Use `/arcade lfg close` instead.', ephemeral: true });
            }

            const { no, count } = await changeSeat(post.id, interaction.user.id, false);
            if (no) return interaction.reply({ content: no, ephemeral: true });

            const embed = EmbedBuilder.from(interaction.message.embeds[0]);
            embed.data.fields[0].value = `${count}/${post.max_players}`;
            embed.data.fields[1].value = 'Open';
            setRoster(embed, await participantIds(post.id));

            await interaction.update({ embeds: [embed] });
            return interaction.followUp({ content: '✅ You left the group.', ephemeral: true });

        } else if (interaction.customId === 'lfg_close') {
            if (interaction.user.id !== post.creator_id) {
                return interaction.reply({ content: '❌ Only the group creator can close this post!', ephemeral: true });
            }

            await pool.execute('UPDATE lfg_posts SET status = "closed" WHERE id = ?', [post.id]);

            const embed = EmbedBuilder.from(interaction.message.embeds[0]);
            embed.setColor(themeColor(interaction.guildId, 'danger'));
            embed.data.fields[1].value = 'Closed';

            const row = ActionRowBuilder.from(interaction.message.components[0]);
            row.components.forEach(button => button.setDisabled(true));

            await interaction.update({ embeds: [embed], components: [row] });
            return interaction.followUp({ content: '✅ LFG post closed.', ephemeral: true });
        }
    } catch (error) {
        console.error('[LFG Button Error]', error);
        return interaction.reply({ content: '❌ An error occurred.', ephemeral: true });
    }
}

// ── Sign-up panel (2026-12-11, a server's World of Warcraft section) ─────────────────────────────────────────────
// A message with one button per activity (Raid / Dungeon / Questing). A button opens a short form (players, start
// time, details); sending it posts the normal LFG card above, pinging the role the button names. Everything the
// buttons need rides in their custom ids (`lfgp:<activity>:<role id or empty>:<game>`), so a panel keeps working
// after restarts with no table of its own. Routed by interactions/handlerRegistry.js ('lfgp:' buttons, 'lfgpm:' forms).

/** The activities a panel button can start, with the form's starting player count (2-25, the slash command's range). */
export const LFG_PANEL_ACTIVITIES = Object.freeze({
    raid: { label: 'Raid', emoji: '⚔️', players: 20 },
    dungeon: { label: 'Dungeon', emoji: '🗝️', players: 5 },
    quest: { label: 'Questing', emoji: '🧭', players: 5 },
});
const GAME_MAX = 60;
const SNOWFLAKE = /^\d{17,20}$/;

/** `lfgp:raid:<roleId>:<game>` (or `lfgpm:` for the form). The game goes last so it may hold a colon. Pure. */
export function lfgPanelId(prefix, activity, roleId, game) {
    return `${prefix}:${activity}:${SNOWFLAKE.test(String(roleId || '')) ? roleId : ''}:${String(game || '').slice(0, GAME_MAX)}`;
}
/** The reverse of lfgPanelId, or null for an id that is not a panel's. Pure. */
export function parseLfgPanelId(customId) {
    const m = /^(lfgpm?):([a-z]+):(\d{17,20})?:(.{1,60})$/s.exec(String(customId || ''));
    if (!m || !Object.hasOwn(LFG_PANEL_ACTIVITIES, m[2])) return null;
    return { prefix: m[1], activity: m[2], roleId: m[3] || null, game: m[4] };
}

/**
 * The panel message as plain JSON (sendable by a client or the REST API).
 * buttons: [{ activity, roleId? }] in the order shown; title, text and colour are optional.
 */
export function buildLfgPanel({ game, buttons, title = null, text = null, color = 0xf8b700 }) {
    const name = String(game || '').trim().slice(0, GAME_MAX);
    if (!name) throw new Error('buildLfgPanel: game is required');
    const list = (buttons || []).filter((b) => Object.hasOwn(LFG_PANEL_ACTIVITIES, b?.activity)).slice(0, 5);
    if (!list.length) throw new Error('buildLfgPanel: at least one known activity');
    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(title || `${name} sign-ups`)
        .setDescription(text || 'Start a group with a button below: say how many players, when, and what you are running. '
            + 'Everyone else joins from the post with **Join**, and the post lists who is in.');
    const row = new ActionRowBuilder().addComponents(list.map((b) => {
        const a = LFG_PANEL_ACTIVITIES[b.activity];
        return new ButtonBuilder().setCustomId(lfgPanelId('lfgp', b.activity, b.roleId, name))
            .setLabel(`Start a ${a.label.toLowerCase()} group`).setEmoji(a.emoji).setStyle(ButtonStyle.Primary);
    }));
    return { embeds: [embed.toJSON()], components: [row.toJSON()] };
}

/** The form's answer for players: a whole number 2-25, or null. Pure. */
export function lfgPlayers(text) {
    const s = String(text ?? '').trim();
    if (!/^\d{1,2}$/.test(s)) return null;
    const n = Number(s);
    return n >= 2 && n <= 25 ? n : null;
}

async function lfgEnabled(guildId) {
    const cfg = await getFeatureConfig('arcade', guildId).catch(() => ({}));
    return !(cfg?.lfg_enabled === false || cfg?.lfg_enabled === 0 || cfg?.lfg_enabled === '0');
}

/** A panel button: open the form for that activity. */
export async function handlePanelButton(interaction) {
    const p = parseLfgPanelId(interaction.customId);
    if (!p || p.prefix !== 'lfgp') return interaction.reply({ content: '❌ This button is out of date.', ephemeral: true });
    if (!(await lfgEnabled(interaction.guildId))) return interaction.reply({ content: '❌ LFG is turned off in this server.', ephemeral: true });
    const a = LFG_PANEL_ACTIVITIES[p.activity];
    const modal = modalForm(lfgPanelId('lfgpm', p.activity, p.roleId, p.game), `${a.label}: ${p.game}`, [
        { id: 'players', label: 'Players', help: 'Including you, from 2 to 25.', value: a.players, max: 2 },
        { id: 'time', label: 'Start time', required: false, placeholder: 'e.g. Tonight 8pm ET, in 30 minutes', max: 100 },
        { id: 'details', label: 'What are you running?', type: 'paragraph', required: false,
            placeholder: 'e.g. Heroic raid, need 2 tanks and a healer', max: 500 },
    ]);
    return interaction.showModal(modal);
}

/** The panel's form was sent: post the LFG card. */
export async function handlePanelModal(interaction) {
    const p = parseLfgPanelId(interaction.customId);
    if (!p || p.prefix !== 'lfgpm') return interaction.reply({ content: '❌ This form is out of date.', ephemeral: true });
    if (!(await lfgEnabled(interaction.guildId))) return interaction.reply({ content: '❌ LFG is turned off in this server.', ephemeral: true });
    const players = lfgPlayers(interaction.fields.getTextInputValue('players'));
    if (!players) return interaction.reply({ content: '❌ Players must be a whole number from 2 to 25.', ephemeral: true });
    // The role it pings and the game ride in the form's id, so it counts only when the panel shows that button.
    if (!openedFrom(interaction, lfgPanelId('lfgp', p.activity, p.roleId, p.game))) {
        return interaction.reply({ content: 'This panel has changed. Press its button again.', ephemeral: true });
    }
    const field = (id) => { try { return interaction.fields.getTextInputValue(id).trim(); } catch { return ''; } };
    return postLfg(interaction, {
        game: p.game,
        activity: p.activity,
        maxPlayers: players,
        description: field('details') || 'No additional details',
        timeStr: field('time') || null,
        pingRoleId: p.roleId,
        separate: true,
    });
}
