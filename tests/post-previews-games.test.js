/*
 * The previews of the game pages (core/post-previews): free games, and what else is posted about games.
 */
import { previewWorld, NEWS, ROLE, GUILD } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const game = (more = {}) => ({ id: 1, title: 'Lantern Keepers', store: 'epic', is_dlc: 0, url: 'https://store.epicgames.com/en-US/p/lantern-keepers', description: 'A game', org_price_usd: '19.99', thumbnail_url: 'https://cdn.example/g.jpg', platform_windows: 1, created_at: '2026-12-24T10:00:00Z', ...more });
const subscription = { id: 4, guild_id: GUILD, discord_channel_id: NEWS, mention_role_id: null, custom_message: null, is_enabled: 1, notify_free: 1, notify_dlc: 0, filter_steam: 1, filter_epic: 0, filter_gog: 1, filter_prime: 1, filter_windows: 0, filter_mac: 0, filter_linux: 1 };
const free = (games, sub = subscription) => previewWorld({ rows: [[/FROM free_games_products/, games], [/FROM free_games_subscriptions WHERE id/, sub ? [sub] : []]] });

test('free games: the newest one that the filters of the subscription let through, with the message as it stands', async () => {
    const w = free([game({ title: 'Not from this store' }), game({ title: 'Windows only', store: 'steam' }), game({ title: 'Fits', store: 'steam', platform_linux: 1 })]);
    const shown = await w.show('free-games', { id: 4, form: { custom_message: 'Grab it', mention_role_id: ROLE } });
    assert.equal(shown.messages[0].content, `<@&${ROLE}> Grab it`);
    assert.equal(shown.messages[0].embeds[0].title, 'Fits');
    assert.match(shown.note, /^Made from the newest game that fits: Fits, given away on 24 December( 2026)?\.$/);
    assert.equal(shown.line.text, 'Next post: when a store gives away the next game.');
    await w.test('free-games', { id: 4 });
    assert.deepEqual([w.sent[0].to, w.sent[0].allowedMentions], [NEWS, { parse: [] }]);
    assert.deepEqual(w.wrote, [], 'no delivery is recorded');
});

test('free games: one that is being added has no filters yet; nothing that fits gives an example', async () => {
    const adding = await free([game()]).show('free-games', { form: { channel_id: '' } });
    assert.equal(adding.messages[0].embeds[0].title, 'Lantern Keepers');
    assert.equal(adding.messages[0].content, '🎮 **Free Game Alert!**');
    assert.equal(adding.line.text, 'Nothing comes yet: choose a channel.');
    assert.match((await free([game()]).show('free-games', { id: 4 })).note, /^Example: none of the last free games fits the filters/);
    assert.equal((await free([], { ...subscription, is_enabled: 0 }).line('free-games', { id: 4 })).text, 'Nothing comes yet: it is paused.');
    await assert.rejects(free([], null).show('free-games', { id: 9 }), { status: 404 });
});
