import logger from '../../utils/logger.js';
import { sanitizeUserText } from '../../core/fourthwall-helpers.js';

export async function handleFourthwallSetupSubmit(interaction) {
    if (!interaction.memberPermissions?.has('ManageGuild')) {
        return interaction.reply({ content: 'Requires Manage Server permission', ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });

    const value = (id) => (interaction.fields.getTextInputValue(id) || '').trim();
    try {
        const mgr = interaction.client.fourthwallManager;
        if (!mgr) throw new Error('Fourthwall manager not initialized');
        const result = await mgr.connectShop({
            guildId: interaction.guildId,
            apiUser: value('api_user'), apiPass: value('api_pass'), signingSecret: value('signing_secret'),
            storefrontToken: value('storefront_token') || null,
            connectedBy: interaction.user.id
        });
        await interaction.editReply(
            `Connected **${sanitizeUserText(result.shopName)}** (\`${result.shopHandle}\`).\n` +
            'Choose where its orders and donations go with `/fourthwall default-channel` and `/fourthwall route`, or on the Fourthwall page of the dashboard. ' +
            'To try it, choose Send test notification in Fourthwall, next to the new webhook.'
        );
    } catch (err) {
        logger.error('[FW Setup Modal] failed', { err: err.message });
        await interaction.editReply(err.fourthwall ? err.message : 'The shop could not be connected. Try again in a minute.');
    }
}
