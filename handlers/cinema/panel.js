// handlers/cinema/panel.js
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder,
} from 'discord.js';
import { getConfig, canControl, resolveWatchPartyStart } from './state.js';
import * as jf from '../../utils/jellyfin.js';
import { liveSessions, requestWatch, waitForWatch } from '../../core/activities/watch/registry.js';
import { panelPayload } from '../../core/theater-panel.js';
import { launchWatchFromPicker, pickSession, WHICH_ONE, UNREACHABLE, NEXT_WAIT } from '../activities/launch.js';
import { modalForm } from '../../core/modal-form.js';

// ─── The film panel's buttons (core/theater-panel.js): pause, play, jump, skip, stop ────────
//
// They act on the Watch Together session running in this server, in whichever process it runs
// (core/activities/watch/registry.js).
const BUTTON_ACTIONS = { cinema_pause: 'pause', cinema_resume: 'play', cinema_skip: 'next', cinema_stop: 'stop' };

/** The session this member may control here, or null after saying why there is none. */
async function target(interaction, { read = liveSessions, settings = getConfig }) {
  const say = async (content) => { await interaction.reply({ content, ephemeral: true }); return null; };
  const playing = (await read(interaction.guildId)).filter((s) => s.label);
  if (!playing.length) return say('Nothing is playing in this server.');
  const config = await settings(interaction.guildId);
  const mine = playing.filter((s) => canControl(interaction.member, { started_by: s.hostId }, config));
  if (!mine.length) return say('Only the host or a mod can control playback.');
  return pickSession(mine, interaction.member) || say(WHICH_ONE);
}

/** Ask for it, wait until it shows, and redraw the panel the button is on. The interaction is not acknowledged yet. */
async function carryOut(interaction, s, action, position, { read = liveSessions, request = requestWatch, wait = waitForWatch }) {
  await interaction.deferUpdate();
  if (!request(s.id, action, position)) {
    await interaction.followUp({ content: UNREACHABLE, ephemeral: true }).catch(() => {});
    return;
  }
  const after = await wait(interaction.guildId, (list) => list.find((x) => x.id === s.id)?.change !== s.change, action === 'next' ? NEXT_WAIT : {});
  const sessions = after || await read(interaction.guildId).catch(() => null);
  if (sessions) await interaction.editReply(panelPayload(interaction.guildId, sessions)).catch(() => {});
  if (!after) await interaction.followUp({ content: 'Watch Together has not answered yet. The panel updates by itself when it does.', ephemeral: true }).catch(() => {});
}

/** deps: tests. */
export async function handleCinemaButton(interaction, deps = {}) {
  const id = interaction.customId;
  if (!id.startsWith('cinema_')) return false;
  const s = await target(interaction, deps);
  if (!s) return true;

  if (id === 'cinema_seek') {
    // Checked before the modal is shown (a modal must be the first answer), and again when it is submitted.
    const modal = modalForm('cinema_seek_modal', 'Seek to timestamp', [
      { id: 'ts', label: 'Jump to', help: 'For example 1:12:30, or a number of seconds.' },
    ]);
    await interaction.showModal(modal);
    return true;
  }
  if (id === 'cinema_skip' && s.queueIndex + 1 >= s.queue.length) {
    await interaction.reply({ content: 'Nothing is queued after this.', ephemeral: true });
    return true;
  }
  if (BUTTON_ACTIONS[id]) await carryOut(interaction, s, BUTTON_ACTIONS[id], null, deps);
  return true;
}

export async function handleCinemaSeekModal(interaction, deps = {}) {
  if (interaction.customId !== 'cinema_seek_modal') return false;
  const s = await target(interaction, deps);
  if (!s) return true;
  const raw = interaction.fields.getTextInputValue('ts').trim();
  const secs = raw.includes(':')
    ? raw.split(':').reverse().reduce((a, p, i) => a + Number(p) * 60 ** i, 0)
    : Number(raw);
  if (!Number.isFinite(secs) || secs < 0) {
    await interaction.reply({ content: 'Invalid timestamp — use seconds or HH:MM:SS.', ephemeral: true });
    return true;
  }
  await carryOut(interaction, s, 'seek', secs, deps);
  return true;
}

// --- pending track selections (keyed by userId) for the /movie play picker ---
const pending = new Map(); // userId -> { itemId, audioIndex, subIndex }

// Shared UI builder — same layout /movie play uses for a movie, reused after the
// user picks an episode via the show → season → episode drill-down.
function buildTrackPicker(itemId, headerText, audio, subtitles) {
  const audioMenu = new StringSelectMenuBuilder().setCustomId(`cinema_audio:${itemId}`)
    .setPlaceholder('Audio track')
    .addOptions((audio.length ? audio : [{ index: -1, label: 'Default' }])
      .slice(0, 25).map((a) => ({ label: a.label.slice(0, 100), value: String(a.index) })));
  const subMenu = new StringSelectMenuBuilder().setCustomId(`cinema_sub:${itemId}`)
    .setPlaceholder('Subtitles (optional)')
    .addOptions([{ label: 'None', value: '-1' },
      ...subtitles.slice(0, 24).map((s) => ({ label: s.label.slice(0, 100), value: String(s.index) }))]);
  return {
    content: `Selected **${headerText}** — choose tracks, then press **Start**.`,
    components: [
      new ActionRowBuilder().addComponents(audioMenu),
      new ActionRowBuilder().addComponents(subMenu),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`cinema_start:${itemId}`).setLabel('Start').setStyle(ButtonStyle.Success)),
    ],
  };
}

// Shared routing from a chosen library item id → the right next step:
//   Series  → season picker (+ "Play whole show")
//   Season  → episode picker (+ "Play whole season" / rollover)
//   Movie/Episode → track picker (+ Start)
// Used by BOTH `/watch play` (after autocomplete) and the theater panel's
// search→results flow. ASSUMES the interaction is already deferred (uses
// editReply); works for slash (deferReply) and component (deferUpdate) alike.
export async function presentSelection(interaction, itemId) {
  if (!jf.isValidItemId(itemId)) {
    await interaction.editReply({ content: 'Pick a title from the list.', components: [] });
    return;
  }
  let item;
  try { item = await jf.getItem(itemId); }
  catch { await interaction.editReply({ content: 'Could not load that title. Please try again.', components: [] }); return; }

  if (item.Type === 'Series') {
    let seasons;
    try { seasons = await jf.getSeasons(itemId, {}, { withCounts: true }); }
    catch { await interaction.editReply({ content: 'Could not load seasons for that show.', components: [] }); return; }
    const withEpisodes = seasons.filter((s) => s.episodeCount == null || s.episodeCount > 0);
    if (!withEpisodes.length) {
      await interaction.editReply({ content: `**${item.Name}** has no episodes in the library yet.`, components: [] });
      return;
    }
    const seasonMenu = new StringSelectMenuBuilder()
      .setCustomId(`cinema_season:${itemId}`)
      .setPlaceholder('Choose a season')
      .addOptions(withEpisodes.slice(0, 25).map((s) => ({
        label: (s.episodeCount != null ? `${s.name} (${s.episodeCount} ep)` : s.name).slice(0, 100),
        value: s.id,
      })));
    const wholeShowRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`cinema_playshow:${itemId}`)
        .setLabel(`▶ Play whole show (${withEpisodes.length} seasons)`).setStyle(ButtonStyle.Success));
    await interaction.editReply({
      content: `**${item.Name}** — pick a season, or play the whole show:`,
      components: [new ActionRowBuilder().addComponents(seasonMenu), wholeShowRow],
    });
    return;
  }

  if (item.Type === 'Season' && item.SeriesId) {
    const proxy = {
      customId: `cinema_season:${item.SeriesId}`,
      values: [itemId],
      deferUpdate: async () => {},
      editReply: (payload) => interaction.editReply(payload),
    };
    await handleCinemaSeasonSelect(proxy);
    return;
  }

  // Movie or Episode → track picker.
  const { audio, subtitles } = jf.parseMediaStreams(item);
  const header = item.Type === 'Episode' && item.SeriesName
    ? `${item.SeriesName} · S${String(item.ParentIndexNumber ?? 0).padStart(2, '0')}E${String(item.IndexNumber ?? 0).padStart(2, '0')} · ${item.Name}`
    : item.Name;
  await interaction.editReply(buildTrackPicker(itemId, header, audio, subtitles));
}

// ─── Season → episode pickers (with pagination + play-whole-season) ────────
//
// Episode caches keyed by `${seriesId}:${seasonId}` so pagination doesn't re-hit
// Jellyfin on every page turn. TTL: 10 min — longer than any realistic picker
// session, short enough that a library update isn't stuck stale forever.
const episodeCache = new Map(); // key -> { ts, eps }
const EPI_CACHE_TTL_MS = 10 * 60 * 1000;
// Pending queue selection per user — set when "Play whole season" or
// "Play from here" is clicked, consumed by handleCinemaStart.
const pendingQueue = new Map(); // userId -> { items:[{id,label}], seasonHeader }
const PAGE_SIZE = 25;

async function loadEpisodes(seriesId, seasonId) {
  const key = `${seriesId}:${seasonId}`;
  const hit = episodeCache.get(key);
  if (hit && Date.now() - hit.ts < EPI_CACHE_TTL_MS) return hit.eps;
  const eps = await jf.getEpisodes(seriesId, seasonId);
  episodeCache.set(key, { ts: Date.now(), eps });
  return eps;
}

function labelFor(e) {
  return `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')} · ${e.name}`;
}

// Build the "pick an episode" view for a given page. Discord select menus cap
// at 25 options, so seasons with more episodes get paged with Prev/Next buttons.
function buildEpisodePickerPayload(seriesId, seasonId, eps, page) {
  const totalPages = Math.max(1, Math.ceil(eps.length / PAGE_SIZE));
  const p = Math.min(Math.max(0, page), totalPages - 1);
  const slice = eps.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`cinema_episode:${seriesId}:${seasonId}`)
    .setPlaceholder(totalPages > 1 ? `Choose an episode (page ${p + 1}/${totalPages})` : 'Choose an episode')
    .addOptions(slice.map((e) => ({ label: labelFor(e).slice(0, 100), value: e.id })));

  const components = [new ActionRowBuilder().addComponents(menu)];

  if (totalPages > 1) {
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`cinema_epi_page:${seriesId}:${seasonId}:${p - 1}`)
        .setLabel('◀ Prev').setStyle(ButtonStyle.Secondary).setDisabled(p === 0),
      new ButtonBuilder().setCustomId(`cinema_epi_page:${seriesId}:${seasonId}:${p + 1}`)
        .setLabel('Next ▶').setStyle(ButtonStyle.Secondary).setDisabled(p >= totalPages - 1),
    ));
  }

  // Bulk-play buttons: this season only, OR this season through the end of the
  // whole show (season rollover). The first episode id of this season is the
  // start point for the "→ end of show" variant.
  const firstEpId = eps[0]?.id;
  components.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`cinema_play_season:${seriesId}:${seasonId}`)
      .setLabel(`▶ Play whole season (${eps.length} ep)`)
      .setStyle(ButtonStyle.Success),
    ...(firstEpId ? [new ButtonBuilder()
      .setCustomId(`cinema_showfrom:${seriesId}:${firstEpId}`)
      .setLabel('▶ This season → end of show')
      .setStyle(ButtonStyle.Primary)] : []),
  ));

  return {
    content: `Pick an episode, play the whole season, or binge from here to the end of the show.`,
    components,
  };
}

// User picked a season from the show → season menu. Fetch that season's episodes
// and show the episode picker (paged if > 25) plus a "Play whole season" button.
export async function handleCinemaSeasonSelect(interaction) {
  if (!interaction.customId.startsWith('cinema_season:')) return false;
  const seriesId = interaction.customId.split(':')[1];
  const seasonId = interaction.values[0];
  if (!jf.isValidItemId(seriesId) || !jf.isValidItemId(seasonId)) {
    await interaction.update({ content: 'Invalid selection — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let eps;
  try {
    eps = await loadEpisodes(seriesId, seasonId);
  } catch {
    await interaction.editReply({ content: 'Could not load episodes for that season.', components: [] });
    return true;
  }
  if (!eps.length) {
    await interaction.editReply({ content: 'No episodes in this season yet.', components: [] });
    return true;
  }
  await interaction.editReply(buildEpisodePickerPayload(seriesId, seasonId, eps, 0));
  return true;
}

// User clicked "◀ Prev" or "Next ▶" on the episode picker — re-render with the
// requested page. Uses episodeCache so we don't refetch on every page turn.
export async function handleCinemaEpiPage(interaction) {
  if (!interaction.customId.startsWith('cinema_epi_page:')) return false;
  const [, seriesId, seasonId, pageStr] = interaction.customId.split(':');
  const page = Number(pageStr);
  if (!jf.isValidItemId(seriesId) || !jf.isValidItemId(seasonId) || !Number.isFinite(page)) {
    await interaction.update({ content: 'Invalid page — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let eps;
  try { eps = await loadEpisodes(seriesId, seasonId); }
  catch { await interaction.editReply({ content: 'Could not reload episodes.', components: [] }); return true; }
  await interaction.editReply(buildEpisodePickerPayload(seriesId, seasonId, eps, page));
  return true;
}

// User clicked "▶ Play whole season" — stash the WHOLE season as a pending
// queue keyed to this user, then show the track picker. Start will consume
// pendingQueue and register it in the queue module with playOpts.
export async function handleCinemaPlaySeason(interaction) {
  if (!interaction.customId.startsWith('cinema_play_season:')) return false;
  const [, seriesId, seasonId] = interaction.customId.split(':');
  if (!jf.isValidItemId(seriesId) || !jf.isValidItemId(seasonId)) {
    await interaction.update({ content: 'Invalid selection — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let eps;
  try { eps = await loadEpisodes(seriesId, seasonId); }
  catch { await interaction.editReply({ content: 'Could not load episodes.', components: [] }); return true; }
  if (!eps.length) {
    await interaction.editReply({ content: 'No episodes in this season yet.', components: [] });
    return true;
  }
  // Fetch the FIRST episode's media streams to build the track picker — the
  // audio/sub selection then applies to every subsequent episode in the queue.
  let item;
  try { item = await jf.getItem(eps[0].id); }
  catch { await interaction.editReply({ content: 'Could not load first episode.', components: [] }); return true; }
  const { audio, subtitles } = jf.parseMediaStreams(item);
  pendingQueue.set(interaction.user.id, {
    items: eps.map((e) => ({ id: e.id, label: labelFor(e) })),
    header: `${item.SeriesName || 'Series'} · Season ${eps[0].seasonNumber} (${eps.length} ep)`,
  });
  const header = `${item.SeriesName || 'Series'} · Season ${eps[0].seasonNumber} — ${eps.length} episodes queued`;
  await interaction.editReply(buildTrackPicker(eps[0].id, header, audio, subtitles));
  return true;
}

// User picked an episode from the season → episode menu. Show the track picker
// AND a second "Play from here to end of season" button that will queue the
// selected episode + all subsequent ones with the same audio/sub choice.
export async function handleCinemaEpisodeSelect(interaction) {
  if (!interaction.customId.startsWith('cinema_episode:')) return false;
  const parts = interaction.customId.split(':');
  const seriesId = parts[1];
  const seasonId = parts[2]; // may be undefined if invoked from legacy /movie flow
  const episodeId = interaction.values[0];
  if (!jf.isValidItemId(episodeId)) {
    await interaction.update({ content: 'Invalid selection — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let item;
  try { item = await jf.getItem(episodeId); }
  catch { await interaction.editReply({ content: 'Could not load that episode.', components: [] }); return true; }

  // Any previous queue selection by this user is stale now — they've picked a
  // single episode. Start will play just this one.
  pendingQueue.delete(interaction.user.id);

  const { audio, subtitles } = jf.parseMediaStreams(item);
  const header = item.SeriesName
    ? `${item.SeriesName} · S${String(item.ParentIndexNumber ?? 0).padStart(2, '0')}E${String(item.IndexNumber ?? 0).padStart(2, '0')} · ${item.Name}`
    : item.Name;

  const payload = buildTrackPicker(episodeId, header, audio, subtitles);

  // If we know the season, add a "Play from here to end of season" button that
  // uses this episode's audio/sub picks and queues everything after it.
  if (jf.isValidItemId(seriesId) && jf.isValidItemId(seasonId)) {
    let eps;
    try { eps = await loadEpisodes(seriesId, seasonId); } catch {}
    if (eps && eps.length) {
      const startIdx = eps.findIndex((e) => e.id === episodeId);
      const remaining = startIdx >= 0 ? eps.length - startIdx : 0;
      const btns = [];
      if (remaining > 1) {
        btns.push(new ButtonBuilder()
          .setCustomId(`cinema_play_from:${seriesId}:${seasonId}:${episodeId}`)
          .setLabel(`▶ Rest of season (${remaining})`)
          .setStyle(ButtonStyle.Primary));
      }
      // Season rollover: play from this episode all the way to the end of the show.
      btns.push(new ButtonBuilder()
        .setCustomId(`cinema_showfrom:${seriesId}:${episodeId}`)
        .setLabel('▶ To end of show')
        .setStyle(ButtonStyle.Success));
      payload.components.push(new ActionRowBuilder().addComponents(...btns));
    }
  }

  await interaction.editReply(payload);
  return true;
}

// User clicked "▶ To end of show" / "This season → end of show". Queue every
// episode from the given start episode through the LAST episode of the whole
// series (crossing season boundaries), keeping any audio/sub picks made.
export async function handleCinemaShowFrom(interaction) {
  if (!interaction.customId.startsWith('cinema_showfrom:')) return false;
  const [, seriesId, episodeId] = interaction.customId.split(':');
  if (!jf.isValidItemId(seriesId) || !jf.isValidItemId(episodeId)) {
    await interaction.update({ content: 'Invalid selection — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let all;
  try { all = await jf.getSeriesEpisodes(seriesId); }
  catch { await interaction.editReply({ content: 'Could not load the show’s episodes.', components: [] }); return true; }
  const startIdx = all.findIndex((e) => e.id === episodeId);
  if (startIdx < 0) {
    await interaction.editReply({ content: 'That episode is no longer in the library.', components: [] });
    return true;
  }
  const slice = all.slice(startIdx);
  const s0 = slice[0];
  pendingQueue.set(interaction.user.id, {
    items: slice.map((e) => ({ id: e.id, label: labelFor(e) })),
    header: `${slice.length} episodes from S${String(s0.seasonNumber).padStart(2, '0')}E${String(s0.episodeNumber).padStart(2, '0')} to end of show`,
  });
  // Show the track picker for the FIRST episode so audio/subs can be chosen; those
  // picks apply to the whole binge. Reuses the same start flow as a single episode.
  let item;
  try { item = await jf.getItem(s0.id); } catch { item = null; }
  const { audio, subtitles } = item ? jf.parseMediaStreams(item) : { audio: [], subtitles: [] };
  const header = `Binge from S${String(s0.seasonNumber).padStart(2, '0')}E${String(s0.episodeNumber).padStart(2, '0')} → end of show (${slice.length} eps)`;
  await interaction.editReply(buildTrackPicker(s0.id, header, audio, subtitles));
  return true;
}

// User clicked "▶ Play whole show" on the series pick — queue every episode of
// the series across all seasons, then show the track picker for episode 1.
export async function handleCinemaPlayShow(interaction) {
  if (!interaction.customId.startsWith('cinema_playshow:')) return false;
  const seriesId = interaction.customId.split(':')[1];
  if (!jf.isValidItemId(seriesId)) {
    await interaction.update({ content: 'Invalid selection — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let all;
  try { all = await jf.getSeriesEpisodes(seriesId); }
  catch { await interaction.editReply({ content: 'Could not load the show’s episodes.', components: [] }); return true; }
  if (!all.length) {
    await interaction.editReply({ content: 'This show has no episodes in the library yet.', components: [] });
    return true;
  }
  const s0 = all[0];
  pendingQueue.set(interaction.user.id, {
    items: all.map((e) => ({ id: e.id, label: labelFor(e) })),
    header: `whole show — ${all.length} episodes`,
  });
  let item;
  try { item = await jf.getItem(s0.id); } catch { item = null; }
  const { audio, subtitles } = item ? jf.parseMediaStreams(item) : { audio: [], subtitles: [] };
  const header = `Whole show from S${String(s0.seasonNumber).padStart(2, '0')}E${String(s0.episodeNumber).padStart(2, '0')} (${all.length} episodes)`;
  await interaction.editReply(buildTrackPicker(s0.id, header, audio, subtitles));
  return true;
}

// User clicked "▶ Play from here" — stash the [selected..end] slice as a
// pending queue, keeping the audio/sub they already picked (if any).
export async function handleCinemaPlayFrom(interaction) {
  if (!interaction.customId.startsWith('cinema_play_from:')) return false;
  const [, seriesId, seasonId, episodeId] = interaction.customId.split(':');
  if (!jf.isValidItemId(seriesId) || !jf.isValidItemId(seasonId) || !jf.isValidItemId(episodeId)) {
    await interaction.update({ content: 'Invalid selection — start over with `/watch play`.', components: [] });
    return true;
  }
  await interaction.deferUpdate();
  let eps;
  try { eps = await loadEpisodes(seriesId, seasonId); }
  catch { await interaction.editReply({ content: 'Could not load episodes.', components: [] }); return true; }
  const startIdx = eps.findIndex((e) => e.id === episodeId);
  if (startIdx < 0) {
    await interaction.editReply({ content: 'That episode is no longer in this season.', components: [] });
    return true;
  }
  const slice = eps.slice(startIdx);
  pendingQueue.set(interaction.user.id, {
    items: slice.map((e) => ({ id: e.id, label: labelFor(e) })),
    header: `Queued ${slice.length} episodes from S${String(slice[0].seasonNumber).padStart(2, '0')}E${String(slice[0].episodeNumber).padStart(2, '0')} onward`,
  });
  // Confirm to the user without disturbing their existing track picks — just
  // re-append a confirmation line to the message content.
  const existing = interaction.message?.content || '';
  const banner = `✅ Queued **${slice.length} episodes** from **S${String(slice[0].seasonNumber).padStart(2, '0')}E${String(slice[0].episodeNumber).padStart(2, '0')}** onward. Choose tracks then press **Start**.`;
  await interaction.editReply({
    content: existing.includes('Queued') ? existing.replace(/^.*Queued.*$/m, banner) : `${banner}\n\n${existing}`,
    components: interaction.message.components,
  });
  return true;
}

export async function handleCinemaSelect(interaction) {
  const [kind, itemId] = interaction.customId.split(':');
  if (kind !== 'cinema_audio' && kind !== 'cinema_sub') return false;
  const cur = pending.get(interaction.user.id) || { itemId, audioIndex: null, subIndex: null };
  cur.itemId = itemId;
  const val = Number(interaction.values[0]);
  if (kind === 'cinema_audio') cur.audioIndex = val === -1 ? null : val;
  else cur.subIndex = val === -1 ? null : val;
  pending.set(interaction.user.id, cur);
  await interaction.deferUpdate();
  return true;
}

export async function handleCinemaStart(interaction) {
  if (!interaction.customId.startsWith('cinema_start:')) return false;
  try {
    const itemId = interaction.customId.split(':')[1];
    const sel = pending.get(interaction.user.id) || { itemId, audioIndex: null, subIndex: null };
    const q = pendingQueue.get(interaction.user.id); // populated by play-season / play-from
    const watchCfg = await getConfig(interaction.guildId);
    // The host role, if the server set one; and they have to be in a voice channel.
    const start = resolveWatchPartyStart(interaction.member, interaction.guild, watchCfg);
    if (!start.ok) { await interaction.reply({ content: start.error, ephemeral: true, allowedMentions: { parse: [] } }); return true; }

    // Watch Together servers (docs/activities.md): launch the Discord Activity with this pick, not the Go Live stream.
    if (watchCfg?.watch_mode === 'activity') {
      return launchWatchFromPicker(interaction, {
        itemId: q ? q.items[0].id : itemId, audioIndex: sel.audioIndex, subIndex: sel.subIndex,
        queue: q ? q.items.map((it) => ({ itemId: it.id, label: it.label })) : null,
        libraryId: watchCfg.jellyfin_library_id || null,
        clear: () => { pending.delete(interaction.user.id); pendingQueue.delete(interaction.user.id); },
      });
    }
    // The Go Live player was retired on 2026-11-20 and getConfig always says 'activity',
    // so this is reached only in a server with no Cinema settings: answer plainly instead of calling the old service.
    pending.delete(interaction.user.id);
    pendingQueue.delete(interaction.user.id);
    await interaction.update({ content: '🎬 Cinema plays films with Watch Together now, and it is not set up in this server. An admin can turn Cinema on on the dashboard (Voice and music, then Cinema).', components: [] });
    return true;
  } catch (e) {
    // Log full detail internally; the error may embed the Jellyfin URL incl. api_key.
    console.error('[cinema:start] unexpected error', e);
    const msg = { content: '🎬 Could not start the movie. Please try again later.', components: [] };
    if (interaction.deferred || interaction.replied) await interaction.editReply(msg).catch(() => {});
    else await interaction.update(msg).catch(() => interaction.reply({ ...msg, ephemeral: true }).catch(() => {}));
    return true;
  }
}
