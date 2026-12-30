import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import pool from '../../utils/db.js';
import axios from 'axios';
import { themeColor } from '../../core/guild-theme.js';

// "play.example.com" or "play.example.com:25566"
const ADDRESS = /^([a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?)(?::(\d{1,5}))?$/i;
const NO_ADDRESS = 'That is not a server address. Write it like `play.example.com` or `play.example.com:25565`.';

/** Ask mcsrvstat.us about a Minecraft server: free, no account, answers are at most five minutes old. */
async function minecraftStatus(address) {
    const { data } = await axios.get(`https://api.mcsrvstat.us/3/${address}`, { timeout: 10000, headers: { 'User-Agent': 'CertiFriedUtility Discord Bot' } });
    return data;
}

export async function handleMinecraft(interaction) {
    const serverIp = interaction.options.getString('ip').trim();
    if (!ADDRESS.test(serverIp)) return interaction.reply({ content: NO_ADDRESS, ephemeral: true });
    await interaction.deferReply();

    try {
        const data = await minecraftStatus(serverIp);

        if (!data.online) {
            return interaction.editReply({ content: `❌ Server **${serverIp}** is offline or unreachable.` });
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle(`⛏️ ${data.hostname || serverIp}`)
            .addFields(
                { name: '🌐 IP', value: serverIp, inline: true },
                { name: '👥 Players', value: `${data.players.online}/${data.players.max}`, inline: true },
                { name: '📦 Version', value: data.version || 'Unknown', inline: true }
            )
            .setFooter({ text: 'Powered by mcsrvstat.us' })
            .setTimestamp();

        if (data.motd && data.motd.clean) {
            embed.setDescription(`\`\`\`${data.motd.clean.join('\n')}\`\`\``);
        }

        if (data.players.list && data.players.list.length > 0) {
            const playerList = data.players.list.slice(0, 10).join(', ');
            embed.addFields({ name: '👤 Online Players', value: playerList });
        }

        return interaction.editReply({ embeds: [embed] });
    } catch (error) {
        return interaction.editReply({ content: '❌ Failed to check server status. Make sure the IP is correct.' });
    }
}

/** Adding and removing is for staff: the list stands for the whole server. */
function mayNotEdit(interaction) {
    if (interaction.member?.permissions?.has(PermissionFlagsBits.ManageGuild)) return null;
    return interaction.reply({ content: 'You need **Manage Server** to change the list of game servers.', ephemeral: true });
}

export async function handleAdd(interaction) {
    const refused = mayNotEdit(interaction);
    if (refused) return refused;

    const name = interaction.options.getString('name').trim().slice(0, 100);
    const type = interaction.options.getString('type');
    const address = interaction.options.getString('ip').trim().match(ADDRESS);
    if (!address) return interaction.reply({ content: NO_ADDRESS, ephemeral: true });
    await interaction.deferReply({ ephemeral: true });

    try {
        // Without a port none is stored: many Minecraft servers name theirs in their domain.
        const [, serverIp, portStr] = address;
        const port = portStr ? Number(portStr) : null;

        await pool.execute(
            `INSERT INTO game_servers (guild_id, server_name, game_type, server_ip, server_port, last_status)
             VALUES (?, ?, ?, ?, ?, 'unknown')`,
            [interaction.guild.id, name, type, serverIp, port]
        );

        return interaction.editReply({ content: `Added **${name}** (${type}). \`/arcade servers list\` shows it${type === 'minecraft' ? ' with its status' : ''}.`, allowedMentions: { parse: [] } });
    } catch (error) {
        console.error('[Server Command Error]', error);
        return interaction.editReply({ content: '❌ An error occurred while adding the server.', ephemeral: true });
    }
}

export async function handleRemove(interaction) {
    const refused = mayNotEdit(interaction);
    if (refused) return refused;
    await interaction.deferReply({ ephemeral: true });

    const name = interaction.options.getString('name').trim();
    const [result] = await pool.execute('DELETE FROM game_servers WHERE guild_id = ? AND server_name = ?', [interaction.guild.id, name]);
    return interaction.editReply({
        content: result.affectedRows ? `Removed **${name}** from the list.` : `There is no game server called **${name}**. \`/arcade servers list\` shows the names.`,
        allowedMentions: { parse: [] },
    });
}

/** One line of the list. Only Minecraft servers can be asked how they are. */
async function serverLine(s) {
    const address = s.server_port ? `${s.server_ip}:${s.server_port}` : s.server_ip;
    let dot = '⚪', status = 'status not checked for this game';
    if (s.game_type === 'minecraft') {
        const data = await minecraftStatus(address).catch(() => null);
        dot = !data ? '⚪' : data.online ? '🟢' : '🔴';
        status = !data ? 'the status service did not answer' : data.online ? `online, ${data.players?.online ?? 0}/${data.players?.max ?? 0} players` : 'offline';
    }
    return `${dot} **${s.server_name}** (${s.game_type}) · ${status}\n└ ${address}`;
}

export async function handleListServers(interaction) {
    await interaction.deferReply();

    try {
        const [servers] = await pool.execute(
            'SELECT server_name, game_type, server_ip, server_port FROM game_servers WHERE guild_id = ? ORDER BY created_at DESC',
            [interaction.guild.id]
        );

        if (servers.length === 0) {
            return interaction.editReply({ content: 'No game servers are listed. Somebody with Manage Server can add one with `/arcade servers add`.' });
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('🖥️ Game servers')
            .setTimestamp();

        // Twenty entries fill a message.
        const lines = await Promise.all(servers.slice(0, 20).map(serverLine));
        if (servers.length > 20) lines.push(`And ${servers.length - 20} more.`);
        embed.setDescription(lines.join('\n\n').slice(0, 4096));

        return interaction.editReply({ embeds: [embed] });
    } catch (error) {
        console.error('[Server Command Error]', error);
        return interaction.editReply({ content: '❌ An error occurred while listing servers.', ephemeral: true });
    }
}
