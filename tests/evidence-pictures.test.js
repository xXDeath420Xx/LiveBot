/* Evidence pictures are for people who run a server (dashboard/routes/evidence.js), not for everybody who has the address. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { evidencePictures, runsAServer } from '../dashboard/routes/evidence.js';
import { EVIDENCE_DIR, moveOldEvidence } from '../core/ban-evidence.js';

const bm = { clients: new Map([['a', { guilds: { cache: new Map([['1', {}]]) } }]]) };
const user = (guilds) => ({ id: '100000000000000009', guilds });

test('who may open them: the owner or a manager of a server the bot is in', () => {
    assert.equal(runsAServer(user([{ id: '1', permissions: '32' }]), bm), true);
    assert.equal(runsAServer(user([{ id: '1', permissions: 8 }]), bm), true);
    assert.equal(runsAServer(user([{ id: '1', owner: true, permissions: 0 }]), bm), true);
    for (const u of [null, {}, user([]), user([{ id: '1', permissions: '1024' }]), user([{ id: '2', owner: true, permissions: '8' }]), user([{ id: '1', permissions: 'x' }])]) assert.equal(runsAServer(u, bm), false);
});

test('signed out, no server, allowed, and a picture that does not exist; nothing is kept by caches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-')); fs.writeFileSync(path.join(dir, '1_0.png'), 'PNG');
    const app = express(); app.use((req, _r, n) => { req.user = { none: null, some: user([]), mod: user([{ id: '1', permissions: '32' }]) }[req.headers.who]; n(); });
    app.use('/evidence', evidencePictures(dir, { allowed: (u) => runsAServer(u, bm) }));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const go = async (who, f = '1_0.png') => { const r = await fetch(`http://127.0.0.1:${s.address().port}/evidence/${f}`, { headers: { who } }); return [r.status, r.headers.get('cache-control')]; };
    assert.deepEqual([await go('none'), await go('some'), await go('mod'), await go('mod', 'x.png'), await go('mod', '')], [[401, 'private, no-store'], [403, 'private, no-store'], [200, 'private, no-store'], [404, 'private, no-store'], [404, 'private, no-store']]);
    s.close(); fs.rmSync(dir, { recursive: true });
});

test('the pictures are not in the public folder, so no spelling of the path leads around the check', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
    const from = path.join(tmp, 'public', 'evidence'), to = path.join(tmp, 'data', 'ban-evidence');
    fs.mkdirSync(from, { recursive: true }); fs.writeFileSync(path.join(from, '1_0.png'), 'PNG');
    assert.deepEqual(moveOldEvidence({ from, to }), { moved: 1, failed: 0 });
    assert.deepEqual(moveOldEvidence({ from, to }), { moved: 0, failed: 0 }, 'nothing left to do');
    assert.ok(!fs.existsSync(from));

    const app = express();
    app.use('/evidence', evidencePictures(to, { allowed: () => false }));
    app.use(express.static(path.join(tmp, 'public')));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const go = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: s.address().port, path: p }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
    for (const p of ['/evidence/1_0.png', '/%65vidence/1_0.png', '//evidence/1_0.png', '/x/../evidence/1_0.png', '/EVIDENCE/1_0.png', '/evidence%2F1_0.png']) assert.ok([401, 404].includes(await go(p)), p);
    s.close(); fs.rmSync(tmp, { recursive: true });
    assert.ok(!EVIDENCE_DIR.includes(`${path.sep}public${path.sep}`));
});

test('it stands before the public folder', () => {
    const s = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/server.js'), 'utf8');
    const at = s.indexOf("app.use('/evidence', evidencePictures("); assert.ok(at > 0 && at < s.indexOf("app.use(express.static(path.join(__dirname, 'public')));") && at > s.indexOf('passport.session()'));
});
