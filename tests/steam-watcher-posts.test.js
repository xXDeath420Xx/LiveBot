import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Steam watcher posts (core/steam-watcher-manager.js). The text of a news item was posted as it is, so an "@everyone"
 * written by a game studio pinged the whole server. Only the roles and members chosen for the watcher are pinged.
 * No Steam, Discord or database: the channel and the Steam service are stand-ins.
 */
const { default: SteamWatcherManager } = await import('../core/steam-watcher-manager.js');

const ROLE = '300000000000000001';
const MEMBER = '200000000000000001';
function manager() {
    const m = new SteamWatcherManager({});
    m.sent = [];
    m.getChannel = async () => ({ send: async (p) => { m.sent.push(p); return p; } });
    m.steamAPI = { getPlayerNames: async () => new Map() };
    return m;
}
const watcher = (over = {}) => ({ id: 1, guild_id: '100000000000000001', steam_id: '10', steam_name: 'A game @everyone', watcher_type: 'app_news', ...over });

test('an @everyone in the news text, a game name or a workshop item pings nobody', async () => {
    const m = manager();
    await m.sendNewsNotification(watcher(), { title: 'Patch @here', contents: '@everyone read this <@&300000000000000009>', url: 'https://example.com/a b' });
    await m.sendPriceNotification(watcher(), { final: 499, initial: 999, discount_percent: 50, currency: 'USD', formatted: '$4.99' }, { final: 999 });
    await m.sendFreePromotionNotification(watcher(), { name: '@everyone', type: 'free_weekend', app_id: 10 });
    const item = { publishedfileid: '5', title: '@everyone', creator: null, time_created: 1, time_updated: 1, tags: [] };
    assert.equal(await m.sendWorkshopNotification(watcher(), { send: async (p) => { m.sent.push(p); } }, [{ item }], [], []), true);
    assert.equal(m.sent.length, 4);
    for (const p of m.sent) assert.deepEqual(p.allowedMentions, { parse: [], roles: [], users: [] });
    assert.match(m.sent[0].content, /@everyone read this/, 'the text itself is not changed');
    assert.equal(m.sent[3].embeds.length, 1);
});

test('the chosen role and members are still pinged, in front of the text', async () => {
    const m = manager();
    await m.sendNewsNotification(watcher({ mention_role_ids: `["${ROLE}"]`, mention_user_ids: `["${MEMBER}"]` }), { title: 'Patch', contents: 'x', url: 'https://example.com' });
    assert.ok(m.sent[0].content.startsWith(`<@&${ROLE}> <@${MEMBER}>\n**Patch**`));
    assert.deepEqual(m.sent[0].allowedMentions, { parse: [], roles: [ROLE], users: [MEMBER] });
    assert.deepEqual(m.mentionTargets({ mention_role_ids: 'not json' }), { roles: [], users: [] });
});
