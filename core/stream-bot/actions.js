/*
 * Stream bot: the action catalogue and its validation (design §2.3).
 *
 * `target` says who carries an action out:
 *   server   this process (engine.js runs it)
 *   studio   CertiFried Studio on the streamer's PC, over the realtime channel (Phase 2 implements them)
 *   overlay  an OBS browser-source overlay, over the realtime channel (Phase 3)
 * `capability` is what a device must announce in its hello for the action to be sent to it.
 * `templates` are the fields rendered with the template engine before running or dispatching.
 *
 * A later phase adds an action by adding an entry here (and, for server actions, a case in engine.js).
 * Tested in tests/stream-bot-engine.test.js.
 */

import { validateConditions, CONDITION_TYPES } from './conditions.js';
import { fillConsole, fillJson, fillLine, fillUrl, urlProblem } from './safe-fill.js';

export const LIMITS = Object.freeze({
    // Automations per profile and steps per automation: only so that a script gone wrong cannot fill the table. No streamer comes near them.
    automations: 2000, steps: 100, nesting: 3, text: 500, template: 2000, delayMax: 600, delayTotal: 900, branches: 10, queueMax: 3600, queueDefault: 120,
    // Wave 3 (W3.9): a Repeat step runs its steps at most loopMax times; one run carries out at most stepRuns steps in all.
    loopMax: 50, stepRuns: 300,
});

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
/** The nine places on the 1920×1080 overlay (the same list as overlays/config.js POSITIONS; a test keeps them equal). */
export const ALERT_POSITIONS = Object.freeze(['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right']);
const ALERT_POSITION_LABEL = Object.freeze({ 'top-left': 'Top left', top: 'Top centre', 'top-right': 'Top right', left: 'Middle left', center: 'Centre', right: 'Middle right',
    'bottom-left': 'Bottom left', bottom: 'Bottom centre', 'bottom-right': 'Bottom right' });

export const ACTION_TYPES = [   // not frozen: registerActionType() adds feature actions (core/stream-bot/music)
    { type: 'chat.send', label: 'Send a chat message', target: 'server', group: 'Chat',
        fields: [f('platform', 'select', 'Where', { options: ['event', 'twitch', 'kick', 'youtube', 'all'], default: 'event' }), f('text', 'template', 'Message')], templates: ['text'] },
    { type: 'discord.post', label: 'Post in Discord', target: 'server', group: 'Discord',
        fields: [f('guildId', 'guild', 'Server'), f('channelId', 'channel', 'Channel'), f('text', 'template', 'Message')], templates: ['text'] },
    { type: 'delay', label: 'Wait', target: 'server', group: 'Flow', fields: [f('seconds', 'number', 'Seconds', { min: 0.1, max: LIMITS.delayMax })] },
    { type: 'variable.set', label: 'Set a variable', target: 'server', group: 'Variables',
        fields: [f('scope', 'select', 'For', { options: ['channel', 'user'], default: 'channel' }), f('key', 'key', 'Name', { dynamic: true }), f('value', 'template', 'Value')], templates: ['value'] },
    { type: 'variable.increment', label: 'Add to a counter', target: 'server', group: 'Variables',
        fields: [f('scope', 'select', 'For', { options: ['channel', 'user'], default: 'channel' }), f('key', 'key', 'Name', { dynamic: true }), f('by', 'number', 'Add', { min: -1000, max: 1000, default: 1 }),
            f('min', 'number', 'Never go below (optional)', { optional: true, hint: 'Leave empty for no limit. 0 stops the counter going negative.' }),
            f('saveAs', 'key', 'Save the new number as (optional)', { optional: true, hint: 'An argument name, such as total. Later steps show the number as {args.total}.' })] },
    { type: 'webhook.post', label: 'Send a webhook', target: 'server', group: 'Web',
        fields: [f('url', 'url', 'URL (https, on your allow-list)'), f('body', 'template', 'Body (empty sends the event as JSON)', { optional: true })], templates: ['body'] },
    { type: 'automation.run', label: 'Run another automation', target: 'server', group: 'Flow', fields: [f('automationId', 'automation', 'Automation')] },
    { type: 'random', label: 'Pick one at random', target: 'server', group: 'Flow', fields: [f('branches', 'branches', 'Choices')] },
    // Flow additions (2026-11-19): a step that branches on a check, and temporary arguments ({args.name}) for later steps.
    { type: 'if', label: 'If ... then ... otherwise', target: 'server', group: 'Flow', fields: [f('check', 'check', 'Check'), f('then', 'ifbranches', 'Then')] },
    { type: 'args.set', label: 'Set an argument for later steps', target: 'server', group: 'Flow',
        fields: [f('name', 'key', 'Argument name (use it as {args.name})'), f('value', 'template', 'Value')], templates: ['value'] },
    // Flow, wave 3 (W3.9): repeat, switch, stop and skip. The engine runs them itself (engine.js runSteps).
    { type: 'loop', label: 'Repeat steps', target: 'server', group: 'Flow',
        fields: [f('mode', 'select', 'Repeat', { options: ['times', 'while', 'each'], default: 'times', rerender: true,
            optionLabels: { times: 'A number of times', while: 'While a check passes', each: 'Once for each item in a list' } }),
        f('count', 'number', 'How many times', { min: 1, max: LIMITS.loopMax, default: 3, showWhen: { mode: ['times'] } }),
        f('check', 'check', 'Check', { showWhen: { mode: ['while'] } }),
        f('items', 'template', 'The list: one item per line, items split by |, or a stored list such as {sdb:get:queue}', { showWhen: { mode: ['each'] } }),
        f('do', 'loopbody', 'Repeat these')],
        help: `Each round, {args.index} is the round number (1, 2, 3 …) and, for a list, {args.item} is the item. At most ${LIMITS.loopMax} rounds.` },
    { type: 'switch', label: 'Pick steps by value (switch)', target: 'server', group: 'Flow',
        fields: [f('value', 'template', 'Value to compare, such as {args.choice} or {arg1}'), f('cases', 'cases', 'Cases')],
        templates: ['value'], help: 'Compared without regard to capital letters. A case can list several values split by |, such as red|blue.' },
    { type: 'flow.break', label: 'Stop the loop or the run', target: 'server', group: 'Flow',
        fields: [f('what', 'select', 'Stop', { options: ['loop', 'run'], default: 'loop', optionLabels: { loop: 'The Repeat step it is in', run: 'The whole run' } })] },
    { type: 'flow.continue', label: 'Skip to the next round', target: 'server', group: 'Flow', fields: [],
        help: 'Only inside a Repeat step: the rest of this round is skipped.' },

    // Stream management (Phase 4 pulled forward). `executor: 'stream'` runs in core/stream-bot/stream-actions.js;
    // `platforms` is where the action works (the editor marks Twitch-only ones).
    { type: 'stream.title', label: 'Change the stream title', target: 'server', executor: 'stream', group: 'Stream', platforms: ['twitch', 'kick'],
        fields: [f('platform', 'select', 'Where', { options: ['event', 'twitch', 'kick', 'all'], default: 'event' }), f('title', 'template', 'New title')], templates: ['title'] },
    { type: 'stream.category', label: 'Change the stream category', target: 'server', executor: 'stream', group: 'Stream', platforms: ['twitch', 'kick'],
        fields: [f('platform', 'select', 'Where', { options: ['event', 'twitch', 'kick', 'all'], default: 'event' }), f('category', 'template', 'Category name, such as Just Chatting')], templates: ['category'] },
    { type: 'stream.clip', label: 'Create a clip', target: 'server', executor: 'stream', group: 'Stream', platforms: ['twitch'], fields: [],
        outputs: ['clip.url', 'clip.id'] },
    { type: 'stream.ad', label: 'Run an ad', target: 'server', executor: 'stream', group: 'Stream', platforms: ['twitch'],
        fields: [f('length', 'select', 'Length (seconds)', { options: ['30', '60', '90', '120', '150', '180'], default: '30' })] },
    { type: 'stream.raid', label: 'Start a raid', target: 'server', executor: 'stream', group: 'Stream', platforms: ['twitch'],
        fields: [f('target', 'template', 'Channel to raid, such as {arg1}')], templates: ['target'] },
    { type: 'stream.poll', label: 'Start a poll', target: 'server', executor: 'stream', group: 'Polls and predictions', platforms: ['twitch'],
        fields: [f('title', 'template', 'Question'), f('choices', 'lines', 'Choices, one per line (2 to 5)'), f('duration', 'number', 'Runs for (seconds)', { min: 15, max: 1800, default: 120 })],
        templates: ['title'], outputs: ['poll.id'] },
    { type: 'stream.poll_end', label: 'End the poll', target: 'server', executor: 'stream', group: 'Polls and predictions', platforms: ['twitch'],
        fields: [f('show', 'select', 'Result', { options: ['show', 'archive'], default: 'show' })] },
    { type: 'stream.prediction', label: 'Start a prediction', target: 'server', executor: 'stream', group: 'Polls and predictions', platforms: ['twitch'],
        fields: [f('title', 'template', 'Question'), f('outcomes', 'lines', 'Outcomes, one per line (2 to 10)'), f('window', 'number', 'Open for (seconds)', { min: 30, max: 1800, default: 120 })],
        templates: ['title'], outputs: ['prediction.id'] },
    { type: 'stream.prediction_end', label: 'Lock, resolve or cancel the prediction', target: 'server', executor: 'stream', group: 'Polls and predictions', platforms: ['twitch'],
        fields: [f('action', 'select', 'Do', { options: ['resolve', 'lock', 'cancel'], default: 'resolve' }), f('winner', 'template', 'Winning outcome (to resolve)', { optional: true })], templates: ['winner'] },
    { type: 'stream.announce', label: 'Send a chat announcement', target: 'server', executor: 'stream', group: 'Chat', platforms: ['twitch'],
        fields: [f('text', 'template', 'Announcement'), f('color', 'select', 'Colour', { options: ['primary', 'blue', 'green', 'orange', 'purple'], default: 'primary' })], templates: ['text'] },
    { type: 'stream.shoutout', label: 'Shout out a channel', target: 'server', executor: 'stream', group: 'Chat', platforms: ['twitch', 'kick'],
        fields: [f('platform', 'select', 'Where', { options: ['event', 'twitch', 'kick', 'all'], default: 'event' }), f('target', 'template', 'Channel, such as {arg1}')], templates: ['target'] },
    // 2026-11-20: from the streamer's own account (needs user:write:chat), for lines another bot acts on (!pokecatch, !roll …).
    { type: 'stream.say', label: 'Send a chat message as you (Twitch)', target: 'server', executor: 'stream', group: 'Chat', platforms: ['twitch'],
        fields: [f('text', 'template', 'Message')], templates: ['text'] },
    { type: 'chat.clear', label: 'Clear chat', target: 'server', executor: 'stream', group: 'Chat', platforms: ['twitch'], fields: [] },
    { type: 'chat.delete', label: 'Delete the message that triggered this', target: 'server', executor: 'stream', group: 'Chat', platforms: ['twitch', 'kick', 'youtube'], fields: [] },

    { type: 'obs.scene', label: 'OBS: switch scene', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('scene', 'text', 'Scene name', { suggest: 'scenes' })], templates: ['scene'] },
    { type: 'obs.preview', label: 'OBS: set the preview scene (Studio Mode)', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('scene', 'text', 'Scene name', { suggest: 'scenes' })], templates: ['scene'] },
    { type: 'obs.transition', label: 'OBS: transition preview to program', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('transition', 'text', 'Transition (empty: the current one)', { optional: true }), f('durationMs', 'number', 'Duration (ms, empty: the current one)', { min: 0, max: 20000, optional: true })] },
    { type: 'obs.source', label: 'OBS: show or hide a source', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('scene', 'text', 'Scene (empty: current)', { optional: true, suggest: 'scenes' }), f('source', 'text', 'Source name', { suggest: 'sources' }), f('visible', 'select', 'Make it', { options: ['show', 'hide', 'toggle'], default: 'toggle' })], templates: ['scene', 'source'] },
    { type: 'obs.mute', label: 'OBS: mute or unmute an audio source', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('input', 'text', 'Audio source', { suggest: 'inputs' }), f('state', 'select', 'Action', { options: ['mute', 'unmute', 'toggle'], default: 'toggle' })], templates: ['input'] },
    { type: 'obs.volume', label: 'OBS: set the volume of an audio source', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('input', 'text', 'Audio source', { suggest: 'inputs' }), f('volume', 'number', 'Volume (0-100)', { min: 0, max: 100, default: 100 })], templates: ['input'] },
    { type: 'obs.filter', label: 'OBS: turn a filter on or off', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('source', 'text', 'Source', { suggest: 'filterSources' }), f('filter', 'text', 'Filter', { suggest: 'filters' }), f('state', 'select', 'Action', { options: ['enable', 'disable', 'toggle'], default: 'toggle' })], templates: ['source', 'filter'] },
    { type: 'obs.stream', label: 'OBS: streaming', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('state', 'select', 'Action', { options: ['start', 'stop', 'toggle'], default: 'start' })] },
    { type: 'obs.record', label: 'OBS: recording', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('state', 'select', 'Action', { options: ['start', 'stop', 'toggle', 'pause', 'resume', 'toggle_pause'], default: 'toggle' })] },
    { type: 'obs.replay', label: 'OBS: replay buffer', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('state', 'select', 'Action', { options: ['save', 'start', 'stop'], default: 'save' })] },
    { type: 'obs.virtualcam', label: 'OBS: virtual camera', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('state', 'select', 'Action', { options: ['start', 'stop', 'toggle'], default: 'toggle' })] },
    { type: 'obs.screenshot', label: 'OBS: save a screenshot', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('source', 'text', 'Source or scene (empty: what is on air)', { optional: true, suggest: 'scenesAndSources' })], templates: ['source'] },
    { type: 'obs.text', label: 'OBS: set text source', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('source', 'text', 'Text source', { suggest: 'textSources' }), f('text', 'template', 'Text')], templates: ['source', 'text'] },
    { type: 'obs.browser_url', label: 'OBS: change a browser source URL', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('source', 'text', 'Browser source', { suggest: 'browserSources' }), f('url', 'template', 'URL (http or https); variables can follow the name of the site', { fill: 'url' })], templates: ['source', 'url'] },
    { type: 'obs.browser_refresh', label: 'OBS: refresh a browser source', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('source', 'text', 'Browser source', { suggest: 'browserSources' })], templates: ['source'] },
    { type: 'obs.hotkey', label: 'OBS: trigger a hotkey by name', target: 'studio', capability: 'obs', group: 'OBS', phase: 2,
        fields: [f('name', 'text', 'Hotkey name, e.g. OBSBasic.StartStreaming')] },
    { type: 'sound.play', label: 'Play a sound', target: 'studio', capability: 'sound', group: 'Sound', phase: 2,
        fields: [f('sound', 'text', 'Sound name, file or https:// URL', { suggest: 'sounds' }), f('volume', 'number', 'Volume (0-100)', { min: 0, max: 100, default: 80 }),
            f('mode', 'select', 'If a sound is already playing', { options: ['overlap', 'queue'], default: 'overlap' })], templates: ['sound'] },
    { type: 'sound.stop', label: 'Stop all sounds', target: 'studio', capability: 'sound', group: 'Sound', phase: 2, fields: [] },
    { type: 'studio.hotkey', label: 'Press a hotkey', target: 'studio', capability: 'hotkey', group: 'Studio', phase: 2,
        fields: [f('keys', 'text', 'Keys, e.g. Ctrl+Shift+F1')] },
    { type: 'light.set', label: 'Set a light', target: 'studio', capability: 'light', group: 'Lights', phase: 5,
        // Phase 5: the device field is the light picker (Studio's lights and cloud lights; core/stream-bot/devices). More light actions register there.
        fields: [f('device', 'light', 'Light', { optional: true }), f('color', 'color', 'Colour', { default: '#9146ff' }), f('brightness', 'number', 'Brightness (0-100)', { min: 0, max: 100, default: 100 }), f('durationMs', 'number', 'For (ms, 0 = stay)', { min: 0, max: 600000, default: 0 })] },
    { type: 'overlay.alert', label: 'Show an overlay alert', target: 'overlay', capability: 'alert', group: 'Overlay', phase: 3,
        // 2026-12-11 (Maple's "What Digimon are you?"): an optional picture above the text, chosen by name so a variable can
        // pick it ({args.digimon}), words to colour, and which overlay shows it. On a Text and media overlay it sits at
        // `position`; on an alert box the box's own position is used. Old steps (no picture) are stored and shown as before.
        fields: [f('title', 'template', 'Title'), f('message', 'template', 'Message', { optional: true }), f('durationMs', 'number', 'Show for (ms)', { min: 1000, max: 60000, default: 6000 }),
            f('media', 'text', 'Picture or video above the text (its name in your media, or a variable such as {args.digimon})', { optional: true, suggest: 'media' }),
            f('highlight', 'template', 'Words in the title to colour, such as {user.name}', { optional: true }),
            f('highlightColor', 'color', 'Colour for those words', { optional: true, default: '#f5d547' }),
            f('overlay', 'overlay', 'Overlay', { optional: true, overlayTypes: ['alerts', 'canvas'] }),
            f('position', 'select', 'Where on screen (Text and media overlay)', { options: [...ALERT_POSITIONS], optionLabels: { ...ALERT_POSITION_LABEL }, default: 'top-left' })],
        templates: ['title', 'message', 'media', 'highlight'] },
];

const BY_TYPE = new Map(ACTION_TYPES.map((a) => [a.type, a]));
export const actionType = (t) => BY_TYPE.get(t) || null;
/**
 * Registration hook for feature modules (core/stream-bot/music/register.js): a server action that brings its own
 * validate(step, out, err, ctx) and execute(step, ctx). ctx is the engine's step context plus render, io and store.
 */
export function registerActionType(def) {
    if (!def?.type || BY_TYPE.has(def.type) || typeof def.execute !== 'function') return false;
    ACTION_TYPES.push(def);
    BY_TYPE.set(def.type, def);
    return true;
}
export const isClientAction = (t) => ['studio', 'overlay'].includes(BY_TYPE.get(t)?.target);
/** Server actions carried out by core/stream-bot/stream-actions.js (Twitch Helix / Kick API). */
export const isStreamAction = (t) => BY_TYPE.get(t)?.executor === 'stream';
/** Steps that hold nested step lists: random (branches[].actions), if (then, else), loop (do), switch (cases[].actions, otherwise). */
export function childLists(s) {
    if (s?.type === 'random') return (s.branches || []).map((b) => b?.actions || []);
    if (s?.type === 'if') return [s.then || [], s.else || []];
    if (s?.type === 'loop') return [s.do || []];
    if (s?.type === 'switch') return [...(s.cases || []).map((c) => c?.actions || []), s.otherwise || []];
    return [];
}
/** A copy of a step list with fn(step) in place of every step, those inside other steps included. A step fn gives nothing for is left out. */
export function mapSteps(list, fn) {
    const inner = (l) => mapSteps(l || [], fn);
    return (list || []).map((raw) => {
        const s = fn(raw);
        switch (s?.type) {
            case 'random': return { ...s, branches: (s.branches || []).map((b) => ({ ...b, actions: inner(b?.actions) })) };
            case 'if': return { ...s, then: inner(s.then), else: inner(s.else) };
            case 'loop': return { ...s, do: inner(s.do) };
            case 'switch': return { ...s, cases: (s.cases || []).map((c) => ({ ...c, actions: inner(c?.actions) })), otherwise: inner(s.otherwise) };
            default: return s;
        }
    }).filter(Boolean);
}
/** Is there a step of this type in the list, steps inside other steps included? */
export const hasStep = (list, type) => (list || []).some((s) => s?.type === type || childLists(s).some((inner) => hasStep(inner, type)));
/** Steps the engine handles itself (they hold or steer other steps); not counted as work in a run's result. */
export const FLOW_TYPES = Object.freeze(['random', 'if', 'loop', 'switch', 'flow.break', 'flow.continue']);

export const TARGET_LABEL = Object.freeze({ studio: 'Needs CertiFried Studio', overlay: 'Needs an overlay' });

const KEY = /^[a-z0-9_.-]{1,64}$/;
const ARG = /^[a-z0-9_]{1,32}$/;
/**
 * 2026-12-10: a variable step's name may include {args.name} values set by earlier steps, such as digimon_{args.digimon},
 * so one step keeps a separate count for each value (Maple's "What Digimon are you?" redeem). Checked again when the
 * step runs: see resolveKey.
 */
const KEY_TEMPLATE = /^(?:[a-z0-9_.-]|\{args\.[a-z0-9_]{1,32}\})+$/;
export const KEY_TEMPLATE_MAX = 120;
const cleanKeyPart = (v) => String(v ?? '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
/**
 * A variable step's name with its {args.name} values filled in. Each value loses accents, is lower-cased and has spaces
 * and other characters turned into _ ("Cherubimon Vice" → cherubimon_vice). '' (do not store) when a value is empty or
 * the name ends up over 64 characters.
 */
export function resolveKey(key, vars = {}) {
    let empty = false;
    const k = String(key ?? '').toLowerCase().replace(/\{args\.([a-z0-9_]{1,32})\}/g, (_, n) => {
        const v = cleanKeyPart(vars[`args.${n}`]);
        if (!v) empty = true;
        return v;
    });
    return !empty && KEY.test(k) ? k : '';
}
/** What an If or Repeat step can check: every condition, the registered ones too, except the two that count an automation's own runs. */
export const ifChecks = () => CONDITION_TYPES.map((c) => c.type).filter((t) => t !== 'cooldown' && t !== 'rate_limit');
const SNOWFLAKE = /^\d{17,20}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const txt = (v, max = LIMITS.text) => String(v ?? '').slice(0, max);
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);

/** Count every step, branch steps included. */
export function countSteps(list) {
    let n = 0;
    for (const s of list || []) {
        n++;
        for (const inner of childLists(s)) n += countSteps(inner);
    }
    return n;
}

/**
 * Validate an action list from the dashboard.
 * @param {object[]} list
 * @param {object} ctx  { automationIds: Set<number>, selfId, guildIds: Set<string>, allowHosts: string[] }
 *                      (guild and automation checks are skipped when the set is not given)
 * @returns {{ ok, errors[], value[] }}
 */
/** An If / Repeat-while check: one of ifChecks(), validated like a condition. */
function validateCheck(raw, err) {
    const c = raw && typeof raw === 'object' ? raw : {};
    if (!ifChecks().includes(c.type)) { err('pick what to check.'); return { type: 'metadata', path: '', op: 'eq', value: '' }; }
    const v = validateConditions([c]);
    for (const e of v.errors) err(e.charAt(0).toLowerCase() + e.slice(1));
    return v.value[0];
}

export function validateActions(list, ctx = {}, depth = 0, inLoop = false) {
    const errors = [];
    const value = [];
    if (!Array.isArray(list)) return { ok: false, errors: ['Add at least one action.'], value };
    if (depth === 0) {
        if (!list.length) errors.push('Add at least one action.');
        if (countSteps(list) > LIMITS.steps) errors.push(`At most ${LIMITS.steps} actions, choices included.`);
    }
    for (const raw of list) {
        const s = raw || {};
        const def = BY_TYPE.get(s.type);
        if (!def) { errors.push(`Unknown action "${txt(s.type, 30)}".`); continue; }
        const out = { type: s.type };
        const err = (m) => errors.push(`${def.label}: ${m}`);
        switch (s.type) {
            case 'chat.send':
                out.platform = ['event', 'twitch', 'kick', 'youtube', 'all'].includes(s.platform) ? s.platform : 'event';
                out.text = txt(s.text, LIMITS.template).trim();
                if (!out.text) err('enter the message.');
                break;
            case 'discord.post':
                out.guildId = String(s.guildId || '');
                out.channelId = String(s.channelId || '');
                out.text = txt(s.text, LIMITS.template).trim();
                if (!SNOWFLAKE.test(out.guildId)) err('pick a server.');
                else if (ctx.guildIds && !ctx.guildIds.has(out.guildId)) err('you can only post in servers you manage.');
                if (!SNOWFLAKE.test(out.channelId)) err('pick a channel.');
                if (!out.text) err('enter the message.');
                break;
            case 'delay': {
                const n = num(s.seconds);
                if (!Number.isFinite(n) || n < 0.1 || n > LIMITS.delayMax) err(`between 0.1 and ${LIMITS.delayMax} seconds.`);
                out.seconds = Number.isFinite(n) ? Math.min(LIMITS.delayMax, Math.max(0.1, Math.round(n * 10) / 10)) : 1;
                break;
            }
            case 'variable.set':
            case 'variable.increment': {
                out.scope = s.scope === 'user' ? 'user' : 'channel';
                out.key = String(s.key || '').trim().toLowerCase();
                const ok = out.key.includes('{') ? KEY_TEMPLATE.test(out.key) && out.key.length <= KEY_TEMPLATE_MAX : KEY.test(out.key);
                if (!ok) err('the name may use 1 to 64 letters, numbers, _ . or -, plus {args.name} values from earlier steps.');
                if (s.type === 'variable.set') out.value = txt(s.value, 1000);
                else {
                    const by = num(s.by ?? 1);
                    if (!Number.isInteger(by) || Math.abs(by) > 1000) err('add a whole number from -1000 to 1000.');
                    out.by = Number.isInteger(by) ? by : 1;
                    // Optional floor (2026-12-14): a counter that should never go negative, such as a hit counter with a take-back command.
                    if (s.min != null && String(s.min).trim() !== '') {
                        const min = num(s.min);
                        if (!Number.isInteger(min) || Math.abs(min) > 1e12) err('"never go below" must be a whole number.');
                        else out.min = min;
                    }
                    const saveAs = String(s.saveAs ?? '').trim().toLowerCase();
                    if (saveAs) {
                        if (!ARG.test(saveAs)) err('the "save as" name may use 1 to 32 letters, numbers or _.');
                        out.saveAs = saveAs;
                    }
                }
                break;
            }
            case 'webhook.post': {
                out.url = txt(s.url, 500).trim();
                out.body = txt(s.body, LIMITS.template);
                let u = null;
                try { u = new URL(out.url); } catch { err('enter a full https:// URL.'); break; }
                if (u.protocol !== 'https:') err('the URL must start with https://.');
                else if (ctx.allowHosts && !ctx.allowHosts.includes(u.hostname.toLowerCase())) err(`add ${u.hostname} to your webhook allow-list first.`);
                break;
            }
            case 'automation.run': {
                const id = Number(s.automationId);
                if (!Number.isInteger(id) || id <= 0) err('pick an automation.');
                else if (ctx.selfId && id === Number(ctx.selfId)) err('an automation cannot run itself.');
                else if (ctx.automationIds && !ctx.automationIds.has(id)) err('that automation does not exist.');
                out.automationId = id;
                break;
            }
            case 'random': {
                if (depth >= LIMITS.nesting) { err(`choices can be nested at most ${LIMITS.nesting} deep.`); break; }
                const branches = Array.isArray(s.branches) ? s.branches.slice(0, LIMITS.branches) : [];
                if (branches.length < 2) err('add at least two choices.');
                out.branches = [];
                for (const b of branches) {
                    const w = num(b?.weight ?? 1);
                    const inner = validateActions(Array.isArray(b?.actions) ? b.actions : [], ctx, depth + 1, inLoop);
                    errors.push(...inner.errors);
                    out.branches.push({ weight: Number.isFinite(w) && w > 0 ? Math.min(1000, w) : 1, actions: inner.value });
                }
                break;
            }
            case 'if': {
                if (depth >= LIMITS.nesting) { err(`steps can be nested at most ${LIMITS.nesting} deep.`); break; }
                out.check = validateCheck(s.check, err);
                const yes = validateActions(Array.isArray(s.then) ? s.then : [], ctx, depth + 1, inLoop);
                const no = validateActions(Array.isArray(s.else) ? s.else : [], ctx, depth + 1, inLoop);
                errors.push(...yes.errors, ...no.errors);
                out.then = yes.value;
                out.else = no.value;
                if (!out.then.length && !out.else.length) err('add an action to "then" or "otherwise".');
                break;
            }
            case 'loop': {
                if (depth >= LIMITS.nesting) { err(`steps can be nested at most ${LIMITS.nesting} deep.`); break; }
                out.mode = pick(s.mode, ['times', 'while', 'each'], 'times');
                if (out.mode === 'times') {
                    const n = num(s.count ?? 3);
                    if (!Number.isInteger(n) || n < 1 || n > LIMITS.loopMax) err(`repeat 1 to ${LIMITS.loopMax} times (a whole number).`);
                    out.count = Number.isFinite(n) ? Math.min(LIMITS.loopMax, Math.max(1, Math.round(n))) : 3;
                } else if (out.mode === 'while') out.check = validateCheck(s.check, err);
                else {
                    out.items = txt(s.items, LIMITS.template).trim();
                    if (!out.items) err('enter the list, one item per line, or a stored list such as {sdb:get:queue}.');
                }
                const body = validateActions(Array.isArray(s.do) ? s.do : [], ctx, depth + 1, true);
                errors.push(...body.errors);
                out.do = body.value;
                if (!out.do.length) err('add an action to repeat.');
                break;
            }
            case 'switch': {
                if (depth >= LIMITS.nesting) { err(`steps can be nested at most ${LIMITS.nesting} deep.`); break; }
                out.value = txt(s.value, LIMITS.template).trim();
                if (!out.value) err('enter the value to compare, such as {args.choice} or {arg1}.');
                const cases = Array.isArray(s.cases) ? s.cases.slice(0, LIMITS.branches) : [];
                if (!cases.length) err('add at least one case.');
                out.cases = cases.map((c) => {
                    const match = txt(c?.match, 200).trim();
                    if (!match) err('each case needs the value it matches.');
                    const inner = validateActions(Array.isArray(c?.actions) ? c.actions : [], ctx, depth + 1, inLoop);
                    errors.push(...inner.errors);
                    return { match, actions: inner.value };
                });
                const other = validateActions(Array.isArray(s.otherwise) ? s.otherwise : [], ctx, depth + 1, inLoop);
                errors.push(...other.errors);
                out.otherwise = other.value;
                break;
            }
            case 'flow.break':
                out.what = pick(s.what, ['loop', 'run'], 'loop');
                if (out.what === 'loop' && !inLoop) err('"The Repeat step it is in" works only inside a Repeat step; pick "The whole run" here.');
                break;
            case 'flow.continue':
                if (!inLoop) err('this works only inside a Repeat step.');
                break;
            case 'args.set':
                out.name = String(s.name || '').trim().toLowerCase();
                if (!ARG.test(out.name)) err('the argument name may use 1 to 32 letters, numbers or _.');
                out.value = txt(s.value, LIMITS.template);
                break;
            case 'stream.title':
            case 'stream.category': {
                const k = s.type === 'stream.title' ? 'title' : 'category';
                out.platform = ['event', 'twitch', 'kick', 'all'].includes(s.platform) ? s.platform : 'event';
                out[k] = txt(s[k], LIMITS.template).trim();
                if (!out[k]) err(k === 'title' ? 'enter the title.' : 'enter the category name.');
                break;
            }
            case 'stream.clip':
            case 'chat.clear':
            case 'chat.delete':
                break;
            case 'stream.ad':
                out.length = ['30', '60', '90', '120', '150', '180'].includes(String(s.length)) ? Number(s.length) : 30;
                break;
            case 'stream.raid':
            case 'stream.shoutout':
                if (s.type === 'stream.shoutout') out.platform = ['event', 'twitch', 'kick', 'all'].includes(s.platform) ? s.platform : 'event';
                out.target = txt(s.target, 200).trim();
                if (!out.target) err('enter the channel name or a variable such as {arg1}.');
                break;
            case 'stream.poll':
            case 'stream.prediction': {
                const poll = s.type === 'stream.poll';
                const listKey = poll ? 'choices' : 'outcomes';
                const max = poll ? 5 : 10;
                out.title = txt(s.title, 300).trim();
                const items = String(s[listKey] ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
                out[listKey] = items.slice(0, max).map((x) => x.slice(0, 100)).join('\n');
                if (!out.title) err('enter the question.');
                if (items.length < 2 || items.length > max) err(`enter 2 to ${max} ${poll ? 'choices' : 'outcomes'}, one per line.`);
                const n = num(poll ? s.duration ?? 120 : s.window ?? 120);
                const lo = poll ? 15 : 30;
                if (!Number.isFinite(n) || n < lo || n > 1800) err(`${poll ? 'the poll runs' : 'the prediction is open'} ${lo} to 1800 seconds.`);
                out[poll ? 'duration' : 'window'] = Number.isFinite(n) ? Math.min(1800, Math.max(lo, Math.round(n))) : 120;
                break;
            }
            case 'stream.poll_end':
                out.show = s.show === 'archive' ? 'archive' : 'show';
                break;
            case 'stream.prediction_end':
                out.action = pick(s.action, ['resolve', 'lock', 'cancel'], 'resolve');
                out.winner = txt(s.winner, 200).trim();
                if (out.action === 'resolve' && !out.winner) err('enter the winning outcome (its title, or a variable).');
                break;
            case 'stream.say':
                out.text = txt(s.text, LIMITS.template).trim();
                if (!out.text) err('enter the message.');
                break;
            case 'stream.announce':
                out.text = txt(s.text, LIMITS.template).trim();
                out.color = pick(s.color, ['primary', 'blue', 'green', 'orange', 'purple'], 'primary');
                if (!out.text) err('enter the announcement.');
                break;
            case 'obs.scene':
            case 'obs.preview': out.scene = txt(s.scene, 200).trim(); if (!out.scene) err('enter the scene name.'); break;
            case 'obs.transition': {
                out.transition = txt(s.transition, 200).trim();
                if (s.durationMs !== undefined && s.durationMs !== null && s.durationMs !== '') {
                    const d = num(s.durationMs);
                    if (!Number.isFinite(d) || d < 0 || d > 20000) err('the duration is 0 to 20000 ms, or empty.');
                    else out.durationMs = Math.round(d);
                }
                break;
            }
            case 'obs.source':
                out.scene = txt(s.scene, 200).trim();
                out.source = txt(s.source, 200).trim();
                out.visible = ['show', 'hide', 'toggle'].includes(s.visible) ? s.visible : 'toggle';
                if (!out.source) err('enter the source name.');
                break;
            case 'obs.mute':
                out.input = txt(s.input, 200).trim();
                out.state = pick(s.state, ['mute', 'unmute', 'toggle'], 'toggle');
                if (!out.input) err('enter the audio source name.');
                break;
            case 'obs.volume': {
                out.input = txt(s.input, 200).trim();
                const v = num(s.volume ?? 100);
                if (!Number.isFinite(v) || v < 0 || v > 100) err('the volume is 0 to 100.');
                out.volume = Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : 100;
                if (!out.input) err('enter the audio source name.');
                break;
            }
            case 'obs.filter':
                out.source = txt(s.source, 200).trim();
                out.filter = txt(s.filter, 200).trim();
                out.state = pick(s.state, ['enable', 'disable', 'toggle'], 'toggle');
                if (!out.source) err('enter the source name.');
                if (!out.filter) err('enter the filter name.');
                break;
            case 'obs.stream': out.state = pick(s.state, ['start', 'stop', 'toggle'], 'start'); break;
            case 'obs.record': out.state = pick(s.state, ['start', 'stop', 'toggle', 'pause', 'resume', 'toggle_pause'], 'toggle'); break;
            case 'obs.replay': out.state = pick(s.state, ['save', 'start', 'stop'], 'save'); break;
            case 'obs.virtualcam': out.state = pick(s.state, ['start', 'stop', 'toggle'], 'toggle'); break;
            case 'obs.screenshot': out.source = txt(s.source, 200).trim(); break;
            case 'obs.text':
                out.source = txt(s.source, 200).trim();
                out.text = txt(s.text, LIMITS.template);
                if (!out.source) err('enter the text source name.');
                break;
            case 'obs.browser_url':
                out.source = txt(s.source, 200).trim();
                out.url = txt(s.url, LIMITS.template).trim();
                if (!out.source) err('enter the browser source name.');
                if (!out.url) err('enter the URL.');
                else { const bad = urlProblem(out.url); if (bad) err(bad); }
                break;
            case 'obs.browser_refresh':
                out.source = txt(s.source, 200).trim();
                if (!out.source) err('enter the browser source name.');
                break;
            case 'obs.hotkey':
                out.name = txt(s.name, 200).trim();
                if (!/^[A-Za-z0-9_.: -]{1,200}$/.test(out.name)) err('enter the hotkey name as OBS lists it, such as OBSBasic.StartStreaming.');
                break;
            case 'sound.play': {
                out.sound = txt(s.sound, 300).trim();
                const v = num(s.volume ?? 80);
                out.volume = Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : 80;
                out.mode = pick(s.mode, ['overlap', 'queue'], 'overlap');
                if (!out.sound) err('enter the sound.');
                break;
            }
            case 'sound.stop': break;
            case 'studio.hotkey':
                out.keys = txt(s.keys, 60).trim();
                if (!/^[A-Za-z0-9+ _-]{1,60}$/.test(out.keys)) err('write the keys like Ctrl+Shift+F1.');
                break;
            case 'light.set': {
                out.device = txt(s.device, 160).trim();
                if (out.device === 'all') out.device = '';
                out.color = COLOR.test(String(s.color || '')) ? String(s.color).toLowerCase() : '#9146ff';
                const b = num(s.brightness ?? 100);
                const d = num(s.durationMs ?? 0);
                out.brightness = Number.isFinite(b) ? Math.min(100, Math.max(0, Math.round(b))) : 100;
                out.durationMs = Number.isFinite(d) ? Math.min(600000, Math.max(0, Math.round(d))) : 0;
                break;
            }
            case 'overlay.alert': {
                out.title = txt(s.title, LIMITS.template).trim();
                out.message = txt(s.message, LIMITS.template);
                const d = num(s.durationMs ?? 6000);
                out.durationMs = Number.isFinite(d) ? Math.min(60000, Math.max(1000, Math.round(d))) : 6000;
                if (!out.title) err('enter the title.');
                // The picture, coloured words and overlay are kept only when set, so older steps keep their stored shape.
                const media = txt(s.media, 200).trim();
                const highlight = txt(s.highlight, LIMITS.template).trim();
                if (media) out.media = media;
                if (highlight) {
                    out.highlight = highlight;
                    out.highlightColor = COLOR.test(String(s.highlightColor || '')) ? String(s.highlightColor).toLowerCase() : '#f5d547';
                }
                if (s.overlay !== '' && s.overlay != null) {
                    if (/^\d{1,15}$/.test(String(s.overlay))) out.overlay = Number(s.overlay);
                    else err('pick an overlay from the list.');
                }
                // Only a chosen Text and media overlay uses a position (an alert box has its own), so it is kept with an overlay.
                if (out.overlay) out.position = pick(s.position, ALERT_POSITIONS, 'top-left');
                break;
            }
            default:
                if (typeof def.validate === 'function') def.validate(s, out, err, ctx);   // registered actions
                break;
        }
        if (isClientAction(s.type)) {
            const qs = num(s.queueSeconds ?? LIMITS.queueDefault);
            out.queueSeconds = Number.isFinite(qs) ? Math.min(LIMITS.queueMax, Math.max(0, Math.round(qs))) : LIMITS.queueDefault;
        }
        value.push(out);
    }
    return { ok: !errors.length, errors: [...new Set(errors)], value };
}

/** Fields a program reads instead of a person: the values go in so that they cannot change what the step does (safe-fill.js). */
const FILL = Object.freeze({ json: fillJson, url: fillUrl, console: fillConsole, line: fillLine });
/** The params a client action sends (templates are filled in through the caller's `render`). */
export async function clientParams(step, render) {
    const def = BY_TYPE.get(step.type);
    const params = {};
    for (const fld of def?.fields || []) {
        if (step[fld.name] === undefined) continue;
        const v = step[fld.name];
        params[fld.name] = !(def.templates || []).includes(fld.name) ? v : FILL[fld.fill] ? await FILL[fld.fill](v, render) : await render(String(v ?? ''));
    }
    return params;
}

/** Items of a Repeat step's list once rendered: a JSON array (a stored list), else one per line, else split by |. */
export function listItems(text, max = LIMITS.loopMax) {
    const t = String(text ?? '').trim();
    if (!t) return [];
    let items = null;
    if (t.startsWith('[')) { try { const a = JSON.parse(t); if (Array.isArray(a)) items = a.map((x) => (x != null && typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))); } catch { /* plain text */ } }
    if (!items) items = t.includes('\n') ? t.split(/\r?\n/) : t.split('|');
    return items.map((x) => x.trim().slice(0, LIMITS.text)).filter(Boolean).slice(0, max);
}

export default { ACTION_TYPES, LIMITS, TARGET_LABEL, ifChecks, FLOW_TYPES, actionType, isClientAction, isStreamAction, childLists, validateActions, countSteps, clientParams, listItems };
