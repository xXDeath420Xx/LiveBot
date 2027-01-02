/**
 * /setup interaction handlers.
 *
 * No server-side session: every route is decidable from the customId alone, and
 * every enable is an idempotent upsert. A restart mid-wizard loses nothing, and
 * a stale message from an hour ago still works.
 *
 * customId grammar is `setup_<action>_<arg>`. The arg is taken as "everything
 * after the second underscore" rather than split on every underscore — the old
 * parser used `split('_')[2]`, which would truncate any multi-word key or a
 * category name containing a space or hyphen.
 */
import { PermissionFlagsBits, MessageFlags } from 'discord.js';
import {
    renderHome,
    renderPreset,
    renderBasics,
    renderBasicsDone,
    renderCategory,
    renderFeature,
    renderApplied,
    applyFeature,
    applyPreset,
    setupableFeatures,
    refuseProtection,
    refuseChannel,
    PRESETS,
} from '../core/setup-wizard.js';
import { turnOnBasics } from '../core/basics.js';
import logger from '../utils/logger.js';
import { logFeatureEvent, userLabel } from '../core/feature-log.js';
import { refuseRoles, refuseSwitchOn } from '../core/given-roles.js';

/** Server-log line for a feature switched on from /setup (the wizard re-renders; this is the record). */
function logFeatureApplied(interaction, featureKey, { channelId, roleId } = {}) {
    let name = featureKey;
    try { name = setupableFeatures().find((f) => f.key === featureKey)?.name || featureKey; } catch { /* silent: the name is cosmetic, the key stands in */ }
    void logFeatureEvent(() => (interaction.guild), 'system.setupApplied', () => ({
        title: '🛠️ Setup Applied',
        description: `**${name}** was set up with \`/setup\`.`,
        fields: [
            ['Feature', name],
            ['Channel', channelId ? `<#${channelId}>` : null],
            ['Role', roleId ? `<@&${roleId}>` : null],
            ['By', userLabel(interaction.user)],
        ],
    }));
}

/** setup_<action>_<arg> — arg may itself contain underscores. */
function parse(customId) {
    const m = customId.match(/^setup_([a-z]+)_(.*)$/);
    return m ? { action: m[1], arg: m[2] } : { action: null, arg: '' };
}

async function guard(interaction) {
    if (!interaction.inGuild()) {
        await interaction.reply({
            content: interaction.t?.('errors.guild_only') ?? 'Use this in a server.',
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});   // silent: the refusal is all there was to say; nothing is done either way
        return false;
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({
            content: interaction.t?.('errors.no_permission') ?? '🚫 You need **Manage Server** to use setup.',
            flags: MessageFlags.Ephemeral,
        }).catch(() => {});   // silent: the refusal is all there was to say; nothing is done either way
        return false;
    }
    return true;
}

/**
 * Every press is acknowledged before anything is read from the database: Discord waits three seconds for an
 * answer, and a slow read used to end as "This interaction failed" with the change made all the same.
 * After this the screen is drawn with editReply, and a refusal is a private follow-up.
 */
const acknowledge = (interaction) => interaction.deferUpdate();
const refuse = (interaction, content) => {
    const body = { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
    return interaction.deferred || interaction.replied ? interaction.followUp(body) : interaction.reply(body);
};

/** Switching a feature on gives the roles it has stored again (core/given-roles.js). True when this person may not, and has been told why. */
async function mayNotSwitchOn(interaction, ...features) {
    for (const key of features) {
        const no = await refuseSwitchOn({ guild: interaction.guild, guildId: interaction.guildId, userId: interaction.user.id }, key);
        if (no) return await refuse(interaction, no), true;
    }
    return false;
}

/** Report rather than leave a dead component the user keeps clicking. */
async function fail(interaction, error, context) {
    logger.error('[setup] handler failed', { error: error.message, customId: interaction.customId, ...context });
    const body = { content: `Setup hit an error: ${error.message}`, flags: MessageFlags.Ephemeral };
    // silent: the error itself is logged above; this is only telling the person, and there is no second way to.
    if (interaction.replied || interaction.deferred) await interaction.followUp(body).catch(() => {});
    else await interaction.reply(body).catch(() => {});
}

/** The basics (core/basics.js): it logs, records and answers for itself. */
async function runBasics(interaction, choice = {}) {
    await interaction.deferUpdate();
    const out = await turnOnBasics(interaction.guild, { by: interaction.user, where: '/setup', ...choice });
    return interaction.editReply(renderBasicsDone(interaction.guild, out));
}

/** Buttons: setup_on_*, setup_apply_*, setup_home_*, setup_cat_* */
export async function handleSetupButton(interaction) {
    try {
        if (!(await guard(interaction))) return;
        const { action, arg } = parse(interaction.customId);
        const guildId = interaction.guildId;

        if (action === 'apply' && (arg === 'basics' || arg === 'basics_new')) return await runBasics(interaction, { createChannel: arg === 'basics_new' });
        await acknowledge(interaction);

        if (action === 'home') {
            return interaction.editReply(await renderHome(guildId, interaction.guild.name));
        }

        if (action === 'cat') {
            return interaction.editReply(await renderCategory(guildId, arg));
        }

        if (action === 'on') {
            if (await mayNotSwitchOn(interaction, arg)) return;
            // One of the three protections, where the bot lacks what it needs: said, and left off.
            const cannot = await refuseProtection(interaction.guild, arg);
            if (cannot) return refuse(interaction, cannot);
            await applyFeature(guildId, arg, {});
            logFeatureApplied(interaction, arg);
            // Re-render the feature so the status flips in place. Confirming the
            // click did something beats jumping the user somewhere else.
            return interaction.editReply(await renderFeature(guildId, arg));
        }

        if (action === 'apply') {
            const result = await applyPreset(guildId, arg, { guild: interaction.guild, guildId, userId: interaction.user.id });
            if (result.enabled.length || result.failed.length) {
                const preset = PRESETS[arg];
                void logFeatureEvent(() => (interaction.guild), 'system.setupApplied', () => ({
                    title: '🛠️ Setup Applied',
                    description: `The **${preset?.label || arg}** preset was applied with \`/setup\`.`,
                    fields: [
                        ['Preset', preset ? `${preset.emoji || ''} ${preset.label}`.trim() : arg],
                        ['By', userLabel(interaction.user)],
                        ['Turned on', result.enabled.length ? result.enabled.join(', ') : null, false],
                        ['Failed', result.failed.length ? result.failed.join('\n') : null, false],
                    ],
                }));
            }
            return interaction.editReply(await renderApplied(guildId, arg, result));
        }

        // Unknown action — re-render home rather than leave the message dead.
        return interaction.editReply(await renderHome(guildId, interaction.guild.name));
    } catch (error) {
        await fail(interaction, error, { guildId: interaction.guildId });
    }
}

/** String selects: setup_preset_menu, setup_cat_menu, setup_feat_<Category> */
export async function handleSetupSelect(interaction) {
    try {
        if (!(await guard(interaction))) return;
        const { action } = parse(interaction.customId);
        const chosen = interaction.values?.[0];
        const guildId = interaction.guildId;
        await acknowledge(interaction);

        if (action === 'preset' && chosen === 'basics') return interaction.editReply(await renderBasics(interaction.guild));
        if (action === 'preset') return interaction.editReply(await renderPreset(guildId, chosen, interaction.guild));
        if (action === 'cat') return interaction.editReply(await renderCategory(guildId, chosen));
        if (action === 'feat') return interaction.editReply(await renderFeature(guildId, chosen));

        return interaction.editReply(await renderHome(guildId, interaction.guild.name));
    } catch (error) {
        await fail(interaction, error, { guildId: interaction.guildId });
    }
}

/** Channel select: setup_chan_<featureKey> */
export async function handleSetupChannelSelect(interaction) {
    try {
        if (!(await guard(interaction))) return;
        const { arg: featureKey } = parse(interaction.customId);
        if (featureKey === 'basics') return await runBasics(interaction, { channelId: interaction.values?.[0] });
        const channelId = interaction.values?.[0];
        await acknowledge(interaction);
        // A channel the bot cannot write in: refused with the permission that is missing, nothing saved.
        const cannot = refuseChannel(interaction.guild, channelId);
        if (cannot) return refuse(interaction, cannot);
        if (await mayNotSwitchOn(interaction, featureKey)) return;
        await applyFeature(interaction.guildId, featureKey, { channelId });
        logFeatureApplied(interaction, featureKey, { channelId });
        return interaction.editReply(await renderFeature(interaction.guildId, featureKey, { channelId }));
    } catch (error) {
        await fail(interaction, error, { guildId: interaction.guildId });
    }
}

/** Role select: setup_role_<featureKey> */
export async function handleSetupRoleSelect(interaction) {
    try {
        if (!(await guard(interaction))) return;
        const { arg: featureKey } = parse(interaction.customId);
        const roleId = interaction.values?.[0];
        await acknowledge(interaction);
        // The one feature with a role to choose is verification. It is switched on with it, so a stored unverified role is given again too.
        const no = await refuseRoles({ guild: interaction.guild, guildId: interaction.guildId, userId: interaction.user.id }, 'verified roles', { verified: roleId }, { on: true });
        if (no) return await refuse(interaction, no);
        await applyFeature(interaction.guildId, featureKey, { roleId });
        logFeatureApplied(interaction, featureKey, { roleId });
        return interaction.editReply(await renderFeature(interaction.guildId, featureKey, { roleId }));
    } catch (error) {
        await fail(interaction, error, { guildId: interaction.guildId });
    }
}
