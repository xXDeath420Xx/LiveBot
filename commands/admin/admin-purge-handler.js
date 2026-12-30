/*
 * `/utilities erase` — erase departed members' traces. The same jobs as on the Moderation page of the dashboard (core/member-erase.js).
 *
 * Lives here rather than under /admin because that command is at Discord's 8000-character ceiling;
 * see commands/admin/erase.js.
 *
 * Every path here defaults to a DRY RUN and says so. Message deletion is irreversible, Discord
 * offers no undo, and on a server with real history a backfill can run to tens of thousands of
 * deletions — so "show me what this would do" is the default and the live run needs the server name
 * typed, the same barrier the takeover uses.
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { actorIn } from '../../core/staff-rights.js';
import { channelList } from '../../core/hidden-channels.js';
import { channelScope, findDeparted } from '../../core/member-purge.js';
import { NEEDED, countErase, eraseNow, lastJobs, resumeErase, saveEraseSettings, stopErase } from '../../core/member-erase.js';

const EPHEMERAL = { flags: 64 };
const norm = (v) => String(v ?? '').replace(/[’‘‛]/g, "'").replace(/[“”]/g, '"').trim();

/** The options of `settings` and the columns they set. */
const SWITCHES = { enabled: 'enabled', 'on-leave': 'on_leave', 'on-kick': 'on_kick', 'on-ban': 'on_ban', 'include-mentions': 'include_mentions', 'exempt-mod-logs': 'exempt_mod_logs', archive: 'archive_before' };

export async function handle(interaction) {
  const sub = interaction.options.getSubcommand();
  const guild = interaction.guild;
  const by = interaction.user.id;

  // Which subcommand, by name. Without this the only trace of an /erase is "executed /erase", and
  // "did my backfill run?" cannot be answered from the logs at all — which is exactly the question
  // this feature invites the moment somebody uses it.
  logger.info(`[MemberPurge] ${interaction.user.tag} ran /erase ${sub} in ${guild.name} (${guild.id})`);

  // The command is hidden from anyone without Administrator, but a server can show it to others
  // (Integrations), and every part of it names former members or deletes for good.
  if (!(await actorIn(guild, by, { member: interaction.member }))?.free) return interaction.reply({ content: NEEDED, ...EPHEMERAL });

  // ── settings ────────────────────────────────────────────────────────────
  if (sub === 'settings') {
    const patch = Object.fromEntries(Object.entries(SWITCHES).map(([option, column]) => [column, interaction.options.getBoolean(option)]));
    const saved = await saveEraseSettings(guild, { by, ...patch, grace_minutes: interaction.options.getInteger('grace-minutes') });
    if (!saved.ok) return interaction.reply({ content: saved.text, ...EPHEMERAL });
    const cfg = saved.settings;
    const { usable, skipped } = await channelScope(guild, cfg);
    const exempt = skipped.filter(s => s.kind === 'record');

    const embed = new EmbedBuilder()
      .setColor(themeColor(guild.id, 'primary'))
      .setTitle('Erase departed members — settings')
      .setDescription(cfg.enabled
        ? 'On. Departing members have their messages removed after the grace window.'
        : 'Off. Nothing is purged automatically; the backfill still works on demand.')
      .addFields(
        { name: 'Triggers', inline: true, value: [
          `Leave: ${cfg.on_leave ? 'yes' : 'no'}`, `Kick: ${cfg.on_kick ? 'yes' : 'no'}`,
          `Ban: ${cfg.on_ban ? 'yes' : 'no'}`].join('\n') },
        { name: 'Scope', inline: true, value: [
          'Their messages, and what bots posted only about them: always',
          `What others wrote that mentions them: ${cfg.include_mentions ? 'yes' : 'no'}`,
          `A copy first, for 30 days: ${cfg.archive_before ? 'yes' : 'NO'}`].join('\n') },
        { name: 'Grace window', inline: true, value: `${cfg.grace_minutes} min — a rejoin inside it cancels the purge` },
        { name: `Channels in scope (${usable.length})`, value: usable.slice(0, 20).map(c => `#${c.name}`).join(', ').slice(0, 1024) || 'none' },
        { name: `Exempt (${skipped.length})`, value:
          ((exempt.length ? `**Moderation records kept:** ${exempt.map(s => `#${s.name}`).join(', ')}\n` : '')
          + ([...skipped.filter(s => !s.hidden && s.kind !== 'record').map(s => `#${s.name} — ${s.why}`),
            ...(skipped.some(s => s.hidden) ? [`${channelList(skipped.filter(s => s.hidden))} — the bot cannot see ${skipped.filter(s => s.hidden).length === 1 ? 'it' : 'them'}`] : [])]
            .join('\n') || '_nothing else_')).slice(0, 1024) },
      )
      .setFooter({ text: "Discord's own audit log keeps 45 days and no bot can purge it. Channels to leave alone are chosen on the Moderation page of the dashboard." });
    return interaction.reply({ embeds: [embed], ...EPHEMERAL });
  }

  // ── who has left ────────────────────────────────────────────────────────
  if (sub === 'departed') {
    await interaction.deferReply(EPHEMERAL);
    const { departed, error } = await findDeparted(guild);
    if (error) return interaction.editReply(error);
    if (!departed.length) return interaction.editReply('Nobody who has posted here is missing from the member list.');

    const total = departed.reduce((n, d) => n + d.messages, 0);
    const embed = new EmbedBuilder()
      .setColor(themeColor(guild.id, 'warning'))
      .setTitle(`${departed.length} former member(s) still have messages here`)
      .setDescription(departed.slice(0, 25)
        .map(d => `**${d.name}** — ${d.messages.toLocaleString()} message(s)`).join('\n')
        + (departed.length > 25 ? `\n…and ${departed.length - 25} more` : ''))
      .setFooter({ text: `${total.toLocaleString()} messages in total. Run /utilities erase backfill to see what would go.` });
    return interaction.editReply({ embeds: [embed] });
  }

  // ── one person, or everyone who has left ────────────────────────────────
  if (sub === 'member' || sub === 'backfill') {
    await interaction.deferReply(EPHEMERAL);
    const user = sub === 'member' ? interaction.options.getUser('user', true) : null;
    const confirm = interaction.options.getString('confirm');
    const live = !!confirm && norm(confirm) === norm(guild.name);
    const who = user ? user.username : 'everyone who has left';
    const howToRun = `/utilities erase ${user ? `member user:${user.username}` : 'backfill'} confirm:${guild.name}`;
    const started = await (live ? eraseNow : countErase)(guild, {
      by, userId: user?.id, maxAgeDays: interaction.options.getInteger('max-age-days'), onDone: tell(interaction, guild, who, howToRun),
    });
    return answerStart(interaction, guild, started, live, who);
  }

  // ── how is it going ────────────────────────────────────────────────────
  if (sub === 'status') {
    const rows = await lastJobs(guild.id, 5);
    if (!rows.length) return interaction.reply({ content: 'No erase has ever been run here.', ...EPHEMERAL });

    const embed = new EmbedBuilder()
      .setColor(themeColor(guild.id, 'primary'))
      .setTitle('Recent erases')
      .setDescription(rows.map(j => {
        const when = j.started_at?.toISOString?.().slice(0, 16).replace('T', ' ') ?? '';
        const what = j.kind === 'backfill' ? `everyone who has left (${j.users_total})` : `one member`;
        const prog = (j.progress ? `_${j.progress}_\n` : '')
          + `${j.channels_done}/${j.channels_total} channels · ${Number(j.messages_scanned || 0).toLocaleString()} read`
          + ` · ${j.messages_found} matched`
          + (j.dry_run ? '' : ` · ${j.messages_deleted} deleted`)
          + (j.messages_failed ? ` · ${j.messages_failed} failed` : '')
          + (j.max_age_days ? ` · last ${j.max_age_days}d only` : '');
        return [
          `**#${j.id}** ${j.dry_run ? '_dry run_' : '**LIVE**'} — ${j.status}`,
          `${when} · ${what}`,
          prog,
        ].join('\n');
      }).join('\n\n'));
    const live = rows.find(j => j.status === 'running');
    const stopped = rows.find(j => j.status === 'interrupted');
    if (live) embed.setFooter({ text: `Job #${live.id} is still going. /utilities erase cancel job:${live.id} stops it.` });
    else if (stopped) embed.setFooter({ text: `Job #${stopped.id} was interrupted. /utilities erase resume picks it up where it stopped.` });
    return interaction.reply({ embeds: [embed], ...EPHEMERAL });
  }

  // ── pick up where a restart left off ───────────────────────────────────
  if (sub === 'resume') {
    await interaction.deferReply(EPHEMERAL);
    const wanted = interaction.options.getInteger('job');
    const started = await resumeErase(guild, { by, jobId: wanted, onDone: tell(interaction, guild, 'former members', '/utilities erase backfill') });
    return answerStart(interaction, guild, started, !!started.live, 'former members');
  }

  if (sub === 'cancel') {
    const out = await stopErase(guild, { by, jobId: interaction.options.getInteger('job', true) });
    return interaction.reply({ content: out.text, ...EPHEMERAL });
  }

  return interaction.reply({ content: 'Unknown subcommand.', ...EPHEMERAL });
}

/**
 * The first answer: which job it is. Every path is minutes long: finding who has left is a full scan of every channel, and deleting is
 * paced at roughly three messages a second. Awaiting any of it inline means the answer arrives after Discord's interaction token has
 * expired, or into an ephemeral message that has already vanished from the operator's client. Either way the person who asked never sees
 * it. So: reply at once with the job number, and DM the finished report. A DM persists; an ephemeral reply does not.
 */
function answerStart(interaction, guild, started, live, who) {
  if (!started.ok) return interaction.editReply(started.text);
  return interaction.editReply({
    embeds: [new EmbedBuilder()
      .setColor(themeColor(guild.id, live ? 'danger' : 'primary'))
      .setTitle(`${live ? 'Erasing' : 'Dry run —'} ${who} · job #${started.jobId}`)
      .setDescription(live
        ? "Running in the background. Deleting is paced to stay inside Discord's limits, so this takes "
          + 'minutes and will keep going after this message disappears.'
        : '**Nothing will be deleted.** Counting what a real run would remove; this takes a few minutes.')
      .addFields(
        { name: 'The result is DMed to you', value: 'This message vanishes; the DM will not.' },
        { name: 'Check progress any time', value: '`/utilities erase status`, or the Moderation page of the dashboard' },
        { name: 'Stop it', value: `\`/utilities erase cancel job:${started.jobId}\`` })],
  });
}

/** What happens when the job is done: a DM to whoever started it. */
function tell(interaction, guild, who, howToRun) {
  const { user } = interaction;
  return async ({ jobId, live, stats, error, people }) => {
    if (error) return dm(user, guild, `Job #${jobId} stopped before the end: ${error.replace(/\.$/, '')}. \`/utilities erase resume\` goes on from there.`);
    if (!people) return dm(user, guild, `Job #${jobId}: nothing to do — everyone who has posted here is still a member.`);
    return dm(user, guild, report(guild, stats, live, people > 1 ? `${people} former member(s)` : who, howToRun, jobId));
  };
}

/** Send the finished report where it will still be there in ten minutes. */
async function dm(user, guild, payload) {
  const body = typeof payload === 'string' ? { content: `**${guild.name}** — ${payload}` } : payload;
  await user.send(body).catch(() => {
    logger.warn(`[MemberPurge] could not DM ${user.tag} the report — DMs closed. Still in /erase status.`);
  });
}

/** One honest summary, whether it ran or only looked. */
function report(guild, stats, live, who, howToRun, jobId) {
  const embed = new EmbedBuilder()
    .setColor(themeColor(guild.id, live ? 'danger' : 'primary'))
    .setTitle(live ? `Purged ${who}` : `Dry run — ${who}`)
    .setDescription(live
      ? `**${stats.deleted.toLocaleString()}** message(s) deleted, **${stats.failed}** failed.`
        + (stats.failed ? ' Failures are usually a message another bot already removed.' : '')
      : `**${stats.found.toLocaleString()}** message(s) would be deleted. **Nothing has been changed.**`)
    .setAuthor({ name: `job #${jobId} — recorded, see /utilities erase status` });

  if (stats.byChannel.length) {
    embed.addFields({
      name: 'By channel',
      value: stats.byChannel.slice(0, 15)
        .map(c => `#${c.channel} — ${live ? `${c.deleted} deleted` : `${c.found} found`}`).join('\n').slice(0, 980)
        + (stats.byChannel.length > 15 ? `\n…and ${stats.byChannel.length - 15} more` : ''),
    });
  }
  const exempt = (stats.skipped ?? []).filter(s => s.kind === 'record');
  if (exempt.length) {
    embed.addFields({ name: 'Left alone (moderation records)', value: exempt.map(s => `#${s.name}`).join(', ').slice(0, 1024) });
  }
  if (stats.unread?.length) embed.addFields({ name: 'Not read to the end', value: `Discord refused: ${stats.unread.map(n => `#${n}`).join(', ')}`.slice(0, 1024) });
  if (!live) embed.addFields({ name: 'To run it for real', value: `\`${howToRun}\`, or look through it and erase it on the Moderation page of the dashboard` });
  if (stats.tooOldForBulk) {
    embed.setFooter({ text: `${stats.tooOldForBulk} were older than 14 days — deleted one at a time, which is why this is slow.` });
  }
  return { embeds: [embed] };
}

export default { handle };
