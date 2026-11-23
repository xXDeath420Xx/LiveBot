import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, LIMIT_BYTES, gb } from '../jobs/storage-watch.js';

const GB = 1024 ** 3;

test('under the limit is not an alarm', () => {
    const r = assess([{ name: 'message_logs', dataBytes: 60e6, indexBytes: 45e6, approxRows: 193000 }]);
    assert.equal(r.over, false);
    assert.equal(r.tables[0].bytes, 105e6);
});

test('data plus index across all message tables is what counts', () => {
    const r = assess([
        { name: 'message_logs', dataBytes: 12 * GB, indexBytes: 6 * GB },
        { name: 'message_revisions', dataBytes: 1.5 * GB, indexBytes: 0.5 * GB },
    ]);
    assert.equal(r.totalBytes, 20 * GB);
    assert.equal(r.over, true);
    assert.equal(gb(r.totalBytes), '20.00');
});

test('the limit is 20 GB and missing tables count as nothing', () => {
    assert.equal(LIMIT_BYTES, 20 * GB);
    assert.deepEqual(assess([]), { totalBytes: 0, tables: [], over: false });
    assert.equal(assess(null).over, false);
});
