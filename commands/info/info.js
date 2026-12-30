import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import axios from 'axios';
import * as cryptoHandler from './knowledge-crypto-handler.js';
import * as githubHandler from './knowledge-github-handler.js';
import * as recipeHandler from './knowledge-recipe-handler.js';
import { themeColor } from '../../core/guild-theme.js';
import { getConfig as getFeatureConfig } from '../../core/feature-config.js';
import { withAchievement } from '../../core/achievement-hooks.js';
import { randInt, pickOne } from '../../core/critters/rules/rng.js';
import { randomFor, periodKey } from '../../utils/daily-random.js';
import { numberFact, mathFact, onThisDay } from '../../core/fact-sources.js';
import { randomAffirmation } from '../../core/affirmations.js';

/** Knowledge and lookups page, "Turned-off sections": the /knowledge groups a server can switch off. */
export const KNOWLEDGE_SECTIONS = ['facts', 'knowledge', 'nasa', 'fortune', 'urban', 'inspire', 'jokes', 'crypto', 'github', 'recipe'];

/** Why this /knowledge group is not available in a server, or null when it is. */
export function knowledgeRefusal(cfg, group) {
  const off = new Set(String(cfg?.disabled_groups || '').toLowerCase().split(/[\s,]+/).filter(s => KNOWLEDGE_SECTIONS.includes(s)));
  if (off.has(group)) return `The **${group}** part of /knowledge is turned off in this server.`;
  const urbanOn = cfg?.urban_nsfw === true || cfg?.urban_nsfw === 1 || cfg?.urban_nsfw === '1';
  if (group === 'urban' && !urbanOn) return 'Urban Dictionary is turned off in this server.';
  return null;
}

const NASA_API_KEY = process.env.NASA_API_KEY || 'DEMO_KEY';

/** The year each rover landed: older pictures are of its assembly on Earth. */
const MARS_LANDED = { spirit: 2004, opportunity: 2004, curiosity: 2012, perseverance: 2021 };

export default {
    category: 'info',
  data: new SlashCommandBuilder()
    .setName('knowledge')
    .setDescription('Information, facts, entertainment and inspiration commands')
    .addSubcommandGroup(group =>
      group
        .setName('facts')
        .setDescription('Facts about a number')
        .addSubcommand(sub =>
          sub
            .setName('number')
            .setDescription('Get a fun fact about a specific number')
            .addIntegerOption(option =>
              option.setName('number').setDescription('The number to get a fact about').setRequired(true)
            )
        )
        .addSubcommand(sub =>
          sub
            .setName('math')
            .setDescription('Get a mathematical fact about a number')
            .addIntegerOption(option =>
              option.setName('number').setDescription('The number').setRequired(true)
            )
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('knowledge')
        .setDescription('Daily learning and knowledge features')
        .addSubcommand(sub =>
          sub
            .setName('onthisday')
            .setDescription('Historical events that happened on this day')
            .addIntegerOption(option =>
              option.setName('month').setDescription('Month (1-12, defaults to today)').setMinValue(1).setMaxValue(12)
            )
            .addIntegerOption(option =>
              option.setName('day').setDescription('Day (1-31, defaults to today)').setMinValue(1).setMaxValue(31)
            )
        )
        .addSubcommand(sub =>
          sub.setName('wordofday').setDescription('Learn a new word with definition and examples')
        )
        .addSubcommand(sub =>
          sub
            .setName('dictionary')
            .setDescription('Look up word definitions, synonyms, and pronunciation')
            .addStringOption(option =>
              option.setName('word').setDescription('Word to look up').setRequired(true)
            )
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('nasa')
        .setDescription('NASA space content and data')
        .addSubcommand(sub =>
          sub
            .setName('apod')
            .setDescription('Astronomy Picture of the Day')
            .addStringOption(option =>
              option.setName('date').setDescription('Date in YYYY-MM-DD format (defaults to today)')
            )
        )
        .addSubcommand(sub =>
          sub
            .setName('mars')
            .setDescription('A picture from a Mars rover')
            .addStringOption(option =>
              option
                .setName('rover')
                .setDescription('Which Mars rover')
                .addChoices(
                  { name: 'Curiosity', value: 'curiosity' },
                  { name: 'Opportunity', value: 'opportunity' },
                  { name: 'Spirit', value: 'spirit' },
                  { name: 'Perseverance', value: 'perseverance' }
                )
            )
        )
        .addSubcommand(sub =>
          sub.setName('neo').setDescription('Near Earth Objects (asteroids) approaching Earth')
        )
        .addSubcommand(sub =>
          sub.setName('iss').setDescription('International Space Station live tracker')
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('fortune')
        .setDescription('Your fortune and lucky numbers of the day')
        .addSubcommand(sub =>
          sub.setName('daily').setDescription('Get your daily fortune')
        )
        .addSubcommand(sub =>
          sub.setName('lucky').setDescription('Get your lucky numbers for today')
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('urban')
        .setDescription('Urban Dictionary slang definitions')
        .addSubcommand(sub =>
          sub
            .setName('define')
            .setDescription('Define a slang term')
            .addStringOption(option =>
              option.setName('term').setDescription('The term to define').setRequired(true)
            )
        )
        .addSubcommand(sub =>
          sub.setName('random').setDescription('Get a random slang definition')
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('inspire')
        .setDescription('Inspirational quotes, compliments and advice')
        .addSubcommand(sub =>
          sub
            .setName('quote')
            .setDescription('Get an inspirational quote')
            .addStringOption(option =>
              option
                .setName('category')
                .setDescription('Quote category')
                .addChoices(
                  { name: 'Inspirational', value: 'inspirational' },
                  { name: 'Motivational', value: 'motivational' },
                  { name: 'Life', value: 'life' },
                  { name: 'Success', value: 'success' },
                  { name: 'Wisdom', value: 'wisdom' },
                  { name: 'Random', value: 'random' }
                )
            )
        )
        .addSubcommand(sub =>
          sub
            .setName('compliment')
            .setDescription('Get or give a compliment')
            .addUserOption(option =>
              option.setName('user').setDescription('User to compliment (optional)')
            )
        )
        .addSubcommand(sub =>
          sub.setName('affirmation').setDescription('Daily positive affirmation')
        )
        .addSubcommand(sub =>
          sub.setName('advice').setDescription('Get random life advice')
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('jokes')
        .setDescription('Chuck Norris jokes')
        .addSubcommand(sub =>
          sub
            .setName('chucknorris')
            .setDescription('Get a random Chuck Norris joke')
            .addStringOption(option =>
              option
                .setName('category')
                .setDescription('Category of Chuck Norris joke')
                .addChoices(
                  { name: 'Random', value: 'random' },
                  { name: 'Animal', value: 'animal' },
                  { name: 'Career', value: 'career' },
                  { name: 'Celebrity', value: 'celebrity' },
                  { name: 'Dev (Programming)', value: 'dev' },
                  { name: 'Fashion', value: 'fashion' },
                  { name: 'Food', value: 'food' },
                  { name: 'History', value: 'history' },
                  { name: 'Money', value: 'money' },
                  { name: 'Movie', value: 'movie' },
                  { name: 'Music', value: 'music' },
                  { name: 'Political', value: 'political' },
                  { name: 'Religion', value: 'religion' },
                  { name: 'Science', value: 'science' },
                  { name: 'Sport', value: 'sport' },
                  { name: 'Travel', value: 'travel' }
                )
            )
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('crypto')
        .setDescription('Cryptocurrency price information and tracking')
        .addSubcommand(sub =>
          sub
            .setName('price')
            .setDescription('Get current price of a cryptocurrency')
            .addStringOption(option =>
              option.setName('coin').setDescription('Cryptocurrency symbol or name (e.g., bitcoin, btc, ethereum, eth)').setRequired(true)
            )
            .addStringOption(option =>
              option.setName('currency').setDescription('Currency to display price in')
                .addChoices(
                  { name: 'USD', value: 'usd' }, { name: 'EUR', value: 'eur' }, { name: 'GBP', value: 'gbp' },
                  { name: 'JPY', value: 'jpy' }, { name: 'AUD', value: 'aud' }, { name: 'CAD', value: 'cad' }
                )
            )
        )
        .addSubcommand(sub =>
          sub.setName('trending').setDescription('Get trending cryptocurrencies')
        )
        .addSubcommand(sub =>
          sub
            .setName('compare')
            .setDescription('Compare two cryptocurrencies')
            .addStringOption(option => option.setName('coin1').setDescription('First cryptocurrency').setRequired(true))
            .addStringOption(option => option.setName('coin2').setDescription('Second cryptocurrency').setRequired(true))
        )
        .addSubcommand(sub =>
          sub
            .setName('top')
            .setDescription('Get top cryptocurrencies by market cap')
            .addIntegerOption(option =>
              option.setName('limit').setDescription('Number of cryptocurrencies to show (1-10)').setMinValue(1).setMaxValue(10)
            )
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('github')
        .setDescription('GitHub repository and user information')
        .addSubcommand(sub =>
          sub
            .setName('repo')
            .setDescription('Get information about a GitHub repository')
            .addStringOption(option =>
              option.setName('repository').setDescription('Repository in format: owner/repo (e.g., discord/discord-api-docs)').setRequired(true)
            )
        )
        .addSubcommand(sub =>
          sub
            .setName('user')
            .setDescription('Get information about a GitHub user')
            .addStringOption(option =>
              option.setName('username').setDescription('GitHub username').setRequired(true)
            )
        )
        .addSubcommand(sub =>
          sub
            .setName('search')
            .setDescription('Search for GitHub repositories')
            .addStringOption(option =>
              option.setName('query').setDescription('Search query').setRequired(true)
            )
        )
        .addSubcommand(sub =>
          sub
            .setName('trending')
            .setDescription('View trending GitHub repositories')
            .addStringOption(option =>
              option.setName('language').setDescription('Filter by programming language (optional)')
                .addChoices(
                  { name: 'JavaScript', value: 'javascript' }, { name: 'Python', value: 'python' },
                  { name: 'TypeScript', value: 'typescript' }, { name: 'Java', value: 'java' },
                  { name: 'Go', value: 'go' }, { name: 'Rust', value: 'rust' },
                  { name: 'C++', value: 'cpp' }, { name: 'C#', value: 'csharp' },
                  { name: 'PHP', value: 'php' }, { name: 'Ruby', value: 'ruby' }
                )
            )
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('recipe')
        .setDescription('Search for recipes and cocktails')
        .addSubcommand(sub =>
          sub
            .setName('search')
            .setDescription('Search for a meal recipe')
            .addStringOption(option => option.setName('query').setDescription('Name of the dish to search for').setRequired(true))
        )
        .addSubcommand(sub =>
          sub.setName('random').setDescription('Get a random meal recipe')
        )
        .addSubcommand(sub =>
          sub
            .setName('ingredient')
            .setDescription('Find recipes by main ingredient')
            .addStringOption(option => option.setName('ingredient').setDescription('Main ingredient (e.g., chicken, beef, salmon)').setRequired(true))
        )
        .addSubcommand(sub =>
          sub
            .setName('cocktail')
            .setDescription('Search for a cocktail recipe')
            .addStringOption(option => option.setName('name').setDescription('Name of the cocktail').setRequired(true))
        )
        .addSubcommand(sub =>
          sub.setName('randomcocktail').setDescription('Get a random cocktail recipe')
        )
    ),

  async execute(interaction) {
    const group = interaction.options.getSubcommandGroup();
    const subcommand = interaction.options.getSubcommand();

    try {
      if (interaction.guildId) {
        const refusal = knowledgeRefusal(await getFeatureConfig('knowledge', interaction.guildId), group);
        if (refusal) return await interaction.reply({ content: refusal, ephemeral: true });
      }

      // Route to appropriate group handler
      switch (group) {
        case 'facts':
          return await this.handleFacts(interaction, subcommand);
        case 'knowledge':
          return await this.handleKnowledge(interaction, subcommand);
        case 'nasa':
          return await this.handleNASA(interaction, subcommand);
        case 'fortune':
          return await this.handleFortune(interaction, subcommand);
        case 'urban':
          return await this.handleUrban(interaction, subcommand);
        case 'inspire':
          return await this.handleInspire(interaction, subcommand);
        case 'jokes':
          return await this.handleJokes(interaction);
        case 'crypto': {
          await interaction.deferReply();
          switch (subcommand) {
            case 'price': return await cryptoHandler.handlePrice(interaction);
            case 'trending': return await cryptoHandler.handleTrending(interaction);
            case 'compare': return await cryptoHandler.handleCompare(interaction);
            case 'top': return await cryptoHandler.handleTop(interaction);
          }
          break;
        }
        case 'github': {
          await interaction.deferReply();
          switch (subcommand) {
            case 'repo': return await githubHandler.handleRepo(interaction);
            case 'user': return await githubHandler.handleUser(interaction);
            case 'search': return await githubHandler.handleSearch(interaction);
            case 'trending': return await githubHandler.handleTrending(interaction);
          }
          break;
        }
        case 'recipe': {
          await interaction.deferReply();
          switch (subcommand) {
            case 'search': return await recipeHandler.handleSearch(interaction);
            case 'random': return await recipeHandler.handleRandom(interaction);
            case 'ingredient': return await recipeHandler.handleIngredient(interaction);
            case 'cocktail': return await recipeHandler.handleCocktail(interaction);
            case 'randomcocktail': return await recipeHandler.handleRandomCocktail(interaction);
          }
          break;
        }
      }
    } catch (error) {
      console.error('[Info Command Error]', error);
      const method = interaction.deferred ? 'editReply' : 'reply';
      return interaction[method]({
        content: '❌ Failed to process request. Please try again later.',
        ephemeral: true
      });
    }
  },

  // ==================== FACTS GROUP ====================
  async handleFacts(interaction, subcommand) {
    await interaction.deferReply();

    let factText, factType, factTitle;

    try {
      switch (subcommand) {
        case 'number': {
          const number = interaction.options.getInteger('number');
          factText = numberFact(number);
          factType = 'Number';
          factTitle = `Fact about ${number}`;
          break;
        }

        case 'math': {
          const number = interaction.options.getInteger('number');
          factText = mathFact(number);
          factType = 'Math';
          factTitle = `Math fact about ${number}`;
          break;
        }
      }

      const embed = new EmbedBuilder()
        .setColor('#00AE86')
        .setTitle(`📚 ${factTitle}`)
        .setDescription(factText.slice(0, 4096))
        .setFooter({ text: `Type: ${factType}` })
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Facts Error]', error);

      return interaction.editReply({
        content: '❌ An unexpected error occurred while fetching the fact. Please try again.',
        ephemeral: true
      });
    }
  },

  // ==================== KNOWLEDGE GROUP ====================
  async handleKnowledge(interaction, subcommand) {
    try {
      switch (subcommand) {
        case 'onthisday':
          return await this.knowledgeOnThisDay(interaction);
        case 'wordofday':
          return await this.knowledgeWordOfDay(interaction);
        case 'dictionary':
          return await this.knowledgeDictionary(interaction);
      }
    } catch (error) {
      console.error('[Knowledge Error]', error);
      const method = interaction.deferred ? 'editReply' : 'reply';
      return interaction[method]({
        content: '❌ Failed to fetch knowledge data. Please try again later.',
        ephemeral: true
      });
    }
  },

  async knowledgeOnThisDay(interaction) {
    await interaction.deferReply();

    const now = new Date();
    const month = interaction.options.getInteger('month') || (now.getMonth() + 1);
    const day = interaction.options.getInteger('day') || now.getDate();

    // A leap year, so 29 February counts.
    const daysInMonth = new Date(2024, month, 0).getDate();
    if (day > daysInMonth) {
      return interaction.editReply({
        content: `❌ Invalid date. Month ${month} only has ${daysInMonth} days.`,
        ephemeral: true
      });
    }

    try {
      const data = await onThisDay('all', month, day);

      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
                          'July', 'August', 'September', 'October', 'November', 'December'];

      const embed = new EmbedBuilder()
        .setColor('#36C5F0')
        .setTitle(`📅 On This Day - ${monthNames[month - 1]} ${day}`)
        .setDescription('Historical events, births, and deaths that occurred on this day throughout history')
        .setFooter({ text: 'Powered by Wikipedia' })
        .setTimestamp();

      if (data.events && data.events.length > 0) {
        const events = data.events.slice(0, 5);
        const eventText = events.map(event =>
          `**${event.year}:** ${event.text.substring(0, 200)}${event.text.length > 200 ? '...' : ''}`
        ).join('\n\n');

        embed.addFields({
          name: '📰 Historical Events',
          value: eventText || 'No events found',
          inline: false
        });
      }

      if (data.births && data.births.length > 0) {
        const births = data.births.slice(0, 3);
        const birthText = births.map(birth =>
          `**${birth.year}:** ${birth.text.substring(0, 150)}${birth.text.length > 150 ? '...' : ''}`
        ).join('\n');

        embed.addFields({
          name: '🎂 Notable Births',
          value: birthText || 'No births found',
          inline: false
        });
      }

      if (data.deaths && data.deaths.length > 0) {
        const deaths = data.deaths.slice(0, 3);
        const deathText = deaths.map(death =>
          `**${death.year}:** ${death.text.substring(0, 150)}${death.text.length > 150 ? '...' : ''}`
        ).join('\n');

        embed.addFields({
          name: '🕊️ Notable Deaths',
          value: deathText || 'No deaths found',
          inline: false
        });
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[On This Day Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch historical data. Wikipedia API may be temporarily unavailable.',
        ephemeral: true
      });
    }
  },

  async knowledgeWordOfDay(interaction) {
    await interaction.deferReply();

    try {
      const interestingWords = [
        'serendipity', 'ephemeral', 'eloquent', 'luminous', 'ethereal',
        'mellifluous', 'ineffable', 'petrichor', 'solitude', 'nostalgia',
        'euphoria', 'resilience', 'wanderlust', 'perseverance', 'sublime',
        'quintessential', 'ubiquitous', 'paradigm', 'epiphany', 'paradox',
        'ambiguous', 'zenith', 'aesthetic', 'catalyst', 'eloquent'
      ];

      const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0)) / 86400000);
      const wordOfDay = interestingWords[dayOfYear % interestingWords.length];

      const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${wordOfDay}`;
      const response = await axios.get(url, { timeout: 10000 });

      const data = response.data[0];
      const meaning = data.meanings[0];
      const definition = meaning.definitions[0];

      const embed = new EmbedBuilder()
        .setColor('#FF6B6B')
        .setTitle(`📚 Word of the Day: ${data.word}`)
        .setDescription(`**${meaning.partOfSpeech}** • ${data.phonetic || 'pronunciation varies'}`)
        .addFields({
          name: '📖 Definition',
          value: definition.definition,
          inline: false
        })
        .setFooter({ text: 'Expand your vocabulary daily!' })
        .setTimestamp();

      if (definition.example) {
        embed.addFields({
          name: '💬 Example',
          value: `"${definition.example}"`,
          inline: false
        });
      }

      if (definition.synonyms && definition.synonyms.length > 0) {
        embed.addFields({
          name: '🔄 Synonyms',
          value: definition.synonyms.slice(0, 5).join(', '),
          inline: true
        });
      }

      if (definition.antonyms && definition.antonyms.length > 0) {
        embed.addFields({
          name: '↔️ Antonyms',
          value: definition.antonyms.slice(0, 5).join(', '),
          inline: true
        });
      }

      if (data.phonetics && data.phonetics.length > 0) {
        const audioPhonetic = data.phonetics.find(p => p.audio);
        if (audioPhonetic && audioPhonetic.audio) {
          embed.addFields({
            name: '🔊 Pronunciation',
            value: `[Listen](${audioPhonetic.audio})`,
            inline: true
          });
        }
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Word of Day Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch word of the day. Dictionary API may be temporarily unavailable.',
        ephemeral: true
      });
    }
  },

  async knowledgeDictionary(interaction) {
    await interaction.deferReply();

    const word = interaction.options.getString('word').toLowerCase().trim();

    if (word.length > 50 || !/^[a-z-]+$/i.test(word)) {
      return interaction.editReply({
        content: '❌ Invalid word. Please enter a single word using only letters and hyphens.',
        ephemeral: true
      });
    }

    try {
      const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${word}`;
      const response = await axios.get(url, { timeout: 10000 });

      const data = response.data[0];

      const embed = new EmbedBuilder()
        .setColor('#4ECDC4')
        .setTitle(`📖 Dictionary: ${data.word}`)
        .setDescription(data.phonetic || 'pronunciation varies')
        .setFooter({ text: 'Powered by Free Dictionary API' })
        .setTimestamp();

      if (data.phonetics && data.phonetics.length > 0) {
        const audioPhonetic = data.phonetics.find(p => p.audio);
        if (audioPhonetic && audioPhonetic.audio) {
          embed.setDescription(`${data.phonetic || ''} [🔊 Listen](${audioPhonetic.audio})`);
        }
      }

      data.meanings.slice(0, 3).forEach((meaning, index) => {
        const definition = meaning.definitions[0];
        let value = `**Definition:** ${definition.definition}`;

        if (definition.example) {
          value += `\n**Example:** "${definition.example}"`;
        }

        if (definition.synonyms && definition.synonyms.length > 0) {
          value += `\n**Synonyms:** ${definition.synonyms.slice(0, 5).join(', ')}`;
        }

        embed.addFields({
          name: `${index + 1}. ${meaning.partOfSpeech}`,
          value: value.substring(0, 1024),
          inline: false
        });
      });

      if (data.origin) {
        embed.addFields({
          name: '📜 Etymology',
          value: data.origin.substring(0, 1024),
          inline: false
        });
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      if (error.response?.status === 404) {
        return interaction.editReply({
          content: `❌ Word "${word}" not found in the dictionary. Please check the spelling.`,
          ephemeral: true
        });
      }

      console.error('[Dictionary Error]', error);
      return interaction.editReply({
        content: '❌ Failed to lookup word. Dictionary API may be temporarily unavailable.',
        ephemeral: true
      });
    }
  },

  // ==================== NASA GROUP ====================
  async handleNASA(interaction, subcommand) {
    await interaction.deferReply();

    try {
      switch (subcommand) {
        case 'apod':
          return await this.nasaAPOD(interaction);
        case 'mars':
          return await this.nasaMars(interaction);
        case 'neo':
          return await this.nasaNEO(interaction);
        case 'iss':
          return await this.nasaISS(interaction);
      }
    } catch (error) {
      console.error('[NASA Error]', error);
      return interaction.editReply({
        content: '❌ An error occurred while processing your NASA request.',
        ephemeral: true
      });
    }
  },

  async nasaAPOD(interaction) {
    const date = interaction.options.getString('date');

    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return interaction.editReply({
        content: '❌ Invalid date format. Please use YYYY-MM-DD (e.g., 2024-01-15).'
      });
    }

    try {
      const params = { api_key: NASA_API_KEY };
      if (date) params.date = date;

      const response = await axios.get('https://api.nasa.gov/planetary/apod', {
        params,
        timeout: 10000
      });

      const apod = response.data;

      const embed = new EmbedBuilder()
        .setColor('#0B3D91')
        .setTitle(apod.title)
        .setDescription(apod.explanation.length > 4096 ? apod.explanation.substring(0, 4093) + '...' : apod.explanation)
        .setFooter({ text: `Copyright: ${apod.copyright || 'Public Domain'} • ${apod.date}` })
        .setTimestamp();

      if (apod.media_type === 'image') {
        embed.setImage(apod.hdurl || apod.url);
      } else if (apod.media_type === 'video') {
        embed.addFields({ name: '📺 Video Link', value: apod.url });
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[NASA APOD Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch Astronomy Picture of the Day. Please try again later.'
      });
    }
  },

  /** A picture from a rover's mission, out of NASA's image library. The feed of raw rover photos was closed by NASA. */
  async nasaMars(interaction) {
    const rover = interaction.options.getString('rover') || 'curiosity';
    const roverName = rover.charAt(0).toUpperCase() + rover.slice(1);

    try {
      const response = await axios.get('https://images-api.nasa.gov/search', {
        params: { q: `${roverName} Mars rover`, media_type: 'image', center: 'JPL', year_start: MARS_LANDED[rover], page_size: 100 },
        timeout: 10000
      });

      const items = (response.data?.collection?.items || []).filter(item => item.links?.[0]?.href && item.data?.[0]?.title);
      if (items.length === 0) {
        return interaction.editReply({ content: `NASA's image library has no pictures from ${roverName} right now. Try again later.` });
      }

      const { data: [photo], links } = items[Math.floor(Math.random() * items.length)];
      const taken = Math.floor(Date.parse(photo.date_created) / 1000);

      const embed = new EmbedBuilder()
        .setColor('#CD5C5C')
        .setTitle(photo.title.slice(0, 256))
        .setURL(`https://images.nasa.gov/details/${encodeURIComponent(photo.nasa_id)}`)
        .setDescription((photo.description || roverName).slice(0, 600))
        .setImage(links[0].href)
        .setFooter({ text: `Mars rover ${roverName} • Credit: ${photo.secondary_creator || 'NASA/JPL-Caltech'}`.slice(0, 2048) });
      if (taken) embed.addFields({ name: 'Date', value: `<t:${taken}:D>`, inline: true });

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[NASA Mars Error]', error);
      return interaction.editReply({ content: `Could not get a picture from ${roverName}. Try again later.` });
    }
  },

  async nasaNEO(interaction) {
    try {
      const today = new Date().toISOString().split('T')[0];
      const response = await axios.get('https://api.nasa.gov/neo/rest/v1/feed', {
        params: {
          start_date: today,
          end_date: today,
          api_key: NASA_API_KEY
        },
        timeout: 10000
      });

      const neos = response.data.near_earth_objects[today];

      if (!neos || neos.length === 0) {
        return interaction.editReply({
          content: '❌ No Near Earth Objects approaching today.'
        });
      }

      neos.sort((a, b) => {
        const distA = parseFloat(a.close_approach_data[0].miss_distance.kilometers);
        const distB = parseFloat(b.close_approach_data[0].miss_distance.kilometers);
        return distA - distB;
      });

      const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle('☄️ Near Earth Objects Today')
        .setDescription(`**${neos.length} asteroids** passing near Earth today`)
        .setFooter({ text: 'Data from NASA NEO Web Service' })
        .setTimestamp();

      const topNeos = neos.slice(0, 5);

      for (const neo of topNeos) {
        const approach = neo.close_approach_data[0];
        const distKm = parseFloat(approach.miss_distance.kilometers).toLocaleString();
        const distLunar = parseFloat(approach.miss_distance.lunar).toFixed(2);
        const velocity = parseFloat(approach.relative_velocity.kilometers_per_hour).toLocaleString();
        const diameter = neo.estimated_diameter.meters;
        const avgDiameter = ((diameter.estimated_diameter_min + diameter.estimated_diameter_max) / 2).toFixed(0);

        const hazardous = neo.is_potentially_hazardous_asteroid ? '⚠️ ' : '';

        embed.addFields({
          name: `${hazardous}${neo.name}`,
          value: `**Distance:** ${distKm} km (${distLunar} lunar distances)\n**Velocity:** ${velocity} km/h\n**Diameter:** ~${avgDiameter} meters`,
          inline: false
        });
      }

      if (neos.length > 5) {
        embed.addFields({
          name: 'And more...',
          value: `Plus ${neos.length - 5} more asteroids approaching today.`
        });
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[NASA NEO Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch Near Earth Objects data. Please try again later.'
      });
    }
  },

  async nasaISS(interaction) {
    try {
      const locationResponse = await axios.get('http://api.open-notify.org/iss-now.json', {
        timeout: 10000
      });

      const issData = locationResponse.data;
      const latitude = parseFloat(issData.iss_position.latitude);
      const longitude = parseFloat(issData.iss_position.longitude);
      const timestamp = issData.timestamp;

      const issSpeed = '27,600 km/h (7.66 km/s)';
      const issAltitude = '~408 km (253 miles)';
      const orbitalPeriod = '~92 minutes';

      let locationDesc = 'Over the ocean';
      if (latitude > 0 && longitude > -180 && longitude < -30) {
        locationDesc = 'Over the Americas';
      } else if (latitude > 0 && longitude > -30 && longitude < 60) {
        locationDesc = 'Over Europe/Africa';
      } else if (longitude > 60 && longitude < 180) {
        locationDesc = 'Over Asia/Pacific';
      }

      const hemisphere = latitude >= 0 ? 'Northern' : 'Southern';

      const embed = new EmbedBuilder()
        .setColor('#1E90FF')
        .setTitle('🛰️ International Space Station - Live Tracker')
        .setDescription('Real-time position of the ISS orbiting Earth')
        .addFields(
          {
            name: '🌍 Current Position',
            value: `**Latitude:** ${latitude.toFixed(4)}°\n**Longitude:** ${longitude.toFixed(4)}°\n**Location:** ${locationDesc} (${hemisphere} Hemisphere)`,
            inline: false
          },
          {
            name: '📊 Orbital Data',
            value: `**Speed:** ${issSpeed}\n**Altitude:** ${issAltitude}\n**Orbital Period:** ${orbitalPeriod}`,
            inline: false
          },
          {
            name: '🗺️ Track the ISS',
            value: `[View on Map](https://www.google.com/maps?q=${latitude},${longitude})\n[ISS Tracker](https://www.n2yo.com/satellite/?s=25544)`,
            inline: false
          }
        )
        .setFooter({ text: `Last updated: ${new Date(timestamp * 1000).toUTCString()} • Powered by Open Notify API` })
        .setTimestamp();

      const latDirection = latitude >= 0 ? 'N' : 'S';
      const lonDirection = longitude >= 0 ? 'E' : 'W';
      embed.addFields({
        name: '🧭 Coordinates',
        value: `${Math.abs(latitude).toFixed(2)}° ${latDirection}, ${Math.abs(longitude).toFixed(2)}° ${lonDirection}`,
        inline: true
      });

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[NASA ISS Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch ISS tracking data. Please try again later.'
      });
    }
  },

  // ==================== FORTUNE GROUP ====================
  async handleFortune(interaction, subcommand) {
    await interaction.deferReply();

    try {
      switch (subcommand) {
        // Fortune Seeker counts every reading (H-817)
        case 'daily':
          return withAchievement(interaction, 'fortune_seeker', await this.fortuneDaily(interaction));
        case 'lucky':
          return withAchievement(interaction, 'fortune_seeker', await this.fortuneLucky(interaction));
      }
    } catch (error) {
      console.error('[Fortune Error]', error);
      return interaction.editReply({
        content: '❌ An error occurred while consulting the spirits.',
        ephemeral: true
      });
    }
  },

  async fortuneDaily(interaction) {
    const fortunes = [
      'A pleasant surprise is waiting for you.',
      'Your creativity will lead to success.',
      'Good things come to those who wait.',
      'An exciting opportunity lies ahead.',
      'Your hard work will soon pay off.',
      'A new friendship will brighten your day.',
      'Trust your instincts today.',
      'Adventure awaits around the corner.',
      'Your kindness will be rewarded.',
      'Today is a perfect day for new beginnings.',
      'An old problem will resolve itself.',
      'You will make someone smile today.',
      'Great things come from small beginnings.',
      'Your positive attitude will attract good fortune.',
      'A moment of clarity is coming your way.',
      'Someone is thinking of you right now.',
      'Your talents will be recognized.',
      'Patience will bring great rewards.',
      'A dream may come true today.',
      'Happiness is in your future.',
      'An important message is on its way.',
      'Your wisdom will guide others.',
      'Success is within reach.',
      'Today brings new possibilities.',
      'Love is in the air.',
      'A journey will teach you something valuable.',
      'Your generosity will come back to you.',
      'Focus on what makes you happy.',
      'An answer you seek will reveal itself.',
      'Today is your lucky day!'
    ];

    const rng = randomFor('fortune', interaction.user.id, periodKey());
    const fortune = pickOne(rng, fortunes);
    const luckyNumber = randInt(rng, 1, 100);

    const embed = new EmbedBuilder()
      .setColor(themeColor(interaction.guildId, 'warning'))
      .setTitle('🔮 Your Daily Fortune')
      .setDescription(fortune)
      .addFields(
        { name: 'Lucky Number', value: luckyNumber.toString(), inline: true },
        { name: 'Lucky Color', value: pickOne(rng, ['Red', 'Blue', 'Green', 'Purple', 'Gold', 'Silver']), inline: true }
      )
      .setFooter({ text: 'Come back tomorrow for a new fortune!' })
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  },

  async fortuneLucky(interaction) {
    const rng = randomFor('lucky', interaction.user.id, periodKey());
    const six = new Set();
    while (six.size < 6) six.add(randInt(rng, 1, 50));
    const luckyNumbers = [...six].sort((a, b) => a - b);

    const embed = new EmbedBuilder()
      .setColor(themeColor(interaction.guildId, 'success'))
      .setTitle('🍀 Your Lucky Numbers')
      .setDescription(`**${luckyNumbers.join(', ')}**`)
      .addFields(
        { name: 'Lucky Color', value: pickOne(rng, ['Red', 'Blue', 'Green', 'Purple', 'Gold', 'Silver', 'Orange', 'Pink']), inline: true },
        { name: 'Lucky Time', value: pickOne(rng, ['Morning', 'Afternoon', 'Evening', 'Night']), inline: true }
      )
      .setFooter({ text: 'Use these numbers wisely! • Generated daily' })
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  },

  // ==================== URBAN GROUP ====================
  async handleUrban(interaction, subcommand) {
    await interaction.deferReply();

    try {
      switch (subcommand) {
        case 'define':
          return await this.urbanDefine(interaction);
        case 'random':
          return await this.urbanRandom(interaction);
      }
    } catch (error) {
      console.error('[Urban Error]', error);
      return interaction.editReply({
        content: '❌ An error occurred while processing your Urban Dictionary request.',
        ephemeral: true
      });
    }
  },

  async urbanDefine(interaction) {
    const term = interaction.options.getString('term');

    try {
      const response = await axios.get(`https://api.urbandictionary.com/v0/define`, {
        params: { term },
        timeout: 10000
      });

      if (!response.data.list || response.data.list.length === 0) {
        return interaction.editReply({
          content: `❌ No definition found for "${term}".`
        });
      }

      const definition = response.data.list[0];

      const cleanText = (text) => text.replace(/\[|\]/g, '');

      const maxLength = 1024;
      let def = cleanText(definition.definition);
      let example = cleanText(definition.example);

      if (def.length > maxLength) {
        def = def.substring(0, maxLength - 3) + '...';
      }

      if (example.length > maxLength) {
        example = example.substring(0, maxLength - 3) + '...';
      }

      const embed = new EmbedBuilder()
        .setColor('#1D2439')
        .setTitle(`📖 ${definition.word}`)
        .setURL(definition.permalink)
        .setDescription(def)
        .setFooter({
          text: `👍 ${definition.thumbs_up} | 👎 ${definition.thumbs_down} | By ${definition.author}`
        })
        .setTimestamp(new Date(definition.written_on));

      if (example) {
        embed.addFields({ name: 'Example', value: example });
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Urban Define Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch definition. Please try again later.'
      });
    }
  },

  async urbanRandom(interaction) {
    try {
      const response = await axios.get('https://api.urbandictionary.com/v0/random', {
        timeout: 10000
      });

      if (!response.data.list || response.data.list.length === 0) {
        return interaction.editReply({
          content: '❌ Failed to fetch random definition.'
        });
      }

      const definition = response.data.list[0];

      const cleanText = (text) => text.replace(/\[|\]/g, '');

      const maxLength = 1024;
      let def = cleanText(definition.definition);
      let example = cleanText(definition.example);

      if (def.length > maxLength) {
        def = def.substring(0, maxLength - 3) + '...';
      }

      if (example.length > maxLength) {
        example = example.substring(0, maxLength - 3) + '...';
      }

      const embed = new EmbedBuilder()
        .setColor('#1D2439')
        .setTitle(`📖 ${definition.word}`)
        .setURL(definition.permalink)
        .setDescription(def)
        .setFooter({
          text: `👍 ${definition.thumbs_up} | 👎 ${definition.thumbs_down} | By ${definition.author}`
        })
        .setTimestamp(new Date(definition.written_on));

      if (example) {
        embed.addFields({ name: 'Example', value: example });
      }

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Urban Random Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch random definition. Please try again later.'
      });
    }
  },

  // ==================== INSPIRE GROUP ====================
  async handleInspire(interaction, subcommand) {
    try {
      switch (subcommand) {
        case 'quote':
          return await this.inspireQuote(interaction);
        case 'compliment':
          return await this.inspireCompliment(interaction);
        case 'affirmation':
          return await this.inspireAffirmation(interaction);
        case 'advice':
          return await this.inspireAdvice(interaction);
      }
    } catch (error) {
      console.error('[Inspire Error]', error);
      const method = interaction.deferred ? 'editReply' : 'reply';
      return interaction[method]({
        content: '❌ Failed to fetch inspiration. Please try again later.',
        ephemeral: true
      });
    }
  },

  async inspireQuote(interaction) {
    await interaction.deferReply();

    try {
      const response = await axios.get('https://zenquotes.io/api/random', {
        timeout: 10000
      });

      const quoteData = response.data[0];

      const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle('✨ Inspirational Quote')
        .setDescription(`*"${quoteData.q}"*`)
        .addFields({
          name: '👤 Author',
          value: quoteData.a || 'Unknown',
          inline: true
        })
        .setFooter({ text: 'Powered by ZenQuotes' })
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Quote Error]', error);

      const fallbackQuotes = [
        { text: 'The only way to do great work is to love what you do.', author: 'Steve Jobs' },
        { text: 'Believe you can and you\'re halfway there.', author: 'Theodore Roosevelt' },
        { text: 'It always seems impossible until it\'s done.', author: 'Nelson Mandela' },
        { text: 'The future belongs to those who believe in the beauty of their dreams.', author: 'Eleanor Roosevelt' },
        { text: 'Success is not final, failure is not fatal: it is the courage to continue that counts.', author: 'Winston Churchill' },
        { text: 'The only impossible journey is the one you never begin.', author: 'Tony Robbins' },
        { text: 'Your time is limited, don\'t waste it living someone else\'s life.', author: 'Steve Jobs' },
        { text: 'Whether you think you can or you think you can\'t, you\'re right.', author: 'Henry Ford' },
        { text: 'The best time to plant a tree was 20 years ago. The second best time is now.', author: 'Chinese Proverb' },
        { text: 'Don\'t watch the clock; do what it does. Keep going.', author: 'Sam Levenson' }
      ];

      const quote = fallbackQuotes[Math.floor(Math.random() * fallbackQuotes.length)];

      const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle('✨ Inspirational Quote')
        .setDescription(`*"${quote.text}"*`)
        .addFields({
          name: '👤 Author',
          value: quote.author,
          inline: true
        })
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });
    }
  },

  async inspireCompliment(interaction) {
    const targetUser = interaction.options.getUser('user');

    const compliments = [
      'You have a great sense of humor!',
      'Your positive energy is contagious!',
      'You bring out the best in people!',
      'You have excellent taste!',
      'You\'re incredibly thoughtful!',
      'Your creativity knows no bounds!',
      'You make difficult things look easy!',
      'You have impeccable timing!',
      'Your smile is infectious!',
      'You\'re a great listener!',
      'You have a unique perspective!',
      'You inspire others around you!',
      'Your kindness is a balm to all who encounter it!',
      'You\'re even better than a unicorn!',
      'You could survive a zombie apocalypse!',
      'Your presence lights up the room!',
      'You\'re someone\'s reason to smile!',
      'You make the world a better place!',
      'Your potential is limitless!',
      'You\'re braver than you believe!'
    ];

    const compliment = compliments[Math.floor(Math.random() * compliments.length)];

    const embed = new EmbedBuilder()
      .setColor('#FF69B4')
      .setTitle('💝 Compliment')
      .setDescription(targetUser ? `${targetUser}, ${compliment}` : compliment)
      .setFooter({ text: 'Spread positivity! 💕' })
      .setTimestamp();

    return interaction.reply({ embeds: [embed] });
  },

  async inspireAffirmation(interaction) {
    const embed = new EmbedBuilder()
      .setColor('#00BCD4')
      .setTitle('🌟 Daily Affirmation')
      .setDescription(`*${randomAffirmation()}*`)
      .setFooter({ text: 'Repeat this to yourself throughout the day' })
      .setTimestamp();

    return interaction.reply({ embeds: [embed] });
  },

  async inspireAdvice(interaction) {
    await interaction.deferReply();

    try {
      const response = await axios.get('https://api.adviceslip.com/advice', {
        timeout: 10000
      });

      const advice = response.data.slip.advice;

      const embed = new EmbedBuilder()
        .setColor('#FFC107')
        .setTitle('💡 Random Advice')
        .setDescription(advice)
        .setFooter({ text: 'Powered by Advice Slip API' })
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Advice Error]', error);

      const fallbackAdvice = [
        'Take time to reflect on your goals regularly.',
        'Don\'t be afraid to ask for help when you need it.',
        'Practice gratitude daily.',
        'Learn something new every day.',
        'Take care of your mental health.',
        'Surround yourself with positive people.',
        'Don\'t compare your journey to others.',
        'Save money for unexpected expenses.',
        'Exercise regularly, even if just a little.',
        'Read more books.',
        'Listen more than you speak.',
        'Be kind to yourself and others.',
        'Take breaks when you need them.',
        'Celebrate small victories.',
        'Stay curious and keep learning.'
      ];

      const advice = fallbackAdvice[Math.floor(Math.random() * fallbackAdvice.length)];

      const embed = new EmbedBuilder()
        .setColor('#FFC107')
        .setTitle('💡 Random Advice')
        .setDescription(advice)
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });
    }
  },

  // ==================== JOKES GROUP ====================
  async handleJokes(interaction) {
    await interaction.deferReply();

    try {
      const category = interaction.options.getString('category');
      const url = `https://api.chucknorris.io/jokes/random${category && category !== 'random' ? `?category=${category}` : ''}`;
      const response = await axios.get(url, { timeout: 5000 });

      const embed = new EmbedBuilder()
        .setColor('#E74C3C')
        .setTitle('🥋 Chuck Norris Joke')
        .setDescription(response.data.value)
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error('[Jokes Error]', error);
      return interaction.editReply({
        content: '❌ Failed to fetch joke. Please try again later.',
        ephemeral: true
      });
    }
  }
};
