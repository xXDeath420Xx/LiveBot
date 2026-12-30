import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
process.env.VAULT_STORAGE_DIR = dir;
const { default: pool } = await import('../utils/db.js');
const { default: vaultRoutes } = await import('../dashboard/routes/vault.js');

/*
 * A share link of the Vault that allows a number of downloads. A request for a part of the file was not counted, so whoever had the link
 * could fetch the whole file as often as they liked by asking for "the rest of it". And a download that broke off on the last allowed try
 * could not be continued. Going on with a download is free for the browser that was counted for it, and for nobody else.
 */

const TOKEN = 'made-up-token-of-a-share-link', HASH = crypto.createHash('sha256').update(TOKEN).digest('hex');
const FILE = 'ab'.repeat(16), CONTENT = 'the whole content of the file';
fs.writeFileSync(path.join(dir, `${FILE}.bin`), CONTENT);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function site(t, { max = 1 } = {}, run) {
    const link = { token_hash: HASH, file_id: FILE, label: null, password_hash: null, expires_at: new Date(Date.now() + 864e5), max_downloads: max, download_count: 0, revoked_at: null };
    t.mock.method(pool, 'execute', async (sql) => {
        if (/FROM vault_share_links/.test(sql)) return [[link]];
        if (/UPDATE vault_share_links/.test(sql)) { const ok = link.max_downloads === null || link.download_count < link.max_downloads; if (ok) link.download_count++; return [{ affectedRows: ok ? 1 : 0 }]; }
        if (/FROM vault_files/.test(sql)) return [[{ file_id: FILE, original_name: 'notes.txt', size_bytes: CONTENT.length, expires_at: null, delete_on_download: 0 }]];
        return [{ affectedRows: 1 }];
    });
    const sessions = {};
    const app = express();
    app.use((req, res, next) => { req.session = (sessions[req.get('x-browser') || crypto.randomUUID()] ??= {}); res.render = (view, { state }) => res.send(`page: ${state}`); next(); }, vaultRoutes);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((ok) => srv.once('listening', ok));
    const get = async (browser, range = null, method = 'GET') => {
        const r = await fetch(`http://127.0.0.1:${srv.address().port}/vault/s/${TOKEN}/download`, { method, headers: { ...(browser ? { 'x-browser': browser } : {}), ...(range ? { Range: range } : {}) } });
        return [r.status, await r.text()];
    };
    try { await run(get, link); } finally { srv.close(); srv.closeAllConnections?.(); }
}

test('asking for a part does not get around the limit', async (t) => {
    await site(t, { max: 1 }, async (get, link) => {
        assert.deepEqual(await get(null, 'bytes=0-9999'), [206, CONTENT]);
        assert.equal(link.download_count, 1, 'counted like any other');
        for (const range of ['bytes=1-', 'bytes=0-9999', 'bytes=-9999', null]) assert.deepEqual(await get(null, range), [410, 'page: exhausted'], range);
        assert.equal(link.download_count, 1);
    });
});

test('a download that broke off goes on in the same browser, also when it was the last one', async (t) => {
    await site(t, { max: 1 }, async (get, link) => {
        assert.deepEqual(await get('robin'), [200, CONTENT]);
        assert.deepEqual(await get('robin', 'bytes=10-'), [206, CONTENT.slice(10)]);
        assert.deepEqual(await get('robin', 'bytes=20-'), [206, CONTENT.slice(20)]);
        assert.equal(link.download_count, 1);
        assert.deepEqual(await get('robin'), [410, 'page: exhausted'], 'all of it once more is another download');
        assert.deepEqual(await get('wren', 'bytes=10-'), [410, 'page: exhausted'], 'somebody else was never counted');
    });
});

test('asking about the file is no download, and a link without a limit stays open', async (t) => {
    await site(t, { max: 1 }, async (get, link) => {
        assert.deepEqual(await get('robin', null, 'HEAD'), [200, '']);
        assert.equal(link.download_count, 0);
    });
    await site(t, { max: null }, async (get, link) => {
        for (const range of [null, 'bytes=5-', null]) assert.ok((await get(null, range))[0] < 300);
        assert.equal(link.download_count, 3);
    });
});
