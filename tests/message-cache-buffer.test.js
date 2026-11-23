/*
 * utils/message-cache.js write-behind buffer (data-handling work, 2026-11-22): messageCreate's saves are collected and
 * written as one multi-row INSERT ... ON DUPLICATE KEY UPDATE; a lookup, edit or delete of a buffered message sees it.
 * DB-free: a fake pool/queryWithRetry keeps rows in a Map and records every statement in order.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    queueMessage, saveMessage, flushMessageBuffer, getMessageById, getMessagesByIds, markMessagesDeleted,
    updateMessageContent, purgeCachedMessagesForUser, shutdownMessageCache, takeMessageCacheStats,
    _setDbForTests, _resetMessageCacheForTests, FLUSH_ROWS, FLUSH_MS,
} from '../utils/message-cache.js';
import { registerPerfSource, takeMinute } from '../core/perf/perf-metrics.js';

const GUILD = '222222222222222222';
const CHANNEL = '333333333333333333';

function fakeDb({ failBatches = 0, batchDelayMs = 0, optedOut = new Set() } = {}) {
    const rows = new Map();
    const log = [];
    let nextId = 1;
    const upsert = (r) => {
        const old = rows.get(r.message_id);
        if (old) { Object.assign(old, { content: r.content, attachment_urls: r.attachment_urls, embeds_json: r.embeds_json }); return { insertId: old.id, affectedRows: 2 }; }
        const row = { id: nextId++, event_type: null, ...r };
        rows.set(r.message_id, row);
        return { insertId: row.id, affectedRows: 1 };
    };
    const cols = (sql) => sql.match(/INSERT INTO message_logs \(([^)]+)\)/)[1].split(',').map((c) => c.trim());
    const db = {
        rows, log,
        isOptedOut: async (id) => optedOut.has(id),
        pool: {
            async query(sql, params) {
                if (/^\s*INSERT INTO message_logs/.test(sql)) {
                    const c = cols(sql);
                    const values = params[0];
                    log.push({ kind: 'batch', n: values.length, ids: values.map((v) => v[c.indexOf('message_id')]) });
                    if (batchDelayMs) await new Promise((r) => setTimeout(r, batchDelayMs));
                    if (failBatches > 0) { failBatches--; const e = new Error('Deadlock found'); e.code = 'ER_LOCK_DEADLOCK'; throw e; }
                    for (const v of values) upsert(Object.fromEntries(c.map((k, i) => [k, v[i]])));
                    return [{ affectedRows: values.length }];
                }
                if (/^\s*DELETE FROM message_logs WHERE author_id/.test(sql)) {
                    let n = 0;
                    for (const [id, r] of rows) if (r.author_id === params[0] && r.event_type === null) { rows.delete(id); n++; }
                    log.push({ kind: 'purge', n });
                    return [{ affectedRows: n }];
                }
                throw new Error(`unexpected pool.query: ${sql.slice(0, 60)}`);
            },
            async execute() { throw new Error('unexpected execute'); },
        },
        async queryWithRetry(sql, params) {
            if (/^\s*INSERT INTO message_logs/.test(sql)) {
                const c = cols(sql);
                const r = Object.fromEntries(c.map((k, i) => [k, params[i]]));
                log.push({ kind: 'single', id: r.message_id, content: r.content });
                return upsert(r);
            }
            if (/^\s*SELECT/.test(sql)) {
                const ids = params.map(String);
                log.push({ kind: 'select', ids });
                return ids.map((id) => rows.get(id)).filter(Boolean).map((r) => ({ ...r }));
            }
            if (/^\s*UPDATE message_logs\s+SET event_type/.test(sql)) {
                const ids = params.slice(5).map(String);
                let n = 0;
                for (const id of ids) { const r = rows.get(id); if (r) { r.event_type = params[0]; r.deleted_by_id = params[1]; n++; } }
                log.push({ kind: 'mark', ids, n });
                return { affectedRows: n };
            }
            if (/^\s*UPDATE message_logs SET content/.test(sql)) {
                const r = rows.get(String(params[1]));
                if (r) r.content = params[0];
                log.push({ kind: 'update', id: String(params[1]) });
                return { affectedRows: r ? 1 : 0 };
            }
            throw new Error(`unexpected queryWithRetry: ${sql.slice(0, 60)}`);
        },
    };
    return db;
}

let seq = 1573551150832160000n;
function msg({ content = 'hello', author = 'webhook', bot = false, attachments = 0, id } = {}) {
    const mid = id || String(seq++);
    const att = new Map();
    for (let i = 0; i < attachments; i++) att.set(String(i), { url: `https://cdn.discordapp.com/attachments/1/2/f${i}.png?ex=1`, name: `f${i}.png` });
    return {
        id: mid, content, guild: { id: GUILD }, channel: { id: CHANNEL }, embeds: [], attachments: att,
        author: author === 'webhook' ? null : { id: author, tag: `user${author}`, bot },
        webhookId: author === 'webhook' ? '999999999999999999' : null,
    };
}
const tick = () => new Promise((r) => setImmediate(r));
async function setup(opts) {
    _resetMessageCacheForTests();
    const db = fakeDb(opts);
    _setDbForTests(db);
    await tick();
    return db;
}

test.afterEach(() => { _resetMessageCacheForTests(); _setDbForTests(); });

test('queued messages are written as ONE multi-row statement', async () => {
    const db = await setup();
    for (let i = 0; i < 3; i++) queueMessage(msg({ content: `m${i}` }));
    await tick();
    assert.equal(db.log.length, 0, 'nothing written before the flush');
    await flushMessageBuffer();
    assert.deepEqual(db.log.map((l) => [l.kind, l.n]), [['batch', 3]]);
    assert.equal(db.rows.size, 3);
    const s = takeMessageCacheStats();
    assert.equal(s.queued, 3); assert.equal(s.statements, 1); assert.equal(s.batches, 1); assert.equal(s.batch_rows, 3);
});

test(`${FLUSH_ROWS} buffered rows flush at once, without waiting for the timer`, async () => {
    const db = await setup();
    for (let i = 0; i < FLUSH_ROWS; i++) queueMessage(msg());
    await tick(); await tick();
    await flushMessageBuffer();
    assert.equal(db.log[0].kind, 'batch');
    assert.equal(db.log[0].n, FLUSH_ROWS);
    assert.equal(db.rows.size, FLUSH_ROWS);
});

test(`the timer flushes after ${FLUSH_MS} ms`, async () => {
    const db = await setup();
    queueMessage(msg());
    await new Promise((r) => setTimeout(r, FLUSH_MS + 300));
    assert.deepEqual(db.log.map((l) => l.kind), ['batch']);
});

test('the same message queued twice (several of our bots) is one row, the latest copy', async () => {
    const db = await setup();
    const m = msg({ content: 'first' });
    queueMessage(m);
    queueMessage({ ...m, content: 'second' });
    await tick();
    await flushMessageBuffer();
    assert.equal(db.log[0].n, 1);
    assert.equal(db.rows.get(m.id).content, 'second');
});

test('a lookup of a buffered message sees it (flushed first)', async () => {
    const db = await setup();
    const m = msg({ content: 'still buffered' });
    queueMessage(m);
    await tick();
    const row = await getMessageById(m.id);
    assert.equal(row?.content, 'still buffered');
    assert.deepEqual(db.log.map((l) => l.kind), ['batch', 'select']);
    const map = await getMessagesByIds([m.id, '1']);
    assert.equal(map.get(m.id)?.content, 'still buffered');
});

test('a lookup of a message that is not buffered does not flush the others', async () => {
    const db = await setup();
    queueMessage(msg());
    await tick();
    await getMessageById('1573551150832169999');
    assert.deepEqual(db.log.map((l) => l.kind), ['select']);
});

test('a delete of a buffered message marks the stored row (INSERT before UPDATE)', async () => {
    const db = await setup();
    const m = msg();
    queueMessage(m);
    await tick();
    const marked = await markMessagesDeleted([m.id], 'DELETE', { byId: '555555555555555555', source: 'audit' });
    assert.equal(marked, 1);
    assert.deepEqual(db.log.map((l) => l.kind), ['batch', 'mark']);
    assert.equal(db.rows.get(m.id).event_type, 'DELETE');
});

test('updateMessageContent on a buffered message lands after its INSERT', async () => {
    const db = await setup();
    const m = msg({ content: 'old' });
    queueMessage(m);
    await tick();
    await updateMessageContent(m.id, 'new');
    assert.deepEqual(db.log.map((l) => l.kind), ['batch', 'update']);
    assert.equal(db.rows.get(m.id).content, 'new');
});

test('an edit (saveMessage) replaces a buffered older copy: the old one is never written after it', async () => {
    const db = await setup();
    const m = msg({ content: 'v1' });
    queueMessage(m);
    await tick();
    const rowId = await saveMessage({ ...m, content: 'v2' });
    assert.ok(rowId > 0, 'saveMessage still returns the row id (message_revisions needs it)');
    await flushMessageBuffer();
    assert.equal(db.rows.get(m.id).content, 'v2');
    assert.deepEqual(db.log.map((l) => l.kind), ['single']);
});

test('an edit arriving while the batch with its first copy is being written waits for it', async () => {
    const db = await setup({ batchDelayMs: 50 });
    const m = msg({ content: 'v1' });
    queueMessage(m);
    await tick();
    const flushing = flushMessageBuffer();           // batch in flight for 50 ms
    await tick();
    const rowId = await saveMessage({ ...m, content: 'v2' });
    await flushing;
    assert.deepEqual(db.log.map((l) => l.kind), ['batch', 'single']);
    assert.equal(db.rows.get(m.id).content, 'v2');
    assert.equal(rowId, db.rows.get(m.id).id);
});

test('a failed batch is written row by row', async () => {
    const db = await setup({ failBatches: 1 });
    for (let i = 0; i < 3; i++) queueMessage(msg());
    await tick();
    await flushMessageBuffer();
    assert.deepEqual(db.log.map((l) => l.kind), ['batch', 'single', 'single', 'single']);
    assert.equal(db.rows.size, 3);
    const s = takeMessageCacheStats();
    assert.equal(s.fallbacks, 1); assert.equal(s.statements, 4); assert.equal(s.failed, 0);
});

test("a member's message with attachments skips the buffer (evidence capture needs the row id)", async () => {
    const db = await setup();
    queueMessage(msg({ author: '444444444444444444', attachments: 1 }));
    await tick(); await tick();
    assert.deepEqual(db.log.map((l) => l.kind), ['single']);
    queueMessage(msg({ author: '777777777777777777', bot: true, attachments: 1 }));   // a bot's attachments: buffered
    await tick();
    assert.equal(db.log.length, 1);
});

test('an opted-out member is never stored', async () => {
    const db = await setup({ optedOut: new Set(['444444444444444444']) });
    queueMessage(msg({ author: '444444444444444444' }));
    await tick();
    await flushMessageBuffer();
    assert.equal(db.log.length, 0);
});

test("/privacy purge drops the member's buffered messages too", async () => {
    const db = await setup();
    queueMessage(msg({ author: '444444444444444444' }));
    queueMessage(msg({ author: '888888888888888888' }));
    await tick();
    await purgeCachedMessagesForUser('444444444444444444');
    await flushMessageBuffer();
    assert.deepEqual([...db.rows.values()].map((r) => r.author_id), ['888888888888888888']);
});

test('shutdown writes what is buffered and later messages are written at once', async () => {
    const db = await setup();
    queueMessage(msg()); queueMessage(msg());
    await tick();
    const left = await shutdownMessageCache();
    assert.equal(left, 0);
    assert.deepEqual(db.log.map((l) => [l.kind, l.n]), [['batch', 2]]);
    queueMessage(msg());
    await tick(); await tick();
    assert.equal(db.log.at(-1).kind, 'single');
});

test('the counters reach the per-minute perf line as msgdb_*', async () => {
    const db = await setup();
    registerPerfSource('msgdb', takeMessageCacheStats);
    queueMessage(msg()); queueMessage(msg());
    await tick();
    await flushMessageBuffer();
    const line = takeMinute();
    assert.equal(line.msgdb_queued, 2);
    assert.equal(line.msgdb_statements, 1);
    assert.equal(db.rows.size, 2);
});
