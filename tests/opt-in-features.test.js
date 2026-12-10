import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/*
 * Switching Cannabis / Grow on or off in the dashboard (core/opt-in-features.js) and the per-server registration
 * it asks the main bot process for over the bot bridge (core/guild-scoped-deploy.js). No database, no Discord:
 * fake db handles, a fake bridge call and a fake REST.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(root, f), 'utf8');

// Lazy imports: a missing module or export must fail the test, not be masked by --test-force-exit.
const optIn = () => import('../core/opt-in-features.js');
const deploy = () => import('../core/guild-scoped-deploy.js');

const G = '111111111111111111';

/** A fake db: `mapped` (guild_bot_mapping), `row` (guild_scoped_commands), records every statement. */
function fakeDb({ mapped = false, row = null } = {}) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
            if (/FROM guild_bot_mapping/.test(sql)) return [mapped ? [{ 1: 1 }] : []];
            if (/FROM guild_scoped_commands/.test(sql)) return [row ? [row] : []];
            if (/^\s*INSERT/i.test(sql)) return [{ affectedRows: 1 }];
            throw new Error(`unexpected query ${sql}`);
        },
    };
}
const writes = db => db.calls.filter(c => /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(c.sql));

// ── ensureScopedAvailability ────────────────────────────────────────────────

test('ensureScopedAvailability: a custom-bot server needs no row', async () => {
    const { ensureScopedAvailability } = await optIn();
    const db = fakeDb({ mapped: true });
    assert.equal(await ensureScopedAvailability(G, db), 'custom-bot');
    assert.deepEqual(writes(db), []);
});

test('ensureScopedAvailability: an owner-disabled row stays disabled', async () => {
    const { ensureScopedAvailability } = await optIn();
    const db = fakeDb({ row: { enabled: 0, command_names: null } });
    assert.equal(await ensureScopedAvailability(G, db), 'disabled-by-owner');
    assert.deepEqual(writes(db), []);
});

test('ensureScopedAvailability: an existing row is left alone', async () => {
    const { ensureScopedAvailability } = await optIn();
    const db = fakeDb({ row: { enabled: 1, command_names: '["ban"]' } });
    assert.equal(await ensureScopedAvailability(G, db), 'exists');
    assert.deepEqual(writes(db), []);
});

test('ensureScopedAvailability: no row inserts an empty-list row', async () => {
    const { ensureScopedAvailability } = await optIn();
    const db = fakeDb();
    assert.equal(await ensureScopedAvailability(G, db), 'inserted');
    const w = writes(db);
    assert.equal(w.length, 1);
    assert.match(w[0].sql, /INSERT[\s\S]*guild_scoped_commands \(guild_id, enabled, command_names, note\)/);
    assert.deepEqual(w[0].params.slice(0, 3), [G, 1, '[]']);
    assert.match(w[0].params[3], /cannabis\/grow feature was switched on in the dashboard/);
});

// ── optInAfterSave ──────────────────────────────────────────────────────────

function fakeBridge({ fail = false } = {}) {
    const calls = [];
    const call = async (guildId) => { calls.push(guildId); if (fail) throw new Error('bridge down'); return { ok: true }; };
    return { calls, call };
}

test('optInAfterSave: off -> on adds the row and asks the bot once', async () => {
    const { optInAfterSave } = await optIn();
    const db = fakeDb(); const bridge = fakeBridge();
    const text = await optInAfterSave('cannabis', G, { enabled: 0 }, { enabled: 1 }, { db, call: bridge.call });
    assert.deepEqual(bridge.calls, [G]);
    assert.equal(writes(db).length, 1);
    assert.equal(text, ' The slash commands are being added to this server. They appear in Discord within a minute.');
});

test('optInAfterSave: the stored string "true" counts as on', async () => {
    const { optInAfterSave } = await optIn();
    const bridge = fakeBridge();
    const text = await optInAfterSave('grow', G, { enabled: false }, { enabled: 'true' }, { db: fakeDb({ row: { enabled: 1 } }), call: bridge.call });
    assert.deepEqual(bridge.calls, [G]);
    assert.match(text, /being added/);
});

test('optInAfterSave: on -> on changes nothing', async () => {
    const { optInAfterSave } = await optIn();
    const db = fakeDb(); const bridge = fakeBridge();
    assert.equal(await optInAfterSave('cannabis', G, { enabled: 1 }, { enabled: 1 }, { db, call: bridge.call }), '');
    assert.deepEqual(bridge.calls, []);
    assert.deepEqual(db.calls, []);
    assert.equal(await optInAfterSave('grow', G, { enabled: 0 }, { enabled: 0 }, { db, call: bridge.call }), '');
    assert.deepEqual(bridge.calls, []);
});

test('optInAfterSave: on -> off asks the bot once to remove them', async () => {
    const { optInAfterSave } = await optIn();
    const db = fakeDb(); const bridge = fakeBridge();
    const text = await optInAfterSave('grow', G, { enabled: 1 }, { enabled: 0 }, { db, call: bridge.call });
    assert.deepEqual(bridge.calls, [G]);
    assert.deepEqual(writes(db), []);
    assert.equal(text, ' The slash commands are being removed from this server.');
});

const prefixIs = (p) => async () => p;

test('optInAfterSave: a custom-bot server gets no registration request, on or off', async () => {
    const { optInAfterSave } = await optIn();
    const bridge = fakeBridge();
    const db = fakeDb({ mapped: true });
    assert.equal(await optInAfterSave('cannabis', G, { enabled: 0 }, { enabled: 1 }, { db, call: bridge.call, getPrefix: prefixIs('!') }),
        ' Members type these as messages, for example !puff. Your bot has no slash commands for them.');
    assert.equal(await optInAfterSave('grow', G, { enabled: 0 }, { enabled: 1 }, { db, call: bridge.call, getPrefix: prefixIs('!') }),
        ' Members type these as messages, for example !grow tools tip. Your bot has no slash commands for them.');
    assert.equal(await optInAfterSave('cannabis', G, { enabled: 1 }, { enabled: 0 }, { db, call: bridge.call, getPrefix: prefixIs('!') }),
        ' Members can no longer use these commands in this server.');
    assert.equal(await optInAfterSave('grow', G, { enabled: 1 }, { enabled: 0 }, { db, call: bridge.call }),
        ' Members can no longer use these commands in this server.');
    assert.deepEqual(bridge.calls, []);
    assert.deepEqual(writes(db), []);
});

test('optInAfterSave: a custom-bot server\'s own prefix is used in the example', async () => {
    const { optInAfterSave } = await optIn();
    const db = fakeDb({ mapped: true });
    assert.equal(await optInAfterSave('cannabis', G, { enabled: 0 }, { enabled: 1 }, { db, call: fakeBridge().call, getPrefix: prefixIs('?') }),
        ' Members type these as messages, for example ?puff. Your bot has no slash commands for them.');
    assert.equal(await optInAfterSave('grow', G, { enabled: 0 }, { enabled: 1 }, { db, call: fakeBridge().call, getPrefix: async () => { throw new Error('x'); } }),
        ' Members type these as messages, for example !grow tools tip. Your bot has no slash commands for them.');
});

test('optInAfterSave: an owner-disabled server says so and asks nothing', async () => {
    const { optInAfterSave } = await optIn();
    const bridge = fakeBridge();
    const text = await optInAfterSave('cannabis', G, { enabled: 0 }, { enabled: 1 }, { db: fakeDb({ row: { enabled: 0 } }), call: bridge.call });
    assert.equal(text, ' The bot owner has turned off per-server commands in this server, so these commands stay unavailable.');
    assert.deepEqual(bridge.calls, []);
});

test('optInAfterSave: a bridge failure is said plainly and never fails the save', async () => {
    const { optInAfterSave } = await optIn();
    const on = fakeBridge({ fail: true });
    assert.equal(await optInAfterSave('cannabis', G, { enabled: 0 }, { enabled: 1 }, { db: fakeDb(), call: on.call }),
        ' The bot could not be reached, so the slash commands were not added. Switch Enabled off and save, then on and save again in a few minutes.');
    assert.deepEqual(on.calls, [G]);
    const off = fakeBridge({ fail: true });
    assert.equal(await optInAfterSave('grow', G, { enabled: 1 }, { enabled: 0 }, { db: fakeDb(), call: off.call }),
        ' The bot could not be reached, so the slash commands still show in Discord. They do nothing while this is off.');
    assert.deepEqual(off.calls, [G]);
});

test('optInAfterSave: a database error says so and asks nothing', async () => {
    const { optInAfterSave } = await optIn();
    const broken = { execute: async () => { throw new Error('down'); } };
    for (const [b, a] of [[0, 1], [1, 0]]) {
        const bridge = fakeBridge();
        assert.equal(await optInAfterSave('cannabis', G, { enabled: b }, { enabled: a }, { db: broken, call: bridge.call }),
            " Could not update this server's commands. Switch Enabled off and save, then on and save again in a few minutes.");
        assert.deepEqual(bridge.calls, []);
    }
});

test('requestScopedDeploy never throws', async () => {
    const { requestScopedDeploy } = await optIn();
    assert.equal(await requestScopedDeploy(G, { call: async () => { throw new Error('x'); } }), false);
    assert.equal(await requestScopedDeploy(G, { call: () => { throw new Error('sync'); } }), false);
    assert.equal(await requestScopedDeploy(G, { call: async () => ({ ok: true }) }), true);
});

test('the default bridge call goes to the main client\'s guildScopedDeployer', async () => {
    const { requestScopedDeploy } = await optIn();
    const seen = [];
    const prev = globalThis.botManager;
    globalThis.botManager = { getDefaultClient: () => ({ guildScopedDeployer: { requestDeploy: async (g) => { seen.push(g); return { ok: true }; } } }) };
    try {
        assert.equal(await requestScopedDeploy(G), true);
        assert.deepEqual(seen, [G]);
        globalThis.botManager = { getDefaultClient: () => ({}) };
        assert.equal(await requestScopedDeploy(G), false);   // no deployer: logged, not thrown
    } finally {
        globalThis.botManager = prev;
    }
});

test('offNotice: an opt-in feature that is off says so; on or not opt-in says nothing', async () => {
    const { offNotice } = await optIn();
    assert.deepEqual(offNotice('cannabis', { enabled: 0 }), {
        kind: 'warn', title: 'Off — switch on to use.',
        text: 'Nothing here works in this server until you switch on Enabled and save.',
    });
    assert.ok(offNotice('grow', {}));
    assert.equal(offNotice('cannabis', { enabled: 1 }), null);
    assert.equal(offNotice('grow', { enabled: 'true' }), null);
    assert.equal(offNotice('fun', { enabled: 0 }), null);
});

// ── Amendment 1: no child process; the bridge method is allowlisted ─────────

test('opt-in-features starts no child process', () => {
    const src = read('core/opt-in-features.js');
    assert.doesNotMatch(src, /child_process|execFile|spawn\s*\(|\bfork\s*\(/);
    assert.doesNotMatch(src, /deploy-guild-scoped-commands/);
});

test('the bridge allowlists guildScopedDeployer.requestDeploy and runs it on the main client', async () => {
    const { MANAGER_METHODS, rpcHandlers } = await import('../core/bot-bridge/server.js');
    assert.deepEqual(MANAGER_METHODS.guildScopedDeployer, ['requestDeploy']);
    const seen = [];
    const main = { isDefaultBot: true, guildScopedDeployer: { requestDeploy: (g) => { seen.push(g); return { ok: true, scheduled: true }; }, deployNow: () => { throw new Error('never over the bridge'); } } };
    const bm = { getClient: () => null, getClientForGuild: () => null, getDefaultClient: () => main };
    const rpc = rpcHandlers(bm);
    assert.deepEqual(await rpc['manager.call']({ manager: 'guildScopedDeployer', method: 'requestDeploy', args: [G] }), { ok: true, result: { ok: true, scheduled: true } });
    assert.deepEqual(seen, [G]);
    assert.equal((await rpc['manager.call']({ manager: 'guildScopedDeployer', method: 'deployNow', args: [G] })).ok, false);
});

test('index.js gives only the main bot a guildScopedDeployer', () => {
    const src = read('index.js');
    assert.match(src, /if \(client\.isDefaultBot\) \{[\s\S]{0,400}client\.guildScopedDeployer = createScopedDeployer\(/);
});

test('the deploy script is a thin CLI over deployScopedForGuild and keeps --guild= and --dry-run', () => {
    const src = read('scripts/deploy-guild-scoped-commands.js');
    assert.match(src, /import \{[^}]*deployScopedForGuild[^}]*\} from '\.\.\/core\/guild-scoped-deploy\.js'/);
    assert.match(src, /--guild=/);
    assert.match(src, /--dry-run/);
    assert.doesNotMatch(src, /rest\.put\(/);
});

test('the dashboard runs optInAfterSave for cannabis and grow and shows the off notice', () => {
    const src = read('dashboard/routes/api/features/feature-config.js');
    assert.match(src, /cannabis: \(g, b, a\) => optInAfterSave\('cannabis', g, b, a\)/);
    assert.match(src, /grow: \(g, b, a\) => optInAfterSave\('grow', g, b, a\)/);
    assert.match(src, /offNotice\(feature, /);
    assert.match(src, /optIn: s\.optIn === true/);
});

// ── core/guild-scoped-deploy.js ─────────────────────────────────────────────

const cmd = (name, extra = {}) => ({ name, description: `${name} command`, type: 1, ...extra });
const SCOPED = {
    scoped: [cmd('ban', { default_member_permissions: '4' }), cmd('modreason'), cmd('cannabis'), cmd('puff'), cmd('join'), cmd('grow')],
    allNames: new Set(['ban', 'modreason', 'cannabis', 'puff', 'join', 'grow', 'weekly-recap']),
};

function fakeRest(existing) {
    const calls = [];
    return {
        calls,
        async get(route, opts) { calls.push(['get', route, opts?.query?.get?.('with_localizations') ?? null]); return existing; },
        async post(route, { body }) { calls.push(['post', route, body.name]); return { id: 'new', ...body }; },
        async delete(route) { calls.push(['delete', route]); return null; },
        async put() { throw new Error('never PUT a guild command list'); },
    };
}

test('deployScopedForGuild: adds, updates and removes guildScoped names only; never PUTs', async () => {
    const { deployScopedForGuild } = await deploy();
    const existing = [
        { id: '1', application_id: 'APP', name: 'jellyfin', description: 'not ours', type: 1 },     // another feature's guild command
        { id: '2', application_id: 'APP', name: 'confess', description: 'a shortcut', type: 1 },    // core/guild-shortcuts.js
        { id: '3', application_id: 'APP', name: 'ban', description: 'ban command', type: 1, default_member_permissions: '4', dm_permission: true, nsfw: false, version: '9' },
        { id: '4', application_id: 'APP', name: 'grow', description: 'grow command', type: 1 },     // switch off now
        { id: '5', application_id: 'APP', name: 'modreason', description: 'old text', type: 1 },    // changed definition
        { id: '6', application_id: 'APP', name: 'weekly-recap', description: 'w', type: 1 },        // a text-only guildScoped command
    ];
    const rest = fakeRest(existing);
    const r = await deployScopedForGuild({
        rest, clientId: 'APP', guildId: G, commands: SCOPED,
        row: { enabled: 1, command_names: null }, featuresOn: new Set(['cannabis']),
    });
    assert.deepEqual(r.names.sort(), ['ban', 'cannabis', 'join', 'modreason', 'puff']);
    assert.equal(r.changed, true);
    assert.deepEqual(r.added.sort(), ['cannabis', 'join', 'puff']);
    assert.deepEqual(r.updated, ['modreason']);
    assert.deepEqual(r.removed.sort(), ['grow', 'weekly-recap']);
    assert.ok(!rest.calls.some(c => c[0] === 'post' && c[2] === 'ban'), 'an unchanged command is not re-sent');
    const deleted = rest.calls.filter(c => c[0] === 'delete').map(c => c[1]);
    assert.deepEqual(deleted.sort(), [`/applications/APP/guilds/${G}/commands/4`, `/applications/APP/guilds/${G}/commands/6`]);
    assert.ok(!deleted.some(d => /commands\/(1|2)$/.test(d)), 'jellyfin and shortcuts are never touched');
    const writesInOrder = rest.calls.filter(c => c[0] !== 'get').map(c => c[0]);
    assert.deepEqual(writesInOrder, ['delete', 'delete', 'post', 'post', 'post', 'post'], 'deletes first: never over the 100-command limit');
    assert.equal(rest.calls[0][2], 'true', 'the list is read with its localizations');
});

test('commandDiffers: localizations, contexts and integration types count; Discord\'s defaults do not', async () => {
    const { commandDiffers } = await deploy();
    const local = cmd('ban', { default_member_permissions: '4', name_localizations: { de: 'bann', fr: 'bannir' } });
    const remote = { ...local, id: '3', version: '9', dm_permission: true, nsfw: false, contexts: null, integration_types: [0],
        name_localizations: { fr: 'bannir', de: 'bann' }, description_localizations: null };
    assert.equal(commandDiffers(local, remote), false);
    assert.equal(commandDiffers(local, { ...remote, name_localizations: { de: 'bann' } }), true);
    assert.equal(commandDiffers({ ...local, description_localizations: { de: 'x' } }, remote), true);
    assert.equal(commandDiffers({ ...local, contexts: [0] }, remote), true);
    assert.equal(commandDiffers({ ...local, integration_types: [0, 1] }, remote), true);
    const withOpt = (loc) => cmd('puff', { options: [{ type: 3, name: 'who', description: 'w', ...(loc ? { name_localizations: loc } : {}) }] });
    assert.equal(commandDiffers(withOpt({ de: 'wer' }), withOpt(null)), true);
    assert.equal(commandDiffers(withOpt(null), withOpt({})), false);
});

test('deployScopedForGuild: --dry-run plans without writing', async () => {
    const { deployScopedForGuild } = await deploy();
    const rest = fakeRest([{ id: '4', name: 'grow', description: 'grow command', type: 1 }]);
    const r = await deployScopedForGuild({ rest, clientId: 'APP', guildId: G, commands: SCOPED, dryRun: true, row: { enabled: 1, command_names: '["ban"]' }, featuresOn: new Set() });
    assert.deepEqual(r.names, ['ban']);
    assert.deepEqual(r.added, ['ban']);
    assert.deepEqual(r.removed, ['grow']);
    assert.equal(r.changed, true);
    assert.deepEqual(rest.calls.map(c => c[0]), ['get']);
});

test('deployScopedForGuild: nothing to do is unchanged', async () => {
    const { deployScopedForGuild } = await deploy();
    const rest = fakeRest([{ id: '3', name: 'ban', description: 'ban command', type: 1, default_member_permissions: '4' }]);
    const r = await deployScopedForGuild({ rest, clientId: 'APP', guildId: G, commands: SCOPED, row: { enabled: 1, command_names: '["ban"]' }, featuresOn: new Set() });
    assert.equal(r.changed, false);
    assert.deepEqual(rest.calls.map(c => c[0]), ['get']);
});

test('deployScopedForGuild: reads the row and the switches itself, and a read error changes nothing', async () => {
    const { deployScopedForGuild } = await deploy();
    const queries = [];
    const db = {
        async execute(sql, params) {
            queries.push(sql);
            if (/FROM guild_scoped_commands/.test(sql)) return [[{ enabled: 1, command_names: null }]];
            if (/FROM guild_feature_config/.test(sql)) {
                assert.match(sql, /feature_key IN \('cannabis', ?'grow'\)/);
                assert.match(sql, /JSON_UNQUOTE\(JSON_EXTRACT\(config, ?'\$\.enabled'\)\) IN \('1', ?'true'\)/);
                assert.deepEqual(params, [G]);
                return [[{ guild_id: G, feature_key: 'grow' }]];
            }
            throw new Error(`unexpected ${sql}`);
        },
    };
    const rest = fakeRest([]);
    const r = await deployScopedForGuild({ rest, clientId: 'APP', guildId: G, commands: SCOPED, db });
    assert.deepEqual(r.added.sort(), ['ban', 'grow', 'modreason']);
    assert.equal(queries.length, 2);

    const broken = { execute: async () => { throw new Error('down'); } };
    const rest2 = fakeRest([{ id: '4', name: 'grow', description: 'grow command', type: 1 }]);
    await assert.rejects(() => deployScopedForGuild({ rest: rest2, clientId: 'APP', guildId: G, commands: SCOPED, db: broken }));
    assert.deepEqual(rest2.calls, [], 'no switch state: nothing is removed');
});

test('createScopedDeployer: debounced 3 s per server, main client REST, never throws', async () => {
    const { createScopedDeployer, DEPLOY_DEBOUNCE_MS } = await deploy();
    assert.equal(DEPLOY_DEBOUNCE_MS, 3000);
    const timers = new Map(); let nextId = 1;
    const setTimer = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; };
    const clearTimer = (id) => { timers.delete(id); };
    const runs = [];
    const client = { rest: { tag: 'main-rest' }, application: { id: 'APP' } };
    const d = createScopedDeployer({
        getClient: () => client, setTimer, clearTimer, log: { info() {}, warn() {}, debug() {} },
        run: async (o) => { runs.push(o); if (o.guildId === '222222222222222222') throw new Error('Discord down'); return { names: [], changed: false, added: [], updated: [], removed: [] }; },
    });
    assert.deepEqual(d.requestDeploy(G), { ok: true, scheduled: true });
    d.requestDeploy(G); d.requestDeploy(G);
    d.requestDeploy('222222222222222222');
    assert.equal(timers.size, 2);
    assert.ok([...timers.values()].every(t => t.ms === 3000));
    assert.equal(d.requestDeploy('not-a-guild').ok, false);
    for (const t of [...timers.values()]) await t.fn();
    assert.equal(runs.length, 2);
    assert.equal(runs[0].rest, client.rest);
    assert.equal(runs[0].clientId, 'APP');
    assert.equal(runs[0].guildId, G);
    assert.ok(!('dryRun' in runs[0]) || runs[0].dryRun === false);
});

/** A fake Discord guild command list whose reads wait for `release()` (a slow REST). */
function slowDiscord() {
    const list = new Map();   // name -> command
    let nextId = 100; let gate = null; let open = null;
    const hold = () => { gate = new Promise(r => { open = r; }); };
    return {
        list, hold, release: () => open?.(),
        rest: {
            async get() { if (gate) await gate; return [...list.values()].map(c => ({ ...c })); },
            async post(_r, { body }) { const c = { id: String(nextId++), ...body }; list.set(c.name, c); return c; },
            async delete(route) { const id = route.split('/').pop(); for (const [n, c] of list) if (c.id === id) list.delete(n); return null; },
        },
    };
}

test('createScopedDeployer: on -> off quickly with a slow REST ends with the cannabis commands absent', async () => {
    const { createScopedDeployer, deployScopedForGuild } = await deploy();
    const discord = slowDiscord();
    let cannabisOn = true;
    const db = {
        async execute(sql) {
            if (/FROM guild_scoped_commands/.test(sql)) return [[{ enabled: 1, command_names: '[]' }]];
            if (/FROM guild_feature_config/.test(sql)) return [cannabisOn ? [{ guild_id: G, feature_key: 'cannabis' }] : []];
            throw new Error(`unexpected ${sql}`);
        },
    };
    const timers = [];
    const d = createScopedDeployer({
        getClient: () => ({ rest: discord.rest, application: { id: 'APP' } }),
        run: (o) => deployScopedForGuild({ ...o, db, commands: SCOPED }),
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {},
        log: { info() {}, warn() {}, debug() {} },
    });
    discord.hold();
    d.requestDeploy(G);
    const first = timers.shift().fn();          // switched on: run 1 starts, its read of the list is slow
    await new Promise(r => setImmediate(r));
    cannabisOn = false;                         // switched off while run 1 is still waiting on Discord
    d.requestDeploy(G);
    const second = timers.shift().fn();         // must not run alongside run 1
    discord.release();
    await Promise.all([first, second]);
    assert.deepEqual([...discord.list.keys()].filter(n => ['cannabis', 'puff', 'join'].includes(n)), []);
});

test('createScopedDeployer: retries once after 60 s, never for missing access', async () => {
    const { createScopedDeployer } = await deploy();
    const timers = [];
    let runs = 0; let error = new Error('Discord 500');
    const d = createScopedDeployer({
        getClient: () => ({ rest: {}, application: { id: 'APP' } }),
        run: async () => { runs++; throw error; },
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {},
        log: { info() {}, warn() {}, debug() {} },
    });
    d.requestDeploy(G);
    await timers.shift().fn();
    assert.equal(runs, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 60_000);
    await timers.shift().fn();                  // the retry fails too: no third try
    assert.equal(runs, 2);
    assert.equal(timers.length, 0);
    for (const code of [50001, 50013]) {
        error = Object.assign(new Error('Missing'), { code });
        d.requestDeploy(G);
        await timers.shift().fn();
        assert.equal(timers.length, 0, `no retry for ${code}`);
    }
});

test('keepRowsWithFeatureOn: splits by server, one lookup per server', async () => {
    const { keepRowsWithFeatureOn } = await optIn();
    const asked = [];
    const isOn = async (feature, guildId) => { asked.push([feature, guildId]); return guildId === 'A'; };
    const rows = [{ guild_id: 'A', n: 1 }, { guild_id: 'A', n: 2 }, { guild_id: 'B', n: 3 }];
    const { on, off } = await keepRowsWithFeatureOn('cannabis', rows, { isOn });
    assert.deepEqual(on.map(r => r.n), [1, 2]);
    assert.deepEqual(off.map(r => r.n), [3]);
    assert.deepEqual(asked, [['cannabis', 'A'], ['cannabis', 'B']]);
});

test('keepRowsWithFeatureOn: a failed lookup is off; only true counts as on; custom key', async () => {
    const { keepRowsWithFeatureOn } = await optIn();
    const boom = async () => { throw new Error('db down'); };
    const res = await keepRowsWithFeatureOn('grow', [{ guild_id: 'A' }, { guild_id: 'B' }], { isOn: boom });
    assert.equal(res.on.length, 0);
    assert.equal(res.off.length, 2);
    const loose = await keepRowsWithFeatureOn('grow', [{ gid: 'A' }], { key: 'gid', isOn: async () => 'yes' });
    assert.equal(loose.on.length, 0);
    const ok = await keepRowsWithFeatureOn('grow', [{ gid: 'A' }], { key: 'gid', isOn: async () => true });
    assert.equal(ok.on.length, 1);
    assert.deepEqual(await keepRowsWithFeatureOn('grow', []), { on: [], off: [] });
});

test('schedulers filter through keepRowsWithFeatureOn before they post or edit', () => {
    const before = (file, feature, call, helper = 'keepRowsWithFeatureOn') => {
        const src = read(file);
        const gate = src.indexOf(`${helper}('${feature}'`);
        const act = src.indexOf(call);
        assert.ok(gate > -1, `${file} gates on ${feature}`);
        assert.ok(act > -1, `${file} still calls ${call}`);
        assert.ok(gate < act, `${file}: gate before ${call}`);
    };
    before('jobs/cannabis-scheduler.js', 'cannabis', 'await advanceTurn(circle)', 'splitRowsByFeatureState');
    before('jobs/cannabis-scheduler.js', 'cannabis', 'await refreshLeaderboard(guildId');
    before('core/fourtwenty-panel.js', 'cannabis', 'messages.edit(row.message_id');
    before('jobs/grow-reminder-scheduler.js', 'grow', 'await sendGrowReminder(reminder');
});

test('turn timer: circles of a server with Cannabis off are closed without posting', () => {
    const src = read('jobs/cannabis-scheduler.js');
    const offLoop = src.slice(src.indexOf('for (const circle of off)'), src.indexOf('for (const circle of on)'));
    assert.ok(offLoop.length > 20, 'off loop found');
    assert.match(offLoop, /status = 'completed', ended_at = NOW\(\), expires_at = NULL/);
    assert.doesNotMatch(offLoop, /sendTo|advanceTurn|\.send\(/);
    assert.match(src, /for \(const circle of on\) \{\s*try \{ await advanceTurn\(circle\)/);
});

test('splitRowsByFeatureState: a failed or odd read is unknown, not off', async () => {
    const { splitRowsByFeatureState } = await optIn();
    const state = async (_f, g) => { if (g === 'C') throw new Error('x'); return { A: 'on', B: 'off', D: 'maybe' }[g]; };
    const rows = ['A', 'B', 'C', 'D', 'A'].map((g, n) => ({ guild_id: g, n }));
    const r = await splitRowsByFeatureState('cannabis', rows, { state });
    assert.deepEqual(r.on.map(x => x.n), [0, 4]);
    assert.deepEqual(r.off.map(x => x.n), [1]);
    assert.deepEqual(r.unknown.map(x => x.n), [2, 3]);
});

test('featureState: on / off / unknown (read failed), and a failure is not cached', async () => {
    const c = await import('../core/feature-config.js');
    let fail = true;
    c._setDb({ execute: async () => { if (fail) throw new Error('down'); return [[{ config: JSON.stringify({ enabled: 1 }) }]]; } });
    assert.equal(await c.featureState('cannabis', 'FS1'), 'unknown');
    assert.equal(await c.isFeatureOn('cannabis', 'FS1'), false);
    fail = false;
    assert.equal(await c.featureState('cannabis', 'FS1'), 'on');
    c._setDb({ execute: async () => [[]] });
    assert.equal(await c.featureState('cannabis', 'FS2'), 'off');
    assert.equal(await c.featureState('cannabis', null), 'off');
    c._setDb(null);
});

test('turn timer: only a confirmed off closes circles; unknown is skipped', () => {
    const src = read('jobs/cannabis-scheduler.js');
    assert.match(src, /const \{ on, off \} = await splitRowsByFeatureState\('cannabis', circles\)/);
    assert.doesNotMatch(src, /keepRowsWithFeatureOn\('cannabis', circles\)/);
});

test('splitRowsByFeatureState: a state() that throws puts the row in unknown', async () => {
    const { splitRowsByFeatureState } = await optIn();
    const r = await splitRowsByFeatureState('cannabis', [{ guild_id: 'X' }], { state: async () => { throw new Error('db down'); } });
    assert.equal(r.unknown.length, 1);
    assert.equal(r.on.length + r.off.length, 0);
});
