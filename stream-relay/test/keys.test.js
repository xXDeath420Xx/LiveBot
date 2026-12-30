const { test } = require('node:test');
const assert = require('node:assert');
const { validateStreamKey } = require('../src/keys');

function fakeDb(rows) {
  return { query: async () => rows };
}

test('rejects unknown key', async () => {
  const r = await validateStreamKey(fakeDb([]), 'nope');
  assert.deepStrictEqual(r, { ok: false, reason: 'not_found' });
});

test('what lies in the database for a key is not a key', async () => {
  const sealed = 'enc1:abc';
  const db = { query: async (sql, [hash, plain]) => (plain === sealed ? [{ id: 1, enabled: 1, expires_at: null, stream_key: sealed }] : []) };
  assert.deepStrictEqual(await validateStreamKey(db, sealed), { ok: false, reason: 'not_found' });
});

test('rejects disabled key', async () => {
  const r = await validateStreamKey(fakeDb([{ id: 1, enabled: 0, expires_at: null }]), 'k');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'disabled');
});

test('rejects expired key', async () => {
  const past = new Date('2000-01-01T00:00:00Z');
  const r = await validateStreamKey(
    fakeDb([{ id: 1, enabled: 1, expires_at: past }]), 'k', Date.now());
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'expired');
});

test('accepts enabled, non-expired key', async () => {
  const row = { id: 7, enabled: 1, expires_at: null };
  const r = await validateStreamKey(fakeDb([row]), 'k');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.key.id, 7);
});

test('accepts key whose expiry is in the future', async () => {
  const future = new Date(Date.now() + 3600_000);
  const r = await validateStreamKey(
    fakeDb([{ id: 2, enabled: 1, expires_at: future }]), 'k', Date.now());
  assert.strictEqual(r.ok, true);
});

test('looks keys up by their SHA-256 (sealed at rest) or by the plain value, and spots sealed destination keys', async () => {
  const { keyHash, isSealedKey } = require('../src/keys');
  let seen = null;
  const db = { query: async (sql, params) => { seen = { sql, params }; return [{ id: 9, enabled: 1, expires_at: null }]; } };
  const r = await validateStreamKey(db, 'live_abc');
  assert.strictEqual(r.ok, true);
  assert.match(seen.sql, /stream_key_hash = \? OR stream_key = \?/);
  assert.deepStrictEqual(seen.params, [keyHash('live_abc'), 'live_abc']);
  assert.strictEqual(keyHash('live_abc'), require('crypto').createHash('sha256').update('live_abc').digest('hex'));
  assert.strictEqual(isSealedKey('enc1:aa:bb:cc'), true);
  assert.strictEqual(isSealedKey('plainkey'), false);
});
