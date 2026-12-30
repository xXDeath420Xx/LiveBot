import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import pool from '../../utils/db.js';
import { importTwitchSchedule } from '../../core/event-schedule-twitch.js';
import { getEventScheduleManager, refreshEventSchedule } from '../../jobs/event-schedule-checker.js';
import { eventColumns, eventForm, saveEvent, zoneOf } from '../../core/event-schedule-helpers.js';
import { formatTimeInZone, getGuildTimezone } from '../../utils/guild-timezone.js';
import { DEFAULT_CATEGORIES } from '../../migrations/117_event_schedules.js';
import { themeColor } from '../../core/guild-theme.js';

const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function requireAdmin(interaction) {
    return interaction.member?.permissions?.has(PermissionFlagsBits.Administrator);
}

function parseTime(time) {
    const m = String(time).trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return { hh, mm };
}

function parseDate(date) {
    const m = String(date).trim().match(/^(\d{1,2})-(\d{1,2})$/);
    if (!m) return null;
    const mo = parseInt(m[1], 10);
    const da = parseInt(m[2], 10);
    // 2024 is a leap year: 02-29 is a date, 02-30 is not.
    if (mo < 1 || mo > 12 || da < 1 || new Date(Date.UTC(2024, mo - 1, da)).getUTCMonth() !== mo - 1) return null;
    return { month: mo, day: da };
}

/** When an event is, in words: a one-off in the reader's own time, a weekly one on the server's clock. */
function whenText(event, tz) {
    const f = eventForm(event, tz);
    if (f.weekly) return `every ${DOW_NAMES[f.dow] || '?'}${f.time ? ` at ${f.time} (${tz.replace(/_/g, ' ')})` : ', time not known yet'}`;
    if (!event.start_time) return 'no time set';
    const at = new Date(typeof event.start_time === 'string' ? `${event.start_time.replace(' ', 'T')}Z` : event.start_time);
    return event.all_day ? `${formatTimeInZone(at, 'UTC', { dateStyle: 'long' })}, time not known yet` : `<t:${Math.floor(at.getTime() / 1000)}:F>`;
}

async function resolveCategoryId(guildId, name) {
    if (!name) return null;
    const [rows] = await pool.execute(
        'SELECT id FROM event_schedule_categories WHERE guild_id=? AND LOWER(name)=LOWER(?) LIMIT 1',
        [guildId, name]
    );
    return rows.length ? rows[0].id : null;
}

export async function handleAdd(interaction) {
    const guildId = interaction.guild.id;
    const title = interaction.options.getString('title');
    const time = interaction.options.getString('time');
    const recurrence = interaction.options.getString('recurrence');
    const dateStr = interaction.options.getString('date');
    const dayStr = interaction.options.getString('day');
    const duration = interaction.options.getInteger('duration') || 60;
    const categoryName = interaction.options.getString('category');
    const emoji = interaction.options.getString('emoji');

    // Time is optional: without it the event shows on its day as "Time TBD".
    const t = time ? parseTime(time) : null;
    if (time && !t) {
        return interaction.reply({ content: 'That time cannot be read. Use HH:MM on a 24-hour clock, for example 19:30, or leave it out when it is not known yet.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });

    const weekly = recurrence !== 'once';
    let date = null;
    if (!weekly) {
        if (!dateStr) return interaction.editReply({ content: 'One-off events require a `date` (MM-DD).' });
        date = parseDate(dateStr);
        if (!date) return interaction.editReply({ content: 'Invalid date. Use MM-DD (e.g., 03-15).' });
    } else if (dayStr === null || dayStr === undefined) {
        return interaction.editReply({ content: 'Weekly events require a `day` of the week.' });
    } else if (!/^[0-6]$/.test(String(dayStr))) {
        return interaction.editReply({ content: 'Invalid day of week.' });
    }

    const tz = zoneOf(await getGuildTimezone(guildId));   // times are typed on the server's clock
    const cols = eventColumns({ weekly, dow: dayStr, date, time: t, minutes: duration }, tz);
    await saveEvent(pool, { guildId, userId: interaction.user.id, category_id: await resolveCategoryId(guildId, categoryName), title, emoji: emoji || null, ...cols });
    return interaction.editReply({ content: `Added **${title}**: ${whenText(cols, tz)}.` });
}

export async function handleList(interaction) {
    const guildId = interaction.guild.id;
    await interaction.deferReply({ ephemeral: true });

    const [rows] = await pool.execute(
        `SELECT e.*, c.name AS category_name
         FROM event_schedule_events e
         LEFT JOIN event_schedule_categories c ON c.id = e.category_id
         WHERE e.guild_id=? AND e.user_id=?
         ORDER BY e.id`,
        [guildId, interaction.user.id]
    );

    if (!rows.length) {
        return interaction.editReply({ content: 'You have no events on the schedule board. Add one with `/engage events add`.' });
    }

    const tz = zoneOf(await getGuildTimezone(guildId));
    const lines = rows.map(r => {
        const when = whenText(r, tz);
        const cat = r.category_name ? ` [${r.category_name}]` : '';
        return `**#${r.id}** — ${r.title}${cat} (${when})`;
    });

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle('Your Scheduled Events')
        .setDescription(lines.join('\n').slice(0, 4000))
        .setFooter({ text: 'Remove with /engage events remove id:<id>' });

    return interaction.editReply({ embeds: [embed] });
}

export async function handleRemove(interaction) {
    const guildId = interaction.guild.id;
    const id = interaction.options.getInteger('id');
    await interaction.deferReply({ ephemeral: true });

    const [result] = await pool.execute(
        'DELETE FROM event_schedule_events WHERE guild_id=? AND user_id=? AND id=?',
        [guildId, interaction.user.id, id]
    );

    if (result.affectedRows > 0) {
        return interaction.editReply({ content: `Removed event #${id}.` });
    }
    return interaction.editReply({ content: `Event #${id} not found, or it isn't yours.` });
}

export async function handleTwitchSync(interaction) {
    const guildId = interaction.guild.id;
    const username = interaction.options.getString('username');
    await interaction.deferReply({ ephemeral: true });

    try {
        const { imported, twitchUsername } = await importTwitchSchedule(guildId, interaction.user.id, username);
        getEventScheduleManager()?.syncGuild(guildId).catch(() => {});
        return interaction.editReply({
            content: `Imported **${imported}** scheduled segment(s) from Twitch (**${twitchUsername}**).`
        });
    } catch (error) {
        return interaction.editReply({ content: `Twitch sync failed: ${error.message}` });
    }
}

export async function handleSetup(interaction) {
    if (!requireAdmin(interaction)) {
        return interaction.reply({ content: 'Administrator required.', ephemeral: true });
    }
    const guildId = interaction.guild.id;
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const mode = interaction.options.getString('mode');

    if (!channel?.isTextBased?.()) {
        return interaction.reply({ content: 'The board channel must be a text channel.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });

    await pool.execute(
        `INSERT INTO event_schedule_config (guild_id, is_enabled, channel_id, mode)
         VALUES (?, 1, ?, ?)
         ON DUPLICATE KEY UPDATE is_enabled=1, channel_id=VALUES(channel_id), mode=COALESCE(VALUES(mode), mode)`,
        [guildId, channel.id, mode || 'combined']
    );

    // Seed default categories if none exist for this guild.
    const [cats] = await pool.execute(
        'SELECT COUNT(*) AS cnt FROM event_schedule_categories WHERE guild_id=?',
        [guildId]
    );
    if (!cats[0].cnt) {
        for (const c of DEFAULT_CATEGORIES) {
            await pool.execute(
                'INSERT INTO event_schedule_categories (guild_id, name, emoji, color, sort_order) VALUES (?,?,?,?,?)',
                [guildId, c.name, c.emoji, c.color, c.sort_order]
            );
        }
    }

    refreshEventSchedule(guildId).catch(() => {});
    return interaction.editReply({
        content: `Schedule board enabled in ${channel} (mode: **${mode || 'combined'}**).`
    });
}

export async function handleCategory(interaction) {
    if (!requireAdmin(interaction)) {
        return interaction.reply({ content: 'Administrator required.', ephemeral: true });
    }
    const guildId = interaction.guild.id;
    const name = interaction.options.getString('name');
    const emoji = interaction.options.getString('emoji');
    const color = interaction.options.getString('color') || '#3498DB';

    await interaction.deferReply({ ephemeral: true });

    const [maxRows] = await pool.execute(
        'SELECT COALESCE(MAX(sort_order), -1) AS mx FROM event_schedule_categories WHERE guild_id=?',
        [guildId]
    );
    const sortOrder = (maxRows[0].mx ?? -1) + 1;

    await pool.execute(
        'INSERT INTO event_schedule_categories (guild_id, name, emoji, color, sort_order) VALUES (?,?,?,?,?)',
        [guildId, name, emoji || null, color, sortOrder]
    );

    return interaction.editReply({ content: `Added category **${name}**${emoji ? ` ${emoji}` : ''} (${color}).` });
}

export async function handleMode(interaction) {
    if (!requireAdmin(interaction)) {
        return interaction.reply({ content: 'Administrator required.', ephemeral: true });
    }
    const guildId = interaction.guild.id;
    const mode = interaction.options.getString('mode');
    await interaction.deferReply({ ephemeral: true });

    const [result] = await pool.execute(
        'UPDATE event_schedule_config SET mode=? WHERE guild_id=?',
        [mode, guildId]
    );

    if (result.affectedRows === 0) {
        return interaction.editReply({ content: 'No schedule board configured yet. Run `/engage events setup` first.' });
    }
    refreshEventSchedule(guildId).catch(() => {});
    return interaction.editReply({ content: `Board layout mode set to **${mode}**.` });
}

export async function handleDisable(interaction) {
    if (!requireAdmin(interaction)) {
        return interaction.reply({ content: 'Administrator required.', ephemeral: true });
    }
    const guildId = interaction.guild.id;
    await interaction.deferReply({ ephemeral: true });

    const [result] = await pool.execute(
        'UPDATE event_schedule_config SET is_enabled=0 WHERE guild_id=?',
        [guildId]
    );

    if (result.affectedRows === 0) {
        return interaction.editReply({ content: 'No schedule board configured yet.' });
    }
    return interaction.editReply({ content: 'Schedule board disabled. Events are preserved.' });
}

export async function handleRefresh(interaction) {
    if (!requireAdmin(interaction)) {
        return interaction.reply({ content: 'Administrator required.', ephemeral: true });
    }
    const guildId = interaction.guild.id;
    await interaction.deferReply({ ephemeral: true });

    await refreshEventSchedule(guildId).catch(() => {});   // best-effort: the 5-minute pass tries again

    return interaction.editReply({ content: 'Refreshing the schedule board…' });
}
