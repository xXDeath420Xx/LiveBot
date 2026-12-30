import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ChannelType } from 'discord.js';
import { storyParts } from '../../core/games/one-word-story.js';
import { createSession, endSession, getSessionByChannel, getStats, getLeaderboard } from '../../core/word-game-manager.js';
import { WORD_GAMES, storyEmbeds, announceEnded, openWordChannel, closeWordChannel, restartStory } from '../../core/word-game-channels.js';
import { displayNameFor } from '../../utils/display-name.js';
import { themeColor } from '../../core/guild-theme.js';
import { refusePostBy } from '../../core/staff-rights.js';

/** Answer with the whole story: the first part as the reply, the others below it. */
async function tellStory(interaction, session, title, color, empty) {
  const embeds = storyEmbeds(session, title, color, empty);
  await (interaction.replied ? interaction.followUp({ embeds: [embeds[0]] }) : interaction.reply({ embeds: [embeds[0]] }));
  for (const embed of embeds.slice(1)) await interaction.followUp({ embeds: [embed] });
}

// The games by their subcommand group (core/word-game-channels.js), with how /wordgame shows their numbers.
// Adding a new typed game = an entry there and here + a subcommand group.
const GAMES = {
  lastletter: {
    ...WORD_GAMES.last_letter,
    statLines: (st) => `Words contributed: **${st.words_contributed}**\nLongest chain: **${st.best_score}**`,
    lbLine: (r, i) => `**${i + 1}.** <@${r.user_id}> — ${r.words_contributed} words (best chain ${r.best_score})`,
  },
  story: {
    ...WORD_GAMES.one_word_story,
    statLines: (st) => `Words contributed: **${st.words_contributed}**\nLongest story: **${st.best_score}**`,
    lbLine: (r, i) => `**${i + 1}.** <@${r.user_id}> — ${r.words_contributed} words`,
  },
  coordle: {
    ...WORD_GAMES.coordle,
    statLines: (st) => `Wins: **${st.wins}** / Played: **${st.games_played}**\nBest solve (higher = fewer guesses): **${st.best_score}**`,
    lbLine: (r, i) => `**${i + 1}.** <@${r.user_id}> — ${r.wins} wins`,
  },
  wordseek: {
    ...WORD_GAMES.wordseek,
    statLines: (st) => `Words found: **${st.words_contributed}**\nLongest find: **${st.best_score}** letters`,
    lbLine: (r, i) => `**${i + 1}.** <@${r.user_id}> — ${r.words_contributed} found (longest ${r.best_score})`,
  },
};

export default {
  category: 'games',
  data: new SlashCommandBuilder()
    .setName('wordgame')
    .setDescription('Community word games')
    .addSubcommandGroup(g => g
      .setName('lastletter')
      .setDescription('Word-chain: each word starts with the previous word’s last letter')
      .addSubcommand(s => s.setName('setup').setDescription('Bind a persistent Last Letter channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Channel to host the game').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('disable').setDescription('Unbind the Last Letter game from a channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Bound channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('start').setDescription('Start a Last Letter round in this channel'))
      .addSubcommand(s => s.setName('end').setDescription('End the Last Letter round in this channel'))
      .addSubcommand(s => s.setName('stats').setDescription('Your Last Letter stats')
        .addUserOption(o => o.setName('user').setDescription('Whose stats').setRequired(false)))
      .addSubcommand(s => s.setName('leaderboard').setDescription('Top Last Letter players')))
    .addSubcommandGroup(g => g
      .setName('story')
      .setDescription('One Word Story: build a story one word at a time')
      .addSubcommand(s => s.setName('setup').setDescription('Bind a persistent One Word Story channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Channel to host the game').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('disable').setDescription('Unbind the One Word Story game from a channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Bound channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('start').setDescription('Start a One Word Story round in this channel'))
      .addSubcommand(s => s.setName('end').setDescription('End the story and post the final result'))
      .addSubcommand(s => s.setName('finish').setDescription('In a story channel: post the whole story and start a new one (admin)'))
      .addSubcommand(s => s.setName('show').setDescription('Show the story so far'))
      .addSubcommand(s => s.setName('stats').setDescription('Your One Word Story stats')
        .addUserOption(o => o.setName('user').setDescription('Whose stats').setRequired(false)))
      .addSubcommand(s => s.setName('leaderboard').setDescription('Top One Word Story players')))
    .addSubcommandGroup(g => g
      .setName('coordle')
      .setDescription('Collaborative Wordle: guess the 5-letter word together')
      .addSubcommand(s => s.setName('setup').setDescription('Bind a persistent Coordle channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Channel to host the game').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('disable').setDescription('Unbind the Coordle game from a channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Bound channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('start').setDescription('Start a Coordle puzzle in this channel'))
      .addSubcommand(s => s.setName('end').setDescription('End the Coordle puzzle in this channel'))
      .addSubcommand(s => s.setName('stats').setDescription('Your Coordle stats')
        .addUserOption(o => o.setName('user').setDescription('Whose stats').setRequired(false)))
      .addSubcommand(s => s.setName('leaderboard').setDescription('Top Coordle players')))
    .addSubcommandGroup(g => g
      .setName('wordseek')
      .setDescription('Find hidden words in a letter grid')
      .addSubcommand(s => s.setName('setup').setDescription('Bind a persistent WordSeek channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Channel to host the game').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('disable').setDescription('Unbind the WordSeek game from a channel (admin)')
        .addChannelOption(o => o.setName('channel').setDescription('Bound channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('start').setDescription('Start a WordSeek round in this channel'))
      .addSubcommand(s => s.setName('end').setDescription('End the WordSeek round and reveal the words'))
      .addSubcommand(s => s.setName('stats').setDescription('Your WordSeek stats')
        .addUserOption(o => o.setName('user').setDescription('Whose stats').setRequired(false)))
      .addSubcommand(s => s.setName('leaderboard').setDescription('Top WordSeek players'))),

  async execute(interaction) {
    const group = interaction.options.getSubcommandGroup();
    const sub = interaction.options.getSubcommand();
    const game = GAMES[group];
    if (!game) return interaction.reply({ content: 'Unknown game.', ephemeral: true });
    const guildId = interaction.guildId;
    const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);

    if (sub === 'setup' || sub === 'disable') {
      if (!isAdmin) return interaction.reply({ content: 'You need **Manage Server** to do that.', ephemeral: true });
      const channel = interaction.options.getChannel('channel');
      if (sub === 'setup') {
        const no = await refusePostBy(interaction, channel);
        if (no) return interaction.reply({ content: no, ephemeral: true });
        const opened = await openWordChannel({ guildId, channel, type: game.type, by: interaction.user.id });
        if (!opened.ok) return interaction.reply({ content: opened.error, ephemeral: true });
        return interaction.reply(`${game.emoji} **${game.label}** is now live in ${channel}. ${game.startBlurb}`);
      }
      const running = await closeWordChannel(guildId, channel.id);
      await interaction.reply(`🛑 ${game.label} unbound from ${channel}.`);
      if (running?.gameType === 'one_word_story' && storyParts(running.state).length) {
        await tellStory(interaction, running, `${game.emoji} Final Story`, themeColor(guildId, 'success'));
      }
      if (running) await announceEnded(interaction.client, running, interaction.channelId);
      return;
    }

    if (sub === 'start') {
      const occupied = getSessionByChannel(interaction.channelId);
      if (occupied) {
        const occLabel = Object.values(GAMES).find(g => g.type === occupied.gameType)?.label || occupied.gameType;
        if (occupied.gameType === game.type) {
          return interaction.reply({ content: `A **${game.label}** game is already running here. Use \`/wordgame ${group} end\` to stop it first.`, ephemeral: true });
        }
        return interaction.reply({ content: `This channel is already running **${occLabel}** — only one game per channel. Run **/wordgame ${group} start** in a different channel (or the dedicated ${game.label} channel).`, ephemeral: true });
      }
      let startState;
      try { startState = game.init(); } catch { return interaction.reply({ content: '⚠️ The word list isn’t loaded yet — try again in a moment.', ephemeral: true }); }
      const startSession = await createSession({ guildId, channelId: interaction.channelId, gameType: game.type, mode: 'round', hostUserId: interaction.user.id, state: startState });
      await interaction.reply(`${game.emoji} **${game.label}** round started! ${game.startBlurb}`);
      if (game.afterStart) await game.afterStart(interaction.channel, startSession);
      return;
    }

    if (sub === 'show') { // story only
      const session = getSessionByChannel(interaction.channelId);
      if (!session || session.gameType !== game.type) return interaction.reply({ content: `No ${game.label} game is active here.`, ephemeral: true });
      return tellStory(interaction, session, `${game.emoji} The story so far`, themeColor(guildId, 'primary'), '*(empty — add the first word!)*');
    }

    if (sub === 'finish') { // story only: a story channel starts over, a round ends as with "end"
      const session = getSessionByChannel(interaction.channelId);
      if (!session || session.gameType !== game.type) return interaction.reply({ content: `No ${game.label} game is active here.`, ephemeral: true });
      if (session.mode !== 'persistent') return interaction.reply({ content: `This story is a single round. \`/wordgame ${group} end\` ends it and posts it.`, ephemeral: true });
      if (!isAdmin) return interaction.reply({ content: 'You need **Manage Server** to do that.', ephemeral: true });
      if (!storyParts(session.state).length) return interaction.reply({ content: 'This story is still empty. Add the first word.', ephemeral: true });
      await restartStory(session);
      await tellStory(interaction, session, `${game.emoji} Final Story`, themeColor(guildId, 'success'));
      await interaction.followUp({ content: `${game.emoji} A new story starts here. Add the first word.` });
      await announceEnded(interaction.client, session, interaction.channelId);
      return;
    }

    if (sub === 'end') {
      const session = getSessionByChannel(interaction.channelId);
      if (!session || session.gameType !== game.type) return interaction.reply({ content: `No ${game.label} game is active here.`, ephemeral: true });
      if (session.mode === 'persistent') return interaction.reply({ content: `This is a persistent game — use \`/wordgame ${group} disable\` to stop it (that also clears the channel binding).${game.type === 'one_word_story' ? ` To post the story and start a new one, use \`/wordgame ${group} finish\`.` : ''}`, ephemeral: true });
      await endSession(session, 'ended');
      if (game.type === 'one_word_story') {
        await tellStory(interaction, session, `${game.emoji} Final Story`, themeColor(guildId, 'success'), '*(no words were added)*');
      } else {
        await interaction.reply(game.endLine(session));
      }
      await announceEnded(interaction.client, session, interaction.channelId);
      return;
    }

    if (sub === 'stats') {
      const user = interaction.options.getUser('user') || interaction.user;
      const st = await getStats(guildId, user.id, game.type);
      const embed = new EmbedBuilder().setTitle(`${game.emoji} ${game.label} — ${displayNameFor(user, interaction.guild)}`).setColor(themeColor(interaction.guildId, 'primary'))
        .setDescription(st ? game.statLines(st) : 'No stats yet — play a round!');
      return interaction.reply({ embeds: [embed] });
    }

    if (sub === 'leaderboard') {
      const rows = await getLeaderboard(guildId, game.type, 10);
      const lines = rows.length ? rows.map((r, i) => game.lbLine(r, i)).join('\n') : 'No one has played yet.';
      const embed = new EmbedBuilder().setTitle(`${game.emoji} ${game.label} — Leaderboard`).setColor(themeColor(interaction.guildId, 'primary')).setDescription(lines);
      return interaction.reply({ embeds: [embed] });
    }
  },
};
