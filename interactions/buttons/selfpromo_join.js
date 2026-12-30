/**
 * "Add me to self-promo" button (customId: selfpromo_join).
 *
 * The manual path for streamers presence-detection can't catch (Kick has
 * no Discord connection; users who haven't linked Twitch). Level-gated. A button
 * click only needs ViewChannel, so it works in a view-only channel. On click:
 * check the member's level; if they qualify, open the paste-your-links modal.
 */
import logger from '../../utils/logger.js';
import { panelAccess } from '../../core/self-promo-join.js';
import { modalForm } from '../../core/modal-form.js';

export async function handleSelfPromoJoin(interaction) {
  try {
    // Optional tier suffix: `selfpromo_join:<announcementChannelId>` routes this
    // panel to a specific live channel (mod-live / admin-live). Bare
    // `selfpromo_join` uses the guild-default self-promo config.
    const targetChannelId = interaction.customId.split(':')[1] || null;
    const { no } = await panelAccess(interaction, 'selfpromo_join', 'to add yourself to self-promo');
    if (no) return interaction.reply({ content: no, ephemeral: true });

    const modal = modalForm(targetChannelId ? `selfpromo_join_modal:${targetChannelId}` : 'selfpromo_join_modal', 'Add your stream(s)', [
        { id: 'links', label: 'Your channel links', help: 'One per line.', type: 'paragraph',
            placeholder: 'https://twitch.tv/you\nhttps://kick.com/you\nhttps://youtube.com/@you', max: 1000 },
    ]);
    await interaction.showModal(modal);
  } catch (err) {
    logger.error('[SelfPromoJoin] button error', { error: err.message });
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: 'Something went wrong opening the form — try again in a moment.', ephemeral: true }).catch(() => {});
    }
  }
}

export default handleSelfPromoJoin;
