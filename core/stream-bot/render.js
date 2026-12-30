/*
 * Stream bot: action text through the custom-command template engine (core/custom-command-vars.js).
 *
 * The event's values are passed as variables, never spliced into the template, so a viewer's message or
 * name cannot add tokens. Stream-bot names are added with renderTemplate's `extraVars` option.
 *   {db:…}  per viewer   owner '<platform>:<viewer id>' (disabled when the event has no viewer id)
 *   {sdb:…} per channel  owner 'server'
 * in stream_bot_variables through store.variableStore. {api:…} goes through utils/safe-fetch.js with the
 * shared limiter keyed 'sb:<profile id>'.
 *
 * Also (2026-11-19): {stream.title} {stream.category} {stream.uptime} {stream.viewers} (stream-info.js, read only when the
 * text uses one, cached 60 s), {args.<name>} and step outputs such as {clip.url} (the run's own values), and the
 * Power-up and Counter changed details ({powerup}, {counter.name}, {counter.value}, {counter.old}).
 *
 * 2026-12-09: {touser} on a chat event is the first word typed after the command (a leading @ dropped), else the sender
 * (namedTarget(); other events: the sender). {tdb:…} is storage owned by that same person: owner '<platform>:<user id>'
 * like {db:}, so /privacy export and delete of that viewer include it. The name becomes an id through deps.findTarget
 * (createTargetFinder(): the profile's viewer records by login, then Twitch Helix users by login with the app token;
 * cached; names are never logged). A name that cannot be found writes nothing (custom-command-vars.js runDbOp).
 *
 * 2026-12-09: {reward.count} and {reward.count_ordinal} on a Twitch channel point redemption: how many times that person has
 * redeemed the reward in the last 365 days, this one included (deps.rewardCount(ev) → number | null; twitch-redemption-
 * counts.js countForEvent, which counts this redemption exactly once whether or not its row is stored yet). Read only when
 * the text uses one; empty on other events, without a redeemer id, or when the lookup fails.
 */
import { renderTemplate, validateTemplate } from '../custom-command-vars.js';
import { streamValues } from './stream-info.js';
import { ordinal } from '../twitch-redemption-counts.js';

export const STREAM_VARS = [   // not frozen: registerTemplateVars() adds feature variables (core/stream-bot/music)
    { token: '{user.name}', description: 'Name of the person behind the event (the follower, subscriber, tipper, chatter)' },
    { token: '{touser}', description: 'The person named after the command (the first word typed, without @), or whoever used it' },
    { token: '{event.type}', description: 'The event type, such as follow or cheer' },
    { token: '{event.platform}', description: 'Where it came from: twitch, kick, streamelements, kofi …' },
    { token: '{amount}', description: 'Bits, viewers, months, gift count, points or tip amount' },
    { token: '{currency}', description: 'USD, bits, viewers, months, subs or points' },
    { token: '{message}', description: 'The message that came with it (chat text, cheer or tip message)' },
    { token: '{reward}', description: 'Channel points reward title' },
    { token: '{reward.count}', description: 'Twitch channel point redemptions: how many times this person has redeemed this reward in the last year, this time included (refunds not counted), such as "{user.name} got first! They have been first {reward.count} times."' },
    { token: '{reward.count_ordinal}', description: 'Twitch channel point redemptions: the same number as 1st, 2nd, 3rd …, such as "{user.name} is first for the {reward.count_ordinal} time!"' },
    { token: '{tier}', description: 'Sub tier: 1, 2 or 3 (Prime shows as Prime)' },
    { token: '{months}', description: 'Total months subscribed' },
    { token: '{viewers}', description: 'Raid size' },
    { token: '{count}', description: 'Number of gift subs' },
    { token: '{title}', description: 'Poll or prediction title' },
    { token: '{winner}', description: 'Winning poll choice or prediction outcome' },
    { token: '{channel.name}', description: 'Your channel name on that platform' },
    { token: '{stream.title}', description: 'Your current stream title (read from Twitch or Kick, at most a minute old)' },
    { token: '{stream.category}', description: 'Your current category or game' },
    { token: '{stream.uptime}', description: 'How long you have been live, such as 2h 05m (offline when you are not live)' },
    { token: '{stream.viewers}', description: 'Viewers watching now' },
    { token: '{args.name}', description: 'An argument set earlier in this run with "Set an argument"' },
    { token: '{clip.url}', description: 'The link of the clip a "Create a clip" step made earlier in this run' },
    { token: '{powerup}', description: 'The power-up used: message effect, celebration, giant emote, or the title of your own custom power-up' },
    { token: '{counter.name}', description: 'Counter changed: which value changed' },
    { token: '{counter.value}', description: 'Counter changed: the new value' },
    { token: '{counter.old}', description: 'Counter changed: the value before' },
    { token: '{sdb:incr:deaths}', description: 'A counter for your channel (also get, set, del)' },
    { token: '{db:get:points}', description: 'A value stored for this viewer' },
    { token: '{tdb:incr:hugs}', description: 'A counter for the person named after the command (or whoever used it), such as {tdb:incr:hugs}. Also get, set, del' },
    { token: '{random:1-100}', description: 'A random number' },
    { token: '{choice:a|b|c}', description: 'One of the options at random' },
    { token: '{plural:n|one|many}', description: 'The word that fits a number: the first when it is 1, else the second, such as {args.total} {plural:{args.total}|time|times}' },
];

const BASE_EXTRA = new Set(['event.type', 'event.platform', 'amount', 'currency', 'message', 'reward', 'reward.count', 'reward.count_ordinal', 'tier', 'months', 'viewers', 'count', 'level', 'title', 'winner',
    'powerup', 'counter.name', 'counter.value', 'counter.old', 'stream.title', 'stream.category', 'stream.uptime', 'stream.viewers', 'stream.live',
    'clip.url', 'clip.id', 'poll.id', 'prediction.id']);
/** renderTemplate's extraVars: the fixed names plus any {args.<name>} (names are lower-cased by the parser). */
const REGISTERED_VARS = new Set();
const REGISTERED_PATTERNS = [];
const VAR_PROVIDERS = [];
const EXTRA = Object.freeze({ has: (n) => BASE_EXTRA.has(n) || REGISTERED_VARS.has(n) || /^args\.[a-z0-9_]{1,32}$/.test(n) || REGISTERED_PATTERNS.some((re) => re.test(n)) });
/**
 * Registration hook for feature modules (core/stream-bot/music/register.js): plain variable names (lower case), their
 * descriptions for the editor, and values({ ev, profileId, template }) → { name: value } (or a promise of it) at render time.
 * A provider that reads the database looks at `template` and returns {} unless the text uses one of its names.
 * `pattern`: a RegExp for names that cannot be listed, such as one for each currency.
 */
export function registerTemplateVars({ names = [], pattern = null, vars = [], values } = {}) {
    if (typeof values !== 'function') return false;
    if (pattern) REGISTERED_PATTERNS.push(pattern);
    for (const n of names) REGISTERED_VARS.add(String(n).toLowerCase());
    for (const v of vars) if (!STREAM_VARS.some((x) => x.token === v.token)) STREAM_VARS.push(v);
    VAR_PROVIDERS.push(values);
    return true;
}
const POWER_UP = Object.freeze({ message_effect: 'message effect', celebration: 'celebration', gigantify_an_emote: 'giant emote' });

const fmtAmount = (n) => (n == null ? '' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const tierLabel = (t) => (t == null ? '' : String(t) === 'prime' ? 'Prime' : /^\d000$/.test(String(t)) ? String(Number(t) / 1000) : String(t));

/** Words after the command in a chat event (what {arg1}..{arg9} read). */
const commandArgs = (ev) => String(ev?.message || '').trim().split(/\s+/).filter(Boolean).slice(1, 10);

/**
 * Who {touser} and {tdb:} mean: on a chat event the first word typed after the command without its leading @ (the same
 * rule as touserOf() in custom-command-vars.js), else the sender. `typed` is that word, or null when it is the sender.
 */
export function namedTarget(ev) {
    const name = ev?.user?.name || ev?.user?.login || '';
    if (ev?.type !== 'chat') return { touser: name, typed: null };
    const word = String(commandArgs(ev)[0] || '').replace(/^@+/, '').slice(0, 100);
    if (!word) return { touser: name, typed: null };
    const lower = word.toLowerCase();
    const self = [ev?.user?.login, ev?.user?.name].some((n) => n && String(n).toLowerCase() === lower);
    return { touser: word, typed: self ? null : word };
}

/** Template variables for an event. */
export function templateValues(ev, { channelName = '' } = {}) {
    const name = ev?.user?.name || ev?.user?.login || '';
    const m = ev?.metadata || {};
    return {
        'user.name': name, 'user.id': ev?.user?.id || '', 'user.tag': ev?.user?.login || name, 'user.mention': name ? `@${name}` : '',
        sender: name, 'sender.mention': name ? `@${name}` : '', touser: namedTarget(ev).touser,
        'channel.name': channelName || '', 'channel.mention': channelName || '', 'channel.id': ev?.channelId || '',
        'server.name': channelName || '', 'server.id': '',
        'event.type': ev?.type || '', 'event.platform': ev?.platform || '',
        amount: fmtAmount(ev?.amount), currency: ev?.currency || '', message: ev?.message || '',
        reward: m.reward || '', tier: tierLabel(m.tier), months: m.months != null ? String(m.months) : '',
        viewers: m.viewers != null ? String(m.viewers) : (ev?.type === 'raid' ? fmtAmount(ev.amount) : ''),
        count: m.count != null ? String(m.count) : '', level: m.level != null ? String(m.level) : '',
        title: m.title || '', winner: m.winner || '',
        powerup: POWER_UP[m.powerUp] || (ev?.type === 'bits.used' && m.kind === 'custom_power_up' && m.powerUpTitle ? String(m.powerUpTitle) : '')
            || (ev?.type === 'bits.used' && m.kind ? String(m.kind).replace(/_/g, ' ') : ''),
        'counter.name': ev?.type === 'variable.changed' ? String(m.key ?? '') : '',
        'counter.value': ev?.type === 'variable.changed' ? String(m.value ?? '') : '',
        'counter.old': ev?.type === 'variable.changed' ? String(m.oldValue ?? '') : '',
    };
}

/** Owner key for {db:} values of the event's viewer, or null when there is no stable id. */
export function viewerOwner(ev) {
    const id = ev?.user?.id;
    if (!id || !ev.platform) return null;
    return `${ev.platform}:${String(id).slice(0, 64)}`;
}

/** Logins a name lookup accepts, per platform; anything else is "not found" without a lookup. */
const LOGIN_RE = Object.freeze({ twitch: /^[a-z0-9_]{1,25}$/, kick: /^[a-z0-9_.-]{1,40}$/, youtube: /^[a-z0-9_.-]{1,40}$/ });
export const TARGET_LIMITS = Object.freeze({ ttlMs: 10 * 60_000, missTtlMs: 60_000, cacheMax: 5000, helixPerMinute: 60 });

/**
 * A typed name → platform user id, for {tdb:}.
 *   viewerByLogin(profileId, platform, login) → { platformUserId } | null   (the profile's viewer records: everyone seen in chat)
 *   resolveLogins(platform, [login]) → Map(login → { id })                   (Helix users by login, app token; Twitch only)
 * Kick and YouTube: viewer records only. Found ids are kept 10 minutes, misses 1 minute; at most helixPerMinute Helix
 * lookups a minute for the whole process, so viewers typing random names cannot use up the app's rate limit.
 * @returns {({ profileId, platform, login }) => Promise<string|null>}
 */
export function createTargetFinder({ viewerByLogin = null, resolveLogins = null, now = () => Date.now(), limits = TARGET_LIMITS } = {}) {
    const cache = new Map();
    let helix = { from: 0, n: 0 };
    return async function findTarget({ profileId, platform, login }) {
        const l = String(login || '').trim().replace(/^@+/, '').toLowerCase();
        if (!LOGIN_RE[platform]?.test(l)) return null;
        const k = `${profileId}|${platform}|${l}`;
        const hit = cache.get(k);
        if (hit && hit.until > now()) return hit.id;
        let id = null;
        try { const row = viewerByLogin ? await viewerByLogin(profileId, platform, l) : null; if (row?.platformUserId) id = String(row.platformUserId); } catch { /* not found */ }
        if (!id && platform === 'twitch' && resolveLogins) {
            const t = now();
            if (t - helix.from >= 60_000) helix = { from: t, n: 0 };
            if (helix.n < limits.helixPerMinute) {
                helix.n++;
                try { const m = await resolveLogins('twitch', [l]); id = m?.get(l)?.id ? String(m.get(l).id) : null; } catch { /* not found */ }
            }
        }
        cache.delete(k);
        if (cache.size >= limits.cacheMax) cache.delete(cache.keys().next().value);
        cache.set(k, { id, until: now() + (id ? limits.ttlMs : limits.missTtlMs) });
        return id;
    };
}

/**
 * @param {object} deps { variableStore, fetcher?(url), onError?(err), findTarget?({ profileId, platform, login }) → user id | null,
 *                      rewardCount?(ev) → number | null ({reward.count}) }
 * @returns {(template, { ev, profileId, automationId, channelName, encodeUrl? }) => Promise<string>}   encodeUrl: every value is URL-encoded
 *          (the template's own text is not), for a template that is a web address (safe-fill.js); clean(value) → value: the same, for others
 */
export function createRenderer({ variableStore, fetcher = null, onError = () => {}, findTarget = null, rewardCount = null } = {}) {
    return async function render(template, { ev, profileId, automationId = 0, channelName = '', vars = null, stream = null, encodeUrl = false, clean = null } = {}) {
        if (!template) return '';
        const values = templateValues(ev, { channelName });
        for (const p of VAR_PROVIDERS) { try { Object.assign(values, (await p({ ev, profileId, template: String(template) })) || {}); } catch { /* a feature's values never break a run */ } }
        // Unset outputs and arguments render empty rather than as the literal token.
        for (const k of ['clip.url', 'clip.id', 'poll.id', 'prediction.id']) values[k] = '';
        for (const [k, v] of Object.entries(vars || {})) values[String(k).toLowerCase()] = String(v ?? '');
        const text0 = String(template);
        for (const m of text0.matchAll(/\{args\.([a-z0-9_]{1,32})\}/gi)) { const k = `args.${m[1].toLowerCase()}`; if (values[k] === undefined) values[k] = ''; }
        if (/\{stream\./i.test(text0)) {
            let info = null;
            try { info = stream ? await stream() : null; } catch { info = null; }
            Object.assign(values, streamValues(info));
        }
        values['reward.count'] = ''; values['reward.count_ordinal'] = '';
        if (/\{reward\.count/i.test(text0) && rewardCount) {
            let n = null;
            try { n = await rewardCount(ev); } catch (err) { onError(err); n = null; }
            if (Number.isInteger(n) && n > 0) { values['reward.count'] = String(n); values['reward.count_ordinal'] = ordinal(n); }
        }
        const args = commandArgs(ev);
        const api = fetcher ? { guildId: `sb:${profileId}`, commandKey: `automation:${automationId}`, deps: { fetcher, onError: (code) => onError(new Error(code)) } } : null;
        let targetOwner = null;   // looked up once a render, and only when the text uses {tdb:}
        const target = () => (targetOwner ||= targetOwnerOf(ev, profileId, findTarget));
        const storage = variableStore ? { store: variableStore, guildId: profileId, userId: viewerOwner(ev), target, onError } : null;
        const { text } = await renderTemplate(String(template), { values, args }, api, storage, { extraVars: EXTRA, targetDb: true, encodeUrl, clean });
        return text;
    };
}

/** Owner key for {tdb:} values: the sender's when nothing (or their own name) was typed, else the named person's, or null. */
export async function targetOwnerOf(ev, profileId, findTarget) {
    const { typed } = namedTarget(ev);
    if (!typed) return viewerOwner(ev);
    if (!findTarget || !ev?.platform || !profileId) return null;
    const id = await findTarget({ profileId, platform: ev.platform, login: typed });
    return id ? `${ev.platform}:${String(id).slice(0, 64)}` : null;
}

/** Save-time warnings for a template (unknown variables and so on). */
export function templateWarnings(text) {
    return validateTemplate(String(text || ''), { extraVars: EXTRA, targetDb: true }).warnings;
}

export default { STREAM_VARS, templateValues, viewerOwner, namedTarget, targetOwnerOf, createTargetFinder, createRenderer, templateWarnings };
