/*
 * Stream bot import: Mix It Up. Its command editor has Export, which saves one command as a .miucommand file. That file is the
 * command object written with Json.NET and type names (TypeNameHandling.Objects): every object carries
 * "$type": "MixItUp.Base.Model.<...>.<Class>, MixItUp.Base", enums are numbers, and lists are plain arrays.
 *
 *   isMixItUp(obj)                         a command object by its "$type", or by the "$type" of its actions
 *   parseMixItUp({ commands: [{ file, obj }] }) → bundle (same shape as firebot.js; source 'mixitup')
 *   convertActions(actions, ctx, depth)    → { actions, gaps, notes, vars, media }
 *   classOf('Ns.Class, Assembly')          → 'Class'
 *
 * Read from Mix It Up's public source (MixItUp.Base): Model/Commands (CommandModelBase, ChatCommandModel), Model/Actions
 * (ActionModelBase and the action classes named below), Model/Requirements, Model/User/UserRoles and
 * Util/SpecialIdentifierStringBuilder. Field names below are the [DataMember] names of those classes.
 *
 * Only chat commands come over (ChatCommandModel, UserOnlyChatCommandModel). An action is told apart by the class in its "$type";
 * the number in its "Type" is not used, because Mix It Up's own source says saved numbers can be wrong and the class decides.
 * What has an equal here becomes a step: chat messages and whispers, waits, counters, one random pick, groups, sounds, speech,
 * moderation and a points change for one viewer. Everything else is listed for the command as left out (catalog.js); nothing is
 * dropped without a line and nothing is guessed. A command of another kind (event, timer, action group, channel points, game ...)
 * is listed as skipped with the reason.
 *
 * Limits: one automation holds LIMITS.steps steps (actions.js), choices included, so that many steps of a command are read and the
 * rest are counted and reported as left out. Who may use a command is never widened by a file that cannot be read: only a command
 * with no requirements at all is for everyone; a requirement that is there and cannot be read leaves the command with the streamer.
 *
 * Not in a .miucommand file, so never imported: counter numbers, currency names and amounts, cooldown group lengths, the viewer a
 * "user only" command belongs to (it is a Mix It Up number), and the commands a Command action points at.
 */
import { translateMixItUp, slugKey } from './variables.js';
import { emptyBundle, str, num, REPLY_MAX } from './bot-common.js';
import { stripSecrets } from './secrets.js';
import { emoteOnly } from './firebot.js';
import { LIMITS } from '../actions.js';

/** A list as Json.NET writes it: a plain array, or { "$values": [...] } when arrays carry type names too. */
const arr = (v) => (Array.isArray(v) ? v : Array.isArray(v?.$values) ? v.$values : []);
const uniq = (a) => [...new Set(a)];
const base = (p) => String(p || '').split(/[\\/]/).pop();
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EMPTY_ID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
/** A Guid that points at something (Guid.Empty and a missing value do not). */
const hasId = (v) => { const s = String(v ?? '').trim(); return !!s && !EMPTY_ID.test(s); };

/** The class of a Json.NET type name: "MixItUp.Base.Model.Actions.ChatActionModel, MixItUp.Base" → "ChatActionModel". */
export function classOf(type) {
    if (typeof type !== 'string') return '';
    const head = type.slice(0, 300).split(/[,`[]/, 1)[0].trim();
    const last = head.split('.').pop() || '';
    return /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(last) ? last : '';
}
/** "ExternalProgram" → "External Program". */
const words = (name) => String(name || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').slice(0, 60);

/** An enum value as written (a number; a name when a file was saved with names) → its name, or null. */
function enumName(v, names) {
    if (typeof v === 'number' || /^\d{1,9}$/.test(String(v ?? '').trim())) return names[Number(v)] ?? null;
    const s = String(v ?? '').trim().toLowerCase();
    return Object.values(names).find((n) => n.toLowerCase() === s) ?? null;
}
const seq = (...names) => Object.freeze(Object.fromEntries(names.map((n, i) => [i, n])));

// Enums, in the order and with the numbers of the source.
const COMMAND_TYPES = Object.freeze({ 0: 'Custom', 1: 'Chat', 2: 'Event', 3: 'Timer', 4: 'ActionGroup', 5: 'Game', 6: 'Remote', 7: 'TwitchChannelPoints', 8: 'PreMade',
    9: 'StreamlootsCard', 10: 'Webhook', 11: 'TrovoSpell', 12: 'TwitchBits', 13: 'CrowdControlEffect', 14: 'KickChannelPoints', 15: 'KickKicks', 16: 'TwitchCustomPowerUp',
    17: 'VeloraChannelPoints', 18: 'VPZoneChannelPoints', 19: 'AltStreamChannelPoints', 1000: 'UserOnlyChat' });
export const MIXITUP_ROLES = Object.freeze({ 0: 'Banned', 100: 'User', 200: 'TwitchAffiliate', 250: 'TwitchPartner', 300: 'Follower', 301: 'YouTubeSubscriber', 400: 'Regular',
    500: 'TwitchVIP', 501: 'KickVIP', 502: 'KickOG', 503: 'VeloraVIP', 504: 'VPZonePlus', 505: 'VPZoneFounder', 506: 'VPZoneAmbassador', 600: 'Subscriber', 601: 'YouTubeMember',
    701: 'TwitchGlobalMod', 751: 'TwitchStaff', 800: 'Moderator', 850: 'TwitchChannelEditor', 900: 'Streamer' });
const PLATFORMS = Object.freeze({ 0: 'None', 2: 'Twitch', 3: 'YouTube', 7: 'Kick', 99999: 'All' });
const COOLDOWN_TYPES = seq('Standard', 'PerPerson', 'Group', 'PerPersonGroup');
const CURRENCY_NEEDS = seq('RequiredAmount', 'MinimumOnly', 'MinimumAndMaximum');
const COUNTER_TYPES = seq('Update', 'Reset', 'Set');
const SOUND_TYPES = seq('PlaySound', 'StopAllSounds');
const MODERATION_TYPES = seq('TimeoutUser', 'PurgeUser', 'ClearChat', 'BanUser', 'UnbanUser', 'ModUser', 'UnmodUser', 'AddModerationStrike', 'RemoveModerationStrike',
    'EnableChat', 'DisableChat', 'ResetModerationStrikes');
const CONSUMABLE_TYPES = seq('AddToUser', 'SubtractFromUser', 'AddToSpecificUser', 'AddToAllChatUsers', 'SubtractFromSpecificUser', 'SubtractFromAllChatUsers',
    'ResetForAllUsers', 'ResetForUser');

// ── who may use it ──────────────────────────────────────────────────────────────────────────

const ROLE_WORDS = Object.freeze({ TwitchAffiliate: 'Twitch affiliates', TwitchPartner: 'Twitch partners', Follower: 'followers', YouTubeSubscriber: 'YouTube subscribers',
    Regular: 'regulars', KickOG: 'Kick OGs', VeloraVIP: 'Velora VIPs', VPZonePlus: 'VPZone Plus viewers', VPZoneFounder: 'VPZone founders', VPZoneAmbassador: 'VPZone ambassadors',
    TwitchGlobalMod: 'Twitch global moderators', TwitchStaff: 'Twitch staff', TwitchChannelEditor: 'your channel editors' });
/** A role picked from Mix It Up's list of several roles: the viewer must have that very role. */
const EXACT = Object.freeze({ Streamer: 'broadcaster', Moderator: 'moderator', TwitchVIP: 'vip', KickVIP: 'vip', Subscriber: 'subscriber', YouTubeMember: 'subscriber' });
const ABOVE_VIP = Object.freeze(['subscriber', 'moderator', 'broadcaster']);
const FROM_VIP = Object.freeze(['vip', ...ABOVE_VIP]);
/**
 * A single role is a lowest role in Mix It Up: every role with a higher number may use the command too (UserV2ViewModel.MeetsRole).
 * A role condition here names roles one by one, so the roles above are written out. A role with no equal here is never opened to
 * everyone: the command stays with the roles above it that do exist, and the line says so.
 */
const AT_LEAST = Object.freeze({
    Banned: [], User: [],
    TwitchAffiliate: FROM_VIP, TwitchPartner: FROM_VIP, Follower: FROM_VIP, YouTubeSubscriber: FROM_VIP,
    TwitchVIP: FROM_VIP, KickVIP: FROM_VIP,
    KickOG: ABOVE_VIP, VeloraVIP: ABOVE_VIP, VPZonePlus: ABOVE_VIP, VPZoneFounder: ABOVE_VIP, VPZoneAmbassador: ABOVE_VIP,
    Subscriber: ABOVE_VIP, YouTubeMember: ABOVE_VIP,
    TwitchGlobalMod: ['moderator', 'broadcaster'], TwitchStaff: ['moderator', 'broadcaster'], Moderator: ['moderator', 'broadcaster'],
    TwitchChannelEditor: ['broadcaster'], Streamer: ['broadcaster'],
});
const ROLE_NAMES = Object.freeze({ vip: 'VIPs', subscriber: 'subscribers', moderator: 'moderators', broadcaster: 'you' });
const andList = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0] || '');

function readRole(r, out) {
    const picked = arr(r.UserRoleList);
    let named = [];
    if (r.UserRoleList != null && !Array.isArray(r.UserRoleList) && !Array.isArray(r.UserRoleList?.$values)) {
        // A list of roles that is there and is no list: nobody can say who it let in.
        out.unread = true;
    } else if (picked.length) {
        named = picked.map((v) => enumName(v, MIXITUP_ROLES));
        if (named.some((n) => n === 'User' || n === 'Banned')) named = [];
        else {
            const unread = picked.filter((v, i) => !named[i]);
            const noEqual = uniq(named.filter((n) => n && !EXACT[n]));
            for (const n of named) if (n && EXACT[n]) out.roles.add(EXACT[n]);
            if (noEqual.length) {
                const who = andList(noEqual.map((n) => ROLE_WORDS[n] || words(n)));
                out.notes.push(`Mix It Up also let ${who} use it. CertiFried has no role for them, so they were left out of the role condition`);
                out.restrictedTo.add(who);
            }
            if (unread.length) { out.notes.push('One of its roles could not be read and was left out of the role condition'); out.restrictedTo.add('a role that could not be read'); }
            // Nothing readable was left: never open it to everyone.
            if (!out.roles.size) out.roles.add('broadcaster');
        }
    } else {
        // Mix It Up writes the role as a number every time. A role that is missing, empty or unknown is never read as "everyone".
        const lowest = r.UserRole == null ? null : enumName(r.UserRole, MIXITUP_ROLES);
        named = [lowest];
        if (!lowest) {
            out.roles.add('broadcaster');
            out.onlyYou = true;
            out.notes.push(r.UserRole == null ? 'Its lowest role is not in the file, so here only you can use it: change the role condition'
                : `Its lowest role (${str(r.UserRole, 20)}) could not be read, so here only you can use it: change the role condition`);
            out.restrictedTo.add('a role that could not be read');
        } else if (lowest === 'Regular') {
            // Same as Nightbot's regulars (mapper.js): the viewer group "regulars" when there is one, else moderators and VIPs.
            out.regulars = true;
            for (const x of ['moderator', 'vip']) out.roles.add(x);
        } else {
            for (const x of AT_LEAST[lowest]) out.roles.add(x);
            if (ROLE_WORDS[lowest]) {
                const kept = andList(AT_LEAST[lowest].map((x) => ROLE_NAMES[x]));
                out.notes.push(`Mix It Up let ${ROLE_WORDS[lowest]} and every role above them use it. CertiFried has no role for ${ROLE_WORDS[lowest]}, so here it is for ${kept}`);
                out.restrictedTo.add(ROLE_WORDS[lowest]);
            }
        }
    }
    const tier = Math.round(num(r.SubscriberTier, 1));
    if (tier > 1 && named.some((n) => n === 'Subscriber' || n === 'YouTubeMember')) out.notes.push(`It needed a tier ${tier} subscription; here any subscriber may use it`);
    if (str(r.PatreonBenefitID, 80)) out.notes.push('Patreon supporters with a certain benefit could also use it; that was not kept');
    if (str(r.YouTubeMembershipLevelID, 80)) out.notes.push('YouTube members of a certain level could also use it; that was not kept');
    const platform = r.StreamingPlatform == null ? 'All' : enumName(r.StreamingPlatform, PLATFORMS);
    if (platform === 'Twitch' || platform === 'YouTube' || platform === 'Kick') out.platforms = [platform.toLowerCase()];
    else if (platform !== 'All' && platform !== 'None') out.notes.push(`It only answered on one streaming platform (number ${str(r.StreamingPlatform, 20)}) that CertiFried does not serve; here it answers wherever your bot is`);
}

/**
 * A command's Requirements ({ Requirements: [ ... ] }, RequirementsSetModel) → who may use it, cooldowns, and what was not kept.
 * args: lower-case argument name → its place, for an Arguments requirement that gives its arguments names ($name in texts).
 */
export function readRequirements(set) {
    const out = { roles: new Set(), regulars: false, platforms: null, cooldown: { global: 0, user: 0 }, notes: [], gaps: [], restrictedTo: new Set(), args: new Map(), deleteMessage: false,
        unread: false, onlyYou: false };
    // No requirements at all (the field is not there): everyone. Anything that is there and cannot be read is not "everyone".
    if (set === undefined) return out;
    const isList = (v) => Array.isArray(v) || Array.isArray(v?.$values);
    // The set object of the source, or the list on its own.
    const list = isList(set) ? arr(set) : (set && typeof set === 'object' && isList(set.Requirements) ? arr(set.Requirements) : null);
    if (!list) out.unread = true;
    for (const r of list || []) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) { out.unread = true; continue; }
        let kind = classOf(r.$type).replace(/RequirementModel$/, '');
        // No type name, or one that is no requirement's: told by its fields when they are a role's, otherwise unread.
        if (!/RequirementModel$/.test(classOf(r.$type)) || !kind) {
            if ('UserRole' in r || 'UserRoleList' in r) kind = 'Role';
            else { out.unread = true; continue; }
        }
        switch (kind) {
            case 'Role': readRole(r, out); break;
            case 'Cooldown': {
                const type = r.Type == null ? 'Standard' : enumName(r.Type, COOLDOWN_TYPES);
                const seconds = Math.max(0, Math.round(num(r.IndividualAmount, 0)));
                const group = str(r.GroupName, 60);
                if ((type === 'Group' || type === 'PerPersonGroup') && group) {
                    out.notes.push(`It shared the cooldown group "${group}" with other commands. How long that cooldown is, is kept in Mix It Up's settings and not in the file, so it has no cooldown here: add one before you turn it on`);
                } else if (!type) {
                    out.notes.push('Its cooldown is of a kind that could not be read, so it has no cooldown here');
                } else if (type === 'PerPerson' || type === 'PerPersonGroup') out.cooldown.user = Math.max(out.cooldown.user, seconds);
                else out.cooldown.global = Math.max(out.cooldown.global, seconds);
                break;
            }
            case 'Currency': {
                if (!hasId(r.CurrencyID)) break;
                const need = r.RequirementType == null ? 'RequiredAmount' : enumName(r.RequirementType, CURRENCY_NEEDS);
                const min = Math.max(0, Math.round(num(r.MinAmount, 0)));
                out.gaps.push({ gap: 'currency.cost', detail: 'Mix It Up currency requirement' });
                out.notes.push(need === 'RequiredAmount' ? `It cost ${min} of a Mix It Up currency each time; that price was not kept`
                    : `It needed at least ${min} of a Mix It Up currency${need === 'MinimumAndMaximum' ? ` and at most ${Math.max(0, Math.round(num(r.MaxAmount, 0)))}` : ''}; that limit was not kept`);
                out.restrictedTo.add('viewers with enough points');
                break;
            }
            case 'Rank':
                if (!hasId(r.RankSystemID)) break;
                out.notes.push(`It needed a Mix It Up rank${str(r.RankName, 40) ? ` ("${str(r.RankName, 40)}")` : ''}. CertiFried has no ranks, so that limit was not kept`);
                out.restrictedTo.add('viewers of some ranks');
                break;
            case 'Inventory':
                if (!hasId(r.InventoryID)) break;
                out.notes.push('It needed an item from a Mix It Up inventory. CertiFried has no inventories, so that limit was not kept');
                out.restrictedTo.add('viewers with an inventory item');
                break;
            case 'Threshold': {
                const n = Math.round(num(r.Amount, 0));
                if (n <= 0) break;
                const s = Math.round(num(r.TimeSpan, 0));
                out.notes.push(`It only ran once ${n} viewers had used it${s > 0 ? ` within ${s} seconds` : ''}; that was not kept, so here it runs every time`);
                break;
            }
            case 'Arguments': {
                const items = arr(r.Items).filter((x) => x && typeof x === 'object').slice(0, 20);
                if (!items.length) break;
                const usage = items.map((x) => (x.Optional === true ? `[${str(x.Name, 30)}]` : `<${str(x.Name, 30)}>`)).join(' ');
                out.notes.push(`Mix It Up checked the words typed after it (${usage}) and refused the command when they did not fit; that check was not kept`);
                if (r.AssignToSpecialIdentifiers === true) {
                    items.forEach((x, i) => {
                        // SpecialIdentifierStringBuilder.ConvertToSpecialIdentifier: letters and digits only, lower case.
                        const key = String(x.Name ?? '').trim().replace(/[^\p{L}\p{Nd}]/gu, '').toLowerCase();
                        if (key && i < 9 && !out.args.has(key)) out.args.set(key, i + 1);
                    });
                }
                break;
            }
            case 'Settings':
                if (r.DeleteChatMessageWhenRun === true) out.deleteMessage = true;
                break;
            default:
                // A kind this import does not know may be the one that kept viewers out, so it is not dropped and the command opened.
                out.onlyYou = true;
                out.notes.push(`CertiFried has no ${words(kind).toLowerCase()} requirement, and what it asked for is not known, so here only you can use it: change the role condition before you turn it on`);
                out.restrictedTo.add('a requirement CertiFried does not have');
        }
    }
    if (out.unread) {
        out.notes.push('One of its requirements could not be read, so here only you can use it: change the role condition before you turn it on');
        out.restrictedTo.add('a requirement that could not be read');
    }
    if (out.unread || out.onlyYou) {
        // Whatever else was read, the part that was not might have been the one that kept viewers out.
        out.roles = new Set(['broadcaster']);
        out.regulars = false;
    }
    return out;
}

// ── actions ─────────────────────────────────────────────────────────────────────────────────

function merge(into, from) {
    // One by one: a list of many thousands spread into one push() is more arguments than a call can take.
    for (const k of ['gaps', 'notes', 'vars', 'media']) for (const x of from[k]) into[k].push(x);
}

/**
 * A line the chat connection would send as a command and not as a message. CertiFried's Twitch bot sends through tmi.js, whose say()
 * treats every line that starts with "/", a backslash, or one "." as a command (services/certifried-bot/twitch-client.js). So any
 * such line is left out and listed, whatever the command is.
 */
const COMMAND_LINE = /^\s*(?:[/\\]|\.(?!\.))/;
const ME = /^\s*[/.\\]me\s+/i;

/**
 * Convert a list of Mix It Up actions. Returns { actions, gaps: [{ gap, detail, what }], notes, vars, media }.
 * ctx: { counters: Map<lower-case counter name, storage key>, args: Map<lower-case argument name, place>, stripped: how many values
 * were taken out of the file as credentials, budget: { left, over } } (translateMixItUp). Use one ctx object for one command: the
 * budget (how many more steps are read, LIMITS.steps to start with) and the name table are kept with it.
 */
export function convertActions(actions, ctx = {}, depth = 0) {
    const out = { actions: [], gaps: [], notes: [], vars: [], media: [] };
    const budget = ctx.budget || (ctx.budget = { left: LIMITS.steps, over: 0 });
    const tr = (t, max = REPLY_MAX) => {
        const r = translateMixItUp(str(t, max), ctx);
        for (const x of r.unsupported) out.vars.push(x);
        for (const x of r.changes) out.notes.push(x);
        return r.text;
    };
    const gap = (key, what) => out.gaps.push({ gap: key, detail: `Mix It Up action ${what}`, what });
    for (const a of arr(actions)) {
        if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
        // Every step read counts, a choice of a random step too, the way an automation counts its steps. Past the limit they are only counted.
        if (budget.left <= 0) { budget.over++; continue; }
        budget.left--;
        const cls = classOf(a.$type);
        const kind = cls.replace(/ActionModel$/, '');
        const label = words(kind);
        if (!/ActionModel$/.test(cls) || !kind) { gap('step.unread', cls ? words(cls) : 'A step whose kind is not in the file'); continue; }
        if (a.Enabled === false) { out.notes.push(`A turned-off ${label} step was left out`); continue; }
        switch (kind) {
            case 'Chat': {
                if (a.ChatText == null) {
                    // No text in the file. A text that looked like a key or password is taken out before this runs, so say that only
                    // when something was taken out of this file.
                    out.notes.push(ctx.stripped > 0 ? 'A chat message had no text and was left out. Something in this file looked like a key or password and was taken out, which may be why'
                        : 'A chat message with no text was left out');
                    break;
                }
                const whole = String(a.ChatText ?? '').trim();
                const raw = str(whole, REPLY_MAX);
                if (whole.length > REPLY_MAX) out.notes.push(`Only the first ${REPLY_MAX} characters of a message were taken over`);
                if (a.IsWhisper === true) {
                    const message = tr(raw);
                    const to = tr(a.WhisperUserName, 200).trim();
                    if (message.trim()) out.actions.push({ type: 'chat.whisper', to: to === '{user.name}' ? '' : to, message });
                    else out.notes.push('A whisper with no text was left out');
                    break;
                }
                // "/me" first, then look at what is left: "/me /ban somebody" must not come out as the chat line "/ban somebody".
                const said = raw.replace(ME, '');
                if (/^\s*[/.\\]clear\s*$/i.test(said)) { out.actions.push({ type: 'chat.clear' }); out.notes.push('"/clear" in chat became the Clear chat step'); break; }
                if (COMMAND_LINE.test(said)) { gap('chat.slash', label); break; }
                const text = tr(said);
                if (!text.trim()) { out.notes.push('A chat message with no text was left out'); break; }
                // "Send as streamer": a line another bot acts on (!roll ...) or a line of only emotes must come from the streamer's own
                // account, as in firebot.js. Any other line is sent by CertiFried's bot, and the line says so.
                if (a.SendAsStreamer === true && (/^\s*!/.test(text) || emoteOnly(text))) {
                    out.actions.push({ type: 'stream.say', text, ...(/^!\S+$/.test(text.trim()) ? { _commandText: text.trim() } : {}) });
                    out.notes.push('Mix It Up sent this as you (the streamer account), so it is sent as you: "Send a chat message as you" (re-approve Twitch on Connections once)');
                    break;
                }
                out.actions.push({ type: 'chat.send', platform: 'event', text });
                if (a.SendAsStreamer === true) out.notes.push('Mix It Up sent a message from your own account; here CertiFried\'s bot sends it');
                break;
            }
            case 'Wait': {
                const v = String(a.Amount ?? '').trim();
                if (v === '' || /^0+(\.0+)?$/.test(v)) { out.notes.push('A wait of no time was left out'); break; }
                if (!/^\d{1,6}(\.\d{1,3})?$/.test(v)) { gap('step.unread', 'Wait (its time is worked out when it runs)'); break; }
                const s = Number(v);
                out.actions.push({ type: 'delay', seconds: Math.min(600, Math.max(0.1, Math.round(s * 10) / 10)) });
                if (s > 600) out.notes.push(`A ${s}-second wait was shortened to 600 seconds`);
                break;
            }
            case 'Counter': {
                const name = str(a.CounterName, 100);
                const key = ctx.counters?.get(name.toLowerCase()) || null;
                if (!key) { out.notes.push('A counter step named no counter, so it was left out'); break; }
                const mode = a.ActionType == null ? 'Update' : enumName(a.ActionType, COUNTER_TYPES);
                const v = String(a.Amount ?? '').trim();
                if (mode === 'Reset') out.actions.push({ type: 'variable.set', scope: 'channel', key, value: '0' });
                else if (mode === 'Set' && /^-?\d{1,9}$/.test(v)) out.actions.push({ type: 'variable.set', scope: 'channel', key, value: String(Number(v)) });
                else if (mode === 'Update' && /^[+-]?\d{1,4}$/.test(v) && Math.abs(Number(v)) <= 1000) out.actions.push({ type: 'variable.increment', scope: 'channel', key, by: Number(v) });
                else { gap('variable.argument', `Counter "${name.slice(0, 40)}" (not a whole number from -1000 to 1000)`); break; }
                out.notes.push(`The counter "${name}" became the channel value {sdb:get:${key}}. Its number is kept in Mix It Up's settings and is not in the file, so it starts empty here`);
                break;
            }
            case 'Random': {
                if (depth >= 2) { gap('step.unread', 'Random (inside too many other steps)'); break; }
                if (String(a.Amount ?? '').trim() !== '1') { gap('step.unread', 'Random (more than one pick at a time)'); break; }
                const on = arr(a.Actions).filter((x) => x && typeof x === 'object' && !Array.isArray(x) && x.Enabled !== false);
                if (on.length > 10) { gap('step.unread', 'Random (more than 10 choices)'); break; }
                const branches = [];
                for (const x of on) {
                    const sub = convertActions([x], ctx, depth + 1);
                    merge(out, sub);
                    if (sub.actions.length) branches.push({ weight: 1, actions: sub.actions });
                }
                if (branches.length && branches.length < on.length) out.notes.push(`${on.length - branches.length} of its ${on.length} random choices could not be brought over, so the others come up more often`);
                if (a.PersistNoDuplicates === true && branches.length >= 2) out.notes.push('Mix It Up let every choice have its turn before one came again; here each run picks at random');
                if (branches.length >= 2) out.actions.push({ type: 'random', branches });
                else if (branches.length === 1) for (const s of branches[0].actions) out.actions.push(s);
                break;
            }
            case 'Group': {
                if (depth >= 3) { gap('step.unread', 'Group (inside too many other steps)'); break; }
                const inner = convertActions(a.Actions, ctx, depth + 1);
                merge(out, inner);
                for (const s of inner.actions) out.actions.push(s);
                break;
            }
            case 'Sound': {
                const mode = a.ActionType == null ? 'PlaySound' : enumName(a.ActionType, SOUND_TYPES);
                if (mode === 'StopAllSounds') { out.actions.push({ type: 'sound.stop' }); break; }
                if (mode !== 'PlaySound') { gap('step.unread', label); break; }
                const file = str(a.FilePath, 500);
                // Several files with | between them: Mix It Up plays one of them at random (RandomHelper).
                if (file.includes('|')) { gap('sound.folder', label); break; }
                if (/\$[A-Za-z]/.test(file)) { gap('step.unread', 'Sound (its file is worked out when it runs)'); break; }
                let sound = '';
                if (/^https:\/\//i.test(file)) sound = file;
                else if (file) { sound = base(file).replace(/\.[a-z0-9]{2,4}$/i, '').slice(0, 80); out.media.push({ path: file, kind: 'sound' }); }
                if (!sound) { out.notes.push('A sound step had no file, so it was left out'); break; }
                out.actions.push({ type: 'sound.play', sound, volume: Math.min(100, Math.max(0, Math.round(num(a.VolumeScale, 100)))), mode: 'overlap' });
                if (a.WaitForFinish === true) out.notes.push('Mix It Up waited for the sound to end. Here the next step starts at once: add a Wait step if it has to wait');
                break;
            }
            case 'TextToSpeech': {
                const text = tr(a.Text, 500).trim();
                if (!text) { gap('tts.speak', label); break; }
                out.actions.push({ type: 'tts.say', text, voice: '', dropCommand: 'yes' });
                out.notes.push('Mix It Up spoke this with a voice set in Mix It Up; here it is the default voice (pick one in the step)');
                break;
            }
            case 'Moderation': {
                const mode = enumName(a.ActionType ?? 0, MODERATION_TYPES);
                if (mode === 'ClearChat') { out.actions.push({ type: 'chat.clear' }); break; }
                if (!['TimeoutUser', 'PurgeUser', 'BanUser', 'UnbanUser', 'ModUser', 'UnmodUser'].includes(mode)) { gap('step.unread', mode ? `Moderation (${words(mode).toLowerCase()})` : label); break; }
                // No name: Mix It Up acts on the viewer who ran the command (ModerationActionModel).
                const viewer = tr(a.TargetUsername, 200).trim();
                const who = { platform: 'event', ...(!viewer || viewer === '{user.name}' ? { who: 'event', viewer: '' } : { who: 'named', viewer }) };
                const reason = { reason: tr(a.ModerationReason, 500) };
                if (mode === 'TimeoutUser') {
                    const t = String(a.TimeoutAmount ?? '').trim();
                    if (!/^\d{1,8}$/.test(t) || Number(t) <= 0) { gap('mod.timeout', 'Moderation (a time-out whose length is worked out when it runs)'); break; }
                    out.actions.push({ type: 'mod.timeout', ...who, seconds: Math.min(1209600, Math.max(1, Number(t))), ...reason });
                } else if (mode === 'PurgeUser') out.actions.push({ type: 'mod.purge', ...who });
                else if (mode === 'BanUser') out.actions.push({ type: 'mod.ban', ...who, ...reason });
                else if (mode === 'UnbanUser') out.actions.push({ type: 'mod.unban', ...who });
                else out.actions.push({ type: 'mod.moderator', ...who, change: mode === 'UnmodUser' ? 'remove' : 'add' });
                break;
            }
            case 'Consumables': {
                // One viewer's currency → Give / Take points, as firebot.js does. Inventories, stream passes, resets, transfers and
                // changes for everyone have no equal.
                const mode = enumName(a.ActionType ?? 0, CONSUMABLE_TYPES);
                if (hasId(a.InventoryID) || hasId(a.StreamPassID) || !hasId(a.CurrencyID)) { gap('currency.other', hasId(a.InventoryID) ? 'Inventory item change' : hasId(a.StreamPassID) ? 'Stream pass change' : label); break; }
                if (mode === 'AddToAllChatUsers' || mode === 'SubtractFromAllChatUsers') { gap('currency.bulk', label); break; }
                const give = mode === 'AddToUser' || mode === 'AddToSpecificUser';
                const take = mode === 'SubtractFromUser' || mode === 'SubtractFromSpecificUser';
                if ((!give && !take) || a.DeductFromUser === true) { gap('currency.other', a.DeductFromUser === true ? 'Currency transfer between two viewers' : `Currency (${mode ? words(mode).toLowerCase() : 'a change that could not be read'})`); break; }
                const amount = tr(a.Amount, 200).trim();
                if (!amount) { gap('currency.change', label); break; }
                const named = mode === 'AddToSpecificUser' || mode === 'SubtractFromSpecificUser';
                // No name on a "specific user" step: Mix It Up uses the command's target, the first word typed or else the viewer.
                const viewer = named ? (tr(a.Username, 200).trim() || '{touser}') : '';
                const self = !named || viewer === '{user.name}';
                out.actions.push({ type: give ? 'points.add' : 'points.remove', who: self ? 'event' : 'named', viewer: self ? '' : viewer, amount });
                out.notes.push('A Mix It Up currency change became a points step (Viewers). CertiFried has one points currency for each channel, and the file does not say which currency it was: check it before you turn it on');
                break;
            }
            case 'Overlay': gap('overlay.other', label); break;
            case 'ExternalProgram': gap('program.run', label); break;
            case 'Script': gap('code', label); break;
            case 'Conditional': case 'Repeat': gap('flow.conditional', label); break;
            case 'Command': gap('command.other', label); break;
            case 'Discord': gap('discord.post', label); break;
            default: gap('step.unread', label);
        }
    }
    if (depth === 0 && budget.over > 0) {
        // No count of them: a step past the limit is not opened, so what it holds inside is not known.
        out.notes.push(`Only its first ${LIMITS.steps} steps were read, choices included, because one automation holds no more. The steps after them were left out`);
        budget.over = 0;
    }
    return out;
}

/** The counters the actions name (nested ones too): lower-case name → storage key. No more of them than steps are read. */
function counterNames(actions, into, depth = 0) {
    for (const a of arr(actions)) {
        if (into.size >= LIMITS.steps) break;
        if (!a || typeof a !== 'object') continue;
        if (classOf(a.$type) === 'CounterActionModel') {
            const name = str(a.CounterName, 100);
            const key = slugKey(name);
            if (name && key && !into.has(name.toLowerCase())) into.set(name.toLowerCase(), key);
        }
        if (depth < 8) counterNames(a.Actions, into, depth + 1);
    }
    return into;
}

// ── the parser ──────────────────────────────────────────────────────────────────────────────

const CMD_CLASS = /^MixItUp\.Base\.Model\.Commands\.[A-Za-z0-9_.]+/;
const ACTION_CLASS = /^MixItUp\.Base\.Model\.Actions\.[A-Za-z0-9_.]+/;

/** Is this the object of a .miucommand file? Told by its type name, or by the type names of its actions. */
export function isMixItUp(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (CMD_CLASS.test(String(obj.$type ?? ''))) return true;
    return ('Triggers' in obj || 'Requirements' in obj) && arr(obj.Actions).some((a) => ACTION_CLASS.test(String(a?.$type ?? '')));
}

/** Which page category a command that is not a chat command is listed under. */
function otherKind(kind) {
    if (kind === 'Timer') return 'timers';
    if (/ChannelPoints|PowerUp|Bits|Kicks/.test(kind)) return 'rewards';
    return kind === 'Custom' || kind === 'PreMade' || /Game/.test(kind) ? 'commands' : 'automations';
}

/** Alternatives for a pattern trigger that still fit the 200 characters a pattern may have. */
function fitPattern(list, wrap) {
    const kept = [];
    for (const t of list) {
        if (wrap([...kept, t]).length > 200) break;
        kept.push(t);
    }
    return kept;
}

/**
 * { commands: [{ file, obj }] } → bundle. obj is the parsed JSON of one .miucommand file. A second upload adds to the first
 * (index.js MERGEABLE): commands are told apart by their Mix It Up ID.
 */
export function parseMixItUp(input) {
    const commands = Array.isArray(input?.commands) ? input.commands : [];
    const bundle = emptyBundle('mixitup', 'miucommand');
    // One command for one id: the same file twice in a zip, or two commands with one id, would be two things under one name
    // when they are written (apply.js tells them apart by source id). The last one is used and the others are listed.
    const kept = new Map();
    const seenSkips = new Set();
    let copies = 0;
    for (const one of commands) {
        const cleaned = stripSecrets(one?.obj);
        bundle.stripped.fields += cleaned.stripped.fields;
        bundle.stripped.values += cleaned.stripped.values;
        const c = cleaned.value;
        if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
        const cls = classOf(c.$type);
        const type = enumName(c.Type, COMMAND_TYPES);
        const kind = cls ? cls.replace(/CommandModel(Base)?$/, '') : (type || '');
        const title = str(c.Name, 100) || str(base(one.file).replace(/\.miucommand$/i, ''), 100) || 'A command with no name';
        const id = hasId(c.ID) ? str(c.ID, 60) : `name:${title}`;
        const skip = (category, reason) => {
            const key = `${category}|${title}|${id}`;
            if (seenSkips.has(key)) return;
            seenSkips.add(key);
            bundle.dropped.push({ sourceId: `skipped:${id}`, category, name: title, detail: id, reason });
        };
        if (kind !== 'Chat' && kind !== 'UserOnlyChat') {
            skip(otherKind(kind), `Not imported: it is a Mix It Up ${kind ? `${words(kind).toLowerCase()} command` : 'command of a kind that is not in the file'}, and this import reads chat commands only`);
            continue;
        }
        const raw = uniq(arr(c.Triggers).map((t) => str(t, 100)).filter(Boolean)).slice(0, 50);
        if (!raw.length) { skip('commands', 'Not imported: it has no trigger, so nothing in chat would start it'); continue; }
        const notes = [];
        let triggers, regex = false;
        if (c.Wildcards === true) {
            // ChatCommandModel: the word anywhere in the message, between spaces, without the "!" ("(?:\s+|^)trigger(?:\s+|$)").
            const wrap = (alts) => `(?:\\s|^)(?:${alts.join('|')})(?:\\s|$)`;
            const kept = fitPattern(raw.map(escapeRe), wrap);
            if (!kept.length) { skip('commands', 'Not imported: its trigger is too long for a pattern trigger'); continue; }
            if (kept.length < raw.length) notes.push(`${raw.length - kept.length} of its triggers did not fit in the pattern and were left out`);
            triggers = [wrap(kept)];
            regex = true;
            notes.push('It answered when its word came anywhere in a message, so it became a pattern trigger');
        } else {
            const full = raw.map((t) => (c.IncludeExclamation === true ? `!${t}` : t));
            if (full.some((t) => /\s/.test(t))) {
                const wrap = (alts) => `^(?:${alts.join('|')})(?:\\s|$)`;
                const kept = fitPattern(full.map(escapeRe), wrap);
                if (!kept.length) { skip('commands', 'Not imported: its trigger is too long for a pattern trigger'); continue; }
                if (kept.length < full.length) notes.push(`${full.length - kept.length} of its triggers did not fit in the pattern and were left out`);
                triggers = [wrap(kept)];
                regex = true;
                notes.push('One of its triggers has a space in it, so it became a pattern trigger. Check {args} and {arg1} in its messages before you turn it on');
            } else triggers = full;
        }
        const name = c.Wildcards === true ? raw[0] : (c.IncludeExclamation === true ? `!${raw[0]}` : raw[0]);
        // A Requirements field that was in the file and is gone after the credentials were taken out is unreadable, not absent.
        const had = one.obj && typeof one.obj === 'object' && 'Requirements' in one.obj;
        const req = readRequirements('Requirements' in c ? c.Requirements : (had ? null : undefined));
        const ctx = { counters: counterNames(c.Actions, new Map()), args: req.args, stripped: cleaned.stripped.fields + cleaned.stripped.values,
            budget: { left: LIMITS.steps - (req.deleteMessage ? 1 : 0), over: 0 } };
        const conv = convertActions(c.Actions, ctx);
        if (kind === 'UserOnlyChat') {
            notes.push('In Mix It Up only one viewer could use it. The file names that viewer by a Mix It Up number and not by name, so here only you can use it: change the role condition before you turn it on');
            req.restrictedTo.add('one named viewer');
            req.roles = new Set(['broadcaster']);
            req.regulars = false;
        }
        const roles = [...req.roles];
        if (!roles.length && conv.actions.some((s) => s.type === 'chat.clear' || s.type.startsWith('mod.'))) {
            conv.notes.push('Anyone in chat could run this in Mix It Up, and here it really moderates your chat: check it before turning it on (add a role condition)');
        }
        const actions = [...conv.actions];
        if (req.deleteMessage && actions.length) {
            actions.unshift({ type: 'chat.delete' });
            notes.push('Mix It Up deleted the chat message that ran it, so the first step is "Delete the message that triggered this"');
        }
        if (kept.has(id)) {
            copies++;
            bundle.dropped.push({ sourceId: `duplicate:${id}:${copies}`, category: 'commands', name: kept.get(id).command.name, detail: `${id}#${copies}`,
                reason: 'Not imported twice: this upload has the same command more than once (the same Mix It Up ID, or no ID and the same name). The last one was used' });
        }
        kept.set(id, { command: {
            sourceId: id, name: str(name, 100), triggers, regex, anywhere: false, enabled: c.IsEnabled !== false, updatedAt: null,
            cooldown: req.cooldown, roles, actions, gaps: [...conv.gaps, ...req.gaps], notes: uniq([...notes, ...conv.notes, ...req.notes]), vars: uniq(conv.vars), uses: null,
            ...(req.platforms ? { platforms: req.platforms } : {}),
            ...(req.regulars ? { regulars: true } : {}),
            ...(req.restrictedTo.size ? { restricted: true, restrictedTo: [...req.restrictedTo].join(' and ') } : {}),
        }, media: conv.media.map((m) => ({ ...m, usedBy: str(name, 100) })) });
    }
    for (const { command, media } of kept.values()) {
        bundle.commands.push(command);
        for (const m of media) bundle.media.push(m);
    }
    return bundle;
}

export default { isMixItUp, parseMixItUp, convertActions, readRequirements, classOf, MIXITUP_ROLES };
