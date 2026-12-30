import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getEndedStreamVod } from '../core/stream-end-vod.js';
import { BLOCK_PLATFORMS } from '../core/streamer-blocklist-logic.js';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
test('the text about ended streams names the platforms that get a link', async () => {
    const vod = { url: 'https://example.com/v' };
    const linked = [];
    for (const p of ['twitch', 'youtube', 'kick', 'tiktok']) if (await getEndedStreamVod(p, 'x', { twitchVod: async () => vod, youtubeReplay: async () => vod, cache: new Map() })) linked.push(p);
    assert.deepEqual(linked, ['twitch', 'youtube', 'kick']);
    for (const f of ['dashboard/views/partials/manage/streaming.ejs', 'dashboard/content/guides/stream-alert-options.js']) assert.match(read(f), /the VOD on Twitch, the replay on YouTube, past streams on Kick/, f);
});

test('blocked streamers offers the platforms with alerts, and a missing channel is said in words', () => {
    const offered = [...read('dashboard/views/partials/manage/streamer-blocklist.ejs').matchAll(/<option value="(\w+)">/g)].map((m) => m[1]).filter((v) => v !== 'server');
    assert.deepEqual([...new Set(offered)], BLOCK_PLATFORMS);
    assert.doesNotMatch(read('dashboard/server.js'), /error=streamer_not_found/);
});
