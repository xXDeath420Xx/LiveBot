// "Member XP" and "XP events" on the Leveling page: the page runs in the dashboard process, the leveling manager in the bot's
// (core/bot-bridge). Real route, real bridge on 127.0.0.1, real LevelingManager; Discord and the database are stood in for.
import './fixtures/test-log-dir.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { createRestClient, rawGuild, hydrateGuild } = await import('../core/bot-bridge/raw.js');
const { startBridge, MANAGER_METHODS } = await import('../core/bot-bridge/server.js');
const { attachBridgeConsumer, parseEndpoints } = await import('../core/bot-bridge/consumer.js');
const { default: LevelingManager } = await import('../core/leveling-manager.js');
const { default: routes } = await import('../dashboard/routes/api/features/leveling-admin.js');

const quiet = { info() {}, warn() {}, error() {} };
const GUILD = '100000000000000001', ADMIN = '300000000000000001', MEMBER = '300000000000000002', LEFT = '300000000000000003';
const REWARD = '400000000000000002';
const BOT = { id: '900000000000000002', username: 'Own bot', discriminator: '0', bot: true };

// ── the database: the four tables these actions use ──
const levels = new Map([[MEMBER, { user_id: MEMBER, level: 1, xp: 20 }]]);
let events = [];
const audit = [];
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    const now = Math.floor(Date.now() / 1000);
    if (/^INSERT INTO user_levels/.test(text)) { levels.set(params[1], { user_id: params[1], xp: params[2], level: params[3] }); return [{ affectedRows: 1 }]; }
    if (/^DELETE FROM user_levels/.test(text)) { const n = levels.size; levels.clear(); return [{ affectedRows: n }]; }
    if (/FROM user_levels/.test(text)) {
        const ids = params.flat().map(String);
        return [[...levels.values()].filter((r) => ids.includes(r.user_id) || !text.includes('user_id =') && !text.includes('user_id IN'))];
    }
    if (/FROM level_config/.test(text)) return [[{ guild_id: GUILD, enabled: 1, xp_curve: 'arcane_linear', reward_mode: 'stack', remove_reward_on_loss: 1 }]];
    if (/FROM level_role_rewards/.test(text)) return [[{ level: 3, role_id: REWARD }]];
    if (/^INSERT INTO xp_multiplier_events/.test(text)) { events.push({ id: 1, event_name: params[1], multiplier: String(params[2]), start_ts: now, end_ts: now + params[3], enabled: 1, is_active: 1 }); return [{ insertId: 1 }]; }
    if (/^UPDATE xp_multiplier_events/.test(text)) { const n = events.length; events = []; return [{ affectedRows: n }]; }
    if (/FROM xp_multiplier_events/.test(text)) return [events];
    if (/INTO audit_logs/.test(text)) { audit.push(params.find((p) => /^XP_/.test(String(p)))); return [{ insertId: 1 }]; }
    return /^(select|show)/i.test(text) ? [[]] : [{ affectedRows: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
pool.execute = run; pool.query = run;

// ── the bot process: a server's own bot with its real leveling manager ──
const role = (id, name, position, extra = {}) => ({ id, name, color: 0, position, permissions: '0', hoist: false, managed: false, mentionable: false, flags: 0, ...extra });
const person = (id) => ({ user: { id, username: `u${id.slice(-1)}`, discriminator: '0' }, roles: [], joined_at: '2026-01-01T00:00:00.000Z' });
const bot = createRestClient({ token: null, user: BOT, applicationId: BOT.id, botId: BOT.id });
bot.isRemote = false;
const roleCalls = [];
bot.rest.put = async (route) => { roleCalls.push(['give', String(route).split('/').at(-1)]); };
bot.rest.delete = async (route) => { roleCalls.push(['take', String(route).split('/').at(-1)]); };
bot.rest.get = async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); };
hydrateGuild(bot, rawGuild(bot.guilds._add({
    id: GUILD, name: 'Test server', owner_id: ADMIN, member_count: 3, features: [], channels: [],
    roles: [role(GUILD, '@everyone', 0), role(REWARD, 'Regular', 1), role('400000000000000009', 'Bot', 5, { permissions: '8' })],
    members: [person(ADMIN), person(MEMBER), { user: BOT, roles: ['400000000000000009'], joined_at: '2026-01-01T00:00:00.000Z' }],
}), { members: true }));
const botGuild = bot.guilds.cache.get(GUILD), fetchOne = botGuild.members.fetch.bind(botGuild.members);
botGuild.members.fetch = async (id) => (id === undefined ? botGuild.members.cache : fetchOne(id));   // the bot's own process asks the gateway for everybody
const manager = new LevelingManager({ isReady: () => false, once() {} });
manager.client = bot;
bot.levelingManager = manager;
const managers = () => ({ clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), getClient(id) { return this.clients.get(id) || null; }, getDefaultClient() { return this.clients.get('default') || null; }, getBotError: () => null,
    getClientForGuild(id) { return [...this.clients.values()].find((c) => c.guilds.cache.has(id)) || null; } });
const botProcess = managers();
botProcess.clients.set(BOT.id, bot);
const bridge = await startBridge({ botManager: botProcess, port: 0, secret: 's', log: quiet, tickMs: 60_000 });

// ── the dashboard process ──
const dashboard = managers();
const consumer = await attachBridgeConsumer(dashboard, { endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret: 's', getToken: async () => null, log: quiet, pollMs: 60_000 });
await dashboard.ensureGuild(GUILD, { members: true });
const app = express().use(express.json());
app.use('/api/guilds/:guildId/leveling-admin', (req, _res, next) => {
    req.guildObject = dashboard.getClientForGuild(GUILD).guilds.cache.get(GUILD);
    req.guildObject.members.fetch = async (id) => { const m = req.guildObject.members.cache.get(id); if (!m) throw new Error('Unknown Member'); return m; };
    req.user = { id: ADMIN, username: 'admin' };
    next();
}, routes);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(async () => {
    await consumer.stop(); await bridge.close(); server.close();
    pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {});
});
const ask = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${GUILD}/leveling-admin${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
};

test('the member list and one member show level and XP on the server\'s own curve', async () => {
    const [status, out] = await ask('GET', '/members');
    assert.equal(status, 200, out.error);
    assert.deepEqual(out.members.map((m) => [m.user.id, m.level, m.xp, m.totalXP, m.xpForNextLevel]), [[MEMBER, 1, 20, 95, 175]]);
    assert.equal((await ask('GET', `/members/${MEMBER}`))[1].member.totalXP, 95);
});

test('changing XP is done by the server\'s bot: saved, reward roles brought in line and named in the answer', async () => {
    const [status, out] = await ask('POST', `/members/${MEMBER}`, { action: 'set-level', amount: 3 });
    assert.equal(status, 200, out.error);
    assert.deepEqual([out.before.level, out.after.level, out.member.level], [1, 3, 3]);
    assert.deepEqual(out.roles, { added: [{ id: REWARD, name: 'Regular' }], removed: [], skipped: 0 });
    assert.deepEqual(levels.get(MEMBER), { user_id: MEMBER, xp: 0, level: 3 });
    assert.deepEqual(roleCalls, [['give', REWARD]]);
    assert.ok(audit.includes('XP_ADJUSTED'));
    assert.equal((await ask('POST', `/members/${LEFT}`, { action: 'add', amount: 5 }))[0], 404, 'somebody without XP who is not in the server');
});

test('an XP event can be started, seen and ended', async () => {
    assert.deepEqual(await ask('GET', '/xp-event'), [200, { current: null, recent: [] }]);
    const [status, out] = await ask('POST', '/xp-event', { name: 'Double XP', multiplier: 2, minutes: 60 });
    assert.equal(status, 200, out.error);
    assert.deepEqual([out.current.name, out.current.multiplier, out.current.endsAt - out.current.startsAt], ['Double XP', 2, 3600_000]);
    assert.equal((await ask('POST', '/xp-event', { name: 'Another', multiplier: 3, minutes: 60 }))[0], 409);
    assert.equal((await ask('GET', '/xp-event'))[1].current.name, 'Double XP');
    assert.deepEqual(await ask('POST', '/xp-event/stop'), [200, { stopped: 1 }]);
});

test('the rewards for everybody past their level already: started from the page, given by the bot', async () => {
    roleCalls.length = 0;
    assert.deepEqual(await ask('POST', '/give-rewards'), [200, { started: true }]);
    let out;
    for (let i = 0; i < 400; i++) { ({ run: out } = (await ask('GET', '/give-rewards'))[1]); if (!out.running) break; await new Promise((r) => setTimeout(r, 10)); }
    assert.deepEqual([out.running, out.checked, out.given, roleCalls], [false, 1, 1, [['give', REWARD]]]);
    assert.ok(audit.includes('XP_REWARDS_GIVEN'));
});

test('"Reset all levels" needs the word, runs in the bot and reports how it went', async () => {
    assert.equal((await ask('POST', '/reset', { confirm: 'reset' }))[0], 400);
    assert.equal(levels.size, 1);
    botGuild.members.cache.get(MEMBER)._roles = [REWARD];   // Discord's own "roles changed" event, after the change above
    assert.deepEqual(await ask('POST', '/reset', { confirm: 'RESET' }), [200, { started: true }]);
    let reset;
    for (let i = 0; i < 100; i++) { ({ reset } = (await ask('GET', '/reset'))[1]); if (!reset.running) break; await new Promise((r) => setTimeout(r, 10)); }
    assert.deepEqual([reset.running, reset.error, reset.members, reset.roles], [false, undefined, 1, 1]);
    assert.equal(levels.size, 0);
    assert.deepEqual(roleCalls.at(-1), ['take', REWARD]);
    assert.ok(audit.includes('XP_RESET_ALL'));
});

test('every leveling method that runs on whichever bot serves a server is allowed over the bridge', () => {
    const files = ['dashboard/routes/api/features/leveling-admin.js', 'core/achievement-manager.js', 'core/daily-challenges-manager.js', 'core/bgames-rewards.js',
        'core/leveling-state.js', 'core/auto-track-platforms.js', 'core/self-promo-handler.js', 'core/channel-post-rules.js'];
    const called = new Set(files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/\b(?:levelingManager|lm)\??\.([a-zA-Z]+)\(/g)].map((m) => m[1])));
    assert.ok(called.size >= 8, [...called].join(', '));
    for (const m of called) assert.ok(MANAGER_METHODS.levelingManager.includes(m), `levelingManager.${m} is not allowed over the bridge`);
    for (const m of MANAGER_METHODS.levelingManager) assert.equal(typeof manager[m], 'function', m);
});
