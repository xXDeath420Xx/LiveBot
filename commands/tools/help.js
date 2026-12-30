import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { themeColor } from '../../core/guild-theme.js';
import { MOUNTS, slashPath } from '../../core/command-mounts.js';
import { describePath } from '../../core/universal-commands.js';
import { commandType, relPaths } from '../../core/command-registration.js';
import { isScopedCommandAvailable } from '../../core/guild-scoped-access.js';
import { isPersonalCommand } from '../../core/personal-install.js';

// What a member can type: no dropped aliases (core/command-mounts.js), moved commands under their parent's path, and not
// /my, which people have on their own account and not from the server.
const listed = client => [...client.commands.values()].filter(cmd => cmd.data?.name && !MOUNTS[cmd.data.name]?.drop && !isPersonalCommand(cmd.data));

/** The listed commands this server has: a per-server command (/grow, /ban ...) only where it is available. */
async function availableHere(interaction) {
    const out = [];
    for (const cmd of listed(interaction.client)) {
        if (!cmd.guildScoped || await isScopedCommandAvailable(interaction.client, interaction.guildId, cmd.data.name).catch(() => false)) out.push(cmd);
    }
    return out;
}

/**
 * How a command is run (slash/text split, core/command-registration.js): its slash path, or for a text
 * command the words members type as a message ("/owo"), with a short type note.
 */
function labelFor(cmd) {
    const name = cmd.data.name;
    let type = 'slash';
    try { type = commandType(name, cmd); } catch { /* treat as slash */ }
    if (type !== 'text') return { type, label: `/${slashPath(name)}` };
    let json = null;
    try { json = cmd.data.toJSON(); } catch { /* fall through */ }
    const forms = (json ? relPaths(json) : ['']).map(rel => describePath(rel ? `${name} ${rel}` : name).text).filter(Boolean);
    const firsts = [...new Set(forms.map(f => f.split(' ')[0]))];
    return { type, label: forms.length === 1 ? forms[0] : (firsts.length === 1 ? firsts[0] : `/${name}`) };
}
const typeNote = t => (t === 'text' ? ' (text)' : t === 'mixed' ? ' (slash + text)' : '');
/** One subcommand as members run it: "/music play" or "/joke (text)". */
function runFormFor(path) {
    const d = describePath(path);
    return d.slash ? `\`${d.slash}\`` : d.text ? `\`${d.text}\` (text)` : `\`!${path}\``;
}

// Category emojis and descriptions
const CATEGORIES = {
    admin: { emoji: '🛡️', description: 'Server management, moderation & security' },
    community: { emoji: '👥', description: 'Community engagement, social feeds & features' },
    economy: { emoji: '💰', description: 'Virtual currency, shop & pets' },
    fun: { emoji: '🎉', description: 'Entertainment, jokes, memes & casual games' },
    games: { emoji: '🎮', description: 'Interactive games, RPG, Pokemon & trivia' },
    info: { emoji: '🔍', description: 'Lookups — media, weather, crypto & user info' },
    music: { emoji: '🎵', description: 'Music playback & text-to-speech' },
    tools: { emoji: '🔧', description: 'Utilities, productivity & personal tools' }
};

export default {
    category: 'tools',
    data: new SlashCommandBuilder()
        .setName('help')
        .setDescription('Get help with bot commands')
        .addStringOption(option =>
            option
                .setName('command')
                .setDescription('Get detailed help for a specific command')
                .setRequired(false)
                .setAutocomplete(true)
        )
        .addStringOption(option =>
            option
                .setName('category')
                .setDescription('View commands in a specific category')
                .setRequired(false)
                .addChoices(
                    { name: '🛡️ Admin', value: 'admin' },
                    { name: '👥 Community', value: 'community' },
                    { name: '💰 Economy', value: 'economy' },
                    { name: '🎉 Fun', value: 'fun' },
                    { name: '🎮 Games', value: 'games' },
                    { name: '🔍 Info', value: 'info' },
                    { name: '🎵 Music', value: 'music' },
                    { name: '🔧 Tools', value: 'tools' }
                )
        ),

    async autocomplete(interaction) {
        const focusedValue = interaction.options.getFocused().toLowerCase();
        const commands = listed(interaction.client);

        const filtered = commands
            .filter(cmd => cmd.data?.name?.toLowerCase().includes(focusedValue))
            .slice(0, 25)
            .map(cmd => {
                const { type, label } = labelFor(cmd);
                return {
                    name: `${label}${typeNote(type)} - ${cmd.data.description?.substring(0, 50) || 'No description'}`.slice(0, 100),
                    value: cmd.data.name
                };
            });

        await interaction.respond(filtered);
    },

    async execute(interaction) {
        const commandName = interaction.options.getString('command');
        const categoryName = interaction.options.getString('category');

        if (commandName) {
            // Show detailed help for a specific command
            await showCommandHelp(interaction, commandName);
        } else if (categoryName) {
            // Show commands in a category
            await showCategoryHelp(interaction, categoryName);
        } else {
            // Show main help menu
            await showMainHelp(interaction);
        }
    }
};

const titleCase = name => name.charAt(0).toUpperCase() + name.slice(1);
const categoryOf = cmd => String(cmd.category || 'tools').toLowerCase();

function countByCategory(commands) {
    const counts = {};
    for (const cmd of commands) counts[categoryOf(cmd)] = (counts[categoryOf(cmd)] || 0) + 1;
    return counts;
}

/** The category menu. Its id carries who ran /help: their choice changes that message, anyone else gets a private copy. */
function categoryMenu(counts, ownerId, selected = null) {
    return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
        .setCustomId(`help_category_select:${ownerId}`)
        .setPlaceholder('Select a category to explore...')
        .addOptions(
            Object.entries(CATEGORIES)
                .filter(([cat]) => counts[cat] > 0)
                .map(([catName, catInfo]) => ({
                    label: titleCase(catName),
                    description: catInfo.description.substring(0, 50),
                    value: catName,
                    emoji: catInfo.emoji,
                    default: catName === selected
                }))
        ));
}

/**
 * Show the main help menu with all categories
 */
async function showMainHelp(interaction) {
    const commands = await availableHere(interaction);
    const categoryCounts = countByCategory(commands);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle('📚 Bot Help')
        .setDescription(
            `Welcome to **${interaction.client.user.username}**!\n\n` +
            `Use \`/help command:<name>\` for detailed command info\n` +
            `Use \`/help category:<name>\` to browse by category\n\n` +
            `**Slash** commands are in Discord's / menu. **Text** commands are typed as a normal message, ` +
            `for example \`/owo hunt\` or \`/joke\` (\`!\` and the server's other prefixes work too). ` +
            `Can't remember one? \`/run\` searches every typed command and runs it for you.\n\n` +
            `**Available Categories:**`
        )
        .setThumbnail(interaction.client.user.displayAvatarURL({ dynamic: true }))
        .setFooter({ text: `${commands.length} commands available` })
        .setTimestamp();

    // Add category fields
    for (const [catName, catInfo] of Object.entries(CATEGORIES)) {
        const count = categoryCounts[catName] || 0;
        if (count > 0) {
            embed.addFields({
                name: `${catInfo.emoji} ${titleCase(catName)}`,
                value: `${catInfo.description}\n\`${count} command${count !== 1 ? 's' : ''}\``,
                inline: true
            });
        }
    }

    // Add quick links
    embed.addFields({
        name: '🔗 Quick Links',
        value:
            '• `/music` - Music controls\n' +
            '• `/tools tts speak` - Text-to-speech\n' +
            '• `/weather` - Weather info\n' +
            '• `/support` - Support tickets' +
            (commands.some(cmd => cmd.data.name === 'grow') ? '\n• `/grow journal` - Grow journals' : ''),
        inline: false
    });
    // AGPL-3.0 section 13: users who interact with the bot over a network are offered its source.
    embed.addFields({ name: '📜 Source code', value: 'CertiFried is free software (AGPL-3.0-or-later): [github.com/xXDeath420Xx/LiveBot](https://github.com/xXDeath420Xx/LiveBot)', inline: false });

    await interaction.reply({ embeds: [embed], components: [categoryMenu(categoryCounts, interaction.user.id)] });
}

const PER_PAGE = 20;

/**
 * One page of a category: the category menu stays under it, and a category longer than a page has Previous and
 * Next. The ids carry who ran /help, the category and the page, so they keep working after a restart.
 */
async function categoryView(interaction, categoryName, page = 0, ownerId = interaction.user.id) {
    const commands = await availableHere(interaction);
    const name = String(categoryName).toLowerCase();
    const catInfo = CATEGORIES[name] || { emoji: '📁', description: 'Commands' };
    const inCategory = commands.filter(cmd => categoryOf(cmd) === name)
        .sort((a, b) => a.data.name.localeCompare(b.data.name));
    const pages = Math.max(1, Math.ceil(inCategory.length / PER_PAGE));
    const at = Math.min(Math.max(0, Number(page) || 0), pages - 1);

    const lines = inCategory.slice(at * PER_PAGE, (at + 1) * PER_PAGE).map(cmd => {
        const { type, label } = labelFor(cmd);
        return `\`${label}\`${typeNote(type)} - ${cmd.data.description?.substring(0, 60) || 'No description'}`;
    });
    const count = `${inCategory.length} command${inCategory.length === 1 ? '' : 's'} in this category`;
    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`${catInfo.emoji} ${titleCase(name)} Commands`)
        .setDescription(`${catInfo.description}\n\n${lines.join('\n') || 'No commands found in this category.'}`)
        .setFooter({ text: pages > 1 ? `${count} · page ${at + 1} of ${pages}` : count })
        .setTimestamp();

    const components = [categoryMenu(countByCategory(commands), ownerId, name)];
    if (pages > 1) {
        const button = (label, target) => new ButtonBuilder()
            .setCustomId(`help_page:${ownerId}:${name}:${target}`)
            .setLabel(label)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(target < 0 || target >= pages);
        components.push(new ActionRowBuilder().addComponents(button('Previous', at - 1), button('Next', at + 1)));
    }
    return { embeds: [embed], components };
}

/**
 * Show commands in a specific category
 */
async function showCategoryHelp(interaction, categoryName) {
    await interaction.reply(await categoryView(interaction, categoryName));
}

/** Show `category` after a press under /help: in place for the member who ran it, as a private copy for anyone else. */
async function answerPress(interaction, ownerId, category, page) {
    if (ownerId === interaction.user.id) return interaction.update(await categoryView(interaction, category, page));
    return interaction.reply({ ...await categoryView(interaction, category, page), flags: MessageFlags.Ephemeral });
}

/** The category menu under /help. Menus posted before the id carried a member answer with a private copy. */
export async function handleHelpCategorySelect(interaction) {
    await answerPress(interaction, interaction.customId.split(':')[1], interaction.values[0], 0);
}

/** Previous / Next under a category: help_page:<who ran it>:<category>:<page>. */
export async function handleHelpPage(interaction) {
    const [, ownerId, category, page] = interaction.customId.split(':');
    await answerPress(interaction, ownerId, category, page);
}

/**
 * Show detailed help for a specific command
 */
async function showCommandHelp(interaction, commandName) {
    const command = interaction.client.commands.get(commandName);

    if (!command || MOUNTS[commandName]?.drop) {
        return await interaction.reply({
            content: `❌ Command \`/${commandName}\` not found. Use \`/help\` to see all available commands.`,
            ephemeral: true
        });
    }

    const cmdData = command.data;
    const catInfo = CATEGORIES[command.category] || { emoji: '📁', description: 'Command' };
    const { type, label } = labelFor(command);
    const howTo = type === 'text'
        ? 'Text command: type it as a normal message (it is not in the / menu).'
        : type === 'mixed' ? 'Some parts are slash commands, the rest are typed as messages; each one below shows which.'
            : 'Slash command: pick it from the / menu.';

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`${catInfo.emoji} ${label}${typeNote(type)}`)
        .setDescription(`${cmdData.description || 'No description available'}\n${howTo}`)
        .setFooter({ text: `Category: ${command.category || 'tools'}` })
        .setTimestamp();

    // Add subcommands if any
    const subcommands = cmdData.options?.filter(opt => opt.type === 1) || [];
    if (subcommands.length > 0) {
        const subList = subcommands
            .map(sub => `${runFormFor(`${cmdData.name} ${sub.name}`)} - ${sub.description || 'No description'}`)
            .join('\n')
            .slice(0, 1024);
        embed.addFields({
            name: '📋 Subcommands',
            value: subList,
            inline: false
        });
    }

    // Add subcommand groups if any
    const subGroups = cmdData.options?.filter(opt => opt.type === 2) || [];
    if (subGroups.length > 0) {
        for (const group of subGroups) {
            // The run form once per group ("/rpg character", or "/random" for a renamed text group), so a
            // command with ~100 subcommands stays inside Discord's 6,000-character embed limit.
            const first = group.options?.[0];
            const f = first ? describePath(`${cmdData.name} ${group.name} ${first.name}`) : null;
            const prefix = f?.slash ? f.slash.split(' ').slice(0, -1).join(' ') : f?.text ? `${f.text.split(' ').slice(0, -1).join(' ')} (text)` : '';
            const groupSubs = group.options?.map(sub => `\`${sub.name}\` - ${sub.description || ''}`) || [];
            embed.addFields({
                name: `📁 ${group.name}${prefix ? ` · ${prefix}` : ''}`.slice(0, 256),
                value: (groupSubs.join('\n') || 'No subcommands').slice(0, 1024),
                inline: false
            });
        }
    }

    // Add options if no subcommands
    if (subcommands.length === 0 && subGroups.length === 0) {
        const options = cmdData.options?.filter(opt => opt.type !== 1 && opt.type !== 2) || [];
        if (options.length > 0) {
            const optList = options
                .map(opt => {
                    const required = opt.required ? '(required)' : '(optional)';
                    return `\`${opt.name}\` ${required} - ${opt.description || 'No description'}`;
                })
                .join('\n');
            embed.addFields({
                name: '⚙️ Options',
                value: optList,
                inline: false
            });
        }
    }

    // Add usage example
    let usage = label;
    if (subcommands.length > 0) {
        usage += ` <subcommand>`;
    }
    embed.addFields({
        name: '💡 Usage',
        value: `\`${usage}\``,
        inline: false
    });

    // Discord rejects an embed over 6,000 characters: drop the last groups rather than fail.
    const size = () => JSON.stringify(embed.toJSON()).length;
    const fields = embed.data.fields || [];
    let cut = 0;
    while (fields.length > 2 && size() > 5800) { fields.splice(fields.length - 2, 1); cut++; }
    if (cut) embed.setFooter({ text: `Category: ${command.category || 'tools'} · ${cut} more group(s) not shown; the dashboard's Commands page lists them all` });

    await interaction.reply({ embeds: [embed] });
}
