// Time in voice on the Server stats page and in the Analytics download comes from the recorded sessions (core/voice-time.js); both read
// a column nothing ever wrote and showed 0 in every server.
import './fixtures/test-log-dir.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { voiceMinutesByDay, voiceMinutesOfPeriods } = await import('../core/voice-time.js');
const { default: statistics } = await import('../dashboard/routes/features/statistics.js');

const G = '100000000000000001';
let asked = [];
const run = async (sql, params) => {
    asked.push([sql, params]);
    if (/now_seconds/.test(sql)) return [[{ now_seconds: '5430', before_seconds: '59' }]];   // DECIMAL sums come as text
    if (/GROUP BY DATE\(joined_at\)/.test(sql)) return [[{ day: '2026-12-28', seconds: '7170' }]];
    return /COUNT|SUM\(/.test(sql) && !/GROUP BY/.test(sql) ? [[{}]] : [[]];
};
const real = { execute: pool.execute, query: pool.query };
pool.execute = run; pool.query = run;
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

test('minutes per day and per period, for the days the page shows', async () => {
    assert.deepEqual([...await voiceMinutesByDay(G, 60)], [['2026-12-28', 120]]);
    assert.deepEqual(asked[0][1], [G, 60]);
    assert.deepEqual(await voiceMinutesOfPeriods(G, 7), { current: 91, previous: 1 });
    assert.deepEqual(asked[1][1], [7, 7, G, 15]);
});

test('the Server stats page shows them, with the period before', async () => {
    const server = http.createServer(express().use(statistics));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const out = await (await fetch(`http://127.0.0.1:${server.address().port}/manage/${G}/serverstats?period=30d`)).json();
    server.close();
    assert.deepEqual([out.currentStats.voice_minutes, out.prevStats.voice_minutes], [91, 1]);
});

test('nothing on the dashboard reads the empty column any more', () => {
    for (const file of ['dashboard/server.js', 'dashboard/routes/features/statistics.js']) {
        const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        for (const [, sql] of src.matchAll(/`(SELECT[^`]*?activity_stats[^`]*)`/g)) assert.doesNotMatch(sql, /voice_minutes/, file);
    }
});
