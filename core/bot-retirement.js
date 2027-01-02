/*
 * Bot retirement — the gate between "we think we replaced it" and "it is gone".
 *
 * Removing a bot is irreversible in the way that matters: re-inviting it does not bring back the
 * levels, economy balances or panels it stored on its own servers. So every gate is re-evaluated
 * from live state at the moment of removal. Nothing here trusts a flag the dashboard sent, or a
 * verdict computed minutes ago.
 *
 * The gate that actually earns its keep is `evidence`: every distinct message shape the bot has
 * ever posted must be attributed to a feature we provably reproduce. A bot quietly answering
 * `!pp` in one forgotten channel fails that gate, and should.
 */
import { PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { plan, resolveBotMeta, featuresOf, setUpHere, whereToSetUp } from './takeover-manager.js';
import { getTemplates, unattributedCount } from './guild-analyzer.js';
import { classifyTemplate, asList } from './takeover-classifier.js';
import { ALL_FEATURE_KEYS, FEATURES } from './takeover-bots.js';
import { backupBeforeTakeover } from '../utils/backup-utils.js';
import { isHiddenChannel } from './hidden-channels.js';

/** Hours our replacement must have been live before the incumbent may be removed. */
export const DEFAULT_SOAK_HOURS = 24;

/**
 * Bots holding data that dies with them. Removal is blocked until an admin confirms the export
 * happened, because no gate can detect a migration that was never run.
 */
export const DATA_HOLDERS = Object.freeze({
    '159985870458322944': { name: 'MEE6', what: 'levels and XP', how: 'bring them over on the Leveling page first, under "Levels from another bot"' },
    '235148962103951360': { name: 'Carl-bot', what: 'reaction-role panels and tags', how: 'panels must be rebuilt by us first' },
    '172002275412279296': { name: 'Tatsu', what: 'levels and currency', how: 'no export API — accept the loss explicitly' },
    '437808476106784770': { name: 'Arcane', what: 'levels and XP', how: 'no export API — members keep their level ROLE, but the XP totals are gone. Accept the loss explicitly.' },
    '292953664492929025': { name: 'UnbelievaBoat', what: 'per-server balances', how: 'export the balance leaderboard from the UnbelievaBoat dashboard first — it is the only copy' },
    '204255221017214977': { name: 'YAGPDB.xyz', what: 'custom command scripts', how: 'copy the command sources out of the YAGPDB control panel — they are not readable from Discord' },
});

/*
 * Deciding what a message shape was FOR now lives in core/takeover-classifier.js.
 *
 * It used to be a flat list of regexes here, one array per feature, matched against the bot's
 * primary feature only. On an ordinary server that left 382 shapes for a human to tick — 179 of them
 * the same stream announcement, 247 of them the same voice-join log. The classifier scores instead
 * of matching, considers every job the bot does, recognises the things that are not a feature at all
 * (a vendor's changelog, Discord's admin broadcasts), and reports its reasoning. Same server, same
 * scan: 2 left for a human.
 */

/**
 * Attribute what we safely can; return how many remain for a human.
 *
 * `name` matters: a webhook persona is keyed `wh:<name>`, so without it a webhook can never be
 * matched to the bot that owns it. Callers that have the scanned name should pass it.
 */
export async function autoAttribute(scanId, botId, name = null, selfId = null, guild = null) {
    const meta = resolveBotMeta(botId, name, selfId);
    const candidates = featuresOf(meta);

    // Channel names only exist if we were handed a live guild. Without one the classifier simply
    // loses a tiebreaker — it never depends on them, so this degrades rather than breaks.
    const channelNames = (t) => guild
        ? asList(t.channels).map(id => guild.channels?.cache?.get(id)).filter(c => c && !isHiddenChannel(c)).map(c => c.name)
        : [];

    const templates = await getTemplates(scanId, botId);
    let matched = 0;

    for (const t of templates) {
        if (t.attributed) continue;
        if (t.template_hash === 'TRUNCATED000000') continue; // never auto-clear a truncation marker

        // Read the message AND its context: which command produced it, and where it was posted.
        // The command is the strongest evidence in the dataset — somebody typed `/leaderboard` and
        // this came back — and ignoring it was why replies whose text says nothing recognisable
        // ("He won't kill but he will hospitalize you for life") were being sent to a human.
        //
        // `unsure` is still a real answer and it still goes to a person. A confident wrong verdict
        // here is the one failure mode that could get a bot retired on evidence nobody explained.
        const v = classifyTemplate(t.sample, candidates, {
            triggers: asList(t.triggers),
            channelNames: channelNames(t),
        });
        if (v.confidence === 'unsure' || !v.feature) continue;

        // A shape that is not one of our features is still EXPLAINED. A vendor's changelog, Discord's
        // own admin broadcast, a posted meme — none of them are behaviour this server configured, and
        // counting them as unexplained is what made a finished takeover look unfinished. The row
        // records which kind, prefixed, so nothing later mistakes it for a feature we replaced.
        const label = v.kind === 'feature' ? v.feature : `n/a:${v.feature}`;

        await pool.execute(
            `UPDATE guild_scan_templates SET attributed = 1, attributed_to = ?, attributed_by = 'auto'
             WHERE id = ?`, [label.slice(0, 64), t.id]);
        matched++;
    }
    return { matched, remaining: await unattributedCount(scanId, botId) };
}

// ── Gates ────────────────────────────────────────────────────────────────────

/**
 * Steps in a takeover plan that must be `done` before a given feature counts as replaced.
 *
 * A feature is auto-verifiable exactly when it appears here with a non-empty list: the gate can prove
 * we replaced it by checking those plan steps are done. A feature that is absent, or present with an
 * empty list, has NO machine check — the gate refuses it and a human must confirm parity by hand.
 * That distinction is deliberate and load-bearing: it is the line between "a bot the tool can retire
 * on its own" and "a bot only a person should sign off on".
 *
 * The four added below (reaction_roles, custom_commands, birthday, streams) each have a step whose
 * `done` genuinely IS the proof — the panels are posted, the commands exist, the birthday config is
 * live, the subscription is created. Leaving them out did not make anything safer; it only forced a
 * manual click for a thing we could already verify.
 */
const PARITY_STEPS = {
    counting: ['counting'],
    logging: ['logging'],
    timezone: ['timezone'],
    catbot: ['catbot'],
    growtree: ['growtree'],
    owo: ['owo'],
    kofi: ['kofi'],
    reaction_roles: ['carlbot_panels'],                         // our button panels are posted
    // Three keys, because a custom-command system can be recovered by either route: the generic
    // one (whatever the scan caught any bot answering) or the two profile-backed ones.
    custom_commands: ['custom_commands', 'nightbot_commands', 'nightbot_autoresponses'],
    birthday: ['birthday'],
    streams: ['streams'],   // the subscription exists; the dry run + owner confirm ARE the by-hand review
    // The last four, so a takeover can be fully hands-off. Each has a real, checkable replacement:
    emoji: ['emoji_ready'],       // /emoji is a standing command — nothing to configure, so always ready
    cannabis: ['cannabis_ready'], // /puff /pass /cheers /join /smokecircle /endcircle /dailyjoint — the Cannabis switch is on for this server
    moderation: ['protection'],   // our anti-nuke/raid/spam/phishing suite is switched on
    free_games: ['free_games'],   // a free-games subscription posts to the same channel FreeStuff used
    throne: ['throne'],           // the guild's Throne wishlist owner is configured
    leveling: ['leveling'],       // XP tracking is switched on; level ROLES stay a human decision
    // Read from their own tables by the plan (setUpHere): switched on, with a channel where one is needed.
    qotd: ['setup_qotd'],
    starboard: ['setup_starboard'],
    suggestions: ['setup_suggestions'],
    // Only these three. The plan reads many more features from their own tables (SET_UP in
    // core/takeover-manager.js), and the gate says so in its text, but removing a bot for any of those stays
    // a person's confirmation.
};

/** Does the retirement gate have a machine check for this feature, or does it need a human? */
/** The plan steps the removal check takes as proof for a feature, or none. */
export const parityStepsFor = (feature) => PARITY_STEPS[feature] ?? [];

export function isAutoVerifiable(feature) {
    return Array.isArray(PARITY_STEPS[feature]) && PARITY_STEPS[feature].length > 0;
}

const gate = (id, label, pass, detail) => ({ id, label, pass, detail });

/**
 * The scan a removal may be judged on: the server's newest one, and only when it ran to its end. The
 * bot's card, the preview of the full run and the run itself all ask here, so they cannot disagree about it.
 * A scan that is still running, was cancelled or failed has read only part of the history: "every message
 * is accounted for" would be said about the part it happened to reach.
 */
export const usableScanId = (scan) => (scan?.status === 'complete' ? scan.id : null);

/**
 * The typed server name, compared the same way wherever it is asked for. A real barrier, and a forgiving one:
 * plenty of server names carry a curly apostrophe, and a phone types the other kind.
 */
const typedName = (v) => String(v ?? '').replace(/[\u2018\u2019\u201B]/g, "'").replace(/[\u201C\u201D]/g, '"').trim();
export const sameName = (typed, name) => typedName(name) !== '' && typedName(typed) === typedName(name);

/** Discord's own "there is no such member here" answers. Anything else is a failed question, not an answer. */
const GONE_CODES = new Set([10007, 10013]);

/**
 * Is this bot a member right now: { member, gone, unknown }. `unknown` is a sentence for the page when
 * Discord could not be asked. A failed request used to read as "already gone".
 */
export async function memberNow(guild, botId) {
    // A webhook has no id of its own in a scan: it is kept as "wh:" and its name, and is never a member.
    if (!/^\d+$/.test(String(botId))) return { member: null, gone: true, unknown: null, webhook: true };
    try {
        const member = await guild.members.fetch(botId);
        return { member: member ?? null, gone: !member, unknown: null };
    } catch (err) {
        if (GONE_CODES.has(err?.code)) return { member: null, gone: true, unknown: null };
        return { member: null, gone: false, unknown: `could not ask Discord whether it is still here (${String(err?.message ?? err).slice(0, 80)}). Open this bot again in a minute.` };
    }
}

/** The phrase that waives the 24 hours, typed by a person. One phrase, asked for wherever the wait can be waived. */
export const SOAK_PHRASE = 'SKIP SOAK';
export const soakWaiverTyped = (v) => String(v ?? '').trim() === SOAK_PHRASE;

const timeOf = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };

/**
 * What is on record for one bot and still counts: { parityAck, extractionAck, since }.
 *
 * A bot that left and is back is a new guest: what was confirmed for the one that left was about its set-up
 * then, and the hours it had run are not this one's. "Left" is read three ways, and the newest wins: we
 * removed it (`retired_at`), we saw it gone (`left_at` in the snapshot, written by noteGone), or it joined
 * after the record was made (`joinedAt`: a bot kicked by hand and invited again, which nobody saw leave).
 *
 * @param row       the bot's row of guild_retire_state ({ snapshot, retired_at }), or nothing
 * @param joinedAt  when the member that is here now joined, in ms, or null when it is not known
 */
export function ackState(row, joinedAt = null) {
    const snap = readSnapshot(row?.snapshot) ?? {};
    const since = Math.max(timeOf(row?.retired_at) ?? 0, timeOf(snap.left_at) ?? 0, Number(joinedAt) || 0) || null;
    const live = (ack) => (ack && !(since && !((timeOf(ack.at) ?? 0) > since)) ? ack : null);
    return { parityAck: live(snap.parity_ack), extractionAck: live(snap.extraction_ack), since };
}

/** One bot's row of guild_retire_state, read once. */
async function retireState(guildId, botId, joinedAt = null) {
    const [[row]] = await pool.execute(
        'SELECT snapshot, retired_at FROM guild_retire_state WHERE guild_id = ? AND bot_id = ?', [guildId, botId]);
    return ackState(row, joinedAt);
}

/**
 * Discord says this bot is not a member any more. The hours its replacement had run stop counting, and the time
 * is kept so that what was confirmed before it does not count for a bot that comes back. Only a row that
 * exists is touched: with nothing on record there is nothing to forget. Call it on Discord's own "unknown
 * member", never on a failed request.
 */
export async function noteGone(guildId, botId) {
    const left = JSON.stringify({ left_at: new Date().toISOString() });
    try {
        await pool.execute(
            `UPDATE guild_retire_state
                SET parity_ready_at = NULL, snapshot = JSON_MERGE_PATCH(COALESCE(snapshot, JSON_OBJECT()), ?)
              WHERE guild_id = ? AND bot_id = ?`, [left, guildId, botId]);
    } catch (err) {
        logger.warn(`[Retire] could not record that ${botId} left ${guildId}: ${err.message}`);
    }
}

/** Is this one of the bots we run for a server (a row of custom_bots)? Never a bot to remove, whatever it is called. */
async function isOurBot(botId) {
    const [rows] = await pool.execute('SELECT bot_id FROM custom_bots WHERE bot_id = ? LIMIT 1', [botId]);
    return rows.some(r => String(r.bot_id) === String(botId));
}

/**
 * Is this bot something to remove at all: { state, note, meta, member, presenceUnknown, webhook, scannedName }.
 *
 * `state` is 'candidate', or why not: 'kept' (our own bots, Discord's own notices, a bot nothing of ours
 * replaces), 'webhook' (the name a webhook posts under) or 'gone' (it has left, by Discord's word: a failed
 * request is `presenceUnknown` and stays a candidate). One rule, read by the card, the full run, the preview
 * and the plan's count of unexplained messages, so they cannot name different bots.
 */
export async function standingOf(guild, botId, scanId, knownName = null) {
    const { member, unknown: presenceUnknown, webhook } = await memberNow(guild, botId);
    // Resolve, do not index, and resolve by NAME too: many catalog entries carry no id. The name the
    // scan saw comes first, because that is what the audit above the gates went by.
    const selfId = guild.members.me?.id ?? null;
    const scannedName = knownName ?? (scanId ? await nameInScan(scanId, botId) : null);
    const meta = resolveBotMeta(botId, scannedName, selfId)
        ?? resolveBotMeta(botId, member?.user?.username ?? null, selfId);
    const is = (state, note = null) => ({ state, note, meta, member, presenceUnknown, webhook: !!webhook, scannedName });

    if (meta?.coverage === 'self' || meta?.coverage === 'system') return is('kept', meta.why);
    // Ours by id as well as by name: a server's own copy of this bot can be called anything. Read here, so the
    // card, the full run and the removal of one bot all refuse it, and not only the page.
    if (!webhook && await isOurBot(botId)) return is('kept', 'one of our own bots');
    if (webhook) return is('webhook', 'This is the name a webhook posts under, not a member. There is nothing to remove here: a webhook is deleted in Discord, under Server Settings, Integrations.');
    if (!member && !presenceUnknown) return is('gone', 'It has left the server. There is nothing to remove.');
    if (meta && meta.coverage === 'none') return is('kept', `Kept: ${meta.why ?? 'nothing of ours does its job'}`);
    return is('candidate');
}

/**
 * Evaluate every gate for one bot. Pure inspection — safe to call from a GET.
 * `pass: null` means "cannot determine", which is treated as a failure by `retire()`.
 */
export async function evaluate(guild, botId, scanId, { soakHours = DEFAULT_SOAK_HOURS, overrideSoak = false } = {}) {
    const { state: standing, note, meta, member, presenceUnknown, webhook, scannedName } = await standingOf(guild, botId, scanId);
    const gates = [];

    // Not everything the scan lists is something to remove. Our own bots, Discord's own notices, a webhook's
    // name, a bot we keep because nothing of ours does its job, and a bot that has already left get no checks at
    // all: one state with its reason, the same on the card, in the plan and in the preview. They used to be
    // drawn as five failed checks and a "Blocked" button.
    if (standing !== 'candidate') {
        // Gone by Discord's word. Its clock stops and the time is kept (see noteGone), so a bot that is invited
        // again starts from nothing.
        if (standing === 'gone') await noteGone(guild.id, botId);
        return {
            botId, name: meta?.name ?? member?.user?.username ?? scannedName ?? botId, state: standing, note,
            feature: null, features: [], inUse: [], unverifiable: [], gates: [], ready: false, blockers: [], soakWaived: false,
        };
    }

    // Every job this bot does HERE.
    //
    // The gate has to clear all of them — retiring a bot that runs logging AND the welcome message on
    // the strength of logging alone takes the other out with it, silently, on a live server. But it
    // must only count jobs the bot is ACTUALLY DOING in this server. Requiring parity for a starboard
    // this server has never had made every all-rounder permanently un-retirable: Dyno lists eight
    // features, four of them need a human to choose a channel, and none of those four had ever posted
    // a single message here.
    //
    // A bot outside the catalog has only its messages to go by, so what a PERSON read them as counts.
    const capable = meta ? featuresOf(meta) : scanId ? await featuresNamedByStaff(scanId, botId) : [];
    const seen = meta && scanId ? await observedFeatures(scanId, botId, meta) : null;
    const features = seen?.size ? capable.filter(f => seen.has(f)) : capable;
    const unused = capable.filter(f => !features.includes(f));

    // 1. Do we even claim to replace it?
    gates.push(gate('known', 'We have a replacement feature',
        features.length > 0,
        meta ? (features.length
            ? `replaces our "${features.join('", "')}"`
              + (unused.length ? ` (it can also do ${unused.join(', ')}, but never has here)` : '')
            : `unreplaceable — ${meta.why}`)
            : features.length ? `not in our catalog; its messages were read as "${features.join('", "')}"`
                : 'unrecognised bot — say above what its messages are for before removing anything'));

    // 2. Still here?
    gates.push(gate('present', 'Bot is still in the server', member ? true : presenceUnknown ? null : false,
        member ? member.user.tag
            : presenceUnknown ?? (webhook ? 'this is a webhook name, not a member: nothing to remove here' : 'already gone')));

    // What was confirmed for this bot by a person. Read where it can be read; a table that cannot be read
    // confirms nothing, which is the safe way round for a removal.
    // silent: unreadable state means "not confirmed", and the gate then asks for the confirmation.
    const state = await retireState(guild.id, botId, member?.joinedTimestamp ?? null).catch(() => ({ parityAck: null, extractionAck: null, since: null }));
    let unverifiableHere = [];

    // 3. Parity: re-read live config, do not trust that `apply()` ran.
    if (features.length) {
        const quoted = (list) => list.map(f => `"${f}"`).join(', ');
        const labels = (list) => list.map(f => `"${FEATURES[f]?.label ?? f}"`).join(', ');
        const auto = features.filter(f => isAutoVerifiable(f));
        const planned = auto.length ? await plan(guild) : { steps: [] };
        const stepsOf = (f) => planned.steps.filter(s => PARITY_STEPS[f].includes(s.key));

        // A job the plan has no step for. The plan leaves out what the scan never saw this bot do here, and this
        // check used to ask for it all the same: "no parity step produced", with nothing a person could do about
        // it. It is a question for a person now, like a job no machine can check.
        const uncovered = auto.filter(f => !stepsOf(f).length);
        const unverifiable = features.filter(f => !isAutoVerifiable(f));
        const byHand = [...unverifiable, ...uncovered];
        unverifiableHere = byHand;

        // The jobs the plan does have steps for are read from the plan, whatever a person confirmed: a
        // confirmation for one job used to pass the whole check with "the rest verified", unread.
        const covered = auto.filter(f => !uncovered.includes(f));
        const steps = [...new Set(covered.flatMap(stepsOf))];
        const undone = steps.filter(s => !s.done);

        // A feature we cannot machine-check is not a permanent refusal — it is a question for a
        // person. Welcome messages and auto-roles need somebody to choose a channel and a role; no
        // amount of waiting makes that checkable. So it becomes an acknowledgement, recorded against
        // this bot with who said it and when, exactly like the data-extraction one.
        const ack = byHand.length ? state.parityAck : null;
        // A confirmation names what it was given for. A job found after it (a later scan, a later reading) was
        // not part of it, so it is asked for by name. One that names nothing is from before the names were kept:
        // it was given for the jobs no machine can check, which is all that could be confirmed then. It never
        // covers a job the plan has no step for; that kind is newer than any such confirmation.
        const covers = (f) => !!ack && (ack.features?.length ? ack.features.includes(f) : unverifiable.includes(f));
        const since = ack ? byHand.filter(f => !covers(f)) : [];
        const handOpen = byHand.length > 0 && (!ack || since.length > 0);

        const parts = [];
        if (undone.length) parts.push(`not done: ${undone.map(s => s.label).join(', ')}. Under "Apply feature parity", press "Preview plan", then "Apply selected".`);
        const noStep = (list) => `The plan has no step for ${labels(list)}: the scan did not see this bot do that here, so nothing can check it. `
            + `If this server uses the bot for it: ${list.map(f => whereToSetUp(f)).filter(Boolean).join('; ')}. `
            + 'Then confirm by hand on this bot\'s card. If the bot is not used for it, confirm the same way: there is nothing to replace.';
        if (handOpen && ack) {
            const later = since.filter(f => unverifiable.includes(f));
            const stepless = since.filter(f => uncovered.includes(f));
            if (later.length) parts.push(`${quoted(later)} cannot be checked automatically, and ${later.length === 1 ? 'it was' : 'they were'} found after `
                + 'the last confirmation for this bot — set them up yourself, then confirm again.');
            if (stepless.length) parts.push(`${noStep(stepless)} The confirmation on record was not given for ${stepless.length === 1 ? 'it' : 'them'}.`);
        } else if (handOpen) {
            if (unverifiable.length) {
                // What the plan already reads as set up here is said to be, so nobody is told to set up a thing
                // that is running. A person still looks it over and confirms: which message, which role, which feed.
                const here = [];
                // silent: "cannot tell" reads as "not set up here", and the person is asked to confirm either way.
                for (const f of unverifiable) if (await setUpHere(f, guild).catch(() => null)) here.push(f);
                const rest = unverifiable.filter(f => !here.includes(f));
                parts.push(`${quoted(unverifiable)} cannot be checked automatically — `
                    + (!here.length ? 'set them up yourself, then confirm you have.'
                        : !rest.length ? 'our own settings show them set up here already; look them over, then confirm you have.'
                            : `our own settings show ${quoted(here)} set up here already; set up ${quoted(rest)} yourself, then confirm you have.`));
            }
            if (uncovered.length) parts.push(noStep(uncovered));
            if (!undone.length) parts.push('Everything else about this bot is verified.');
        }

        const pass = !undone.length && !handOpen;
        const who = ack ? guild.members?.cache?.get(ack.by)?.displayName ?? 'staff' : null;
        const verified = steps.length ? `verified: ${steps.map(s => s.label).join(', ')}` : null;
        gates.push({
            ...gate('parity', 'Feature parity verified', pass,
                !pass ? parts.join(' ')
                    : byHand.length ? `${quoted(byHand)} confirmed by hand (${who}); ${verified ?? 'the rest verified'}`
                        : verified),
            // Waits for a person, on this bot's card. The preview of the full run reads this, not the wording.
            byHand: handOpen,
        });
    } else {
        gates.push(gate('parity', 'Feature parity verified', false, 'no feature to verify'));
    }

    // 4. Evidence: every message shape attributed.
    const remaining = scanId ? await unattributedCount(scanId, botId) : null;
    gates.push(gate('evidence', 'Every message it posts is accounted for',
        remaining === 0,
        scanId == null ? 'no completed scan — run one first'
            : remaining === 0 ? 'all templates attributed'
                : `${remaining} kind(s) of message it posts are not explained yet. On this bot's card press "Read its messages and classify them", then tick what is left`));

    // 5. Data extraction, where data would die.
    const holder = DATA_HOLDERS[botId];
    if (holder) {
        const ack = state.extractionAck;
        gates.push(gate('data', `Data extracted from ${holder.name}`, !!ack,
            ack ? `confirmed by ${guild.members?.cache?.get(ack.by)?.displayName ?? 'staff'}` : `${holder.what} will be lost — ${holder.how}`));
    }

    // 6. Role hierarchy and permissions — the condition you named.
    const me = guild.members.me;
    if (member && me) {
        const above = me.roles.highest.comparePositionTo(member.roles.highest) > 0;
        const ours = me.roles.highest;
        const theirs = member.roles.highest;
        // Said with whose role is whose: the two are often one role ("Bots"), and the old line then read
        // "Bots sits at or above Bots". Sharing a role is not enough: Discord wants ours strictly above.
        gates.push(gate('hierarchy', 'Our highest role is above theirs', above,
            above ? `our bot's highest role "${ours.name}" is above this bot's highest role "${theirs.name}"`
                : ours.id === theirs.id
                    ? `both bots have "${ours.name}" as their highest role, and Discord only lets a bot remove one that is below it. `
                      + `In Discord, under Server Settings, Roles, give our bot a role that sits above "${ours.name}".`
                    : `this bot's highest role "${theirs.name}" is at or above our bot's highest role "${ours.name}". `
                      + `In Discord, under Server Settings, Roles, drag "${ours.name}" above "${theirs.name}".`));
    } else {
        gates.push(gate('hierarchy', 'Our highest role is above theirs', null,
            !me ? 'cannot compare: Discord has not told us our own roles yet. Open this bot again in a minute.'
                : presenceUnknown ? 'cannot compare until Discord answers about this bot'
                    : 'nothing to compare: the bot is not in the server'));
    }
    const mayRemove = !!me?.permissions.has(PermissionFlagsBits.ManageGuild) || !!me?.permissions.has(PermissionFlagsBits.KickMembers);
    gates.push(gate('permission', 'We may remove integrations', mayRemove,
        !me ? 'cannot tell: Discord has not told us our own roles yet. Open this bot again in a minute.'
            : mayRemove ? ''
                : 'our role has neither "Manage Server" nor "Kick Members". Give it one of them in Discord, under Server Settings, Roles.'));

    // 7. Soak: parity must have held for a while before we burn the bridge.
    //
    // `overrideSoak` waives THIS gate and this gate only. It is deliberately powerless over the
    // others: the clock is the one thing here that is about patience rather than correctness, so it
    // is the one thing an owner may reasonably skip. Parity, evidence, data extraction and hierarchy
    // are about whether we ACTUALLY replaced the bot, and no override touches them — a waiver removes
    // the wait, never the proof. The clock is still stamped/read normally underneath, so the gate
    // stays honest about what it skipped.
    const readyAt = await soakClock(guild.id, botId, gates, state.since);
    const soakMs = soakHours * 3_600_000;
    const elapsed = readyAt ? Date.now() - new Date(readyAt).getTime() : 0;
    const soakMet = !!readyAt && elapsed >= soakMs;
    const soakWaived = overrideSoak && !soakMet;
    gates.push(gate('soak', `Replacement running for ${soakHours}h`,
        soakMet || overrideSoak,
        soakWaived
            ? 'WAIVED by staff — the 24h proof was skipped; every other gate is still enforced'
            : !readyAt ? 'starts once every other gate passes'
                : soakMet ? `ready since ${new Date(readyAt).toISOString()}`
                    : `${Math.ceil((soakMs - elapsed) / 3_600_000)}h remaining`));

    return {
        botId,
        name: meta?.name ?? member?.user?.username ?? scannedName ?? botId,
        feature: meta?.feature ?? features[0] ?? null,
        state: 'candidate',
        features: capable,
        // The jobs it is seen doing here: the ones the checks are about.
        inUse: features,
        // The jobs only a person can confirm, as this check worked them out. The confirmation is kept for these.
        unverifiable: unverifiableHere,
        gates,
        ready: gates.every(g => g.pass === true),
        blockers: gates.filter(g => g.pass !== true).map(g => g.label),
        // True only when the waiver actually did something — the soak was NOT naturally met and the
        // override carried it. Lets retire() log the fact rather than the intent.
        soakWaived,
    };
}

/**
 * Stamp `parity_ready_at` the first time every gate except the soak itself passes; clear it if
 * anything regresses. The soak window therefore measures uninterrupted readiness, not wall time
 * since somebody clicked a button.
 */
async function soakClock(guildId, botId, gatesSoFar, since = null) {
    const allPass = gatesSoFar.every(g => g.pass === true);
    const [[row]] = await pool.execute(
        'SELECT parity_ready_at FROM guild_retire_state WHERE guild_id = ? AND bot_id = ?', [guildId, botId]);
    // A clock started before this bot left, or before it joined, is not this bot's clock: it starts again.
    if (row?.parity_ready_at && since && !(new Date(row.parity_ready_at).getTime() > since)) {
        await pool.execute(
            'UPDATE guild_retire_state SET parity_ready_at = NULL WHERE guild_id = ? AND bot_id = ?', [guildId, botId]);
        row.parity_ready_at = null;
    }

    if (allPass && !row?.parity_ready_at) {
        await pool.execute(
            `INSERT INTO guild_retire_state (guild_id, bot_id, parity_ready_at) VALUES (?, ?, NOW())
             ON DUPLICATE KEY UPDATE parity_ready_at = COALESCE(parity_ready_at, NOW())`, [guildId, botId]);
        const [[fresh]] = await pool.execute(
            'SELECT parity_ready_at FROM guild_retire_state WHERE guild_id = ? AND bot_id = ?', [guildId, botId]);
        return fresh?.parity_ready_at ?? null;
    }
    if (!allPass && row?.parity_ready_at) {
        await pool.execute(
            'UPDATE guild_retire_state SET parity_ready_at = NULL WHERE guild_id = ? AND bot_id = ?', [guildId, botId]);
        return null;
    }
    return row?.parity_ready_at ?? null;
}

const readSnapshot = (v) => {
    if (!v) return null;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return null; }
};

/** The name the scan saw this bot post under, or null. */
async function nameInScan(scanId, botId) {
    const [[row]] = await pool.execute(
        'SELECT name FROM guild_scan_bots WHERE scan_id = ? AND bot_id = ? LIMIT 1', [scanId, botId]);
    return row?.name ?? null;
}

/** The features a person (never the classifier) said this bot's messages belong to. */
async function featuresNamedByStaff(scanId, botId) {
    const [rows] = await pool.execute(
        `SELECT DISTINCT attributed_to FROM guild_scan_templates
          WHERE scan_id = ? AND bot_id = ? AND attributed = 1 AND attributed_by <> 'auto'`, [scanId, botId]);
    return rows.map(r => r.attributed_to).filter(f => ALL_FEATURE_KEYS.includes(f));
}

/**
 * Which of a bot's jobs it is ACTUALLY doing in this server, read from its own messages.
 *
 * Matched by resolved NAME rather than row id, so a bot that posts through a webhook (`wh:Dyno`)
 * has that output counted as its own — which is most of it, for the big logging bots.
 */
async function observedFeatures(scanId, botId, meta) {
    const { summariseBot } = await import('./takeover-classifier.js');

    const [rows] = await pool.execute(
        `SELECT id, bot_id, sample, occurrences, attributed, triggers, channels
           FROM guild_scan_templates WHERE scan_id = ?`, [scanId])
        // silent: with nothing read, every job the bot can do is asked for, which is the stricter reading.
        .catch(() => [[]]);

    const key = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const mine = rows.filter(r => {
        if (r.bot_id === botId) return true;
        const m = resolveBotMeta(r.bot_id, null);
        return m && key(m.name) === key(meta.name);
    });
    if (!mine.length) return new Set();

    return new Set(summariseBot(mine, featuresOf(meta)).families
        .filter(f => f.kind === 'feature')
        .map(f => f.feature));
}

/**
 * Record that a human has set up the features we cannot machine-check.
 *
 * Deliberately a separate statement from the data-extraction one: they mean different things
 * ("I saved what would be lost" vs "I stood the replacement up myself"), and collapsing them would
 * let one click answer a question nobody asked.
 */
export async function acknowledgeParity(guildId, botId, userId, features = []) {
    const ack = JSON.stringify({
        parity_ack: { by: userId, at: new Date().toISOString(), features },
    });
    await pool.execute(
        `INSERT INTO guild_retire_state (guild_id, bot_id, snapshot) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE snapshot = JSON_MERGE_PATCH(COALESCE(snapshot, JSON_OBJECT()), ?)`,
        [guildId, botId, ack, ack]);
}

/** Record that an admin exported a data-holding bot's data. Required before it may be removed. */
export async function acknowledgeExtraction(guildId, botId, userId) {
    if (!DATA_HOLDERS[botId]) throw new Error('that bot holds no data we track');
    const ack = JSON.stringify({ extraction_ack: { by: userId, at: new Date().toISOString() } });
    // MariaDB's JSON type is an alias for LONGTEXT and it rejects `CAST(x AS JSON)` — that MySQL-ism
    // is what crashed every removal. The bound string goes in directly; JSON_MERGE_PATCH still merges.
    await pool.execute(
        `INSERT INTO guild_retire_state (guild_id, bot_id, snapshot) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE snapshot = JSON_MERGE_PATCH(COALESCE(snapshot, JSON_OBJECT()), ?)`,
        [guildId, botId, ack, ack]);
}

// ── Removal ──────────────────────────────────────────────────────────────────

/** Audit-log reasons must be ASCII: bytes above 255 make Discord reject the header outright. */
const ascii = (s) => String(s).replace(/[^\x20-\x7E]/g, '').slice(0, 400);

/**
 * Remove a bot, but only if `evaluate()` still passes right now.
 *
 * Prefers deleting the integration over kicking the member: that strips the application and its
 * registered slash commands together, where a kick leaves stale commands in the picker.
 */
export async function retire(guild, botId, { scanId, userId, soakHours = DEFAULT_SOAK_HOURS, overrideSoak = false } = {}) {
    const verdict = await evaluate(guild, botId, scanId, { soakHours, overrideSoak });
    if (!verdict.ready) {
        // Gone, kept, ours or a webhook's name: said with that reason, where it used to be "blocked:" and nothing after it.
        if (verdict.state && verdict.state !== 'candidate') return { ok: false, verdict, error: verdict.note };
        return { ok: false, verdict, error: `blocked: ${verdict.blockers.join('; ')}` };
    }
    await backupBeforeTakeover(guild, userId);

    // A waiver is a thing that happened, so we note it — but the NOTE must never be able to stop the
    // removal. It did exactly that once: a CAST(x AS JSON) that MariaDB rejects threw here and killed
    // all 16 kicks before they ran. An audit record is worth nothing next to the action it records, so
    // this is best-effort and swallowed.
    if (verdict.soakWaived) {
        logger.warn(`[Retire] SOAK WAIVED by ${userId ?? 'unknown'} — removing ${verdict.name} (${botId}) from `
            + `${guild.name} without the ${soakHours}h parity proof. Every other gate passed.`);
        const waiver = JSON.stringify({ soak_waiver: { by: userId ?? null, at: new Date().toISOString(), soakHours } });
        await pool.execute(
            `INSERT INTO guild_retire_state (guild_id, bot_id, snapshot) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE snapshot = JSON_MERGE_PATCH(COALESCE(snapshot, JSON_OBJECT()), ?)`,
            [guild.id, botId, waiver, waiver])
            .catch(err => logger.error(`[Retire] could not record soak waiver (removing anyway): ${err.message}`));
    }

    const { member } = await memberNow(guild, botId);
    if (!member) return { ok: false, verdict, error: 'bot is not in the server' };

    const reason = ascii(`Replaced by ${guild.members.me?.user?.username ?? 'this bot'} - verified feature parity`);
    let method = 'kick';

    try {
        // silent: without the list of integrations the bot is removed as a member instead.
        const integrations = await guild.fetchIntegrations().catch(() => null);
        const hit = integrations?.find(i => i.application?.id === botId);
        // Prefer the integration delete (clears slash commands too), but never let its failure abort
        // the removal — some integrations return "Missing Access" even to an admin. Fall back to a kick.
        if (hit) {
            try { await hit.delete(reason); method = 'integration'; }
            catch (err) { logger.warn(`[Retire] integration delete failed for ${botId} (${err.message}) — kicking`); await member.kick(reason); }
        } else {
            await member.kick(reason);
        }
    } catch (err) {
        logger.error(`[Retire] ${guild.id}/${botId} failed: ${err.message}`);
        return { ok: false, verdict, error: err.message };
    }

    await pool.execute(
        `INSERT INTO guild_retire_state (guild_id, bot_id, retired_at, retired_by, method)
         VALUES (?, ?, NOW(), ?, ?)
         ON DUPLICATE KEY UPDATE retired_at = NOW(), retired_by = VALUES(retired_by), method = VALUES(method),
                                 parity_ready_at = NULL`,
        [guild.id, botId, userId ?? null, method]);

    logger.info(`[Retire] ${verdict.name} (${botId}) removed from ${guild.name} via ${method}`);
    return { ok: true, verdict, method };
}
