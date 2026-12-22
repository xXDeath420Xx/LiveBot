import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('the voice effect log reads the bot from the guild, not the effect', () => {
    const src = read('events/voiceChannelEffectSend.js');
    assert.doesNotMatch(src, /voiceEffect\.client/);
    assert.match(src, /guild\.client\?\.isDefaultBot/);
});

test('a feed that refuses the browser User-Agent is asked again as a feed reader', async () => {
    const { fetchFeed, READER_UA } = await import('../core/game-patch-watcher-manager.js');
    const seen = [];
    const fake = async (url, { headers }) => { seen.push(headers['User-Agent']); return { status: headers['User-Agent'] === READER_UA ? 200 : 403, ok: headers['User-Agent'] === READER_UA }; };
    const res = await fetchFeed('https://example.test/feed', { fetchImpl: fake });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 2);
    assert.equal(seen[1], READER_UA);
    const once = [];
    await fetchFeed('https://example.test/feed', { fetchImpl: async (u, { headers }) => { once.push(headers['User-Agent']); return { status: 200, ok: true }; } });
    assert.equal(once.length, 1, 'a feed that answers is fetched once');
});

test('a failing watcher waits longer each time, up to a day', async () => {
    const { backoffMinutes } = await import('../core/game-patch-watcher-manager.js');
    assert.equal(backoffMinutes(60, 0), 60);
    assert.equal(backoffMinutes(60, 1), 120);
    assert.equal(backoffMinutes(60, 4), 960);
    assert.equal(backoffMinutes(60, 9), 1440);
    assert.equal(backoffMinutes(15, 5), 480);
    assert.equal(backoffMinutes(2880, 3), 2880, 'an interval already over a day is kept');
});

test('the IGN preset uses the address its old feed redirects to', async () => {
    const src = read('core/game-news-presets.js');
    assert.doesNotMatch(src, /feeds\.ign\.com\/ign\/games-all'/);
    assert.match(src, /www\.ign\.com\/rss\/articles\/feed\?tags=games/);
});

test('AI DJ genres, artists and songs are saved as JSON arrays and shown as comma lists', async () => {
    const { listToJson, listForPage, forPage } = await import('../dashboard/routes/api/features/feature-config.js');
    assert.equal(listToJson('rock, pop ,, metal'), '["rock","pop","metal"]');
    assert.equal(listToJson(''), '[]');
    assert.equal(listToJson(null), '[]');
    assert.equal(listToJson('rock, rock'), '["rock"]');
    assert.equal(listForPage('["rock","pop"]'), 'rock, pop');
    assert.equal(listForPage('rock, pop'), 'rock, pop', 'older plain text still shows');
    const shown = forPage('ai-dj', { genres: '["lofi","jazz"]', artists: '[]', songs: null, mood: 'chill' });
    assert.equal(shown.genres, 'lofi, jazz');
    assert.equal(shown.artists, '');
    assert.equal(shown.mood, 'chill');
    const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
    for (const k of ['genres', 'artists', 'songs']) assert.equal(FEATURE_SPECS['ai-dj'].fields.find((f) => f.key === k).list, true, k);
    for (const v of [listToJson('a, b'), listToJson('')]) assert.ok(Array.isArray(JSON.parse(v)), 'valid JSON for the CHECK (json_valid) column');
});

test('the uptime tracker does not count the uncaught errors index.js ignores as crashes', () => {
    const src = read('utils/uptime-tracker.js');
    assert.match(src, /if \(isOrphanedHandshakeTimeout\(error\)\) return;/);
});
