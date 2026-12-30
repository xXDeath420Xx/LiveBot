/* Greenhouse transactions start again after a database conflict, and only after a conflict (services/cfx/store/tx.js). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withTx } from '../services/cfx/store/tx.js';

function fakeDb() {
    const log = [];
    const conn = { beginTransaction: async () => { log.push('begin'); }, commit: async () => { log.push('commit'); }, rollback: async () => { log.push('rollback'); }, release: () => { log.push('release'); } };
    return { log, getConnection: async () => conn };
}
const fail = (code) => Object.assign(new Error(code), { code });

test('a deadlock, a lock timeout and a snapshot conflict are each rolled back and tried again', async () => {
    for (const code of ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_CHECKREAD']) {
        const db = fakeDb(); let n = 0;
        assert.equal(await withTx(db, async () => { if (++n === 1) throw fail(code); return 'paid'; }), 'paid', code);
        assert.deepEqual(db.log, ['begin', 'rollback', 'release', 'begin', 'commit', 'release'], code);
    }
});

test('a refusal is not tried again, and a conflict that never clears is reported', async () => {
    const db = fakeDb(); let n = 0;
    await assert.rejects(withTx(db, async () => { n++; throw fail('INSUFFICIENT_FUNDS'); }), /INSUFFICIENT_FUNDS/);
    assert.equal(n, 1);
    n = 0;
    await assert.rejects(withTx(db, async () => { n++; throw fail('ER_CHECKREAD'); }, { retries: 3 }), /ER_CHECKREAD/);
    assert.equal(n, 3);
});
