import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { TEAM_SYNC_MINUTE, syncAllTeams } from '../../jobs/team-sync-scheduler.js';
import {
    syncTwitchTeam, excludeStreamer, removeTeamExclusion, listTeamExclusions,
} from '../../core/team-sync.js';
import { normaliseLogin } from '../../core/team-sync-exclusions.js';
import pool from '../../utils/db.js';
import { themeColor } from '../../core/guild-theme.js';
import { isSuperAdmin } from '../../utils/constants.js';

/** The teams of every server are for the bot owner. Anybody else sees and checks the teams their own server follows. */
const everywhere = (interaction) => isSuperAdmin(interaction.user.id);

/** Teams this person may work with, by name; `typed`: only those containing it. */
async function teamsFor(interaction, { typed = '', limit = 100 } = {}) {
    const all = everywhere(interaction);
    const [teams] = await pool.execute(
        `SELECT id, guild_id, team_name FROM twitch_teams WHERE LOWER(team_name) LIKE ?${all ? '' : ' AND guild_id = ?'} ORDER BY team_name LIMIT ${Number(limit)}`,
        all ? [`%${typed.toLowerCase()}%`] : [`%${typed.toLowerCase()}%`, interaction.guildId]
    );
    return teams;
}

/** "maples: 2 new members, 1 left" */
function teamLine(team, result) {
    const n = (count, one, many) => (count ? `${count} ${count === 1 ? one : many}` : null);
    if (!result.success) return `**${team.team_name}**: Twitch did not answer for this team. It is tried again every hour.`;
    return `**${team.team_name}**: ${[n(result.added, 'new member', 'new members'), n(result.removed, 'left', 'left')].filter(Boolean).join(', ') || 'no changes'}`;
}

const NO_TEAMS = 'This server does not follow a Twitch team. Add one on the Stream teams page of the dashboard.';

export async function handleAutocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    if (focused.name === 'streamer') return autocompleteStreamer(interaction, String(focused.value || '').toLowerCase());

    try {
        const teams = await teamsFor(interaction, { typed: String(focused.value || ''), limit: 25 });
        await interaction.respond(teams.map(team => ({ name: team.team_name, value: team.id.toString() })));
    } catch (error) {
        logger.error('[TeamSync Command] Autocomplete error:', { error: error.message });
        await interaction.respond([]).catch(() => {});
    }
}

/** Check these teams now, one after the other, and say what changed. */
async function checkNow(interaction, teams) {
    const lines = [];
    let ok = true;
    for (const team of teams) {
        const result = await syncTwitchTeam(team.id, interaction.client);
        ok &&= result.success;
        lines.push(teamLine(team, result));
    }
    await interaction.editReply({
        embeds: [new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, ok ? 'success' : 'warning'))
            .setTitle(teams.length === 1 ? 'Team checked' : `${teams.length} teams checked`)
            .setDescription(lines.join('\n').slice(0, 4000))],
    });
}

/** /admin teamsync all: every team of this server; for the bot owner, every team of every server. */
export async function handleAll(interaction) {
    await interaction.deferReply({ ephemeral: true });
    try {
        if (!everywhere(interaction)) {
            const teams = await teamsFor(interaction);
            return teams.length ? await checkNow(interaction, teams) : await interaction.editReply(NO_TEAMS);
        }
        const result = await syncAllTeams();
        const failed = result.results.filter(r => !r.success);
        await interaction.editReply({
            embeds: [new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, result.success && !failed.length ? 'success' : 'warning'))
                .setTitle('Teams of every server checked')
                .setDescription([result.message, ...failed.map(r => `${r.team}: ${r.message || 'no reason given'}`)].join('\n').slice(0, 4000))],
        });
    } catch (error) {
        logger.error('[TeamSync Command] Error during sync all:', { error: error.message });
        await interaction.editReply('The teams could not be checked. They are checked every hour anyway.').catch(() => {});
    }
}

/** /admin teamsync team: one of them, picked from the list (its id) or typed. */
export async function handleTeam(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const wanted = interaction.options.getString('team_name').trim();
    try {
        const teams = await teamsFor(interaction, { limit: 1000 });
        const team = teams.find(t => String(t.id) === wanted) || teams.find(t => t.team_name.toLowerCase() === wanted.toLowerCase());
        if (!team) {
            return await interaction.editReply(teams.length && !everywhere(interaction)
                ? `This server does not follow a team called "${wanted.slice(0, 50).replace(/[@`*_~|]/g, '')}". It follows ${teams.slice(0, 20).map(t => `**${t.team_name}**`).join(', ')}.`
                : teams.length ? 'There is no team with that name.' : NO_TEAMS);
        }
        await checkNow(interaction, [team]);
    } catch (error) {
        logger.error('[TeamSync Command] Error syncing team:', { error: error.message });
        await interaction.editReply('That team could not be checked. It is checked every hour anyway.').catch(() => {});
    }
}

/** /admin teamsync status: what this server follows and when it is checked next; for the bot owner, everything. */
export async function handleStatus(interaction) {
    try {
        const all = everywhere(interaction);
        const teams = await teamsFor(interaction, { limit: 1000 });
        const [[members]] = await pool.execute(
            `SELECT COUNT(DISTINCT streamer_id) AS count FROM subscriptions WHERE team_subscription_id IS NOT NULL${all ? '' : ' AND guild_id = ?'}`,
            all ? [] : [interaction.guildId]
        );
        if (!teams.length) return await interaction.reply({ content: NO_TEAMS, ephemeral: true });

        const next = new Date();
        next.setMinutes(TEAM_SYNC_MINUTE, 0, 0);
        if (next <= new Date()) next.setHours(next.getHours() + 1);
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(all ? 'Twitch teams of every server' : 'Twitch teams of this server')
            .addFields(
                all ? { name: 'Teams', value: `${teams.length} in ${new Set(teams.map(t => t.guild_id)).size} servers`, inline: true }
                    : { name: 'Teams', value: teams.map(t => t.team_name).join(', ').slice(0, 1000), inline: true },
                { name: 'Members followed', value: String(members.count), inline: true },
                { name: 'Next check', value: `<t:${Math.floor(next.getTime() / 1000)}:R>, then every hour`, inline: true }
            );
        await interaction.reply({ embeds: [embed], ephemeral: true });
    } catch (error) {
        logger.error('[TeamSync Command] Error getting status:', { error: error.message });
        await interaction.reply({ content: 'The teams could not be read. Try again in a minute.', ephemeral: true }).catch(() => {});
    }
}

/**
 * `streamer` autocomplete: for `exclude`, the team members this server currently tracks; for
 * `include`, this server's own exclusions.
 */
async function autocompleteStreamer(interaction, typed) {
    try {
        const sub = interaction.options.getSubcommand(false);
        let names;
        if (sub === 'include') {
            const [rows] = await pool.execute(
                `SELECT username FROM blacklisted_users
                  WHERE guild_id = ? AND platform = 'twitch' AND username LIKE ?
                  ORDER BY username LIMIT 25`,
                [interaction.guildId, `%${typed}%`]
            );
            names = rows.map(r => r.username);
        } else {
            const [rows] = await pool.execute(
                `SELECT DISTINCT s.username
                   FROM subscriptions sub
                   JOIN streamers s ON s.streamer_id = sub.streamer_id
                   JOIN twitch_teams t ON t.id = sub.team_subscription_id
                  WHERE t.guild_id = ? AND sub.guild_id = ? AND s.platform = 'twitch' AND s.username LIKE ?
                  ORDER BY s.username LIMIT 25`,
                [interaction.guildId, interaction.guildId, `%${typed}%`]
            );
            names = rows.map(r => r.username);
        }
        await interaction.respond(names.map(n => ({ name: n, value: n })));
    } catch (error) {
        logger.error('[TeamSync Command] Streamer autocomplete error:', { error: error.message });
        await interaction.respond([]).catch(() => {});
    }
}

/**
 * /admin teamsync exclude streamer:<login> [reason]
 * Stops every team sync in this server from (re-)adding the streamer, and releases the
 * subscriptions the team sync holds for them here now.
 */
export async function handleExclude(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const raw = interaction.options.getString('streamer', true);
    const reason = interaction.options.getString('reason');
    try {
        const result = await excludeStreamer({ guildId: interaction.guildId, streamer: raw, reason, addedBy: interaction.user.id });
        if (!result.ok) return interaction.editReply({ content: result.error });
        const { login } = result;

        const released = result.deleted + result.detached;
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle(result.alreadyExcluded ? `${login} was already excluded` : `Excluded ${login} from team sync`)
            .setDescription([
                'The hourly team sync will no longer add this streamer to any team in this server, even while they stay on the Twitch team.',
                released
                    ? `Released ${released} team subscription(s) here: ${result.deleted} removed, ${result.detached} kept as this server's own tracking.`
                    : 'They had no team subscriptions in this server.',
                result.confirmed ? null : '⚠️ Twitch did not confirm this account; the exclusion matches the username only.',
            ].filter(Boolean).join('\n\n'))
            .setFooter({ text: 'Undo with /admin teamsync include' })
            .setTimestamp();
        if (reason) embed.addFields({ name: 'Reason', value: reason.slice(0, 255) });
        return interaction.editReply({ embeds: [embed] });
    } catch (error) {
        logger.error('[TeamSync Command] Exclude failed', { guildId: interaction.guildId, error: error.message });
        return interaction.editReply({ content: 'Could not save the exclusion. Please try again.' });
    }
}

/** /admin teamsync include streamer:<login> — lift this server's exclusion. */
export async function handleInclude(interaction) {
    const raw = interaction.options.getString('streamer', true);
    try {
        const result = await removeTeamExclusion(interaction.guildId, raw, interaction.user.id);
        if (result.invalid) {
            return interaction.reply({ content: `\`${raw.slice(0, 50)}\` is not a valid Twitch username.`, ephemeral: true });
        }
        if (!result.removed) {
            return interaction.reply({
                content: result.globalOnly
                    ? `**${normaliseLogin(raw)}** is excluded bot-wide, not just here — only the bot owner can lift that.`
                    : `**${normaliseLogin(raw)}** is not excluded in this server. See \`/admin teamsync excluded\`.`,
                ephemeral: true
            });
        }
        return interaction.reply({
            content: `**${normaliseLogin(raw)}** can be synced again. They will be re-added at the next hourly sync if they are still on the team (or run \`/admin teamsync team\` now).`,
            ephemeral: true
        });
    } catch (error) {
        logger.error('[TeamSync Command] Include failed', { guildId: interaction.guildId, error: error.message });
        return interaction.reply({ content: 'Could not remove the exclusion. Please try again.', ephemeral: true });
    }
}

/** /admin teamsync excluded — this server's exclusions plus bot-wide ones. */
export async function handleExcluded(interaction) {
    try {
        const rows = await listTeamExclusions(interaction.guildId);
        if (!rows.length) {
            return interaction.reply({ content: 'No streamers are excluded from team sync in this server.', ephemeral: true });
        }
        const lines = rows.slice(0, 40).map(r => {
            const scope = r.guild_id ? '' : ' *(bot-wide)*';
            const when = r.blacklisted_at ? ` · <t:${Math.floor(new Date(r.blacklisted_at).getTime() / 1000)}:d>` : '';
            const why = r.reason ? ` — ${String(r.reason).slice(0, 80)}` : '';
            return `• **${r.username}** (${r.platform})${scope}${when}${why}`;
        });
        if (rows.length > 40) lines.push(`…and ${rows.length - 40} more`);
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(`Excluded from team sync (${rows.length})`)
            .setDescription(lines.join('\n').slice(0, 4000))
            .setFooter({ text: '/admin teamsync include streamer:<name> lifts a server exclusion' });
        return interaction.reply({ embeds: [embed], ephemeral: true });
    } catch (error) {
        logger.error('[TeamSync Command] Excluded list failed', { guildId: interaction.guildId, error: error.message });
        return interaction.reply({ content: 'Could not load the exclusion list.', ephemeral: true });
    }
}
