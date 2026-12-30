import { EmbedBuilder } from 'discord.js';
import pool from '../../utils/db.js';
import { displayNameFor } from '../../utils/display-name.js';
import { themeColor } from '../../core/guild-theme.js';
import logger from '../../utils/logger.js';
import tradeManager, { TradeError } from '../../core/trade-manager.js';
import { postTrade } from '../economy/economy-trade-handler.js';

// Helper function
function pickRandom(array) {
  return array[Math.floor(Math.random() * array.length)];
}

// Battle event generator. `decisive`: somebody goes out.
function generateBattleEvent(players, weapons, locations, decisive = false) {
  const eventTypes = [
    { type: 'elimination', weight: 40 },
    { type: 'combat', weight: 30 },
    { type: 'discovery', weight: 20 },
    { type: 'survival', weight: 10 }
  ];

  const totalWeight = eventTypes.reduce((sum, e) => sum + e.weight, 0);
  let random = Math.random() * totalWeight;
  let selectedType = eventTypes[0].type;   // elimination

  for (const event of decisive ? [] : eventTypes) {
    if (random < event.weight) {
      selectedType = event.type;
      break;
    }
    random -= event.weight;
  }

  const p1 = pickRandom(players);
  const p2 = pickRandom(players.filter(p => p !== p1));
  const weapon = pickRandom(weapons);
  const location = pickRandom(locations);

  switch (selectedType) {
    case 'elimination':
      const eliminationTexts = [
        `${p1} defeats ${p2} in combat at the ${location}!`,
        `${p2} falls to ${p1}'s ${weapon}!`,
        `${p1} ambushes ${p2} from the shadows!`,
        `${p2} is eliminated by ${p1}'s clever trap!`,
        `${p1} outmaneuvers ${p2} and claims victory!`
      ];
      return {
        text: pickRandom(eliminationTexts),
        eliminated: p2
      };

    case 'combat':
      const combatTexts = [
        `${p1} and ${p2} clash near the ${location}, both survive.`,
        `${p1} throws a ${weapon} at ${p2}, narrowly missing!`,
        `${p1} and ${p2} exchange blows but retreat to heal.`
      ];
      return { text: pickRandom(combatTexts), eliminated: null };

    case 'discovery':
      const discoveryTexts = [
        `${p1} discovers a legendary ${weapon} in the ${location}.`,
        `${p1} finds a safe haven in the ${location}.`,
        `${p1} uncovers a secret passage through the ${location}.`
      ];
      return { text: pickRandom(discoveryTexts), eliminated: null };

    case 'survival':
      const survivalTexts = [
        `${p1} barely escapes the closing storm.`,
        `${p1} uses quick thinking to survive a trap.`,
        `${p1} finds supplies just in time.`
      ];
      return { text: pickRandom(survivalTexts), eliminated: null };

    default:
      return { text: `${p1} survives another round.`, eliminated: null };
  }
}

// Card generator
function generateCard(rarityChoice) {
  const cardTypes = ['Warrior', 'Mage', 'Rogue', 'Paladin', 'Druid', 'Necromancer', 'Beast', 'Dragon', 'Elemental', 'Artifact'];

  // Determine rarity based on choice and RNG
  let rarity;
  const rand = Math.random() * 100;

  if (rarityChoice === 'legendary') {
    rarity = 'legendary';
  } else if (rarityChoice === 'epic') {
    rarity = rand < 20 ? 'legendary' : rand < 70 ? 'epic' : 'rare';
  } else if (rarityChoice === 'rare') {
    rarity = rand < 5 ? 'legendary' : rand < 20 ? 'epic' : rand < 70 ? 'rare' : 'uncommon';
  } else {
    // Any rarity
    if (rand < 1) rarity = 'mythic';
    else if (rand < 5) rarity = 'legendary';
    else if (rand < 15) rarity = 'epic';
    else if (rand < 35) rarity = 'rare';
    else if (rand < 65) rarity = 'uncommon';
    else rarity = 'common';
  }

  const rarityMultipliers = {
    common: { min: 10, max: 30 },
    uncommon: { min: 30, max: 60 },
    rare: { min: 60, max: 100 },
    epic: { min: 100, max: 150 },
    legendary: { min: 150, max: 200 },
    mythic: { min: 200, max: 300 }
  };

  const type = pickRandom(cardTypes);
  const multiplier = rarityMultipliers[rarity];
  const power = Math.floor(Math.random() * (multiplier.max - multiplier.min + 1)) + multiplier.min;

  const names = {
    Warrior: ['Blade', 'Iron', 'Steel', 'Battle', 'War', 'Sword', 'Shield', 'Valor'],
    Mage: ['Arcane', 'Mystic', 'Crystal', 'Storm', 'Flame', 'Frost', 'Shadow', 'Light'],
    Rogue: ['Shadow', 'Silent', 'Swift', 'Stealth', 'Night', 'Dagger', 'Venom', 'Ghost'],
    Paladin: ['Holy', 'Divine', 'Sacred', 'Righteous', 'Blessed', 'Radiant', 'Pure', 'Noble'],
    Druid: ['Nature', 'Wild', 'Ancient', 'Forest', 'Earth', 'Vine', 'Root', 'Grove'],
    Necromancer: ['Death', 'Bone', 'Soul', 'Grave', 'Undead', 'Dark', 'Curse', 'Reaper'],
    Beast: ['Savage', 'Primal', 'Feral', 'Wild', 'Alpha', 'Dire', 'Great', 'Elder'],
    Dragon: ['Ancient', 'Sky', 'Fire', 'Storm', 'Elder', 'Wyrm', 'Crimson', 'Azure'],
    Elemental: ['Flame', 'Frost', 'Storm', 'Earth', 'Void', 'Primal', 'Pure', 'Eternal'],
    Artifact: ['Ancient', 'Legendary', 'Cursed', 'Blessed', 'Mystical', 'Eternal', 'Forgotten', 'Lost']
  };

  const suffixes = ['of Power', 'of Destiny', 'of the Ancients', 'of Legends', 'of Eternity',
                    'of the Storm', 'of Fire', 'of Ice', 'of Shadows', 'of Light'];

  const prefix = pickRandom(names[type] || names.Warrior);
  const suffix = rarity !== 'common' ? ' ' + pickRandom(suffixes) : '';
  const cardName = `${prefix} ${type}${suffix}`;

  const descriptions = {
    common: 'A common card found throughout the realm.',
    uncommon: 'An uncommon find with decent power.',
    rare: 'A rare and valuable addition to any collection.',
    epic: 'An epic card of tremendous power!',
    legendary: 'A legendary card of immense power! Few possess such treasures.',
    mythic: 'A MYTHIC card of unimaginable power! This is an extremely rare find!'
  };

  return {
    name: cardName,
    type: type,
    rarity: rarity,
    power: power,
    description: descriptions[rarity]
  };
}

const MAX_CARD_ENERGY = 10;

/**
 * A member's card-pull energy, after applying the refill (1 per whole hour since last_refill,
 * capped at 10). Creates the row (full energy) on first use. Hours are measured in SQL so the
 * clock never depends on the Node/DB timezone pairing; when the bar is not yet full the clock
 * only advances by the hours actually credited, so partial hours are not lost.
 */
async function getCardEnergy(guildId, userId) {
  await pool.execute(
    'INSERT IGNORE INTO card_energy (guild_id, user_id, energy) VALUES (?, ?, ?)',
    [guildId, userId, MAX_CARD_ENERGY]
  );

  const [[row]] = await pool.execute(
    'SELECT energy, TIMESTAMPDIFF(HOUR, last_refill, NOW()) AS hours FROM card_energy WHERE guild_id = ? AND user_id = ?',
    [guildId, userId]
  );

  let energy = Number(row?.energy ?? MAX_CARD_ENERGY);
  const hours = Math.max(0, Number(row?.hours ?? 0));

  if (energy < MAX_CARD_ENERGY && hours > 0) {
    const refilled = Math.min(MAX_CARD_ENERGY, energy + hours);
    if (refilled >= MAX_CARD_ENERGY) {
      await pool.execute(
        'UPDATE card_energy SET energy = ?, last_refill = NOW() WHERE guild_id = ? AND user_id = ? AND energy = ?',
        [MAX_CARD_ENERGY, guildId, userId, energy]
      );
    } else {
      await pool.execute(
        'UPDATE card_energy SET energy = ?, last_refill = DATE_ADD(last_refill, INTERVAL ? HOUR) WHERE guild_id = ? AND user_id = ? AND energy = ?',
        [refilled, refilled - energy, guildId, userId, energy]
      );
    }
    energy = refilled;
  }

  return { energy };
}

// Handler functions
const DECISIVE_ROUND = 7;
export async function handleBattle(interaction) {
  await interaction.deferReply();

  const playerCount = interaction.options.getInteger('players') || 10;
  const userName = displayNameFor(interaction.user, interaction.guild);

  // Generate player names
  const names = ['Shadow', 'Phoenix', 'Blade', 'Storm', 'Raven', 'Ghost', 'Viper', 'Wolf',
                 'Titan', 'Dragon', 'Hawk', 'Frost', 'Blaze', 'Thunder', 'Reaper',
                 'Venom', 'Wraith', 'Stealth', 'Fury', 'Chaos'];

  let players = [userName];
  while (players.length < playerCount) {
    const randomName = names[Math.floor(Math.random() * names.length)] + Math.floor(Math.random() * 100);
    if (!players.includes(randomName)) players.push(randomName);
  }

  // Shuffle players
  players = players.sort(() => Math.random() - 0.5);

  const events = [];
  const weapons = ['sword', 'bow', 'axe', 'spear', 'dagger', 'crossbow', 'mace', 'staff'];
  const items = ['healing potion', 'shield', 'armor', 'trap', 'smoke bomb'];
  const locations = ['forest', 'mountain', 'ruins', 'cave', 'lake', 'bridge', 'tower', 'village'];

  events.push(`**BATTLE ROYALE - ${playerCount} Players Enter!**`);
  events.push(`The arena is set. ${playerCount} warriors prepare for battle.\n`);

  // Initial scramble
  const initialEvents = [
    `${pickRandom(players)} grabs a ${pickRandom(weapons)}!`,
    `${pickRandom(players)} finds ${pickRandom(items)} in the ${pickRandom(locations)}.`,
    `${pickRandom(players)} and ${pickRandom(players)} form a temporary alliance.`,
    `${pickRandom(players)} hides in the ${pickRandom(locations)}.`
  ];
  events.push('**Initial Scramble:**');
  initialEvents.forEach(e => events.push(`- ${e}`));
  events.push('');

  // Battle rounds
  let round = 1;
  while (players.length > 1) {
    // From round 7 on somebody goes out in every fight, so that one is left and the text fits a message.
    const decisive = round >= DECISIVE_ROUND;
    if (round === DECISIVE_ROUND) events.push('*The storm closes in.*');
    events.push(`**Round ${round}** - ${players.length} remaining`);

    const roundEvents = Math.min(3, Math.ceil(players.length / 3));

    for (let i = 0; i < roundEvents && players.length > 1; i++) {
      const event = generateBattleEvent(players, weapons, locations, decisive);
      events.push(`- ${event.text}`);

      if (event.eliminated) {
        players = players.filter(p => p !== event.eliminated);
      }
    }

    events.push('');
    round++;
  }

  // Winner
  const winner = players[0];
  const isUserWinner = winner === userName;

  events.push(`\n**VICTORY!**`);
  events.push(isUserWinner
    ? `**${winner}** is the champion! You survived the battle royale!`
    : `**${winner}** is the champion! Better luck next time!`);

  const embed = new EmbedBuilder()
    .setColor(isUserWinner ? '#FFD700' : '#C0C0C0')
    .setTitle('Battle Royale Results')
    .setDescription(events.join('\n').slice(0, 4096))
    .setFooter({ text: `${playerCount} entered, 1 survived` })
    .setTimestamp();

  return interaction.editReply({ embeds: [embed] });
}

export async function handleCardPull(interaction) {
  await interaction.deferReply();

  const rarityChoice = interaction.options.getString('rarity') || 'any';
  const userId = interaction.user.id;
  const guildId = interaction.guild.id;

  try {
    // Tables come from migration 262 (card_collection, card_energy).
    const energy = await getCardEnergy(guildId, userId);

    // Check energy cost
    const energyCosts = { any: 1, rare: 3, epic: 5, legendary: 10 };
    const cost = energyCosts[rarityChoice];

    if (energy.energy < cost) {
      return interaction.editReply({
        content: `Not enough energy! You have ${energy.energy}/10, but need ${cost}.\nEnergy refills 1 per hour (max 10).`
      });
    }

    // Deduct energy first, guarded so two quick pulls can't spend the same energy twice.
    // Spending from a full bar starts the refill clock now (an idle full bar banks no hours).
    const [deducted] = await pool.execute(
      `UPDATE card_energy
          SET last_refill = IF(energy >= 10, NOW(), last_refill),
              energy = energy - ?
        WHERE guild_id = ? AND user_id = ? AND energy >= ?`,
      [cost, guildId, userId, cost]
    );

    if (deducted.affectedRows === 0) {
      return interaction.editReply({
        content: `Not enough energy! You need ${cost}.\nEnergy refills 1 per hour (max 10).`
      });
    }

    // Generate card based on rarity choice
    const card = generateCard(rarityChoice);

    // Add card to collection
    const [result] = await pool.execute(
      'INSERT INTO card_collection (guild_id, user_id, card_name, card_type, rarity, power, description) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [guildId, userId, card.name, card.type, card.rarity, card.power, card.description]
    );

    const rarityColors = {
      common: '#95A5A6',
      uncommon: '#2ECC71',
      rare: '#3498DB',
      epic: '#9B59B6',
      legendary: '#F1C40F',
      mythic: '#E74C3C'
    };

    const rarityEmojis = {
      common: 'Common',
      uncommon: 'Uncommon',
      rare: 'Rare',
      epic: 'Epic',
      legendary: 'Legendary',
      mythic: 'MYTHIC'
    };

    const embed = new EmbedBuilder()
      .setColor(rarityColors[card.rarity])
      .setTitle(`${card.name}`)
      .setDescription(card.description)
      .addFields(
        { name: 'Type', value: card.type, inline: true },
        { name: 'Rarity', value: rarityEmojis[card.rarity], inline: true },
        { name: 'Power', value: card.power.toString(), inline: true },
        { name: 'Card ID', value: `#${result.insertId}`, inline: true },
        { name: 'Energy Remaining', value: `${energy.energy - cost}/10`, inline: true }
      )
      .setFooter({ text: 'Use /fun games collection to view all your cards' })
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });

  } catch (error) {
    logger.error('[Cards] Card pull failed', { error: error.message, guildId, userId });
    return interaction.editReply({
      content: 'Failed to pull card. Please try again later.'
    });
  }
}

export async function handleCollection(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const userId = interaction.user.id;
  const guildId = interaction.guild.id;

  try {
    // Totals over the WHOLE collection (the list below only shows the top 10)
    const [[totals]] = await pool.execute(
      'SELECT COUNT(*) AS total_cards, COALESCE(SUM(power), 0) AS total_power FROM card_collection WHERE guild_id = ? AND user_id = ?',
      [guildId, userId]
    );
    const totalCards = Number(totals?.total_cards || 0);

    if (totalCards === 0) {
      return interaction.editReply({
        content: 'Your collection is empty! Use `/fun games cardpull` to start collecting cards.'
      });
    }

    const [rarityRows] = await pool.execute(
      'SELECT rarity, COUNT(*) AS count FROM card_collection WHERE guild_id = ? AND user_id = ? GROUP BY rarity',
      [guildId, userId]
    );

    // Get user's best cards
    const [cards] = await pool.execute(
      'SELECT id, card_name, card_type, rarity, power, collected_at FROM card_collection WHERE guild_id = ? AND user_id = ? ORDER BY power DESC, collected_at DESC LIMIT 10',
      [guildId, userId]
    );

    // Current energy, with any refill since the last pull applied
    const energy = await getCardEnergy(guildId, userId);

    // Calculate stats
    const totalPower = Number(totals.total_power);
    const avgPower = Math.round(totalPower / totalCards);

    const rarityOrder = ['mythic', 'legendary', 'epic', 'rare', 'uncommon', 'common'];
    const rarityCounts = Object.fromEntries(rarityRows
      .sort((a, b) => rarityOrder.indexOf(a.rarity) - rarityOrder.indexOf(b.rarity))
      .map(r => [r.rarity, Number(r.count)]));

    const rarityLabels = {
      common: 'Common',
      uncommon: 'Uncommon',
      rare: 'Rare',
      epic: 'Epic',
      legendary: 'Legendary',
      mythic: 'Mythic'
    };

    const embed = new EmbedBuilder()
      .setColor(themeColor(interaction.guildId, 'primary'))
      .setTitle(`${displayNameFor(interaction.user, interaction.guild)}'s Card Collection`)
      .setDescription(`You have collected ${totalCards} cards with a total power of ${totalPower}!`)
      .addFields(
        {
          name: 'Collection Stats',
          value: `**Total Cards:** ${totalCards}\n**Average Power:** ${avgPower}\n**Energy:** ${energy.energy}/10`,
          inline: true
        },
        {
          name: 'Rarity Breakdown',
          value: Object.entries(rarityCounts)
            .map(([rarity, count]) => `${rarityLabels[rarity] || rarity}: ${count}`)
            .join('\n') || 'No cards yet',
          inline: true
        }
      );

    // Show top 10 cards
    const topCards = cards;
    embed.addFields({
      name: 'Your Best Cards',
      value: topCards.map(card =>
        `**${card.card_name}** (ID: ${card.id})\n  ${card.card_type} - Power: ${card.power}`
      ).join('\n\n'),
      inline: false
    });

    embed.setFooter({ text: 'Energy refills 1 per hour (max 10) - Use /fun games trade to trade or swap cards' });
    embed.setTimestamp();

    return interaction.editReply({ embeds: [embed] });

  } catch (error) {
    logger.error('[Cards] Collection lookup failed', { error: error.message, guildId, userId });
    return interaction.editReply({
      content: 'Failed to load collection. Please try again later.'
    });
  }
}

/**
 * /fun games trade user:<member> cardid:<your card> [want:<their card>]
 *
 * Posts a real trade offer (core/trade-manager.js) with Accept / Counter / Decline / Cancel buttons.
 * With `want` it is a swap; without it, a gift. On Accept both cards change owner in one
 * transaction that locks the card rows and re-checks ownership, so a card that was traded,
 * gifted or pulled into another deal in the meantime makes the trade fail cleanly instead of
 * duplicating or losing a card. The counter-offer form can add more cards (and coins / shop items,
 * where the server economy allows trading).
 */
export async function handleTrade(interaction) {
  const targetUser = interaction.options.getUser('user');
  const cardId = interaction.options.getInteger('cardid');
  const wantId = interaction.options.getInteger('want'); // optional (added to /fun games trade)
  const userId = interaction.user.id;
  const guildId = interaction.guild.id;

  if (targetUser.id === userId) {
    return interaction.reply({ content: 'You cannot trade with yourself!', ephemeral: true });
  }

  if (targetUser.bot) {
    return interaction.reply({ content: 'You cannot trade with bots!', ephemeral: true });
  }

  if (wantId && wantId === cardId) {
    return interaction.reply({ content: 'Pick a card of theirs to swap for — that ID is your own card.', ephemeral: true });
  }

  try {
    const trade = await tradeManager.createTrade({
      guildId,
      channelId: interaction.channel.id,
      initiatorId: userId,
      recipientId: targetUser.id,
      give: { cards: [cardId] },
      want: wantId ? { cards: [wantId] } : {},
    });
    await postTrade(interaction, trade);
  } catch (error) {
    if (error instanceof TradeError) {
      const hint = /card #/i.test(error.message) ? '\nUse `/fun games collection` to see card IDs.' : '';
      return interaction.reply({ content: `${error.message}${hint}`, ephemeral: true });
    }
    logger.error('[Cards] Trade offer failed', { error: error.message, guildId, userId });
    const payload = { content: 'Failed to create the trade. Please try again later.', ephemeral: true };
    return interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload);
  }
}

export default {
  handleBattle,
  handleCardPull,
  handleCollection,
  handleTrade
};
