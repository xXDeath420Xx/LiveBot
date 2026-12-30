import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { handleList, streamerListPages } from '../commands/community/social-streamer-handler.js';

/* /socials streamer list with more streamers than Discord takes in one field (it answered with an error). */
const some = (n, platform, more = {}) => Array.from({ length: n }, (_, i) => ({ platform, username: `streamer_number_${i}`, discord_user_id: i % 2 ? '100000000000000001' : null, is_live: 0, paused: 0, ...more }));

test('every name is on exactly one page, and every page fits', () => {
    const pages = streamerListPages([...some(155, 'twitch'), ...some(3, 'kick'), ...some(40, 'youtube')]);
    for (const p of pages) assert.ok(p.length < 3500, String(p.length));
    const text = pages.join('\n');
    assert.equal(text.match(/streamer/g).length, 198);
    assert.equal(pages.filter((p) => p.startsWith('**Twitch (155)')).length, 6);
    assert.match(pages[5], /^\*\*Twitch \(155\), continued\*\*[\s\S]+\*\*Kick \(3\)\*\*/, 'a small platform shares a page');
    assert.match(streamerListPages(some(1, 'twitch', { username: '_a_*b*', paused: 1, is_live: 1 }))[0], /\\_a\\_\\\*b\\\* · paused$/);
});

test('the command answers with pages to turn, and with none when one is enough', async () => {
    const run = async (rows) => {
        const real = pool.getConnection;
        const seen = [];
        let collect;
        pool.getConnection = async () => ({ query: async () => [rows], release() {} });
        const reply = { createMessageComponentCollector: () => ({ on: (what, fn) => { if (what === 'collect') collect = fn; } }) };
        const interaction = { guild: { id: '1' }, guildId: '1', user: { id: '2' }, options: { getString: () => null }, deferReply: async () => {}, editReply: async (m) => { seen.push(m); return reply; } };
        try { await handleList(interaction); } finally { pool.getConnection = real; }
        return { seen, press: (customId) => collect({ customId, update: async (m) => seen.push(m) }) };
    };
    const many = await run(some(100, 'twitch'));
    const label = (m) => m.components[0].components[1].data.label;
    assert.equal(label(many.seen[0]), '1 / 4');
    assert.match(many.seen[0].embeds[0].data.description, /Tracking \*\*100\*\* streamers/);
    await many.press('streamer_list_next');
    await many.press('streamer_list_next');
    await many.press('streamer_list_prev');
    assert.equal(label(many.seen.at(-1)), '2 / 4');
    const few = await run(some(4, 'twitch'));
    assert.deepEqual(few.seen[0].components, []);
});
