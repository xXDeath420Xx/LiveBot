/*
 * fortnite.com blocks this server with a Cloudflare challenge (403), so the fortnite-news patch watcher falls back to
 * Google News RSS for site:fortnite.com/news. Ids come from the article title in both paths (no double posts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fortniteNewsId, fortniteNewsTitle, fortniteFallbackItems, FORTNITE_NEWS_RSS, fallbackExecutables } from '../core/game-patch-watcher-manager.js';

test('title ids match between fortnite.com og:title and Google News titles', () => {
    assert.equal(fortniteNewsTitle('Kasane Teto Headlines the Next Fortnite Music Pass - Fortnite'), 'Kasane Teto Headlines the Next Fortnite Music Pass');
    assert.equal(fortniteNewsId('Kasane Teto Headlines the Next Fortnite Music Pass - Fortnite'), fortniteNewsId('Kasane Teto Headlines the Next Fortnite Music Pass'));
    assert.equal(fortniteNewsId('More V-Bucks and Faster Leveling Coming to the New Fortnite Crew'), 'fortnite:more-v-bucks-and-faster-leveling-coming-to-the-new-fortnite-crew');
    assert.match(FORTNITE_NEWS_RSS, /^https:\/\/news\.google\.com\/rss\/search\?q=site:fortnite\.com\/news/);
});

test('fallback items: newest first, capped, the 2FA help page left out', () => {
    const rss = [
        { title: 'Old Story - Fortnite', url: 'https://news.google.com/a', posted_at: 'Sun, 01 Nov 2026 07:00:00 GMT' },
        { title: '2FA - Fortnite', url: 'https://news.google.com/b', posted_at: 'Mon, 23 Nov 2026 07:00:00 GMT' },
        { title: 'New Story - Fortnite', url: 'https://news.google.com/c', posted_at: 'Wed, 11 Nov 2026 08:00:00 GMT' },
        { title: 'No link - Fortnite', url: null, posted_at: 'Wed, 11 Nov 2026 08:00:00 GMT' },
    ];
    const out = fortniteFallbackItems(rss, 6);
    assert.deepEqual(out.map((i) => i.title), ['New Story', 'Old Story']);
    assert.equal(out[0].id, 'fortnite:new-story');
    assert.equal(fortniteFallbackItems(rss, 1).length, 1);
});

test('browser path still re-roots the missing Playwright executable', () => {
    assert.equal(fallbackExecutables("Executable doesn't exist at /x/ms-playwright/a/b", ['/y/ms-playwright'])[0], '/y/ms-playwright/a/b');
});
