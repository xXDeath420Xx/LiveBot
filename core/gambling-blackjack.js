/*
 * /economy gamble blackjack: the hand Cat Bot deals (core/catbot/minigames.js), played with Hit and Stand for the server's currency.
 *
 * The bet leaves the wallet when the cards are dealt. The table is kept in core/open-games.js, so a restart does not end it, one click
 * settles it once, and a hand nobody plays for five minutes is played as Stand. Buttons: gbj:hit, gbj:stand.
 */
import { MessageFlags } from 'discord.js';
import logger from '../utils/logger.js';
import { changeBalance, getEconomyConfig, formatMoney, logTransaction } from './economy-manager.js';
import { checkBet, coverBet, ledgerText, logGamble } from './gambling-manager.js';
import { startBlackjack, blackjackHit, blackjackStand, handValue } from './catbot/minigames.js';
import { blackjackEmbed, blackjackRow } from './catbot/game-runner.js';
import { openGames, editGameMessage } from './open-games.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const MINUTES = 5;
const PREFIX = 'gbj';
export const PAYS = 'Blackjack pays 2.5x, a win 2x, a draw gives the bet back';

const tables = openGames('blackjack', {
    minutes: MINUTES,
    timeout: async (table) => {
        const { payload } = await finish(table, blackjackStand(table.state));
        payload.content = `<@${table.userId}> No move for ${MINUTES} minutes, so your hand was played as Stand.`;
        await editGameMessage(table, payload);
    },
});

const money = (config) => (amount) => formatMoney(amount, config);

/** Pay a finished hand and write it down. The bet is already out of the wallet, so one ledger row carries the net result. */
async function finish({ guildId, userId }, hand) {
    const { bet, payout } = hand;
    const net = payout - bet;
    const config = await getEconomyConfig(guildId);
    const { wallet } = await changeBalance(guildId, userId, { wallet: payout, earned: Math.max(0, net) });
    const result = `P:${hand.playerValue} D:${hand.dealerValue}`;
    try {
        await logTransaction(guildId, userId, 'gamble', net, wallet - net, wallet, ledgerText('blackjack', result, bet, payout));
    } catch (error) {
        logger.error('[Gambling] A hand of blackjack was paid but its ledger row failed', { guildId, userId, error: error.message });
    }
    await logGamble(guildId, userId, 'blackjack', bet, payout, result);

    const embed = blackjackEmbed(hand, { reveal: true, money: money(config) });
    embed.addFields({ name: 'New balance', value: formatMoney(wallet, config), inline: true }).setFooter({ text: PAYS });
    return {
        payload: { embeds: [embed], components: [blackjackRow(PREFIX, true)] },
        result: { won: payout > bet, betAmount: bet, winAmount: payout, netChange: net, newBalance: wallet },
    };
}

/** Deal a hand. Returns the result when it was over at once (21 with two cards), else null. */
export async function dealBlackjack(interaction, bet) {
    const { guildId } = interaction;
    const userId = interaction.user.id;
    const config = await checkBet(guildId, userId, bet, 'blackjack');
    await changeBalance(guildId, userId, (row) => { coverBet(row, bet, config); return { wallet: -bet }; });
    const hand = startBlackjack(bet);

    if (handValue(hand.player) === 21) {
        const { payload, result } = await finish({ guildId, userId }, blackjackStand(hand));
        await interaction.reply({ ...payload, components: [] });
        return result;
    }

    const embed = blackjackEmbed(hand, { reveal: false, money: money(config) }).setFooter({ text: PAYS });
    const sent = await interaction.reply({ embeds: [embed], components: [blackjackRow(PREFIX)], withResponse: true })
        .catch((error) => { logger.warn(`[Gambling] could not post a blackjack table: ${error.message}`); });
    const message = sent?.resource?.message;
    if (!message?.id) {
        await changeBalance(guildId, userId, { wallet: bet });
        await interaction.followUp({ content: 'The table could not be opened. Your bet is back in your wallet.', ...EPHEMERAL }).catch(() => {});
        return null;
    }
    await tables.open({ key: message.id, guildId, userId, channelId: interaction.channelId, messageId: message.id, state: hand });
    return null;
}

/** Hit or Stand. `onResult(interaction, result)` hears about a finished hand (achievements). */
export async function handleBlackjackButton(interaction, onResult = null) {
    const table = await tables.get(interaction.message.id);
    if (!table) return interaction.reply({ content: 'That hand has already been settled.', ...EPHEMERAL });
    if (table.userId !== interaction.user.id) return interaction.reply({ content: 'That is not your hand. Deal your own with `/economy gamble blackjack`.', ...EPHEMERAL });
    if (table.busy) return interaction.deferUpdate().catch(() => {});   // the click before this one is still being dealt with
    table.busy = true;
    try {
        await interaction.deferUpdate().catch(() => {});
        table.state = interaction.customId.endsWith(':hit') ? blackjackHit(table.state) : blackjackStand(table.state);
        if (!table.state.done) {
            if (!await tables.save(table)) return;
            const config = await getEconomyConfig(table.guildId);
            const embed = blackjackEmbed(table.state, { reveal: false, money: money(config) }).setFooter({ text: PAYS });
            await interaction.editReply({ embeds: [embed], components: [blackjackRow(PREFIX)] });
            return;
        }
        if (!await tables.close(table)) return;
        const { payload, result } = await finish(table, table.state);
        await interaction.editReply(payload);
        await onResult?.(interaction, result);
    } finally {
        table.busy = false;
    }
}

export default { dealBlackjack, handleBlackjackButton };
