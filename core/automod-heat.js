/*
 * AutoMod heat (automod_heat_config): how much heat each kind of violation adds (heat_values) and what happens at how much heat
 * (action_thresholds). Both columns hold JSON, and older setups saved it under other names and in another shape. Reading, checking
 * and wording them is here, once: core/automod.js acts on them, the AutoMod heat page edits them (field types 'numbers' and 'steps'
 * in core/feature-config-spec.js) and core/dashboard-changes.js words them in the change history. No imports: the spec loads it.
 */

/** What a rule can catch. `names`: every name its heat has been saved under; `key` is the one a new value gets. */
export const HEAT_ITEMS = Object.freeze([
    { type: 'bannedWords', key: 'banned_word', label: 'Banned words', names: ['bannedWords', 'banned_words', 'banned_word'] },
    { type: 'discordInvites', key: 'invite', label: 'Invite links', names: ['discordInvites', 'discord_invites', 'invite', 'invites'] },
    { type: 'massMention', key: 'mention', label: 'Mass mentions', names: ['massMention', 'mass_mentions', 'mention', 'mentions'] },
    { type: 'allCaps', key: 'caps', label: 'All caps', names: ['allCaps', 'all_caps', 'caps'] },
]);

/** What a step can do. `minutes`: it needs a length. */
export const HEAT_ACTIONS = Object.freeze([
    { value: 'warn', label: 'Warn' }, { value: 'mute', label: 'Time out', minutes: true }, { value: 'kick', label: 'Kick' }, { value: 'ban', label: 'Ban' },
]);
export const MAX_TIMEOUT_MINUTES = 40320;   // Discord's 28 days

/** A column's value or what the page sent: the object or list itself, or its JSON text. Null when it is neither. */
function parse(raw) {
    if (raw && typeof raw === 'object') return raw;
    try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' ? v : null;
    } catch { return null; }
}

/** The heat one violation adds; 1 when the server set none for it. */
export function heatValueFor(heatValues, violationType) {
    for (const name of HEAT_ITEMS.find((i) => i.type === violationType)?.names || [violationType]) {
        if (typeof heatValues?.[name] === 'number') return heatValues[name];
    }
    return 1;
}

/**
 * The steps as [{ type, threshold, duration }], the highest heat first. Stored as that list, or in the older form by action name
 * ({"warn":25,"mute_5min":50,"kick":100}), where a timeout has its minutes in the name.
 */
export function heatSteps(raw) {
    const parsed = parse(raw);
    if (!parsed) return [];
    const steps = Array.isArray(parsed)
        ? parsed.filter((s) => s && typeof s.threshold === 'number')
        : Object.entries(parsed).map(([name, threshold]) => {
            if (typeof threshold !== 'number') return null;
            const mute = /^mute[_-]?(\d+)\s*min/i.exec(name);
            if (mute) return { type: 'mute', threshold, duration: parseInt(mute[1], 10) };
            const type = String(name).toLowerCase().replace(/[_-].*$/, '');
            if (!HEAT_ACTIONS.some((a) => a.value === type)) return null;
            return { type, threshold, duration: type === 'mute' ? 10 : undefined };
        }).filter(Boolean);
    return steps.sort((a, b) => b.threshold - a.threshold);
}

/**
 * What a violation leads to when it takes a member's heat from `before` to `now`; `steps` as heatSteps() gives them.
 *   the heat starts again from zero after a step (carriesOn false)   the highest step reached is taken
 *   "Heat carries on after a step" (carriesOn true)   a step is taken when the heat reaches it, so going on leads to the next
 *                 one. Between two steps only the message goes, and at the last step every further violation takes it again.
 * @returns {{ type, threshold, duration }|'remove'|null} the step to take, 'remove' (only the message), or null: no step reached
 */
export function heatOutcome(steps, before, now, carriesOn) {
    const step = steps.find((s) => now >= s.threshold);
    if (!step || !carriesOn || before < step.threshold || step === steps[0]) return step ?? null;
    return 'remove';
}

/** The heat per violation as the page sent it, ready to store; undefined when a value is not a number from 0 up. */
export function heatValuesToStore(input) {
    const values = parse(input);
    if (!values || Array.isArray(values)) return undefined;
    if (Object.entries(values).some(([name, n]) => !/^\w{1,40}$/.test(name) || !Number.isFinite(n) || n < 0)) return undefined;
    return JSON.stringify(values);
}

/** The steps as the page sent them, ready to store, the lowest heat first; undefined when one of them could not work. */
export function heatStepsToStore(input) {
    const list = parse(input);
    if (!Array.isArray(list)) return undefined;
    const steps = [];
    for (const s of list) {
        const action = HEAT_ACTIONS.find((a) => a.value === s?.type);
        if (!action || !Number.isFinite(s.threshold) || s.threshold <= 0) return undefined;
        if (action.minutes && !(Number.isInteger(s.duration) && s.duration >= 1 && s.duration <= MAX_TIMEOUT_MINUTES)) return undefined;
        steps.push({ type: s.type, threshold: s.threshold, ...(action.minutes ? { duration: s.duration } : {}) });
    }
    return JSON.stringify(steps.sort((a, b) => a.threshold - b.threshold));
}

/** "Banned words 20, Invite links 25" */
export function describeHeatValues(raw) {
    const values = parse(raw);
    return HEAT_ITEMS.map((i) => `${i.label} ${heatValueFor(values, i.type)}`).join(', ');
}

/** "Warn at 25, Time out for 10 min at 50", or "none" */
export function describeHeatSteps(raw) {
    return heatSteps(raw).reverse().map((s) => {
        const action = HEAT_ACTIONS.find((a) => a.value === s.type);
        return `${action?.label || s.type}${action?.minutes ? ` for ${s.duration || 10} min` : ''} at ${s.threshold}`;
    }).join(', ') || 'none';
}
