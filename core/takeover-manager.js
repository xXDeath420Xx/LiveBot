/*
 * Guild takeover — migrate a server from third-party bots onto this one, channel by channel.
 *
 * Design rules, in order of importance:
 *   1. `apply()` NEVER posts, deletes or edits anything in any channel — it only writes config
 *      rows. Welcome messages and rules stay exactly as the old bot left them.
 *      The single exception is `postPanels()`, which is deliberately NOT an apply step and must be
 *      invoked on its own: it posts the new self-assign panels and removes Carl-bot's old reaction
 *      panels, which would otherwise sit there looking clickable forever. It archives before it
 *      deletes. Nothing else in this file touches a channel's contents.
 *   2. `plan()` is pure inspection and always safe to run. `apply()` only ever performs the
 *      steps a plan produced, and only the ones the caller explicitly opted into.
 *   3. Every step is idempotent and independently skippable. Re-running is a no-op.
 *   4. Live state wins. Where a value must be carried across (a counting channel's current
 *      number), we read it from the channel's own history rather than guessing.
 *   5. Removing the old bot is never automatic. We report which bots are now redundant and
 *      leave the kick to a human.
 */
import { PAGES } from './manage-nav.js';
import { PLAN_FEATURES, setUpWays, readSetUp, switchOf } from './feature-setup.js';
import { FEATURE_SPECS } from './feature-config-spec.js';
import { PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import ReactionRoleManager from './reaction-role-manager.js';
import { loadDecisions, summarizeDecisions } from './takeover-decisions.js';
import { QUESTIONS } from './takeover-questions.js';
import { themeColor } from './guild-theme.js';
import { membersOf } from './user-resolve.js';
import { foldConfusables } from '../utils/text-fold.js';
import {
  KNOWN_BOTS, FEATURES, WEBHOOK_ONLY, BOT_CATALOG,
  resolveBotMeta, featuresOf, nameKey, candidatesFor,
} from './takeover-bots.js';
import { resolveOwner } from './takeover-owner.js';
import { rolePanels } from './takeover-profile.js';
import { isFeatureOn } from './feature-config.js';
import { enableOptInFeature } from './opt-in-features.js';
import { asList } from './takeover-classifier.js';
import { backupBeforeTakeover } from '../utils/backup-utils.js';
import { channelList, channelName } from './hidden-channels.js';
import { everyone } from './all-members.js';
import { privateFile } from './private-values.js';

/** X-Audit-Log-Reason must be ASCII — anything above 0x7E is rejected outright. */
const ascii = (s) => String(s).replace(/[^\x20-\x7E]/g, '').slice(0, 400);

/*
 * Who the incumbents are lives in core/takeover-bots.js — a catalog keyed by id AND by name, so a
 * bot posting through a webhook, or one whose id we never wrote down, still resolves. Re-exported
 * here because the API, the retirement engine and /takeover all read these from this module.
 */
export {
  KNOWN_BOTS, BOT_CATALOG, FEATURES, WEBHOOK_ONLY,
  resolveBotMeta, presentBotNames, needsEvidence, featuresOf,
} from './takeover-bots.js';

/** `:name:` means "the custom emoji called `name` in THIS guild" — resolved at panel-build time. */
export function resolveEmoji(guild, spec) {
  const m = /^:(\w+):$/.exec(spec);
  if (!m) return spec; // plain unicode
  const found = guild.emojis.cache.find(e => e.name === m[1]);
  return found ? `<${found.animated ? 'a' : ''}:${found.name}:${found.id}>` : null;
}

/**
 * `mode`:
 *   'multiple' — tick as many as you like (the default; what Carl-bot's panels do today).
 *   'unique'   — picking one drops the others in the SAME panel.
 * The four panels recovered from Carl-bot stay 'multiple' because that is how they behave today;
 * parity beats our opinion. The three NEW panels choose deliberately — see each.
 */
/**
 * Everything above this line is GENERIC — it works on any guild. Everything in a PROFILE is not.
 *
 * A profile is the stuff we RECOVERED from one specific server by reading its history: which
 * streamer its incumbent announces, which channel its role panels live in, which role ids its
 * panels hand out, which custom commands its Nightbot answers. None of it can be guessed, and all
 * of it is meaningless in another guild.
 *
 * It has to be keyed by guild id, because the alternative bites. Before this, `plan()` used those
 * constants unconditionally: run "Preview plan" then "Apply" on ANY other guild that happens to
 * have Pingcord, and `apply('streams')` would happily subscribe another server's streamer into that one,
 * pointing at a channel id that does not exist there. Not a hypothetical — the write goes to the
 * target guild (`createStreamerAndSubscription(g, ...)`) while the channel comes from the constant.
 *
 * The other constants failed safe by accident (a hardcoded role/channel id simply is not found in
 * another guild, so the step reports `blocked`), which is luck, not design. Now a guild with no
 * profile is offered NONE of these steps, and the generic ones — scan, attribution, readiness,
 * counting, logging, birthdays, the games, retirement — all still work exactly as before.
 *
 * To take over another server: run the scan and the audit, work out its equivalents, add a profile to
 * config/private/takeover-profiles.js (not in the public copy). The engine does not change.
 */
const { GUILD_PROFILES = {} } = await privateFile('takeover-profiles.js');

/**
 * The recovered data for this guild, or null if we have never studied it.
 *
 * Null is a first-class answer: the takeover page still scans, attributes, reports readiness and
 * retires bots on a guild we know nothing about. It just does not pretend to know what its role
 * panels should say.
 */
export async function profileFor(guildId) {
  // Tier 1: hand-verified, in code. A hand-written profile carries things a machine cannot recover —
  // a reaction-role bot keeps its emoji-to-role mapping in its own database and never puts it in the
  // message, so all sixty of those pairings can only come from a human reading the live panel. A
  // hand-verified profile therefore always beats a derived one.
  const p = GUILD_PROFILES[guildId];
  if (p) {
    // A panel the owner declined is filtered out HERE, at the single point every caller reads its
    // panels from — plan(), postPanels() and the emoji step all go through this. Filtering in each of
    // them instead would work right up until somebody adds a fourth caller and posts the panel the
    // owner said no to.
    const skip = new Set(p.skipPanels ?? []);
    const panels = (p.panels ?? [])
      .filter(pan => !skip.has(pan.name))
      // A hand-written table names one channel for the lot; a panel may still override it.
      .map(pan => ({ ...pan, channelId: pan.channelId ?? p.selfAssignChannel ?? null }));

    return {
      source: 'hand-verified',
      selfAssignChannel: p.selfAssignChannel ?? null,
      birthdayRole: p.birthdayRole ?? null,
      streamers: p.streamers ?? [],
      nightbotCommands: p.nightbotCommands ?? [],
      nightbotAutoresponses: p.nightbotAutoresponses ?? [],
      panels,
      skippedPanels: [...skip],
      platformEmoji: p.platformEmoji ?? [],
      throneUsername: p.throneUsername ?? null,
      freeGamesChannel: p.freeGamesChannel ?? null,
      freeGamesRole: p.freeGamesRole ?? null,
    };
  }

  // Tier 2: derived from the guild's own history, AND signed off by a human. A `proposed` profile is
  // deliberately invisible here — derivation guesses, and a guess must never reach something that
  // writes to somebody's live server.
  const { getProfile } = await import('./takeover-profile.js');
  const d = await getProfile(guildId);
  if (!d || d.status !== 'approved') return null;

  return {
    source: 'derived',
    selfAssignChannel: d.selfAssignChannel?.value ?? null,
    birthdayRole: d.birthdayRole?.value ?? null,
    streamers: d.streamers?.value ?? [],
    // Derivation has no notion of Nightbot's autoresponses (they fire on plain words, so there is no
    // trigger message to pair a reply with). Recovered custom commands map onto the same step.
    nightbotCommands: d.customCommands?.value ?? [],
    nightbotAutoresponses: [],
    platformEmoji: d.platformEmoji?.value ?? [],
    // A button whose role we could not resolve is a button that does NOTHING when clicked. Dropping
    // it is the only safe answer: posting it hands members a panel with dead options and no way to
    // tell which. `emoji ?? ''` because a label-only button is legitimate, and a null here would be
    // read downstream as "an emoji we failed to resolve".
    // rolePanels: a poll is a post with reactions too, and profiles derived before that was known still
    // hold them. A poll grants no role; rebuilding it as a panel gives members ten dead buttons.
    panels: rolePanels(d.panels?.value).map(pan => ({
      name: pan.name,
      mode: pan.mode ?? 'multiple',
      // WHERE this panel lives. Derivation has always recorded it per panel and this mapping dropped
      // it, so every panel was reposted into one "self-assign channel" — putting a server's streamer
      // panel into its rules channel, and leaving the real one standing in the channel it came from.
      // The analysis was right; throwing it away here is what made it look like a guess.
      channelId: pan.channelId ?? null,
      // Carried so the rebuilt panel says what the original said. See derivePanels.
      description: pan.description ?? null,
      fields: pan.fields ?? [],
      color: pan.color ?? null,
      // Its author, title link and footer (column-named; see originalEmbedExtras). Older stored
      // profiles have none, which posts the panel exactly as before.
      embedExtras: pan.embedExtras ?? {},
      roles: pan.options
        .filter(o => o.roleId)
        .map(o => [o.emoji ?? '', o.roleId, o.label]),
    })).filter(pan => pan.roles.length),
    // Derivation does not recover these yet — a guild reaching takeover through a derived profile keeps
    // Throne and free-games as manual steps until they are hand-verified.
    throneUsername: null,
    freeGamesChannel: null,
    freeGamesRole: null,
  };
}

/** Steps a plan can contain. Each is idempotent; `check` decides if it is already done. */
const STEPS = {
  counting: {
    label: 'Counting',
    describe: s => `Take over #${s.channelName} at **${s.lastNumber}** (next: ${s.lastNumber + 1}), ` +
      `mode: ${s.failMode === 'delete' ? 'delete wrong numbers, never reset' : 'reset on wrong number'}`,
    needs: ['ManageMessages', 'ViewChannel', 'ReadMessageHistory'],
  },
  platform_emoji: {
    label: 'Platform emoji',
    describe: s => `Re-upload ${s.missing.length} emoji (${s.missing.join(', ')}) into this server — ` +
      'the platform role panel cannot use them while they live on Carl-bot\'s emoji server',
    needs: ['CreateGuildExpressions'],
  },
  streams: { label: 'Stream announcements', describe: s => `Subscribe **${s.username}** (${s.platform}) → #${s.channelName}` },
  logging: { label: 'Server logging', describe: s => `Log events to #${s.channelName}` },
  timezone: { label: 'Timezones', describe: () => 'Enable /timezone (react 🕰️ to convert times)' },
  catbot: { label: 'Cat Bot', describe: s => `Spawn cats in #${s.channelName}` },
  growtree: { label: 'Grow a Tree', describe: () => 'Enable /tree (a tree is planted on first use)' },
  owo: { label: 'Critters (/owo)', describe: () => 'Switch on the critters game: /owo and the `owo` chat prefix' },
  birthday: {
    label: 'Birthdays',
    describe: s => `Announce in #${s.channelName}, granting **${s.roleName}** for the day`,
    needs: ['ManageRoles'],
  },
};

// ── Inspection ───────────────────────────────────────────────────────────────

/**
 * Read a counting channel's live state straight from its history: the highest number that
 * forms an unbroken run ending at the newest numeric message. That is exactly where the old
 * bot left off, whoever posted it.
 *
 * @returns {Promise<{lastNumber:number, lastUserId:string|null, sampled:number}|null>}
 */
export async function readCountingState(channel, scan = 200) {
  // silent: a channel that cannot be read has no current number; the counting step then says so and asks where to start.
  const msgs = await channel.messages.fetch({ limit: Math.min(scan, 100) }).catch(() => null);
  if (!msgs?.size) return null;

  // Newest first. The first purely-numeric human message is the current count.
  for (const m of msgs.values()) {
    if (m.author.bot) continue;
    const hit = /^(\d{1,15})$/.exec(m.content.trim());
    if (hit) return { lastNumber: parseInt(hit[1], 10), lastUserId: m.author.id, sampled: msgs.size };
  }
  return null;
}

/**
 * Every bot actually in this guild right now — recognised or not.
 *
 * This used to walk the catalog and ask "is bot #X here?", which meant the audit could only ever
 * see bots somebody had already typed an id for. Anything else was invisible: not "unrecognised",
 * INVISIBLE, absent from readiness, absent from the hierarchy check, absent from the parity gaps.
 * A server could be full of bots and the page would report a clean sweep.
 *
 * So it now works the other way round: enumerate the guild's bot members and resolve each one.
 * A bot we do not recognise comes back with `known: false` and no feature, which the audit reports
 * honestly instead of silently dropping.
 *
 * The member list is fetched once and cached by discord.js; if the fetch is refused (a very large
 * guild without the members intent), we fall back to the old id sweep so the plan still works.
 */
export async function detectBots(guild) {
  const seen = new Map();
  const add = (member) => {
    if (!member?.user?.bot) return;
    if (member.id === guild.client?.user?.id) return;      // never audit ourselves
    const meta = resolveBotMeta(member.id, member.user.username, guild.client?.user?.id);
    seen.set(member.id, {
      id: member.id,
      name: meta?.name ?? member.user.username,
      scannedName: member.user.username,
      tag: member.user.tag,
      feature: meta?.feature ?? null,
      features: featuresOf(meta),
      coverage: meta ? (meta.coverage ?? (meta.feature ? 'full' : 'none')) : null,
      why: meta?.why ?? null,
      known: !!meta,
      topRolePosition: member.roles?.highest?.position ?? 0,
      topRoleName: member.roles?.highest?.name ?? null,
    });
  };

  // Use the cache when it is already complete. A full member fetch on a large guild is a real cost,
  // and plan() calls this on every preview — but a PARTIAL cache is worse than useless here, because
  // a bot missing from it reads as "not in this server" and quietly drops out of the audit.
  const { members, complete } = await everyone(guild, { freshMs: 60_000 });
  if (complete) {
    for (const m of members.values()) add(m);
  } else {
    // No member list. Fall back to asking about the ids we do know — worse, but never nothing.
    const { members: known } = await membersOf(guild, Object.keys(KNOWN_BOTS), { fetchMs: 10_000 });
    for (const m of known.values()) add(m);
  }

  // Our own custom bots serve this guild and are not takeover targets. resolveBotMeta already
  // flags them by name; drop them here so no caller has to remember to.
  return [...seen.values()].filter(b => b.coverage !== 'self');
}

/**
 * Channel names are routinely written in styled Unicode — `#𝗰𝗼𝘂𝗻𝘁𝗶𝗻𝗴` is
 * MATHEMATICAL SANS-SERIF BOLD, and `/count/i` does not match a single character of it.
 * The shared folder (utils/text-fold.js) does NFKC (`𝗰𝗼𝘂𝗻𝘁𝗶𝗻𝗴` → `counting`, `𝟰𝟮𝟬` → `420`)
 * plus small capitals, lookalike letters and decoration NFKC leaves alone.
 */
export function normalizeName(name) {
  return foldConfusables(name);
}

const nameMatches = (channel, re) => re.test(normalizeName(channel.name));

/** Permissions we would need in a channel to run a step there. */
function missingPerms(channel, guild, names) {
  const me = guild.members.me;
  const perms = channel.permissionsFor(me);
  return (names ?? []).filter(n => !perms?.has(PermissionFlagsBits[n]));
}

/**
 * Guild-level readiness — the picture *around* the parity steps. Pure inspection, safe to run any
 * time. It answers the three questions a plan alone does not: can we actually remove these bots
 * (hierarchy), is the server itself in good shape (security), and what parity gaps remain that are
 * bigger than a config row.
 *
 * Hierarchy is the load-bearing one. Discord only lets a member remove another whose highest role is
 * STRICTLY below its own; Administrator does not bypass it. So we compare our bot's top role against
 * each target bot's top role and report exactly which are removable today.
 */
export async function readiness(guild, ctx = {}) {
  // silent: without our own member our top role counts as the lowest, so every bot reads as above us: the stricter answer.
  const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
  const myTop = me?.roles?.highest?.position ?? 0;

  const bots = ctx.bots ?? await detectBots(guild);
  const hierarchy = { botPosition: myTop, botRole: me?.roles?.highest?.name ?? null, removable: [], blocked: [] };
  for (const b of bots) {
    // A bot with nothing to replace is not a removal candidate, so its role position is not a
    // blocker — listing it as one turned "we keep DISBOARD" into a red line on the audit.
    if (!b.features.length && b.coverage !== 'partial' && b.known) continue;
    const entry = { name: b.name, id: b.id, position: b.topRolePosition, topRole: b.topRoleName ?? '@everyone' };
    (myTop > b.topRolePosition ? hierarchy.removable : hierarchy.blocked).push(entry);
  }

  // Server security posture. These are the settings a takeover should not silently inherit as-is.
  const VERIF = ['None', 'Low', 'Medium', 'High', 'Highest'];
  const FILTER = ['Disabled', 'Members without roles', 'All members'];
  const security = {
    verification: VERIF[guild.verificationLevel] ?? String(guild.verificationLevel),
    twoFactorForMod: guild.mfaLevel === 1,
    explicitContentFilter: FILTER[guild.explicitContentFilter] ?? String(guild.explicitContentFilter),
    warnings: [],
  };
  if (guild.mfaLevel !== 1) security.warnings.push('2FA is NOT required for moderation actions — any compromised mod account can ban/kick.');
  if ((guild.verificationLevel ?? 0) < 2) security.warnings.push(`Verification is ${security.verification} — a raid can post immediately. Medium+ gates new/unverified accounts.`);
  if ((guild.explicitContentFilter ?? 0) === 0) security.warnings.push('The explicit-media filter is off for everyone — Discord will not scan attachments at all.');

  // Role hygiene: same-named duplicates (a rebuilt reaction-role setup leaves stacks of pronoun and
  // region roles) and empty non-managed roles. Cheap: detectBots() fetched the member list a moment ago.
  const byName = new Map();
  for (const r of guild.roles.cache.values()) {
    if (r.managed || r.id === guild.id) continue;
    const key = r.name.toLowerCase().trim();
    (byName.get(key) ?? byName.set(key, []).get(key)).push(r);
  }
  const duplicates = [...byName.entries()].filter(([, rs]) => rs.length > 1)
    .map(([name, rs]) => ({ name, count: rs.length }));
  const { members } = await everyone(guild, { freshMs: 10 * 60_000 });
  const held = new Set([...members.values()].flatMap(m => [...m.roles.cache.keys()]));
  const empty = guild.roles.cache.filter(r => !r.managed && r.id !== guild.id && !held.has(r.id) && r.name !== 'new role').size;
  const placeholders = guild.roles.cache.filter(r => r.name === 'new role').size;

  return {
    hierarchy,
    security,
    roleHygiene: { duplicates, emptyRoles: empty, placeholderRoles: placeholders },
    parityGaps: parityGaps(bots),
    notes: await auditNotes(guild, bots, ctx),
  };
}

/**
 * What this takeover will NOT carry across, derived from the bots actually in this server.
 *
 * This was a hardcoded empty array with a comment about one server's OwO guild boss, which meant
 * every server on earth was told it had no parity gaps. A gap is not a static fact about our
 * feature set — it is a fact about which bots THIS server hired, so it is computed from them.
 */
export function parityGaps(bots) {
  const gaps = [];
  for (const b of bots) {
    if (b.coverage === 'partial' && b.why) {
      gaps.push({ feature: b.name, detail: b.why, severity: 'partial' });
    } else if (!b.known) {
      gaps.push({
        feature: b.name,
        detail: 'we do not recognise this bot, so we cannot say what it does or whether we replace it. '
          + 'Open it below, read its message shapes, and decide before retiring anything.',
        severity: 'unknown',
      });
    }
  }
  return gaps;
}

/**
 * The narrative half of the audit: what is true about THIS server right now, in sentences.
 *
 * Every line is derived. The previous version was a single hardcoded paragraph about a scanner bug
 * fixed in July and one server's FreeStuff posts — it was shown to every server, was false on all
 * but one of them, and never changed no matter what the scan found.
 */
async function auditNotes(guild, bots, ctx = {}) {
  const notes = [];
  const scan = ctx.scan ?? null;

  if (!scan) {
    notes.push('No scan on record. Everything below is read from the live server only — run the scan '
      + 'so the audit can also see what the old bots have been posting.');
  } else {
    const when = scan.finished_at ?? scan.started_at;
    const ageDays = when ? Math.floor((Date.now() - new Date(when).getTime()) / 86_400_000) : null;
    const depth = { deep: 'full history', standard: 'the last 90 days', quick: '1k messages per channel' }[scan.depth] ?? scan.depth;
    notes.push(`Scanned ${depth}: ${Number(scan.messages_scanned ?? 0).toLocaleString()} messages across `
      + `${scan.channels_done}/${scan.channels_total} channels`
      + (ageDays === null ? '.' : ageDays === 0 ? ', today.' : `, ${ageDays} day(s) ago.`));
    if (scan.status !== 'complete') {
      notes.push(`That scan is "${scan.status}", not complete — anything it never reached is missing from `
        + 'this audit. Resume it before trusting the bot list.');
    }
    if (ageDays !== null && ageDays > 30) {
      notes.push(`The scan is over a month old. Bots come and go; re-run it before retiring anything.`);
    }
  }

  if (ctx.unreadableChannels?.length) {
    notes.push(`${ctx.unreadableChannels.length} channel(s) could not be read — ${channelList(ctx.unreadableChannels)}`
      + '. A bot that only ever posted there is invisible to this audit.');
  }

  const unknown = bots.filter(b => !b.known);
  if (unknown.length) {
    notes.push(`${unknown.length} bot(s) here are not in our catalog — ${unknown.map(b => b.name).join(', ')}. `
      + 'They are never retired automatically; work out what they do first.');
  }

  const gone = (ctx.scanBots ?? []).filter(b => b.kind === 'bot' && !(b.present === 1 || b.present === true));
  if (gone.length) {
    notes.push(`${gone.length} bot(s) posted here in the past but have already left `
      + `(${gone.slice(0, 5).map(b => b.name).join(', ')}${gone.length > 5 ? ', …' : ''}). `
      + 'Nothing to retire — their old messages are just history.');
  }

  if (typeof ctx.unattributed === 'number' && ctx.unattributed > 0) {
    notes.push(`${ctx.unattributed} message shape(s) are still unexplained. Retirement is gated on `
      + 'them: every distinct thing a bot posts has to be accounted for before it can be removed.');
  }

  // What each bot was actually caught doing, in the order of how much it did it. This is the line
  // that answers "what am I even replacing?" without opening anything.
  const did = [];
  for (const b of bots) {
    const fams = (ctx.behaviours?.get(nameKey(b.name)) ?? []).filter(f => f.kind === 'feature');
    if (!fams.length) continue;
    did.push(`${b.name} — ${fams.slice(0, 4).map(f => `${f.says.toLowerCase()} (${f.occurrences})`).join(', ')}`
      + (fams.length > 4 ? `, +${fams.length - 4} more` : ''));
  }
  if (did.length) {
    notes.push(`Read out of the scan, this is what they actually did here: ${did.join('; ')}.`);
  }

  // Only count jobs the bot was SEEN doing. Warning that Dyno does seven things is noise when this
  // server only ever used three of them; warning about the three is the thing that matters.
  const multi = bots
    .map(b => ({ b, used: b.features.filter(f => ctx.observed?.get(nameKey(b.name))?.has(f)) }))
    .filter(x => x.used.length > 1);
  if (multi.length) {
    notes.push('Some of these are doing several jobs at once here — '
      + multi.map(({ b, used }) => `${b.name} (${used.map(f => FEATURES[f]?.label ?? f).join(', ')})`).join('; ')
      + '. Removing one takes ALL of them out at the same moment, so every one needs its replacement '
      + 'standing before it goes.');
  }

  return notes;
}

// ── Planning ─────────────────────────────────────────────────────────────────

/**
 * One entry per command name, first writer wins.
 *
 * Two sources can find the same command — the classifier reading the scan's trigger/reply pairs, and
 * the profile derivation walking the raw history — and re-creating one twice is at best noise and at
 * worst two rows fighting over the same trigger.
 */
function dedupeCommands(list) {
  const out = new Map();
  for (const c of list) {
    if (!c?.name) continue;
    const key = String(c.name).toLowerCase();
    if (!out.has(key)) out.set(key, c);
  }
  return [...out.values()];
}

/**
 * Which of OUR log events each observed behaviour corresponds to.
 *
 * Keyed by the classifier's behaviour name, and the values are the event types `core/log-manager.js`
 * actually passes to `sendLogEmbed` — checked against that file, not invented. An event name that
 * does not exist there is a row in `log_event_config` that nothing will ever read.
 */
const LOG_EVENTS = Object.freeze({
  'Voice join/leave logs': ['voiceUpdate', 'voiceSelfMute', 'voiceServerMute', 'voiceServerDeaf',
    'voiceStream', 'voiceVideo', 'voiceChannelEffect'],
  'Message delete/edit logs': ['messageDelete', 'messageUpdate'],
  'Join/leave logs': ['memberJoin', 'memberLeave'],
  'Role change logs': ['memberUpdate'],
  'Role & server change logs': ['roleCreate', 'roleDelete', 'roleUpdate', 'guildUpdate'],
  'Member update logs': ['memberUpdate', 'memberTimeout'],
  'Channel logs': ['channelCreate', 'channelDelete', 'channelUpdate', 'channelPinsUpdate',
    'threadCreate', 'threadDelete', 'threadUpdate'],
  'Moderation actions': ['ban', 'unban', 'memberKick', 'memberTimeout', 'automod'],
  'Moderation case logs': ['ban', 'unban', 'memberKick', 'memberTimeout'],
  'Warnings': ['automod'],
  'Automod actions': ['automod'],
});

/**
 * What a log channel's NAME says it is for.
 *
 * A tiebreaker for thin evidence, nothing more. A server with #log-channels, #log-voice and
 * #log-messages has told us where each kind belongs; if the incumbent only ever posted ONE channel
 * event, and that one happened to land in #log-mod, following the evidence alone routes every future
 * channel event to the wrong place forever on a sample of one. Names are a convention rather than a
 * contract, so this only ever overrides evidence too weak to trust.
 */
const LOG_CHANNEL_HINTS = Object.freeze({
  'Channel logs': /channel|thread/i,
  'Message delete/edit logs': /message|msg|delete|edit/i,
  'Voice join/leave logs': /voice|vc\b/i,
  'Join/leave logs': /join|leave|member|welcome-?log/i,
  'Role change logs': /role/i,
  'Role & server change logs': /role|server|guild/i,
  'Member update logs': /member|nick|profile/i,
  'Moderation actions': /\bmod|infract|punish|ban|mute/i,
  'Moderation case logs': /\bmod|case|infract/i,
});

/** Below this, one stray post should not decide where a whole category of logs lives. */
const WEAK_EVIDENCE = 2;

/**
 * Reproduce the incumbent's log routing, channel for channel.
 *
 * Servers really do split logging: voice in one channel, roles in another, deletions in a third.
 * That is a deliberate arrangement somebody built, and "we have logging too, go and configure it"
 * throws it away and calls the result a takeover. The scan knows which behaviour was posted where,
 * so the routing can simply be read back out.
 *
 * Each behaviour votes for the channel it was actually seen in, weighted by how many posts landed
 * there. Where two behaviours map to the same event and disagree (a nickname change is a
 * `memberUpdate`, and so is a role grant), the busier channel wins — that is the one the server is
 * really using for it.
 *
 * @returns {{events: Array<{event,channelId,channelName,posts,from}>, defaultChannelId: string|null}}
 */
export function deriveLogRouting(families, guild) {
  const votes = new Map();   // event -> Map(channelId -> posts)
  const source = new Map();  // event -> the behaviour that put it there
  const totals = new Map();  // channelId -> posts, for choosing the fallback channel

  for (const fam of families ?? []) {
    if (fam.kind !== 'feature') continue;
    if (fam.feature !== 'logging' && fam.feature !== 'moderation') continue;
    const events = LOG_EVENTS[fam.says];
    if (!events?.length) continue;

    for (const { id, count } of fam.channels ?? []) {
      if (!guild.channels.cache.get(id)?.isTextBased?.()) continue;  // deleted, or not postable
      totals.set(id, (totals.get(id) ?? 0) + count);
      for (const ev of events) {
        const per = votes.get(ev) ?? new Map();
        per.set(id, (per.get(id) ?? 0) + count);
        votes.set(ev, per);
        const best = [...per.entries()].sort((a, b) => b[1] - a[1])[0];
        if (best[0] === id) source.set(ev, fam.says);
      }
    }
  }

  const events = [];
  for (const [ev, per] of votes) {
    let [channelId, posts] = [...per.entries()].sort((a, b) => b[1] - a[1])[0];
    const from = source.get(ev) ?? null;
    let why = 'where the old bot posted it';

    // Thin evidence: let the server's own channel names break the tie.
    const hint = LOG_CHANNEL_HINTS[from];
    if (hint && posts <= WEAK_EVIDENCE) {
      const named = [...guild.channels.cache.values()]
        .filter(c => c.isTextBased?.() && /log/i.test(c.name) && hint.test(c.name));
      if (named.length === 1 && named[0].id !== channelId) {
        channelId = named[0].id;
        why = `only ${posts} example(s) to go on, and this server has a channel named for it`;
        posts = 0;
      }
    }

    events.push({
      event: ev,
      channelId,
      channelName: channelName(guild.channels.cache.get(channelId), channelId),
      posts,
      from,
      why,
    });
  }
  events.sort((a, b) => b.posts - a.posts);

  // The catch-all, for anything not routed above.
  //
  // NOT the busiest channel. The busiest is whichever category the server logs most — here that was
  // role changes — so every unrouted event landed in #log-roles, and members watched slash-command
  // usage pile up in the middle of their role audit. Prefer a channel that reads as a general log,
  // and fall back to the busiest only when there is no such thing.
  const general = [...guild.channels.cache.values()].find(c =>
    c.isTextBased?.() && /^(logs?|server-?logs?|bot-?logs?|audit)$/i.test(String(c.name).replace(/[^a-z0-9-]/gi, '')));
  const modLog = [...guild.channels.cache.values()].find(c =>
    c.isTextBased?.() && /log/i.test(c.name) && /\bmod/i.test(c.name));
  const defaultChannelId = general?.id
    ?? modLog?.id
    ?? [...totals.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    ?? null;

  return { events, defaultChannelId };
}

/**
 * Which feature each step key belongs to.
 *
 * This exists so the catalog sweep at the end of `plan()` can tell what the bespoke steps above
 * already claimed. Keeping it as a lookup rather than a field on each step means a profile-gated
 * step that was NOT pushed (no recovered profile, so no `streams` step) correctly leaves its
 * feature unclaimed — and the sweep offers the manual path instead of the server being told
 * nothing at all about its stream announcements.
 */
export const STEP_FEATURE = Object.freeze({
  counting: 'counting', counting_disable: 'counting',
  logging: 'logging', timezone: 'timezone', catbot: 'catbot', growtree: 'growtree', owo: 'owo',
  birthday: 'birthday', kofi: 'kofi', emoji_ready: 'emoji', cannabis_ready: 'cannabis',
  protection: 'moderation', free_games: 'free_games', throne: 'throne', streams: 'streams',
  nightbot_commands: 'custom_commands', nightbot_autoresponses: 'custom_commands',
  custom_commands: 'custom_commands',
  carlbot_panels: 'reaction_roles', platform_emoji: 'reaction_roles',
});

/**
 * Everything the audit knows about this server that is NOT readable from the live guild.
 *
 * The plan can inspect roles, channels and members itself. What it cannot see on its own is the
 * scan: how much history was read and when, which channels were refused, which bots have posted
 * here and since left, and how much of what they posted is still unexplained. That is the
 * difference between a list of config rows and an audit.
 *
 * Loaded here rather than demanded from the caller, so /takeover in Discord and the dashboard page
 * produce the SAME audit. A caller that already has this data passes it in and nothing is re-read;
 * a caller that does not gets it anyway instead of silently getting a worse answer.
 */
/**
 * How many kinds of message are still unexplained, of the bots that can be removed.
 *
 * The removal check asks for an explanation only from a bot that is a candidate. The note on the plan counted
 * every row of the scan, so a server whose last bots had left, or whose only "bot" was the name of a webhook or
 * one of ours, was told that messages were unexplained and that removal waited for them. The rule is the
 * check's own (standingOf, core/bot-retirement.js). A bot whose state cannot be read is counted: the number
 * may be too high, never too low.
 */
export async function openShapes(guild, scanId, scanBots, open) {
  const rows = (Array.isArray(open) ? open : []).filter(r => r?.bot_id != null && Number(r.n) > 0);
  if (!rows.length) return 0;
  const { standingOf } = await import('./bot-retirement.js');
  let total = 0;
  for (const r of rows) {
    const name = (scanBots ?? []).find(b => String(b.bot_id) === String(r.bot_id))?.name ?? null;
    let state = 'candidate';
    try { state = (await standingOf(guild, r.bot_id, scanId, name)).state; }
    catch (err) { logger.warn(`[Takeover] ${guild?.id}: could not tell whether a scanned bot is one to remove; its unexplained messages are counted: ${err?.message ?? err}`); }
    if (state === 'candidate') total += Number(r.n);
  }
  return total;
}

export async function scanContext(guild) {
  const { getLatestScan, getBots, scannableChannels } = await import('./guild-analyzer.js');
  const { summariseBot, asList } = await import('./takeover-classifier.js');

  // Not swallowed: plan() catches a scan that cannot be read, logs it, and plans as if it knew nothing.
  const scan = await getLatestScan(guild.id);
  const scanBots = scan ? await getBots(scan.id) : [];
  const unreadableChannels = scannableChannels(guild)?.skipped ?? [];

  let unattributed = 0;
  const observed = new Map();         // bot name -> Set of features it was actually SEEN doing here
  const behaviours = new Map();       // bot name -> the families, for anything that wants to name them
  const recoveredCommands = new Map(); // bot name -> command/reply pairs caught on camera

  if (scan) {
    const [open] = await pool.execute(
      'SELECT bot_id, COUNT(*) AS n FROM guild_scan_templates WHERE scan_id = ? AND attributed = 0 GROUP BY bot_id', [scan.id])
      // silent: the count is a note on the plan; the removal check counts for itself, per bot.
      .catch(() => [[]]);
    unattributed = await openShapes(guild, scan.id, scanBots, open);

    // Read what each bot actually POSTED, and work out which of its jobs it was really doing here.
    //
    // This is the difference between a catalog and an audit. The catalog says Dyno can run seven
    // things; the scan says which seven-sevenths of that this particular server ever used. Planning
    // from the catalog alone produced steps for a starboard nobody has, next to steps for the
    // logging they rely on every day, at exactly the same weight.
    const [rows] = await pool.execute(
      `SELECT id, bot_id, sample, occurrences, attributed, triggers, channels
         FROM guild_scan_templates WHERE scan_id = ?`,
      [scan.id]);

    // Channel IDS are what the scan stores; channel NAMES are what the classifier can reason about
    // ("#server-logs" says something, "1466968286158651609" says nothing). Resolved once here.
    const named = rows.map(r => ({
      ...r,
      channelNames: asList(r.channels)
        .map(id => guild.channels.cache.get(id)?.name)
        .filter(Boolean),
    }));

    const byBot = new Map();
    for (const r of named) (byBot.get(r.bot_id) ?? byBot.set(r.bot_id, []).get(r.bot_id)).push(r);

    // Keyed by the bot's RESOLVED NAME, not its scan row id, so a webhook persona's output counts
    // as its owning bot's work. This is not a tidy-up: Dyno posts 247 of its 258 log shapes through
    // `wh:Dyno`, and FreeStuff posts through a webhook exclusively. Keying by row id credited all of
    // that to a persona nobody plans against, so the bot itself looked like it had never logged
    // anything here — and the logging step would have been dropped as an unused feature.
    for (const b of scanBots) {
      const meta = resolveBotMeta(b.bot_id, b.name);
      const key = nameKey(meta?.name ?? b.name);
      // A bot we cannot name is read against EVERY feature: what it posted is the only evidence of
      // what it does, and reading it against nothing (its empty catalog entry) reported a welcome bot
      // as "unrecognised" when its own messages said exactly what it was for.
      const summary = summariseBot(byBot.get(b.bot_id) ?? [], candidatesFor(meta));

      // Merge, because two rows (the member and its webhook) land on the same key.
      const merged = behaviours.get(key) ?? new Map();
      for (const f of summary.families) {
        const prev = merged.get(f.key);
        if (!prev) { merged.set(f.key, { ...f }); continue; }
        prev.shapes += f.shapes;
        prev.occurrences += f.occurrences;
        prev.attributed += f.attributed;
        prev.templateIds = prev.templateIds.concat(f.templateIds);
        if (prev.examples.length < 3) prev.examples = prev.examples.concat(f.examples).slice(0, 3);
      }
      behaviours.set(key, merged);

      const seen = observed.get(key) ?? new Set();
      for (const f of summary.families) if (f.kind === 'feature') seen.add(f.feature);
      observed.set(key, seen);

      if (summary.customCommands.length) {
        recoveredCommands.set(key, (recoveredCommands.get(key) ?? []).concat(summary.customCommands));
      }
    }

    // Collapse the merge maps back to sorted lists, which is what every reader expects.
    for (const [key, m] of behaviours) {
      behaviours.set(key, [...m.values()].sort((a, b) => b.occurrences - a.occurrences));
    }
  }

  return { scan, scanBots, unreadableChannels, unattributed, observed, behaviours, recoveredCommands };
}

/**
 * The channels a given bot actually posted in, by name, from the scan rows.
 *
 * Evidence, not inference: the scan records the channel ids a speaker was seen in, and this only
 * turns them into names. A channel that has since been deleted is dropped rather than shown as a
 * raw id, because an id in a sentence is noise to everyone reading it.
 */
function evidenceChannels(guild, scanBots, bot, limit = 3) {
  const row = (scanBots ?? []).find(b => b.bot_id === bot.id
    || nameKey(b.name) === nameKey(bot.name)
    || nameKey(b.name) === nameKey(bot.scannedName));
  if (!row) return [];
  // `guild_scan_bots.channels` is a plain array of ids, unlike a TEMPLATE's `channels`, which is a
  // {channelId: postCount} object. asList() reads either, so a future change to one shape cannot
  // silently break the other — which is exactly how this broke the last time.
  return asList(row.channels)
    .map(id => guild.channels.cache.get(id)?.name)
    .filter(Boolean)
    .slice(0, limit);
}

/**
 * Inspect the guild and produce the list of steps a takeover would perform.
 * Purely read-only. Every step carries `done` (already true), `blocked` (why not), and the
 * data `apply()` will need — so the plan a human approves is exactly what runs.
 */
export async function plan(guild, opts = {}) {
  const guildId = guild.id;
  const steps = [];
  const push = (key, data) => steps.push({ key, ...data });

  const detected = opts.bots ?? await detectBots(guild);

  // The scan half of the audit. Loaded unless the caller already has it.
  const ctx = opts.scan !== undefined ? opts : { ...opts, ...await scanContext(guild).catch((err) => {
    logger.warn(`[Takeover] the scan of ${guild.id} could not be read for the plan: ${err.message}`);
    return { scanUnread: true };
  }) };

  // A bot the catalog cannot name still did things here, and the scan read them (scanContext reads
  // unknown bots against every feature). Plan against what it was SEEN doing, so an unlisted welcome
  // bot gets a welcome step instead of nothing. Only the plan uses this: removal still goes through
  // detectBots, so an inferred bot is never retired on the strength of a guess.
  const bots = detected.map(b => {
    if (b.known) return b;
    const seen = [...(ctx.observed?.get(nameKey(b.name)) ?? [])].filter(f => FEATURES[f]);
    return seen.length ? { ...b, features: seen, inferred: true } : b;
  });

  // Index by EVERY feature a bot covers, not just its first one. The big all-rounders do six jobs
  // each; indexing only the primary meant a server running Dyno for logging AND welcome AND
  // starboard was planned as if it only had logging, and the other five silently died with it.
  //
  // When two bots both cover a feature, the plan has to name ONE as the incumbent, and which one it
  // picks is not cosmetic — it is the name a human reads next to "replaces". So it is decided by
  // evidence rather than by array order:
  //   1. the bot the feature is PRIMARY for — a dedicated stream bot beats an all-rounder that
  //      happens to have a feed module;
  //   2. then whichever actually posted more in this server. A module nobody switched on should not
  //      out-rank the bot doing the job every day.
  const volume = new Map((ctx.scanBots ?? []).map(r => [r.bot_id, Number(r.messages) || 0]));
  // Keyed by name so a bot's webhook output counts as its own. See scanContext().
  const didHere = (b, f) => !!ctx.observed?.get(nameKey(b.name))?.has(f);

  const byFeature = new Map();
  for (const f of new Set(bots.flatMap(b => b.features))) {
    const ranked = bots
      .filter(b => b.features.includes(f))
      .sort((a, b) =>
        // Seen doing it here beats capable of it — the scan outranks the catalog every time.
        (didHere(b, f) - didHere(a, f))
        || (b.feature === f) - (a.feature === f)
        || (volume.get(b.id) ?? 0) - (volume.get(a.id) ?? 0));
    byFeature.set(f, ranked[0]);
  }

  // Who we are doing this for. Never referred to by a pronoun we were never told.
  const owner = await resolveOwner(guild);

  // Recovered, guild-specific data. Null for any server we have not studied — every step below that
  // depends on it is skipped entirely rather than offered with another guild's ids in it.
  const profile = await profileFor(guildId);

  // What the owner asked for. Applied at the END, over the top of everything we worked out ourselves.
  const decisions = await loadDecisions(guildId);

  // ── Counting ──
  const countingChannel = opts.countingChannel
    ?? guild.channels.cache.find(c => c.isTextBased?.() && nameMatches(c, /count/) && !nameMatches(c, /log/));

  // A channel called #counting is not, on its own, a counting game to take over. Offer this only
  // where something is actually running one: an incumbent counting bot, or a row of our own already
  // pointing at it. Otherwise a server with a dormant #counting channel got a permanent red
  // "blocked" row for a feature nobody here has ever used.
  const [countingRows] = await pool.execute(
    'SELECT channel_id FROM counting_channels WHERE guild_id = ? AND is_active = TRUE', [guildId]);
  const countsHere = byFeature.has('counting')
    || countingRows.some(r => r.channel_id === countingChannel?.id);

  if (countingChannel && countsHere) {
    const [[row]] = await pool.execute(
      'SELECT * FROM counting_channels WHERE guild_id = ? AND channel_id = ?', [guildId, countingChannel.id]);
    const live = await readCountingState(countingChannel);
    const miss = missingPerms(countingChannel, guild, STEPS.counting.needs);

    push('counting', {
      label: STEPS.counting.label,
      channelId: countingChannel.id,
      channelName: countingChannel.name,
      lastNumber: live?.lastNumber ?? 0,
      lastUserId: null, // never lock anyone out of the next number
      // "Infinite attempts": the channel is a pure ladder of numbers. ANY message that is not
      // the exact next number is deleted, no matter who posts it, and the count NEVER resets.
      // The no-two-in-a-row rule is universal to the counting game, not configurable here.
      //   • delete_chatter removes non-numeric talk.
      //   • milestones would post a non-number into a numbers-only channel.
      failMode: opts.failMode ?? 'delete',
      reactOnValid: Number(opts.reactOnValid ?? 1),
      announceMilestones: Number(opts.announceMilestones ?? 0),
      deleteChatter: Number(opts.deleteChatter ?? 1),
      done: !!(row?.is_active && Number(row.current_count) === (live?.lastNumber ?? -1)),
      // Missing permissions is a real blocker. An unreadable number is not — it usually means the
      // channel is empty or nobody has counted recently, and the answer is to say where to start.
      blocked: miss.length ? `our bot is missing ${miss.join(', ')} in #${countingChannel.name}. Give it that in Discord, in the channel's settings, under Permissions` : null,
      needsInput: !miss.length && !live
        ? `we could not read a current number out of #${countingChannel.name} — nobody has posted one `
          + 'recently. Tell us what to start from, or run /arcade counting to set it yourself.'
        : null,
      replaces: byFeature.get('counting')?.name ?? null,
      note: live ? `read ${live.lastNumber} from the channel (sampled ${live.sampled} messages)` : null,
    });
  }

  // ── Stale counting rows on channels that are not the counting channel ──
  for (const r of countingRows) {
    if (countingChannel && r.channel_id === countingChannel.id) continue;
    const ch = guild.channels.cache.get(r.channel_id);
    push('counting_disable', {
      label: 'Disable stray counting channel',
      channelId: r.channel_id,
      channelName: ch?.name ?? r.channel_id,
      done: false,
      blocked: null,
      note: 'counting is active here but this is not the counting channel',
    });
  }

  // ── Logging ──
  const [[logRow]] = await pool.execute('SELECT log_channel_id FROM logging_config WHERE guild_id = ?', [guildId]);
  if (byFeature.has('logging')) {
    const incumbent = byFeature.get('logging');

    // Read the incumbent's own routing back out of the scan. A server that splits its logs across
    // several channels built that on purpose, and telling it to go and set logging up again is not a
    // takeover — it is a shrug with a command name attached.
    const fams = ctx.behaviours?.get(nameKey(incumbent.name)) ?? [];
    const routing = deriveLogRouting(fams, guild);

    const [existing] = await pool.execute(
      'SELECT event_type, log_channel_id FROM log_event_config WHERE guild_id = ?', [guildId]);
    const have = new Map(existing.map(r => [r.event_type, r.log_channel_id]));
    const matched = routing.events.filter(e => have.get(e.event) === e.channelId).length;

    const channels = [...new Set(routing.events.map(e => e.channelName))];

    push('logging', {
      label: STEPS.logging.label,
      channelId: routing.defaultChannelId ?? logRow?.log_channel_id ?? null,
      channelName: channelName(guild.channels.cache.get(routing.defaultChannelId ?? logRow?.log_channel_id), '—'),
      routing: routing.events,
      done: routing.events.length > 0
        ? matched === routing.events.length && !!logRow?.log_channel_id
        : !!logRow?.log_channel_id,
      // NOT blocked. "You have not configured the thing this step configures" is the step's whole
      // job, not an obstacle to it — and reporting it in red made a working takeover read as broken.
      needsInput: routing.events.length || logRow?.log_channel_id ? null
        : `we could not work out where ${incumbent.name} was logging — either it posts nowhere we can `
          + 'read, or the scan predates per-channel evidence. Re-scan, or choose '
          + 'a channel yourself on the Logging page (/manage logs-setup makes a set of them).',
      note: routing.events.length
        ? `${incumbent.name} splits its logs across ${channels.length} channel(s) — `
          + routing.events.slice(0, 6).map(e => `${e.event} → #${e.channelName}`).join(', ')
          + (routing.events.length > 6 ? `, +${routing.events.length - 6} more` : '')
          + '. We reproduce that routing exactly rather than dumping everything into one channel.'
        : null,
      replaces: incumbent.name,
    });
  }

  // ── Timezone (Friend Time) ──
  if (byFeature.has('timezone')) {
    const [[tz]] = await pool.execute('SELECT guild_id FROM tz_guild_config WHERE guild_id = ?', [guildId]);
    push('timezone', {
      label: STEPS.timezone.label, done: !!tz, blocked: null,
      replaces: byFeature.get('timezone').name,
    });
  }

  // ── Cat Bot ──
  if (byFeature.has('catbot')) {
    const [rows] = await pool.execute('SELECT channel_id FROM catbot_channels WHERE guild_id = ? AND enabled = 1', [guildId]);
    const target = opts.catChannel ?? guild.channels.cache.get(rows[0]?.channel_id)
      ?? guild.channels.cache.find(c => c.isTextBased?.() && nameMatches(c, /bot-spam|bot_commands|arcade|games/));
    push('catbot', {
      label: STEPS.catbot.label,
      channelId: target?.id ?? null,
      channelName: target?.name ?? '—',
      done: rows.length > 0,
      blocked: target ? null : 'no obvious channel — pass one explicitly',
      replaces: byFeature.get('catbot').name,
    });
  }

  // ── Grow a Tree ──
  if (byFeature.has('growtree')) {
    const [[tree]] = await pool.execute(
      'SELECT guild_id, name, size FROM gat_trees WHERE guild_id = ?', [guildId]);

    // The incumbent's tree is READABLE. It keeps a single message and edits it in place forever, so
    // its live height is sitting right there in the channel — this is not history, it is current
    // state. That turns "start again from a 3ft sapling" from the only option into a CHOICE.
    const old = await readIncumbentTree(guild);

    // Which of the two defensible answers the owner picked. Until they answer, we must not pick for
    // them — but once they HAVE, continuing to ask is not caution, it is not listening.
    const treeChoice = decisions.value('tree');

    push('growtree', {
      label: STEPS.growtree.label,
      done: !!tree,
      carryOver: old,
      treeChoice,
      needsInput: tree || treeChoice ? null
        : old
          ? `the server's tree is "${old.name}" at ${old.size}ft — carry it over at that height, or start fresh? ` +
            `(/tree plant height:${old.size} carries it over; without a height it starts as a 3ft sapling)`
          : null,
      // 'fresh' is not a config-apply. Burning a 193ft tree is the single most irreversible thing in
      // the whole takeover, and it POSTS to the guild — so it is deliberate, like the panels: its own
      // button, its own confirmation, never swept up by "apply all".
      deliberate: tree || treeChoice !== 'fresh' ? null
        : `The form says to start fresh, with a forest fire to explain it — use the "Forest fire" `
          + 'action. It burns the old tree, tells the story, and plants the sapling in one go. '
          + 'Levels, XP, coins and sticker books all survive it.',
      noop: tree || old || treeChoice ? null : 'no setup needed — plant it with /tree plant',
      note: [
        old && `read live from #${old.channelName}: "${old.name}", ${old.size}ft, last watered by <@${old.lastWateredBy}>`,
        treeChoice === 'carry' && old && `the form says to carry it over — /tree plant height:${old.size}`,
        treeChoice === 'fresh' && 'the form says a fresh start',
      ].filter(Boolean).join(' · ') || null,
      replaces: byFeature.get('growtree').name,
    });
  }

  // ── OwO -> our critters game (/owo) ──
  if (byFeature.has('owo')) {
    // silent: unreadable reads as not switched on, so the step stays open.
    const [[owo]] = await pool.execute('SELECT enabled FROM critter_config WHERE guild_id = ?', [guildId]).catch(() => [[null]]);
    push('owo', {
      label: STEPS.owo.label, done: !!owo?.enabled,
      // Not blocked — everything works. It is SEQUENCED: enabling ours while the real OwO is still
      // in the guild would make both bots answer `owoh`. Flip it on the moment OwO is removed.
      sequenced: owo?.enabled ? null : 'enable the moment the real OwO bot is removed (both would double-reply otherwise)',
      // Progress does NOT come across on its own: OwO keeps every balance in its own database. What
      // makes it recoverable at all is that OwO *prints* it — an `owo balance` reply sitting in the
      // history is the only export that exists, so the scan is where a member's numbers come from.
      note: 'our critters game covers hunting, gems, lootboxes, crates, battles, teams and the guild boss under the same '
        + '/owo commands. Balances in the real OwO are not transferred automatically; every member starts our game '
        + 'with 15,000 acorns.',
      replaces: byFeature.get('owo').name,
    });
  }

  // ── Birthdays ──
  if (byFeature.has('birthday')) {
    const [[bd]] = await pool.execute(
      'SELECT announcement_channel_id, birthday_role_id, enabled FROM birthday_config WHERE guild_id = ?', [guildId]);
    const [[stored]] = await pool.execute(
      'SELECT COUNT(*) AS n FROM user_birthdays WHERE guild_id = ?', [guildId]);

    const channel = guild.channels.cache.get(bd?.announcement_channel_id)
      ?? guild.channels.cache.find(c => c.isTextBased?.() && nameMatches(c, /birthday/));
    const role = guild.roles.cache.get(bd?.birthday_role_id ?? profile?.birthdayRole);

    // A birthday role is worthless if we cannot actually put it on anyone, and the failure is
    // silent at grant time (a caught warn in birthday-manager). Prove the hierarchy up front:
    // Discord only lets us grant a role strictly BELOW our own highest, and `managed` roles
    // (a bot's or a boost role) can never be granted by anyone at all.
    const me = guild.members.me;
    const cannotGrant = !role ? 'the birthday role no longer exists'
      : role.managed ? `${role.name} is managed by Discord and cannot be granted by any bot`
        : !me?.permissions.has(PermissionFlagsBits.ManageRoles) ? 'missing Manage Roles'
          : me.roles.highest.comparePositionTo(role) <= 0
            ? `${role.name} sits at or above our own highest role — Discord refuses the grant`
            : null;

    push('birthday', {
      label: STEPS.birthday.label,
      channelId: channel?.id ?? null,
      channelName: channel?.name ?? '—',
      roleId: role?.id ?? null,
      roleName: role?.name ?? '—',
      stored: Number(stored.n),
      done: !!(bd?.enabled && bd.announcement_channel_id && bd.birthday_role_id && !cannotGrant),
      blocked: cannotGrant ?? (channel ? null : 'no birthday channel found'),
      note: `${stored.n} birthday(s) already imported. The ${role?.name ?? 'birthday'} role is empty today because ` +
        'the incumbent never granted it — we grant it on the day and strip it the morning after.',
      replaces: byFeature.get('birthday').name,
    });
  }

  // ── Ko-fi ──
  if (byFeature.has('kofi')) {
    const [[kofi]] = await pool.execute('SELECT enabled FROM kofi_config WHERE guild_id = ?', [guildId]);
    push('kofi', {
      label: 'Ko-fi supporter roles',
      done: !!kofi?.enabled,
      // The one genuine external dependency: Ko-fi's webhook token is not exposed by any API, so
      // only the server owner can supply it. Everything else about Ko-fi is ready.
      needsInput: kofi?.enabled ? null
        : 'your Ko-fi webhook verification token (Ko-fi → Settings → API) — then /creator kofi setup and /creator kofi tier',
      replaces: byFeature.get('kofi').name,
    });
  }

  // ── Emoji (Sx Bot) ──
  // The replacement is a standing command (/emoji steal|add|remove|list). There is nothing to
  // configure, so parity is simply "the command exists" — always true for our bot.
  if (byFeature.has('emoji')) {
    push('emoji_ready', {
      label: 'Emoji tools',
      done: true,
      note: '/emoji steal|add|remove|list replaces Sx Bot — a standing command, nothing to set up',
      replaces: byFeature.get('emoji').name,
    });
  }

  // ── Cannabis (CannaFriend) ──
  // Cannabis Community is off in every server until it is switched on, so replacing CannaFriend switches it on
  // here (core/opt-in-features.js); the commands /puff /pass /cheers /join /smokecircle /endcircle /dailyjoint
  // (+ /cannabis, /grow) are word-for-word matches. Done once the switch is on.
  if (byFeature.has('cannabis')) {
    push('cannabis_ready', {
      label: 'Cannabis commands',
      done: await isFeatureOn('cannabis', guildId),
      note: 'Switches on Cannabis Community for this server (it is off by default) so /puff /pass /cheers /join ' +
        '/smokecircle /endcircle /dailyjoint work',
      replaces: byFeature.get('cannabis').name,
    });
  }

  // ── Moderation / protection (FlaviBot) ──
  if (byFeature.has('moderation')) {
    const [[an]] = await pool.execute('SELECT enabled FROM anti_nuke_config WHERE guild_id = ?', [guildId]);
    // Raid protection is the raid system's own config (detection or the auto-lockdown trigger).
    const raid = await (await import('./raid-lockdown.js')).raidProtectionState(guildId);
    const [[ph]] = await pool.execute('SELECT enabled FROM phishing_config WHERE guild_id = ?', [guildId]);
    const on = !!an?.enabled && raid.on && !!ph?.enabled;
    push('protection', {
      label: 'Protection suite',
      done: on,
      note: `anti-nuke ${an?.enabled ? 'on' : 'off'}, anti-raid ${raid.on ? 'on' : 'off'}, ` +
        `phishing ${ph?.enabled ? 'on' : 'off'} — enabling switches on the ones asked for on the form`,
      replaces: byFeature.get('moderation').name,
    });
  }

  // ── Free games (FreeStuff) — profile-gated: the channel is recovered from THIS guild ──
  if (byFeature.has('free_games') && profile?.freeGamesChannel) {
    const [[sub]] = await pool.execute(
      'SELECT is_enabled FROM free_games_subscriptions WHERE guild_id = ? AND discord_channel_id = ?',
      [guildId, profile.freeGamesChannel]);
    const ch = guild.channels.cache.get(profile.freeGamesChannel);
    push('free_games', {
      label: 'Free games feed',
      channelId: profile.freeGamesChannel,
      channelName: ch?.name ?? profile.freeGamesChannel,
      done: !!sub?.is_enabled,
      blocked: ch ? null : 'the recovered free-games channel no longer exists',
      note: `posts to #${ch?.name ?? profile.freeGamesChannel}, pinging the Free Games role — replaces FreeStuff`,
      replaces: byFeature.get('free_games').name,
    });
  }

  // ── Throne (Throne Integration) — profile-gated: the wishlist owner is recovered from THIS guild ──
  if (byFeature.has('throne') && profile?.throneUsername) {
    const [[tc]] = await pool.execute('SELECT featured_username FROM throne_guild_config WHERE guild_id = ?', [guildId]);
    push('throne', {
      label: 'Throne wishlist',
      done: !!tc?.featured_username,
      note: `features ${profile.throneUsername}'s Throne wishlist — replaces the Throne bot`,
      replaces: byFeature.get('throne').name,
    });
  }

  // ── Streams (Pingcord) ──
  // Gated on the profile: the streamer list and its announcement channel are recovered from ONE
  // server's history. Without this gate, applying here wrote that streamer into whatever guild you
  // happened to be looking at.
  if (byFeature.has('streams') && profile?.streamers.length) {
    const [subs] = await pool.execute(
      `SELECT st.username, st.platform FROM subscriptions s
         JOIN streamers st ON st.streamer_id = s.streamer_id WHERE s.guild_id = ?`, [guildId]);
    const have = new Set(subs.map(s => `${s.platform}/${s.username}`.toLowerCase()));
    const missing = profile.streamers.filter(s => !have.has(`${s.platform}/${s.username}`.toLowerCase()));

    push('streams', {
      label: 'Stream announcements',
      streamers: missing,
      done: missing.length === 0,
      blocked: null,
      note: missing.length
        ? `MISSING: ${missing.map(s => `${s.platform}/${s.username}`).join(', ')} — the incumbent pings @everyone for this. ` +
          `We currently announce: ${subs.map(s => s.username).join(', ') || 'nobody'}`
        : `we announce: ${subs.map(s => `${s.platform}/${s.username}`).join(', ')}`,
      replaces: byFeature.get('streams').name,
    });
  }

  // ── Nightbot: custom commands + autoresponses, recovered from history ──
  if (byFeature.has('custom_commands') && profile?.nightbotCommands.length) {
    const [[haveCmds]] = await pool.execute(
      'SELECT COUNT(*) AS n FROM custom_commands WHERE guild_id = ?', [guildId]);
    const [[haveAuto]] = await pool.execute(
      'SELECT COUNT(*) AS n FROM autoresponders WHERE guild_id = ?', [guildId]);

    push('nightbot_commands', {
      label: 'Nightbot commands',
      done: Number(haveCmds.n) >= profile.nightbotCommands.length,
      blocked: null,
      note: profile.nightbotCommands.map(c => `!${c.name}`).join(', '),
      replaces: byFeature.get('custom_commands').name,
    });
    push('nightbot_autoresponses', {
      label: 'Nightbot autoresponses',
      done: Number(haveAuto.n) >= profile.nightbotAutoresponses.length,
      blocked: null,
      note: `${profile.nightbotAutoresponses.map(a => a.name).join(', ')} — fire on the FIRST WORD of plain chat, not on a prefix`,
      replaces: byFeature.get('custom_commands').name,
    });
  }

  // ── Carl-bot: rebuild the self-assign panels as our own ──
  if (byFeature.has('reaction_roles') && profile?.panels.length) {
    const incumbentPanelBot = byFeature.get('reaction_roles').name;
    const channel = guild.channels.cache.get(profile.selfAssignChannel);
    const [[panels]] = await pool.execute(
      "SELECT COUNT(*) AS n FROM reaction_role_panels WHERE guild_id = ? AND message_id <> 'PENDING'", [guildId]);
    const missingRoles = profile.panels.flatMap(p => p.roles)
      .filter(([, id]) => !guild.roles.cache.has(id))
      .map(([, id, label]) => label ?? id);

    // Every `:name:` in a panel must exist in THIS guild before the panel can be posted.
    const missingEmoji = profile.panels.flatMap(p => p.roles)
      // A button with NO emoji is perfectly valid — modern panels are often label-only — so an
      // absent emoji is not a missing one. Only a `:name:` we cannot resolve in this guild counts.
      .filter(([emoji]) => emoji && resolveEmoji(guild, emoji) === null)
      .map(([emoji, , label]) => `${emoji.replaceAll(':', '')} (${label})`);

    const needUpload = profile.platformEmoji.filter(e => !guild.emojis.cache.some(g => g.name === e.name));
    // Static and animated have separate caps; these are all static PNGs.
    const staticCap = { 0: 50, 1: 100, 2: 150, 3: 250 }[guild.premiumTier] ?? 50;
    const staticUsed = guild.emojis.cache.filter(e => !e.animated).size;

    push('platform_emoji', {
      label: 'Platform emoji',
      done: needUpload.length === 0,
      missing: needUpload.map(e => e.name),
      blocked: needUpload.length === 0 ? null
        : staticUsed + needUpload.length > staticCap
          ? `no room: ${staticUsed}/${staticCap} static emoji slots used, need ${needUpload.length} more`
          : null,
      note: `${staticUsed}/${staticCap} static slots used`,
      replaces: byFeature.get('reaction_roles').name,
    });

    // A genuine problem (missing channel/roles/emoji) is `blocked`. Otherwise it is READY but
    // `deliberate`: a role panel IS a message, so this is the one step that posts to the guild and
    // it must be triggered on its own (the "Post panels" button), never swept up by config-apply.
    // The role plan RENAMES abandoned duplicates into the colours/timezones/pings these panels
    // offer. A button carries a role ID, so it would still "work" before the rename — it would just
    // hand out a role called "Ask" to someone who clicked "Cyan". That is worse than not working.
    const notYetRenamed = profile.panels.flatMap(p => p.roles)
      .map(([, id, label]) => ({ label, actual: guild.roles.cache.get(id)?.name }))
      .filter(r => r.actual && r.actual !== r.label);

    const panelBlocker = !channel ? 'the channel the old role panels were in is gone. Under "This server\'s profile", press "Read it again", then "Approve"'
      : missingRoles.length ? `these roles no longer exist: ${missingRoles.join(', ')}. Under "This server's profile", press "Read it again", then "Approve"`
        : missingEmoji.length ? `upload the platform emoji first — not in this server yet: ${missingEmoji.join(', ')}`
          : null;
    // Surface the old panels we will take down, BEFORE anyone clicks anything. The one destructive
    // act in the whole takeover should never be a surprise discovered afterwards.
    // silent: only the wording of the step depends on it; the run looks for the old panels again.
    const oldPanels = channel ? await findOldPanels(channel, profile.panels).catch(() => []) : [];

    push('carlbot_panels', {
      label: 'Self-assign role panels',
      channelId: profile.selfAssignChannel,
      channelName: channel?.name ?? profile.selfAssignChannel,
      removes: oldPanels.map(m => ({ id: m.id, title: m.embeds[0]?.title ?? '(untitled)' })),
      done: Number(panels.n) >= profile.panels.length,
      blocked: panelBlocker,
      sequenced: panelBlocker || !notYetRenamed.length ? null
        : `rename the reclaimed roles first — ${notYetRenamed.length} role(s) still carry their old ` +
          `name, so a member clicking "${notYetRenamed[0].label}" would be handed the role currently ` +
          `called "${notYetRenamed[0].actual}"`,
      deliberate: panelBlocker || notYetRenamed.length ? null
        : `ready — posts ${profile.panels.length} button panels` +
          (oldPanels.length ? `, then removes ${incumbentPanelBot}'s ${oldPanels.length} old reaction panel(s) once ours are up` : '') +
          '. Use the "Post panels" action; it is the only step that writes to the guild.',
      // A panel we are NOT posting has to be as visible as the ones we are. A silent omission looks
      // exactly like a bug, and six months from now nobody remembers it was asked for.
      skipped: profile.skippedPanels ?? [],
      note: profile.panels.map(p => `${p.name} (${p.roles.length})`).join(' · ')
        + (profile.skippedPanels?.length
          ? ` — NOT posting: ${profile.skippedPanels.join(', ')} (declined on the form)`
          : '')
        + (oldPanels.length
          ? ` — REMOVES (archived first): ${oldPanels.map(m => m.embeds[0]?.title ?? m.id).join(', ')}. `
            + 'A reaction panel keeps showing its reactions after the bot that made it leaves, so members '
            + 'would carry on clicking a dead panel and silently get nothing.'
          : ''),
      replaces: byFeature.get('reaction_roles').name,
    });
  }

  // ── Things we simply cannot do ──
  const unreplaceable = [
    ...bots.filter(b => !b.feature),
    ...Object.entries(WEBHOOK_ONLY).map(([name, why]) => ({ id: null, name, feature: null, why })),
  ];

  // ── Custom chat replies ─────────────────────────────────────────────────────
  //
  // The only system in a takeover with NO readable source of truth. Discord exposes no API for
  // another bot's command list, so the sole evidence that a custom command exists is a moment where
  // somebody typed it and the bot answered, in a channel we can read. That makes the scan the only
  // copy — and makes it worth saying plainly whether the scan found any, rather than telling every
  // server to go and re-create commands it may not have.
  const [[cc]] = await pool.execute('SELECT COUNT(*) AS n FROM custom_commands WHERE guild_id = ?', [guildId]);
  if (byFeature.has('custom_commands')) {
    const incumbent = byFeature.get('custom_commands');

    // Everything we caught on camera, from every bot that answers commands here.
    const caught = [...(ctx.recoveredCommands?.values() ?? [])].flat();
    const derived = profile?.nightbotCommands ?? [];
    const known = dedupeCommands([
      ...caught.map(c => ({ name: c.name, prefix: c.prefix ?? '!', response: c.response })),
      ...derived,
    ]);

    // A deep scan that read the entire history and never saw a single prefixed command answered is
    // real evidence, not merely an absence. Say so — the alternative is a permanent "needs your
    // input" row on a server that has no custom commands to carry across.
    const readEverything = ctx.scan?.depth === 'deep' && ctx.scan?.status === 'complete';

    if (known.length) {
      push('custom_commands', {
        label: 'Custom chat replies',
        done: Number(cc.n) >= known.length,
        commands: known,
        note: `recovered from this server's own history: ${known.map(c => `${c.prefix ?? '!'}${c.name}`).join(', ')}. `
          + 'These are the ones we caught being used — a command nobody ran in the history we read '
          + "cannot be recovered by anyone, because a bot's command list is private to it.",
        replaces: incumbent.name,
      });
    } else if (readEverything) {
      // `done`, not `no-op`. The retirement gate requires this step to be done before the bot can go,
      // and "there is nothing to reproduce" IS parity achieved — leaving it un-done would block the
      // removal of a bot forever on the grounds that it has no custom commands.
      push('custom_commands', {
        label: 'Custom chat replies',
        done: true,
        note: `nothing to carry across — we read this server's full history and never saw anyone use `
          + `a ${incumbent.name} command. If it has commands nobody has used in the readable history, `
          + `run them once before retiring ${incumbent.name} and re-scan; that is the only way to `
          + 'capture them.',
        replaces: incumbent.name,
      });
    } else if (!Number(cc.n)) {
      push('custom_commands', {
        label: 'Custom chat replies',
        done: false,
        needsInput: `we have not read enough history to say whether ${incumbent.name} answers any custom `
          + 'commands here. Run the full-history scan, or add them yourself on the Custom commands page — '
          + "a bot's command list is not readable from Discord.",
        replaces: incumbent.name,
      });
    }
  }

  // ── Everything else the incumbents actually do ─────────────────────────────
  //
  // Every step above is bespoke: it knows the shape of one feature and reads that feature's own
  // config table. That was the whole plan, and it meant a server whose bots do things we happen not
  // to have written a bespoke step for got a plan with one line in it — and the audit read as
  // "there is almost nothing to take over here", which was never true. It was just blind.
  //
  // So the catalog is walked to the end. Anything an incumbent covers that no step above claimed
  // gets an honest line: what the bot does, what we offer instead, and whether that is a click, a
  // command someone has to run, or something already true.
  const HANDLED = new Set(steps.map(x => STEP_FEATURE[x.key]).filter(Boolean));

  // Jobs an incumbent is capable of but was never SEEN doing here. Reported once, at the end, rather
  // than as a step each: absence of evidence is not proof — a starboard nobody ever triggered posts
  // nothing — but it is not worth putting eight "set this up" rows in front of somebody for features
  // their server has never had.
  const unusedByBot = new Map();
  const confirmed = await handConfirmed(guild);
  const { isAutoVerifiable: machineChecked } = await import('./bot-retirement.js');

  for (const [feature, bot] of byFeature) {
    if (HANDLED.has(feature)) continue;
    const spec = FEATURES[feature];
    if (!spec) continue;

    // Only when there IS a scan to have seen it in. With no scan we know nothing, and offering
    // everything is the honest response to knowing nothing.
    // And only a scan that ran to its end: one that is still reading, or was stopped, has not looked everywhere yet.
    if (ctx.scan?.status === 'complete' && ctx.observed?.size && !didHere(bot, feature)) {
      (unusedByBot.get(bot.name) ?? unusedByBot.set(bot.name, []).get(bot.name)).push(spec.label);
      continue;
    }

    // Where this bot actually posted, from the scan. Naming the channel turns "set up welcome
    // messages" into "the old bot welcomed people in #general" — which is the part nobody can
    // reconstruct from memory six months later.
    const where = evidenceChannels(guild, ctx.scanBots, bot);
    const seen = where.length ? ` The old bot posted in ${where.map(c => `#${c}`).join(', ')}.` : '';

    // Said once, so every generic step reads the same: where on the dashboard it is set up, and that
    // the catalog never heard of this bot when that is the case.
    const link = { page: spec.page ?? null, href: spec.href ?? null };
    const readFrom = bot.inferred ? ` (${bot.name} is not in our catalog — this is read from what it posted here.)` : '';

    if (spec.kind === 'standing') {
      // Standing, unless this server switched it off itself: then the command answers "turned off", and
      // "already deployed, nothing to configure" would be untrue.
      const off = await switchedOffHere(feature, guild);
      if (off) {
        push(`setup_${feature}`, {
          label: spec.label,
          done: false,
          needsInput: `${off}${seen}`,
          note: `replaces ${bot.name}${readFrom}`,
          replaces: bot.name,
          ...link,
        });
        continue;
      }
      push(`have_${feature}`, {
        label: spec.label,
        done: true,
        note: `${spec.replacement} replaces ${bot.name} — a standing command, already deployed, `
          + `nothing to configure.${seen}${readFrom}`,
        replaces: bot.name,
        ...link,
      });
      continue;
    }

    if (feature === 'leveling') {
      const [[lv]] = await pool.execute('SELECT enabled FROM level_config WHERE guild_id = ?', [guildId]);
      const [[ranked]] = await pool.execute('SELECT COUNT(*) AS n FROM user_levels WHERE guild_id = ?', [guildId]);
      push('leveling', {
        label: spec.label,
        done: !!lv?.enabled,
        note: `${spec.replacement} replaces ${bot.name}. ${Number(ranked.n).toLocaleString()} member(s) `
          + 'already have XP on our side. Level ROLES have to be re-created with /level role-reward — and '
          + `whatever XP totals ${bot.name} holds stay with it, because no bot exports another's leaderboard.${seen}`,
        replaces: bot.name,
      });
      continue;
    }

    // Already set up here? Then say so. The step used to ask for input for ever, with a link to a
    // page where the thing was plainly switched on.
    // Or staff said so themselves, under the bot's removal checks. That answer counts here too.
    const byHand = confirmedByHand(confirmed, bot.id, feature, machineChecked(feature));
    const ready = await setUpHere(feature, guild)
      ?? (byHand ? `Set up by hand, confirmed by ${byHand}.` : null);
    if (ready) {
      push(`setup_${feature}`, {
        label: spec.label,
        done: true,
        note: `${ready}${seen}${readFrom}`,
        replaces: bot.name,
        ...link,
      });
      continue;
    }

    // 'config' features with no bespoke step, and everything 'manual'. Both come down to the same
    // honest answer: we have it, and a human picks the channel/role, because guessing that wrong is
    // a message posted in the wrong place in somebody's live server.
    push(`setup_${feature}`, {
      label: spec.label,
      done: false,
      needsInput: `${setUpWhere(spec)}, and point it at the channel/role you want — we do not pick that for you.${seen}`,
      note: `replaces ${bot.name}${bot.coverage === 'partial' && bot.why ? ` — ${bot.why}` : ''}${readFrom}`,
      replaces: bot.name,
      ...link,
    });
  }

  if (unusedByBot.size) {
    push('unused_features', {
      label: 'Things the old bots can do but never did here',
      done: false,
      noop: 'nothing to carry across — no step needed',
      note: [...unusedByBot].map(([name, labels]) => `${name}: ${labels.join(', ')}`).join(' · ')
        + '. Read out of the scan: none of these ever posted anything in this server. If one of them '
        + 'is switched on but simply never fired, find it by its name in the menu of this dashboard and set it up on its page.',
    });
  }

  // ── What the owner actually said ──
  //
  // Applied LAST, over the top of everything the scan worked out for itself, because the owner's
  // answer wins. A step they declined is not "ready and we chose not to" — it is decided, and it must
  // carry that decision into apply() so nobody can run it by clicking "apply all" without ever
  // reading their page. Their note rides along on the step it concerns, so the operator cannot act on
  // a step without seeing what they wrote next to it.
  for (const s of steps) {
    const dec = decisions.forStep(s.key);
    if (dec.note) s.ownerNote = dec.note;
    // A yes is shown as well as a no: the owner answered, and the step should not look unanswered.
    if (dec.value && !dec.declined && dec.key?.startsWith('bot_')) {
      const asked = (decisions.questionSet ?? QUESTIONS).find(x => x.key === dec.key);
      s.ownerSaid = asked?.options?.find(o => o.v === dec.value)?.label ?? dec.value;
    }
    if (dec.declined) {
      // Look up the option label in THIS guild's generated set (STEP_DECISION keys are preserved),
      // falling back to the static template.
      const q = (decisions.questionSet ?? QUESTIONS).find(x => x.key === dec.key);
      const opt = q?.options?.find(o => o.v === dec.value);
      s.declined = `The form says not to — the answer was "${opt?.label ?? dec.value}"`;
    }
  }

  // Ko-fi's only real blocker is a token nobody but the owner can fetch. Once one has been pasted in,
  // the step stops asking for it.
  const kofiStep = steps.find(s => s.key === 'kofi');
  if (kofiStep && decisions.kofiToken && !kofiStep.done) {
    kofiStep.needsInput = null;
    kofiStep.tokenSupplied = true;
    kofiStep.note = `The Ko-fi webhook token was given on the form — /creator kofi setup can run now`;
  } else if (kofiStep && decisions.kofiTokenMalformed) {
    kofiStep.blocked = `the Ko-fi answer is not a token: "${decisions.kofiTokenMalformed}" — a Ko-fi `
      + 'verification token is a UUID (Ko-fi → Settings → API)';
  }

  // Give every step one honest status instead of overloading `blocked`. The distinction matters:
  // only `blocked` is a problem. `ready` is one click away; `sequenced`/`deliberate`/`needs-input`
  // are working-as-intended; `no-op` needs nothing at all.
  for (const s of steps) s.status = statusOf(s);

  return {
    guildId,
    guildName: guild.name,
    bots,
    unreplaceable,
    steps,
    // "actionable" = the config-only steps apply() will run. Deliberate (panel-posting) and
    // sequenced (post-removal) steps are intentionally excluded — they are not blocked, just not
    // part of a bulk config apply. `declined` never reaches here: statusOf() ranks it above `ready`.
    actionable: steps.filter(s => s.status === 'ready'),
    summary: summarize(steps),
    // The owner's answers, at the TOP of the plan rather than buried in a table somewhere else. A plan
    // you can work through without ever encountering what the owner asked for is a plan that will
    // eventually do something they said no to.
    decisions: summarizeDecisions(decisions),
    owner,
    readiness: await readiness(guild, { ...ctx, bots }).catch(err => {
      logger.warn(`[Takeover] readiness failed: ${err.message}`);
      return null;
    }),
  };
}

/**
 * Features of the general kind whose own settings show that they are set up in a server: the entries of the one
 * table (core/feature-setup.js) marked `plan`. The form, the list of what the owner said yes to and the overview
 * checklist read the same entries, so none of them can say "set up" where another says "not yet".
 * Features with a step of their own (STEP_FEATURE) are read there, not here.
 */
export { setUpWays };
export const SET_UP_FEATURES = PLAN_FEATURES;

/**
 * Standing commands the server can switch off itself, and where it switches them on again. Whether one is on is
 * read from the same table. Music is refused until its switch is on (utils/music_helpers.js); the economy and
 * the two flags run until somebody switches them off.
 */
const STANDING_WHERE = Object.freeze({
  music: 'on the Music page',
  economy: 'on the Economy page',
  giveaways: 'in the Feature catalog',
  polls: 'in the Feature catalog',
});
export const STANDING_SWITCHES = Object.freeze(Object.fromEntries(Object.keys(STANDING_WHERE).map((k) => [k, switchOf(k).table])));

/** A sentence saying a standing feature is switched off in this server, or null when it is on or cannot be read. */
export async function switchedOffHere(feature, guild) {
  const where = STANDING_WHERE[feature];
  if (!where) return null;
  const { on } = await readSetUp(feature, guild.id);
  return on === false ? `It is switched off in this server: switch it on ${where}.` : null;
}

/**
 * Where a generic step is set up, in words that point at something on the page: the link drawn under the step
 * ("Open <label> settings", dashboard/views/partials/manage/takeover.ejs), or the command when there is no page.
 */
export function setUpWhere(spec) {
  const command = spec.replacement?.startsWith('/') ? spec.replacement : null;
  // The name the menu shows for that page: its own title, or the label of the feature the page is drawn from.
  const title = spec.page ? (PAGES.find(p => p.page === spec.page)?.title ?? FEATURE_SPECS[spec.page]?.label ?? spec.label) : null;
  if (title) return `set it up on the "${title}" page${command ? `, or with ${command}` : ''}`;
  return command ? `set it up with ${command}` : `set it up: ${spec.replacement}`;
}
/** The same for a feature key, as a whole sentence part for the removal checks. Null for a key that is no feature. */
export const whereToSetUp = (feature) => (FEATURES[feature] ? `${FEATURES[feature].label}: ${setUpWhere(FEATURES[feature])}` : null);

/** Where a person finishes what the preview cannot: the bot's own card on the takeover page. */
export const BOT_CARD = 'on this page under "What we found", open this bot, press "I set these up myself" if it is offered, then "Remove this bot"';
/** The checks that are still open, as one line. */
export const openGates = (gates) => gates.map(g => `${g.label}: ${g.detail}`).join('; ');

/**
 * bot id -> { by, features } for each bot that has a confirmation by hand that still counts: the name of
 * whoever pressed "I set these up myself", and the jobs it was given for (empty for one from before the jobs
 * were kept). "Still counts" is the removal check's own rule (ackState): not one given before the bot left,
 * or before the member that is here now joined.
 */
export async function handConfirmed(guild) {
  const { ackState } = await import('./bot-retirement.js');
  const [rows] = await pool.execute(
    'SELECT bot_id, snapshot, retired_at FROM guild_retire_state WHERE guild_id = ? AND snapshot IS NOT NULL', [guild.id])
    // silent: unreadable means nobody is taken to have confirmed anything.
    .catch(() => [[]]);
  const out = new Map();
  for (const r of rows) {
    const ack = ackState(r, guild.members?.cache?.get(r.bot_id)?.joinedTimestamp ?? null).parityAck;
    if (!ack?.by) continue;
    out.set(r.bot_id, { by: guild.members?.cache?.get(ack.by)?.displayName ?? 'staff', features: Array.isArray(ack.features) ? ack.features : [] });
  }
  return out;
}

/**
 * Does a confirmation by hand stand for this job of this bot? Never for a job the removal check reads from the
 * plan (`machineChecked`): the step is that check's proof, and a person's word for another job is not it. And
 * only for the jobs the confirmation names, when it names any.
 */
export function confirmedByHand(confirmed, botId, feature, machineChecked) {
  const ack = confirmed.get(botId);
  if (!ack || machineChecked) return null;
  if (ack.features.length && !ack.features.includes(feature)) return null;
  return ack.by;
}

/** A sentence saying the feature is set up in this server (and where), or null when it is not or we cannot tell. */
export async function setUpHere(feature, guild) {
  if (!PLAN_FEATURES.includes(feature)) return null;
  // Unreadable reads as not set up here, so a person is asked: the stricter answer.
  const { on, channels } = await readSetUp(feature, guild.id);
  if (on !== true) return null;
  const names = [...new Set(channels.map(id => guild.channels?.cache?.get(id)?.name).filter(Boolean))].slice(0, 5);
  return `Set up here already${names.length ? `, in ${names.map(n => `#${n}`).join(', ')}` : ''}.`;
}

/**
 * The one honest status for a step. Order matters: done wins, then a real blocker, then the
 * intentional non-actionable states, and everything left is genuinely ready to apply now.
 */
export function statusOf(s) {
  if (s.done) return 'done';
  // Above every other reason, including `blocked`. Whether we COULD do it stops being interesting
  // the moment the owner has said not to, and a declined step that also happens to be blocked must
  // not read as "fix the blocker and go".
  if (s.declined) return 'declined';
  if (s.blocked) return 'blocked';       // a real problem: missing perms, unreadable state, gone roles
  if (s.sequenced) return 'sequenced';   // works, but do it after a named event (e.g. OwO removal)
  if (s.deliberate) return 'deliberate'; // ready, but posts to the guild — its own explicit action
  if (s.needsInput) return 'needs-input';// ready once the owner supplies something (a token)
  if (s.noop) return 'no-op';            // nothing to configure
  return 'ready';                        // one click away
}

const STATUS_LABELS = Object.freeze({
  done: 'done', ready: 'ready to apply', sequenced: 'after removal',
  deliberate: 'deliberate action', 'needs-input': 'needs your input', 'no-op': 'no setup needed',
  declined: 'declined on the form', blocked: 'blocked',
});

/** Roll the per-step statuses up into counts, so the UI can lead with an honest headline. */
function summarize(steps) {
  const counts = {};
  for (const s of steps) counts[s.status] = (counts[s.status] ?? 0) + 1;
  return { counts, labels: STATUS_LABELS };
}

// ── Applying ─────────────────────────────────────────────────────────────────

/**
 * Perform the given steps. Writes config rows and never posts, edits or deletes a message. The one
 * step that reaches into the guild itself is `platform_emoji`, which uploads emoji — additive, and
 * a hard prerequisite for the role panel, which cannot use emoji hosted anywhere else.
 * The server is saved as a backup before the first step that runs.
 * @param {string[]} only  step keys to run; anything else in the plan is skipped.
 */
export async function apply(guild, planned, only, { userId = null } = {}) {
  // apply() writes. plan() already refuses to OFFER a profile-backed step on an unstudied guild, but
  // apply() must not rely on that — it takes a `planned` object from the caller, and a stale or
  // hand-made one could still carry another server's data in here.
  const profile = await profileFor(guild.id);
  const PROFILE_STEPS = new Set(['streams', 'nightbot_commands', 'nightbot_autoresponses', 'platform_emoji']);
  const wanted = new Set(only ?? planned.actionable.map(s => s.key));
  const results = [];

  // Re-read the answers HERE rather than trusting the ones baked into `planned`. Same reasoning as
  // the profile guard below: `planned` arrives from the caller and could be stale — made before the
  // owner answered, or hand-built — and "the owner said no" is not a thing we are willing to lose to
  // a stale object. People also change their mind between planning and applying, and the later
  // answer is the real one.
  const decisions = await loadDecisions(guild.id);
  let saved = false;

  for (const step of planned.steps) {
    if (!wanted.has(step.key)) continue;

    const dec = decisions.forStep(step.key);
    if (dec.declined) {
      results.push({ ...step, outcome: `refused: declined on the form (${dec.key} = ${dec.value})` });
      logger.warn(`[Takeover] refused "${step.key}" on ${guild.name} — the form says ${dec.key}=${dec.value}`);
      continue;
    }

    const status = step.status ?? statusOf(step);
    if (status === 'done') { results.push({ ...step, outcome: 'already-done' }); continue; }
    // Only 'ready' steps are config-applies. Everything else is intentionally hand-driven:
    // 'deliberate' posts via postPanels(), 'sequenced' waits for OwO's removal, 'needs-input'
    // waits on the owner, 'no-op' needs nothing, 'blocked' is a real problem.
    if (status !== 'ready') { results.push({ ...step, outcome: status }); continue; }

    // Hard stop. These steps carry data recovered from ONE server's history — a streamer, a set of
    // custom commands, a set of emoji. Writing them into a guild we have no profile for is not a
    // degraded outcome, it is contamination: it would subscribe someone else's streamer here.
    // plan() already refuses to offer them, but `planned` arrives from the caller, so refuse again.
    if (PROFILE_STEPS.has(step.key) && !profile) {
      results.push({ ...step, outcome: 'refused: no recovered profile for this server' });
      logger.warn(`[Takeover] refused "${step.key}" on ${guild.name} — no profile; that data belongs to another guild`);
      continue;
    }

    if (!saved) { await backupBeforeTakeover(guild, userId); saved = true; }
    try {
      await runStep(guild, step);
      results.push({ ...step, outcome: 'applied' });
    } catch (err) {
      logger.error(`[Takeover] step ${step.key} failed: ${err.message}`);
      results.push({ ...step, outcome: 'failed', error: err.message });
    }
  }
  return results;
}

// Which enable step(s) stand up a feature's replacement, run the instant its incumbent is gone.
// Only features with a clean, tested runStep enable belong here — anything else is a manual
// follow-up we REPORT rather than pretend to flip, because a half-done irreversible takeover is
// worse than an honest "you still need to do X".
export const ENABLE_AFTER_REMOVAL = Object.freeze({
  counting: ['counting'],
  logging: ['logging'],
  streams: ['streams'],
  timezone: ['timezone'],
  catbot: ['catbot'],
  owo: ['owo'],
  birthday: ['birthday'],
  custom_commands: ['custom_commands', 'nightbot_commands', 'nightbot_autoresponses'],
  emoji: ['emoji_ready'],
  cannabis: ['cannabis_ready'],
  moderation: ['protection'],
  free_games: ['free_games'],
  throne: ['throne'],
  leveling: ['leveling'],
});

/** What the full run may run by itself: a step that is one click away, or one that only waits for the old bot to go. */
const RUNS_ITSELF = new Set(['ready', 'sequenced']);
/** The same, for the three replacements that post or plant something (role panels, the tree, Ko-fi). */
const RUNS_ITSELF_POSTING = new Set(['ready', 'sequenced', 'deliberate']);
const PLAN_SECTION = 'press "Preview plan" under "Apply feature parity" on this page to see it';

/**
 * What switching on a replacement will come to, read from the plan: { ok, run, why }.
 *
 * The removal check takes some plan steps as its proof (`proofKeys`), and it wants every one of them done. The
 * run can do the ones it may run by itself (`enableKeys`, in a state of `allowed`); anything else that is not
 * done stays not done, and the removal is then refused. So the answer is worked out here, once, from the same
 * plan, for the preview and for the run: the preview used to promise whatever had an enable step at all.
 */
export function enableOutlook(enableKeys, proofKeys, steps, allowed = RUNS_ITSELF) {
  const proof = steps.filter(s => proofKeys.includes(s.key));
  if (!proof.length) return { ok: false, run: [], why: `the plan has no step that shows the replacement is in place — ${PLAN_SECTION}` };
  const run = [];
  const open = [];
  for (const s of proof) {
    const status = s.status ?? statusOf(s);
    if (status === 'done') continue;
    if (enableKeys.includes(s.key) && allowed.has(status)) { run.push(s); continue; }
    const reason = s.declined || s.blocked || s.needsInput || s.deliberate || s.sequenced || s.noop || null;
    open.push(`${s.label ?? s.key} is not set up (${STATUS_LABELS[status] ?? status}${reason ? `: ${reason}` : ''})`);
  }
  if (open.length) return { ok: false, run: [], why: `${open.join('; ')} — ${PLAN_SECTION}` };
  return { ok: true, run, why: null };
}

/**
 * Will this bot be removed, and what is switched on first: { ok, why, enable }.
 *
 * One decision for the preview of the full run and for the run itself. Both hand over what the removal check
 * just said (`verdict`, from evaluate()) and the plan, and both do what this says.
 *
 * @param verdict    evaluate()'s answer for the bot, read now
 * @param spec       the bot's enable spec: { label, keys, allowed }
 * @param verifiable whether the bot's main job can be checked by machine at all
 * @param ownsData   true where the enable itself makes the "data" check true (we rebuild the role panels)
 */
export function removalDecision(verdict, { spec, steps, proofKeys, verifiable, ownsData = false, soakWaived = false }) {
  // Gone, kept, ours, or a webhook's name: not something to remove, and said with its own reason.
  if (verdict.state && verdict.state !== 'candidate') return { ok: false, why: verdict.note, enable: [] };
  const open = verdict.gates.filter(g => g.pass !== true);
  const waived = soakWaived ? ' (soak waived)' : '';
  // A job nothing can check by machine is checked by a person, on this bot's card. Once that is recorded
  // the gates are green and the bot goes like any other; until then the line says what is open and where.
  if (!verifiable) {
    if (open.length) return { ok: false, why: `${openGates(open)} — ${BOT_CARD}`, enable: [] };
    return { ok: true, why: `confirmed by hand — remove${waived}`, enable: [], byHand: true };
  }
  const parity = open.find(g => g.id === 'parity') ?? null;
  const byHand = !!parity?.byHand;
  // What our own enable would come to, asked before anything is said: a check we cannot close from here is
  // named with its reason, not hidden behind the ones that come after it.
  let outlook = parity && spec.label && !byHand ? enableOutlook(spec.keys, proofKeys, steps, spec.allowed) : null;
  // What the enable itself needs (a token from the form), asked here so the preview knows it too.
  const unmet = outlook?.ok && outlook.run.length ? spec.precondition?.() ?? null : null;
  if (unmet) outlook = { ok: false, run: [], why: unmet };
  // Checks our own enable is about to make true, so a red reading is not what stops the removal.
  const ours = (g) => (g.id === 'parity' && !!outlook?.ok) || (ownsData && g.id === 'data');
  const blockers = open.filter(g => !ours(g));
  if (blockers.length) {
    const said = blockers.filter(g => !(g.id === 'parity' && outlook));
    const why = [outlook && !outlook.ok ? outlook.why : null, said.length ? openGates(said) : null].filter(Boolean).join('; ');
    return { ok: false, why: `${why}${byHand ? ` — ${BOT_CARD}` : ''}`, enable: [] };
  }
  if (!parity) return { ok: true, why: `the replacement is in place — remove${waived}`, enable: [] };
  return { ok: true, why: `${spec.label}, then remove${waived}`, enable: outlook.run };
}

/**
 * Do what was decided for one bot, and only that: switch on the steps the decision lists, then remove.
 *
 * Nothing is switched on that the decision does not list. With the replacement already in place the list is
 * empty, and the run used to post the role panels again, or plant the tree again, all the same.
 *
 * @param decision  removalDecision()'s answer
 * @param spec      { run(steps), after?() }: `after` is what must be on record before the removal (the role
 *                  panels count as the old bot's data, once ours are up)
 * @param remove    async () => retire()'s answer
 * @param onRemoved async (done) => void, for what follows a removal (the post about the old tree)
 */
export async function carryOut(decision, spec, remove, onRemoved = null) {
  if (!decision.ok) return `SKIPPED (nothing enabled) — ${decision.why}`;
  let done = [];
  if (!decision.byHand) {
    try {
      if (decision.enable.length) done = await spec.run(decision.enable);
      await spec.after?.();
    } catch (err) { return `SKIPPED — could not enable replacement: ${err.message}`; }
  }
  const res = await remove();
  if (!res.ok) return decision.byHand ? `removal SKIPPED — ${res.error}` : `enabled ${done.join(', ') || '—'}; removal SKIPPED — ${res.error}`;
  if (onRemoved) await onRemoved(done);
  return `removed via ${res.method}${res.verdict?.soakWaived ? ', soak waived' : ''}`
    + (decision.byHand ? ' (confirmed by hand)' : done.length ? ` → ${done.join(', ')}` : '');
}

/**
 * Which present bots to remove, and in what order. Pure so it can be tested without a live client —
 * it holds the two guards that must never regress: our own bots are untouchable, and a keep-listed
 * bot (no replacement) comes out only where the owner explicitly chose to.
 *
 * @param present  detectBots() output: [{ id, name, feature, ... }]
 * @param ours     Set of bot ids we must never remove (our custom bots + the running bot)
 * @param exclude  Set of bot ids the caller vetoed after reading the dry run
 * @param decisions loadDecisions() result — supplies the explicit keep/remove answers
 */
export function selectRemovals(present, { ours, exclude = new Set(), decisions }) {
  const explicitRemove = (b) =>
    (b.id === '302050872383242240' && decisions?.value?.('disboard') === 'remove') ||  // DISBOARD listing
    (b.id === '964278831085125722' && decisions?.value?.('blerp') === 'move');          // Blerp → our soundboard

  return present
    .filter(b => !ours.has(b.id) && !exclude.has(b.id) && (b.feature || explicitRemove(b)))
    // Pingcord (streams) last; otherwise keep discovery order. A stable sort preserves the rest.
    .sort((a, b) => (a.feature === 'streams' ? 1 : 0) - (b.feature === 'streams' ? 1 : 0));
}

/**
 * The whole takeover, in one call.
 *
 * The owner asked to say "go" once instead of clicking five things, so this chains every phase in the
 * one order that is actually safe: stand our replacements up, then remove each incumbent and enable
 * its replacement the instant it is gone — never both running at once, which is what would double a
 * reply or a go-live ping. The stream bot is removed last, because its @everyone announcement is the
 * loudest thing in the server to break and its replacement — the live subscription — is the one we
 * most want to see working before anything else goes.
 *
 * dryRun is the default and it is load-bearing: it produces the exact ordered list of what WOULD
 * happen, touching nothing, so the list can be read back before anything irreversible runs. Nothing
 * here bypasses a safety gate — every removal still goes through retire()/evaluate() live, so a bot
 * we have not actually replaced is skipped and reported, not removed.
 *
 * Two hard guards: it will never remove one of our own custom bots (id in `custom_bots`) or our own bot
 * itself, and a keep-listed bot with no replacement is removed ONLY where the owner explicitly chose
 * to (DISBOARD, Blerp). `exclude` lets the caller veto specific bot ids after reading the dry run.
 */
export async function executeAll(guild, { scanId, userId, overrideSoak = false, dryRun = true, exclude = [] } = {}) {
  const { retire, evaluate, isAutoVerifiable, acknowledgeExtraction, parityStepsFor, memberNow } = await import('./bot-retirement.js');
  const decisions = await loadDecisions(guild.id);
  const planned = await plan(guild);
  const stepFor = (key) => planned.steps.find(s => s.key === key);
  const excludeSet = new Set(exclude);

  // Never, ever remove one of our own bots.
  const [ourRows] = await pool.execute('SELECT bot_id FROM custom_bots');
  const ours = new Set(ourRows.map(r => r.bot_id));
  if (guild.members.me?.id) ours.add(guild.members.me.id);

  const present = await detectBots(guild);
  const removable = selectRemovals(present, { ours, exclude: excludeSet, decisions });

  // How a feature's replacement is stood up. It runs BEFORE the removal, not after — retire()'s
  // parity gate checks the replacement is already configured, so enabling afterwards would guarantee
  // every removal is refused (which is exactly the bug that made a whole run come back "skipped").
  const enableSpec = (bot) => {
    const keys = ENABLE_AFTER_REMOVAL[bot.feature] ?? [];
    if (keys.length) return {
      // Named after the steps the plan really has: a key with no step is nothing that can be switched on.
      label: `enable ${[...new Set(keys.map(k => stepFor(k)?.label).filter(Boolean))].join(' + ') || FEATURES[bot.feature]?.label || bot.feature}`,
      keys, allowed: RUNS_ITSELF,
      // Only the steps removalDecision() chose: never one that is blocked, waits for an answer, was declined
      // on the form, or is done already. "Apply selected" refuses those, and so does this.
      run: async (chosen) => {
        const d = [];
        for (const st of chosen) { await runStep(guild, st); d.push(st.label ?? st.key); }
        return d;
      },
    };
    const own = parityStepsFor(bot.feature);
    if (bot.feature === 'reaction_roles') return {
      label: 'post the role panels', keys: own, allowed: RUNS_ITSELF_POSTING,
      // Only called with steps to run: panels that are up already are not posted a second time.
      run: async () => {
        const r = await postPanels(guild);
        return [`posted ${Array.isArray(r) ? r.filter(x => x.outcome === 'posted').length : ''} panel(s)`.trim()];
      },
      // Carl-bot is a data-holder: the gate wants its panels rebuilt before it goes. Ours are up (just posted,
      // or read as done by the removal check), so the acknowledgement is a true statement, not a rubber stamp.
      // silent: if this cannot be written the removal check still reads "data" as open, and refuses.
      after: async () => { await acknowledgeExtraction(guild.id, bot.id, userId).catch(() => {}); },
    };
    if (bot.feature === 'growtree') return {
      label: 'carry the tree over', keys: own, allowed: RUNS_ITSELF_POSTING,
      run: async () => {
        // Read the incumbent's LIVE tree rather than planting one server's tree into another. The
        // name and height were hardcoded here — a specific tree, at a specific height, watered by a
        // specific person — so every guild with Grow a Tree got a stranger's tree planted in it.
        // silent: a tree that cannot be read is said to be unreadable in the line below.
        const old = await readIncumbentTree(guild).catch(() => null);
        if (!old) return ['no readable tree to carry over — the first /tree plants a sapling'];
        const { plantTree } = await import('./growtree/manager.js');
        const p = await plantTree(guild.id, guild.ownerId, old.name, undefined,
          { height: old.size, lastWateredBy: old.lastWateredBy });
        if (!(p.ok || p.reason === 'exists')) throw new Error(`tree plant failed: ${p.reason}`);
        return [`planted ${old.name} @${old.size}ft`];
      },
    };
    if (bot.feature === 'kofi') return {
      label: 'connect Ko-fi', keys: own, allowed: RUNS_ITSELF,
      // Asked by removalDecision() when there is something to connect, so the preview and the run both know.
      precondition: () => (decisions.kofiToken ? null
        : 'the form has no Ko-fi token, and Ko-fi cannot be connected without one. Under "What the server wants", press "Get the link" and answer the Ko-fi question on the form'),
      run: async () => {
        if (!decisions.kofiToken) throw new Error('no Ko-fi token was given on the form');
        const { setup } = await import('./kofi-manager.js');
        await setup(guild.id, { verificationToken: decisions.kofiToken });
        return ['Ko-fi connected (map tiers with /creator kofi tier)'];
      },
    };
    return { label: '', keys: [], allowed: RUNS_ITSELF, run: async () => [] };
  };

  // Removal that is NOT a gated retire: a bot the owner explicitly chose to drop that has nothing to
  // replace and no data to lose (DISBOARD's listing). Blerp is deliberately NOT here — it must be
  // removed by hand AFTER the clips are saved, because a kick destroys the only copy anyone can reach.
  /** Why a direct removal cannot go ahead, or null. Asked by the preview and by the run. */
  const cannotRemove = async (botId) => {
    const { member, unknown } = await memberNow(guild, botId);
    if (unknown) return unknown;
    if (member && member.kickable === false) return 'our role cannot remove it: move our role above its highest role in Discord, under Server Settings, Roles';
    return null;
  };
  const directRemove = async (botId, why) => {
    const stop = await cannotRemove(botId);
    if (stop) return `SKIPPED — ${stop}`;
    const { member } = await memberNow(guild, botId);
    if (!member) return 'already gone';
    // silent: without the list of integrations the bot is removed as a member instead.
    const integrations = await guild.fetchIntegrations().catch(() => null);
    const hit = integrations?.find(i => i.application?.id === botId);
    // Integration delete is preferred (it also clears slash commands), but it can fail — DISBOARD's
    // returned "Missing Access". A failure there must fall through to a plain kick, not abort the
    // removal.
    if (hit) {
      try { await hit.delete(ascii(why)); return 'removed via integration'; }
      catch (err) { logger.warn(`[Takeover] integration delete failed for ${botId} (${err.message}) — kicking`); }
    }
    await member.kick(ascii(why)); return 'removed via kick';
  };

  const actions = [];

  // ── Phase A — additive prep, safe alongside the incumbents and a prerequisite for the panels ──
  const emojiStep = stepFor('platform_emoji');
  if (emojiStep && !emojiStep.done && emojiStep.status !== 'declined' && !emojiStep.blocked) {
    actions.push({ phase: 'prep', label: 'Upload platform emoji', detail: (emojiStep.missing || []).join(', ') || 'none missing',
      predict: async () => ({ ok: true, why: 'additive — always safe' }),
      run: async () => { await runStep(guild, emojiStep); return 'uploaded'; } });
  }

  // ── Phase B — each incumbent: enable its replacement, then remove it ──
  for (const bot of removable) {
    const isDisboard = bot.id === '302050872383242240';
    const isBlerp = bot.id === '964278831085125722';
    const verifiable = isAutoVerifiable(bot.feature);
    const spec = enableSpec(bot);

    // What the removal check says right now, and what follows from it. The preview and the run both come here,
    // so the preview cannot promise a removal that the run then refuses: the same inputs, the same answer.
    const decide = async () => {
      const verdict = await evaluate(guild, bot.id, scanId, { overrideSoak });
      const proofKeys = (verdict.inUse ?? [bot.feature]).flatMap(f => parityStepsFor(f));
      return removalDecision(verdict, {
        spec, steps: planned.steps, proofKeys, verifiable,
        ownsData: bot.feature === 'reaction_roles', soakWaived: overrideSoak,
      });
    };

    const predict = async () => {
      if (isBlerp) return { ok: false, why: 'left in place — save its clips first, then remove it yourself (a kick loses them)' };
      if (isDisboard) {
        const stop = await cannotRemove(bot.id);
        return stop ? { ok: false, why: stop } : { ok: true, why: 'the form says to drop the listing — direct removal (nothing to replace)' };
      }
      return decide();
    };

    actions.push({
      phase: 'retire', label: `Remove ${bot.name}`, botId: bot.id, predict,
      run: async () => {
        if (isBlerp) return 'LEFT IN PLACE — save its clips, then remove it yourself (a kick loses them)';
        if (isDisboard) return await directRemove(bot.id, 'Takeover: owner dropped the DISBOARD listing');

        // If a real check (evidence, hierarchy, data) is open, or the replacement cannot be switched on from
        // here, skip WITHOUT enabling — otherwise we would leave a replacement running next to a bot we could
        // not remove, doubling its output.
        return carryOut(await decide(), spec,
          () => retire(guild, bot.id, { scanId, userId, overrideSoak }),
          async (done) => {
            if (!(bot.feature === 'growtree' && decisions.value('tree') === 'fresh')) return;
            // silent: without the old tree's name the post says "the old tree".
            const old = await readIncumbentTree(guild).catch(() => null);
            try { await postForestFire(guild, null, { name: old?.name ?? 'the old tree' }); done.push('forest fire'); }
            catch (err) { done.push(`forest fire FAILED: ${err.message}`); }
          });
      },
    });
  }

  // Genuine follow-ups a one-shot cannot honestly do for you.
  const followUps = [];
  if (decisions.value('blerp') === 'move') followUps.push('Blerp: upload its clips to /soundboard, then remove Blerp (the hosted library does not transfer)');
  if (decisions.spareRoleNames.length) followUps.push(`Spare-role panel: create/confirm ${decisions.spareRoleNames.join(', ')} and post a picker`);

  const kept = present.filter(b => !removable.includes(b)).map(b => `${b.name}${excludeSet.has(b.id) ? ' (you excluded it)' : b.feature ? '' : ' (nothing to replace)'}`);

  // Execute, or predict. Both walk the same action list in the same order.
  if (!dryRun && actions.length) await backupBeforeTakeover(guild, userId);
  const results = [];
  for (const a of actions) {
    try {
      if (dryRun) {
        const p = await a.predict();
        results.push({ phase: a.phase, label: a.label, willRun: p.ok, outcome: p.ok ? `WILL RUN — ${p.why}` : `WILL SKIP — ${p.why}` });
      } else {
        const r = { phase: a.phase, label: a.label, outcome: await a.run() };
        // One field says whether it ran, for the count and for the page alike.
        r.willRun = /^(removed via|uploaded)/.test(r.outcome);
        results.push(r);
      }
    } catch (err) {
      logger.error(`[Takeover] executeAll "${a.label}" ${dryRun ? 'predict' : 'run'} failed: ${err.message}`, { stack: err.stack });
      results.push({ phase: a.phase, label: a.label, willRun: false, outcome: `${dryRun ? 'PREDICT' : 'RUN'} ERROR: ${err.message}` });
    }
  }

  const willRunCount = results.filter(r => r.willRun).length;
  return { dryRun, guild: guild.name, order: results, followUps, kept, removableCount: removable.length, willRunCount };
}

async function runStep(guild, step) {
  const g = guild.id;
  // Fetch once, up front. Several cases below (platform_emoji, nightbot_*, free_games, throne) read
  // recovered per-guild data from it; without this they threw `profile is not defined`.
  const profile = await profileFor(g);
  switch (step.key) {
    case 'counting': {
      // Re-read the channel RIGHT NOW rather than trusting the number the plan captured.
      //
      // This is the difference between correct and destructive. `step.lastNumber` was true the moment
      // the plan was previewed — but people keep counting, and there can be minutes or hours between
      // previewing a plan and applying it. Seed a stale number into a `delete`-mode channel and the
      // bot deletes every genuinely-correct post until the count crawls back up to where the members
      // already are. So we take the live value; the plan's number is only a fallback for when the
      // re-read fails (a transient fetch error must never seed 0 and wipe the channel).
      let seed = Number(step.lastNumber) || 0;
      // silent: without the channel the count starts from the number the plan read.
      const ch = await guild.channels.fetch(step.channelId).catch(() => null);
      if (ch?.isTextBased?.()) {
        // silent: without a fresh reading the count starts from the number the plan read.
        const live = await readCountingState(ch).catch(() => null);
        if (live && Number.isInteger(live.lastNumber)) {
          if (live.lastNumber !== seed) {
            logger.info(`[Takeover] counting re-read live: plan had ${seed}, channel is at ${live.lastNumber} — seeding live`);
          }
          seed = live.lastNumber;
        } else {
          logger.warn(`[Takeover] counting live re-read found no number — falling back to the plan's ${seed}`);
        }
      }

      // Seed at the number the old bot left off on. last_user_id stays NULL so whoever
      // posted last is not locked out of the next number.
      await pool.execute(
        `INSERT INTO counting_channels
           (guild_id, channel_id, current_count, highest_count, last_user_id, reset_count, is_active,
            fail_mode, react_on_valid, announce_milestones, delete_chatter)
         VALUES (?, ?, ?, ?, NULL, 0, TRUE, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           current_count = VALUES(current_count),
           highest_count = GREATEST(highest_count, VALUES(highest_count)),
           last_user_id = NULL,
           is_active = TRUE,
           fail_mode = VALUES(fail_mode),
           react_on_valid = VALUES(react_on_valid),
           announce_milestones = VALUES(announce_milestones),
           delete_chatter = VALUES(delete_chatter)`,
        [g, step.channelId, seed, seed, step.failMode,
          step.reactOnValid, step.announceMilestones, step.deleteChatter]);
      return;
    }
    case 'counting_disable':
      await pool.execute(
        'UPDATE counting_channels SET is_active = FALSE WHERE guild_id = ? AND channel_id = ?', [g, step.channelId]);
      return;

    case 'logging': {
      // Two tables, and both are required. `logging_config` is the master switch and the catch-all
      // channel; `log_event_config` is the per-event override the log manager consults first. Writing
      // only one of them fails silently — the logs simply do not appear, with nothing in any log to
      // say why. See feedback_three_log_destination_stores.
      if (!step.channelId && !step.routing?.length) throw new Error('no log channel to configure');

      // Log exactly what the incumbent logged, and nothing else.
      //
      // `enabled_events` is checked before any per-event routing, and NULL means "everything".
      // Leaving it null turned a faithful six-channel takeover into a firehose: events the old bot
      // never posted — slash-command usage, reaction adds — started appearing in whichever channel
      // was the catch-all. Reproducing a setup means reproducing what it did NOT do, too.
      const enabledEvents = [...new Set((step.routing ?? []).map(r => r.event))];

      await pool.execute(
        `INSERT INTO logging_config (guild_id, log_channel_id, enabled, enabled_events) VALUES (?, ?, 1, ?)
         ON DUPLICATE KEY UPDATE log_channel_id = VALUES(log_channel_id), enabled = 1,
                                 enabled_events = VALUES(enabled_events)`,
        [g, step.channelId ?? null, enabledEvents.length ? JSON.stringify(enabledEvents) : null]);

      // Re-point each event at the channel the incumbent used for it. Idempotent per (guild, event).
      for (const r of step.routing ?? []) {
        if (!guild.channels.cache.get(r.channelId)?.isTextBased?.()) continue;
        await pool.execute(
          `INSERT INTO log_event_config (guild_id, event_type, enabled, log_channel_id)
           VALUES (?, ?, 1, ?)
           ON DUPLICATE KEY UPDATE enabled = 1, log_channel_id = VALUES(log_channel_id)`,
          [g, r.event, r.channelId]);
      }
      return;
    }

    case 'timezone':
      await pool.execute(
        `INSERT INTO tz_guild_config (guild_id, enabled, auto_detect) VALUES (?, 1, 'react')
         ON DUPLICATE KEY UPDATE enabled = 1`, [g]);
      return;

    case 'catbot': {
      const { setupChannel, scheduleRespawn } = await import('./catbot/spawn-manager.js');
      await setupChannel(g, step.channelId);
      await scheduleRespawn(step.channelId);
      return;
    }

    case 'owo': {
      // The critters game (/owo); setEnabled also clears its config cache.
      const { setEnabled } = await import('./critters/config.js');
      await setEnabled(g, true);
      return;
    }

    case 'birthday':
      // The row already carries the incumbent's own wording, recovered from its posts — leave
      // message_template alone so re-running never overwrites it with a default.
      await pool.execute(
        `INSERT INTO birthday_config (guild_id, announcement_channel_id, birthday_role_id, enabled)
         VALUES (?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           announcement_channel_id = VALUES(announcement_channel_id),
           birthday_role_id        = VALUES(birthday_role_id),
           enabled                 = 1`,
        [g, step.channelId, step.roleId]);
      return;

    case 'platform_emoji': {
      // Pull each image straight from the CDN and re-host it here. Idempotent: an emoji whose name
      // already exists is left alone, so a partial run can simply be repeated.
      for (const { name, sourceId } of profile.platformEmoji) {
        if (guild.emojis.cache.some(e => e.name === name)) continue;

        const res = await fetch(`https://cdn.discordapp.com/emojis/${sourceId}.png`);
        if (!res.ok) throw new Error(`emoji ${name}: source image gone (HTTP ${res.status})`);
        const buf = Buffer.from(await res.arrayBuffer());

        await guild.emojis.create({
          name,
          attachment: buf,
          reason: ascii('Takeover: re-hosting platform emoji so the role panel can use them'),
        });
      }
      break;
    }

    case 'streams': {
      // Reuse the same path self-promo uses, so the streamer row and subscription are created
      // exactly as they would be by /socials — no bespoke insert that drifts from the real one.
      const { createStreamerAndSubscription, validatePlatformUser } = await import('./self-promo-handler.js');
      for (const s of step.streamers ?? []) {
        // Resolve the platform's real user id (Twitch's numeric id), not the handle — the live
        // checker keys on it. Fall back to the handle if the API is unreachable.
        const v = await validatePlatformUser(s.platform, s.username);
        const platformUserId = v?.platformUserId ?? s.username;
        const username = v?.canonicalUsername ?? s.username;
        await createStreamerAndSubscription(g, s.platform, platformUserId, username, null, s.channelId, null, { byStaff: true });
        if (s.pingRoleId) {
          await pool.execute(
            `UPDATE subscriptions sub
               JOIN streamers st ON st.streamer_id = sub.streamer_id
                SET sub.ping_role_id = ?
              WHERE sub.guild_id = ? AND st.platform = ? AND st.username = ?`,
            [s.pingRoleId, g, s.platform, username]);
        }
      }
      return;
    }

    case 'custom_commands':
      // Recreate exactly what we caught the old bot answering. The response is stored verbatim —
      // this is the only copy in existence, and "improving" somebody's command while migrating it
      // is how a server ends up with replies nobody wrote.
      for (const c of step.commands ?? []) {
        await pool.execute(
          `INSERT INTO custom_commands (guild_id, command_name, response, action_type)
           VALUES (?, ?, ?, 'reply')
           ON DUPLICATE KEY UPDATE response = VALUES(response)`,
          [g, c.name, c.response]);
      }
      return;

    case 'nightbot_commands':
      for (const c of profile.nightbotCommands) {
        await pool.execute(
          `INSERT INTO custom_commands (guild_id, command_name, response, action_type)
           VALUES (?, ?, ?, 'reply')
           ON DUPLICATE KEY UPDATE response = VALUES(response)`,
          [g, c.name, c.response]);
      }
      return;

    case 'nightbot_autoresponses':
      // `autoresponders` is the LIVE table — `auto_responses` exists but NOTHING reads it.
      // There is no unique key on (guild_id, trigger_text), so this is select-then-write.
      for (const a of profile.nightbotAutoresponses) {
        const [dupe] = await pool.execute(
          'SELECT id FROM autoresponders WHERE guild_id = ? AND trigger_text = ?', [g, a.pattern]);
        if (dupe.length) {
          await pool.execute(
            "UPDATE autoresponders SET response_text = ?, match_type = 'regex', case_sensitive = 0, enabled = 1 WHERE id = ?",
            [a.response, dupe[0].id]);
        } else {
          // 5s cooldown mirrors Nightbot's default, so a burst of "W"s cannot spam the channel.
          await pool.execute(
            `INSERT INTO autoresponders
               (guild_id, trigger_text, response_text, match_type, case_sensitive, enabled, cooldown_seconds, created_by)
             VALUES (?, ?, ?, 'regex', 0, 1, 5, ?)`,
            [g, a.pattern, a.response, step.createdBy ?? guild.ownerId]);
        }
      }
      return;

    case 'leveling':
      // Switch on XP tracking. Deliberately nothing else: level ROLES are a per-server design
      // decision (which role at which level) and inventing them would hand out roles nobody chose.
      await pool.execute(
        `INSERT INTO level_config (guild_id, enabled) VALUES (?, 1)
         ON DUPLICATE KEY UPDATE enabled = 1`, [g]);
      return;

    case 'emoji_ready':
      // Nothing to configure — a standing command (/emoji). The step exists only so the parity gate has
      // something to verify as done.
      return;

    case 'cannabis_ready':
      // Cannabis Community is off by default; replacing CannaFriend switches it on for this server (and asks the
      // main bot to add its slash commands).
      await enableOptInFeature(g, 'cannabis', 'takeover');
      return;

    case 'protection': {
      // Switch on the suite the owner asked for. Idempotent; anti-nuke is often already on.
      await (await import('./anti-nuke-settings.js')).enableAntiNuke(g, { where: 'Replace other bots' });
      await (await import('./raid-lockdown.js')).enableRaidDetection(g);
      await pool.execute(
        `INSERT INTO phishing_config (guild_id, enabled) VALUES (?, 1)
         ON DUPLICATE KEY UPDATE enabled = 1`, [g]);
      return;
    }

    case 'free_games': {
      if (!profile?.freeGamesChannel) throw new Error('no recovered free-games channel for this server');
      // Match what FreeStuff did: post free games + weekend + Prime, all stores, to the recovered
      // channel, pinging the Free Games role. Idempotent on (guild, channel).
      await pool.execute(
        `INSERT INTO free_games_subscriptions
           (guild_id, discord_channel_id, mention_role_id, notify_free, notify_weekend, notify_prime,
            filter_steam, filter_epic, filter_gog, filter_origin, filter_ubisoft,
            filter_itch, filter_prime, is_enabled)
         VALUES (?, ?, ?, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1)
         ON DUPLICATE KEY UPDATE mention_role_id = VALUES(mention_role_id), is_enabled = 1`,
        [g, profile.freeGamesChannel, profile.freeGamesRole ?? null]);
      return;
    }

    case 'throne': {
      if (!profile?.throneUsername) throw new Error('no recovered Throne username for this server');
      await pool.execute(
        `INSERT INTO throne_guild_config (guild_id, featured_username, set_by)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE featured_username = VALUES(featured_username), set_by = VALUES(set_by)`,
        [g, profile.throneUsername, guild.ownerId]);
      return;
    }

    default:
      // `have_<feature>` steps are standing commands: they are reported so the parity gate has
      // something to verify, and they are already `done`, so apply() never reaches here for one.
      if (step.key.startsWith('have_')) return;
      throw new Error(`step "${step.key}" has no apply action`);
  }
}

/**
 * True when the original panel's own text (description and fields) names every one of its roles —
 * by role mention, label or emoji. A rebuilt panel carrying that text must not grow a second list
 * ("Available Roles") the original never had.
 */
export function originalListsRoles(panel) {
  const text = [panel?.description, ...(panel?.fields ?? []).flatMap(f => [f?.name, f?.value])]
    .filter(Boolean).join('\n');
  if (!text || !panel?.roles?.length) return false;
  return panel.roles.every(([emoji, roleId, label]) =>
    (roleId && text.includes(`<@&${roleId}>`))
    || (emoji && text.includes(emoji))
    || (label && mentionsWord(text, label)));
}

/**
 * `label` appears in `text` as a whole word or phrase (case-insensitive): "He" matches "He/Him" and
 * "— he" but not "the"; "Europe" matches "Europe!" but not "Europeans". Letters, digits and _ of
 * any script count as word characters.
 */
export function mentionsWord(text, label) {
  const l = String(label ?? '').trim();
  if (!l) return false;
  const escaped = l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(String(text ?? ''));
}

/**
 * The embed a rebuilt panel is posted with, from the takeover profile's record of the original
 * message: its words, fields and colour, and (migration 515) its author, title link and footer,
 * under reaction_role_panels' column names so createReactionPanel stores them and every later
 * refresh keeps them. Pure, so the mapping is testable without Discord.
 */
export function rebuiltPanelEmbedData(panel) {
  const mode = panel.mode ?? 'multiple';
  // The original's own words first. The how-to-use line is appended, not substituted — losing a
  // server's rules to a template is the single most destructive thing this tool has ever done.
  const howTo = mode === 'unique'
    ? 'Pick one. Picking another swaps it; click the one you have to remove it.'
    : 'Pick as many as you like. Click again to remove.';
  const body = panel.description
    ? `${panel.description}\n\n*${howTo}*`
    : howTo;
  const extras = panel.embedExtras ?? {};
  const pick = (col) => (typeof extras[col] === 'string' && extras[col].trim() ? { [col]: extras[col] } : {});
  return {
    title: panel.name,
    description: body.slice(0, 4000),
    ...(panel.fields?.length ? { fields: panel.fields.slice(0, 25) } : {}),
    ...(panel.color ? { color: panel.color } : {}),
    ...pick('author_name'), ...pick('author_icon_url'), ...pick('title_url'),
    ...pick('footer_text'), ...pick('footer_icon_url'),
    ...(originalListsRoles(panel) ? { show_role_list: 0 } : {}),
  };
}

/**
 * Rebuild Carl-bot's self-assign panels as our own. This POSTS MESSAGES and then DELETES Carl-bot's
 * originals, which is why it is not a case in `apply()` and can never be swept up by an "apply
 * everything" click — it is its own deliberate action, and the only place the takeover writes to a
 * channel at all.
 *
 * The originals cannot simply be left in place. A Carl-bot panel is a REACTION panel: after Carl-bot
 * leaves, the message still renders every reaction, so members carry on clicking it and silently get
 * nothing. A dead panel that looks alive is worse than no panel. They come down only AFTER every
 * replacement is confirmed posted, and every one is archived to `takeover_archived_messages` first —
 * it is not our server, and deleting is irreversible.
 *
 * Buttons, not reactions: a reaction panel needs the member to have Add Reactions in the channel
 * and silently does nothing when they don't, and every emoji must be re-fetched on restart.
 *
 * Idempotent by panel name — a panel we already posted is skipped, so a partial run is repeatable.
 */
export async function postPanels(guild, { userId = null } = {}) {
  const profile = await profileFor(guild.id);
  if (!profile?.panels.length) {
    throw new Error('we have no recovered role panels for this server — scan it and add a profile first');
  }
  // Resolve custom emoji against a FRESHLY-FETCHED collection, never the process cache. The platform
  // panel references custom emoji we may have uploaded moments earlier in the same run, and a REST
  // upload does not populate this process's cache until a gateway event lands. Relying on the cache —
  // and swallowing a failed fetch with `.catch(() => {})` — is exactly what once made resolveEmoji
  // return null on panel 3 and abort the whole post at two, live, on the real guild. Fetching into a
  // local map and reading from THAT removes the dependency on cache freshness entirely.
  let emojiByName = null;
  try {
    const fetched = await guild.emojis.fetch();
    emojiByName = new Map(fetched.map(e => [e.name, e]));
  } catch {
    emojiByName = new Map(guild.emojis.cache.map(e => [e.name, e]));  // last resort — better than nothing
  }
  // Resolve a spec to a button-ready emoji, or '' if a custom emoji genuinely can't be found. Empty
  // means "post the button without an icon" — a labelled button still works; a missing panel does not.
  const resolveOrDrop = (spec) => {
    const m = /^:(\w+):$/.exec(spec);
    if (!m) return spec;                       // plain unicode, always fine
    const e = emojiByName.get(m[1]);
    return e ? `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>` : '';
  };

  // Each panel goes back to the channel it was found in. `selfAssignChannel` is only the fallback
  // for a panel we have no channel for — it is a summary of where MOST panels live, which is the
  // wrong answer for any server that separates its rules gate from its role picker.
  const channelFor = (pan) => guild.channels.cache.get(pan.channelId ?? profile.selfAssignChannel);
  const missing = profile.panels.filter(pan => !channelFor(pan)?.isTextBased?.());
  if (missing.length === profile.panels.length) {
    throw new Error('none of the channels these panels came from still exist');
  }
  await backupBeforeTakeover(guild, userId);

  const [existing] = await pool.execute(
    "SELECT panel_name FROM reaction_role_panels WHERE guild_id = ? AND message_id <> 'PENDING'",
    [guild.id]);
  const already = new Set(existing.map(r => r.panel_name));

  const results = [];
  // Titles we can safely retire an original for: one we posted just now, OR one already up from a
  // prior run. Never delete an original whose replacement failed this run.
  const replaced = new Set(already);
  const posted = new Map();   // panel name -> the channel we actually posted it into
  const manager = new ReactionRoleManager(guild.client);

  for (const panel of profile.panels) {
    if (already.has(panel.name)) { results.push({ panel: panel.name, outcome: 'already-done' }); continue; }

    // One panel's failure must never abort the batch. Post what we can; report what we can't. The old
    // Carl panels are only removed for the ones that actually went up (see `replaced`).
    try {
      const roles = [];
      const dropped = [];
      for (const [emojiSpec, roleId, label] of panel.roles) {
        const role = guild.roles.cache.get(roleId);
        if (!role) throw new Error(`role ${label} (${roleId}) no longer exists`);
        const emoji = resolveOrDrop(emojiSpec);
        if (emoji === '' && emojiSpec !== '') dropped.push(emojiSpec);
        roles.push({ roleId, label, name: role.name, emoji, style: 'secondary' });
      }

      const target = channelFor(panel);
      if (!target?.isTextBased?.()) {
        throw new Error(`the channel this panel came from (${panel.channelId ?? 'unknown'}) no longer exists`);
      }

      const mode = panel.mode ?? 'multiple';

      const made = await manager.createReactionPanel(
        guild.id, target.id, panel.name, mode, 'button', roles, rebuiltPanelEmbedData(panel));

      if (!made) throw new Error('panel creation failed');
      replaced.add(panel.name);
      posted.set(panel.name, target);
      // The takeover report is what the owner reads: say what the rebuilt panel could not keep.
      const notes = [
        ...(dropped.length ? [`emoji not found, posted plain: ${dropped.join(', ')}`] : []),
        ...(made.unsupported?.length ? [`not kept (database needs migration 515): ${made.unsupported.join(', ')}`] : []),
      ];
      results.push({ panel: panel.name, outcome: 'posted', channel: target.name, messageId: made.messageId,
        ...(notes.length ? { note: notes.join('; ') } : {}) });
    } catch (e) {
      results.push({ panel: panel.name, outcome: `failed: ${e.message}` });
    }
  }

  // Only pull an original down once its replacement is actually up — never leave a channel with
  // neither. A panel that failed above keeps its original in place.
  //
  // Swept PER CHANNEL, because the originals are wherever they were: sweeping one channel left every
  // panel in every other channel standing, which is why a server ended up with our new panels in one
  // place and the old ones still live in another.
  for (const [name, target] of posted) {
    // silent: an old panel that cannot be found is left where it is; nothing is reported as taken down.
    for (const old of await findOldPanels(target, profile.panels).catch(() => [])) {
      const title = (old.embeds[0]?.title ?? '').trim().toLowerCase();
      if (title !== name.trim().toLowerCase()) continue;
      await archiveMessage(guild.id, old);
      await old.delete(ascii('Takeover: replaced by our own self-assign panel'))
        .then(() => results.push({ panel: old.embeds[0]?.title ?? old.id, outcome: 'old-panel-removed',
          channel: target.name, messageId: old.id }))
        .catch(e => results.push({ panel: old.id, outcome: `old-panel-delete-failed: ${e.message}` }));
    }
  }
  return results;
}

/**
 * Carl-bot's own panels, still sitting in the channel.
 *
 * Identified by AUTHOR + STRUCTURE, never by a hardcoded message id: an id list would silently rot
 * if a panel were ever reposted, and worse, could point at whatever message inherited the position.
 * A Carl-bot panel is an embed with a title we recognise and reactions but no buttons — which is
 * exactly what makes it dangerous to leave behind. The reactions still render after Carl-bot is
 * gone, so members keep clicking a dead panel and silently get nothing.
 *
 * Human messages in the channel are never candidates: `author.bot` gates that.
 */
async function findOldPanels(channel, panels) {
  const CARLBOT = '235148962103951360';
  const titles = new Set(panels.map(p => p.name.toLowerCase()));
  const msgs = await channel.messages.fetch({ limit: 100 });
  return [...msgs.values()].filter(m =>
    m.author?.bot
    && m.author.id === CARLBOT
    && m.reactions.cache.size > 0
    && !m.components?.length
    && titles.has((m.embeds[0]?.title ?? '').trim().toLowerCase()));
}

/**
 * Post the "Link your Twitch" button.
 *
 * Linking the BROADCASTER's Twitch tells us who their VIPs and moderators are. It does not tell us
 * which Discord account belongs to each of them — only they can say that. Without this, the owner
 * would connect their account, watch nothing happen, and reasonably conclude the whole thing was
 * broken.
 *
 * The member flow at /link/twitch already exists and works (623 links across 65 guilds). What was
 * missing was any way to REACH it: nothing in Discord has ever pointed at that page.
 *
 * A Link-style button needs no interaction handler and no customId — Discord opens the URL itself,
 * so this keeps working even if the bot is offline. Like postPanels(), this WRITES A MESSAGE to the
 * guild, so it is never part of apply() and must be asked for by name.
 */
export async function postTwitchLinkPanel(guild, channelId) {
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import('discord.js');

  const channel = guild.channels.cache.get(channelId);
  if (!channel?.isTextBased?.()) throw new Error('that channel does not exist, or is not a text channel');

  const miss = missingPerms(channel, guild, ['ViewChannel', 'SendMessages', 'EmbedLinks']);
  if (miss.length) throw new Error(`missing ${miss.join(', ')} in #${channel.name}`);

  const base = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');

  const embed = new EmbedBuilder()
    .setTitle('Link your Twitch')
    .setColor(0x9146FF)
    .setDescription(
      'If you are a **VIP** or a **moderator** on the stream, link your Twitch here and you will get '
      + 'the matching role in this server automatically.\n\n'
      + 'It takes about fifteen minutes to show up. You can unlink at any time, and we never get your '
      + 'password — Twitch handles the login.');

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Link my Twitch')
      .setEmoji('🟣')
      .setStyle(ButtonStyle.Link)
      .setURL(`${base}/link/twitch`));

  const msg = await channel.send({ embeds: [embed], components: [row] });
  // silent: logged below; the post itself is up.
  await msg.pin(ascii('Takeover: members need to be able to find this')).catch(() => {
    // Pinning is a nicety. A full pin list, or no Pin Messages, must not fail the whole post.
    logger.warn(`[Takeover] posted the Twitch link panel in #${channel.name} but could not pin it`);
  });

  logger.info(`[Takeover] posted the Twitch link panel in #${channel.name} (${guild.name})`);
  return { channelId: channel.id, channelName: channel.name, messageId: msg.id };
}

/**
 * The Fire. A ONE-OFF, not a command.
 *
 * A server giving up a fully-grown tree to start again on ours deserves better than silence. "The old
 * bot left and your tree is gone" is a shrug — a thing that happened TO the server, with nobody to
 * blame and nothing to say about it. A tree that *died*, on the other hand, is an event. The sapling
 * that follows it means something, and the height it reached is not deleted, it is mourned.
 *
 * Deliberately NOT a `/arcade tree burn` subcommand. A server does not need a permanent, discoverable button
 * that destroys its own tree — that is a footgun sitting in the command list forever, for one night's
 * use. It lives here, with the other takeover actions that write to a guild: asked for by name, run
 * once, gone.
 *
 * What survives the fire is chosen: levels, XP, sticker books and coins are all kept, because they
 * are the PLAYERS' and burning them is just a punishment for having played. What burns is the tree —
 * the shared thing — and the gardener board that ranked people on it, which would otherwise be a
 * leaderboard for a tree that no longer exists.
 */
export async function postForestFire(guild, channelId, { name = null } = {}) {
  const { EmbedBuilder } = await import('discord.js');
  const { burnDown } = await import('./growtree/manager.js');
  const { buildTreeMessage } = await import('./growtree/display.js');

  const channel = guild.channels.cache.get(channelId)
    ?? guild.channels.cache.find(c => c.isTextBased?.() && nameMatches(c, /grow-a-tree|tree/));
  if (!channel?.isTextBased?.()) throw new Error('no tree channel — pass one explicitly');

  const miss = missingPerms(channel, guild, ['ViewChannel', 'SendMessages', 'EmbedLinks']);
  if (miss.length) throw new Error(`missing ${miss.join(', ')} in #${channel.name}`);

  const res = await burnDown(guild.id, { name, plantedBy: guild.ownerId });
  if (!res.ok) throw new Error('there is no tree here to burn — plant ours first with /tree plant');

  const { name: lost, height } = res.lost;

  await channel.send({
    embeds: [new EmbedBuilder()
      .setColor(themeColor(guild?.id, 'danger'))
      .setTitle('🔥 The Fire')
      .setDescription(
        'It started somewhere past the treeline, and by the time anyone smelled the smoke it had '
        + 'already crossed the clearing.\n\n'
        + `**${lost}** stood **${height}ft**. Years of somebody remembering to come back and water it — `
        + 'one turn each, nobody twice in a row. It did not come down quickly. Trees that size never do.\n\n'
        + 'By morning there was nothing left but the shape of it in the ash.')],
  });

  await channel.send({
    embeds: [new EmbedBuilder()
      .setColor(0x3E8E41)
      .setTitle('🌱 …and then, a green shoot')
      .setDescription(
        'Something came up through the ash. Three feet of it, if you are generous.\n\n'
        + `**${res.tree.name}** starts again from nothing — and so does everyone. This is a brand-new tree `
        + 'on a brand-new system. From here on, every time you water it you earn **XP**, climb **levels**, '
        + 'fill a **sticker book** and bank **coins** — and those are yours to keep, fire or no fire.\n\n'
        + 'Water it. 💧')],
  });

  const sapling = await channel.send(await buildTreeMessage(res.tree, guild));
  // silent: a pin is a nicety; the tree is posted.
  await sapling.pin(ascii('Takeover: the new tree')).catch(() => {});

  logger.info(`[Takeover] burned "${lost}" (${height}ft) in ${guild.name}; planted "${res.tree.name}"`);
  return { lost: { name: lost, height }, planted: res.tree.name, channel: channel.name, messageId: sapling.id };
}

/**
 * The incumbent Grow a Tree bot's CURRENT tree, read straight out of its own message.
 *
 * It posts exactly one message per guild and edits that message in place for the tree's whole life,
 * so what is rendered there is not a stale log line — it is the live tree. That means the height,
 * the tree's name and whoever watered it last are all recoverable, and "everyone loses the tree" is
 * a choice rather than a technical limit.
 *
 * Returns null if there is no tree to read; the caller must not invent one.
 */
async function readIncumbentTree(guild) {
  const channel = guild.channels.cache.find(c => c.isTextBased?.() && nameMatches(c, /grow-a-tree|tree/));
  if (!channel) return null;

  // silent: no readable tree is said as such by the caller.
  const msgs = await channel.messages.fetch({ limit: 20 }).catch(() => null);
  if (!msgs) return null;

  for (const m of msgs.values()) {
    if (!m.author?.bot) continue;
    const text = [m.content, ...m.embeds.flatMap(e => [e.title, e.description])].filter(Boolean).join(' ');
    // "Oak | **Your tree is 193ft tall.** Last watered by: <@100000000000000001>"
    const height = text.match(/tree is\s+\*{0,2}([\d,]+)\s*(ft|feet|cm|m)\b/i);
    if (!height) continue;

    return {
      name: (text.match(/^\s*([^|*\n]{1,36}?)\s*\|/) ?? [])[1]?.trim() || guild.name,
      size: Number(height[1].replace(/,/g, '')),
      unit: height[2].toLowerCase(),
      lastWateredBy: (text.match(/watered by:?\s*<@!?(\d+)>/i) ?? [])[1] ?? null,
      channelName: channel.name,
      messageId: m.id,
    };
  }
  return null;
}

/** Keep a copy of anything we delete from a guild. Deleting is irreversible; this is the receipt. */
async function archiveMessage(guildId, msg) {
  await pool.execute(
    `INSERT INTO takeover_archived_messages
       (guild_id, channel_id, message_id, author_id, author_name, content, embeds, reactions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE archived_at = CURRENT_TIMESTAMP`,
    [guildId, msg.channelId, msg.id, msg.author?.id ?? null, msg.author?.username ?? null,
      msg.content ?? '', JSON.stringify(msg.embeds ?? []),
      JSON.stringify([...msg.reactions.cache.values()].map(r => ({
        emoji: r.emoji.id ? `${r.emoji.name}:${r.emoji.id}` : r.emoji.name, count: r.count })))]);
}
