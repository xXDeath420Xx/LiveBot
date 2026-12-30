/*
 * Stream bot Wave C: the new automation steps and triggers. Registered by effects/index.js through actions.js
 * registerActionType() and events.js registerEventType().
 *
 * Carried out by CertiFried Studio on the streamer's PC (target 'studio'; Studio 0.2.22 announces the capability, so an older
 * Studio never receives them):
 *   game.rcon       a command to a game server saved in Studio (Minecraft, Rust, Project Zomboid, 7 Days to Die, Factorio, ARK,
 *                   Palworld …) over RCON, Rust's WebRCON or 7 Days to Die's telnet. The password is typed in Studio and stays
 *                   there (Windows' protected storage); the server never sees it. Capability 'gameserver'.
 *   game.emulator   a RetroArch network command (pause, reset, save or load a state, a message, read or write memory) or the
 *                   same through BizHawk's Lua bridge. Capability 'emulator'.
 *   game.effect     an effect sent to a game mod connected to Studio's local game connector (the open SimpleTCP JSON shape
 *                   that community mods use). Capability 'gameconnector'. A mod that says Failure or Unavailable fails the step,
 *                   which refunds an Effect board request.
 * Carried out here:
 *   effects.board   open, close, pause or resume the Effect board, or refund everything waiting
 *   rewards.group   switch a channel point reward group on or off (Rewards page groups)
 *   youtube.poll / youtube.poll_end   a native YouTube poll in the live chat (2 to 4 choices; polls award nothing)
 * Triggers:
 *   effect.done     "An Effect board request finished" (ran, or was refunded; metadata status, effect, option, quantity, payment)
 *   game.event      "A game on your PC reported something" (from a mod on the game connector; metadata game, name, value)
 */
const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const txt = (v, max) => String(v ?? '').slice(0, max);
const noop = async () => ({ status: 'failed', detail: 'carried out by CertiFried Studio' });
const SERVER_NAME = /^[\w .()-]{1,40}$/;
const HEX = /^(0x)?[0-9a-f]{1,8}$/i;
const BYTES = /^((0x)?[0-9a-f]{1,2})(\s+(0x)?[0-9a-f]{1,2}){0,63}$/i;

export const EMULATOR_COMMANDS = Object.freeze({
    pause: 'Pause or unpause', reset: 'Reset the game', save_state: 'Save a state (current slot)', load_state: 'Load a state (current slot)', load_slot: 'Load the state in a slot',
    slot_up: 'Next state slot', slot_down: 'Previous state slot',
    message: 'Show a message', screenshot: 'Take a screenshot', frame_advance: 'Advance one frame', fast_forward: 'Fast forward on or off',
    mute: 'Mute or unmute', read_memory: 'Read memory', write_memory: 'Write memory',
});

export const STUDIO_GAME_ACTIONS = Object.freeze([
    { type: 'game.rcon', label: 'Game server: send a command (RCON or telnet)', target: 'studio', capability: 'gameserver', group: 'Games', phase: 2, execute: noop,
        fields: [f('server', 'text', 'Server (its name in Studio, Games tab)'), f('command', 'template', 'Command, such as say Hello {user.name} or weather rain', { fill: 'console' })],
        templates: ['command'],
        help: 'Studio connects to the server on your PC or network with the password you typed in Studio. The password never leaves your PC. In what a viewer typed, quotes, ; and @ are replaced, so that it stays text.',
        validate(s, out, err) {
            out.server = txt(s.server, 40).trim();
            if (!SERVER_NAME.test(out.server)) err('enter the server\'s name as it is in Studio (Games tab).');
            out.command = txt(s.command, 1000).trim();
            if (!out.command) err('enter the command.');
        } },
    { type: 'game.emulator', label: 'Emulator: RetroArch or BizHawk command', target: 'studio', capability: 'emulator', group: 'Games', phase: 2, execute: noop,
        fields: [
            f('emulator', 'select', 'Emulator', { options: ['retroarch', 'bizhawk'], default: 'retroarch', optionLabels: { retroarch: 'RetroArch (network commands)', bizhawk: 'BizHawk (Lua bridge)' } }),
            f('command', 'select', 'Do', { options: Object.keys(EMULATOR_COMMANDS), default: 'pause', optionLabels: EMULATOR_COMMANDS, rerender: true }),
            f('slot', 'number', 'State slot (0 to 999)', { min: 0, max: 999, optional: true, showWhen: { command: ['load_slot'] } }),
            f('address', 'text', 'Memory address (hex, such as 7E0DBE)', { optional: true, showWhen: { command: ['read_memory', 'write_memory'] } }),
            f('bytes', 'template', 'Bytes to write (hex, separated by spaces, such as 09 or 0x63 0x00)', { optional: true, showWhen: { command: ['write_memory'] } }),
            f('length', 'number', 'How many bytes to read', { min: 1, max: 64, optional: true, showWhen: { command: ['read_memory'] } }),
            f('text', 'template', 'Message', { optional: true, showWhen: { command: ['message'] } }),
        ],
        templates: ['bytes', 'text'],
        validate(s, out, err) {
            out.emulator = s.emulator === 'bizhawk' ? 'bizhawk' : 'retroarch';
            out.command = Object.hasOwn(EMULATOR_COMMANDS, s.command) ? s.command : 'pause';
            if (out.command === 'load_slot') {
                const n = Number(s.slot);
                if (!Number.isInteger(n) || n < 0 || n > 999) err('the slot is 0 to 999.');
                out.slot = Number.isInteger(n) ? Math.min(999, Math.max(0, n)) : 0;
            }
            if (out.command === 'read_memory' || out.command === 'write_memory') {
                out.address = txt(s.address, 12).trim();
                if (!HEX.test(out.address)) err('enter the memory address in hex, such as 7E0DBE.');
            }
            if (out.command === 'write_memory') {
                out.bytes = txt(s.bytes, 400).trim();
                if (!out.bytes || (!out.bytes.includes('{') && !BYTES.test(out.bytes))) err('enter the bytes in hex, separated by spaces (up to 64).');
            }
            if (out.command === 'read_memory') {
                const n = Number(s.length ?? 1);
                out.length = Number.isInteger(n) && n >= 1 && n <= 64 ? n : 1;
            }
            if (out.command === 'message') {
                out.text = txt(s.text, 200).trim();
                if (!out.text) err('enter the message.');
            }
        } },
    { type: 'game.effect', label: 'Game mod: start an effect (game connector)', target: 'studio', capability: 'gameconnector', group: 'Games', phase: 2, execute: noop,
        fields: [
            f('code', 'template', 'The effect\'s code in the mod, such as spawn_creeper'),
            f('parameters', 'template', 'Extra values, separated by commas (optional)', { optional: true }),
            f('quantity', 'template', 'How many (empty: 1; {args.quantity} on the Effect board)', { optional: true }),
            f('duration', 'number', 'For timed effects: seconds (empty: the mod decides)', { min: 1, max: 600, optional: true }),
            f('viewer', 'template', 'Viewer name the mod may show (empty: {user.name})', { optional: true }),
        ],
        templates: ['code', 'parameters', 'quantity', 'viewer'],
        help: 'The mod must be connected to Studio\'s game connector (Games tab). If it says the effect failed or is not available, the step fails and an Effect board request is refunded.',
        validate(s, out, err) {
            out.code = txt(s.code, 64).trim();
            if (!out.code || (!out.code.includes('{') && !/^[\w.:-]{1,64}$/.test(out.code))) err('enter the effect code (letters, numbers and _ . : -).');
            out.parameters = txt(s.parameters, 300).trim();
            out.quantity = txt(s.quantity, 40).trim();
            out.viewer = txt(s.viewer, 80).trim();
            if (s.duration !== '' && s.duration != null) {
                const n = Number(s.duration);
                if (!Number.isInteger(n) || n < 1 || n > 600) err('the time is 1 to 600 seconds.');
                else out.duration = n;
            }
        } },
]);

export const BOARD_ACTION_LABELS = Object.freeze({ open: 'Open it', close: 'Close it', pause: 'Pause it', resume: 'Resume it', clear: 'Refund everything waiting' });

/** Server steps; `deps` = { board(): the effects service, rewards(): the reward manager, youtube(): the YouTube service }. */
export function serverSteps(deps) {
    const lines = (s) => String(s ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return [
        { type: 'effects.board', label: 'Effect board: open, close, pause or resume', target: 'server', group: 'Effect board',
            fields: [f('what', 'select', 'Do', { options: Object.keys(BOARD_ACTION_LABELS), default: 'open', optionLabels: BOARD_ACTION_LABELS })],
            validate(s, out) { out.what = Object.hasOwn(BOARD_ACTION_LABELS, s.what) ? s.what : 'open'; },
            async execute(step, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: `would ${BOARD_ACTION_LABELS[step.what].toLowerCase()}` };
                const svc = deps.board();
                if (!svc) return { status: 'failed', detail: 'the Effect board is not loaded' };
                const r = await svc.control(ctx.profile, step.what, 'an automation');
                return r.ok ? { status: 'ok', detail: r.detail || BOARD_ACTION_LABELS[step.what] } : { status: 'failed', detail: r.error || 'failed' };
            } },
        { type: 'rewards.group', label: 'Channel point rewards: switch a group on or off', target: 'server', group: 'Channel points', platforms: ['twitch', 'kick'],
            fields: [f('group', 'text', 'Group name (Rewards page)'), f('state', 'select', 'Make it', { options: ['on', 'off'], default: 'on' })],
            validate(s, out, err) {
                out.group = txt(s.group, 30).trim().toLowerCase().replace(/\s+/g, '-');
                if (!/^[a-z0-9_-]{1,30}$/.test(out.group)) err('enter the group name (letters, numbers, - or _).');
                out.state = s.state === 'off' ? 'off' : 'on';
            },
            async execute(step, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: `would switch the ${step.group} rewards ${step.state}` };
                const svc = deps.board();
                if (!svc) return { status: 'failed', detail: 'rewards are not loaded' };
                const r = await svc.setGroup(ctx.profile, step.group, step.state === 'on');
                return r.ok ? { status: r.failed ? 'failed' : 'ok', detail: r.detail } : { status: 'failed', detail: r.error };
            } },
        { type: 'youtube.poll', label: 'Start a YouTube poll', target: 'server', group: 'Polls and predictions', platforms: ['youtube'],
            fields: [f('question', 'template', 'Question'), f('choices', 'lines', 'Choices, one per line (2 to 4)')], templates: ['question'],
            help: 'Only while you are live on YouTube. A poll costs part of the daily YouTube allowance; votes award nothing.',
            validate(s, out, err) {
                out.question = txt(s.question, 100).trim();
                if (!out.question) err('enter the question.');
                const c = Array.isArray(s.choices) ? s.choices.map((x) => txt(x, 35).trim()).filter(Boolean) : lines(s.choices).map((x) => x.slice(0, 35));
                if (c.length < 2 || c.length > 4) err('a YouTube poll has 2 to 4 choices.');
                out.choices = c.slice(0, 4);
            },
            async execute(step, ctx) {
                const q = (await ctx.render(step.question)).trim().slice(0, 100);
                if (ctx.dryRun) return { status: 'dry', detail: `would start a YouTube poll: ${q}` };
                const yt = deps.youtube();
                if (!yt?.createPoll) return { status: 'skipped', detail: 'YouTube is not set up on this server' };
                const r = await yt.createPoll({ profileId: ctx.profile.id, question: q, options: step.choices });
                return r.ok ? { status: 'ok', detail: `YouTube poll started: ${q}` } : { status: 'failed', detail: r.error };
            } },
        { type: 'youtube.poll_end', label: 'End the YouTube poll', target: 'server', group: 'Polls and predictions', platforms: ['youtube'], fields: [],
            async execute(step, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: 'would end the YouTube poll' };
                const yt = deps.youtube();
                if (!yt?.closePoll) return { status: 'skipped', detail: 'YouTube is not set up on this server' };
                const r = await yt.closePoll({ profileId: ctx.profile.id });
                return r.ok ? { status: 'ok', detail: 'YouTube poll ended' } : { status: 'failed', detail: r.error };
            } },
    ];
}

export const EFFECT_EVENT_TYPES = Object.freeze([
    { type: 'effect.done', label: 'An Effect board request finished', group: 'Effect board', platforms: ['twitch', 'kick', 'bot'], fields: ['user', 'message'],
        sample: { platform: 'twitch', type: 'effect.done', message: 'Shake the camera', amount: 300, currency: 'points', user: { id: '1', login: 'viewer', name: 'Viewer', roles: [] },
            metadata: { effect: 'Shake the camera', effectId: 'a1b2c3d4e5f6', option: '', quantity: 1, status: 'done', payment: 'points' } } },
    { type: 'game.event', label: 'A game on your PC reported something', group: 'Games', platforms: ['studio'], fields: ['message'],
        sample: { platform: 'studio', type: 'game.event', message: 'boss_defeated', metadata: { game: 'A game mod', name: 'boss_defeated', value: '1' } } },
]);

export default { STUDIO_GAME_ACTIONS, serverSteps, EFFECT_EVENT_TYPES, EMULATOR_COMMANDS, BOARD_ACTION_LABELS };
