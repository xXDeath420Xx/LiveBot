/*
 * Migration 494: message_logs -> ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8, online (INPLACE, LOCK=NONE), idempotent,
 * never fatal, with an online rollback. DB-free: a fake pool.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { up, down, UP, DOWN } from '../migrations/494_message_logs_compressed.js';

function fakeDb(rf, { refuse = false } = {}) {
    const ran = [];
    return {
        ran,
        async execute(sql) { return [rf === null ? [] : [{ rf }]]; },
        async query(sql) {
            ran.push(sql);
            if (refuse) { const e = new Error('Table storage engine for message_logs does not support ROW_FORMAT=COMPRESSED'); e.code = 'ER_ILLEGAL_HA_CREATE_OPTION'; throw e; }
            rf = /ROW_FORMAT=COMPRESSED/.test(sql) ? 'Compressed' : 'Dynamic';
            return [{}];
        },
    };
}

test('the change and its rollback are online (INPLACE, LOCK=NONE) and keep the table', () => {
    for (const sql of [UP, DOWN]) {
        assert.match(sql, /^ALTER TABLE message_logs /);
        assert.match(sql, /ALGORITHM=INPLACE, LOCK=NONE$/);
        assert.doesNotMatch(sql, /DROP|PARTITION|COPY/i);
    }
    assert.match(UP, /ROW_FORMAT=COMPRESSED, KEY_BLOCK_SIZE=8/);
    assert.match(DOWN, /ROW_FORMAT=DYNAMIC, KEY_BLOCK_SIZE=0/);
});

test('a Dynamic table is compressed once; a second run does nothing', async () => {
    const db = fakeDb('Dynamic');
    await up(db);
    assert.deepEqual(db.ran, [UP]);
    await up(db);
    assert.deepEqual(db.ran, [UP]);
});

test('no message_logs table: nothing to do', async () => {
    const db = fakeDb(null);
    await up(db);
    assert.deepEqual(db.ran, []);
});

test('a server that refuses COMPRESSED leaves the table as it is and does not fail', async () => {
    const db = fakeDb('Dynamic', { refuse: true });
    await up(db);
    assert.equal(db.ran.length, 1);
});

test('down() goes back to Dynamic only from Compressed', async () => {
    const db = fakeDb('Compressed');
    await down(db);
    assert.deepEqual(db.ran, [DOWN]);
    await down(db);
    assert.deepEqual(db.ran, [DOWN]);
});
