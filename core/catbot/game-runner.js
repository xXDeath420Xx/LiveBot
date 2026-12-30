/*
 * Cat Bot minigames — the Discord layer.
 *
 * Pure rules live in minigames.js; this file stakes coins, renders, and settles. The three
 * stateful games (blackjack, pig, tic-tac-toe) keep their table in core/open-games.js, keyed by
 * the message id: a restart does not end them, exactly one click can settle a table, and one that
 * nobody touches for five minutes is finished for the player instead of taking the stake.
 */
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import logger from '../../utils/logger.js';
import {
  getWallet, addCoins, spendCoins, recordGame, getGameProfile, updateGameProfile, bumpGameProfile,
} from './economy.js';
import { advance as advanceQuests, questLine } from './battlepass.js';
import { word } from './constants.js';
import {
  playSlots, playCoinflip, spinRoulette, playScratch, playRps, rollChaos,
  startBlackjack, blackjackHit, blackjackStand, handValue,
  pigRoll, pigPayout, tttWinner, tttBotMove,
  castLine, FISH, FISH_COOLDOWN_MS, cookieClick,
  bakeryCost, bakeryRate, bakeryCollect, BAKERY_MAX_LEVEL,
} from './minigames.js';

import { themeColor } from '../guild-theme.js';
import { openGames, editGameMessage } from '../open-games.js';
import { inTurn } from '../only-once.js';
export const COLOR = 0xF2A65A;
export const MIN_BET = 10;
export const MAX_BET = 100_000;
/** Staked when someone just types `/cat game slots` or `!slots` with no number. */
export const DEFAULT_BET = 50;

/** Anything that isn't a usable whole number of coins becomes the default stake. */
export function normalizeBet(bet) {
  const n = Number(bet);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_BET;
}
const EPHEMERAL = { flags: MessageFlags.Ephemeral };

// ── Tables ───────────────────────────────────────────────────────────────────
const MINUTES_TO_MOVE = 5;
const LATE = `No move for ${MINUTES_TO_MOVE} minutes`;

// What happens to a table nobody touches: a hand of cards is played as Stand and a pot is banked (so waiting is never better
// than playing), and a game without anything on the table gives the stake back.
const blackjackTables = openGames('cat-blackjack', {
  minutes: MINUTES_TO_MOVE,
  timeout: t => finishBlackjack(t, blackjackStand(t.state), m => editGameMessage(t, m), `${LATE}, so your hand was played as Stand.`),
});
const pigTables = openGames('cat-pig', {
  minutes: MINUTES_TO_MOVE,
  timeout: t => (t.state.pot > 0 ? bankPig(t, m => editGameMessage(t, m), `${LATE}, so your pot was banked.`) : stakeBack(t, '🐷 Pig')),
});
const tttTables = openGames('cat-tictactoe', { minutes: MINUTES_TO_MOVE, timeout: t => stakeBack(t, '⭕ Tic-Tac-Toe') });

/** A game that ran out of time before anything was decided. */
async function stakeBack(table, title) {
  await addCoins(table.guildId, table.userId, table.state.bet);
  const embed = new EmbedBuilder().setColor(COLOR).setTitle(title)
    .setDescription(`${LATE}, so the game ended. Your stake of **${table.state.bet.toLocaleString()}** 🪙 is back.`)
    .setFooter(await balanceFooter(table.guildId, table.userId));
  return editGameMessage(table, { embeds: [embed], components: [] });
}

/**
 * Post a new table and keep it under the message its buttons are on. Without that message the table
 * can never be played, so the stake goes straight back.
 */
async function openTable(interaction, tables, state, payload) {
  const sent = await interaction.reply({ ...payload, withResponse: true })
    .catch(err => { logger.warn(`[CatBot] could not post a table: ${err.message}`); });
  const message = sent?.resource?.message;
  if (message?.id) {
    return tables.open({ key: message.id, guildId: interaction.guildId, userId: interaction.user.id, channelId: interaction.channelId, messageId: message.id, state });
  }
  await addCoins(interaction.guildId, interaction.user.id, state.bet);
  await interaction.followUp({ content: 'Could not open the table — your stake was returned.', ...EPHEMERAL }).catch(() => {});
  return null;
}

/**
 * Run `turn` for a pressed button on the presser's own table. One turn at a time: a second click
 * that arrives while the first is still being dealt with is ignored.
 */
async function takeTurn(interaction, tables, { over, notYours }, turn) {
  const table = await tables.get(interaction.message.id);
  if (!table) return interaction.reply({ content: over, ...EPHEMERAL });
  if (table.userId !== interaction.user.id) return interaction.reply({ content: notYours, ...EPHEMERAL });
  if (table.busy) return interaction.deferUpdate().catch(() => {});
  table.busy = true;
  try {
    return await turn(table);
  } finally {
    table.busy = false;
  }
}

/** Everything that looks at a member's cat profile and pays from it: two in the same moment would both see the old one. */
const oneByOne = (run) => (interaction, ...args) => inTurn(`cat:${interaction.guildId}:${interaction.user.id}`, () => run(interaction, ...args));

// ── Shared helpers ───────────────────────────────────────────────────────────

/**
 * Take the stake up front. Returns null when they can't cover it — the atomic
 * `coins >= ?` guard means two simultaneous bets can't both spend the same balance.
 */
async function stake(interaction, bet) {
  // Slash commands enforce the range, but `!slots` through the prefix bridge can arrive
  // with no bet at all.
  if (!Number.isInteger(bet) || bet < MIN_BET || bet > MAX_BET) {
    await interaction.reply({ content: `Bets run from **${MIN_BET}** to **${MAX_BET.toLocaleString()}** Cat Coins.`, ...EPHEMERAL });
    return false;
  }
  if (!await spendCoins(interaction.guildId, interaction.user.id, bet)) {
    const { coins } = await getWallet(interaction.guildId, interaction.user.id);
    await interaction.reply({ content: `🪙 You only have **${coins.toLocaleString()}** Cat Coins.`, ...EPHEMERAL });
    return false;
  }
  return true;
}

/** Pay out, record the play, and advance the game quests. Returns the quest line. */
async function settle(guildId, userId, game, { bet, payout, won }) {
  if (payout > 0) await addCoins(guildId, userId, payout);
  await recordGame(guildId, userId, game, { won, net: payout - bet });
  return questLine(await advanceQuests(guildId, userId, [
    ['game_play', 1],
    ...(won ? [['game_win', 1]] : []),
  ]));
}

async function balanceFooter(guildId, userId) {
  const { coins } = await getWallet(guildId, userId);
  return { text: `Balance: ${coins.toLocaleString()} 🪙` };
}

const resultColour = net => (net > 0 ? 0x57F287 : net < 0 ? 0xED4245 : COLOR);
const sign = n => (n > 0 ? `+${n.toLocaleString()}` : n.toLocaleString());

// ── Instant games ────────────────────────────────────────────────────────────

export async function runSlots(interaction, bet) {
  if (!await stake(interaction, bet)) return;
  const r = playSlots(bet);
  const quests = await settle(interaction.guildId, interaction.user.id, 'slots', { bet, payout: r.payout, won: r.won });

  const embed = new EmbedBuilder().setColor(resultColour(r.net))
    .setTitle('🎰 Slots')
    .setDescription(`# ${r.reels.join(' │ ')}\n${r.won ? `**${r.multiplier}×** — you win **${r.payout.toLocaleString()}** 🪙` : 'No match.'}\n**${sign(r.net)}** 🪙${quests}`)
    .setFooter(await balanceFooter(interaction.guildId, interaction.user.id));
  return interaction.reply({ embeds: [embed] });
}

export async function runCoinflip(interaction, bet, call) {
  if (!await stake(interaction, bet)) return;
  const r = playCoinflip(bet, call);
  const quests = await settle(interaction.guildId, interaction.user.id, 'coinflip', { bet, payout: r.payout, won: r.won });

  const embed = new EmbedBuilder().setColor(resultColour(r.net))
    .setTitle('🪙 Coinflip')
    .setDescription(`It landed **${r.result}**. You called **${call}**.\n${r.won ? 'You win!' : 'You lose.'} **${sign(r.net)}** 🪙${quests}`)
    .setFooter(await balanceFooter(interaction.guildId, interaction.user.id));
  return interaction.reply({ embeds: [embed] });
}

export async function runRoulette(interaction, bet, wager) {
  if (!await stake(interaction, bet)) return;
  const r = spinRoulette(bet, wager);
  const quests = await settle(interaction.guildId, interaction.user.id, 'roulette', { bet, payout: r.payout, won: r.won });

  const dot = { red: '🔴', black: '⚫', green: '🟢' }[r.colour];
  const embed = new EmbedBuilder().setColor(resultColour(r.net))
    .setTitle('🎡 Roulette')
    .setDescription(`The ball lands on ${dot} **${r.number}**. You bet **${wager}**.\n${r.won ? `You win **${r.payout.toLocaleString()}** 🪙` : 'House takes it.'}\n**${sign(r.net)}** 🪙${quests}`)
    .setFooter(await balanceFooter(interaction.guildId, interaction.user.id));
  return interaction.reply({ embeds: [embed] });
}

export async function runScratch(interaction, bet) {
  if (!await stake(interaction, bet)) return;
  const r = playScratch(bet);
  const quests = await settle(interaction.guildId, interaction.user.id, 'scratch', { bet, payout: r.payout, won: r.won });

  const grid = [0, 3, 6].map(i => r.grid.slice(i, i + 3).join(' ')).join('\n');
  const embed = new EmbedBuilder().setColor(resultColour(r.net))
    .setTitle('🎫 Scratch Card')
    .setDescription(`# ${grid.split('\n').join('\n# ')}\n${r.won ? `Three or more matched — **${r.multiplier}×**!` : 'Nothing matched three times.'}\n**${sign(r.net)}** 🪙${quests}`)
    .setFooter(await balanceFooter(interaction.guildId, interaction.user.id));
  return interaction.reply({ embeds: [embed] });
}

export async function runRps(interaction, bet, choice) {
  if (!await stake(interaction, bet)) return;
  const r = playRps(bet, choice);
  // A draw returns the stake, so it isn't a win but it isn't a loss either.
  const quests = await settle(interaction.guildId, interaction.user.id, 'rps', { bet, payout: r.payout, won: r.won });

  const icon = { rock: '🪨', paper: '📄', scissors: '✂️' };
  const embed = new EmbedBuilder().setColor(resultColour(r.net))
    .setTitle('✂️ Rock Paper Scissors')
    .setDescription(`You ${icon[choice]} **${choice}** vs ${icon[r.bot]} **${r.bot}** 🐱\n**${r.outcome === 'draw' ? "It's a draw — stake returned." : (r.won ? 'You win!' : 'You lose.')}** ${sign(r.net)} 🪙${quests}`)
    .setFooter(await balanceFooter(interaction.guildId, interaction.user.id));
  return interaction.reply({ embeds: [embed] });
}

export async function runChaos(interaction, bet) {
  if (!await stake(interaction, bet)) return;
  const r = rollChaos(bet);

  let extra = '';
  if (r.voidsWallet) {
    // The stake is already gone; take whatever else is left.
    const { coins } = await getWallet(interaction.guildId, interaction.user.id);
    if (coins > 0) {
      await addCoins(interaction.guildId, interaction.user.id, -coins);
      extra = `\n💀 It took **${coins.toLocaleString()}** more coins with it.`;
    }
  }
  const quests = await settle(interaction.guildId, interaction.user.id, 'chaos', { bet, payout: r.payout, won: r.won });

  const embed = new EmbedBuilder().setColor(resultColour(r.net))
    .setTitle('🌀 Chaos')
    .setDescription(`${r.text}\n**${sign(r.net)}** 🪙${extra}${quests}`)
    .setFooter(await balanceFooter(interaction.guildId, interaction.user.id));
  return interaction.reply({ embeds: [embed] });
}

// ── Fishing ──────────────────────────────────────────────────────────────────

export const runFish = oneByOne(async (interaction) => {
  const guildId = interaction.guildId, userId = interaction.user.id;
  const profile = await getGameProfile(guildId, userId);
  const since = Date.now() - Number(profile.last_fish_at || 0);
  if (since < FISH_COOLDOWN_MS) {
    const ready = Math.round((Date.now() + (FISH_COOLDOWN_MS - since)) / 1000);
    return interaction.reply({ content: `🎣 The fish have scattered. Cast again <t:${ready}:R>.`, ...EPHEMERAL });
  }

  const fish = castLine();
  await updateGameProfile(guildId, userId, { last_fish_at: Date.now() });
  await bumpGameProfile(guildId, userId, 'fish_caught', 1);

  let record = '';
  const bestCoins = FISH.find(f => f.name === profile.best_fish)?.coins ?? 0;
  if (fish.coins > bestCoins) {
    await updateGameProfile(guildId, userId, { best_fish: fish.name });
    if (bestCoins > 0) record = '\n🏅 A new personal best!';
  }
  const quests = await settle(guildId, userId, 'fish', { bet: 0, payout: fish.coins, won: fish.coins > 1 });

  const embed = new EmbedBuilder().setColor(COLOR)
    .setTitle('🎣 Fishing')
    .setDescription(`You reel in a ${fish.emoji} **${fish.name}** — worth **${fish.coins.toLocaleString()}** 🪙${record}${quests}`)
    .setFooter(await balanceFooter(guildId, userId));
  return interaction.reply({ embeds: [embed] });
});

// ── Cookie + bakery ──────────────────────────────────────────────────────────

export async function runCookie(interaction) {
  const guildId = interaction.guildId, userId = interaction.user.id;
  const profile = await getGameProfile(guildId, userId);
  const { cookies, crit } = cookieClick(Number(profile.bakery_level));
  await bumpGameProfile(guildId, userId, 'cookies', cookies);
  const quests = await settle(guildId, userId, 'cookie', { bet: 0, payout: 0, won: crit });

  const total = Number(profile.cookies) + cookies;
  return interaction.reply({
    content: `🍪 ${crit ? '**CRITICAL BAKE!** ' : ''}+**${cookies}** ${word(cookies, 'cookie')}. You have **${total.toLocaleString()}**.${quests}`,
  });
}

/** `action` is 'view' | 'collect' | 'upgrade'. Cookies convert 1:1 to coins on sale. */
export const runBakery = oneByOne(async (interaction, action) => {
  const guildId = interaction.guildId, userId = interaction.user.id;
  const profile = await getGameProfile(guildId, userId);
  const level = Number(profile.bakery_level);

  if (action === 'upgrade') {
    if (level >= BAKERY_MAX_LEVEL) {
      return interaction.reply({ content: `🏭 Your bakery is already at level **${BAKERY_MAX_LEVEL}**.`, ...EPHEMERAL });
    }
    const cost = bakeryCost(level);
    if (!await spendCoins(guildId, userId, cost)) {
      const { coins } = await getWallet(guildId, userId);
      return interaction.reply({
        content: `🏭 Upgrading to level **${level + 1}** costs **${cost.toLocaleString()}** 🪙 — you have **${coins.toLocaleString()}**.`,
        ...EPHEMERAL,
      });
    }
    // Bank what the old level produced before the rate changes.
    const pending = bakeryCollect(level, Number(profile.bakery_at));
    await updateGameProfile(guildId, userId, {
      bakery_level: level + 1,
      bakery_at: Date.now(),
    });
    if (pending) await bumpGameProfile(guildId, userId, 'cookies', pending);   // added, so cookies clicked meanwhile stay
    return interaction.reply({
      content: `🏭 Bakery upgraded to level **${level + 1}** — **${bakeryRate(level + 1)}** cookies/min.` +
        (pending ? ` Banked **${pending.toLocaleString()}** cookies from the old line.` : ''),
    });
  }

  if (action === 'collect') {
    if (!level) return interaction.reply({ content: '🏭 You have no bakery yet. `/cat game bakery action:upgrade`.', ...EPHEMERAL });
    const pending = bakeryCollect(level, Number(profile.bakery_at));
    if (!pending) return interaction.reply({ content: '🏭 Nothing baked yet. Come back in a minute.', ...EPHEMERAL });
    // Sell the cookies as they come out of the oven.
    await updateGameProfile(guildId, userId, { bakery_at: Date.now() });
    await bumpGameProfile(guildId, userId, 'cookies', pending);
    await addCoins(guildId, userId, pending);
    return interaction.reply({
      content: `🏭 Collected **${pending.toLocaleString()}** cookies and sold them for **${pending.toLocaleString()}** 🪙.`,
    });
  }

  const pending = bakeryCollect(level, Number(profile.bakery_at));
  const embed = new EmbedBuilder().setColor(COLOR)
    .setTitle('🏭 Your bakery')
    .setDescription(level
      ? `Level **${level}** — **${bakeryRate(level)}** cookies/min.\nWaiting to collect: **${pending.toLocaleString()}** 🍪 *(idle caps at 12h)*`
      : 'You have no bakery. Build one with `action:upgrade`.')
    .addFields({
      name: level >= BAKERY_MAX_LEVEL ? 'Maxed' : `Upgrade to level ${level + 1}`,
      value: level >= BAKERY_MAX_LEVEL ? '—' : `**${bakeryCost(level).toLocaleString()}** 🪙`,
    })
    .setFooter(await balanceFooter(guildId, userId));
  return interaction.reply({ embeds: [embed], ...EPHEMERAL });
});

// ── Blackjack ────────────────────────────────────────────────────────────────

/** A hand as an embed; `money` writes an amount (the coin game shows the server's own currency). */
export function blackjackEmbed(state, { reveal, money = n => `${n.toLocaleString()} 🪙` }) {
  const dealer = reveal ? state.dealer.join(' ') : `${state.dealer[0]} ❔`;
  const dealerValue = reveal ? ` (**${handValue(state.dealer)}**)` : '';
  const embed = new EmbedBuilder().setColor(state.done ? resultColour(state.net) : COLOR)
    .setTitle('🃏 Blackjack')
    .addFields(
      { name: 'Your hand', value: `${state.player.join(' ')} (**${handValue(state.player)}**)` },
      { name: 'Dealer', value: `${dealer}${dealerValue}` },
    );
  if (state.done) {
    const verdict = {
      bust: 'You busted.', 'dealer-bust': 'Dealer busted — you win!',
      win: 'You win!', loss: 'Dealer wins.', push: 'Push — stake returned.',
    }[state.outcome];
    embed.setDescription(`${state.blackjack ? '**BLACKJACK!** ' : ''}${verdict}\n**${state.net > 0 ? '+' : ''}${money(state.net)}**`);
  } else {
    embed.setDescription(`Bet: **${money(state.bet)}**`);
  }
  return embed;
}

/** Hit and Stand. The prefix says whose table it is: cbg:bj for Cat Bot, gbj for /economy gamble. */
export const blackjackRow = (prefix = 'cbg:bj', disabled = false) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`${prefix}:hit`).setLabel('Hit').setStyle(ButtonStyle.Primary).setDisabled(disabled),
  new ButtonBuilder().setCustomId(`${prefix}:stand`).setLabel('Stand').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
);

export async function runBlackjack(interaction, bet) {
  if (!await stake(interaction, bet)) return;
  const state = startBlackjack(bet);

  // A natural 21 pays immediately — there's nothing to decide.
  if (handValue(state.player) === 21) {
    const final = blackjackStand(state);
    const quests = await settle(interaction.guildId, interaction.user.id, 'blackjack',
      { bet, payout: final.payout, won: final.won });
    const embed = blackjackEmbed(final, { reveal: true });
    embed.setDescription(`${embed.data.description}${quests}`);
    return interaction.reply({ embeds: [embed] });
  }

  await openTable(interaction, blackjackTables, state, { embeds: [blackjackEmbed(state, { reveal: false })], components: [blackjackRow()] });
}

/** Pay a finished hand, once, and show it. `show` edits the message the table is on. */
async function finishBlackjack(table, final, show, note = '') {
  const quests = await settle(table.guildId, table.userId, 'blackjack',
    { bet: final.bet, payout: final.payout, won: final.won });
  const embed = blackjackEmbed(final, { reveal: true });
  embed.setDescription(`${note ? `${note}\n` : ''}${embed.data.description}${quests}`);
  embed.setFooter(await balanceFooter(table.guildId, table.userId));
  return show({ embeds: [embed], components: [blackjackRow('cbg:bj', true)] });
}

export async function handleBlackjackButton(interaction, action) {
  const texts = { over: 'That hand has already been settled.', notYours: "That's not your hand." };
  return takeTurn(interaction, blackjackTables, texts, async table => {
    await interaction.deferUpdate().catch(() => {});
    table.state = action === 'hit' ? blackjackHit(table.state) : blackjackStand(table.state);
    if (table.state.done) {
      if (await blackjackTables.close(table)) await finishBlackjack(table, table.state, m => interaction.editReply(m));
    } else if (await blackjackTables.save(table)) {
      await interaction.editReply({ embeds: [blackjackEmbed(table.state, { reveal: false })], components: [blackjackRow()] });
    }
  });
}

// ── Pig ──────────────────────────────────────────────────────────────────────

const pigRow = (disabled = false) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('cbg:pig:roll').setLabel('Roll').setStyle(ButtonStyle.Primary).setDisabled(disabled),
  new ButtonBuilder().setCustomId('cbg:pig:bank').setLabel('Bank').setStyle(ButtonStyle.Success).setDisabled(disabled),
);

function pigEmbed(state, extra = '') {
  return new EmbedBuilder().setColor(COLOR)
    .setTitle('🐷 Pig')
    .setDescription(
      `Bet **${state.bet.toLocaleString()}** 🪙 · pot **${state.pot}**\n` +
      `Banking now pays **${pigPayout(state.bet, state.pot).toLocaleString()}** 🪙.\n` +
      'Roll a **1** and you lose everything.' + (extra ? `\n\n${extra}` : ''));
}

export async function runPig(interaction, bet) {
  if (!await stake(interaction, bet)) return;
  const state = { bet, pot: 0 };
  await openTable(interaction, pigTables, state, { embeds: [pigEmbed(state)], components: [pigRow()] });
}

/** Pay the pot, once the table is closed. */
async function bankPig({ guildId, userId, state: { bet, pot } }, show, note = '') {
  const payout = pigPayout(bet, pot);
  const quests = await settle(guildId, userId, 'pig', { bet, payout, won: payout > bet });
  if (pot > Number((await getGameProfile(guildId, userId)).best_pig)) await updateGameProfile(guildId, userId, { best_pig: pot });
  const embed = new EmbedBuilder().setColor(resultColour(payout - bet)).setTitle('🐷 Pig')
    .setDescription(`${note ? `${note}\n` : ''}🏦 You bank a pot of **${pot}** for **${payout.toLocaleString()}** 🪙.\n**${sign(payout - bet)}** 🪙${quests}`)
    .setFooter(await balanceFooter(guildId, userId));
  return show({ embeds: [embed], components: [pigRow(true)] });
}

export async function handlePigButton(interaction, action) {
  const texts = { over: 'That game has already ended.', notYours: "That's not your game." };
  return takeTurn(interaction, pigTables, texts, async table => {
    await interaction.deferUpdate().catch(() => {});
    const { bet, pot } = table.state;
    if (action !== 'roll') {
      if (await pigTables.close(table)) await bankPig(table, m => interaction.editReply(m));
      return;
    }

    const r = pigRoll(pot);
    if (!r.busted) {
      table.state = { bet, pot: r.pot };
      if (await pigTables.save(table)) await interaction.editReply({ embeds: [pigEmbed(table.state, `🎲 You rolled a **${r.die}**.`)], components: [pigRow()] });
      return;
    }
    if (!await pigTables.close(table)) return;
    const quests = await settle(table.guildId, table.userId, 'pig', { bet, payout: 0, won: false });
    const embed = new EmbedBuilder().setColor(themeColor(interaction.guildId, 'danger')).setTitle('🐷 Pig')
      .setDescription(`🎲 You rolled a **1**. The pig eats it all.\n**${sign(-bet)}** 🪙${quests}`)
      .setFooter(await balanceFooter(table.guildId, table.userId));
    await interaction.editReply({ embeds: [embed], components: [pigRow(true)] });
  });
}

// ── Tic-tac-toe ──────────────────────────────────────────────────────────────

const MARK = { X: '❌', O: '⭕' };

function tttRows(board, disabled = false) {
  return [0, 3, 6].map(start => new ActionRowBuilder().addComponents(
    ...board.slice(start, start + 3).map((cell, i) => {
      const idx = start + i;
      return new ButtonBuilder()
        .setCustomId(`cbg:ttt:${idx}`)
        .setLabel(cell ? MARK[cell] : '​')
        .setStyle(cell === 'X' ? ButtonStyle.Primary : cell === 'O' ? ButtonStyle.Danger : ButtonStyle.Secondary)
        .setDisabled(disabled || !!cell);
    })));
}

function tttEmbed(bet, body, net = null) {
  return new EmbedBuilder().setColor(net === null ? COLOR : resultColour(net))
    .setTitle('⭕ Tic-Tac-Toe')
    .setDescription(`Bet **${bet.toLocaleString()}** 🪙 — you are ❌.\n${body}`);
}

export async function runTicTacToe(interaction, bet) {
  if (!await stake(interaction, bet)) return;
  const board = Array(9).fill(null);
  await openTable(interaction, tttTables, { board, bet }, {
    embeds: [tttEmbed(bet, 'The cat plays perfectly. A **draw** returns your stake; a **win** is impossible… probably.')],
    components: tttRows(board),
  });
}

export async function handleTicTacToeButton(interaction, cellRaw) {
  const texts = { over: 'That game has already ended.', notYours: "That's not your game." };
  return takeTurn(interaction, tttTables, texts, async table => {
    const cell = Number(cellRaw);
    const { bet } = table.state;
    if (!Number.isInteger(cell) || cell < 0 || cell > 8 || table.state.board[cell]) {
      return interaction.reply({ content: 'That square is taken.', ...EPHEMERAL });
    }

    await interaction.deferUpdate().catch(() => {});
    const board = [...table.state.board];
    board[cell] = 'X';
    let winner = tttWinner(board);
    if (!winner) {
      board[tttBotMove(board)] = 'O';
      winner = tttWinner(board);
    }
    table.state = { board, bet };
    if (!winner) {
      if (await tttTables.save(table)) await interaction.editReply({ embeds: [tttEmbed(bet, 'Your move.')], components: tttRows(board) });
      return;
    }

    if (!await tttTables.close(table)) return;
    // A draw refunds; a loss keeps the stake. Perfect play means 'X' shouldn't happen.
    const payout = winner === 'X' ? bet * 3 : (winner === 'draw' ? bet : 0);
    const quests = await settle(table.guildId, table.userId, 'tictactoe', { bet, payout, won: winner === 'X' });

    const body = {
      X: '🎉 You **beat** the cat. That should not be possible.',
      O: '😼 The cat wins.',
      draw: '🤝 A draw — stake returned.',
    }[winner];
    const embed = tttEmbed(bet, `${body}\n**${sign(payout - bet)}** 🪙${quests}`, payout - bet)
      .setFooter(await balanceFooter(table.guildId, table.userId));
    await interaction.editReply({ embeds: [embed], components: tttRows(board, true) });
  });
}

// ── Button router ────────────────────────────────────────────────────────────

/** customId: `cbg:<game>:<action>` */
export async function handleCatGameButton(interaction) {
  try {
    const [, game, action] = interaction.customId.split(':');
    if (game === 'bj') return await handleBlackjackButton(interaction, action);
    if (game === 'pig') return await handlePigButton(interaction, action);
    if (game === 'ttt') return await handleTicTacToeButton(interaction, action);
  } catch (err) {
    logger.error(`[CatBot] game button failed: ${err.message}`);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: 'Something went wrong with that game.', ...EPHEMERAL }).catch(() => {});
    }
  }
}
