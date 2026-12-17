// H-874: custom-bot workers must know the live emoji-hunt spots, or eggs in their guilds can never be claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manager = readFileSync(new URL('../core/emoji-hunt-manager.js', import.meta.url), 'utf8');
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('startWorker starts the emoji hunt index refresher', () => {
    const worker = index.slice(index.indexOf('async function startWorker('));
    const end = worker.indexOf('\nasync function ', 10);
    const body = end > 0 ? worker.slice(0, end) : worker;
    assert.match(body, /emoji-hunt-manager\.js'\)\.then\(\(m\) => m\.startIndexRefresher\(\)\)/);
});

test('the refresher rebuilds from the DB on a short timer and only once per process', () => {
    const fn = manager.slice(manager.indexOf('export function startIndexRefresher('));
    assert.match(fn, /if \(indexTimer\) return;/);
    assert.match(fn, /rebuildIndex\(\)/);
    assert.match(fn, /setInterval\(run, everyMs\)/);
    const ms = Number(manager.match(/export const INDEX_REFRESH_MS = ([\d_]+);/)[1].replace(/_/g, ''));
    assert.ok(ms > 0 && ms <= 15_000, `refresh every ${ms} ms`);
});

test('rebuildIndex drops spots of hunts that are no longer active', () => {
    const fn = manager.slice(manager.indexOf('export async function rebuildIndex('), manager.indexOf('let indexTimer'));
    assert.match(fn, /for \(const \[msg, gid\] of liveSpots\) if \(!activeGuilds\.has\(gid\)\) liveSpots\.delete\(msg\);/);
});
