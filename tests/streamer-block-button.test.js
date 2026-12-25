/**
 * The edit-streamer dialog's Block / Unblock button (dashboard/views/partials/manage/edit-streamer-modal.ejs).
 * It used to post a form to /manage/:guildId/blacklist and /unblacklist, two routes that never existed
 * ("Cannot POST"). It now adds and removes the person's accounts on the server's Blocked streamers list
 * (core/streamer-blocklist.js) through /api/guilds/:guildId/streamer-blocklist.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { findBlock } from '../core/streamer-blocklist-logic.js';

const modal = fs.readFileSync(new URL('../dashboard/views/partials/manage/edit-streamer-modal.ejs', import.meta.url), 'utf8');
const server = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
const blockRouter = fs.readFileSync(new URL('../dashboard/routes/features/streamer-blocklist.js', import.meta.url), 'utf8');

test('every /manage/ path the dialog posts to has a route', () => {
    const paths = [...new Set([...modal.matchAll(/\/manage\/<%= guild\.id %>\/([a-z0-9-]+)/g)].map((m) => m[1]))];
    assert.ok(paths.length >= 3, `found ${paths.join(', ')}`);
    for (const p of paths) {
        assert.ok(server.includes(`app.post('/manage/:guildId/${p}'`), `no POST /manage/:guildId/${p} route`);
    }
    assert.ok(!/\/(un)?blacklist['"`]/.test(modal), 'the dead blacklist routes are gone');
});

test('Block and Unblock use the Blocked streamers API', () => {
    assert.ok(modal.includes("'/api/guilds/<%= guild.id %>/streamer-blocklist'"));
    assert.match(modal, /blockCall\('POST', blockApi,/);
    assert.match(modal, /blockCall\('DELETE', `\$\{blockApi\}\/\$\{encodeURIComponent\(id\)\}`\)/);
    assert.match(blockRouter, /router\.post\(base,/);
    assert.match(blockRouter, /router\.delete\(`\$\{base\}\/:id`/);
    // the streamer list marks blocked people and hands the dialog the entries to remove
    assert.match(server, /s\.is_blacklisted = ids\.size > 0;/);
    assert.match(server, /s\.blocked_entry_ids = \[\.\.\.ids\];/);
});

test('a subscription row is matched to its block entry the way the list marks it', () => {
    const entries = [
        { id: 7, platform: 'twitch', platform_user_id: '1001', username: 'oldname' },
        { id: 8, platform: 'kick', platform_user_id: null, username: 'someone' },
    ];
    // Twitch: matched by id, so a renamed account stays blocked
    assert.equal(findBlock(entries, { platform: 'twitch', platformUserId: '1001', username: 'newname' })?.id, 7);
    // Kick entry without an id: matched by login, any case
    assert.equal(findBlock(entries, { platform: 'kick', platformUserId: null, username: 'SomeOne' })?.id, 8);
    // same name on another platform is not blocked
    assert.equal(findBlock(entries, { platform: 'youtube', platformUserId: null, username: 'someone' }), null);
});
