import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TOKES_OWNER_ID = '5001';       // on Twitch
process.env.TOKES_KICK_OWNER_ID = '7002';  // on Kick
const { default: pool } = await import('../utils/db.js');
const { findAccount, isBotOwner } = await import('../services/certifried-bot/defender/accounts.js');
const { resolvePermissionContext } = await import('../services/certifried-bot/defender/commands/index.js');
const { default: kick } = await import('../dashboard/routes/kick-defender.js');

/*
 * Kick Defender knows its owner by two numbers, one on Twitch and one on Kick. They were compared without looking at the platform, so whoever
 * has the owner's Twitch number on Kick counted as the owner: in the chat commands, and on the pages for managers and site bans.
 * And a manager is named by the name on Kick, which anybody can use on Twitch.
 */

const ACCOUNTS = [   // tokes_users joined with tokes_platform_connections
    { id: 1, primary_name: 'Owner', role: 'user', platform: 'twitch', platform_id: '5001', platform_name: 'owner' },
    { id: 1, primary_name: 'Owner', role: 'user', platform: 'kick', platform_id: '7002', platform_name: 'owner_k' },
    { id: 2, primary_name: 'Stranger', role: 'user', platform: 'kick', platform_id: '5001', platform_name: 'stranger' },
    { id: 3, primary_name: 'Robin', role: 'user', platform: 'kick', platform_id: '30', platform_name: 'Robin' },
    { id: 4, primary_name: 'Robin', role: 'user', platform: 'twitch', platform_id: '40', platform_name: 'robin' },
    { id: 5, primary_name: 'Wren', role: 'user', platform: 'twitch', platform_id: '50', platform_name: 'wren' },
    { id: 6, primary_name: 'Old', role: 'user', platform: 'kick', platform_id: '60', platform_name: 'renamed' },
    { id: 7, primary_name: 'New', role: 'user', platform: 'kick', platform_id: '70', platform_name: 'renamed' },
];
const written = [];
async function execute(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/FROM tokes_users WHERE id = \?/.test(q)) return [ACCOUNTS.filter((a) => String(a.id) === String(params[0])).slice(0, 1).map((a) => ({ ...a, is_banned: 0 }))];
    if (/LOWER\(pc\.platform_name\) = LOWER\(\?\)/.test(q)) return [ACCOUNTS.filter((a) => a.platform_name.toLowerCase() === params[0].toLowerCase()).slice(0, /LIMIT 1$/.test(q) ? 1 : 20)];
    if (/LOWER\(primary_name\) = LOWER\(\?\)/.test(q)) return [ACCOUNTS.filter((a) => a.primary_name.toLowerCase() === params[0].toLowerCase()).slice(0, 1)];
    if (/WHERE pc\.platform = \? AND pc\.platform_id = \?/.test(q)) return [ACCOUNTS.filter((a) => a.platform === params[0] && a.platform_id === params[1])];
    if (/FROM tokes_platform_connections WHERE user_id = \?/.test(q)) return [ACCOUNTS.filter((a) => a.id === params[0])];
    if (/^(INSERT|UPDATE|DELETE)/.test(q)) { written.push([q.split(' ').slice(0, 5).join(' '), ...params]); return [{ insertId: 1, affectedRows: 1 }]; }
    return [[]];
}
test.beforeEach((t) => {
    written.length = 0;
    t.mock.method(pool, 'execute', execute);
    t.mock.method(pool, 'query', execute);
    t.mock.method(pool, 'getConnection', async () => ({ execute, beginTransaction() {}, commit() {}, rollback() {}, release() {} }));
});

async function site(tokesUser, run) {
    const app = express();
    app.use(express.json(), (req, res, next) => { req.session = { tokesUser }; next(); }, kick);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((ok) => srv.once('listening', ok));
    try {
        return await run(async (method, at, body) => {
            const r = await fetch(`http://127.0.0.1:${srv.address().port}${at}`, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
            return { status: r.status, body: await r.json() };
        });
    } finally { srv.close(); srv.closeAllConnections?.(); }
}
const OWNER_T = { id: 1, platform: 'twitch', platformId: '5001' }, OWNER_K = { id: 1, platform: 'kick', platformId: 7002 };
const SAME_NUMBER = { id: 2, platform: 'kick', platformId: 5001 };

test('the number of the owner counts on its own platform only', () => {
    assert.deepEqual([isBotOwner('twitch', '5001'), isBotOwner('kick', 7002)], [true, true]);
    for (const [platform, number] of [['kick', '5001'], ['twitch', '7002'], ['youtube', '5001'], [undefined, '5001'], ['constructor', 'undefined'], ['twitch', undefined]]) assert.equal(isBotOwner(platform, number), false, `${platform} ${number}`);
    delete process.env.TOKES_OWNER_ID;
    try { for (const number of [undefined, 'undefined', '', '5001']) assert.equal(isBotOwner('twitch', number), false, 'no owner is written down'); } finally { process.env.TOKES_OWNER_ID = '5001'; }
});

test('chat: somebody with the same number on the other platform is not the owner', async () => {
    const may = async (platform, userId) => (await resolvePermissionContext({ platform, userId })).isAdmin;
    assert.deepEqual([await may('twitch', '5001'), await may('kick', 7002)], [true, true]);
    assert.deepEqual([await may('kick', 5001), await may('twitch', '7002')], [false, false]);
});

test('pages: the same, for managers and site bans', async () => {
    for (const owner of [OWNER_T, OWNER_K]) await site(owner, async (call) => assert.equal((await call('GET', '/kick/api/site-bans')).status, 200));
    await site(SAME_NUMBER, async (call) => {
        assert.equal((await call('GET', '/kick/api/site-bans')).status, 403);
        assert.equal((await call('POST', '/kick/api/managers', { action: 'add', user: 'stranger' })).status, 403);
        assert.equal((await call('POST', '/kick/api/site-bans', { user: 'Robin', reason: 'x' })).status, 403);
    });
    assert.deepEqual(written, []);
});

test('a manager is who has that name on Kick; anybody else needs the number', async () => {
    assert.deepEqual(await findAccount(' @robin '), { id: 3, name: 'Robin' });
    assert.deepEqual(await findAccount('5'), { id: 5, name: 'Wren' });
    assert.match((await findAccount('wren')).error, /Nobody on Kick is called "wren" here\. If you mean one of these, enter its user id: 5 \(Twitch\)\./);
    assert.match((await findAccount('renamed')).error, /Several accounts .* 6 \(Kick\), 7 \(Kick\)/);
    assert.match((await findAccount('nobody')).error, /must have signed in at least once/);
    for (const nothing of [undefined, null, '']) assert.ok((await findAccount(nothing)).error);
    await site(OWNER_K, async (call) => {
        const wren = await call('POST', '/kick/api/managers', { action: 'add', user: 'wren' });
        assert.deepEqual([wren.status, /enter its user id: 5/.test(wren.body.error)], [404, true]);
        assert.deepEqual(written, [], 'a name taken on Twitch makes nobody a manager');
        assert.deepEqual((await call('POST', '/kick/api/managers', { action: 'add', user: 'Robin' })).body, { success: true, user: 'Robin', id: 3 });
        assert.deepEqual(written.map((w) => [w[0], w[1]]), [['INSERT IGNORE INTO kbd_managers (tokes_user_id,', 3]]);
    });
});

test('the owner cannot be banned from the site, somebody with the same number can', async () => {
    await site(OWNER_K, async (call) => {
        assert.match((await call('POST', '/kick/api/site-bans', { user: 'owner_k', reason: 'x' })).body.error, /cannot ban your own account/);
        assert.equal((await call('POST', '/kick/api/site-bans', { user: 'stranger', reason: 'x', hours: 24 })).body.id, 2);
    });
});
