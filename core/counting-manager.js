import { EmbedBuilder, MessageFlags } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';
import { namesFor } from './user-resolve.js';
import { evaluateCountExpression } from './counting-math.js';
import { addCurrency, economyStatus } from './economy-manager.js';

export async function handleSetup(interaction) {
    const channel = interaction.options.getChannel('channel');
    const startNum = interaction.options.getInteger('start') || 1;

    // A disabled row must not block re-setup — it's the normal way a channel is retired.
    const [[existing]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ?',
        [interaction.guild.id, channel.id]
    );

    if (existing && existing.is_active) {
        await interaction.reply({
            content: `❌ ${channel} is already set up as a counting channel! Current count: **${existing.current_count}**\n` +
                'Use `/arcade counting setcount` to change the number, or `disable` first.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    // `current_count` holds the LAST number posted, so the next expected is start.
    if (existing) {
        await pool.execute(
            `UPDATE counting_channels
                SET current_count = ?, highest_count = GREATEST(highest_count, ?),
                    last_user_id = NULL, is_active = TRUE
              WHERE guild_id = ? AND channel_id = ?`,
            [startNum - 1, startNum - 1, interaction.guild.id, channel.id]
        );
    } else {
        await pool.execute(
            `INSERT INTO counting_channels (guild_id, channel_id, current_count, highest_count, last_user_id, reset_count, is_active)
             VALUES (?, ?, ?, ?, NULL, 0, TRUE)`,
            [interaction.guild.id, channel.id, startNum - 1, startNum - 1]
        );
    }

    const cfg = await getChannelConfig(interaction.guild.id, channel.id);
    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('✅ Counting Channel Setup')
        .setDescription(`${channel} has been set up as a counting channel!`)
        .addFields(
            { name: '🔢 Next Number', value: `${startNum}`, inline: true },
            { name: '⚙️ Mode', value: describeMode(cfg), inline: false }
        )
        .setTimestamp();

    await interaction.reply({ embeds: [embed] });
}

/** Human-readable summary of a channel's ruleset. */
export function describeMode(cfg) {
    const lines = [
        cfg.fail_mode === 'delete'
            ? '• Wrong number → **deleted**, count never resets'
            : '• Wrong number → **count resets to 0**',
        '• No counting twice in a row',
    ];
    if (cfg.fail_mode === 'delete' && cfg.delete_chatter) lines.push('• Non-numeric chatter is deleted');
    if (cfg.allow_math) lines.push('• Math counts: **1+1**, **2*2** and **(1+2)*3** work out to 2, 4 and 9');
    if (cfg.react_on_valid) lines.push('• Reacts ✅ on a valid count');
    if (cfg.announce_milestones) lines.push('• Announces milestones');
    return lines.join('\n');
}

/** Read a channel's row with its behaviour flags. Returns null when not configured. */
export async function getChannelConfig(guildId, channelId) {
    const [[row]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ?', [guildId, channelId]);
    return row || null;
}

/** Change the ruleset. `fields` keys are validated against a fixed allow-list. */
export async function setMode(guildId, channelId, fields) {
    const ALLOWED = new Set(['fail_mode', 'react_on_valid', 'announce_milestones', 'delete_chatter', 'allow_math']);
    const keys = Object.keys(fields).filter(k => ALLOWED.has(k));
    if (!keys.length) return false;
    const sql = keys.map(k => `${k} = ?`).join(', ');
    const [r] = await pool.execute(
        `UPDATE counting_channels SET ${sql} WHERE guild_id = ? AND channel_id = ?`,
        [...keys.map(k => fields[k]), guildId, channelId]);
    return r.affectedRows > 0;
}

/**
 * Seed the count without resetting stats — used when taking a channel over from another
 * bot at the exact number it left off on.
 */
export async function setCount(guildId, channelId, lastNumber, lastUserId = null) {
    const [r] = await pool.execute(
        `UPDATE counting_channels
            SET current_count = ?, highest_count = GREATEST(highest_count, ?), last_user_id = ?
          WHERE guild_id = ? AND channel_id = ?`,
        [lastNumber, lastNumber, lastUserId, guildId, channelId]);
    return r.affectedRows > 0;
}

export async function handleDisable(interaction) {
    const channel = interaction.options.getChannel('channel');

    const [[existing]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ? AND is_active = TRUE',
        [interaction.guild.id, channel.id]
    );

    if (!existing) {
        await interaction.reply({
            content: `❌ ${channel} is not set up as a counting channel.`,
            ephemeral: true
        });
        return;
    }

    await pool.execute(
        'UPDATE counting_channels SET is_active = FALSE WHERE guild_id = ? AND channel_id = ?',
        [interaction.guild.id, channel.id]
    );

    await interaction.reply({
        content: `✅ Counting has been disabled in ${channel}.`,
        ephemeral: false
    });
}

export async function handleReset(interaction) {
    const channel = interaction.options.getChannel('channel') || interaction.channel;

    const [[existing]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ? AND is_active = TRUE',
        [interaction.guild.id, channel.id]
    );

    if (!existing) {
        await interaction.reply({
            content: `❌ ${channel} is not set up as a counting channel.`,
            ephemeral: true
        });
        return;
    }

    await pool.execute(
        `UPDATE counting_channels
         SET current_count = 0, last_user_id = NULL, reset_count = reset_count + 1
         WHERE guild_id = ? AND channel_id = ?`,
        [interaction.guild.id, channel.id]
    );

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle('🔄 Count Reset')
        .setDescription(`The count in ${channel} has been manually reset by ${interaction.user}!`)
        .addFields(
            { name: 'Previous Count', value: `${existing.current_count}`, inline: true },
            { name: 'New Count', value: `0`, inline: true },
            { name: 'Total Resets', value: `${existing.reset_count + 1}`, inline: true }
        )
        .setTimestamp();

    await interaction.reply({ embeds: [embed] });
}

export async function handleStats(interaction) {
    const channel = interaction.options.getChannel('channel') || interaction.channel;

    const [[stats]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ?',
        [interaction.guild.id, channel.id]
    );

    if (!stats) {
        await interaction.reply({
            content: `❌ ${channel} is not set up as a counting channel.`,
            ephemeral: true
        });
        return;
    }

    // Get top contributors
    const [contributors] = await pool.execute(
        `SELECT user_id, valid_counts, invalid_counts
         FROM counting_stats
         WHERE guild_id = ? AND channel_id = ?
         ORDER BY valid_counts DESC
         LIMIT 5`,
        [interaction.guild.id, channel.id]
    );
    await interaction.deferReply();

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`🔢 Counting Statistics - ${channel.name}`)
        .addFields(
            { name: '📊 Current Count', value: `${stats.current_count}`, inline: true },
            { name: '🏆 Highest Count', value: `${stats.highest_count}`, inline: true },
            { name: '🔄 Total Resets', value: `${stats.reset_count}`, inline: true },
            { name: '✅ Status', value: stats.is_active ? '🟢 Active' : '🔴 Inactive', inline: true }
        );

    if (stats.last_user_id) {
        embed.addFields({ name: '👤 Last Counter', value: `<@${stats.last_user_id}>`, inline: true });
    }

    if (contributors.length > 0) {
        let contributorsText = '';
        const name = await namesFor(interaction.guild, interaction.client, contributors.map((c) => c.user_id));
        for (let i = 0; i < contributors.length; i++) {
            const username = name(contributors[i].user_id);
            const accuracy = contributors[i].valid_counts + contributors[i].invalid_counts > 0
                ? Math.round((contributors[i].valid_counts / (contributors[i].valid_counts + contributors[i].invalid_counts)) * 100)
                : 0;

            contributorsText += `${i + 1}. **${username}** - ${contributors[i].valid_counts} counts (${accuracy}% accuracy)\n`;
        }
        embed.addFields({ name: '🌟 Top Contributors', value: contributorsText, inline: false });
    }

    embed.setFooter({ text: `Channel ID: ${channel.id}` });
    embed.setTimestamp();

    await interaction.editReply({ embeds: [embed] });
}

export async function handleLeaderboard(interaction) {
    const channel = interaction.options.getChannel('channel') || interaction.channel;

    const [[channelData]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ?',
        [interaction.guild.id, channel.id]
    );

    if (!channelData) {
        await interaction.reply({
            content: `❌ ${channel} is not set up as a counting channel.`,
            ephemeral: true
        });
        return;
    }

    const [topCounters] = await pool.execute(
        `SELECT user_id, valid_counts, invalid_counts, longest_streak, current_streak
         FROM counting_stats
         WHERE guild_id = ? AND channel_id = ?
         ORDER BY valid_counts DESC
         LIMIT 10`,
        [interaction.guild.id, channel.id]
    );

    if (topCounters.length === 0) {
        await interaction.reply({
            content: '❌ No counting statistics available yet!',
            ephemeral: true
        });
        return;
    }

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle(`🏆 Counting Leaderboard - ${channel.name}`)
        .setDescription('Top 10 counters in this channel');

    let description = '';
    await interaction.deferReply();
    const name = await namesFor(interaction.guild, interaction.client, topCounters.map((c) => c.user_id));
    for (let i = 0; i < topCounters.length; i++) {
        const username = name(topCounters[i].user_id);
        const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
        const accuracy = topCounters[i].valid_counts + topCounters[i].invalid_counts > 0
            ? Math.round((topCounters[i].valid_counts / (topCounters[i].valid_counts + topCounters[i].invalid_counts)) * 100)
            : 0;

        description += `${medal} **${username}**\n`;
        description += `   📊 ${topCounters[i].valid_counts} counts | 💯 ${accuracy}% accuracy | 🔥 ${topCounters[i].longest_streak} streak\n`;
    }

    embed.setDescription(description);
    embed.setFooter({ text: `Total counters: ${topCounters.length} | Current count: ${channelData.current_count}` });

    await interaction.editReply({ embeds: [embed] });
}

/*
 * Numbers are judged in the order they were posted. One with a picture next to it goes through the moderation checks first
 * (core/game-move.js), and those can take seconds: without this the next number would be wrong in the meantime and end the
 * count.
 */
const lastTurn = new Map();   // channel id -> resolves when the newest number that waits or is being checked is through
const turnOf = new WeakMap(); // message -> { before, done }

function takeTurn(message) {
    const channelId = message.channel.id, before = lastTurn.get(channelId);
    let done;
    const turn = new Promise((resolve) => { done = resolve; }).then(() => before);
    setTimeout(done, 20_000).unref?.(); // a check that hangs does not hold up the game
    lastTurn.set(channelId, turn);
    turn.then(() => { if (lastTurn.get(channelId) === turn) lastTurn.delete(channelId); });
    turnOf.set(message, { before, done });
    return turnOf.get(message);
}

/** Before the checks: the numbers posted after this message wait until releaseCount(message). */
export async function holdCount(message) {
    if (!/\d/.test(message.content)) return;
    const channel = await getChannelConfig(message.guild.id, message.channel.id).catch(() => null);
    if (channel?.is_active) takeTurn(message);
}

/** After it: it counted, was removed, or was no number after all. */
export function releaseCount(message) {
    turnOf.get(message)?.done();
}

// Message handler for counting
export async function handleMessage(message) {
    if (message.author.bot) return false;
    if (!message.guild) return false;

    const [[channel]] = await pool.execute(
        'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ? AND is_active = TRUE',
        [message.guild.id, message.channel.id]
    );
    if (!channel) return false;

    const deleteMode = channel.fail_mode === 'delete';
    const content = message.content.trim();
    const numberMatch = content.match(/^(\d+)$/);
    // A plain number is always a count. With math on, a whole message that is an expression ("2*2")
    // counts as what it equals. Anything that is not exactly a whole number >= 0 is chatter, so a date
    // such as 12-25 or "1/2" is never mistaken for a wrong count.
    const mathNumber = !numberMatch && channel.allow_math ? evaluateCountExpression(content) : null;

    if (!numberMatch && mathNumber === null) {
        // Chatter. Legacy mode ignores it; delete mode may sweep it if configured.
        if (deleteMode && channel.delete_chatter) {
            await message.delete().catch(() => {});
            return true;
        }
        return false;
    }

    const number = numberMatch ? parseInt(numberMatch[1], 10) : mathNumber;
    const turn = turnOf.get(message) ?? (lastTurn.has(message.channel.id) ? takeTurn(message) : null);
    if (!turn) return judgeNumber(message, channel, number);
    await turn.before;
    try {
        const now = await getChannelConfig(message.guild.id, message.channel.id);
        return now?.is_active ? await judgeNumber(message, now, number) : false;
    } finally {
        turn.done();
    }
}

/** A number in a counting channel: the next one, or a bad count. */
async function judgeNumber(message, channel, number) {
    const deleteMode = channel.fail_mode === 'delete';
    const expectedNumber = Number(channel.current_count) + 1;
    const sameUser = channel.last_user_id === message.author.id;
    const wrong = number !== expectedNumber;

    if (wrong || sameUser) {
        // Targeted anti-sabotage: a named griefer posting a named number OUT OF TURN (wrong number,
        // not merely a double-post of the right one) is removed from the channel, and the count is
        // PROTECTED (not reset) rather than rewarding the sabotage.
        if (wrong && await enforceSabotageGuard(message, channel, number)) return true;
        return handleBadCount(message, channel, { number, expectedNumber, sameUser, deleteMode });
    }

    // Correct. Guard the advance on the count we read: two people posting `expected` at the
    // same moment must not both succeed, or the count would advance once for two ✅.
    const [adv] = await pool.execute(
        `UPDATE counting_channels
            SET current_count = ?, highest_count = GREATEST(highest_count, ?), last_user_id = ?
          WHERE guild_id = ? AND channel_id = ? AND current_count = ?
            AND (last_user_id IS NULL OR last_user_id <> ?)`,
        [number, number, message.author.id, message.guild.id, message.channel.id,
         channel.current_count, message.author.id]
    );
    if (adv.affectedRows !== 1) {
        // Someone beat us to this number by microseconds — treat it as a bad count.
        const [[fresh]] = await pool.execute(
            'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ?',
            [message.guild.id, message.channel.id]);
        return handleBadCount(message, fresh || channel, {
            number, expectedNumber: Number(fresh?.current_count ?? channel.current_count) + 1,
            sameUser: false, deleteMode,
        });
    }

    if (channel.react_on_valid) await message.react('✅').catch(() => {});
    await updateCountingStats(message.guild.id, message.channel.id, message.author.id, true, number);

    if (channel.announce_milestones && isMilestone(number)) {
        const milestoneEmbed = new EmbedBuilder()
            .setColor(themeColor(message.guild?.id, 'warning'))
            .setTitle('🎉 Milestone Reached!')
            .setDescription(`Congratulations! You've reached **${number}**!`)
            .setTimestamp();
        await message.channel.send({ embeds: [milestoneEmbed] }).catch(() => {});

        try {
            if (await economyStatus(message.guild.id) === 'enabled') {
                await addCurrency(message.guild.id, message.author.id, number, `Counting milestone ${number}`);
                await message.channel.send(`💰 ${message.author} earned **${number} coins** for reaching the milestone!`).catch(() => {});
            }
        } catch (error) {
            logger.error('[Counting] The milestone reward was not paid', { error: error.message, guildId: message.guild.id, number });
        }

        if (number > Number(channel.highest_count)) {
            const recordEmbed = new EmbedBuilder()
                .setColor(themeColor(message.guild?.id, 'success'))
                .setTitle('🏆 NEW RECORD!')
                .setDescription(`A new counting record has been set: **${number}**!`)
                .setFooter({ text: `Previous record: ${channel.highest_count}` })
                .setTimestamp();
            await message.channel.send({ embeds: [recordEmbed] }).catch(() => {});
        }
    }
    return true;
}

/**
 * Targeted anti-sabotage. A moderator has named (guild, channel, user, numbers) in
 * counting_sabotage_guards because that user deliberately posts those numbers out of turn to reset
 * the count for everyone. When it happens we DON'T reset (that is exactly what they want): we delete
 * the message and permanently revoke their access to the channel.
 *
 * Only fires for the named user, the named channel, and a named number that is genuinely out of turn
 * (the caller only reaches here on a wrong/double count) — so posting `6` when 6 is actually next is
 * never punished. Returns true when it handled (and blocked); false to fall through to normal handling.
 */
async function enforceSabotageGuard(message, channel, number) {
    let guard;
    try {
        const [[row]] = await pool.execute(
            'SELECT numbers FROM counting_sabotage_guards WHERE guild_id = ? AND channel_id = ? AND user_id = ? AND enabled = 1',
            [message.guild.id, message.channel.id, message.author.id]);
        guard = row;
    } catch {
        return false; // table not present in this deployment — behave as before
    }
    if (!guard) return false;

    const blocked = new Set(String(guard.numbers).split(',').map(s => s.trim()).filter(Boolean));
    if (!blocked.has(String(number))) return false;

    const reason = `Counting sabotage: posted ${number} out of turn`;
    await message.delete().catch(() => {});

    try {
        await message.channel.permissionOverwrites.edit(message.author.id, {
            ViewChannel: false, SendMessages: false, AddReactions: false,
            SendMessagesInThreads: false, CreatePublicThreads: false, CreatePrivateThreads: false,
        }, { reason });
    } catch (e) {
        logger.error(`[counting] could not revoke ${message.author.id}'s access to ${message.channel.id}: ${e.message}`,
            { category: 'counting', guildId: message.guild.id });
    }

    await pool.execute(
        `UPDATE counting_sabotage_guards SET triggered_count = triggered_count + 1, last_triggered_at = CURRENT_TIMESTAMP
          WHERE guild_id = ? AND channel_id = ? AND user_id = ?`,
        [message.guild.id, message.channel.id, message.author.id]).catch(() => {});

    await message.channel.send(
        `🚫 <@${message.author.id}> has been **permanently removed from this channel** for deliberately sabotaging ` +
        `the count — posting **${number}** out of turn. That's enough of that.`).catch(() => {});

    logger.warn(`[counting] sabotage block — ${message.author.id} posted ${number} out of turn in ${message.channel.id}; access revoked`,
        { category: 'counting', guildId: message.guild.id, userId: message.author.id, number });
    return true;
}

/**
 * A wrong number, or a double-count.
 *   delete mode → remove the message; the count is untouched and anyone may retry.
 *   reset mode  → wipe the count and say so (the original behaviour).
 */
async function handleBadCount(message, channel, { number, expectedNumber, sameUser, deleteMode }) {
    await updateCountingStats(message.guild.id, message.channel.id, message.author.id, false, Number(channel.current_count));

    if (deleteMode) {
        // Silent by design: no reply, no reaction, no reset. Deleting is the whole feedback.
        await message.delete().catch(() => {});
        return true;
    }

    await message.react('❌').catch(() => {});
    await pool.execute(
        'UPDATE counting_channels SET current_count = 0, last_user_id = NULL, reset_count = reset_count + 1 WHERE guild_id = ? AND channel_id = ?',
        [message.guild.id, message.channel.id]
    );

    const resetEmbed = new EmbedBuilder()
        .setColor(themeColor(message.guild?.id, 'danger'))
        .setTitle('🔄 Count Reset!')
        .setDescription(sameUser
            ? `${message.author} counted twice in a row! Count reset to **0**.`
            : 'Wrong number! Count reset to **0**.')
        .addFields(
            { name: 'Failed At', value: `${channel.current_count}`, inline: true },
            { name: 'Expected', value: `${expectedNumber}`, inline: true },
            { name: 'Got', value: `${number}`, inline: true },
            { name: 'Next Number', value: '1', inline: true }
        )
        .setTimestamp();
    await message.channel.send({ embeds: [resetEmbed] }).catch(() => {});
    return true;
}

/**
 * Check if a number is a milestone worth announcing
 * Milestones: 25, 50, 100, 200, 500, 1000, 2000, 5000, 10000, etc.
 */
function isMilestone(number) {
    if (number < 25) return false;

    // Check against milestone pattern: 25, 50, then multiples of 100, 200, 500
    const milestones = [25, 50];

    // Generate milestones: 100, 200, 500, 1000, 2000, 5000, 10000, etc.
    for (let multiplier = 1; multiplier <= 1000000; multiplier *= 10) {
        milestones.push(100 * multiplier);
        milestones.push(200 * multiplier);
        milestones.push(500 * multiplier);
    }

    return milestones.includes(number);
}

async function updateCountingStats(guildId, channelId, userId, wasValid, countReached) {
    try {
        const [[stats]] = await pool.execute(
            'SELECT * FROM counting_stats WHERE guild_id = ? AND channel_id = ? AND user_id = ?',
            [guildId, channelId, userId]
        );

        if (stats) {
            const newStreak = wasValid ? stats.current_streak + 1 : 0;
            const newLongest = Math.max(newStreak, stats.longest_streak);

            await pool.execute(
                `UPDATE counting_stats
                 SET valid_counts = valid_counts + ?,
                     invalid_counts = invalid_counts + ?,
                     current_streak = ?,
                     longest_streak = ?,
                     highest_count_reached = GREATEST(highest_count_reached, ?)
                 WHERE guild_id = ? AND channel_id = ? AND user_id = ?`,
                [wasValid ? 1 : 0, wasValid ? 0 : 1, newStreak, newLongest, countReached, guildId, channelId, userId]
            );
        } else {
            await pool.execute(
                `INSERT INTO counting_stats (guild_id, channel_id, user_id, valid_counts, invalid_counts, current_streak, longest_streak, highest_count_reached)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [guildId, channelId, userId, wasValid ? 1 : 0, wasValid ? 0 : 1, wasValid ? 1 : 0, wasValid ? 1 : 0, countReached]
            );
        }
    } catch (error) {
        logger.error('[Counting] Error updating stats:', { error: error.message });
    }
}
