// cf-web (services/web/server.js): serves only the Studio download files and /healthz, no session or Discord.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-web-test-'));
fs.writeFileSync(path.join(dir, 'latest.yml'), "version: 9.9.9\npath: CertiFried-Studio-Setup-9.9.9.exe\nreleaseDate: '2026-11-21T00:00:00.000Z'\n");
process.env.STUDIO_DOWNLOADS_DIR = dir;
process.env.LOG_DIR = path.join(dir, 'logs');

const { createWebApp } = await import('../services/web/server.js');

async function withServer(fn) {
    const server = createWebApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try { await fn(base); } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
}

test('serves the update feed and health, nothing else', async () => {
    await withServer(async (base) => {
        const h = await fetch(`${base}/healthz`);
        assert.equal(h.status, 200);
        assert.equal((await h.json()).ok, true);

        const y = await fetch(`${base}/downloads/studio/latest.yml`);
        assert.equal(y.status, 200);
        assert.match(await y.text(), /version: 9\.9\.9/);
        assert.equal(y.headers.get('set-cookie'), null);

        const head = await fetch(`${base}/downloads/studio/latest.yml`, { method: 'HEAD' });
        assert.equal(head.status, 200);

        assert.equal((await fetch(`${base}/downloads/studio/not-on-the-list.exe`)).status, 404);
        assert.equal((await fetch(`${base}/downloads/studio`)).status, 404);   // the page is the dashboard's
        assert.equal((await fetch(`${base}/`)).status, 404);
        assert.equal((await fetch(`${base}/api/health`)).status, 404);
    });
});

test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
