/*
 * The lists a server keeps on its dashboard pages: rewards, goals, tournaments, hunts, followed games, channels with a job (GAME-21).
 *
 * core/feature-config-spec.js says what a page shows: a `list` with an `editor`, its fields and its buttons. What a button does is in this
 * folder, one file per list, and it calls the functions the commands call, so every rule has one place. The API in between is
 * dashboard/routes/api/features/feature-config.js; it has checked the values and who is asking before anything here runs.
 *
 *   rows(ctx)                     what is on the list (without it the rows are read from the spec's table):
 *                                   id      what the buttons send back
 *                                   name    a text, or { channel: id }
 *                                   state   [text, tone] for the pill, tone: ok | warn | bad | info | '' (left out: none)
 *                                   facts   the line under it: texts, or lists of texts and { channel }, { role }, { user }, { at: ms }
 *                                   can     what can be done with it now: 'edit', 'remove', and the spec's actions by key
 *                                   values  the fields of its form
 *                                   preview true: the page's preview row belongs under it (the spec's list.preview, core/post-previews)
 *   addOff(ctx)                   why nothing can be added now ("One hunt at a time."), or null
 *   start(ctx)                    { field: value } a new row starts with, where the saved settings (`fill`) or a fixed `default` do not say it
 *   options(ctx)                  { field: [{ value, label }] }: choices that are in the database
 *   add(ctx, values)              the buttons. They answer { ok: true, say, log } or { ok: false, error }: `say` is for the person at the
 *   edit(ctx, id, values)         page, `log` is the line under "Recent changes" and starts with Added, Changed, Removed, Started or
 *   remove(ctx, id)               Stopped. With { choices: { field: [{ value, label }] } } next to an error the page asks which one was meant.
 *   actions: { key(ctx, id, values) }
 *   inBot: true                   the buttons work where the server's bot has its session: they post there, or change games it keeps in memory
 *   rowId                         what an id looks like, when it is not a number
 *
 *   ctx   { guildId, guild, client, user: { id, name } }; guild and client are null while no bot is in reach
 */
import { askOwner, guildHere } from '../bot-bridge/owner.js';
import { NO_BOT } from './words.js';

const LISTS = {
    'context-menus': () => import('./context-menus.js'),
    qotd: () => import('./qotd.js'),
    showcase: () => import('./showcase.js'),
    buymeacoffee: () => import('./buymeacoffee.js'),
    loyalty: () => import('./loyalty.js'),
    goals: () => import('./goals.js'),
    tournaments: () => import('./tournaments.js'),
    'word-games': () => import('./word-games.js'),
    steam: () => import('./steam.js'),
    hunts: () => import('./hunts.js'),
    contests: () => import('./contests.js'),
    tree: () => import('./tree.js'),
    campaigns: () => import('./campaigns.js'),
    'repeating-events': () => import('./repeating-events.js'),
    forums: () => import('./forums.js'),
};

/** The list a spec's `editor` names, or null. */
export async function listFor(key) {
    return key && Object.hasOwn(LISTS, key) ? (await LISTS[key]()).default : null;
}

/** What a button does, or null: 'add', 'edit', 'remove' or one of the list's actions. */
export function doing(list, op) {
    return ['add', 'edit', 'remove'].includes(op) ? list?.[op] || null : (Object.hasOwn(list?.actions || {}, op) ? list.actions[op] : null);
}

const press = (list, op, ctx, id, values) => {
    const run = doing(list, op);
    if (!run) return { ok: false, error: 'That cannot be done here.' };
    return op === 'add' ? run(ctx, values) : run(ctx, id, values);
};

/** The button, pressed in the process that has the server's bot (core/bot-bridge/server.js 'lists.run'). */
export async function runAtOwner(botManager, { guildId, botId = null, key, op, id = null, values = {}, user = null }) {
    const guild = guildHere(botManager, String(guildId || ''), botId);
    const list = await listFor(key);
    if (!list || !guild?.members?.me) return { ok: false, error: NO_BOT };
    return press(list, op, { guildId: guild.id, guild, client: guild.client, user }, id, values);
}

/**
 * Press a button of a list, wherever it has to happen.
 * @param {string} guildId
 * @param {string} key   the spec's `editor`
 * @param {string} op    'add', 'edit', 'remove' or an action
 * @param {{ id?: string|null, values?: object, user: { id: string, name?: string } }} what
 */
export async function runList(guildId, key, op, { id = null, values = {}, user }, { botManager = globalThis.botManager } = {}) {
    const list = await listFor(key);
    if (!list) return { ok: false, error: 'That cannot be done here.' };
    if (!list.inBot) {
        const client = botManager?.getClientForGuild?.(guildId) || null;
        const guild = client?.guilds?.cache?.get(guildId) || null;
        return press(list, op, { guildId, guild, client: guild ? client : null, user }, id, values);
    }
    if (botManager?.getLocalClientForGuild?.(guildId)) return runAtOwner(botManager, { guildId, key, op, id, values, user });
    const answer = await askOwner(botManager, guildId, 'lists.run', { key, op, id, values, user }).catch(() => null);   // the bridge has logged why
    return answer?.result && typeof answer.result === 'object' ? answer.result : { ok: false, error: NO_BOT };
}
