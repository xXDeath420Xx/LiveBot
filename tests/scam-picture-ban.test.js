import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import { pictureBanOn } from '../core/message-threat-logic.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { up } from '../migrations/571_scam_picture_ban.js';

/*
 * Whoever posts known scam pictures in three channels within two hours is banned, whatever the Phishing links page does with links.
 * That has a switch on the page since 29 December 2026, on as before (the ban itself: tests/protection-alerts.test.js).
 */
const G = '100000000000000961';
let writes = [];
let column = true;   // whether migration 571 has run
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT/i.test(q)) return [[]];
    if (/scam_picture_ban/.test(q) && !column) throw Object.assign(new Error("Unknown column 'scam_picture_ban' in 'SET'"), { code: 'ER_BAD_FIELD_ERROR' });
    writes.push([q, params]);
    return [{ affectedRows: 1 }];
};
const app = express();
app.use(express.json());
app.use('/:guildId/phishing', (await import('../dashboard/routes/api/features/phishing.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { writes = []; column = true; });

const save = async (body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/${G}/phishing`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, action: 'delete', ...body }) });
    return [r.status, await r.json()];
};
const switched = () => writes.filter(([q]) => /scam_picture_ban/.test(q)).map(([, params]) => params);

const viewsDir = path.join(import.meta.dirname, '../dashboard/views');
const engine = createViewEngine({ viewsDir, cache: false });
/** The page for this saved row, in a DOM, with its script running; `sent` are the bodies it saves. */
function page(phishingConfig) {
    const html = engine.renderFile(path.join(viewsDir, 'partials/manage/phishing.ejs'), { guild: { id: G }, channels: [], phishingConfig });
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    Object.defineProperty(document.querySelector('[name="exempt_channels"]'), 'selectedOptions', { value: [] });
    const sent = [];
    const context = vm.createContext({ window, document, Event: window.Event, showToast: () => {}, fetch: async (_url, o) => { sent.push(JSON.parse(o.body)); return { ok: true, json: async () => ({ success: true }) }; } });
    for (const s of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(s[1], context);
    const box = document.getElementById('cfk-phish-picture-ban');
    return { box, sent, submit: async () => { document.getElementById('phishing-config-form').dispatchEvent(new window.Event('submit', { cancelable: true })); await new Promise((r) => setTimeout(r, 5)); } };
}

test('on until a server switches it off, also before the database knows the switch', () => {
    for (const row of [null, {}, { enabled: 1 }, { scam_picture_ban: null }, { scam_picture_ban: 1 }]) assert.equal(pictureBanOn(row), true, JSON.stringify(row));
    assert.equal(pictureBanOn({ scam_picture_ban: 0 }), false);
    for (const row of [null, {}, { enabled: 1, action: 'delete' }, { enabled: 1, scam_picture_ban: 1 }]) assert.ok(page(row).box.hasAttribute('checked'), JSON.stringify(row));
    assert.ok(!page({ enabled: 1, scam_picture_ban: 0 }).box.hasAttribute('checked'));
});

test('the switch on the page is what is saved', async () => {
    const p = page({ enabled: 1, action: 'delete' });
    p.box.checked = false;
    await p.submit();
    assert.equal(p.sent[0].scam_picture_ban, false);
    assert.deepEqual(await save(p.sent[0]), [200, { success: true }]);
    assert.deepEqual(switched(), [[0, G]]);
    await save({ scam_picture_ban: true });
    assert.deepEqual(switched().at(-1), [1, G]);
});

test('a page from before the switch leaves it alone', async () => {
    assert.equal((await save({}))[0], 200);
    assert.deepEqual([writes.length, switched()], [1, []]);
});

test('before the migration everything else is saved, and nobody is told that the ban is off when it is not', async () => {
    column = false;
    assert.deepEqual(await save({ scam_picture_ban: true }), [200, { success: true }]);
    const [status, body] = await save({ scam_picture_ban: false });
    assert.deepEqual([status, writes.length], [503, 2]);
    assert.match(body.error, /^Saved, except the ban for scam pictures/);
});

test('the migration adds the column once', async () => {
    let has = false;
    const ran = [];
    const db = { query: async (q) => { if (/information_schema/.test(q)) return [has ? [{ 1: 1 }] : []]; ran.push(q); has = true; return [{}]; } };
    await up(db);
    await up(db);
    assert.equal(ran.length, 1);
    assert.match(ran[0], /ADD COLUMN scam_picture_ban TINYINT\(1\) NOT NULL DEFAULT 1/);
});
