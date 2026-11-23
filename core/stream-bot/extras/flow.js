/*
 * Stream bot wave 3 (W3.9): steps registered through actions.js registerActionType(). Repeat, switch, stop and skip are in
 * the engine itself (engine.js runSteps); these need no engine change.
 *
 *   log            "Write to the run log"     text (template), level: shows in the run's steps, and in the server log at info
 *   signal.send    "Send a signal"            name, value (template): wakes every run waiting for that name in this profile
 *   signal.wait    "Wait for a signal"        name, seconds (1 to 300), the argument name for the value: {args.<name>}
 *   array.edit     "Change a list"            a stored value holding a JSON list: add, add if missing, remove, remove item N,
 *                                             take the first or last out, clear; channel or viewer scope
 *   array.read     "Read a list"              count, item N, random item, joined, contains, position of; into {args.<name>}
 *
 *   createSignals({ now, setTimer, clearTimer })  per-profile waiters: send(pid, name, value) → woken, wait(pid, name, ms) →
 *                                                 { ok, value } | { ok: false } after ms; pending(pid)
 *   flowActions({ signals, logger })            the step definitions
 *
 * Lists are stored as JSON in stream_bot_variables (value_text, 1000 characters at most, like any value); a value that is
 * not a JSON list reads as one item per line. Waiting for a signal counts against the run's 900 seconds of waiting.
 * Tested in tests/stream-bot-wave3.test.js.
 */
import { LIMITS } from '../actions.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const KEY = /^[a-z0-9_.-]{1,64}$/;
const ARG = /^[a-z0-9_]{1,32}$/;
const SIGNAL = /^[a-z0-9_.-]{1,40}$/;
export const LIST_MAX = 1000;          // characters, the variable store's value limit
export const LIST_ITEM_MAX = 200;
export const SIGNAL_WAIT_MAX = 300;

export function createSignals({ now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    const waiters = new Map();   // `${pid}:${name}` → Set<{ resolve, timer }>
    const k = (pid, name) => `${Number(pid)}:${String(name).toLowerCase()}`;
    return {
        send(pid, name, value = '') {
            const set = waiters.get(k(pid, name));
            if (!set) return 0;
            waiters.delete(k(pid, name));
            for (const w of set) { clearTimer(w.timer); w.resolve({ ok: true, value: String(value ?? ''), at: now() }); }
            return set.size;
        },
        wait(pid, name, ms) {
            return new Promise((resolve) => {
                const key = k(pid, name);
                if (!waiters.has(key)) waiters.set(key, new Set());
                const w = { resolve, timer: null };
                w.timer = setTimer(() => {
                    const set = waiters.get(key);
                    set?.delete(w);
                    if (set && !set.size) waiters.delete(key);
                    resolve({ ok: false });
                }, ms);
                w.timer?.unref?.();
                waiters.get(key).add(w);
            });
        },
        pending(pid) {
            let n = 0;
            for (const [key, set] of waiters) if (key.startsWith(`${Number(pid)}:`)) n += set.size;
            return n;
        },
    };
}

/** A stored value as a list: a JSON array, else one item per non-empty line. */
export function parseList(text) {
    const t = String(text ?? '').trim();
    if (!t) return [];
    if (t.startsWith('[')) {
        try { const a = JSON.parse(t); if (Array.isArray(a)) return a.map((x) => (x != null && typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))); } catch { /* lines */ }
    }
    return t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}
export const listText = (items) => JSON.stringify(items.map((x) => String(x)));

/** One list change. Returns { items, detail } (pure). */
export function editList(items, op, value, index) {
    const list = [...items];
    const v = String(value ?? '').slice(0, LIST_ITEM_MAX);
    const lower = v.toLowerCase();
    switch (op) {
        case 'push': list.push(v); return { items: list, detail: `added "${v.slice(0, 60)}"` };
        case 'push_unique':
            if (list.some((x) => x.toLowerCase() === lower)) return { items: list, detail: `"${v.slice(0, 60)}" was already there` };
            list.push(v); return { items: list, detail: `added "${v.slice(0, 60)}"` };
        case 'remove': {
            const i = list.findIndex((x) => x.toLowerCase() === lower);
            if (i < 0) return { items: list, detail: `"${v.slice(0, 60)}" was not there` };
            list.splice(i, 1); return { items: list, detail: `removed "${v.slice(0, 60)}"` };
        }
        case 'remove_at': {
            const i = Number(index) - 1;
            if (!Number.isInteger(i) || i < 0 || i >= list.length) return { items: list, detail: `there is no item ${index}` };
            const [gone] = list.splice(i, 1); return { items: list, detail: `removed item ${index} ("${gone.slice(0, 60)}")`, taken: gone };
        }
        case 'shift': { const gone = list.shift(); return { items: list, detail: gone === undefined ? 'the list was empty' : `took out "${gone.slice(0, 60)}"`, taken: gone ?? '' }; }
        case 'pop': { const gone = list.pop(); return { items: list, detail: gone === undefined ? 'the list was empty' : `took out "${gone.slice(0, 60)}"`, taken: gone ?? '' }; }
        case 'clear': return { items: [], detail: 'cleared' };
        default: return { items: list, detail: 'nothing changed' };
    }
}

/** One list read (pure). rng for "random". */
export function readList(items, op, value, rng = Math.random) {
    switch (op) {
        case 'count': return String(items.length);
        case 'item': { const i = Number(value) - 1; return Number.isInteger(i) && i >= 0 && i < items.length ? items[i] : ''; }
        case 'last': return items.length ? items[items.length - 1] : '';
        case 'random': return items.length ? items[Math.floor(rng() * items.length)] : '';
        case 'join': return items.join(value === '' || value == null ? ', ' : String(value).slice(0, 10));
        case 'contains': return items.some((x) => x.toLowerCase() === String(value ?? '').toLowerCase()) ? 'yes' : 'no';
        case 'index': { const i = items.findIndex((x) => x.toLowerCase() === String(value ?? '').toLowerCase()); return String(i + 1); }
        default: return '';
    }
}

const ownerOf = (scope, ev) => (scope === 'user' ? (ev?.user?.id ? `${ev.platform}:${String(ev.user.id).slice(0, 64)}` : null) : 'server');
const SCOPE = f('scope', 'select', 'For', { options: ['channel', 'user'], default: 'channel', optionLabels: { channel: 'The channel', user: 'The viewer of this event' } });

export function flowActions({ signals, logger = null, rng = Math.random } = {}) {
    return [
        {
            type: 'log', label: 'Write to the run log', target: 'server', group: 'Flow',
            fields: [f('text', 'template', 'Text'), f('level', 'select', 'Mark it as', { options: ['info', 'warn'], default: 'info', optionLabels: { info: 'A note', warn: 'A warning' } })],
            templates: ['text'], help: 'Shows in this run on the Runs page. Nothing is sent anywhere.',
            validate(s, out, err) {
                out.text = String(s.text ?? '').slice(0, LIMITS.template).trim();
                if (!out.text) err('enter the text to write.');
                out.level = s.level === 'warn' ? 'warn' : 'info';
            },
            async execute(step, ctx) {
                const text = String(await ctx.render(step.text)).slice(0, 480);
                if (!ctx.dryRun) { try { logger?.info?.(`[StreamBot] run log (profile ${ctx.profile.id}, automation ${ctx.automation.id}): ${text.slice(0, 200)}`); } catch { /* ignore */ } }
                return { status: step.level === 'warn' ? 'partial' : 'ok', detail: text || '(empty)' };
            },
        },
        {
            type: 'signal.send', label: 'Send a signal', target: 'server', group: 'Flow',
            fields: [f('name', 'key', 'Signal name'), f('value', 'template', 'Value to pass on (optional)', { optional: true })], templates: ['value'],
            help: 'Runs waiting for this signal (a "Wait for a signal" step) carry on at once.',
            validate(s, out, err) {
                out.name = String(s.name ?? '').trim().toLowerCase();
                if (!SIGNAL.test(out.name)) err('the signal name may use 1 to 40 letters, numbers, _ . or -.');
                out.value = String(s.value ?? '').slice(0, 500);
            },
            async execute(step, ctx) {
                const value = step.value ? String(await ctx.render(step.value)).slice(0, 500) : '';
                if (ctx.dryRun) return { status: 'dry', detail: `would send signal ${step.name}` };
                const n = signals.send(ctx.profile.id, step.name, value);
                return { status: 'ok', detail: `signal ${step.name} sent; ${n} waiting run${n === 1 ? '' : 's'} woken` };
            },
        },
        {
            type: 'signal.wait', label: 'Wait for a signal', target: 'server', group: 'Flow',
            fields: [f('name', 'key', 'Signal name'), f('seconds', 'number', `Give up after (seconds, 1 to ${SIGNAL_WAIT_MAX})`, { min: 1, max: SIGNAL_WAIT_MAX, default: 30 }),
                f('arg', 'key', 'Put the value in (argument name)', { optional: true, default: 'signal' })],
            outputs: ['args.signal'], help: 'If no signal comes in time, the step is skipped and the run goes on.',
            validate(s, out, err) {
                out.name = String(s.name ?? '').trim().toLowerCase();
                if (!SIGNAL.test(out.name)) err('the signal name may use 1 to 40 letters, numbers, _ . or -.');
                const n = Number(s.seconds ?? 30);
                if (!Number.isFinite(n) || n < 1 || n > SIGNAL_WAIT_MAX) err(`wait 1 to ${SIGNAL_WAIT_MAX} seconds.`);
                out.seconds = Number.isFinite(n) ? Math.min(SIGNAL_WAIT_MAX, Math.max(1, Math.round(n))) : 30;
                out.arg = String(s.arg || 'signal').trim().toLowerCase();
                if (!ARG.test(out.arg)) err('the argument name may use 1 to 32 letters, numbers or _.');
            },
            async execute(step, ctx) {
                const ms = step.seconds * 1000;
                if (ctx.delayUsed + ms > LIMITS.delayTotal * 1000) return { status: 'failed', detail: `over ${LIMITS.delayTotal} s of waiting in one run` };
                if (ctx.dryRun) return { status: 'dry', detail: `would wait up to ${step.seconds} s for signal ${step.name}` };
                const started = Date.now();
                const r = await signals.wait(ctx.profile.id, step.name, ms);
                ctx.delayUsed += Math.min(ms, Date.now() - started);
                if (!r.ok) return { status: 'skipped', detail: `no signal ${step.name} within ${step.seconds} s` };
                ctx.vars[`args.${step.arg}`] = r.value;
                return { status: 'ok', detail: `signal ${step.name} arrived${r.value ? `: ${r.value.slice(0, 100)}` : ''}` };
            },
        },
        {
            type: 'array.edit', label: 'Change a list', target: 'server', group: 'Variables',
            fields: [SCOPE, f('key', 'key', 'List name'),
                f('op', 'select', 'Do', { options: ['push', 'push_unique', 'remove', 'remove_at', 'shift', 'pop', 'clear'], default: 'push',
                    optionLabels: { push: 'Add to the end', push_unique: 'Add if it is not there yet', remove: 'Remove this item', remove_at: 'Remove item number', shift: 'Take out the first item', pop: 'Take out the last item', clear: 'Empty the list' } }),
                f('value', 'template', 'Item, or item number (for "Remove item number")', { optional: true }),
                f('arg', 'key', 'Put a taken-out item in (argument name, optional)', { optional: true })],
            templates: ['value'], help: 'The list is a stored value: read it with {sdb:get:name} (channel) or {db:get:name} (viewer), or loop over it with Repeat.',
            validate(s, out, err) {
                out.scope = s.scope === 'user' ? 'user' : 'channel';
                out.key = String(s.key ?? '').trim().toLowerCase();
                if (!KEY.test(out.key)) err('the list name may use 1 to 64 letters, numbers, _ . or -.');
                out.op = ['push', 'push_unique', 'remove', 'remove_at', 'shift', 'pop', 'clear'].includes(s.op) ? s.op : 'push';
                out.value = String(s.value ?? '').slice(0, 500);
                if (['push', 'push_unique', 'remove', 'remove_at'].includes(out.op) && !out.value.trim()) err('enter the item (variables work).');
                out.arg = String(s.arg ?? '').trim().toLowerCase();
                if (out.arg && !ARG.test(out.arg)) err('the argument name may use 1 to 32 letters, numbers or _.');
            },
            async execute(step, ctx) {
                const owner = ownerOf(step.scope, ctx.ev);
                if (!owner) return { status: 'skipped', detail: 'this event has no viewer to keep a list for' };
                const value = step.value ? String(await ctx.render(step.value)).trim() : '';
                const vs = ctx.store.variableStore;
                const items = parseList(await vs.get(ctx.profile.id, owner, step.key));
                const r = editList(items, step.op, value, value);
                if (r.taken !== undefined && step.arg) ctx.vars[`args.${step.arg}`] = r.taken;
                const text = listText(r.items);
                if (text.length > LIST_MAX) return { status: 'failed', detail: `the list would be longer than ${LIST_MAX} characters` };
                if (ctx.dryRun) return { status: 'dry', detail: `would change ${step.key}: ${r.detail}` };
                const w = await vs.set(ctx.profile.id, owner, step.key, text, step.scope === 'user' ? 100 : 1000);
                if (w?.full) return { status: 'failed', detail: 'storage full' };
                return { status: 'ok', detail: `${step.key}: ${r.detail} (${r.items.length} item${r.items.length === 1 ? '' : 's'})` };
            },
        },
        {
            type: 'array.read', label: 'Read a list', target: 'server', group: 'Variables',
            fields: [SCOPE, f('key', 'key', 'List name'),
                f('op', 'select', 'Read', { options: ['count', 'item', 'last', 'random', 'join', 'contains', 'index'], default: 'count',
                    optionLabels: { count: 'How many items', item: 'Item number', last: 'The last item', random: 'A random item', join: 'All items joined', contains: 'Whether it holds an item (yes or no)', index: 'Position of an item (0 when missing)' } }),
                f('value', 'template', 'Item number, item to look for, or the joiner (default ", ")', { optional: true }),
                f('arg', 'key', 'Put the answer in (argument name)', { default: 'list' })],
            templates: ['value'], outputs: ['args.list'],
            validate(s, out, err) {
                out.scope = s.scope === 'user' ? 'user' : 'channel';
                out.key = String(s.key ?? '').trim().toLowerCase();
                if (!KEY.test(out.key)) err('the list name may use 1 to 64 letters, numbers, _ . or -.');
                out.op = ['count', 'item', 'last', 'random', 'join', 'contains', 'index'].includes(s.op) ? s.op : 'count';
                out.value = String(s.value ?? '').slice(0, 500);
                if (['item', 'contains', 'index'].includes(out.op) && !out.value.trim()) err('enter the item number or the item to look for.');
                out.arg = String(s.arg || 'list').trim().toLowerCase();
                if (!ARG.test(out.arg)) err('the argument name may use 1 to 32 letters, numbers or _.');
            },
            async execute(step, ctx) {
                const owner = ownerOf(step.scope, ctx.ev);
                if (!owner) return { status: 'skipped', detail: 'this event has no viewer to read a list for' };
                const value = step.value ? String(await ctx.render(step.value)) : '';
                const items = parseList(await ctx.store.variableStore.get(ctx.profile.id, owner, step.key));
                const answer = readList(items, step.op, value, rng).slice(0, 1000);
                ctx.vars[`args.${step.arg}`] = answer;
                return { status: ctx.dryRun ? 'dry' : 'ok', detail: `{args.${step.arg}} = ${answer.slice(0, 100)}` };
            },
        },
    ];
}

export default { createSignals, flowActions, parseList, listText, editList, readList, LIST_MAX, SIGNAL_WAIT_MAX };
