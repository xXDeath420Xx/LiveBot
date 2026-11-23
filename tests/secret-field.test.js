/*
 * Secrets sealed at rest (privacy 2026-11-22): utils/secret-field.js round trips, plaintext pass-through for rows not
 * migrated yet, a wrong key refusing to open, lookup hashes, the dashboard session's Discord token, stream keys shown
 * only as their last 4. DB-free: a test key, never the real one.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!process.env.BOT_ENCRYPTION_KEY) process.env.BOT_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const { EncryptionService } = await import('../utils/encryption.js');
const sf = await import('../utils/secret-field.js');
const { toStoredUser, fromStoredUser, SEALED_TOKEN_FIELD } = await import('../dashboard/config/session-user.js');
const { maskKey, openKeyRow } = await import('../dashboard/services/stream-store.js');

const keyA = crypto.randomBytes(32).toString('hex');
const keyB = crypto.randomBytes(32).toString('hex');
sf._setCipherForTests(new EncryptionService({ BOT_ENCRYPTION_KEY: keyA }));
test.after(() => sf._setCipherForTests(null));

const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/' + 'x'.repeat(68);

test('seal → open round trip; sealed values differ each time and never contain the secret', async () => {
    const a = await sf.sealSecret(WEBHOOK);
    const b = await sf.sealSecret(WEBHOOK);
    assert.ok(sf.isSealed(a) && a.startsWith('enc1:'));
    assert.notEqual(a, b, 'random IV');
    assert.ok(!a.includes('discord.com') && !a.includes('xxxx'));
    assert.equal(await sf.openSecret(a), WEBHOOK);
    assert.equal(await sf.openSecret(b), WEBHOOK);
    assert.ok(a.length < 2048, 'fits channel_settings.webhook_url');
});

test('plaintext and empty values pass through; sealing twice is a no-op', async () => {
    assert.equal(await sf.openSecret('plain-old-row'), 'plain-old-row');
    assert.equal(await sf.openSecret(null), null);
    assert.equal(await sf.sealSecret(''), '');
    assert.equal(await sf.sealSecret(null), null);
    const s = await sf.sealSecret('k');
    assert.equal(await sf.sealSecret(s), s);
});

test('a value sealed with another key does not open (no silent empty secret)', async () => {
    const s = await sf.sealSecret('stream-key-123');
    sf._setCipherForTests(new EncryptionService({ BOT_ENCRYPTION_KEY: keyB }));
    try { await assert.rejects(sf.openSecret(s)); } finally { sf._setCipherForTests(new EncryptionService({ BOT_ENCRYPTION_KEY: keyA })); }
    await assert.rejects(sf.openSecret('enc1:broken'));
});

test('lookup hashes are SHA-256 hex, the same as SQL SHA2(x, 256)', () => {
    assert.equal(sf.lookupHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('dashboard session: the Discord access token is sealed when stored and opened for the request', async () => {
    const user = { id: '1', username: 'u', guilds: [{ id: 'g' }], accessToken: 'discord-oauth-token' };
    const stored = await toStoredUser(user);
    assert.equal(stored.accessToken, undefined);
    assert.ok(sf.isSealed(stored[SEALED_TOKEN_FIELD]));
    assert.ok(!JSON.stringify(stored).includes('discord-oauth-token'));
    const back = await fromStoredUser(stored);
    assert.equal(back.accessToken, 'discord-oauth-token');
    assert.deepEqual(back.guilds, [{ id: 'g' }]);
    assert.equal(back[SEALED_TOKEN_FIELD], undefined);
    // A session written before the change still works.
    assert.equal((await fromStoredUser({ id: '1', accessToken: 'old' })).accessToken, 'old');
});

test('stream keys: the row is opened for the owner; destination keys reach the page as the last 4 only', async () => {
    const row = await openKeyRow({ id: 3, stream_key: await sf.sealSecret('live_3_abcdef'), stream_key_hash: sf.lookupHash('live_3_abcdef') });
    assert.equal(row.stream_key, 'live_3_abcdef');
    assert.equal(maskKey('live_123_secretkey9'), '••••key9');
    assert.equal(maskKey(''), '');
});
