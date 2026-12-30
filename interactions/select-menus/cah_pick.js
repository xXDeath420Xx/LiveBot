/**
 * Select-menu handler for CAH card picks. CustomId: `cah_pick:<gameId>`.
 *
 * Discord StringSelectMenu preserves the user's selection ORDER in `values[]`,
 * which is critical for pick-N black cards where the order fills in blanks.
 *
 * If the player picked any blank cards (negative id), we open a modal to
 * collect the custom text(s) before submitting. Otherwise we submit
 * immediately.
 */
import { cahAction } from '../../core/cah-actions.js';
import { cahErrorText } from '../../core/cah-text.js';
import { modalForm } from '../../core/modal-form.js';

// Stash pending picks while we collect blank-card text via modal (the select menu and its modal reach the same process)
const pendingPicks = new Map();   // `${userId}:${gameId}` -> { ids: number[], blankIndexes: number[] }

export async function handleCahPick(interaction) {
    const [, gameId] = interaction.customId.split(':');

    const ids = interaction.values.map(v => parseInt(v, 10));
    const blankIdx = ids.map((id, i) => id < 0 ? i : -1).filter(i => i >= 0);

    if (blankIdx.length === 0) {
        // Here or in the bot process, wherever the game is held (core/cah-actions.js)
        const r = await cahAction('submit', { gameId, userId: interaction.user.id, picks: ids });
        if (!r.ok) return interaction.reply({ content: `❌ ${cahErrorText(r.reason, { ...r, guildId: interaction.guildId })}`, ephemeral: true });
        return interaction.update({ content: '✅ Submitted. Waiting on others.', embeds: [], components: [] });
    }

    // Stash and ask the player to fill in the blanks
    const key = `${interaction.user.id}:${gameId}`;
    pendingPicks.set(key, { ids, blankIndexes: blankIdx });

    const modal = modalForm(`cah_blank:${gameId}`, 'Fill in your blank card(s)',
        blankIdx.slice(0, 5).map((i) => ({ id: `blank_${i}`, label: `Card #${i + 1} answer`, min: 1, max: 200 })));
    return interaction.showModal(modal);
}

export function consumePending(userId, gameId) {
    const key = `${userId}:${gameId}`;
    const pending = pendingPicks.get(key);
    pendingPicks.delete(key);
    return pending;
}
