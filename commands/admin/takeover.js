/*
 * /takeover — migrate a server off its third-party bots, one channel at a time.
 *
 * `plan` is read-only and safe to run at any moment. `apply` writes config rows only; it
 * never posts, edits or deletes a message in any channel, and it refuses to run without a
 * fresh plan confirmed by a button.
 */
import {
  SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} from 'discord.js';
import { plan, apply, detectBots, executeAll } from '../../core/takeover-manager.js';
import { getLatestScan } from '../../core/guild-analyzer.js';
import { soakWaiverTyped, SOAK_PHRASE } from '../../core/bot-retirement.js';

/**
 * `/takeover execute` typed as text, with the phrase and the server name not given by name: the words are
 * dealt out to the options in order, so the phrase ends up in `confirm` or `exclude`, or split over two of them.
 */
export function soakPhraseMisplaced(confirm, waiver, exclude) {
  if (soakWaiverTyped(waiver)) return false;
  const phrase = new RegExp(`(^|\\s)${SOAK_PHRASE.split(/\s+/).join('\\s+')}(\\s|$)`, 'i');
  return phrase.test([confirm, waiver, exclude].filter(v => v != null).join(' '));
}

/** How to give the two confirmations so that each reaches its own option, in the boxes or typed. */
export const howToGive = (serverName) => `Give each by its name: \`confirm:${serverName}\` and \`waive-soak:${SOAK_PHRASE}\`. `
  + `Typed as text that is: \`takeover execute confirm:${serverName} waive-soak:${SOAK_PHRASE}\`.`;
import { isSuperAdmin } from '../../utils/constants.js';
import logger from '../../utils/logger.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const COLOR = 0xF2A65A;
const PLAN_TTL_MS = 10 * 60 * 1000;

// messageId -> { plan, userId, guildId, timer }. A plan must be applied from its own
// message, so nobody can approve a plan they never saw.
const pending = new Map();

function stash(messageId, entry) {
  const timer = setTimeout(() => pending.delete(messageId), PLAN_TTL_MS);
  if (timer.unref) timer.unref();
  pending.set(messageId, { ...entry, timer });
}

function renderPlan(p) {
  const embed = new EmbedBuilder().setColor(COLOR)
    .setTitle(`Takeover plan — ${p.guildName}`)
    .setDescription(
      `Found **${p.bots.length}** known bot(s) here. Nothing below posts, edits or deletes ` +
      'any message — takeover only writes configuration.');

  const line = s => {
    const icon = s.done ? '✅' : s.blocked ? '⛔' : '▫️';
    const replaces = s.replaces ? ` *(replaces ${s.replaces})*` : '';
    const detail = s.blocked ? `\n   ⛔ ${s.blocked}` : (s.note ? `\n   ↳ ${s.note}` : '');
    const target = s.channelName && s.channelName !== '—' ? ` → #${s.channelName}` : '';
    const extra = s.key === 'counting' && !s.blocked
      ? `\n   ↳ resumes at **${(Number(s.lastNumber) || 0) + 1}**, ${s.failMode === 'delete' ? 'wrong numbers deleted, never resets' : 'resets on a wrong number'}` +
        `${s.deleteChatter ? ', chatter deleted' : ''}`
      : '';
    return `${icon} **${s.label}**${target}${replaces}${extra}${detail}`;
  };

  if (p.steps.length) {
    // Discord caps a field at 1024 chars; split rather than truncate silently.
    const chunks = [];
    let buf = '';
    for (const s of p.steps) {
      const t = line(s) + '\n';
      if (buf.length + t.length > 1000) { chunks.push(buf); buf = ''; }
      buf += t;
    }
    if (buf) chunks.push(buf);
    chunks.forEach((c, i) => embed.addFields({ name: i ? '​' : 'Steps', value: c }));
  } else {
    embed.addFields({ name: 'Steps', value: 'Nothing to do.' });
  }

  if (p.unreplaceable.length) {
    embed.addFields({
      name: '⚠️ Cannot be replaced — keep these bots',
      value: p.unreplaceable.map(b => `• **${b.name}** — ${b.why ?? 'nothing of ours does its job'}`).join('\n').slice(0, 1024),
    });
  }

  const redundant = p.bots.filter(b => b.feature && p.steps.some(s => s.replaces === b.name && (s.done || !s.blocked)));
  if (redundant.length) {
    embed.addFields({
      name: 'Ready for the removal checks once applied',
      value: redundant.map(b => `• ${b.name} \`${b.id}\``).join('\n').slice(0, 1024),
    });
  }

  embed.setFooter({ text: `${p.actionable.length} step(s) ready to apply · plan expires in 10 minutes` });
  return embed;
}

export default {
  category: 'admin',
  data: new SlashCommandBuilder()
    .setName('takeover')
    .setDescription('[Owner] Migrate this server off its third-party bots')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(s => s.setName('plan').setDescription('Show exactly what a takeover would change. Changes nothing.')
      .addChannelOption(o => o.setName('counting-channel').setDescription('Override the detected counting channel'))
      .addChannelOption(o => o.setName('cat-channel').setDescription('Where Cat Bot should spawn cats'))
      .addStringOption(o => o.setName('on-wrong-number').setDescription('Counting: what happens on a wrong number')
        .addChoices(
          { name: 'Delete it, never reset (infinite attempts)', value: 'delete' },
          { name: 'Reset the count to 0', value: 'reset' }))
      .addBooleanOption(o => o.setName('react-on-valid').setDescription('Counting: react ✅ on every valid count'))
      .addBooleanOption(o => o.setName('announce-milestones').setDescription('Counting: announce milestones'))
      .addBooleanOption(o => o.setName('delete-chatter').setDescription('Counting: delete non-numeric messages too')))
    .addSubcommand(s => s.setName('bots').setDescription('List the known bots present in this server'))
    .addSubcommand(s => s.setName('execute')
      .setDescription('Run the ENTIRE takeover in one go: config, panels, tree fire, and remove every incumbent.')
      .addStringOption(o => o.setName('confirm')
        .setDescription('Type the server name EXACTLY to run for real. Leave blank for a dry run (changes nothing).'))
      .addStringOption(o => o.setName('waive-soak')
        .setDescription('Type SKIP SOAK to skip the 24h wait on removals. Only the wait, never the parity checks'))
      .addStringOption(o => o.setName('exclude')
        .setDescription('Comma-separated bot IDs to leave alone (after reading a dry run)'))),

  async execute(interaction) {
    if (!interaction.guild) return interaction.reply({ content: 'Servers only.', ...EPHEMERAL });
    // Takeover rewires a whole guild. Owner-only, not merely Administrator.
    if (!isSuperAdmin(interaction.user.id) && interaction.user.id !== interaction.guild.ownerId) {
      return interaction.reply({ content: 'Only the server owner can run a takeover.', ...EPHEMERAL });
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'bots') {
      await interaction.deferReply(EPHEMERAL);
      const bots = await detectBots(interaction.guild);
      if (!bots.length) return interaction.editReply('No known third-party bots detected here.');
      const embed = new EmbedBuilder().setColor(COLOR).setTitle('Known bots in this server')
        .setDescription(bots.map(b => b.feature
          ? `✅ **${b.name}** — we cover this (\`${b.feature}\`)`
          : `⚠️ **${b.name}** — ${b.why ?? 'nothing of ours does its job'}`).join('\n').slice(0, 4000));
      return interaction.editReply({ embeds: [embed] });
    }

    if (sub === 'execute') {
      await interaction.deferReply(EPHEMERAL);
      const guild = interaction.guild;

      // A dry run is the default. Going live needs the server name typed — a real barrier, so "go"
      // can never be an accident — but a forgiving one: plenty of server names carry a CURLY
      // apostrophe, and refusing a run because someone typed a normal ' would be a confirmation that
      // punishes correctness. Fold the quote variants and surrounding space; nothing else.
      const norm = (s) => String(s ?? '').replace(/[’‘‛]/g, "'").replace(/[“”]/g, '"').trim();
      const confirm = interaction.options.getString('confirm');
      const live = !!confirm && norm(confirm) === norm(guild.name);
      // Typed without names (`takeover execute My Server SKIP SOAK`) the words land in the wrong options: the
      // refusal used to say that the server name did not match, and not how to give the phrase.
      if (soakPhraseMisplaced(live ? null : confirm, interaction.options.getString('waive-soak'), interaction.options.getString('exclude'))) {
        return interaction.editReply(`The words ${SOAK_PHRASE} were not read as \`waive-soak\`, so nothing ran. ${howToGive(guild.name)}`);
      }
      if (confirm && !live) {
        return interaction.editReply(`That did not match. To run for real, type the server name exactly: **${guild.name}**. Nothing ran. ${howToGive(guild.name)}`);
      }
      // Default no, like the dashboard, which asks for SKIP SOAK (H-809; it defaulted to yes here).
      // The same phrase the dashboard asks for. Anything else typed here is refused, not read as "no".
      const typedWaiver = interaction.options.getString('waive-soak');
      if (typedWaiver != null && !soakWaiverTyped(typedWaiver)) {
        return interaction.editReply(`To skip the 24h wait, \`waive-soak\` must be exactly: ${SOAK_PHRASE}. Nothing was changed. Leave it empty to keep the wait. ${howToGive(guild.name)}`);
      }
      const waiveSoak = typedWaiver != null;
      const exclude = (interaction.options.getString('exclude') ?? '').split(',').map(s => s.trim()).filter(Boolean);

      // The scan is needed by BOTH paths, not just the live one: the dry run's whole job is to
      // predict the gates, and the evidence gate reads the scan. Fetching it only for live runs is
      // what made the dry run report "no completed scan" for every bot and predict nothing would run.
      // A scan that cannot be read is said to be unreadable. It used to read as "no scan", and the dry run then
      // predicted with none and did not say so.
      let scan;
      try { scan = await getLatestScan(guild.id); }
      catch (err) {
        logger.error(`[Takeover] could not read the scan of ${guild.id}: ${err.message}`);
        return interaction.editReply('The scan of this server could not be read just now. Nothing was changed. Run this again in a minute.');
      }
      if (live && scan?.status !== 'complete') {
        return interaction.editReply('A finished scan is required before a real run. On the dashboard, open "Replace other bots", press "Start scan" under "Scan the server", wait for it to end, then run this again.');
      }
      const scanId = scan?.status === 'complete' ? scan.id : undefined;

      let res;
      try {
        res = await executeAll(guild, {
          scanId, userId: interaction.user.id, overrideSoak: waiveSoak, dryRun: !live, exclude,
        });
      } catch (err) {
        logger.error(`[Takeover] executeAll failed: ${err.message}`, { stack: err.stack });
        return interaction.editReply(`Takeover ${live ? 'run' : 'dry run'} failed: ${err.message}`);
      }

      const lines = res.order.map(a => {
        const icon = res.dryRun
          ? (a.willRun ? '✅' : '⏭️')
          : (/SKIPPED|FAILED|ERROR|MANUAL|LEFT IN PLACE/.test(a.outcome) ? '⚠️' : '✅');
        return `${icon} **${a.label}**\n   ↳ ${a.outcome}`;
      }).join('\n');

      const embed = new EmbedBuilder()
        .setColor(res.dryRun || !res.willRunCount ? COLOR : 0x57F287)
        .setTitle(res.dryRun
          ? `Dry run — ${res.willRunCount}/${res.order.length} will run (nothing changed)`
          // A run in which nothing could run is not "executed" in green.
          : res.willRunCount ? `Takeover executed — ${res.willRunCount}/${res.order.length} actions`
            : `Nothing was changed — 0 of ${res.order.length} actions could run`)
        .setDescription((lines || 'Nothing to do.').slice(0, 3600))
        .setFooter({ text: res.dryRun
          ? `Nothing was changed. Re-run with confirm:${guild.name} to do it for real.`
          : `soak ${waiveSoak ? 'waived' : 'enforced'}` });

      const extras = [];
      if (res.followUps.length) extras.push(`**Manual follow-ups:**\n${res.followUps.map(f => `• ${f}`).join('\n')}`);
      if (res.kept.length) extras.push(`**Left alone:** ${res.kept.join(', ')}`);
      if (extras.length) embed.addFields({ name: '​', value: extras.join('\n\n').slice(0, 1024) });

      if (!res.dryRun) {
        void logFeatureEvent(() => (guild), 'system.setupApplied', () => ({
          title: '🛠️ Setup Applied',
          description: `A full takeover ran with \`/utilities takeover execute\`: ${res.willRunCount} of ${res.order.length} action(s) ran.`,
          fields: [
            ['Source', '/utilities takeover execute'],
            ['By', userLabel(interaction.user)],
            ['Soak', waiveSoak ? 'Waived' : 'Enforced'],
            ['Left alone', res.kept.length ? res.kept.join(', ') : null, false],
            ['Manual follow-ups', res.followUps.length ? res.followUps.map(f => `• ${f}`).join('\n') : null, false],
          ],
        }));
      }

      return interaction.editReply({ embeds: [embed] });
    }

    // plan
    await interaction.deferReply(EPHEMERAL);
    const opts = {
      countingChannel: interaction.options.getChannel('counting-channel') ?? undefined,
      catChannel: interaction.options.getChannel('cat-channel') ?? undefined,
      failMode: interaction.options.getString('on-wrong-number') ?? 'delete',
      reactOnValid: interaction.options.getBoolean('react-on-valid') ?? false,
      announceMilestones: interaction.options.getBoolean('announce-milestones') ?? false,
      deleteChatter: interaction.options.getBoolean('delete-chatter') ?? true,
      allowSameUser: false,
    };

    let p;
    try {
      p = await plan(interaction.guild, opts);
    } catch (err) {
      logger.error(`[Takeover] plan failed: ${err.message}`, { stack: err.stack });
      return interaction.editReply(`Could not build a plan: ${err.message}`);
    }

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('tko:apply').setLabel(`Apply ${p.actionable.length} step(s)`)
        .setStyle(ButtonStyle.Danger).setDisabled(!p.actionable.length),
      new ButtonBuilder().setCustomId('tko:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    );

    await interaction.editReply({ embeds: [renderPlan(p)], components: [row] });
    const msg = await interaction.fetchReply().catch(() => null);
    if (msg?.id) stash(msg.id, { plan: p, userId: interaction.user.id, guildId: interaction.guildId });
  },
};

/** Button handler: `tko:apply` / `tko:cancel`. Registered in interactions/handlerRegistry.js. */
export async function handleTakeoverButton(interaction) {
  const entry = pending.get(interaction.message.id);
  if (!entry) {
    return interaction.reply({ content: 'That plan has expired. Run `/utilities takeover plan` again.', ...EPHEMERAL });
  }
  if (entry.userId !== interaction.user.id) {
    return interaction.reply({ content: 'That is not your plan.', ...EPHEMERAL });
  }

  const [, action] = interaction.customId.split(':');
  pending.delete(interaction.message.id);

  if (action === 'cancel') {
    return interaction.update({ content: 'Takeover cancelled. Nothing was changed.', embeds: [], components: [] });
  }

  await interaction.deferUpdate().catch(() => {});
  let results;
  try {
    results = await apply(interaction.guild, entry.plan, undefined, { userId: interaction.user.id });
  } catch (err) {
    logger.error(`[Takeover] apply failed: ${err.message}`, { stack: err.stack });
    return interaction.editReply({ content: `Takeover failed: ${err.message}`, embeds: [], components: [] });
  }

  const icon = { applied: '✅', 'already-done': '⏭️', blocked: '⛔', failed: '❌' };
  const body = results.map(r => `${icon[r.outcome] ?? '⛔'} **${r.label}**${r.error ? ` — ${r.error}` : icon[r.outcome] ? '' : ` — ${r.outcome}`}`).join('\n')
    || 'Nothing to do.';
  const applied = results.filter(r => r.outcome === 'applied').length;
  if (applied) {
    const failedSteps = results.filter(r => r.outcome === 'failed' || r.outcome === 'blocked');
    void logFeatureEvent(() => (interaction.guild), 'system.setupApplied', () => ({
      title: '🛠️ Setup Applied',
      description: `A takeover plan was applied with \`/utilities takeover\`: ${applied} step(s) set up.`,
      fields: [
        ['Source', '/utilities takeover'],
        ['By', userLabel(interaction.user)],
        ['Set up', results.filter(r => r.outcome === 'applied').map(r => r.label).join(', '), false],
        ['Not applied', failedSteps.length ? failedSteps.map(r => `${r.label}${r.error ? ` — ${r.error}` : ''}`).join('\n') : null, false],
      ],
    }));
  }

  const embed = new EmbedBuilder().setColor(applied ? 0x57F287 : COLOR)
    .setTitle(applied ? 'Takeover applied' : 'Nothing was applied')
    .setDescription(body.slice(0, 4000))
    .setFooter({ text: `${applied} of ${results.length} step(s) applied` });

  await interaction.editReply({ embeds: [embed], components: [] });

  const redundant = entry.plan.bots.filter(b => b.feature && results.some(r => r.replaces === b.name && r.outcome === 'applied'));
  if (redundant.length) {
    await interaction.followUp({
      // Applied is not removable: the removal has checks of its own, and they are run on the dashboard.
      content: '**Ready for the removal checks:** ' + redundant.map(b => `${b.name} (\`${b.id}\`)`).join(', ') +
        '\nOn the dashboard, open "Replace other bots". Under "What we found", open each of them and press "Remove this bot" once its checks pass.',
      ...EPHEMERAL,
    }).catch(() => {});
  }
}
