// ensureConduit() re-registers shard 0 when TWITCH_EVENTSUB_SECRET changes (secrets-rotation finding A).
// Twitch never returns the secret, so the module keeps an HMAC of it next to the conduit row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureConduit, hashEventSubSecret } from '../core/twitch-conduit.js';

const CALLBACK = 'https://example.test/webhooks/twitch/eventsub';
const env = (secret) => ({ TWITCH_EVENTSUB_CALLBACK_URL: CALLBACK, TWITCH_EVENTSUB_SECRET: secret });

function fakeDb(row) {
    const updates = [];
    return {
        updates,
        row,
        async execute(sql, params) {
            if (/^SELECT \* FROM twitch_eventsub_conduit/.test(sql)) return [row ? [{ ...row }] : []];
            if (/^UPDATE twitch_eventsub_conduit SET secret_hash/.test(sql)) {
                updates.push(params[0]);
                if (row) row.secret_hash = params[0];
                return [{ affectedRows: 1 }];
            }
            if (/^INSERT INTO twitch_eventsub_conduit/.test(sql)) return [{ affectedRows: 1 }];
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
}

function fakeHttp({ conduitId = 'c-1', shardStatus = 'enabled' } = {}) {
    const patches = [];
    return {
        patches,
        async get(url) {
            if (url.includes('/conduits/shards')) {
                return { status: 200, data: { data: [{ id: '0', status: shardStatus, transport: { method: 'webhook', callback: CALLBACK } }] } };
            }
            return { status: 200, data: { data: [{ id: conduitId, shard_count: 1 }] } };
        },
        async post() { return { status: 200, data: { data: [{ id: conduitId }] } }; },
        async patch(url, body) { patches.push(body); return { status: 202, data: {} }; },
    };
}

const getHeaders = async () => ({});

test('hash is a keyed HMAC, stable, and not the secret', () => {
    const h = hashEventSubSecret('abc123secretvalue');
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(h, hashEventSubSecret('abc123secretvalue'));
    assert.notEqual(h, hashEventSubSecret('abc123secretvaluf'));
    assert.ok(!h.includes('abc123'));
});

test('changed secret: PATCHes shard 0 with the current secret and stores the new hash', async () => {
    const db = fakeDb({ conduit_id: 'c-1', shard_count: 1, secret_hash: hashEventSubSecret('old-secret-value') });
    const http = fakeHttp();
    const id = await ensureConduit({ db, http, getHeaders, env: env('new-secret-value') });
    assert.equal(id, 'c-1');
    assert.equal(http.patches.length, 1);
    assert.equal(http.patches[0].shards[0].transport.secret, 'new-secret-value');
    assert.equal(http.patches[0].shards[0].transport.callback, CALLBACK);
    assert.deepEqual(db.updates, [hashEventSubSecret('new-secret-value')]);
});

test('same secret and healthy shard: no PATCH, no write', async () => {
    const db = fakeDb({ conduit_id: 'c-1', shard_count: 1, secret_hash: hashEventSubSecret('same-secret-value') });
    const http = fakeHttp();
    await ensureConduit({ db, http, getHeaders, env: env('same-secret-value') });
    assert.equal(http.patches.length, 0);
    assert.equal(db.updates.length, 0);
});

test('missing hash: PATCHes once, then the next boot does not', async () => {
    const db = fakeDb({ conduit_id: 'c-1', shard_count: 1, secret_hash: null });
    const http = fakeHttp();
    await ensureConduit({ db, http, getHeaders, env: env('some-secret-value') });
    assert.equal(http.patches.length, 1);
    assert.equal(db.row.secret_hash, hashEventSubSecret('some-secret-value'));
    await ensureConduit({ db, http, getHeaders, env: env('some-secret-value') });
    assert.equal(http.patches.length, 1, 'second boot must not PATCH again');
});

test('failed PATCH: throws and does not record the hash', async () => {
    const db = fakeDb({ conduit_id: 'c-1', shard_count: 1, secret_hash: null });
    const http = fakeHttp();
    http.patch = async () => ({ status: 400, data: { message: 'bad' } });
    await assert.rejects(ensureConduit({ db, http, getHeaders, env: env('x-secret-value') }), /shard patch failed/);
    assert.equal(db.updates.length, 0);
});

test('column not migrated yet: still PATCHes, never writes the column', async () => {
    const db = fakeDb({ conduit_id: 'c-1', shard_count: 1 });   // no secret_hash key at all
    const http = fakeHttp();
    await ensureConduit({ db, http, getHeaders, env: env('y-secret-value') });
    assert.equal(http.patches.length, 1);
    assert.equal(db.updates.length, 0);
});
