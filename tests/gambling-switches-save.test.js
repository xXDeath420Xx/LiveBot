import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * The Gambling page's form (dashboard/routes/economy-pages.js, POST gambling/config): limits, the wait and a switch per game.
 */
const G = '900000000000000001';
const real = { execute: pool.execute, query: pool.query };
const { registerEconomyPageRoutes } = await import('../dashboard/routes/economy-pages.js');
const { getGamblingConfig, gameIsOn, GAMES } = await import('../core/gambling-manager.js');
let db;
beforeEach(() => {
    db = miniSql({ gambling_config: { unique: [['guild_id']], defaults: { cooldown_seconds: 5, ...Object.fromEntries(Object.keys(GAMES).map((g) => [`${g}_enabled`, 1])) } } });
    pool.execute = pool.query = db.execute;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const routes = new Map();
registerEconomyPageRoutes({ post: (path, a, b, run) => routes.set(path, run) }, { checkAuth: null, checkGuildAdmin: null });
async function save(body) {
    let out;
    await routes.get('/manage/:guildId/gambling/config')({ params: { guildId: G }, body, xhr: true, user: { id: '1' } }, { status: (code) => ({ json: (j) => { out = { code, ...j }; } }) });
    return out;
}
const row = () => db.rows('gambling_config')[0];
const on = async () => { const c = await getGamblingConfig(G); return Object.keys(GAMES).filter((g) => gameIsOn(c, g)); };

test('limits, the wait and the switches are saved together', async () => {
    assert.deepEqual(await save({ enabled: 'on', min_bet: '5', max_bet: '500', cooldown: '30', games: ['', 'coinflip', 'highlow'] }), { code: 200, success: true, message: 'Saved.' });
    assert.deepEqual([row().enabled, row().min_bet, row().max_bet, row().cooldown_seconds], [1, 5, 500, 30]);
    assert.deepEqual(await on(), ['coinflip', 'highlow']);
    await save({ enabled: 'on', min_bet: '5', max_bet: '500', games: ['', ...Object.keys(GAMES)] });
    assert.deepEqual(await on(), Object.keys(GAMES));
    assert.equal(row().cooldown_seconds, 30, 'an empty wait leaves it alone');
});

test('every game off is a choice; a page from before the switches changes none of them', async () => {
    await save({ enabled: 'on', min_bet: '1', max_bet: '100', games: '' });
    assert.deepEqual(await on(), []);
    await save({ enabled: 'on', min_bet: '1', max_bet: '200' });
    assert.deepEqual(await on(), []);
    assert.equal(row().max_bet, 200);
});

test('before migration 675 has run, the other switches are saved all the same', async () => {
    const run = pool.execute;
    pool.execute = async (sql, params) => {
        if (/highlow_enabled/.test(sql)) throw Object.assign(new Error("Unknown column 'highlow_enabled' in 'SET'"), { code: 'ER_BAD_FIELD_ERROR' });
        return run(sql, params);
    };
    assert.equal((await save({ enabled: 'on', min_bet: '1', max_bet: '100', games: ['', 'dice'] })).success, true);
    assert.deepEqual(await on(), ['dice', 'highlow']);
});
