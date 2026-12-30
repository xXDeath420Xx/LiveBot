/*
 * Stream bot import: the Streamer.bot sub-actions that have a step of the same kind in CertiFried. convertSubActions()
 * (streamerbot.js) asks this table for every type its own switch does not handle; the older mappings and their evidence are there.
 *
 * Field names are Streamer.bot's own property names (1.0.x), checked on 2026-12-29 against real import strings: the ones in the
 * public Streamer.bot docs and on its extensions site. What those showed:
 *   - "Run action" keeps its misspelled field runImmedately;
 *   - a state is 0 on, 1 off, 2 toggle. Chat modes keep it in `status`: an action called "Start game" has slow mode status 0 with
 *     5 seconds, its "End game" has status 1 with 0;
 *   - a wait is milliseconds, as text ("1000"); the volume of a sound goes from 0 to 1;
 *   - "Set global variable" changed: since 1.0 it has an autoType field and `source` means 0 value, 1 add, 2 subtract, 3 remove.
 *     Older files have no autoType and use other numbers, so those steps are left to the streamer;
 *   - "If/Else" keeps its two lists in sub-actions 99901 (true) and 99902 (false). Older files run other actions instead.
 * A step whose settings cannot be read for certain is not guessed: it is reported, with what to add by hand (catalog.js).
 *
 *   SB_STEPS[name](s, h)   s: the sub-action. h, made by convertSubActions:
 *     push(step), note(text), gap(key, extra), media({ path, kind })
 *     text(value, max)     the text with its %variables% translated; clean(value) → the same, or null when one is not known here
 *     arg(name, token)     from here on %name% is this run's argument {args.name} (or `token`); returns the argument's name
 *     steps(list, random)  converts nested sub-actions into a step list
 *     depth, ctx           ctx: { timers, commands, queues, rewards, actions } (Map id → the entry in the file)
 *
 * Tested in tests/stream-bot-import-steps.test.js.
 */
import { slugKey } from './variables.js';
import { RAW_ALLOWED } from '../devices/studio-extras.js';

const num = (v, d = null) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const lines = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/\r?\n/)).map((x) => String(x ?? '').trim()).filter(Boolean);
const EMPTY_ID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
/** 0 on, 1 off, 2 toggle (true / false in some versions), or null. */
const state = (v) => (v === true || v === 0 || v === '0' ? 'on' : v === false || v === 1 || v === '1' ? 'off' : v === 2 || v === '2' ? 'toggle' : null);
const onOff = (v) => { const s = state(v); return s === 'toggle' ? null : s; };

/** An argument name CertiFried accepts ({args.name}), or ''. */
export const argName = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);

/** 'C:\Sounds\airhorn.mp3' → { folder: 'Sounds', file: 'airhorn.mp3', stem: 'airhorn' }. */
export function splitPath(path) {
    const parts = String(path ?? '').split(/[\\/]/).map((x) => x.trim()).filter(Boolean);
    const file = parts.pop() || '';
    const folder = parts.length && !/^[a-z]:$/i.test(parts[parts.length - 1]) ? parts[parts.length - 1] : '';
    return { folder, file, stem: file.replace(/\.[a-z0-9]{2,4}$/i, '') };
}

/** The name a sound or overlay file gets when it is uploaded: its file name without the extension. */
const soundName = (path) => splitPath(path).stem.slice(0, 80);

// ── keys ────────────────────────────────────────────────────────────────────────────────────
const KEY_NAMES = Object.freeze({
    return: 'Enter', enter: 'Enter', escape: 'Escape', esc: 'Escape', space: 'Space', tab: 'Tab', back: 'Backspace', backspace: 'Backspace', delete: 'Delete', insert: 'Insert',
    home: 'Home', end: 'End', pageup: 'PageUp', prior: 'PageUp', pagedown: 'PageDown', next: 'PageDown', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
    capital: 'CapsLock', capslock: 'CapsLock', oemminus: 'Minus',
});
/** Streamer.bot's key name and modifier flags (1 Alt, 2 Ctrl, 4 Shift, 8 Windows) → 'Ctrl+Shift+F13', or null. */
export function sbKeys(key, modifiers) {
    if (typeof key !== 'string') return null;
    const k = key.trim();
    let name = null;
    if (/^[a-z]$/i.test(k)) name = k.toUpperCase();
    else if (/^d?[0-9]$/i.test(k)) name = k.slice(-1);
    else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(k)) name = k.toUpperCase();
    else if (/^num(pad)?[0-9]$/i.test(k)) name = `Num${k.slice(-1)}`;
    else name = KEY_NAMES[k.toLowerCase()] || null;
    const m = num(modifiers, 0);
    if (!name || !Number.isInteger(m) || m < 0 || m > 15) return null;
    return [m & 2 ? 'Ctrl' : '', m & 1 ? 'Alt' : '', m & 4 ? 'Shift' : '', m & 8 ? 'Win' : '', name].filter(Boolean).join('+');
}

// ── small builders ──────────────────────────────────────────────────────────────────────────
/** A moderation step about the person behind the event, or a named one. An empty name is never read as "whoever is there". */
function person(type, platform, extra = () => ({})) {
    return (s, h) => {
        const v = h.text(s.userLogin, 200).trim();
        if (!v) { h.gap('mod.timeout', ' (nobody is named)'); return; }
        h.push({ type, platform, ...(v === '{user.name}' ? { who: 'event', viewer: '' } : { who: 'named', viewer: v }), ...extra(s, h) });
    };
}
const timeoutOf = (s, h) => ({ seconds: clamp(Math.round(num(s.duration, 600)), 1, 1209600), reason: h.text(s.reason, 500) });
const reasonOf = (s, h) => ({ reason: h.text(s.reason, 500) });
const group = (type) => (s, h) => {
    const v = h.text(s.userLogin, 200).trim();
    const g = String(s.groupName ?? '').trim().slice(0, 40);
    if (!v || !g) { h.gap('unknown.effect'); return; }
    h.push({ type, group: g, ...(v === '{user.name}' ? { who: 'event', viewer: '' } : { who: 'named', viewer: v }) });
};
const chatMode = (mode) => (s, h) => {
    const st = onOff(s.status);
    if (!st) { h.gap('unknown.effect'); return; }
    const value = num(s.duration);
    h.push({ type: 'mod.chat_mode', platform: 'twitch', mode, state: st, ...(st === 'on' && value > 0 ? { value: Math.round(value) } : {}) });
};
/** A step of one name field, such as VTube Studio's hotkeys. */
const named = (type, field, ...from) => (s, h) => {
    const v = h.text(from.map((k) => s[k]).find((x) => x != null && String(x).trim() !== ''), 200).trim();
    if (v) h.push({ type, [field]: v }); else h.gap('unknown.effect');
};
const voicemod = (what) => (s, h) => {
    const st = state(s.state);
    if (st) h.push({ type: 'voicemod.toggle', what, state: st }); else h.gap('unknown.effect');
};
const OURS_ONLY = 'It works for rewards CertiFried made: recreate the reward on the Import page, or make a CertiFried copy under Channel point rewards';
/** One change to a channel point reward. Named by its title when the file has it: the title stays when the reward is made again under CertiFried. */
const reward = (platform, change) => (s, h) => {
    const id = String(s.rewardId ?? '').trim();
    const c = id ? change(s, h) : null;
    if (!c) { h.gap('unknown.effect'); return; }
    h.push({ type: 'reward.update', platform, reward: (platform === 'twitch' && h.ctx.rewards?.get(id)?.title) || h.text(id, 100), enabled: 'keep', paused: 'keep', ...c });
    h.note(OURS_ONLY);
};
const enabledState = (s) => { const st = onOff(s.state); return st ? { enabled: st === 'on' ? 'yes' : 'no' } : null; };
const wholeOf = (key, field) => (s) => { const n = num(s[field]); return s.additive === true || n == null || n < 0 ? null : { [key]: Math.round(n) }; };
const costOf = (s) => { const n = num(s.cost); return num(s.operator, 0) !== 0 || n == null || n < 1 ? null : { cost: String(Math.round(n)) }; };
const textOf = (key, field) => (s, h) => { const t = h.text(s[field], 200).trim(); return t ? { [key]: t } : null; };

/** A file on the PC → the folder and file of a Studio step (Studio opens files only in folders the streamer allowed), or null. */
function pcFile(path, h) {
    const p = splitPath(path);
    if (!p.folder || !p.file || /[%~]/.test(p.folder) || !/^[\w .()-]{1,60}$/.test(p.folder)) return null;
    h.note(`Allow the folder in CertiFried Studio first (Triggers, Folders Studio may use) with the name "${p.folder}": ${String(path).slice(0, 200)}`);
    return { folder: p.folder, file: h.text(p.file, 200) };
}

/** If/Else operations → an event detail check on an argument. Regular expressions (3) have no match. */
const IF_OPS = Object.freeze({ 0: 'eq', 1: 'neq', 2: 'contains', 4: 'lt', 5: 'gt', 6: 'missing', 7: 'eq', 8: 'neq', 9: 'missing' });

export const SB_STEPS = Object.freeze({
    // ── basics ──
    PlaySound(s, h) {
        const path = String(s.soundFile ?? '').trim();
        const sound = soundName(path);
        if (!sound || /[%~]/.test(path)) { h.gap('unknown.effect'); return; }
        const v = num(s.volume, 1);
        h.media({ path, kind: 'sound' });
        h.push({ type: 'sound.play', sound, volume: clamp(Math.round(v <= 1 ? v * 100 : v), 0, 100), mode: 'overlap' });
        if (s.finishBeforeContinuing === true) h.note('Streamer.bot waited for the sound to end. Here the next step starts at once: add a Wait step if it has to wait');
    },
    StopAllSoundPlayback(s, h) { h.push({ type: 'sound.stop' }); },
    DelayAction(s, h) {
        const ms = num(s.value);
        if (ms == null) { h.gap('unknown.effect'); return; }
        const to = s.random === true ? num(s.maxValue) : null;
        const want = (to != null && to > ms ? (ms + to) / 2 : ms) / 1000;
        if (want <= 0) return;
        h.push({ type: 'delay', seconds: clamp(Math.round(want * 10) / 10, 0.1, 600) });
        if (to != null && to > ms) h.note(`A random wait of ${ms / 1000} to ${to / 1000} seconds became ${Math.round(want * 10) / 10} seconds`);
        if (want > 600) h.note(`A wait of ${want} seconds was shortened to 600 seconds`);
    },
    Action(s, h) {
        const id = String(s.actionId ?? '').trim();
        if (!id || EMPTY_ID.test(id)) { h.note('A "Run action" step had no action picked, so it was left out'); return; }
        h.push({ type: 'automation.run', _link: { source: 'streamerbot', kind: 'action', sourceId: id, name: h.ctx.actions?.get(id)?.name || '' } });
    },
    SetActionState(s, h) {
        const id = String(s.actionId ?? '').trim();
        const st = state(s.state);
        if (!id || !st || EMPTY_ID.test(id)) { h.gap('unknown.effect'); return; }
        h.push({ type: 'automation.state', state: st, _link: { source: 'streamerbot', kind: 'action', sourceId: id, name: h.ctx.actions?.get(id)?.name || '' } });
    },
    SetTimerState(s, h) {
        const timer = h.ctx.timers?.get(String(s.timerId))?.name;
        const st = state(s.state);
        if (timer && st) h.push({ type: 'timer.state', timer: String(timer).slice(0, 100), state: st }); else h.gap('unknown.effect');
    },
    SetCommandState(s, h) {
        const c = h.ctx.commands?.get(String(s.commandId));
        const st = state(s.state);
        if (c && st) h.push({ type: 'command.state', state: st, platform: 'all', _link: { source: 'streamerbot', kind: 'command', sourceId: String(c.id), name: c.name || '' } });
        else h.gap('unknown.effect');
    },
    KeyboardPress(s, h) {
        const keys = sbKeys(s.key, s.modifiers);
        if (keys) h.push({ type: 'studio.hotkey', keys }); else h.gap('unknown.effect');
    },
    RunExecutable(s, h) { h.gap('program.run'); },
    LogEntry(s, h) {
        const text = h.text(s.message, 500).trim();
        if (text) h.push({ type: 'log', text, level: num(s.logLevel, 2) >= 3 ? 'warn' : 'info' });
    },
    WriteToFile(s, h) {
        const f = pcFile(s.file, h);
        if (!f) { h.gap('unknown.effect'); return; }
        h.push({ type: 'file.write', ...f, text: h.text(s.text, 2000), mode: s.append === true ? 'line' : 'overwrite' });
    },
    SetActionQueuePauseState(s, h) {
        const queue = h.ctx.queues?.get(String(s.actionQueueId))?.name;
        const st = num(s.state);
        if (!queue || (st !== 0 && st !== 1)) { h.gap('unknown.effect'); return; }
        h.push({ type: st === 0 ? 'queue.pause' : 'queue.resume', queue: String(queue).slice(0, 40) });
        if (st === 0 && s.clear === true) h.push({ type: 'queue.clear', queue: String(queue).slice(0, 40) });
    },
    ClearActionQueue(s, h) {
        const queue = h.ctx.queues?.get(String(s.actionQueueId))?.name;
        if (queue) h.push({ type: 'queue.clear', queue: String(queue).slice(0, 40) }); else h.gap('unknown.effect');
    },

    // ── values ──
    GlobalSet(s, h) {
        const key = /[%~]/.test(String(s.variableName ?? '')) ? null : slugKey(s.variableName);
        const dest = num(s.destination, 0);
        const how = num(s.source);
        if (!key || !('autoType' in s) || ![0, 1].includes(dest) || ![0, 1, 2, 3].includes(how)) { h.gap('variable.argument'); return; }
        const scope = dest === 1 ? 'user' : 'channel';
        if (how === 0 || how === 3) h.push({ type: 'variable.set', scope, key, value: how === 3 ? '' : h.text(s.value, 1000) });
        else {
            const by = num(s.value);
            if (!Number.isInteger(by) || by < 0 || by > 1000) { h.gap('variable.argument', ' (it adds or takes away something other than a whole number up to 1000)'); return; }
            h.push({ type: 'variable.increment', scope, key, by: how === 1 ? by : -by });
        }
        if (s.persisted === false) h.note(`Streamer.bot forgot "${key}" when it closed; here it stays until it is changed`);
    },
    GlobalGet(s, h) {
        const key = /[%~]/.test(String(s.variableName ?? '')) ? null : slugKey(s.variableName);
        const from = num(s.source, 0);
        const name = String(s.destinationVariable || s.variableName || '').trim();
        if (!key || ![0, 1].includes(from) || !argName(name)) { h.gap('variable.argument'); return; }
        // Read when it is used, so it shows the value of that moment; a copy in {args.name} is only made for a check (LogicIf).
        h.arg(name, `{${from === 1 ? 'db' : 'sdb'}:get:${key}}`);
        if (s.defaultValue != null && String(s.defaultValue) !== '') h.note(`"${key}" is empty until it is set (Streamer.bot used ${String(s.defaultValue).slice(0, 40)} until then)`);
    },
    GetRandomNumber(s, h) {
        const lo = num(s.min);
        const hi = num(s.max);
        if (num(s.randomType, 0) !== 0 || !Number.isInteger(lo) || !Number.isInteger(hi)) { h.gap('unknown.effect'); return; }
        h.push({ type: 'args.set', name: h.arg('randomNumber'), value: `{random:${Math.min(lo, hi)}-${Math.max(lo, hi)}}` });
    },
    FetchUrl(s, h) {
        const url = h.clean(s.url);
        const name = argName(s.variableName);
        if (s.parseAsJson === true || !name || !url || !/^https:\/\/[^\s|]+$/i.test(url)) { h.gap('web.request'); return; }
        h.push({ type: 'args.set', name: h.arg(s.variableName), value: `{api:${url}}` });
    },
    // These only fill in values that texts here have of their own ({channel.name}, {arg1}, {stream.viewers}).
    TwitchAddBroadcasterInformation() {}, KickAddBroadcasterInformation() {}, YouTubeAddBroadcasterInformation() {},
    TwitchAddViewerCount(s, h) { h.arg('viewerCount', '{stream.viewers}'); },
    AddTargetInfo(s, h) {
        const who = h.text(s.userLogin, 100).trim();
        if (who && /^\{(arg1|user\.name|touser)\}$/.test(who)) for (const n of ['targetUser', 'targetUserName']) h.arg(n, who);
        else h.gap('unknown.effect');
    },

    // ── flow ──
    LogicIf(s, h) {
        const kids = Array.isArray(s.subActions) ? s.subActions : [];
        const part = (type) => kids.find((k) => Number(k?.type) === type);
        const [yes, no] = [part(99901), part(99902)];
        const op = IF_OPS[num(s.operation, -1)];
        const raw = String(s.input ?? '').trim();
        // "Does not exist" takes the argument's name with or without the percent signs; every other check needs a variable in it.
        const input = raw && op === 'missing' && num(s.operation) === 6 && !/%/.test(raw) ? `%${raw}%` : raw;
        const value = String(s.value ?? '');
        const text = /%|~/.test(input) ? h.clean(input) : null;
        if (!op || text == null || (!yes && !no) || h.depth >= 3 || (op !== 'missing' && /[%~]/.test(value))) { h.gap('flow.conditional'); return; }
        const then = yes ? h.steps(yes.subActions, yes.random === true) : [];
        const other = no ? h.steps(no.subActions, no.random === true) : [];
        if (!then.length && !other.length) { h.gap('flow.conditional'); return; }
        const name = h.checkArg();
        h.push({ type: 'args.set', name, value: text });
        h.push({ type: 'if', check: { type: 'metadata', path: `args.${name}`, op: op === 'missing' ? 'eq' : op, value: op === 'missing' ? '' : value }, then, else: other });
    },
    LogicSwitch(s, h) {
        const kids = Array.isArray(s.subActions) ? s.subActions : [];
        const text = h.clean(s.input);
        const cases = kids.filter((k) => Number(k?.type) === 99903);
        const other = kids.find((k) => Number(k?.type) === 99904);
        if (!text || !/[{]/.test(text) || !cases.length || cases.length > 10 || h.depth >= 3 || cases.some((c) => !lines(c.values).length || lines(c.values).some((v) => /[|%~]/.test(v)))) { h.gap('flow.conditional'); return; }
        h.push({ type: 'switch', value: text, cases: cases.map((c) => ({ match: lines(c.values).join('|').slice(0, 200), actions: h.steps(c.subActions, c.random === true) })),
            otherwise: other ? h.steps(other.subActions, other.random === true) : [] });
        if (cases.some((c) => c.caseSensitive === true)) h.note('Its cases were case sensitive; here capital letters make no difference');
    },
    LogicWhile(s, h) { h.gap('flow.conditional'); },
    LogicLoopBreak(s, h) { h.gap('flow.conditional'); },
    LogicLoopContinue(s, h) { h.gap('flow.conditional'); },
    Break(s, h) { h.push({ type: 'flow.break', what: 'run' }); },

    // ── chat ──
    KickSendMessage(s, h) {
        const text = h.text(s.text, 2000);
        if (!text.trim()) return;
        h.push({ type: 'chat.send', platform: 'kick', text, ...(/^!\S+$/.test(text.trim()) ? { _commandText: text.trim() } : {}) });
    },
    ReplyToMessage(s, h) {
        const text = h.text(s.text, 2000).trim();
        const id = String(s.replyId ?? '').trim();
        if (!text) return;
        if (!id || /^%(msgId|messageId)%$/i.test(id)) h.push({ type: 'chat.reply', text }); else h.gap('unknown.effect');
    },
    KickReplyToMessage(s, h) { SB_STEPS.ReplyToMessage(s, h); },
    TwitchPinChatMessage(s, h) {
        if (!/^%(msgId|messageId)%$/i.test(String(s.messageId ?? '').trim())) { h.gap('unknown.effect'); return; }
        const n = num(s.duration, 0);
        h.push({ type: 'chat.pin', seconds: n > 0 ? clamp(Math.round(n), 30, 1800) : 0 });
    },
    TwitchUnpinChatMessage(s, h) { h.push({ type: 'chat.unpin' }); },
    SpeakerBotSpeak(s, h) {
        const text = h.text(s.message, 500).trim();
        if (!text) { h.gap('tts.speak'); return; }
        h.push({ type: 'tts.say', text, voice: '', dropCommand: 'yes' });
        if (s.alias) h.note(`Speaker.bot spoke this with "${String(s.alias).slice(0, 60)}"; pick a voice in the step`);
    },
    SpeakerBotSpeakUdp(s, h) { SB_STEPS.SpeakerBotSpeak(s, h); },
    SpeakerBotStopSpeaking(s, h) { h.push({ type: 'tts.control', action: 'skip' }); },
    SpeakerBotClearPending(s, h) { h.push({ type: 'tts.control', action: 'clear' }); },

    // ── moderation ──
    TwitchTimeoutUser: person('mod.timeout', 'twitch', timeoutOf), KickTimeoutUser: person('mod.timeout', 'kick', timeoutOf),
    TwitchBanUser: person('mod.ban', 'twitch', reasonOf), KickBanUser: person('mod.ban', 'kick', reasonOf),
    TwitchUnbanUser: person('mod.unban', 'twitch'), TwitchUnTimeoutUser: person('mod.unban', 'twitch'), KickUnbanUser: person('mod.unban', 'kick'), KickUnTimeoutUser: person('mod.unban', 'kick'),
    TwitchWarnUser(s, h) {
        if (h.text(s.reason, 500).trim()) person('mod.warn', 'twitch', reasonOf)(s, h); else h.gap('mod.timeout', ' (the warning has no text)');
    },
    TwitchAddVip: person('mod.vip', 'twitch', () => ({ change: 'add' })), TwitchRemoveVip: person('mod.vip', 'twitch', () => ({ change: 'remove' })),
    TwitchAddModerator: person('mod.moderator', 'twitch', () => ({ change: 'add' })), TwitchRemoveModerator: person('mod.moderator', 'twitch', () => ({ change: 'remove' })),
    SubscriberOnly: chatMode('subscribers'), EmoteOnly: chatMode('emote'), SlowMode: chatMode('slow'), TwitchFollowMode: chatMode('followers'),
    TwitchUpdateShieldModeStatus(s, h) {
        const st = onOff(s.status);
        if (st) h.push({ type: 'mod.shield', platform: 'twitch', state: st }); else h.gap('unknown.effect');
    },
    TwitchAddUserToGroup: group('group.add'), KickAddUserToGroup: group('group.add'), TwitchRemoveUserFromGroup: group('group.remove'), KickRemoveUserFromGroup: group('group.remove'),

    // ── the stream ──
    TwitchStartRaid(s, h) {
        const target = h.text(s.userLogin, 200).trim();
        if (target) h.push({ type: 'stream.raid', target }); else h.gap('unknown.effect');
    },
    TwitchCancelRaid(s, h) { h.push({ type: 'stream.raid_cancel' }); },
    CreateStreamMarker(s, h) { h.push({ type: 'stream.marker', description: h.text(s.description, 140) }); },
    TwitchSnoozeAd(s, h) { h.push({ type: 'stream.ad_snooze' }); },
    TwitchCreatePoll(s, h) {
        const title = h.text(s.title, 300).trim();
        const choices = lines(s.choices).map((c) => h.text(c, 100)).slice(0, 5);
        if (!title || choices.length < 2) { h.gap('unknown.effect'); return; }
        h.push({ type: 'stream.poll', title, choices: choices.join('\n'), duration: clamp(Math.round(num(s.duration, 120)), 15, 1800) });
        if (num(s.channelPointsPerVote, 0) > 0) h.note('Its extra votes for channel points were not kept');
    },
    TwitchTerminateActivePoll(s, h) { h.push({ type: 'stream.poll_end', show: 'show' }); },
    TwitchArchiveActivePoll(s, h) { h.push({ type: 'stream.poll_end', show: 'archive' }); },
    TwitchCreatePrediction(s, h) {
        const title = h.text(s.title, 300).trim();
        const outcomes = lines(s.outcomes).map((c) => h.text(c, 100)).slice(0, 10);
        if (!title || outcomes.length < 2) { h.gap('unknown.effect'); return; }
        h.push({ type: 'stream.prediction', title, outcomes: outcomes.join('\n'), window: clamp(Math.round(num(s.predictionWindow, 120)), 30, 1800) });
    },
    TwitchCancelActivePrediction(s, h) { h.push({ type: 'stream.prediction_end', action: 'cancel' }); },
    TwitchLockActivePrediction(s, h) { h.push({ type: 'stream.prediction_end', action: 'lock' }); },
    TwitchResolveLastPredictionByTitle(s, h) {
        const winner = h.text(s.outcomeTitle, 200).trim();
        if (winner) h.push({ type: 'stream.prediction_end', action: 'resolve', winner }); else h.gap('unknown.effect');
    },
    KickSetChannelTitle(s, h) {
        const title = h.text(s.title, 300).trim();
        if (title) h.push({ type: 'stream.title', platform: 'kick', title }); else h.gap('unknown.effect');
    },
    KickSetChannelCategory(s, h) {
        const category = h.text(s.categoryName, 200).trim();
        if (category) h.push({ type: 'stream.category', platform: 'kick', category }); else h.gap('unknown.effect');
    },
    YouTubeSetTitle(s, h) {
        const title = h.text(s.title, 2000).trim();
        if (title) h.push({ type: 'youtube.title', title, description: '' }); else h.gap('unknown.effect');
    },
    YouTubeSetTitleAndDescription(s, h) {
        const title = h.text(s.title, 2000).trim();
        if (title) h.push({ type: 'youtube.title', title, description: h.text(s.description, 2000) }); else h.gap('unknown.effect');
    },
    ClearChannelTags(s, h) { h.push({ type: 'stream.tags', mode: 'set', tags: '' }); },
    SetChannelTags(s, h) { h.push({ type: 'stream.tags', mode: 'set', tags: lines(s.tags).map((t) => h.text(t, 60)).join(', ').slice(0, 400) }); },
    AddChannelTag(s, h) { const t = h.text(s.tag, 60).trim(); if (t) h.push({ type: 'stream.tags', mode: 'add', tags: t }); else h.gap('unknown.effect'); },
    RemoveChannelTag(s, h) { const t = h.text(s.tag, 60).trim(); if (t) h.push({ type: 'stream.tags', mode: 'remove', tags: t }); else h.gap('unknown.effect'); },

    // ── channel points ──
    RedemptionStatus(s, h) {
        const st = num(s.status);
        if (st !== 0 && st !== 1) { h.gap('unknown.effect'); return; }
        h.push({ type: 'redemption.update', result: st === 0 ? 'fulfil' : 'refund' });
        h.note(OURS_ONLY);
    },
    RewardSetEnabledState: reward('twitch', enabledState), KickChannelRewardSetEnabledState: reward('kick', enabledState),
    RewardSetCost: reward('twitch', costOf), KickChannelRewardSetCost: reward('kick', costOf),
    RewardSetTitle: reward('twitch', textOf('title', 'title')), KickChannelRewardSetTitle: reward('kick', textOf('title', 'title')),
    RewardSetPrompt: reward('twitch', textOf('prompt', 'prompt')), KickChannelRewardSetDescription: reward('kick', textOf('prompt', 'description')),
    RewardSetCooldown: reward('twitch', wholeOf('cooldown', 'cooldown')),
    RewardSetMaxPerStream: reward('twitch', wholeOf('maxPerStream', 'redeems')), RewardSetMaxPerUserPerStream: reward('twitch', wholeOf('maxPerUser', 'redeems')),

    // ── OBS (Streamlabs Desktop steps come here under the OBS name, with a note) ──
    // Recording is stored as 0 start, 1 stop, 2 pause, 3 resume (read from Streamlabs Desktop steps, which keep it the same way). It was not
    // seen in an OBS file, so the note asks for a look and the switchover holds the automation until the streamer ticks it.
    ObsRecording(s, h) {
        const st = { 0: 'start', 1: 'stop', 2: 'pause', 3: 'resume' }[num(s.state, -1)];
        if (!st) { h.gap('unknown.effect'); return; }
        h.push({ type: 'obs.record', state: st });
        h.note(`Its recording step was read as "${st}": check that is what you want before turning it on`);
    },
    ObsSetMediaState(s, h) {
        const st = { 0: 'play', 1: 'pause', 2: 'restart', 3: 'stop', 4: 'next', 5: 'previous' }[num(s.state, -1)];
        const source = h.text(s.sourceName, 200).trim();
        if (!st || !source) { h.gap('obs.media'); return; }
        h.push({ type: 'obs.media', source, state: st });
        h.note(`Its media step was read as "${st}": check that is what you want before turning it on`);
    },
    ObsSetMediaSourceFile(s, h) {
        const f = h.text(s.sourceName, 200).trim() ? pcFile(s.fileName, h) : null;
        if (f) h.push({ type: 'obs.media_file', source: h.text(s.sourceName, 200).trim(), ...f }); else h.gap('unknown.effect');
    },
    ObsSetImageSourceFile(s, h) { SB_STEPS.ObsSetMediaSourceFile(s, h); },
    ObsFlipSource(s, h) {
        const flip = ['horizontal', 'vertical', 'both'][num(s.flipMode, -1)];
        const source = h.text(s.sourceName, 200).trim();
        if (flip && source) h.push({ type: 'obs.transform', scene: h.text(s.sceneName, 200), source, flip }); else h.gap('obs.transform');
    },
    ObsRotateSource(s, h) {
        const deg = num(s.degrees);
        const source = h.text(s.sourceName, 200).trim();
        if (s.additive === true || deg == null || !source) { h.gap('obs.transform'); return; }
        h.push({ type: 'obs.transform', scene: h.text(s.sceneName, 200), source, rotation: clamp(deg, -360, 360), flip: '' });
    },
    ObsSetColorSourceColor(s, h) {
        const m = String(s.color ?? '').trim().match(/^#?(?:[0-9a-f]{2})?([0-9a-f]{6})$/i);
        const source = h.text(s.sourceName, 200).trim();
        if (m && source && s.random !== true) h.push({ type: 'obs.color', source, color: `#${m[1].toLowerCase()}` }); else h.gap('unknown.effect');
    },
    ObsCreateRecordChapter(s, h) { h.push({ type: 'obs.record_chapter', name: h.text(s.chapterName, 300) }); },
    ObsSetRandomSceneSourceVisible(s, h) { h.push({ type: 'obs.random_source', scene: h.text(s.sceneName, 200), sources: '' }); },
    ObsRaw(s, h) {
        let body = null;
        try { body = JSON.parse(String(s.raw ?? '').trim() || '{}'); } catch { body = null; }
        const request = String(body?.requestType || s.name || '').trim();
        const data = body && typeof body === 'object' ? (body.requestType ? body.requestData ?? {} : body) : null;
        if (!data || typeof data !== 'object' || Array.isArray(data)) { h.gap('unknown.effect'); return; }
        if (!RAW_ALLOWED.has(request)) { h.gap('obs.raw', ` (${request.slice(0, 80) || 'no request name'})`); return; }
        h.push({ type: 'obs.raw', request, data: Object.keys(data).length ? h.text(JSON.stringify(data), 20000) : '' });
        h.note('Raw OBS requests run only when you turn them on in CertiFried Studio (Settings, Allow automations\' "OBS: raw request" step)');
    },

    // ── apps on the PC (CertiFried Studio, Apps) ──
    VoiceModSelectVoice: named('voicemod.voice', 'voice', 'voiceName'), VoiceModSelectVoiceByName: named('voicemod.voice', 'voice', 'voiceName'),
    VoiceModSelectRandomVoice(s, h) { h.push({ type: 'voicemod.voice', voice: 'random' }); },
    VoiceModSetVoiceChangerState: voicemod('voice_changer'), VoiceModSetHearMyVoiceState: voicemod('hear_myself'), VoiceModSetBackgroundEffectState: voicemod('background'), VoiceModSetMuteState: voicemod('mute_mic'),
    VoiceModSetCensorState(s, h) { const st = onOff(s.state); if (st) h.push({ type: 'voicemod.beep', state: st }); else h.gap('unknown.effect'); },
    VoiceModPlaySound: named('voicemod.sound', 'sound', 'soundName'),
    VoiceModStopAllSounds(s, h) { h.push({ type: 'voicemod.stop_sounds' }); },
    VTubeStudioTriggerHotkey: named('vts.hotkey', 'hotkey', 'hotkeyName'), VTubeStudioTriggerHotkeyByName: named('vts.hotkey', 'hotkey', 'hotkeyName'),
    VTubeStudioLoadModel: named('vts.model', 'model', 'modelName'), VTubeStudioLoadModelByName: named('vts.model', 'model', 'modelName'),
    VTubeStudioSetExpressionState(s, h) {
        const expression = h.text(s.expressionName || s.expressionFile, 200).trim();
        const st = state(s.state);
        if (expression && st) h.push({ type: 'vts.expression', expression, state: st }); else h.gap('unknown.effect');
    },
    VTubeStudioMoveModel(s, h) {
        const step = { type: 'vts.move', seconds: clamp(num(s.seconds, 0.5), 0, 2), relative: s.relative === true ? '1' : '' };
        for (const [k, from, lim] of [['x', 'posX', 1000], ['y', 'posY', 1000], ['rotation', 'rotation', 360], ['size', 'size', 100]]) { const n = num(s[from]); if (n != null) step[k] = clamp(n, -lim, lim); }
        if (['x', 'y', 'rotation', 'size'].some((k) => k in step)) h.push(step); else h.gap('unknown.effect');
    },
    ElgatoWaveLinkMuteMicrophone(s, h) { SB_STEPS.ElgatoWaveLinkMuteInput({ ...s, inputName: s.microphoneName }, h); },
    ElgatoWaveLinkMuteInput(s, h) {
        const channel = h.text(s.inputName, 200).trim();
        const st = { on: 'mute', off: 'unmute', toggle: 'toggle' }[state(s.state)];
        if (!channel || !st) { h.gap('unknown.effect'); return; }
        h.push({ type: 'wavelink.channel', channel, mix: '', state: st });
        if (s.mixerType != null) h.note(`Streamer.bot changed "${channel}" in one mix; here it is the channel itself. Name a mix in the step if it has to be one mix`);
    },
    MidiOutNoteOn(s, h) {
        const [note, velocity] = [num(s.note), num(s.velocity, 127)];
        const device = h.text(s.device, 64).trim();
        if (!device || !Number.isInteger(note) || note < 0 || note > 127) { h.gap('unknown.effect'); return; }
        h.push({ type: 'midi.send', device, kind: s.sendNoteOff === true ? 'note' : 'note_on', channel: clamp(num(s.channel, 1) || 1, 1, 16), number: note, value: clamp(Math.round(velocity), 0, 127),
            ...(s.sendNoteOff === true ? { durationMs: clamp(Math.round(num(s.duration, 200)), 10, 10000) } : {}) });
    },
    MidiOutControlChange(s, h) {
        const [n, v] = [num(s.controller), num(s.value)];
        const device = h.text(s.device, 64).trim();
        if (!device || !Number.isInteger(n) || n < 0 || n > 127 || !Number.isInteger(v) || v < 0 || v > 127) { h.gap('unknown.effect'); return; }
        h.push({ type: 'midi.send', device, kind: 'cc', channel: clamp(num(s.channel, 1) || 1, 1, 16), number: n, value: v });
    },
    ThrowingSystemActivateTrigger: named('tits.trigger', 'trigger', 'triggerName'), ThrowingSystemActivateTriggerByName: named('tits.trigger', 'trigger', 'triggerName'),
    ThrowingSystemThrowItem(s, h) { SB_STEPS.ThrowingSystemThrowItems({ ...s, items: [s.itemName] }, h); },
    ThrowingSystemThrowItemByName(s, h) { SB_STEPS.ThrowingSystemThrowItems({ ...s, items: [s.itemName] }, h); },
    ThrowingSystemThrowItems(s, h) {
        const item = (Array.isArray(s.items) ? s.items : []).map((x) => (x && typeof x === 'object' ? x.name ?? x.itemName : x)).map((x) => h.text(x, 100).trim()).filter(Boolean).join(', ');
        if (!item) { h.gap('unknown.effect'); return; }
        h.push({ type: 'tits.throw', item: item.slice(0, 500), count: clamp(Math.round(num(s.amount, 5)), 1, 100), delay: clamp(num(s.delay, 0.1), 0.05, 5) });
    },
    ThrowingSystemThrowItemsByName(s, h) { SB_STEPS.ThrowingSystemThrowItems(s, h); },
});

export default { SB_STEPS, sbKeys, argName, splitPath };
