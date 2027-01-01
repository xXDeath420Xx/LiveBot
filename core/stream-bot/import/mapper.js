/*
 * Stream bot import: bundles (firebot.js, streamerbot.js) → a plan of what goes where, before anything is written.
 *
 * Where things go (existing systems first; stream bot automations only for event → action work):
 *   chat commands   a plain reply whose variables all exist in the channel-command syntax, open to everyone or to
 *                   moderators / the broadcaster, with a !name the channel bot accepts → the Twitch/Kick channel
 *                   commands (tokes_custom_commands, one row per linked channel the channel bot serves; the
 *                   /kick/channel/<id>/commands page). Anything more (counters, OBS, sounds, several steps, VIP or
 *                   subscriber limits, aliases on a pattern, {arg1} …) → a stream bot automation on the chat trigger.
 *   events, rewards with actions, voice commands, power-ups, OBS events → stream bot automations.
 *   built-in names  a command named like a CertiFried built-in is skipped (its reply is filled in live, or it does more than
 *                   reply, like !vanish), except a ready-made command that only replies, with no live data (PLAIN_DEFAULTS: !lurk): a one-line reply it can fill
 *                   goes into that ready-made command's per-channel reply (target readymade_reply, tokes_channel_commands).
 *   timers          one chat line with no variables except the channel name → Kick timed messages (tokes_timers;
 *                   the timer job sends on Kick only); anything else is reported.
 *   counters        stream bot channel values ({sdb:get:<name>}, stream_bot_variables owner 'server').
 *   rewards         definitions are kept with the import record; "Recreate under CertiFried" is the owner's choice.
 *   quotes, moderation word lists, hotkeys       reported (no home that would not change behaviour at once).
 *   viewer stats    only when asked: viewer records on Viewers (core/stream-bot/viewers, H-747): Firebot watch time, messages,
 *                   points, first and last seen, and its currency and rank settings; Streamer.bot names and last seen.
 * Everything is created switched off. Each item also carries `sourceOn`: whether it was switched on in Firebot / Streamer.bot,
 * so the one-click switchover (switchover.js) turns on only what was on there (2026-11-20).
 *
 * Bundle (both parsers): { source, format, version, commands[], automations[], timers[], counters[], quotes[],
 *   rewards[], moderation, hotkeys[], integrations[], obs, viewers, media[], dropped[], stripped }
 *
 *   buildPlan(bundles, ctx) → { items: [PlanItem], checklist, obs, media, gaps, counts }
 *   PlanItem: { category, source, kind, sourceId, name, status: 'as_is'|'changed'|'skipped', why: [], gaps: [],
 *               target: { system, … } | null }
 *   ctx: { channels: [{ platform, platformUserId }], channelBots: [{ id, platform, channelId }] (tokes_channels rows
 *          for those channels), builtins: Set<name>, wantViewers }
 *
 * Tested in tests/stream-bot-import.test.js.
 */
import { validateActions, countSteps, mapSteps, LIMITS as ACTION_LIMITS, registerActionType } from '../actions.js';
import { registerYouTubeActions } from '../youtube/register.js';
import { overlayActionDefs } from '../overlays/actions.js';
import { LIGHT_ACTIONS } from '../devices/catalog.js';
import { validateTrigger, validateConditions } from '../conditions.js';
import { newHookKey } from '../extras/hooks.js';
import { cleanOptions, describeOptions } from '../../../services/certifried-bot/command-options.js';
import { toChannelCommand } from './variables.js';
import { gapInfo, INTEGRATIONS } from './catalog.js';
import { COMMANDS as MUSIC_COMMANDS } from '../music/text.js';
import { NAME_PREFIX as MUSIC_PREFIX } from '../music/seed.js';
import { youtubeOnlyTrigger, dropRewardSteps } from '../youtube/policy.js';
import { DEFAULT_COMMANDS, PLAIN_DEFAULTS, BASE_REPLY_VARS, TWITCH_ONLY_DEFAULTS, templateVars } from '../channel-basics/defaults.js';

export const SOURCE_LABEL = Object.freeze({ firebot: 'Firebot', streamerbot: 'Streamer.bot', mixitup: 'Mix It Up', nightbot: 'Nightbot', streamelements: 'StreamElements', moobot: 'Moobot', list: 'Pasted list', pack: 'A pack' });

// The overlay text and media steps (design doc §9) are registered when the stream bot starts; a command-line re-run or a
// test validates imported steps without it, so register those two here (registerActionType leaves an existing type alone).
// Both are client steps whose server side never runs; overlay.goal, which needs the running overlay service, is not touched.
for (const def of overlayActionDefs()) if (def.type === 'overlay.text' || def.type === 'overlay.media') registerActionType(def);
// The light steps (Phase 5, core/stream-bot/devices) likewise: client steps, registered here so a command-line re-run validates them.
for (const def of LIGHT_ACTIONS) registerActionType({ ...def });
// YouTube's Time out and Ban steps (H-741) register in the running bot (core/stream-bot/youtube); likewise here.
registerYouTubeActions({ registerActionType });
const CHANNEL_NAME = /^[a-z0-9_-]{1,50}$/;
const RESERVED = new Set(['eval', 'exec', 'script', 'function', 'constructor', '__proto__']);
const RESPONSE_MAX = 500;
const uniq = (a) => [...new Set(a.filter(Boolean))];

/** Banned words for a pending automod list: trimmed, one copy each (ignoring case), at most 500; a word with a comma cannot go in Kick's comma-separated list. */
export function pendingWords(words) {
    const seen = new Set();
    const list = [];
    let dropped = 0;
    for (const raw of words || []) {
        const w = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
        if (!w) continue;
        if (w.includes(',')) { dropped++; continue; }
        const k = w.toLowerCase();
        if (seen.has(k) || list.length >= 500) continue;
        seen.add(k);
        list.push(w);
    }
    return { list, dropped };
}
/** Steps whose absence makes the rest of the command misleading. */
const PRIMARY_GAPS = new Set(['mod.timeout', 'currency.change', 'currency.other']);
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Automation name with the source in front ("Firebot: !dab+"), within the 100-character limit. */
export const automationName = (source, name) => `${SOURCE_LABEL[source] || source}: ${String(name || 'Imported').trim()}`.slice(0, 100);

/** A Streamer.bot Spotify song request extension (tawmae "SPOTIFY & SB" and its "Song Requests" gate) group or action name. */
export const isSpotifyGroup = (s) => /spotify|song ?requests?/i.test(String(s || ''));
const COVERED = 'Covered by song requests: part of the Spotify song request extension, which CertiFried\'s song requests replace (Music page)';

/**
 * A Streamer.bot Spotify extension command → the song request command automation the Music page would make
 * (core/stream-bot/music/seed.js commandDrafts: same name, "Song requests: run a command"), switched off. Matched by
 * the command's names against core/stream-bot/music/text.js COMMANDS. null when it is not one of those commands.
 */
export function musicCommandDraft(cmd, source) {
    if (source !== 'streamerbot' || !isSpotifyGroup(cmd.group)) return null;
    const names = (cmd.triggers || []).map((t) => String(t).trim().replace(/^!/, '').toLowerCase()).filter(Boolean);
    const def = MUSIC_COMMANDS.find((c) => c.names.some((n) => names.includes(n.toLowerCase())));
    if (!def) return null;
    const triggers = cmd.triggers.map((t) => String(t).trim()).filter(Boolean);
    const match = triggers.length > 1
        ? { mode: 'regex', text: `^(?:${triggers.map(escapeRe).join('|')})(?:\\s|$)`.slice(0, 200), caseSensitive: false }
        : { mode: 'command', text: triggers[0], caseSensitive: false };
    const roles = def.mod ? ['broadcaster', 'moderator'] : (cmd.roles || []);
    return {
        name: `${MUSIC_PREFIX}!${def.names[0]}`, enabled: false, trigger_type: 'chat',
        trigger_config: { platforms: ['twitch', 'kick'], match },
        conditions: roles.length ? [{ type: 'role', roles: uniq(roles), mode: 'any' }] : [],
        actions: [{ type: 'music.command', command: def.key, input: '', reply: 'yes' }],
        adoptByName: true,
    };
}

function strip(actions) {
    // Remove the parser's private fields (_commandText, _link) after linking.
    return JSON.parse(JSON.stringify(actions, (k, v) => (k.startsWith('_') ? undefined : v)));
}

function gapKeys(list) { return uniq((list || []).map((g) => g.gap)); }

/** Kinds of thing left out that go by the step's own name, and what is said after the names. */
const OWN_NAME = Object.freeze({ 'unknown.effect': 'no match in CertiFried', 'step.unread': 'not read from Mix It Up' });

/** What an import leaves out, one line per feature: its name and what to do about it (catalog.js). A step with no match, or one the import does not read, goes by its own name. */
function leftOut(list, lead = 'Left out') {
    return gapKeys(list).map((key) => {
        const g = gapInfo(key);
        const own = OWN_NAME[key] ? uniq((list || []).filter((x) => x.gap === key).map((x) => x.what).filter(Boolean)) : [];
        const name = own.length ? `${own.slice(0, 5).join(', ')}${own.length > 5 ? ` and ${own.length - 5} more` : ''} (${OWN_NAME[key]})` : g.label;
        return `${lead}: ${name}${/\.$/.test(name) ? '' : '.'}${g.todo ? ` ${g.todo}` : ''}`;
    });
}

/** Chat trigger for a command's triggers. */
function commandTrigger(cmd) {
    const triggers = (cmd.triggers || []).filter(Boolean);
    if (cmd.regex) return { mode: 'regex', text: String(triggers[0] || '').slice(0, 200), caseSensitive: false };
    if (triggers.length === 1) return { mode: cmd.anywhere ? 'contains' : 'command', text: triggers[0], caseSensitive: false };
    const re = `^(?:${triggers.map(escapeRe).join('|')})(?:\\s|$)`;
    return re.length <= 200 ? { mode: 'regex', text: re, caseSensitive: false } : { mode: 'command', text: triggers[0], caseSensitive: false };
}

/** How a command answers and when it works ({ reply, when }), or null: StreamElements has the options channel commands have here. */
const optionsOf = (cmd) => (cmd.options ? cleanOptions(cmd.options).value : null);

/** The replies of a command that becomes an automation, sent the way the command answered. */
function styledReplies(actions, style) {
    if (!style || style === 'plain') return actions;
    return actions.map((s) => {
        if (s.type !== 'chat.send' || s._commandText) return s;
        if (style === 'reply') return { type: 'chat.reply', text: s.text };
        if (style === 'whisper') return { type: 'chat.whisper', to: '', message: s.text };
        return /\{user\.name\}/.test(s.text) ? s : { ...s, text: `@{user.name} ${s.text}` };
    });
}

/** Command conditions: who (roles, or the group "regulars"), only while live or offline, and cooldowns. */
function commandConditions(cmd, regularsGroup = false) {
    const out = [];
    if (regularsGroup) out.push({ type: 'group', group: 'regulars', op: 'in' });
    else if (cmd.roles?.length) out.push({ type: 'role', roles: uniq(cmd.roles), mode: 'any' });
    const when = optionsOf(cmd)?.when;
    if (when === 'live' || when === 'offline') out.push({ type: 'stream.live', state: when });
    if (cmd.cooldown?.global > 0) out.push({ type: 'cooldown', scope: 'global', seconds: Math.min(86400, Math.round(cmd.cooldown.global)) });
    if (cmd.cooldown?.user > 0) out.push({ type: 'cooldown', scope: 'user', seconds: Math.min(86400, Math.round(cmd.cooldown.user)) });
    return out;
}

/** Can this command be a channel command? Returns { ok, response, names, modOnly, broadcasterOnly, cooldown, why } */
function channelCommandFit(cmd, ctx) {
    const why = [];
    if (!ctx.channelBots?.length) return { ok: false, reason: 'no channel bot' };
    if (cmd.regex || cmd.anywhere) return { ok: false, reason: 'pattern trigger' };
    const steps = cmd.actions || [];
    if (steps.length !== 1 || !['chat.send', 'stream.announce'].includes(steps[0].type)) return { ok: false, reason: 'not one reply' };
    if (steps[0].type === 'stream.announce') why.push('Its announcement is sent as a normal reply, so the command also works on Kick');
    const roles = new Set(cmd.roles || []);
    if (cmd.regulars) return { ok: false, reason: 'regulars' };
    if (roles.has('vip') || roles.has('subscriber')) return { ok: false, reason: 'roles' };
    const names = [];
    for (const t of cmd.triggers || []) {
        const n = String(t).trim();
        if (!n.startsWith('!')) return { ok: false, reason: 'prefix' };
        const bare = n.slice(1).toLowerCase();
        if (!CHANNEL_NAME.test(bare) || RESERVED.has(bare)) return { ok: false, reason: 'name' };
        names.push(bare);
    }
    if (!names.length) return { ok: false, reason: 'name' };
    const conv = toChannelCommand(steps[0].text);
    if (!conv.ok) return { ok: false, reason: 'variables' };
    if (conv.text.length > RESPONSE_MAX) return { ok: false, reason: 'length' };
    if (names.length > 1) why.push(`Its aliases (${names.slice(1).map((n) => `!${n}`).join(', ')}) became separate commands with the same reply`);
    const cooldown = Math.max(cmd.cooldown?.global || 0, cmd.cooldown?.user || 0);
    // A channel command's cooldown counts for each viewer on their own (command-handler.js isOnCooldown).
    if (cmd.cooldown?.global > 0) why.push(cmd.cooldown?.user > 0 ? 'Its two cooldowns became one for each viewer (the longer)' : 'Its cooldown was for the whole chat; here it counts for each viewer');
    return {
        ok: true, options: optionsOf(cmd), response: conv.text, names: uniq(names), modOnly: roles.has('moderator'), broadcasterOnly: roles.has('broadcaster') && !roles.has('moderator'),
        cooldown: Math.min(3600, Math.round(cooldown)), why,
    };
}

/** Ready-made commands (channel-basics/defaults.js) by every name they answer to; PLAIN ones have no live data in their default reply. */
const READY_BY_NAME = new Map(DEFAULT_COMMANDS.flatMap((d) => [d.key, ...d.aliases].map((n) => [n, d])));
const PLAIN_KEYS = new Set(PLAIN_DEFAULTS);
const bareName = (s) => String(s ?? '').trim().replace(/^!/, '').toLowerCase();

/**
 * The built-in command name a command uses (its name, which every parser sets to its first trigger), or null. `builtins` is every
 * tokes_global_command_config key and default alias (index.js).
 */
function builtinHit(cmd, builtins) {
    const name = bareName(cmd.name);
    return builtins.has(name) ? name : null;
}
const ROLE_WORDS = { broadcaster: 'the broadcaster', moderator: 'moderators', vip: 'VIPs', subscriber: 'subscribers' };

/**
 * A command named like one of CertiFried's built-ins. A ready-made command that only sends its reply (replyOnly) with no live data
 * in its default reply (PLAIN_DEFAULTS: lurk) takes the imported reply (target readymade_reply: the per-channel tokes_channel_commands row's custom_response),
 * when that reply is one line the ready-made renderer can fill (BASE_REPLY_VARS only), its trigger is !<key> (or an alias) and
 * anyone could use it (no roles, no `restricted` custom group, named viewers or followers from the parser). Every other built-in is skipped: its reply is filled in live by CertiFried, or it does more than reply
 * (alsoDoes). → { status, why, target }
 */
function readyMadeFit(cmd, hit, ctx, why) {
    const def = READY_BY_NAME.get(hit) || null;
    if (def && !PLAIN_KEYS.has(def.key) && def.alsoDoes) {
        return { status: 'skipped', why: [`CertiFried's ready-made !${def.key} also ${def.alsoDoes}, so the old text is not copied. Turn it on on your channel's Commands page if you want that.`], target: null };
    }
    if (!def || !PLAIN_KEYS.has(def.key)) {
        const what = def ? `a ready-made !${hit}` : `a built-in !${hit}`;
        return { status: 'skipped', why: [`CertiFried's channel bot has ${what}. Its reply is filled in live by CertiFried, so the old text is not copied. Turn it on on your channel's Commands page instead.`], target: null };
    }
    const label = `CertiFried's ready-made !${def.key}`;
    const no = (reason) => ({ status: 'skipped', target: null,
        why: uniq([`${reason}, so its reply was not copied. Turn ${label} on, or give it your own reply, on your channel's Commands page.`, ...why]) });
    const gaps = gapKeys(cmd.gaps);
    if (gaps.includes('code') || gaps.some((g) => PRIMARY_GAPS.has(g))) return no('It did more than send a reply');
    const steps = cmd.actions || [];
    if (steps.length !== 1 || !['chat.send', 'stream.announce'].includes(steps[0].type)) return no('It does more than send one reply');
    // CertiFried's ready-made command answers only to !<key> (and its aliases): carry only a command whose trigger is that. Nightbot,
    // StreamElements and Moobot names reach here with a ! their parsers add (bot-common.js bang), whether or not the old bot needed
    // one: that cannot be told apart from the export, so only Firebot and Streamer.bot triggers can fail this check.
    const names = new Set([def.key, ...def.aliases]);
    const triggers = (cmd.triggers || []).map((t) => String(t).trim()).filter(Boolean);
    if (cmd.regex || cmd.anywhere || !triggers.some((t) => t.startsWith('!') && names.has(bareName(t)))) {
        const how = cmd.regex ? 'a pattern' : cmd.anywhere ? `"${triggers[0] || hit}" anywhere in a message` : `"${triggers[0] || hit}" without the !`;
        return no(`It answered to ${how}, but CertiFried's !${def.key} answers only to !${def.key}`);
    }
    const roles = uniq(cmd.roles || []);
    if (roles.length || cmd.restricted) {
        const who = [...roles.map((r) => ROLE_WORDS[r] || r), ...(cmd.restricted ? [cmd.restrictedTo || 'some viewers'] : [])].join(' and ');
        return { status: 'skipped', target: null,
            why: uniq([`It was limited to ${who}; ${label} answers everyone, so its reply was not copied. Turn it on on your channel's Commands page if that is fine.`, ...why]) };
    }
    if (!ctx.channelBots?.length) return no('CertiFried\'s channel bot does not serve your channel yet');
    const bots = ctx.channelBots.filter((c) => (!cmd.platforms || cmd.platforms.includes(c.platform)) && !(c.platform === 'kick' && TWITCH_ONLY_DEFAULTS.has(def.key)));
    if (!bots.length) return no('It only answered where CertiFried\'s channel bot is not');
    if (cmd.vars?.length) return no(`Its reply uses ${cmd.vars.join(', ')}, which ${label} cannot fill in`);
    const conv = toChannelCommand(steps[0].text);
    if (!conv.ok) return no(`Its reply uses ${uniq(conv.missing).join(', ')}, which ${label} cannot fill in`);
    const unfilled = templateVars(conv.text).filter((v) => !BASE_REPLY_VARS.includes(v));
    if (unfilled.length) return no(`Its reply uses ${unfilled.map((v) => `{{${v}}}`).join(', ')}, which ${label} cannot fill in`);
    const response = conv.text.trim();
    if (!response) return no('Its reply is empty');
    if (response.length > RESPONSE_MAX) return no(`Its reply is longer than ${RESPONSE_MAX} characters`);
    const notes = [`Its reply goes into ${label}, which stays off until you switch over or turn it on on your channel's Commands page`];
    const others = uniq(triggers.map(bareName).filter((n) => n && !names.has(n)));
    if (others.length) notes.push(`Its other names (${others.map((n) => `!${n}`).join(', ')}) were not kept: add them as aliases of !${def.key} on the Commands page`);
    if (cmd.cooldown?.global > 0 || cmd.cooldown?.user > 0) notes.push(`Its cooldown was not copied: !${def.key} keeps its own (Commands page)`);
    // The channel bot reads Twitch and Kick chat; YouTube chat goes to the stream bot (channel-basics/defaults.js header).
    if (cmd.platforms?.includes('youtube')) notes.push(`It also answered on YouTube; ${label} answers on Twitch and Kick only`);
    if (steps[0].type === 'stream.announce') notes.push('Its announcement is sent as a normal reply');
    if (optionsOf(cmd)) notes.push(`It ${describeOptions(optionsOf(cmd)).replace(/^only/, 'answered only').replace('answers', 'answered')} in ${SOURCE_LABEL[ctx.source] || 'the old bot'}: set that for !${def.key} on the Commands page`);
    return { status: 'changed', why: uniq([...notes, ...why, ...leftOut(cmd.gaps)]),
        target: { system: 'readymade_reply', key: def.key, response, channels: bots.map((c) => ({ id: c.id, platform: c.platform })) } };
}

/** Validate an automation draft; returns { ok, value, errors }. */
export function checkAutomation(draft) {
    const errors = [];
    const trig = validateTrigger(draft.trigger_type, draft.trigger_config || {});
    if (!trig.ok) errors.push(...trig.errors);
    const cond = validateConditions(draft.conditions || []);
    if (!cond.ok) errors.push(...cond.errors);
    const acts = validateActions(draft.actions || [], {});
    if (!acts.ok) errors.push(...acts.errors);
    if (countSteps(draft.actions) > ACTION_LIMITS.steps) errors.push('Too many steps');
    return { ok: !errors.length, errors, value: { ...draft, trigger_config: trig.value || {}, conditions: cond.value, actions: acts.value } };
}

export function buildPlan(bundles, ctx = {}) {
    const items = [];
    const media = [];
    const checklist = [];
    const obs = [];
    const speech = [];
    const builtins = ctx.builtins || new Set();
    const covered = new Set(); // `${source}|${sourceId}` of items covered by song requests (no gap counted)
    const platformsLinked = new Set((ctx.channels || []).map((c) => c.platform));
    // The viewer group "regulars": in this import, or already there. Without it, commands for regulars stay with moderators and VIPs.
    const regularsGroup = !!ctx.regulars || (!ctx.withoutRegulars && bundles.some((b) => (b.regulars || []).some((r) => r.platform !== 'youtube')));

    // Every command trigger across all bundles, for linking "send !cmd to chat" steps to the imported command.
    const commandByTrigger = new Map();
    const commandItems = [];
    for (const b of bundles) for (const cmd of b.commands || []) for (const t of cmd.triggers || []) {
        const k = String(t).trim().toLowerCase();
        if (k && !commandByTrigger.has(k)) commandByTrigger.set(k, { source: b.source, cmd });
    }

    // ── commands ──
    for (const b of bundles) {
        for (const cmd0 of b.commands || []) {
            // stripSecrets drops a reply that looked like a key; a reply step left with no text must not become an empty command
            const usable = (cmd0.actions || []).filter((s) => !(s.type === 'chat.send' && !String(s.text ?? '').trim()));
            const blanked = (cmd0.actions || []).length - usable.length;
            const cmd = blanked ? { ...cmd0, actions: usable } : cmd0;
            const base = { category: 'commands', source: b.source, kind: 'command', sourceId: cmd.sourceId, name: cmd.name, sourceOn: cmd.enabled !== false };
            const gaps = gapKeys(cmd.gaps);
            const why = [...uniq(cmd.notes || [])];
            if (cmd.vars?.length) why.push(`These variables have no CertiFried equivalent and were kept as written: ${cmd.vars.join(', ')}`);
            const blankedWhy = 'Its reply looked like it held a key or password, so it was left out';
            if (blanked && !usable.length) {
                items.push({ ...base, status: 'skipped', why: [blankedWhy, ...why], gaps, target: null });
                continue;
            }
            if (blanked) why.push(blankedWhy);
            const hit = builtinHit(cmd, builtins);
            if (hit) {
                const rm = readyMadeFit(cmd, hit, { ...ctx, source: b.source }, why);
                items.push({ ...base, ...rm, gaps });
                if (rm.target) commandItems.push({ cmd, item: items[items.length - 1] });
                continue;
            }
            const music = gaps.includes('code') ? musicCommandDraft(cmd, b.source) : null;
            if (music) {
                covered.add(`${b.source}|${cmd.sourceId}`);
                items.push({ ...base, status: 'changed', why: [`Covered by song requests: becomes "${music.name}" (Song requests: run a command), the Music page's command for it`],
                    gaps: [], target: { system: 'automation', trusted: true, draft: music } });
                continue;
            }
            if (gaps.includes('code')) {
                items.push({ ...base, status: 'skipped', why: [`Its work is done by ${b.source === 'mixitup' ? 'a script' : 'custom code (C#)'}, which CertiFried never runs; the steps around it would do nothing useful on their own`, ...why], gaps, target: null });
                continue;
            }
            if (!(cmd.actions || []).length) {
                items.push({ ...base, status: 'skipped', why: [...(gaps.length ? leftOut(cmd.gaps, 'Nothing in it could be brought over') : ['It has no steps']), ...why], gaps, target: null });
                continue;
            }
            // The reply alone would be wrong when the step it reported on (a time-out, a points change) could not be brought over.
            const primary = (cmd.gaps || []).filter((g) => PRIMARY_GAPS.has(g.gap));
            if (primary.length && (cmd.actions || []).every((s) => s.type === 'chat.send')) {
                items.push({ ...base, status: 'skipped', why: [...leftOut(primary, 'Not brought over'), 'Its chat reply alone would say something happened when it did not', ...why], gaps, target: null });
                continue;
            }
            // A command that also answered on YouTube becomes an automation: CertiFried's channel bot does not serve YouTube (H-741).
            const fit = cmd.platforms?.includes('youtube') ? { ok: false, reason: 'youtube', why: [] } : channelCommandFit(cmd, ctx);
            if (fit.ok) {
                const allWhy = [...why, ...fit.why, ...leftOut(cmd.gaps)];
                const bots = ctx.channelBots.filter((c) => !cmd.platforms || cmd.platforms.includes(c.platform));
                if (bots.length) {
                    items.push({
                        ...base, status: allWhy.length ? 'changed' : 'as_is', why: allWhy, gaps,
                        target: { system: 'channel_command', names: fit.names, response: fit.response, options: fit.options, cooldown: fit.cooldown, modOnly: fit.modOnly,
                            broadcasterOnly: fit.broadcasterOnly, channels: bots.map((c) => ({ id: c.id, platform: c.platform })) },
                    });
                    commandItems.push({ cmd, item: items[items.length - 1] });
                    continue;
                }
            }
            const draft = {
                name: automationName(b.source, cmd.name), enabled: false, trigger_type: 'chat',
                trigger_config: { match: commandTrigger(cmd), ...(cmd.platforms ? { platforms: cmd.platforms } : {}) },
                conditions: commandConditions(cmd, !!cmd.regulars && regularsGroup), actions: styledReplies(cmd.actions, optionsOf(cmd)?.reply),
            };
            const allWhy = [...why, ...leftOut(cmd.gaps)];
            if (fit.reason && !['no channel bot', 'youtube'].includes(fit.reason)) allWhy.push(automationReason(fit.reason));
            if (cmd.regulars) {
                allWhy.push(regularsGroup ? 'It was for regulars and everyone above them: here it is for viewers in the group "regulars". Put your moderators and VIPs in it too if they should be able to use it (Viewer groups)'
                    : `${SOURCE_LABEL[b.source] || b.source} regulars have no role on Twitch, so moderators and VIPs may use it here. To let your regulars use it, put them in a group (Viewer groups) and change the condition to "In a group"`);
            }
            if (optionsOf(cmd)?.reply === 'whisper') allWhy.push('Whispers work on Twitch only');
            if (fit.reason === 'youtube') allWhy.push('It also answers on YouTube, where CertiFried\'s channel bot is not, so it is an automation');
            items.push({ ...base, status: allWhy.length ? 'changed' : 'as_is', why: uniq(allWhy), gaps: uniq(gaps), target: { system: 'automation', draft } });
            commandItems.push({ cmd, item: items[items.length - 1] });
        }
    }

    // ── automations (events, rewards, voice commands, power-ups, OBS) ──
    for (const b of bundles) {
        for (const a of b.automations || []) {
            const base = { category: 'automations', source: b.source, kind: a.kind === 'reward' ? 'reward_action' : (a.kind || 'event'), sourceId: a.sourceId, name: a.name, sourceOn: a.enabled !== false };
            const gaps = gapKeys(a.gaps);
            const why = [...uniq(a.notes || [])];
            if (a.vars?.length) why.push(`These variables have no CertiFried equivalent and were kept as written: ${a.vars.join(', ')}`);
            if (gaps.includes('code') && b.source === 'streamerbot' && (isSpotifyGroup(a.group) || isSpotifyGroup(a.name))) {
                covered.add(`${b.source}|${a.sourceId}`);
                items.push({ ...base, status: 'skipped', why: [COVERED], gaps: [], target: null });
                continue;
            }
            if (!a.trigger) {
                items.push({ ...base, status: 'skipped', why: ['It has no trigger, so nothing would run it', ...why], gaps, target: null });
                continue;
            }
            if (gaps.includes('code')) {
                items.push({ ...base, status: 'skipped', why: [`Its work is done by ${b.source === 'mixitup' ? 'a script' : 'custom code (C#)'}, which CertiFried never runs; the steps around it would do nothing useful on their own`, ...why], gaps, target: null });
                continue;
            }
            if (!(a.actions || []).length) {
                items.push({ ...base, status: 'skipped', why: [...(gaps.length ? leftOut(a.gaps, 'Nothing in it could be brought over') : ['It has no steps']), ...why], gaps, target: null });
                continue;
            }
            // An action other actions run (streamerbot.js): it gets an address of its own that nobody is told, so nothing else starts it.
            const config = a.trigger.type === 'webhook.in' ? { ...(a.trigger.config || {}), hook: { key: newHookKey() } } : a.trigger.config || {};
            const draft = { name: automationName(b.source, a.name), enabled: false, trigger_type: a.trigger.type, trigger_config: config, conditions: a.trigger.conditions || [], actions: a.actions };
            const allWhy = [...why, ...leftOut(a.gaps)];
            items.push({ ...base, status: allWhy.length || gaps.length ? 'changed' : 'as_is', why: uniq(allWhy), gaps, target: { system: 'automation', draft } });
        }
        for (const d of b.dropped || []) {
            if (b.source === 'streamerbot' && isSpotifyGroup(d.name)) {
                covered.add(`${b.source}|dropped:${d.name}`);
                items.push({ category: d.category, source: b.source, kind: 'dropped', sourceId: `dropped:${d.category}:${d.name}:${d.detail || ''}`, name: d.name, status: 'skipped', why: [COVERED], gaps: [], target: null });
                continue;
            }
            items.push({ category: d.category, source: b.source, kind: 'dropped', sourceId: `dropped:${d.category}:${d.name}:${d.detail || ''}`, name: d.name, status: 'skipped',
                why: [d.reason, ...(d.gap ? [gapInfo(d.gap).todo] : [])].filter(Boolean), gaps: d.gap ? [d.gap] : [], target: null });
        }
    }

    // ── timers → stream bot timers (tokes_timers with profile_id; core/stream-bot/timers.js, design doc §7.6) ──
    const linked = [...platformsLinked];
    for (const b of bundles) {
        for (const t of b.timers || []) {
            const base = { category: 'timers', source: b.source, kind: 'timer', sourceId: t.sourceId, name: t.name, sourceOn: t.enabled !== false };
            const gaps = gapKeys(t.gaps);
            const why = [...uniq(t.notes || [])];
            const acts = t.actions || [];
            if (acts.length) why.push(...leftOut(t.gaps));
            if (!acts.length) {
                items.push({ ...base, status: 'skipped', why: [...(gaps.length ? leftOut(t.gaps, 'Nothing in it could be brought over') : ['It has nothing to send']), ...why], gaps, target: null });
                continue;
            }
            if (!linked.length) {
                items.push({ ...base, status: 'skipped', why: ['Link a Twitch or Kick channel first (Connections)', ...why], gaps, target: null });
                continue;
            }
            // Firebot is a Twitch bot; Streamer.bot timers posted wherever the action sent its messages.
            const platforms = b.source === 'firebot' ? (linked.includes('twitch') ? 'twitch' : 'all') : 'all';
            const minutes = Math.min(1440, Math.max(1, Math.ceil((t.intervalSeconds || 60) / 60)));
            if (t.intervalSeconds % 60) why.push(`Every ${t.intervalSeconds} seconds became every ${minutes} minute${minutes === 1 ? '' : 's'}`);
            const timer = { name: String(t.name || 'Timer').slice(0, 100), intervalMin: minutes, onlyLive: !!t.liveOnly, minChatLines: Math.min(1000, Math.max(0, Math.round(t.chatLines || 0))), platforms, rotation: 'rotate', messages: [], automationRef: null };
            const isChat = (x) => x.type === 'chat.send' && x.text && x.text.length <= 500;
            if (acts.length === 1 && isChat(acts[0])) {
                timer.messages = [acts[0].text];
            } else if (acts.length === 1 && acts[0].type === 'random' && acts[0].branches.every((br) => br.actions.length === 1 && isChat(br.actions[0])) && acts[0].branches.length <= 10) {
                timer.messages = acts[0].branches.map((br) => br.actions[0].text);
                if (!t.inTurn) {
                    timer.rotation = 'random';
                    why.push('Its random messages became one timer that picks a message at random');
                }
            } else {
                // More than one step per firing: an automation the timer runs (it can also be run with !timer-<name> by you).
                const slug = String(t.name || 'timer').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'timer';
                const draft = { name: automationName(b.source, `Timer: ${t.name}`), enabled: false, trigger_type: 'chat',
                    trigger_config: { match: { mode: 'command', text: `!timer-${slug}`, caseSensitive: false } },
                    conditions: [{ type: 'role', roles: ['broadcaster'], mode: 'any' }], actions: acts };
                items.push({ category: 'timers', source: b.source, kind: 'timer_action', sourceId: t.sourceId, name: `Timer: ${t.name}`, status: 'changed', sourceOn: t.enabled !== false,
                    why: [`Runs from the "${t.name}" timer; you can also run it with !timer-${slug} (broadcaster only)`], gaps: [], target: { system: 'automation', draft } });
                timer.automationRef = { source: b.source, kind: 'timer_action', sourceId: t.sourceId };
                why.push(acts.length === 1 && acts[0].type === 'stream.say' ? 'It is sent from your own account, so the timer runs an automation with "Send a chat message as you"' : 'It does more than send one line, so the timer runs an automation');
            }
            if (t.chatLines > 0) why.push(`Only after ${t.chatLines} chat lines (counted from the restart onwards)`);
            if (t.enabled === false) why.push(`It was switched off in ${SOURCE_LABEL[b.source] || b.source}, so the switchover leaves it off`);
            items.push({ ...base, status: why.length ? 'changed' : 'as_is', why: uniq(why), gaps, target: { system: 'bot_timer', timer } });
        }
    }

    // Power-up automations (bits.used, kind power_up): Twitch reports a power-up by kind, not by the custom power-up id
    // Streamer.bot keyed it on, so match it by its Bits cost when the definition is in the import.
    const powerUps = new Map();
    for (const b of bundles) for (const r of b.rewards || []) if (r.kind === 'power_up' && r.twitchId) powerUps.set(String(r.twitchId), r);
    for (const it of items) {
        if (it.kind !== 'power_up' || it.target?.system !== 'automation') continue;
        const src = bundles.find((b) => b.source === it.source)?.automations.find((a) => a.sourceId === it.sourceId);
        const def = src?.rewardId ? powerUps.get(String(src.rewardId)) : null;
        if (it.target.draft.trigger_config?.bitsKind === 'custom_power_up') {
            // Keyed by the custom power-up's id (EventSub custom_power_up.reward_id), the same id Firebot and Streamer.bot keep.
            it.why = uniq([...it.why, `Runs when the custom power-up ${def ? `"${def.title}" (${def.cost} Bits)` : 'with this id'} is used: matched by its id${def ? '' : ' (its definition is not in the import)'}`]);
        } else if (def && def.cost > 0) {
            it.target.draft.conditions = [...(it.target.draft.conditions || []), { type: 'amount', min: def.cost, max: def.cost, currency: 'bits' }];
            it.why = uniq([...it.why, `Matched by its Bits cost (${def.cost}): Twitch reports power-ups by kind, not by the "${def.title}" power-up's id`]);
        } else {
            it.why = uniq([...it.why, 'Its power-up is not in the import, so this runs on every power-up; add an amount condition with its Bits cost']);
        }
        if (it.status === 'as_is') it.status = 'changed';
    }

    // What each Streamer.bot action became: "Run action" and "Set action state" steps point at the action, whatever its trigger was.
    const actionItems = new Map();
    for (const b of bundles) for (const [rows, kinds] of [[b.commands, ['command']], [b.automations, null], [b.timers, ['timer_action', 'timer']]]) for (const x of rows || []) {
        if (x.actionId == null) continue;
        const key = `${b.source}|${x.actionId}`;
        const hits = items.filter((it) => it.source === b.source && String(it.sourceId) === String(x.sourceId) && (kinds ? kinds.includes(it.kind) : it.category === 'automations'));
        actionItems.set(key, [...(actionItems.get(key) || []), ...hits.map((item) => ({ item, steps: x.actions || [] }))]);
    }
    const refTo = (it) => ({ source: it.source, kind: it.kind, sourceId: it.sourceId });
    /** A step that points at another command or action of the old bot (_link) → the step that points at what it became, or null with a note. */
    function linkOne(s, notes) {
        const { _link: l, ...step } = s;
        const named = l.name ? ` ("${String(l.name).slice(0, 60)}")` : '';
        if (l.kind === 'command') {
            const hit = commandItems.find((ci) => ci.item.source === l.source && ci.cmd.sourceId === l.sourceId);
            const sys = hit?.item.target?.system;
            if (sys === 'automation') return s.type === 'command.state' ? { type: 'automation.state', state: s.state, _ref: refTo(hit.item) } : { ...step, _ref: refTo(hit.item) };
            if (sys === 'channel_command' && s.type === 'command.state') {
                const names = hit.item.target.names;
                if (names.length > 1) notes.push(`"Turn a channel command on or off" changes !${names[0]} only: its aliases are commands of their own here (add a step for each)`);
                return { ...step, command: names[0] };
            }
            notes.push(s.type === 'command.state' ? `A step that turned a command on or off${named} pointed at one that was not brought over, so it was left out`
                : 'A "run command" step pointed at a command that is not an automation here, so it was left out');
            return null;
        }
        const became = (actionItems.get(`${l.source}|${l.sourceId}`) || []).filter((x) => x.item.target);
        const hit = became.find((x) => x.item.target.system === 'automation')?.item;
        if (hit) {
            const conds = (hit.target.draft.conditions || []).map((c) => c.type);
            if (s.type === 'automation.run' && conds.length) notes.push(`"${hit.target.draft.name}" also checks its own conditions (${uniq(conds).join(', ').replace(/_/g, ' ')}) when another automation runs it; Streamer.bot did not`);
            return { ...step, _ref: refTo(hit) };
        }
        // It became a channel command or a timer of plain messages: there is nothing to run, so its one step is done here.
        const plain = became.find((x) => x.steps.length === 1);
        if (plain && s.type === 'automation.run') {
            notes.push(`The action it ran${named} became a ${plain.item.target.system === 'bot_timer' ? 'timer' : 'channel command'} here, so what that says is sent by this step`);
            return { ...plain.steps[0] };
        }
        const [sys, t] = [plain?.item.target.system, plain?.item.target];
        if (sys === 'channel_command') return { type: 'command.state', command: t.names[0], platform: 'all', state: s.state };
        if (sys === 'bot_timer') return { type: 'timer.state', timer: t.timer.name, state: s.state };
        notes.push(`${s.type === 'automation.state' ? 'A step that turned an action on or off' : 'A "Run action" step'}${named} was left out, because that action was not brought over`);
        return null;
    }

    // Link "send !cmd to chat" steps to what the command became.
    const linkSteps = (actions, notes) => mapSteps(actions, (s) => {
        if (s._link) return linkOne(s, notes);
        if ((s.type !== 'chat.send' && s.type !== 'stream.say') || !s._commandText) return s;
        const hit = commandByTrigger.get(s._commandText.toLowerCase());
        if (!hit) return s;
        const ci = commandItems.find((x) => x.cmd === hit.cmd);
        if (!ci) return s;
        if (ci.item.target?.system === 'automation') {
            notes.push(`Sending ${s._commandText} to chat became "Run another automation" (${ci.item.target.draft.name}), because CertiFried does not answer its own messages`);
            return { type: 'automation.run', _ref: { source: ci.item.source, kind: 'command', sourceId: hit.cmd.sourceId } };
        }
        if (['channel_command', 'readymade_reply'].includes(ci.item.target?.system)) {
            notes.push(`Sending ${s._commandText} to chat became that command's reply, because CertiFried does not answer its own messages`);
            return { type: 'chat.send', platform: s.platform || 'twitch', text: hit.cmd.actions[0].text };
        }
        return s;
    });
    for (const it of items) {
        if (it.target?.system !== 'automation') continue;
        if (it.target.trusted) continue; // built here like the Music page builds it (musicCommandDraft)
        const notes = [];
        it.target.draft.actions = linkSteps(it.target.draft.actions, notes);
        // YouTube API policy III.F.3.c: nothing imported gives points for a YouTube event (youtube/policy.js).
        if (youtubeOnlyTrigger(it.target.draft.trigger_type, it.target.draft.trigger_config)) {
            const d = dropRewardSteps(it.target.draft.actions);
            if (d.removed) {
                it.target.draft.actions = d.actions;
                notes.push('Its Give points or Set points steps were left out: YouTube viewers cannot be given points (YouTube API policy)');
            }
        }
        if (notes.length) { it.why = uniq([...it.why, ...notes]); if (it.status === 'as_is') it.status = 'changed'; }
        // The automations a step points at do not exist yet, and the check drops unknown fields: each _ref goes in as its number in
        // this list and comes back out of the checked steps.
        const refs = [];
        const numbered = mapSteps(it.target.draft.actions, ({ _ref, ...s }) => (_ref ? { ...s, automationId: refs.push(_ref) } : s));
        it.target.refs = refs;
        const check = checkAutomation({ ...it.target.draft, actions: numbered });
        if (!check.ok) {
            it.status = 'skipped';
            it.why = uniq([`It could not be converted: ${check.errors.slice(0, 3).join(' ')}`, ...it.why]);
            it.target = null;
            continue;
        }
        const actions = mapSteps(check.value.actions, (s) => (refs.length && 'automationId' in s ? { ...s, automationId: null, _ref: refs[s.automationId - 1] } : s));
        it.target.draft = { ...check.value, actions, name: it.target.draft.name, enabled: false };
    }

    // ── counters ──
    for (const b of bundles) {
        for (const c of b.counters || []) {
            const gaps = gapKeys(c.gaps);
            const why = leftOut(c.gaps);
            if (c.min != null || c.max != null) why.push('Its minimum and maximum are not kept');
            items.push({ category: 'counters', source: b.source, kind: 'counter', sourceId: c.sourceId, name: c.name, status: why.length ? 'changed' : 'as_is',
                why: [`Use it as {sdb:get:${c.key}}`, ...why], gaps, target: { system: 'variable', key: c.key, value: String(c.value) } });
        }
    }

    // ── rewards (definitions; deduplicated by Twitch id across sources) ──
    const seenRewards = new Map();
    for (const b of bundles) {
        for (const r of b.rewards || []) {
            const dupKey = r.twitchId || `${r.kind}:${r.title.toLowerCase()}`;
            if (seenRewards.has(dupKey)) { seenRewards.get(dupKey).why.push(`Also set up in ${SOURCE_LABEL[b.source]}`); continue; }
            const base = { category: 'rewards', source: b.source, kind: 'reward', sourceId: r.sourceId, name: r.title };
            let item;
            if (r.kind === 'auto') item = { ...base, status: 'skipped', why: ['A Twitch built-in reward: nothing to import'], gaps: [], target: null };
            else if (r.kind === 'power_up') item = { ...base, status: 'changed', why: ['Saved with the import. Power-ups cannot be recreated by an app; automations for it match power-ups by its Bits cost'], gaps: [], target: { system: 'reward_definition', definition: r } };
            else item = { ...base, status: 'changed', why: [`Saved with the import. It was made by ${r.createdBy}, so only that app can change it on Twitch; you can recreate it under CertiFried from this page`], gaps: [], target: { system: 'reward_definition', definition: r } };
            seenRewards.set(dupKey, item);
            items.push(item);
        }
    }

    // ── quotes, moderation, hotkeys, viewers ──
    for (const b of bundles) {
        // Quotes (W2.8, migration 475): into Community, Quotes, switched off until the streamer turns them on there.
        if (b.quotes?.length) items.push({ category: 'quotes', source: b.source, kind: 'quotes', sourceId: 'quotes', name: `${b.quotes.length} quotes`, status: 'changed', why: ['Imported switched off: chat sees them once you turn them on under Community, Quotes'], gaps: [], target: { system: 'quotes', quotes: b.quotes }, data: { quotes: b.quotes } });
        const m = b.moderation;
        if (m && (m.bannedWords.length || m.bannedRegex || m.urlModeration || m.emoteLimit != null)) {
            const why = [];
            const gaps = [];
            const words = pendingWords(m.bannedWords);
            if (words.list.length) {
                why.push(`${words.list.length} banned word${words.list.length === 1 ? '' : 's'}${m.bannedWordsOn ? ' (on in ' + (SOURCE_LABEL[b.source] || b.source) + ')' : ''}: saved as a pending list, not applied. Kick automod turns its word rule on as soon as it has words, so nothing is added until you press "Apply to Kick automod" on this page; Twitch blocked terms are not changed`);
            }
            if (words.dropped) why.push(`${words.dropped} banned word${words.dropped === 1 ? '' : 's'} with a comma left out: Kick automod's list is separated by commas`);
            if (m.bannedRegex) { why.push(`${m.bannedRegex} banned pattern${m.bannedRegex === 1 ? '' : 's'} left out. ${gapInfo('moderation.patterns').todo}`); gaps.push('moderation.patterns'); }
            if (m.urlModeration || m.urlAllowlist) { why.push(`The list of websites that may be linked was left out. ${gapInfo('moderation.urls').todo}`); gaps.push('moderation.urls'); }
            if (m.emoteLimit != null) { why.push(`The emote limit (${m.emoteLimit}) was not set. ${gapInfo('moderation.emotes').todo}`); gaps.push('moderation.emotes'); }
            items.push({ category: 'moderation', source: b.source, kind: 'moderation', sourceId: 'moderation', name: 'Chat moderation', status: words.list.length ? 'changed' : 'skipped', why, gaps: uniq(gaps),
                target: words.list.length ? { system: 'pending_words', words: words.list, wasOn: !!m.bannedWordsOn } : null, data: { bannedWords: m.bannedWords } });
        }
        for (const h of b.hotkeys || []) {
            items.push({ category: 'hotkeys', source: b.source, kind: 'hotkey', sourceId: h.sourceId, name: h.name || h.keys, status: 'skipped', why: [gapInfo('trigger.hotkey').todo], gaps: ['trigger.hotkey'], target: null });
        }
        // Wave H (gap #24): Nightbot regulars → the viewer group "regulars" (wave 4 groups; no special powers, automations use it).
        if (b.regulars?.length) {
            const rows = b.regulars.filter((r) => r.platform !== 'youtube');
            const yt = b.regulars.length - rows.length;
            const why = ['Regulars become the viewer group "regulars" (Viewer groups). A group gives nobody special powers: add an "In a group" condition to a command or automation to use it'];
            if (yt) why.push(`${yt} YouTube regular${yt === 1 ? '' : 's'} left out: YouTube names cannot be matched to an account`);
            items.push({ category: 'regulars', source: b.source, kind: 'regulars', sourceId: 'regulars', name: `${rows.length} regulars`, status: rows.length ? 'changed' : 'skipped',
                why, gaps: [], target: rows.length ? { system: 'viewer_group', group: 'regulars', rows } : null });
        }
        if (b.viewers?.count && b.viewers.byLogin) {
            const rows = b.viewers.rows || [];
            if (ctx.wantViewers && rows.length) {
                const why = [`Points and watch time go to Viewers. Importing the same file again replaces what the last import added instead of adding it twice`,
                    ...(b.viewers.notes || []), 'YouTube viewers are given no points', 'Viewers can see and delete their records through /privacy'];
                items.push({ category: 'viewers', source: b.source, kind: 'viewers', sourceId: 'viewers', name: `${rows.length} viewers`, status: 'changed',
                    why, gaps: [], target: { system: 'viewer_records_login', rows } });
            } else {
                items.push({ category: 'viewers', source: b.source, kind: 'viewers', sourceId: 'viewers', name: `${b.viewers.count} viewers`, status: 'skipped',
                    why: ['Not imported unless you tick Viewer stats'], gaps: [], target: null });
            }
        } else if (b.viewers?.count) {
            const rows = b.viewers.rows || [];
            if (ctx.wantViewers && rows.length) {
                const why = b.source === 'firebot'
                    ? ['Watch time, chat messages, points and first and last seen go to Viewers. Viewers not seen for over 400 days are left out (they would be deleted at once)']
                    : ['Names and last-seen dates go to Viewers (Streamer.bot keeps no watch time or message counts)'];
                if (b.viewers.settings) why.push('Your points name, earning and ranks are taken from Firebot unless you already saved Viewers settings');
                why.push(...(b.viewers.notes || []), 'Viewers can see and delete their records through /privacy');
                // A viewer the other upload saw more recently is kept even when this one last saw them long ago.
                const elsewhere = new Map();
                for (const ob of bundles) if (ob !== b) for (const r of ob.viewers?.rows || []) {
                    const t = r.lastSeen ? new Date(r.lastSeen).getTime() : 0;
                    if (t > (elsewhere.get(`${r.platform}:${r.id}`) || 0)) elsewhere.set(`${r.platform}:${r.id}`, t);
                }
                const out = elsewhere.size ? rows.map((r) => (elsewhere.has(`${r.platform}:${r.id}`) ? { ...r, seenElsewhere: elsewhere.get(`${r.platform}:${r.id}`) } : r)) : rows;
                items.push({ category: 'viewers', source: b.source, kind: 'viewers', sourceId: 'viewers', name: `${rows.length} viewers`, status: 'changed',
                    why, gaps: [], target: { system: 'viewer_records', rows: out, settings: b.viewers.settings || null } });
            } else {
                items.push({ category: 'viewers', source: b.source, kind: 'viewers', sourceId: 'viewers', name: `${b.viewers.count} viewers`, status: 'skipped',
                    why: ['Not imported unless you tick Viewer stats'], gaps: [], target: null });
            }
        }
        for (const m2 of b.media || []) media.push({ ...m2, source: b.source });
        if (b.obs) obs.push({ source: b.source, host: b.obs.host, port: b.obs.port });
        if (b.speech && Number.isFinite(b.speech.confidenceThreshold)) speech.push({ source: b.source, confidenceThreshold: b.speech.confidenceThreshold });
        for (const i of b.integrations || []) {
            const def = INTEGRATIONS[i.service] || { label: i.service, todo: 'Not available in CertiFried.', have: false };
            if (!checklist.some((c) => c.service === i.service)) checklist.push({ service: i.service, label: def.label, todo: def.todo, have: def.have, from: [SOURCE_LABEL[b.source]] });
            else checklist.find((c) => c.service === i.service).from.push(SOURCE_LABEL[b.source]);
        }
    }

    // Gap counts (owner's parity list): how often each unsupported feature was used, by source.
    const gaps = {};
    const bump = (key, source, name) => {
        const g = (gaps[key] ||= { key, ...gapInfo(key), count: 0, bySource: {}, examples: [] });
        g.count++;
        g.bySource[source] = (g.bySource[source] || 0) + 1;
        if (name && g.examples.length < 6 && !g.examples.includes(name)) g.examples.push(name);
    };
    for (const b of bundles) {
        for (const x of [...(b.commands || []), ...(b.automations || []), ...(b.timers || []), ...(b.counters || [])]) {
            if (covered.has(`${b.source}|${x.sourceId}`)) continue;
            for (const g of x.gaps || []) bump(g.gap, b.source, x.name);
        }
        for (const d of b.dropped || []) if (d.gap && !covered.has(`${b.source}|dropped:${d.name}`)) bump(d.gap, b.source, d.name);
        for (const x of [...(b.commands || []), ...(b.automations || []), ...(b.timers || [])]) for (const v of x.vars || []) {
            const key = /streamTitle|category|game/i.test(v) ? 'variable.stream_info' : /count|counter/i.test(v) ? 'command.use_count' : 'variable.other';
            bump(key, b.source, `${x.name} (${v})`);
        }
    }
    // The parsers do not tag these: moderation settings and hotkeys.
    for (const it of items) for (const g of it.gaps || []) if (it.kind === 'moderation' || it.kind === 'hotkey') bump(g, it.source, it.name);

    const counts = {};
    for (const it of items) {
        const c = (counts[it.category] ||= { as_is: 0, changed: 0, skipped: 0 });
        c[it.status]++;
    }
    return { items, checklist, obs, speech, media, gaps: Object.values(gaps).sort((a, b) => b.count - a.count), counts };
}

function automationReason(reason) {
    switch (reason) {
        case 'pattern trigger': return 'It is a stream bot automation because it is triggered by a pattern';
        case 'not one reply': return 'It is a stream bot automation because it does more than send one reply';
        case 'roles': return 'It is a stream bot automation because only VIPs or subscribers may use it';
        case 'regulars': return 'It is a stream bot automation because only regulars may use it';
        case 'prefix': return 'It is a stream bot automation because it does not start with !';
        case 'name': return 'It is a stream bot automation because its name has characters channel commands do not allow';
        case 'variables': return 'It is a stream bot automation because it uses variables channel commands do not have';
        case 'length': return 'It is a stream bot automation because its reply is longer than 500 characters';
        default: return '';
    }
}

export { strip as stripPrivate };
export default { buildPlan, checkAutomation, automationName, SOURCE_LABEL };
