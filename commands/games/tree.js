/*
 * Grow a Tree — one tree per server, grown a foot at a time by whoever presses 💧.
 * Reimplemented from ssMMiles/grow-a-tree-discord (MIT); sprites are our own.
 */
import { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import {
  plantTree, getTree, renameTree, removeTree, getPlayer, setNotifyXp,
  getGardeners, getContribution, getForest, getForestRank, getTopPlayers, NAME_RE, MAX_PLANT_HEIGHT,
} from '../../core/growtree/manager.js';
import { buildTreeMessage } from '../../core/growtree/display.js';
import { getNextLevelRequiredXp, getTreeHeight } from '../../core/growtree/formulas.js';
import { getBook, getCoins, compost, compostBonus, BUGS } from '../../core/growtree/critters.js';
import { displayNameFor } from '../../utils/display-name.js';
import { askFirst } from '../../interactions/buttons/are_you_sure.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const GREEN = 0x3E8E41;
const medal = i => ['🥇', '🥈', '🥉'][i] || `\`${String(i + 1).padStart(2)}\``;

/** The "yes" to /tree chop (interactions/buttons/are_you_sure.js) */
export async function chopForSure(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return 'You need **Manage Server** for that. Nothing was changed.';
  return await removeTree(interaction.guildId) ? 'The tree is gone, along with its contributor history.' : 'There is no tree here.';
}

export default {
  category: 'games',
  data: new SlashCommandBuilder()
    .setName('tree')
    .setDescription('Grow a tree together — press 💧 to water it')
    .addSubcommand(s => s.setName('plant').setDescription('[Admin] Plant this server\'s tree')
      .addStringOption(o => o.setName('name').setDescription('Name your tree').setRequired(true).setMaxLength(36))
      .addIntegerOption(o => o.setName('height')
        .setDescription('Carry a tree over at this height in ft (default: a 3ft sapling)')
        .setMinValue(3).setMaxValue(10000))
      .addUserOption(o => o.setName('last-watered-by')
        .setDescription('Who watered it last — they must wait for someone else, as before')))
    .addSubcommand(s => s.setName('show').setDescription('Show the tree and its water button'))
    .addSubcommand(s => s.setName('rename').setDescription('[Admin] Rename the tree')
      .addStringOption(o => o.setName('name').setDescription('New name').setRequired(true).setMaxLength(36)))
    .addSubcommand(s => s.setName('chop').setDescription('[Admin] Remove the tree permanently'))
    .addSubcommand(s => s.setName('gardeners').setDescription('Who waters this tree the most')
      .addIntegerOption(o => o.setName('page').setDescription('Page').setMinValue(1).setMaxValue(10)))
    .addSubcommand(s => s.setName('forest').setDescription('The tallest trees across every server')
      .addIntegerOption(o => o.setName('page').setDescription('Page').setMinValue(1).setMaxValue(10)))
    .addSubcommand(s => s.setName('levels').setDescription('Global player levels')
      .addIntegerOption(o => o.setName('page').setDescription('Page').setMinValue(1).setMaxValue(10)))
    .addSubcommand(s => s.setName('profile').setDescription('Your level and contribution')
      .addUserOption(o => o.setName('user').setDescription('Someone else')))
    .addSubcommand(s => s.setName('xp-messages').setDescription('Toggle your "+N XP" messages')
      .addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true)))
    .addSubcommand(s => s.setName('book').setDescription('Your sticker book of caught bugs')
      .addUserOption(o => o.setName('user').setDescription('Someone else')))
    .addSubcommand(s => s.setName('coins').setDescription('How many coins you have'))
    .addSubcommand(s => s.setName('compost').setDescription('Spend coins to make the tree grow faster for everyone')
      .addIntegerOption(o => o.setName('coins').setDescription('How many to throw on the heap')
        .setRequired(true).setMinValue(1).setMaxValue(1_000_000))),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;
    if (!guildId) return interaction.reply({ content: 'Trees only grow in servers.', ...EPHEMERAL });

    const isAdmin = () => interaction.member.permissions.has(PermissionFlagsBits.ManageGuild);
    const needAdmin = () => interaction.reply({ content: 'You need **Manage Server** for that.', ...EPHEMERAL });

    if (sub === 'plant') {
      if (!isAdmin()) return needAdmin();
      const name = interaction.options.getString('name').trim();
      if (!NAME_RE.test(name)) {
        return interaction.reply({ content: 'Names may use letters, numbers, spaces, `-` and `\'` (max 36).', ...EPHEMERAL });
      }
      const height = interaction.options.getInteger('height');
      const lastWateredBy = interaction.options.getUser('last-watered-by');

      const res = await plantTree(guildId, interaction.user.id, name, Math.random, {
        height,
        lastWateredBy: lastWateredBy?.id ?? null,
      });
      if (!res.ok) {
        if (res.reason === 'exists') return interaction.reply({ content: `**${res.tree?.name ?? 'A tree'}** is already growing here.`, ...EPHEMERAL });
        if (res.reason === 'height') return interaction.reply({ content: `Height must be between 3 and ${MAX_PLANT_HEIGHT} ft.`, ...EPHEMERAL });
        return interaction.reply({ content: 'That name isn\'t allowed.', ...EPHEMERAL });
      }
      await interaction.deferReply();
      const payload = await buildTreeMessage(res.tree, interaction.guild);
      const intro = height
        ? `🌳 **${name}** picks up where it left off, at **${res.tree.size}ft**.`
        : `🌱 **${name}** has been planted! Everyone press 💧 — but you can't water twice in a row.`;
      return interaction.editReply({ content: intro, ...payload });
    }

    if (sub === 'show') {
      const tree = await getTree(guildId);
      if (!tree) return interaction.reply({ content: 'No tree here yet. An admin can plant one with `/tree plant`.', ...EPHEMERAL });
      await interaction.deferReply();
      const payload = await buildTreeMessage(tree, interaction.guild);
      return interaction.editReply(payload);
    }

    if (sub === 'rename') {
      if (!isAdmin()) return needAdmin();
      const name = interaction.options.getString('name').trim();
      const res = await renameTree(guildId, name);
      return interaction.reply({
        content: res.ok ? `🌳 Renamed to **${name}**.` : 'No tree here, or that name isn\'t allowed.',
        ...EPHEMERAL,
      });
    }

    if (sub === 'chop') {
      if (!isAdmin()) return needAdmin();
      const tree = await getTree(guildId);
      if (!tree) return interaction.reply({ content: 'There is no tree here.', ...EPHEMERAL });
      return askFirst(interaction, 'tree', `Chop down **${tree.name}** (${tree.size} ft)? Everybody's waterings go with it, and this cannot be undone.`, { yes: 'Chop it down' });
    }

    if (sub === 'book') {
      const who = interaction.options.getUser('user') ?? interaction.user;
      const book = await getBook(who.id);
      const have = book.filter(b => b.count > 0).length;

      // Unfound bugs are LISTED, not hidden. A sticker book you cannot see the gaps in is just a
      // list of things you own, and the gaps are the entire reason to keep swinging.
      const lines = book.map(b => b.count > 0
        ? `${b.emoji} **${b.name}** ×${b.count}`
        : `<:blank:0> ~~${b.name}~~ — *not caught*`.replace('<:blank:0> ', '▫️ '));

      return interaction.reply({
        embeds: [new EmbedBuilder()
          .setColor(have === book.length ? 0xF0B23B : GREEN)
          .setTitle(`📔 ${displayNameFor(who, interaction.guild)}'s sticker book`)
          .setDescription(lines.join('\n'))
          .setFooter({ text: have === book.length
            ? 'Complete. Every bug in the garden.'
            : `${have}/${book.length} collected` })],
      });
    }

    if (sub === 'coins') {
      const coins = await getCoins(interaction.user.id);
      return interaction.reply({
        content: coins
          ? `🪙 You have **${coins.toLocaleString()}** coins. Spend them with \`/tree compost\`.`
          : '🪙 You have no coins yet. Catch bugs and fruit when they appear on the tree.',
        ...EPHEMERAL,
      });
    }

    if (sub === 'compost') {
      const tree = await getTree(interaction.guildId);
      if (!tree) return interaction.reply({ content: 'There is no tree here yet.', ...EPHEMERAL });

      const amount = interaction.options.getInteger('coins');
      const res = await compost(interaction.guildId, interaction.user.id, amount);

      if (!res.ok) {
        return interaction.reply({
          content: res.reason === 'broke'
            ? `🪙 You only have **${res.have.toLocaleString()}** coins.`
            : 'That is not a number of coins.',
          ...EPHEMERAL,
        });
      }

      const bonus = compostBonus(res.total);
      return interaction.reply({
        embeds: [new EmbedBuilder()
          .setColor(0x6B4F2A)
          .setTitle('🪱 Onto the heap')
          .setDescription(
            `**${displayNameFor(interaction.user, interaction.guild)}** composted **${res.coins.toLocaleString()}** coins.\n`
            + `The heap is now **${res.total.toLocaleString()}**, growing the tree **+${bonus}** extra per water — `
            + 'for everyone.')
          .setFooter({ text: 'The composter is shared. Everyone\'s tree grows faster.' })],
      });
    }

    if (sub === 'gardeners') {
      const page = interaction.options.getInteger('page') || 1;
      const rows = await getGardeners(guildId, 10, (page - 1) * 10);
      if (!rows.length) return interaction.reply({ content: 'Nobody has watered this tree yet.', ...EPHEMERAL });
      const body = rows.map((r, i) => `${medal((page - 1) * 10 + i)} <@${r.userId}> — **${r.count}** water${r.count === 1 ? '' : 's'}`).join('\n');
      return interaction.reply({
        embeds: [new EmbedBuilder().setColor(GREEN).setTitle('🌿 Greatest Gardeners').setDescription(body)
          .setFooter({ text: `${interaction.guild.name} · page ${page}` })],
      });
    }

    if (sub === 'forest') {
      const page = interaction.options.getInteger('page') || 1;
      const rows = await getForest(10, (page - 1) * 10);
      if (!rows.length) return interaction.reply({ content: 'No trees have been planted anywhere yet.', ...EPHEMERAL });
      const rank = await getForestRank(guildId);
      const body = rows.map((r, i) => {
        const here = r.guildId === guildId ? ' ← **you**' : '';
        return `${medal((page - 1) * 10 + i)} **${r.name}** — ${r.size} ft${here}`;
      }).join('\n');
      const embed = new EmbedBuilder().setColor(GREEN).setTitle('🌲 The Forest').setDescription(body);
      if (rank) embed.setFooter({ text: `This server's tree ranks #${rank}` });
      return interaction.reply({ embeds: [embed] });
    }

    if (sub === 'levels') {
      const page = interaction.options.getInteger('page') || 1;
      const rows = await getTopPlayers(10, (page - 1) * 10);
      if (!rows.length) return interaction.reply({ content: 'Nobody has watered a tree yet.', ...EPHEMERAL });
      const body = rows.map((r, i) => `${medal((page - 1) * 10 + i)} <@${r.userId}> — level **${r.level}**`).join('\n');
      return interaction.reply({
        embeds: [new EmbedBuilder().setColor(GREEN).setTitle('🌍 Global Levels').setDescription(body)
          .setFooter({ text: 'Levels are shared across every server' })],
      });
    }

    if (sub === 'profile') {
      const target = interaction.options.getUser('user') || interaction.user;
      const [player, contribution, tree] = await Promise.all([
        getPlayer(target.id), getContribution(guildId, target.id), getTree(guildId),
      ]);
      const needed = getNextLevelRequiredXp(player.level);
      const embed = new EmbedBuilder().setColor(GREEN)
        .setTitle(`🌱 ${displayNameFor(target, interaction.guild)}`)
        .addFields(
          { name: 'Level', value: String(player.level), inline: true },
          { name: 'XP', value: `${player.xp} / ${needed}`, inline: true },
          { name: 'Waters (all servers)', value: String(player.waters), inline: true },
          { name: 'Waters here', value: String(contribution.count), inline: true },
          { name: 'Rank here', value: contribution.rank ? `#${contribution.rank}` : '—', inline: true },
        );
      if (tree) embed.addFields({ name: 'This tree', value: `${getTreeHeight(tree).toFixed(1)} ft`, inline: true });
      return interaction.reply({ embeds: [embed], ...EPHEMERAL });
    }

    if (sub === 'xp-messages') {
      const on = interaction.options.getBoolean('enabled');
      await setNotifyXp(interaction.user.id, on);
      return interaction.reply({ content: on ? 'I\'ll show your XP after each water.' : 'XP messages off.', ...EPHEMERAL });
    }
  },
};
