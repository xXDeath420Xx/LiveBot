/*
 * `/tools checkurl` — the "Report as phishing" / "Dispute this block" buttons under the result, and the modal
 * that asks why (core/domain-reports.js files it; the bot owner reviews it on the dashboard's Domain Reports
 * page and the reporter is told the outcome by DM). The checked host rides in a 30-minute token
 * (core/domain-reports.js rememberCheck); only the person who ran the check can use the buttons.
 * "This was wrong" on a phishing alert (core/phishing-notice.js) opens the same modal, for staff.
 *
 *   domrep_report:<token>     open the "why is this phishing?" modal
 *   domrep_dispute:<token>    open the "why is this block wrong?" modal
 *   phish_wrong:              the same, about the name on the alert
 *   domrep_modal:<kind>:<token>  the modal's submit
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import reports from '../../core/domain-reports.js';
import { MIN_REASON, MAX_REASON } from '../../core/domain-report-logic.js';
import { disputedName } from '../../core/phishing-notice.js';
import { isStaff } from './message_threats.js';
import { modalForm } from '../../core/modal-form.js';

const EPHEMERAL = { flags: 64 };

const askWhy = (kind, token, host) => modalForm(`domrep_modal:${kind}:${token}`, (kind === 'dispute' ? `Dispute the block on ${host}` : `Report ${host}`).slice(0, 45), [
    { id: 'reason', label: kind === 'dispute' ? 'Why is this domain safe?' : 'Why do you think it is phishing?',
        help: kind === 'dispute' ? 'What the site is, who runs it, how you use it.' : 'What it pretends to be, where you saw it, what it asks for.',
        type: 'paragraph', min: MIN_REASON, max: MAX_REASON },
]);

/** `domrep_report:` and `domrep_dispute:` */
export async function handleDomainReportButton(interaction) {
    const [prefix, token] = interaction.customId.split(':');
    const kind = prefix === 'domrep_dispute' ? 'dispute' : 'report';
    const check = reports.peekCheck(token);
    if (!check) return interaction.reply({ content: 'This has expired. Run `/tools checkurl` again.', ...EPHEMERAL });
    if (check.userId !== interaction.user.id) return interaction.reply({ content: 'Only the person who ran the check can use these buttons.', ...EPHEMERAL });
    return interaction.showModal(askWhy(kind, token, check.host));
}

/** `phish_wrong:` */
export async function handlePhishingWrong(interaction) {
    const name = interaction.guild ? disputedName(interaction.message) : null;
    if (!name) return interaction.reply({ content: 'This card is no longer valid.', ...EPHEMERAL });
    if (!await isStaff(interaction)) return interaction.reply({ content: 'You need a moderation permission (or a bot-manager role) to send this.', ...EPHEMERAL });
    return interaction.showModal(askWhy('dispute', reports.rememberCheck(name, interaction.user.id, 'alert'), name));
}

/** The alert after its dispute was sent: who sent it, and no button to send it twice. */
async function markDisputed(interaction, id) {
    const card = interaction.message?.embeds?.[0];
    if (!card) return;
    await interaction.message.edit({
        embeds: [EmbedBuilder.from(card).addFields({ name: 'Disputed', value: `${interaction.user} says this was wrong (dispute #${id}).`, inline: false })],
        components: [], allowedMentions: { parse: [] },
    }).catch(() => {});
}

/** `domrep_modal:` */
export async function handleDomainReportModal(interaction) {
    const [, kind, token] = interaction.customId.split(':');
    const check = reports.peekCheck(token);
    if (!check || check.userId !== interaction.user.id) {
        return interaction.reply({ content: 'This has expired. Press the button or run `/tools checkurl` again.', ...EPHEMERAL });
    }
    if (!interaction.guild) return interaction.reply({ content: 'Reports can only be sent from a server.', ...EPHEMERAL });
    const fromAlert = check.source === 'alert';
    try {
        const out = await reports.submit({
            guild: interaction.guild, user: interaction.user, kind: kind === 'dispute' ? 'dispute' : 'report',
            url: check.host, reason: interaction.fields.getTextInputValue('reason'), source: check.source,
        });
        if (!out.ok) return interaction.reply({ content: out.error, ...EPHEMERAL });
        await interaction.reply({
            content: `Thanks: ${kind === 'dispute' ? 'dispute' : 'report'} #${out.id} for **${out.host}** went to the bot's reviewers. `
                + 'You will get a DM with the outcome (keep DMs from this server open).'
                + (fromAlert ? ' The site stays blocked until then. To allow it in this server now, add it to "Never flag these domains" on the dashboard\'s Phishing links page.' : ''),
            ...EPHEMERAL,
        });
        return fromAlert ? markDisputed(interaction, out.id) : undefined;
    } catch (err) {
        logger.error(`[DomainReports] submit from ${check.source} failed in ${interaction.guildId}: ${err.message}`);
        return interaction.reply({ content: 'Could not send that right now. Try again in a moment.', ...EPHEMERAL });
    }
}
