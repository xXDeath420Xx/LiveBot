/*
 * Stream bot wave 3: the game and currency steps and the currency condition (registered through actions.js and
 * conditions.js; no code in the engine files).
 *
 *   extras.command     "More games: run a command"      !bid, !auction, !bingo, !votekick
 *   currency.command   "Currency: run its command"      !<currency> (balance), give @name 10, top; moderators add / remove
 *   currency.change    "Give or take a currency"         the event's viewer or a named one, an amount (variables work, may be negative)
 *   condition currency "Currency balance"                the viewer has at least / at most N of a currency
 * Tested in tests/stream-bot-wave3.test.js.
 */
import { replyInEventChat, commandInput } from '../music/register.js';
import { EXTRA_COMMANDS, GAME_PLATFORMS } from './games.js';
import { CURRENCY_KEY } from './settings.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const REPLY = f('reply', 'select', 'Answer in chat', { options: ['yes', 'no'], default: 'yes', optionLabels: { yes: 'Yes', no: 'No' } });

async function answer(ctx, step, r) {
    if (!r?.reply || step.reply === 'no') return { status: r?.reply ? 'ok' : 'skipped', detail: String(r?.reply || r?.detail || 'no answer').slice(0, 480) };
    const sent = await replyInEventChat(ctx.io, ctx.profile.id, ctx.ev, r.reply);
    return sent.ok ? { status: 'ok', detail: `${sent.where}: ${r.reply}`.slice(0, 480) } : { status: 'partial', detail: `${r.reply} (not sent: ${sent.error})`.slice(0, 480) };
}

export function extraActions(ref) {
    const keys = EXTRA_COMMANDS.map((c) => c.key);
    return [
        {
            type: 'extras.command', label: 'More games: run a command', target: 'server', group: 'Chat games',
            fields: [f('command', 'select', 'Command', { options: keys, default: 'bid', optionLabels: Object.fromEntries(EXTRA_COMMANDS.map((c) => [c.key, c.label])) }), REPLY],
            help: 'Twitch and Kick chat. Turn each game on under Community, More games.',
            validate(s, out, err) {
                out.command = keys.includes(s.command) ? s.command : null;
                if (!out.command) err('pick a command.');
                out.reply = s.reply === 'no' ? 'no' : 'yes';
            },
            async execute(step, ctx) {
                const input = commandInput(ctx.ev);
                if (ctx.dryRun) return { status: 'dry', detail: `would run !${step.command}${input ? ` ${input.slice(0, 100)}` : ''}` };
                const games = ref.current?.games;
                if (!games) return { status: 'failed', detail: 'the extra games are not running yet (restart needed)' };
                return answer(ctx, step, await games.run(ctx.profile, step.command, { ev: ctx.ev, input }));
            },
        },
        {
            type: 'currency.command', label: 'Currency: run its command', target: 'server', group: 'Viewers',
            fields: [f('currency', 'key', 'Currency command word, such as gems'), REPLY],
            help: 'Shows the viewer\'s balance; "give @name 10" passes some on, "top" lists the richest; moderators can add and remove.',
            validate(s, out, err) {
                out.currency = String(s.currency ?? '').trim().toLowerCase().replace(/^!/, '');
                if (!CURRENCY_KEY.test(out.currency)) err('enter the currency\'s command word, as set under Community, More games.');
                out.reply = s.reply === 'no' ? 'no' : 'yes';
            },
            async execute(step, ctx) {
                const input = commandInput(ctx.ev);
                if (ctx.dryRun) return { status: 'dry', detail: `would run !${step.currency}${input ? ` ${input.slice(0, 100)}` : ''}` };
                const games = ref.current?.games;
                if (!games) return { status: 'failed', detail: 'the extra currencies are not running yet (restart needed)' };
                return answer(ctx, step, await games.run(ctx.profile, `currency:${step.currency}`, { ev: ctx.ev, input }));
            },
        },
        {
            type: 'currency.change', label: 'Give or take a currency', target: 'server', group: 'Viewers',
            fields: [f('currency', 'key', 'Currency command word, such as gems'),
                f('who', 'select', 'Who', { options: ['event', 'named'], default: 'event', optionLabels: { event: 'The viewer of this event', named: 'A viewer by name' } }),
                f('viewer', 'template', 'Viewer name (for "A viewer by name"), such as {arg1}', { optional: true, showWhen: { who: ['named'] } }),
                f('amount', 'template', 'Amount; negative takes some away, such as 10 or {amount}')],
            templates: ['viewer', 'amount'], outputs: ['args.balance'],
            help: 'Twitch and Kick viewers. A take never goes below 0. {args.balance} is the new balance.',
            validate(s, out, err) {
                out.currency = String(s.currency ?? '').trim().toLowerCase().replace(/^!/, '');
                if (!CURRENCY_KEY.test(out.currency)) err('enter the currency\'s command word.');
                out.who = s.who === 'named' ? 'named' : 'event';
                out.viewer = String(s.viewer ?? '').slice(0, 200);
                if (out.who === 'named' && !out.viewer.trim()) err('enter the viewer\'s name or a variable such as {arg1}.');
                out.amount = String(s.amount ?? '').slice(0, 200).trim();
                if (!out.amount) err('enter the amount.');
            },
            async execute(step, ctx) {
                const games = ref.current?.games;
                const viewers = ref.current?.viewers?.();
                if (!games || !viewers) return { status: 'failed', detail: 'viewer records are not running' };
                const n = Math.trunc(Number(String(await ctx.render(step.amount)).replace(/[, ]/g, '')));
                if (!Number.isFinite(n) || Math.abs(n) > 1_000_000_000) return { status: 'failed', detail: 'the amount is not a whole number' };
                let row = null;
                if (step.who === 'named') {
                    const name = String(await ctx.render(step.viewer)).trim().replace(/^@/, '');
                    row = name ? await viewers.service.findTarget(ctx.profile.id, ctx.ev, name) : null;
                    if (!row) return { status: 'skipped', detail: `no viewer called ${name.slice(0, 40)} here yet` };
                } else {
                    if (!GAME_PLATFORMS.includes(ctx.ev?.platform)) return { status: 'skipped', detail: 'currencies are for Twitch and Kick viewers' };
                    row = await viewers.service.ensureViewer(ctx.profile.id, ctx.ev);
                    if (!row) return { status: 'skipped', detail: 'this event has no viewer' };
                }
                if (!GAME_PLATFORMS.includes(row.platform || ctx.ev?.platform)) return { status: 'skipped', detail: 'currencies are for Twitch and Kick viewers' };
                const s = await games.settingsOf(ctx.profile.id);
                if (!s.currencies.some((c) => c.key === step.currency)) return { status: 'failed', detail: `there is no currency ${step.currency} (Community, More games)` };
                if (ctx.dryRun) return { status: 'dry', detail: `would ${n >= 0 ? 'give' : 'take'} ${Math.abs(n)} ${step.currency}` };
                const r = await games.changeCurrency(ctx.profile.id, row.id, step.currency, n);
                if (!r.ok) return { status: 'failed', detail: r.error || 'could not change it' };
                ctx.vars['args.balance'] = String(r.balance);
                return { status: 'ok', detail: `${row.display_name || row.name || row.login || 'viewer'}: ${r.before} → ${r.balance} ${step.currency}` };
            },
        },
    ];
}

/** "Currency balance": the event's viewer has at least or at most N (loaded before the checks). */
export function currencyCondition(ref) {
    return {
        type: 'currency', label: 'Currency balance', help: 'Twitch and Kick: the viewer has at least, or at most, this much of a currency.',
        fields: [{ name: 'currency', kind: 'text', label: 'Currency command word' }, { name: 'op', kind: 'select', label: 'Has', options: ['gte', 'lte'], optionLabels: { gte: 'At least', lte: 'At most' }, default: 'gte' },
            { name: 'value', kind: 'number', label: 'Amount', min: 0, max: 1e12, default: 10 }],
        validate(c, err) {
            const currency = String(c.currency ?? '').trim().toLowerCase().replace(/^!/, '');
            if (!CURRENCY_KEY.test(currency)) err('Currency balance: enter the currency\'s command word.');
            const value = Math.max(0, Math.round(Number(c.value)) || 0);
            return { type: 'currency', currency, op: c.op === 'lte' ? 'lte' : 'gte', value };
        },
        load: {
            key: 'currencies',
            async fn({ ev, profileId, conditions }) {
                const games = ref.current?.games;
                const viewers = ref.current?.viewers?.();
                if (!games || !viewers || !GAME_PLATFORMS.includes(ev?.platform) || !ev.user?.id) return null;
                const row = await viewers.service.ensureViewer(profileId, ev);
                if (!row) return null;
                const out = {};
                for (const c of conditions || []) if (c?.type === 'currency' && out[c.currency] === undefined) out[c.currency] = await ref.current.cstore.balance(profileId, row.id, c.currency);
                return out;
            },
        },
        check(c, ev, ctx) {
            const have = ctx.loaded?.currencies?.[c.currency];
            if (have == null) return { ok: false, detail: 'no Twitch or Kick viewer balance to check' };
            const ok = c.op === 'lte' ? have <= c.value : have >= c.value;
            return { ok, detail: `has ${have} ${c.currency} (${c.op === 'lte' ? 'at most' : 'at least'} ${c.value})` };
        },
    };
}

export default { extraActions, currencyCondition };
