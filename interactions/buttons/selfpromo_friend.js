/**
 * "Track a friend's stream" button + modal (customIds: selfpromo_friend[:<channelId>],
 * selfpromo_friend_modal[:<channelId>]).
 *
 * Sibling of selfpromo_join: same level gate and target channel, but the pasted
 * channels are tracked WITHOUT linking them to the clicker's Discord account —
 * see addFriendsFromText in core/self-promo-join.js.
 */
import logger from '../../utils/logger.js';
import { guildChannel } from '../../utils/guild-channel.js';
import { addFriendsFromText, panelAccess, summarize } from '../../core/self-promo-join.js';
import { modalForm } from '../../core/modal-form.js';

export async function handleSelfPromoFriend(interaction) {
  try {
    const targetChannelId = interaction.customId.split(':')[1] || null;
    const { no } = await panelAccess(interaction, 'selfpromo_friend', 'to add streams');
    if (no) return interaction.reply({ content: no, ephemeral: true });

    const modal = modalForm(targetChannelId ? `selfpromo_friend_modal:${targetChannelId}` : 'selfpromo_friend_modal', 'Track a friend’s stream', [
      { id: 'links', label: 'Their channel links', help: 'One per line.', type: 'paragraph',
        placeholder: 'https://twitch.tv/yourfriend\nhttps://kick.com/yourfriend\nhttps://youtube.com/@yourfriend', max: 1000 },
    ]);
    await interaction.showModal(modal);
  } catch (err) {
    logger.error('[SelfPromoFriend] button error', { error: err.message });
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: 'Something went wrong opening the form — try again in a moment.', ephemeral: true }).catch(() => {});
    }
  }
}

export async function handleSelfPromoFriendModal(interaction) {
  try {
    await interaction.deferReply({ ephemeral: true });
    const { cfg, no } = await panelAccess(interaction, 'selfpromo_friend', 'to add streams');
    if (no) return interaction.editReply(no);

    const text = interaction.fields.getTextInputValue('links');
    const results = await addFriendsFromText(interaction.guild, interaction.user.id, cfg.channelId, text);
    const added = results.filter(r => r.status === 'added');
    const note = added.length ? '\n\n-# These are tracked as a friend’s stream — not linked to your Discord account.' : '';
    await interaction.editReply(summarize(results) + note);

    if (added.length && cfg.channelId) {
      try {
        const ch = await guildChannel(interaction.guild, cfg.channelId);
        if (ch?.isTextBased()) {
          const names = added.map(r => `**${r.username}** (${r.platform})`).join(', ');
          await ch.send({
            embeds: [{
              color: 0x9146FF,
              description: `🎉 <@${interaction.user.id}> added ${names} to the stream alerts — go give them a follow!`,
            }],
            allowedMentions: { parse: [] },
          });
        }
      } catch (e) {
        logger.warn('[SelfPromoFriend] announce failed', { error: e.message });
      }
    }
  } catch (err) {
    logger.error('[SelfPromoFriend] modal error', { error: err.message });
    if (interaction.deferred) await interaction.editReply('Something went wrong adding that stream — ping a mod.').catch(() => {});
  }
}

export default handleSelfPromoFriend;
