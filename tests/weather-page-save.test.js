import './fixtures/test-log-dir.js';
/*
 * The Weather page's Save: two handlers had the same address, and the older one answered. It emptied three settings that did nothing.
 * One is left, and it writes the switch and nothing else.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import pool from '../utils/db.js';
import weather from '../dashboard/routes/features/weather.js';

const G = '100000000000000001';
const written = [];
pool.execute = async (sql, params) => { written.push([sql.replace(/\s+/g, ' ').trim(), params]); return [{}]; };
const app = express().use(express.urlencoded({ extended: false }), weather);
const server = http.createServer(app).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
after(async () => { server.close(); await pool.end().catch(() => {}); });

test('the switch is saved, on and off, and nothing else', async () => {
    const save = async (body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/manage/${G}/weather/config`, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
        return [r.headers.get('location'), written.pop()];
    };
    const [to, [sql, params]] = await save({ enabled: 'on', checkInterval: '30' });
    assert.equal(to, `/manage/${G}?page=weather&success=updated`);
    assert.deepEqual(params, [G, 1]);
    assert.match(sql, /^INSERT INTO weather_config \(guild_id, enabled, updated_at\)/);
    assert.deepEqual((await save({}))[1][1], [G, 0], 'an empty form is the switch turned off');
});

test('no other handler has that address', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const has = (f) => (fs.readFileSync(path.join(root, f), 'utf8').match(/\.post\(\s*'\/manage\/:guildId\/weather\/config'/g) ?? []).length;
    assert.deepEqual([has('dashboard/server.js'), has('dashboard/routes/features/weather.js')], [0, 1]);
});
