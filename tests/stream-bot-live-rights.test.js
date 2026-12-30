import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { managesNow } from '../dashboard/services/stream-bot-view.js';
import { createIngest } from '../core/stream-bot/ingest.js';
import { createIo } from '../core/stream-bot/live.js';

/*
 * Stream bot: a server belongs to somebody only as long as they run it. The list of servers in a session is as old as the sign-in, up to a
 * week. Whoever lost a server in between could still read the names of its channels here, and kept getting its tips from Ko-fi and
 * Fourthwall on their stream.
 */

const G = '100000000000000001', OTHER = '100000000000000002', ME = '200000000000000001';
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const user = { id: ME, guilds: [{ id: G, name: 'Mine once', permissions: '32' }, { id: OTHER, name: 'No bot here', owner: true }] };

test.beforeEach(() => { globalThis.botManager = { getClientForGuild: (id) => (id === G ? { guilds: { cache: new Map([[G, { id: G, name: 'Mine once' }]]) } } : null) }; });
test.after(() => { delete globalThis.botManager; });

test('who manages a server is asked, not remembered', async () => {
    const asked = [];
    const says = (ok) => async (guild, id) => { asked.push([guild.id, id]); return { ok }; };
    assert.equal(await managesNow(user, G, { access: says(true) }), true);
    assert.equal(await managesNow(user, G, { access: says(false) }), false, 'demoted since the sign-in');
    assert.equal(await managesNow(user, G, { access: says(null) }), true, 'Discord does not answer: as on the pages of the server');
    assert.deepEqual(asked, Array(3).fill([G, ME]));
    for (const id of [OTHER, '100000000000000003', '']) assert.equal(await managesNow(user, id, { access: () => assert.fail('not asked') }), false, id);
    assert.equal(await managesNow({ id: ME }, G, { access: says(true) }), false, 'nothing on the list');
});

test('the routes that hand out or take a server ask it', () => {
    const bot = read('dashboard/routes/stream-bot.js');
    const part = (text, from, to) => { const a = text.indexOf(from); assert.ok(a > 0, from); return text.slice(a, text.indexOf(to, a)); };
    assert.match(part(bot, "router.get('/stream/bot/api/guilds/:guildId/channels'", '\n}));'), /req\.cfEditor \? [^\n]*serversOf\(req\)[^\n]* : await managesNow\(req\.user, gid\)/);
    assert.match(part(bot, "} else if (source === 'kofi' || source === 'fourthwall') {", 'ref = wantRef;'), /\|\| !await managesNow\(req\.user, wantRef\)/);
    assert.match(part(read('dashboard/routes/stream-bot-community.js'), "router.post('/stream/bot/api/community/lineup/panel'", '\n}));'), /if \(!await managesNow\(req\.user, guildId\)\) return res\.status\(403\)/);
});

test('tips of a server go to those who still run it; other tips are nobody else\'s', async () => {
    const accepted = [], status = [], asked = [];
    const owners = { 7: ME, 8: '200000000000000002' };
    const store = {
        profilesForTip: async () => [{ profileId: 7, sourceId: 71 }, { profileId: 8, sourceId: 81 }],
        getProfile: async (id) => ({ id, ownerDiscordId: owners[id], enabled: true, storeChat: false, settings: {} }),
        insertEvent: async (profileId) => { accepted.push(profileId); return accepted.length; },
        touchTipSource: async (id) => { status.push([id, 'ok']); },
        setTipSourceStatus: async (id, state, why) => { status.push([id, state, /no longer manage/.test(why)]); },
        channelsOf: async () => [], listChannels: async () => [],
    };
    const ingest = createIngest({ store, engine: { handleEvent: async () => {} }, feed: { publish() {} }, runsServer: async (owner, guild) => { asked.push([owner, guild]); return owner === ME; } });
    const kofi = { type: 'Donation', from_name: 'Robin', amount: '3.00', currency: 'USD', message: 'hi', kofi_transaction_id: 'a', message_id: 'a' };
    assert.equal(await ingest.tip('kofi', kofi, G), 1);
    assert.deepEqual([asked, accepted], [[[ME, G], [owners[8], G]], [7]]);
    assert.deepEqual(status, [[71, 'ok'], [81, 'error', true]]);
    asked.length = 0;
    const throne = { event_type: 'gift_purchased', event_id: 'b', data: { creator_username: 'somebody', gifter_username: 'Robin', item_name: 'Mug', price: 1000, currency: 'USD' } };
    assert.equal(await ingest.tip('throne', throne, 'somebody'), 2);
    assert.deepEqual(asked, [], 'a Throne page is no server');
});

test('the running bot answers it from Discord', async () => {
    const io = createIo({ store: {} });
    assert.equal(await io.runsServer(ME, OTHER), false, 'no bot in that server');
    assert.match(read('core/stream-bot/index.js'), /createIngest\(\{[^}]*runsServer: io\.runsServer \}\)/s);
});
