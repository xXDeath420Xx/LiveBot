/*
 * Stream bot Wave G: what the economy adds to the automation engine (through the registration hooks; no economy code in the
 * engine files) and the chat commands as switched-off automations.
 *
 *   economy.command    "Points games and economy: run a command": the games, drops, inventory, trades, tiers, pass and !link,
 *                      answering in the chat the event came from
 *   economy.drop       "Drop points in chat" (amount and how many may claim; empty: the drop settings)
 *   economy.tier       "Give a loyalty tier" to the viewer behind the event (for N days), for example from a channel point reward
 *   Triggers           economy.drop (a point drop landed), economy.game (a points game paid out), pass.tier (a viewer reached a
 *                      season pass tier), inventory.used (a viewer used an item), store.pending (a store item needs delivery)
 *   Variables          {user.tier} {user.pass_xp} {user.pass_tier} {user.badge} {lockbox.jackpot}
 *   ECONOMY_DRAFTS / seedEconomyCommands(store, profileId)   the chat commands, created switched off, never twice (by name)
 */
import { replyInEventChat, commandInput } from '../music/register.js';
import { GAME_COMMANDS } from './games.js';
import { INVENTORY_COMMANDS } from './inventory.js';
import { LOYALTY_COMMANDS } from './loyalty.js';
import { GAME_SPECS } from './settings.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
export const ECONOMY_COMMANDS = Object.freeze([
    ...GAME_COMMANDS.map((c) => ({ key: c.key, label: c.label })),
    { key: 'drop', label: 'Moderators: drop points in chat (!drop 500)' },
    ...INVENTORY_COMMANDS, ...LOYALTY_COMMANDS,
]);
export const ECONOMY_COMMAND_KEYS = Object.freeze(ECONOMY_COMMANDS.map((c) => c.key));
const LABELS = Object.freeze(Object.fromEntries(ECONOMY_COMMANDS.map((c) => [c.key, c.label])));

export const ECONOMY_EVENT_TYPES = Object.freeze([
    { type: 'economy.drop', label: 'A point drop landed in chat', group: 'Points games', platforms: ['bot'], fields: ['message'],
        sample: { platform: 'bot', type: 'economy.drop', amount: 200, currency: 'points', message: 'grab', metadata: { word: 'grab', amount: 200, claimers: 5, by: 'timer' } } },
    { type: 'economy.game', label: 'A points game paid out', group: 'Points games', platforms: ['twitch', 'kick', 'youtube', 'bot'], fields: ['user', 'message'],
        sample: { platform: 'twitch', type: 'economy.game', amount: 1200, currency: 'points', message: 'Lock box', user: { id: '1', login: 'viewer', name: 'Viewer', roles: [] }, metadata: { game: 'lockbox' } } },
    { type: 'pass.tier', label: 'A viewer reached a season pass tier', group: 'Points games', platforms: ['bot'], fields: ['message'],
        sample: { platform: 'bot', type: 'pass.tier', amount: 500, message: 'Silver', metadata: { tier: 'Silver', index: 2, reward: 'badge' } } },
    { type: 'inventory.used', label: 'A viewer used an item from their inventory', group: 'Loyalty store', platforms: ['bot'], fields: ['user', 'message'],
        sample: { platform: 'bot', type: 'inventory.used', message: 'Hydrate', user: { id: '1', login: 'viewer', name: 'Viewer', roles: [] }, metadata: { item: 'Hydrate', left: 2 } } },
    { type: 'store.pending', label: 'A store item needs delivering by hand', group: 'Loyalty store', platforms: ['bot'], fields: ['user', 'message'],
        sample: { platform: 'bot', type: 'store.pending', amount: 5000, message: 'Game key', user: { id: '1', login: 'viewer', name: 'Viewer', roles: [] }, metadata: { item: 'Game key', redemptionId: 12 } } },
]);
export const ECONOMY_INTERNAL = Object.freeze(ECONOMY_EVENT_TYPES.map((e) => e.type));

export function economyActions(ref) {
    return [
        {
            type: 'economy.command', label: 'Points games and economy: run a command', target: 'server', group: 'Viewers and points',
            fields: [
                f('command', 'select', 'Command', { options: [...ECONOMY_COMMAND_KEYS], default: 'roulette', optionLabels: LABELS }),
                f('reply', 'select', 'Answer in chat', { options: ['yes', 'no'], default: 'yes', optionLabels: { yes: 'Yes', no: 'No' } }),
            ],
            templates: [],
            validate(s, out, err) {
                out.command = ECONOMY_COMMAND_KEYS.includes(s.command) ? s.command : null;
                if (!out.command) err('pick a command.');
                out.reply = s.reply === 'no' ? 'no' : 'yes';
            },
            async execute(step, ctx) {
                const svc = ref.current;
                if (ctx.dryRun) return { status: 'dry', detail: `would run the ${step.command} command` };
                if (!svc) return { status: 'failed', detail: 'the economy is not running yet (restart needed)' };
                const r = await svc.command(ctx.profile, step.command, { ev: ctx.ev, input: commandInput(ctx.ev) });
                if (!r.reply || step.reply === 'no') return { status: r.reply ? 'ok' : 'skipped', detail: String(r.reply || r.detail || 'no answer').slice(0, 480) };
                const sent = await replyInEventChat(ctx.io, ctx.profile.id, ctx.ev, r.reply);
                return sent.ok ? { status: 'ok', detail: `${sent.where}: ${r.reply}`.slice(0, 480) } : { status: 'partial', detail: `${r.reply} (not sent: ${sent.error})`.slice(0, 480) };
            },
        },
        {
            type: 'economy.drop', label: 'Drop points in chat', target: 'server', group: 'Viewers and points',
            fields: [
                f('amount', 'template', 'Points each (empty: your drop settings)', { optional: true }),
                f('claimers', 'number', 'How many can claim (0: your drop settings)', { min: 0, max: 50, step: 1, default: 0 }),
            ],
            templates: ['amount'],
            validate(s, out) { out.amount = String(s.amount ?? '').slice(0, 100).trim(); out.claimers = Math.min(50, Math.max(0, Math.round(Number(s.claimers) || 0))); },
            async execute(step, ctx) {
                const svc = ref.current;
                if (!svc) return { status: 'failed', detail: 'the economy is not running yet (restart needed)' };
                const raw = step.amount ? String(await ctx.render(step.amount)).trim().replace(/,/g, '') : '';
                const amount = /^\d{1,7}$/.test(raw) ? Number(raw) : null;
                if (ctx.dryRun) return { status: 'dry', detail: `would drop ${amount ?? 'the usual'} points` };
                const r = await svc.drops.drop(ctx.profile, { amount, claimers: step.claimers || null, by: ctx.automation?.name ? `automation: ${ctx.automation.name}` : 'automation' });
                return r.ok ? { status: 'ok', detail: `dropped ${r.amount} points (${r.word}) for ${r.claimers}` } : { status: 'skipped', detail: r.error };
            },
        },
        {
            type: 'economy.tier', label: 'Give a loyalty tier', target: 'server', group: 'Viewers and points',
            fields: [
                f('tier', 'text', 'Tier (its name)'),
                f('days', 'number', 'For how many days (0: no end)', { min: 0, max: 3650, step: 1, default: 30 }),
            ],
            templates: [],
            validate(s, out, err) {
                out.tier = String(s.tier ?? '').trim().slice(0, 30);
                if (!out.tier) err('enter the tier\'s name.');
                out.days = Math.min(3650, Math.max(0, Math.round(Number(s.days) || 0)));
            },
            async execute(step, ctx) {
                const svc = ref.current;
                if (!svc) return { status: 'failed', detail: 'the economy is not running yet (restart needed)' };
                if (!ctx.ev?.user?.id || !['twitch', 'kick'].includes(ctx.ev.platform)) return { status: 'skipped', detail: 'tiers are for Twitch and Kick viewers' };
                if (ctx.dryRun) return { status: 'dry', detail: `would give ${step.tier}` };
                const row = await svc.viewerFor(ctx.profile.id, ctx.ev);
                if (!row) return { status: 'skipped', detail: 'no viewer record' };
                const r = await svc.loyalty.grant(ctx.profile, row, step.tier, step.days || null, ctx.automation?.name ? `automation: ${ctx.automation.name}` : 'automation');
                return r.ok ? { status: 'ok', detail: `${row.name}: ${r.tier.name}${r.until ? ` until ${r.until.toISOString().slice(0, 10)}` : ''}` } : { status: 'failed', detail: r.error };
            },
        },
    ];
}

export const ECONOMY_VARS = Object.freeze([
    { token: '{user.tier}', description: 'The viewer\'s loyalty tier (empty when none)' },
    { token: '{user.pass_xp}', description: 'Their season pass XP this season' },
    { token: '{user.pass_tier}', description: 'The season pass tier they reached (empty when none)' },
    { token: '{user.badge}', description: 'Their season pass badge (empty when none)' },
    { token: '{lockbox.jackpot}', description: 'Points in the lock box now' },
]);
export const ECONOMY_VAR_NAMES = Object.freeze(['user.tier', 'user.pass_xp', 'user.pass_tier', 'user.badge', 'lockbox.jackpot']);

// ── the chat commands, switched off ──
const POINTS_ONLY = ['twitch', 'kick'];
const ALL = ['twitch', 'kick', 'youtube'];
const MOD = Object.freeze({ type: 'role', roles: ['broadcaster', 'moderator'], mode: 'any' });
const cool = (scope, seconds) => ({ type: 'cooldown', scope, seconds });
const draft = (word, command, conditions = [], platforms = POINTS_ONLY) => ({
    name: `Economy: ${word}`, enabled: false, trigger_type: 'chat', trigger_config: { platforms, match: { mode: 'command', text: word, caseSensitive: false } },
    conditions, actions: [{ type: 'economy.command', command, reply: 'yes' }],
});
export const ECONOMY_DRAFTS = Object.freeze([
    draft(GAME_SPECS.roulette.word, 'roulette', [cool('user', 10)]),
    draft(GAME_SPECS.fish.word, 'fish', [cool('user', 10)]),
    draft(GAME_SPECS.bomb.word, 'bomb', [cool('user', 10)]),
    draft(GAME_SPECS.steal.word, 'steal', [cool('user', 30)]),
    draft(GAME_SPECS.lockbox.word, 'lockbox', [cool('user', 5)]),
    draft(GAME_SPECS.potato.word, 'potato', [cool('user', 5)]),
    draft(GAME_SPECS.race.word, 'race', [cool('user', 5)]),
    draft(GAME_SPECS.survive.word, 'survive', [cool('user', 5)]),
    draft('!pool', 'pool', [cool('user', 5)]),
    draft('!bet', 'bet', [cool('user', 3)]),
    draft('!hangman', 'hangman', [cool('user', 10)], ALL),
    draft('!guess', 'guess', [cool('user', 3)], ALL),
    draft('!scramble', 'scramble', [cool('user', 10)], ALL),
    draft('!quiz', 'quiz', [cool('user', 10)], ALL),
    draft('!drop', 'drop', [MOD]),
    draft('!inventory', 'inventory', [cool('user', 10)]),
    draft('!use', 'use', [cool('user', 5)]),
    draft('!trade', 'trade', [cool('user', 5)]),
    draft('!tier', 'tier', [cool('user', 10)]),
    draft('!pass', 'pass', [cool('user', 10)]),
    draft('!link', 'link', [cool('user', 10)], ALL),
]);

export async function seedEconomyCommands(store, profileId, { max = 200 } = {}) {
    const existing = new Set((await store.listAutomations(profileId)).map((a) => a.name));
    let count = existing.size;
    const ids = [];
    for (const d of ECONOMY_DRAFTS) {
        if (existing.has(d.name)) continue;
        if (count >= max) break;
        ids.push(await store.createAutomation(profileId, JSON.parse(JSON.stringify(d))));
        count++;
    }
    return { created: ids.length, ids, existing: ECONOMY_DRAFTS.length - ids.length };
}

export default { economyActions, ECONOMY_COMMANDS, ECONOMY_COMMAND_KEYS, ECONOMY_EVENT_TYPES, ECONOMY_INTERNAL, ECONOMY_VARS, ECONOMY_VAR_NAMES, ECONOMY_DRAFTS, seedEconomyCommands };
