// A Buy Me a Coffee key the API rejects (401/403) is marked once and re-checked every few hours, not every poll.
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';

// utils/encryption.js refuses to load without a key; a throwaway one, set before the manager is imported.
process.env.BOT_ENCRYPTION_KEY ||= '11'.repeat(32);
const { default: BuyMeACoffeeManager } = await import('../core/buymeacoffee-manager.js');

const calls = [];
pool.execute = async (sql, params) => {
    calls.push({ sql, params });
    return /^\s*SELECT/i.test(sql) ? [[]] : [{ affectedRows: 1 }];
};
const realFetch = globalThis.fetch;
let fetches = 0;
function answer(status, body) {
    globalThis.fetch = async () => { fetches++; return { ok: status < 300, status, statusText: '', json: async () => body }; };
}
function manager(link) {
    const m = new BuyMeACoffeeManager(null);
    m.getLink = async () => link;
    m.getApiKeyForUser = async () => 'key';
    m.getAnnounceTargets = async () => [{ guild_id: 'g', channel_id: 'c' }];
    return m;
}
const link = (userId, keyRejectedAt = null) => ({
    user_id: userId, key_rejected_at: keyRejectedAt, last_support_id: 0, last_subscription_id: 0, last_extra_id: 0,
});
test.after(() => { globalThis.fetch = realFetch; });

test('a 401 marks the key rejected once and the next poll does not call Buy Me a Coffee', async () => {
    calls.length = 0; fetches = 0;
    answer(401, { message: 'Unauthenticated.' });
    const l = link('u401');
    const m = manager(l);
    assert.equal(await m.pollUser('u401'), 0);
    const mark = calls.find((c) => /SET key_rejected_at = \? WHERE user_id = \? AND key_rejected_at IS NULL/.test(c.sql));
    assert.ok(mark, 'key_rejected_at is set');
    assert.equal(mark.params[1], 'u401');
    assert.ok(Math.abs(mark.params[0] - Date.now()) < 5000);

    const before = fetches;
    l.key_rejected_at = mark.params[0];
    assert.equal(await m.pollUser('u401'), 0);
    assert.equal(fetches, before, 'no request inside the retry window');
    assert.equal(calls.filter((c) => /key_rejected_at = \?/.test(c.sql)).length, 1, 'marked only once');
});

test('a 403 is treated the same as a 401', async () => {
    calls.length = 0;
    answer(403, { message: 'Forbidden' });
    assert.equal(await manager(link('u403')).pollUser('u403'), 0);
    assert.ok(calls.some((c) => /key_rejected_at IS NULL/.test(c.sql) && c.params[1] === 'u403'));
});

test('a rejected key that works again clears the mark', async () => {
    calls.length = 0;
    answer(200, { error: 'No supporters' });
    assert.equal(await manager(link('uback', 1700000000000)).pollUser('uback'), 0);
    const clear = calls.find((c) => /SET key_rejected_at = NULL WHERE user_id = \?/.test(c.sql));
    assert.ok(clear, 'mark cleared');
    assert.deepEqual(clear.params, ['uback']);
});

test('other failures (a 500) do not mark the key', async () => {
    calls.length = 0;
    answer(500, { message: 'Server Error' });
    assert.equal(await manager(link('u500')).pollUser('u500'), 0);
    assert.ok(!calls.some((c) => /key_rejected_at/.test(c.sql)));
});

test('status reports when the key was rejected; linking a new key clears it', async () => {
    const m = new BuyMeACoffeeManager(null);
    m.getLink = async () => ({ account_id: 'acct', key_rejected_at: '1765000000000' });
    const status = await m.getUserStatus('u');
    assert.equal(status.keyRejectedAt, 1765000000000);
    m.getLink = async () => ({ account_id: 'acct', key_rejected_at: null });
    assert.equal((await m.getUserStatus('u')).keyRejectedAt, null);

    calls.length = 0;
    answer(200, { error: 'No supporters' });
    await m.linkUser('u', 'a.eyJzdWIiOiIxIn0.c');
    const upsert = calls.find((c) => /INSERT INTO bmc_user_links/.test(c.sql));
    assert.match(upsert.sql, /key_rejected_at = NULL/);
});
