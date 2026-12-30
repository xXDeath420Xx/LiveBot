import cron from '../core/schedule.js';
import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import Colors from '../utils/colors.js';
import { checkThroneNotifications, refreshAllCachedData, getCachedProfile, getCachedWishlist } from '../core/throne-manager.js';

let schedulerTask = null;
let birthdayTask = null;
let spotlightTask = null;
let cycleRunning = false;

/**
 * Start all Throne schedulers
 */
export function startThroneScheduler() {
    if (schedulerTask) {
        logger.warn('[Throne Scheduler] Already running');
        return;
    }

    // Main check — every 2 minutes.
    //
    // Pre-Track-A this was every 10 because each cycle went through Tor + Puppeteer, which
    // spent most of its wall-clock solving the Vercel challenge and provoking the 429s it then
    // had to work around. Track A replaced the Vercel SSR path with direct Firestore + Cloud
    // Functions calls (utils/scrapers/throne-scraper.js), which average ~400 ms per creator
    // from the datacenter — the 10-minute ceiling was pure transport cost. Two minutes is a
    // comfortable headroom at today's tracked-user count; raise if we add dozens of creators.
    schedulerTask = cron.schedule('*/2 * * * *', async () => {
        if (cycleRunning) return;
        cycleRunning = true;
        try {
            await refreshAllCachedData();
            await checkThroneNotifications();
        } catch (error) {
            logger.error('[Throne Scheduler] Error:', { error: error.message });
        } finally {
            cycleRunning = false;
        }
    }, { name: 'throne' });

    // Birthday check — daily at 9 AM
    birthdayTask = cron.schedule('0 9 * * *', async () => {
        try {
            await checkBirthdayReminders();
        } catch (error) {
            logger.error('[Throne Scheduler] Birthday check error:', { error: error.message });
        }
    }, { name: 'throne-birthdays' });

    // Monthly spotlight — 1st of each month at 10 AM
    spotlightTask = cron.schedule('0 10 1 * *', async () => {
        try {
            await postMonthlySpotlights();
        } catch (error) {
            logger.error('[Throne Scheduler] Spotlight error:', { error: error.message });
        }
    }, { name: 'throne-spotlight', again: false });

    // Initial cache refresh after 30 seconds
    setTimeout(async () => {
        if (cycleRunning) return;
        cycleRunning = true;
        try {
            await refreshAllCachedData();
        } catch (error) {
            logger.error('[Throne Scheduler] Initial refresh error:', { error: error.message });
        } finally {
            cycleRunning = false;
        }
    }, 30000);

    logger.info('[Throne Scheduler] Started (main: 2min, birthday: daily 9AM, spotlight: 1st monthly 10AM)');
}

export function stopThroneScheduler() {
    if (schedulerTask) { schedulerTask.stop(); schedulerTask = null; }
    if (birthdayTask) { birthdayTask.stop(); birthdayTask = null; }
    if (spotlightTask) { spotlightTask.stop(); spotlightTask = null; }
    cycleRunning = false;
    logger.info('[Throne Scheduler] Stopped');
}

// ─── Birthday Reminders ──────────────────────────────────────────
/** Every server is reminded of the creators it tracks (throne_notifications, as in the monthly recap), nobody else's. */
export async function checkBirthdayReminders({ db = pool, profileOf = getCachedProfile, wishlistOf = getCachedWishlist, channelOf = findChannel, now = new Date() } = {}) {
    // Get all guilds with birthday_reminder enabled
    const [guilds] = await db.execute(
        'SELECT guild_id, birthday_channel_id, birthday_reminder_days FROM throne_guild_settings WHERE birthday_reminder = 1 AND birthday_channel_id IS NOT NULL'
    );

    for (const guild of guilds) {
        const [tracked] = await db.execute('SELECT DISTINCT throne_username FROM throne_notifications WHERE guild_id = ?', [guild.guild_id]);
        for (const { throne_username } of tracked) {
            const profile = await profileOf(throne_username);

            // Parse birthday (format: "month/day")
            const [month, day] = String(profile?.birthday || '').split('/').map(Number);
            if (!month || !day) continue;

            // Is the birthday exactly that many days away?
            const birthday = new Date(now.getFullYear(), month - 1, day);
            if (birthday < now) birthday.setFullYear(now.getFullYear() + 1);
            const daysUntil = Math.ceil((birthday - now) / 86400000);
            if (daysUntil !== (guild.birthday_reminder_days || 3)) continue;

            // Check if already posted this reminder
            const [existing] = await db.execute(
                "SELECT id FROM throne_notification_log WHERE guild_id = ? AND throne_username = ? AND notification_type = 'birthday_reminder' AND created_at > DATE_SUB(NOW(), INTERVAL 30 DAY) LIMIT 1",
                [guild.guild_id, throne_username]
            );
            if (existing.length > 0) continue;

            const channel = channelOf(guild.guild_id, guild.birthday_channel_id);
            if (!channel) continue;

            const embed = new EmbedBuilder()
                .setColor(0xFF69B4) // Pink
                .setTitle('🎂 Birthday Coming Up!')
                .setDescription(`**${profile.displayName}**'s birthday is in **${daysUntil} day${daysUntil !== 1 ? 's' : ''}**!\nCheck out their wishlist and surprise them with a gift!`)
                .setURL(profile.profileUrl)
                .setTimestamp();

            if (profile.pictureUrl) embed.setThumbnail(profile.pictureUrl);

            const items = await wishlistOf(throne_username);
            if (items.length > 0) {
                embed.addFields({ name: 'Wishlist Items', value: `${items.length} items available`, inline: true });
                const cheapest = items.filter(i => i.isAvailable).reduce((min, i) => (i.priceRaw || Infinity) < (min.priceRaw || Infinity) ? i : min, items[0]);
                if (cheapest) embed.addFields({ name: 'Starting From', value: cheapest.priceFormatted || 'N/A', inline: true });
            }

            try { await channel.send({ embeds: [embed] }); } catch (err) {
                // One server's closed channel must not keep the others from their reminder.
                logger.warn(`[Throne Scheduler] Birthday reminder not posted in guild ${guild.guild_id}: ${err.message}`);
                continue;
            }
            await db.execute(
                "INSERT INTO throne_notification_log (guild_id, throne_username, notification_type, channel_id, details) VALUES (?, ?, 'birthday_reminder', ?, ?)",
                [guild.guild_id, throne_username, guild.birthday_channel_id, JSON.stringify({ daysUntil })]
            );

            logger.info(`[Throne Scheduler] Posted birthday reminder for ${throne_username} in guild ${guild.guild_id}`);
        }
    }
}

// ─── Monthly Spotlight ───────────────────────────────────────────
async function postMonthlySpotlights() {
    const [guilds] = await pool.execute(
        'SELECT guild_id, spotlight_channel_id FROM throne_guild_settings WHERE monthly_spotlight = 1 AND spotlight_channel_id IS NOT NULL'
    );
    if (guilds.length === 0) return;

    // Get last month's gift data
    const lastMonth = new Date();
    lastMonth.setMonth(lastMonth.getMonth() - 1);
    const monthName = lastMonth.toLocaleString('en-US', { month: 'long', year: 'numeric' });

    for (const guild of guilds) {
        const channel = findChannel(guild.guild_id, guild.spotlight_channel_id);
        if (!channel) continue;

        // Get tracked usernames for this guild
        const [tracked] = await pool.execute(
            'SELECT throne_username FROM throne_notifications WHERE guild_id = ?',
            [guild.guild_id]
        );
        if (tracked.length === 0) continue;

        // Count notifications from last month
        const [stats] = await pool.execute(
            `SELECT notification_type, COUNT(*) as cnt FROM throne_notification_log
             WHERE guild_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 1 MONTH)
             GROUP BY notification_type`,
            [guild.guild_id]
        );

        const statMap = {};
        for (const s of stats) statMap[s.notification_type] = s.cnt;

        const embed = new EmbedBuilder()
            .setColor(Colors.THRONE)
            .setTitle(`👑 Throne Monthly Spotlight — ${monthName}`)
            .setDescription(`Here's a recap of Throne activity for **${tracked.length}** tracked user${tracked.length !== 1 ? 's' : ''} this server.`)
            .setTimestamp();

        const fields = [];
        if (statMap.item_added) fields.push({ name: 'New Items', value: `${statMap.item_added}`, inline: true });
        if (statMap.gift_received) fields.push({ name: 'Gifts Received', value: `${statMap.gift_received}`, inline: true });
        if (statMap.contribution) fields.push({ name: 'Contributions', value: `${statMap.contribution}`, inline: true });
        if (statMap.milestone) fields.push({ name: 'Milestones', value: `${statMap.milestone}`, inline: true });

        if (fields.length > 0) {
            embed.addFields(fields);
        } else {
            embed.setDescription(embed.data.description + '\n\nNo throne activity recorded this month.');
        }

        await channel.send({ embeds: [embed] });
        logger.info(`[Throne Scheduler] Posted monthly spotlight in guild ${guild.guild_id}`);
    }
}

function findChannel(guildId, channelId) {
    if (global.botManager?.clients) {
        for (const [, botClient] of global.botManager.allClientEntries()) {
            const guild = botClient.guilds.cache.get(guildId);
            if (guild) { const ch = guild.channels.cache.get(channelId); if (ch) return ch; }
        }
    }
    return null;
}
