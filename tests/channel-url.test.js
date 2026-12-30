import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import pool from '../utils/db.js';
import statusApi from '../dashboard/routes/api.js';
import { channelUrl } from '../utils/channel-url.js';

/* A YouTube channel is known by its id or by its handle; a link built the wrong way opens "not found". */
test('each kind of YouTube name gets the address that exists', () => {
    assert.equal(channelUrl('youtube', 'UCaaaaaaaaaaaaaaaaaaaaaa'), 'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(channelUrl('youtube', 'some_name'), 'https://www.youtube.com/@some_name');
    assert.equal(channelUrl('YouTube', '@some_name'), 'https://www.youtube.com/@some_name');
    assert.equal(channelUrl('youtube', 'UCshort'), 'https://www.youtube.com/@UCshort', 'a handle may begin like an id');
    assert.equal(channelUrl('twitch', 'some_name'), 'https://twitch.tv/some_name');
    assert.equal(channelUrl('tiktok', '@some_name'), 'https://tiktok.com/@some_name');
    assert.equal(channelUrl('trovo', 'x'), null);
    assert.equal(channelUrl('twitch', null), null);
});

test('the status page links the channels that are live now', async (t) => {
    pool.query = async () => [[{ username: 'UCaaaaaaaaaaaaaaaaaaaaaa', platform: 'youtube' }, { username: 'some_name', platform: 'twitch' }, { username: 'old', platform: 'trovo' }]];
    const app = express();
    app.locals.client = { ws: { ping: 1 } };
    app.use('/api', statusApi);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const { liveStreamers } = await (await fetch(`http://127.0.0.1:${server.address().port}/api/status-data`)).json();
    assert.deepEqual(liveStreamers.map((s) => s.platforms[0].url), ['https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa', 'https://twitch.tv/some_name', '#']);
});

test('who is live, the go-live preview and the shared live channel use it too', () => {
    for (const f of ['commands/community/social-streamer-handler.js', 'core/post-previews/go-live.js', 'jobs/cross-network-scheduler.js']) {
        const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
        assert.match(src, /channelUrl\(/, f);
        assert.doesNotMatch(src, /youtube\.com\/(channel\/|@)\$\{/, f);
    }
});
