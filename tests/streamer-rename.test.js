import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameSubscriptionAccount } from '../utils/platforms/resolve-identity.js';

/*
 * Streamers page: change a streamer's username after they renamed on the platform (2026-12-11, Crispy's TikTok
 * laurencrispy → crispy18live). The shared streamers row is renamed only when the new name is the same platform account
 * (same user id); anything else is refused so one server cannot repoint another's alerts. Fake pool and resolver: nothing
 * reaches the database or a platform.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const GUILD = '1218757190559596585';
function fakePool({ row = { streamer_id: 7862, platform: 'tiktok', username: 'laurencrispy', platform_user_id: '6814232146389025798' }, taken = null } = {}) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
            if (/FROM subscriptions s JOIN streamers/.test(sql)) return [[params[0] === 55 && params[1] === GUILD ? row : undefined].filter(Boolean)];
            if (/SELECT streamer_id FROM streamers/.test(sql)) return [[taken].filter(Boolean)];
            if (/^\s*UPDATE streamers/.test(sql)) return [{ affectedRows: 1 }];
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
}
const resolver = (map) => async (platform, name) => map[`${platform}:${name.toLowerCase()}`] || null;
const CRISPY = { 'tiktok:crispy18live': { platformUserId: '6814232146389025798', canonicalUsername: 'crispy18live', profileImageUrl: 'https://p.example/a.jpg' } };

test('the same account under a new name: the shared row is renamed (guarded by its id) and the server is told', async () => {
    const pool = fakePool();
    const r = await renameSubscriptionAccount(pool, { guildId: GUILD, subscriptionId: 55, username: ' @crispy18live ', resolve: resolver(CRISPY) });
    assert.deepEqual(r, { ok: true, platform: 'tiktok', from: 'laurencrispy', to: 'crispy18live' });
    const upd = pool.calls.find((c) => /^\s*UPDATE streamers/.test(c.sql));
    assert.ok(upd, 'renamed');
    assert.deepEqual(upd.params, ['crispy18live', 'https://p.example/a.jpg', 'crispy18live', 7862, '6814232146389025798']);
    assert.match(upd.sql, /WHERE streamer_id = \? AND platform_user_id = \?/);
});

test('refused: a different account, no such account, another server\'s announcement, a bad name, a name already used', async () => {
    const other = { 'tiktok:someoneelse': { platformUserId: '999', canonicalUsername: 'someoneelse' } };
    const cases = [
        [{ username: 'someoneelse', resolve: resolver(other) }, 409, 'different_account', /different TikTok account/],
        [{ username: 'nobodyhere', resolve: resolver({}) }, 404, 'no_account', /no TikTok account called nobodyhere/],
        [{ username: 'crispy18live', resolve: resolver(CRISPY), guildId: '900000000000000001' }, 404, 'not_found', /not in this server/],
        [{ username: 'bad name!', resolve: resolver(CRISPY) }, 400, 'bad_name', /letters, numbers/],
        [{ username: '', resolve: resolver(CRISPY) }, 400, 'bad_name', /new username/],
    ];
    for (const [args, status, code, re] of cases) {
        const pool = fakePool();
        const r = await renameSubscriptionAccount(pool, { guildId: GUILD, subscriptionId: 55, ...args });
        assert.equal(r.ok, false, code);
        assert.equal(r.status, status, code);
        assert.equal(r.code, code);
        assert.match(r.error, re);
        assert.ok(!pool.calls.some((c) => /^\s*UPDATE/.test(c.sql)), `${code}: nothing written`);
    }
    const taken = fakePool({ taken: { streamer_id: 9000 } });
    const t = await renameSubscriptionAccount(taken, { guildId: GUILD, subscriptionId: 55, username: 'crispy18live', resolve: resolver(CRISPY) });
    assert.equal(t.code, 'name_taken');
    assert.ok(!taken.calls.some((c) => /^\s*UPDATE/.test(c.sql)));
});

test('no stable id to compare (YouTube, a temp_ placeholder) is never treated as the same account; the same name is a no-op', async () => {
    const yt = fakePool({ row: { streamer_id: 1, platform: 'youtube', username: 'UCabc', platform_user_id: 'UCabc' } });
    const ytName = { 'youtube:ucxyz': { platformUserId: 'UCxyz', canonicalUsername: 'UCxyz' } };
    assert.equal((await renameSubscriptionAccount(yt, { guildId: GUILD, subscriptionId: 55, username: 'UCxyz', resolve: resolver(ytName) })).code, 'different_account');
    const temp = fakePool({ row: { streamer_id: 2, platform: 'tiktok', username: 'old', platform_user_id: 'temp_old' } });
    assert.equal((await renameSubscriptionAccount(temp, { guildId: GUILD, subscriptionId: 55, username: 'crispy18live', resolve: resolver(CRISPY) })).code, 'different_account');
    const same = fakePool();
    const r = await renameSubscriptionAccount(same, { guildId: GUILD, subscriptionId: 55, username: 'LaurenCrispy', resolve: async () => { throw new Error('not called'); } });
    assert.deepEqual(r, { ok: true, unchanged: true, platform: 'tiktok', from: 'laurencrispy', to: 'laurencrispy' });
});

test('wired: the API route, and the edit dialog\'s Change button, form and request', () => {
    const route = read('dashboard/routes/api/features/streaming.js');
    assert.match(route, /router\.post\('\/subscriptions\/:subscriptionId\/username'/);
    assert.match(route, /renameSubscriptionAccount\(pool, \{ guildId, subscriptionId: Number\(subscriptionId\), username: req\.body\?\.username \}\)/);
    const ui = read('dashboard/views/partials/manage/edit-streamer-modal.ejs');
    for (const s of ["closest('[data-esm-rename]')", 'dataset.esmRename = String(subId)', 'sub-rename-row-${subId}',
        '/streaming/subscriptions/${encodeURIComponent(id)}/username', "ev.key === 'Enter'"]) {
        assert.ok(ui.includes(s), s);
    }
    assert.ok(!/innerHTML/.test(ui.slice(ui.indexOf('// Change a username'), ui.indexOf("const del = e.target.closest('[data-esm-remove]')"))), 'no innerHTML in the rename code');
});

test('the TikTok identity keeps the profile\'s own name and picture (uniqueId / avatarUrl)', () => {
    const src = read('utils/platforms/resolve-identity.js');
    assert.match(src, /canonicalUsername: u\.uniqueId \|\| u\.unique_id/);
    assert.match(src, /profileImageUrl: u\.avatarUrl \|\| u\.avatar_url/);
});
