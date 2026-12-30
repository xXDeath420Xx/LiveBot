// A dashboard page asks Discord for the server's roles and channels again, but never hangs on it: the eleventh page in a minute took a minute.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { refreshGuild, _reset, FRESH_MS } from '../dashboard/services/guild-refresh.js';

const log = { warn() {} };
const guildWith = (fetch) => { const g = { id: '100000000000000001', asked: 0, roles: { fetch: () => { g.asked++; return fetch(); } }, channels: { fetch: async () => {} } }; return g; };
beforeEach(() => _reset());

test('ten pages in a row ask Discord once, and again after the pause', async () => {
    let t = 1_000_000; const now = () => t; const g = guildWith(async () => {});
    assert.equal(await refreshGuild(g, { now, log }), 'asked');
    for (let i = 0; i < 10; i++) assert.equal(await refreshGuild(g, { now, log }), 'fresh');
    assert.equal(g.asked, 1);
    t += FRESH_MS;
    assert.equal(await refreshGuild(g, { now, log }), 'asked');
    assert.equal(g.asked, 2);
});

test('when Discord makes us wait the page is shown anyway, and nobody asks a second time meanwhile', async () => {
    let t = 0; const now = () => t; let answer; const g = guildWith(() => new Promise((resolve) => { answer = resolve; }));
    const [a, b] = await Promise.all([refreshGuild(g, { now, log, maxWaitMs: 20 }), refreshGuild(g, { now, log, maxWaitMs: 20 })]);
    assert.deepEqual([a, b, g.asked], ['late', 'late', 1]);
    t += FRESH_MS * 3;
    assert.equal(await refreshGuild(g, { now, log, maxWaitMs: 5 }), 'late', 'still the same request');
    assert.equal(g.asked, 1);
    answer(); await new Promise((r) => setTimeout(r, 5));
    assert.equal(await refreshGuild(g, { now, log, maxWaitMs: 5 }), 'fresh', 'the pause counts from the answer, or a slow answer would be asked for again at once');
    assert.equal(g.asked, 1);
    t += FRESH_MS;
    assert.equal(await refreshGuild(g, { now, log, maxWaitMs: 5 }), 'late');
    assert.equal(g.asked, 2);
});

test('a refusal is not an error page', async () => {
    const warned = []; const g = guildWith(async () => { throw new Error('Missing Access'); });
    assert.equal(await refreshGuild(g, { log: { warn: (m) => warned.push(m) } }), 'failed');
    assert.equal(warned.length, 1);
});

test('the server page uses it and has no bare refresh left', () => {
    const src = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    const at = src.indexOf("app.get('/manage/:guildId', checkAuth");
    const top = src.slice(at, at + 1800);
    assert.match(top, /await refreshGuild\(guild\)/);
    assert.doesNotMatch(top, /guild\.(roles|channels)\.fetch\(\)/);
});
