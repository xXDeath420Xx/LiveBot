// BOT_ENCRYPTION_KEY rotation (secrets-rotation finding G): decrypt falls back to
// BOT_ENCRYPTION_KEY_PREVIOUS, encrypt always uses the current key, and
// scripts/reencrypt-bot-secrets.mjs counts what is under which key.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const OLD = crypto.randomBytes(32).toString('hex');
const NEW = crypto.randomBytes(32).toString('hex');
const OTHER = crypto.randomBytes(32).toString('hex');

// encryption.js's default export reads the env at import; give it a valid key first.
process.env.BOT_ENCRYPTION_KEY = NEW;
delete process.env.BOT_ENCRYPTION_KEY_PREVIOUS;
const { EncryptionService } = await import('../utils/encryption.js');
const tokenEnc = await import('../utils/token-encryption.js');
const transcripts = await import('../core/ticket-transcripts.js');
const script = await import('../scripts/reencrypt-bot-secrets.mjs');

function withEnv(cur, prev, fn) {
    const saved = [process.env.BOT_ENCRYPTION_KEY, process.env.BOT_ENCRYPTION_KEY_PREVIOUS];
    process.env.BOT_ENCRYPTION_KEY = cur;
    if (prev) process.env.BOT_ENCRYPTION_KEY_PREVIOUS = prev; else delete process.env.BOT_ENCRYPTION_KEY_PREVIOUS;
    try { return fn(); } finally {
        process.env.BOT_ENCRYPTION_KEY = saved[0];
        if (saved[1] === undefined) delete process.env.BOT_ENCRYPTION_KEY_PREVIOUS; else process.env.BOT_ENCRYPTION_KEY_PREVIOUS = saved[1];
    }
}

test('encryption.js: old-key values decrypt via the previous key; new writes use the current key', () => {
    const oldSvc = new EncryptionService({ BOT_ENCRYPTION_KEY: OLD });
    const blob = oldSvc.encrypt('custom-bot-token');
    const rotated = new EncryptionService({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: OLD });
    assert.equal(rotated.decrypt(blob), 'custom-bot-token');

    const fresh = rotated.encrypt('fresh');
    assert.equal(new EncryptionService({ BOT_ENCRYPTION_KEY: NEW }).decrypt(fresh), 'fresh', 'encrypt uses the current key');
    assert.throws(() => oldSvc.decrypt(fresh));

    assert.throws(() => new EncryptionService({ BOT_ENCRYPTION_KEY: NEW }).decrypt(blob), 'no previous key: old value fails');
    assert.throws(() => new EncryptionService({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: OTHER }).decrypt(blob));
    assert.equal(new EncryptionService({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: 'nothex' }).previousKey, null);
});

test('token-encryption.js: decrypt falls back to the previous key, encrypt uses the current key', () => {
    const old = withEnv(OLD, null, () => tokenEnc.encryptToken('kick-access-token'));
    assert.equal(withEnv(NEW, null, () => tokenEnc.decryptToken(old)), null, 'no previous key: fails (returns null)');
    assert.equal(withEnv(NEW, OLD, () => tokenEnc.decryptToken(old)), 'kick-access-token');
    const fresh = withEnv(NEW, OLD, () => tokenEnc.encryptToken('fresh'));
    assert.equal(withEnv(NEW, null, () => tokenEnc.decryptToken(fresh)), 'fresh');
    assert.equal(withEnv(OLD, null, () => tokenEnc.decryptToken(fresh)), null);
});

test('ticket-transcripts.js: decrypt falls back to the previous key', () => {
    const { blob, iv, authTag } = withEnv(OLD, null, () => transcripts.encryptTranscriptJson({ messages: [{ c: 'hi' }] }));
    assert.throws(() => withEnv(NEW, null, () => transcripts.decryptTranscriptJson(blob, iv, authTag)));
    assert.deepEqual(withEnv(NEW, OLD, () => transcripts.decryptTranscriptJson(blob, iv, authTag)), { messages: [{ c: 'hi' }] });
});

// ── script ──────────────────────────────────────────────────────────────────
const svcOld = (s) => JSON.stringify(new EncryptionService({ BOT_ENCRYPTION_KEY: OLD }).encrypt(s));
const svcNew = (s) => JSON.stringify(new EncryptionService({ BOT_ENCRYPTION_KEY: NEW }).encrypt(s));
const svcOther = (s) => JSON.stringify(new EncryptionService({ BOT_ENCRYPTION_KEY: OTHER }).encrypt(s));
const tokOld = (s) => withEnv(OLD, null, () => tokenEnc.encryptToken(s));
const tokNew = (s) => withEnv(NEW, null, () => tokenEnc.encryptToken(s));

function fakeSource(tables, transcriptRows = null) {
    return {
        async listTables() { return { tables: tables.map(({ rows, ...t }) => t), binaryHints: [] }; },
        async candidateRows(t) { return tables.find((x) => x.table === t.table).rows; },
        async transcripts() { return transcriptRows; },
    };
}

test('script dry run counts values by key, per column, without writing', async () => {
    const keys = script.keysFromEnv({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: OLD });
    const overlay = JSON.stringify({ id: 12345678901234567890n.toString(), keyEnc: svcOld('media-key'), other: 'x' });
    const tr = withEnv(OLD, null, () => transcripts.encryptTranscriptJson({ messages: [] }));
    const source = fakeSource([
        { table: 'custom_bots', columns: ['bot_token', 'client_secret'], pk: ['bot_id'], rows: [
            { bot_id: '1', bot_token: svcOld('a'), client_secret: null },
            { bot_id: '2', bot_token: svcNew('b'), client_secret: svcOld('c') },
            { bot_id: '3', bot_token: svcOther('d'), client_secret: 'not encrypted' },
        ] },
        { table: 'kick_connections', columns: ['access_token'], pk: ['id'], rows: [
            { id: 1, access_token: tokOld('k1') }, { id: 2, access_token: tokNew('k2') },
        ] },
        { table: 'stream_bot_overlays', columns: ['settings'], pk: ['id'], rows: [{ id: 9, settings: overlay }] },
    ], [{ id: 1, encrypted_blob: tr.blob, iv: tr.iv, auth_tag: tr.authTag }]);

    const r = await script.dryRun(source, keys);
    assert.deepEqual(r.columns['custom_bots.bot_token'], { values: 3, current: 1, previous: 1, undecryptable: 1 });
    assert.deepEqual(r.columns['custom_bots.client_secret'], { values: 1, current: 0, previous: 1, undecryptable: 0 });
    assert.deepEqual(r.columns['kick_connections.access_token'], { values: 2, current: 1, previous: 1, undecryptable: 0 });
    assert.deepEqual(r.columns['stream_bot_overlays.settings'], { values: 1, current: 0, previous: 1, undecryptable: 0 }, 'JSON-escaped nested value found');
    assert.deepEqual(r.columns['ticket_transcripts.encrypted_blob'], { values: 1, current: 0, previous: 1, undecryptable: 0 });
    assert.deepEqual(r.totals, { values: 8, current: 2, previous: 5, undecryptable: 1 });
    const text = script.formatReport(r);
    assert.ok(!text.includes('media-key') && !text.includes(NEW) && !text.includes(OLD), 'report has no plaintext or keys');
});

test('script rewrite: previous-key values move to the current key in place, rest of the text untouched', () => {
    const keys = script.keysFromEnv({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: OLD });
    const doc = JSON.stringify({ big: '12345678901234567890', keyEnc: svcOld('media-key'), tok: tokOld('t1'), keep: svcNew('n') });
    const out = script.processText(doc, keys, { rewrite: true });
    assert.equal(out.counts.previous, 2);
    const parsed = JSON.parse(out.text);
    assert.equal(parsed.big, '12345678901234567890');
    assert.equal(JSON.parse(doc).keep, parsed.keep, 'current-key value left as is');
    assert.equal(new EncryptionService({ BOT_ENCRYPTION_KEY: NEW }).decrypt(JSON.parse(parsed.keyEnc)), 'media-key');
    assert.equal(withEnv(NEW, null, () => tokenEnc.decryptToken(parsed.tok)), 't1');
    const again = script.processText(out.text, script.keysFromEnv({ BOT_ENCRYPTION_KEY: NEW }));
    assert.deepEqual(again.counts, { values: 3, current: 3, previous: 0, undecryptable: 0 });
});

test('script: bad keys refused; args parsed', () => {
    assert.throws(() => script.keysFromEnv({ BOT_ENCRYPTION_KEY: 'short' }));
    assert.throws(() => script.keysFromEnv({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: 'short' }));
    assert.equal(script.keysFromEnv({ BOT_ENCRYPTION_KEY: NEW, BOT_ENCRYPTION_KEY_PREVIOUS: NEW }).previous, null);
    assert.deepEqual(script.parseArgs([]).apply, false);
    const o = script.parseArgs(['--apply', '--tables', 'a,b', '--backup-dir', '/tmp/x']);
    assert.equal(o.apply, true); assert.deepEqual([...o.only], ['a', 'b']); assert.equal(o.backupDir, '/tmp/x');
    assert.throws(() => script.parseArgs(['--nope']));
});
