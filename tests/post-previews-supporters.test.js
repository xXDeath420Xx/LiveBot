/*
 * The previews of what is posted about supporters (core/post-previews/supporters.js, fourthwall.js): Ko-fi, Buy Me a Coffee, Throne, community
 * support, shoutouts and Fourthwall. Each is made by the function that makes the real post.
 */
import { previewWorld, words, NEWS, QUIET, GUILD, ADMIN } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { thankYouMessages } from '../core/kofi-manager.js';

test('Ko-fi: the thank-you with the message of the form and you as the supporter, and the note as a quote', async () => {
    const w = previewWorld({ rows: [[/FROM kofi_config/, [{ guild_id: GUILD, enabled: 1, announce_channel_id: NEWS, thank_you_message: null }]]] });
    const shown = await w.show('kofi', { form: { channel_id: NEWS, thank_you_message: '{user} gave {amount} ({tier})' } });
    assert.deepEqual(shown.messages.map((m) => m.content), [`<@${ADMIN}> gave **USD 5.00** (Gold)`, '> Keep it up']);
    assert.equal(shown.line.text, 'Next post: when somebody tips or joins on Ko-fi.');
    assert.match(shown.note, /^Example: /);
    assert.equal((await previewWorld({}).line('kofi')).text, 'Nothing comes yet: connect Ko-fi and choose a channel.');
    assert.deepEqual(thankYouMessages({}, { isPublic: false, fromName: 'Ann', amount: 5, currency: 'USD', message: 'hidden' }), [{ content: '☕ Someone sent a tip — **USD 5.00**. Thank you!', allowedMentions: { users: [] } }], 'a private one stays private');
    assert.equal(thankYouMessages({}, { isPublic: true, fromName: 'Ann', message: 'my code is CF-ABC234' }).length, 1, 'a link code is not quoted');
});

test('Buy Me a Coffee: with the settings of a creator who posts here', async () => {
    const target = { id: 1, guild_id: GUILD, channel_id: NEWS, enabled: 1, show_names: 0, show_amounts: 1, embed_color: '#112233' };
    const w = previewWorld({ rows: [[/FROM bmc_announce/, [target]]] });
    const shown = await w.show('buymeacoffee');
    assert.match(shown.messages[0].embeds[0].description, /\*\*Anonymous\*\*/);
    assert.equal(shown.messages[0].embeds[0].color, 0x112233);
    assert.match((await previewWorld({}).line('buymeacoffee')).text, /a creator links their account/);
    assert.match((await previewWorld({}).line('buymeacoffee', { form: { enabled: false } })).text, /switch it on, a creator links their account/, 'nobody can connect while it is off');
});

test('community support: the summary with the points there are, on the first of the month', async () => {
    const config = [/FROM community_support_config/, [{ guild_id: GUILD, enabled: 1, shoutout_channel_id: NEWS }]];
    const shown = await previewWorld({ rows: [config, [/FROM community_support_entries/, [{ user_id: ADMIN, total_points: '17' }]]] }).show('community-support');
    assert.match(shown.messages[0].embeds[0].description, new RegExp(`<@${ADMIN}> - \\*\\*17 points\\*\\*`));
    assert.equal(shown.note, 'Made from the points of this month so far.');
    assert.match(shown.line.text, /^Next post: .*0\d:05, your server's time, when somebody has points\.$/);
    assert.match((await previewWorld({ rows: [config] }).show('community-support')).note, /^Example: nobody has points yet/);
});

test('a shoutout: the go-live post in the shoutout channel, with the message of the batch', async () => {
    const row = { subscription_id: 7, streamer_id: 3, platform: 'twitch', username: 'pixelpal', title: 'Hello', game: 'Chess', peak_viewers: 3, stream_start: new Date(), stream_end: new Date() };
    const rows = [[/SELECT shoutout_channel_id/, [{ shoutout_channel_id: NEWS }]], [/LEFT JOIN stream_uptime/, [row]], [/FROM guilds WHERE guild_id/, [{ announcement_message: 'not this one' }]]];
    const w = previewWorld({ rows });
    assert.equal((await w.show('shoutout')).messages[0].content, 'Top supporter of the month is live! Go show them love and support');
    const shown = await w.show('shoutout', { form: { message: 'Watch {username}' } });
    assert.equal(shown.messages[0].content, 'Watch pixelpal');
    assert.equal(shown.line.text, 'Next post: when a streamer on the list goes live.');
    assert.equal((await previewWorld({}).line('shoutout')).text, 'Nothing comes yet: choose a shoutout channel on the Community support page.');
});

test('Throne: every kind of alert that is switched on, drawn; a test posts the first', async () => {
    const creator = { guild_id: GUILD, throne_username: 'maple', channel_id: NEWS, notify_new_items: 1, notify_gifts: 1, notify_contributions: 0 };
    const item = { item_id: 'i1', item_name: 'Tea pot', price_formatted: '$30.00', price_raw: 3000, currency: 'USD', is_available: 1, collection_ids: null };
    const rows = [[/FROM throne_notifications/, [creator]], [/SELECT show_wishlist/, [{ show_wishlist: 1 }]], [/FROM throne_cached_wishlists/, [item]]];
    const w = previewWorld({ rows });
    const shown = await w.show('throne');
    assert.deepEqual(shown.messages.map((m) => m.embeds[0].title), ['🎁 Gift Received!', '🆕 New Wishlist Item Added']);
    assert.match(words(shown), /Tea pot/);
    assert.match(shown.note, /A test posts the first of them\.$/);
    assert.equal((await w.show('throne', { form: { notify_price_change: true, notify_milestone: true, notify_gift_received: false, notify_item_added: false } })).messages.length, 2);
    await w.test('throne');
    assert.deepEqual([w.sent.length, w.sent[0].to, w.wrote], [1, NEWS, []]);
    await assert.rejects(w.test('throne', { form: { notification_channel_id: QUIET } }), /You cannot write in #quiet yourself/);
    const hidden = await previewWorld({ rows: rows.map(([re, r]) => (re.test('SELECT show_wishlist') ? [re, [{ show_wishlist: 0 }]] : [re, r])) }).show('throne');
    assert.doesNotMatch(words(hidden), /Tea pot/, 'a creator who hides their wishlist is not shown');
    const off = { notify_gift_received: false, notify_item_added: false, notify_contribution: false };
    assert.match((await w.show('throne', { form: off })).note, /Every kind of alert is switched off/);
});

test('Fourthwall: an order as the switches say, and the newest product of a tracked shop', async () => {
    const w = previewWorld({ rows: [[/FROM fourthwall_guild_config/, [{ default_channel_id: NEWS, show_customer_names: 1, show_amounts: 1, embed_color: '#ff6b35' }]], [/FROM fourthwall_connections/, [{ n: 1 }]]] });
    assert.match(words(await w.show('fourthwall-order')), /Alex.*42/);
    assert.doesNotMatch(words(await w.show('fourthwall-order', { form: { show_customer_names: false, show_amounts: false } })), /Alex\*|42\.00/);
    assert.equal((await w.line('fourthwall-order')).text, 'Next post: when somebody orders in your shop.');
    const row = { id: 9, guild_id: GUILD, shop_handle: 'maple-shop', shop_name: 'Maple Shop', channel_id: NEWS, notify_new_products: 1, notify_sold_out: 0, notify_image_changed: 0 };
    const tracked = previewWorld({ rows: [[/FROM fourthwall_tracked_shops/, ([id]) => (Number(id) === 9 ? [row] : [])], [/FROM fourthwall_tracked_products/, [{ slug: 'cap', name: 'Cap', price_minor_units: 2500, currency: 'USD', image_url: null }]]] });
    const shown = await tracked.show('fourthwall-shop', { id: 9, form: { notify_sold_out: true } });
    assert.deepEqual(shown.messages.map((m) => m.embeds[0].title), ['🆕 New product: Cap', '❌ Sold out: Cap']);
    assert.match((await tracked.line('fourthwall-shop', { id: 9, form: { notify_new_products: false } })).text, /tick what to post/);
    await assert.rejects(tracked.show('fourthwall-shop', { id: 10 }), { status: 404 });
});
