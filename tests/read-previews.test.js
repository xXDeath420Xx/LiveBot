/*
 * Reading of "Show me" and "Post a test" (core/post-previews), 29 December 2026. Every test here fails on 48312fcf3; its name says what
 * should be so. Made-up ids, no network, no database.
 */
import { previewWorld, NEWS, ROLE, GUILD, ADMIN } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { Collection, PermissionFlagsBits as P } from 'discord.js';
import { remember } from '../core/post-previews/outside.js';

const offline = async () => { throw new Error('no network in tests'); };
axios.get = offline; axios.post = offline;
globalThis.fetch = offline;

const { SOURCES, runFortniteFeedOnce } = await import('../jobs/fortnite-feed-checker.js');
for (const source of Object.values(SOURCES)) source.fetch = async () => [];

// ── a test has an effect ────────────────────────────────────────────────────────────────────────

const shop = { id: 'shop:2026-12-30', title: 'Item shop — 2026-12-30', blurb: 'Tea Pot · Garden Chair · Paper Boat', url: 'https://www.fortnite.com/item-shop' };
function fortnite(id, more = {}) {
    const feed = { id, guild_id: GUILD, channel_id: NEWS, enabled: 1, sources: '["shop"]', ping_role_id: ROLE, posted_from: null, dedupe_threshold: 0.5, ...more };
    const w = previewWorld({ rows: [
        [/COUNT\(\*\) AS n FROM fortnite_feed_seen/, [{ n: 9 }]],   // it has been running for a while
        [/FROM fortnite_feed_seen/, []],                             // and has not posted this story
        [/FROM fortnite_feeds/, [feed]],
    ] });
    const inRoom = () => new Collection(w.sent.map((m, i) => [String(i), { createdTimestamp: Date.now(), content: m.content, embeds: m.embeds, author: { username: 'CertiFried' } }]));
    w.guild.channels.cache.get(NEWS).messages = { fetch: async () => inRoom() };
    return w;
}

test('Fortnite: a test of a story the feed has not posted yet does not keep the feed from posting it', async () => {
    SOURCES.shop.fetch = async () => [shop];
    const plain = fortnite(901);
    await runFortniteFeedOnce(plain.client);
    assert.deepEqual(plain.sent.map((m) => m.allowedMentions), [{ parse: [], roles: [ROLE] }], 'without a test it comes, with its ping');

    const w = fortnite(902);
    await w.test('feed-fortnite', { id: 902 });
    await runFortniteFeedOnce(w.client);
    assert.equal(w.sent.length, 2, 'the real one comes as well (the feed takes the test for it: "Already covered? Mark it seen and move on")');
});

test('a test is not written into a private thread the person is not in', async () => {
    const TICKET = '100000000000000015';
    const w = previewWorld({});
    const news = w.guild.channels.cache.get(NEWS);
    const ticket = {
        ...news, id: TICKET, name: 'ticket-12', type: 12, isThread: () => true, archived: false, toString: () => `<#${TICKET}>`,
        permissionsFor: () => ({ has: (flags) => ![flags].flat().includes(P.ManageThreads) }),   // they see #news and write in its threads
        members: { cache: new Collection(), fetch: async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); } },
        send: async (m) => { w.sent.push({ to: TICKET, ...m }); return { id: '1', url: 'https://discord.com/x' }; },
    };
    w.guild.channels.cache.set(TICKET, ticket);
    w.client.channels.cache.set(TICKET, ticket);
    await assert.rejects(w.test('reminder', { form: { message: 'Hello', when: '2h', channel_id: TICKET } }), /You cannot write in/);
    assert.deepEqual(w.sent, []);
});

test('go-live defaults: with "None" as the channel nothing comes, and a test does not go to the channel that was saved', async () => {
    const w = previewWorld({ rows: [
        [/FROM guilds WHERE guild_id/, [{ announcement_channel_id: NEWS, use_webhook_persona: 0, announcement_message: null }]],
        [/COUNT\(DISTINCT sub\.streamer_id\)/, [{ n: 3 }]],
    ] });
    const form = { announcement_channel_id: '', announcement_message: '' };
    assert.equal((await w.line('go-live', { form })).text, 'Nothing comes yet: choose a channel.');
    await assert.rejects(w.test('go-live', { form }), /Choose a channel/);
});

// ── what is shown is not what comes ─────────────────────────────────────────────────────────────

test('the pinned countdown: on the day itself it says so, as the pinned message does all day', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2027, 9, 31, 12) });   // Halloween, 13:00 in Berlin
    const { buildCountdownEmbed, computeGuildCountdown } = await import('../core/holiday-manager.js');
    const w = previewWorld({ rows: [[/FROM holiday_countdowns/, []]] });
    const pinned = buildCountdownEmbed(await computeGuildCountdown(GUILD, 'halloween')).toJSON().title;
    assert.match(pinned, /Today is Halloween!$/);
    const shown = await w.show('holiday-countdown', { id: 'halloween', form: { enabled: true, pin_channel_id: NEWS } });
    assert.equal(shown.messages[0].embeds[0].title, pinned);
});

test('the pinned countdown: the number of days is the one the pinned message has', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 11, 1) });   // 10 December, 20:00 in New York; the bot counts from the UTC day
    const { buildCountdownEmbed, computeGuildCountdown } = await import('../core/holiday-manager.js');
    const w = previewWorld({ timezone: 'America/New_York', rows: [[/FROM holiday_countdowns/, []]] });
    const pinned = buildCountdownEmbed(await computeGuildCountdown(GUILD, 'christmas')).toJSON().title;
    const shown = await w.show('holiday-countdown', { id: 'christmas', form: { enabled: true, pin_channel_id: NEWS } });
    assert.equal(shown.messages[0].embeds[0].title, pinned);
});

test('Twitch clips: on a busy channel the newest clip is shown, not the newest of the hundred most watched', async (t) => {
    const hours = (n) => new Date(Date.now() - n * 3_600_000).toISOString();
    const clip = (more) => ({ url: 'https://clips.twitch.tv/x', thumbnail_url: '', duration: 20, game_id: '', creator_id: '77', creator_name: 'viewer', broadcaster_name: 'pixelpal', ...more });
    // Twitch sorts by views (utils/platforms/twitch-clips.js), so a clip of this morning is on the second page.
    const watched = Array.from({ length: 100 }, (_, i) => clip({ id: `old${i}`, title: 'An old favourite', created_at: hours(400 + i), view_count: 1000 - i }));
    const morning = clip({ id: 'new', title: 'From this morning', created_at: hours(2), view_count: 3 });
    process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
    axios.post = async () => ({ data: { access_token: 'test', expires_in: 3600 } });
    axios.get = async (url, { params } = {}) => ({ data: !url.includes('/clips') ? { data: [] } : params.after ? { data: [morning], pagination: {} } : { data: watched, pagination: { cursor: 'more' } } });
    t.after(() => { axios.get = offline; axios.post = offline; });
    const feed = { id: 6, guild_id: GUILD, broadcaster_id: '7071', username: 'pixelpal', channel_id: NEWS, enabled: 1, creators_filter: 'anyone', min_views: 0, ping_role_id: null };
    const shown = await previewWorld({ rows: [[/FROM twitch_clip_feeds/, [feed]]] }).show('twitch-clip', { id: 6 });
    assert.match(shown.note, /^Made from the newest clip of pixelpal/);
    assert.equal(shown.messages[0].embeds[0].title, 'From this morning');
});

test('Fortnite: the boxes under "Post these" count as they stand', async () => {
    SOURCES.shop.fetch = async () => [shop];
    SOURCES.epic_status.fetch = async () => [{ id: 'incident:1', title: 'Matchmaking — Resolved', url: 'https://status.epicgames.com/incidents/abcdefghijkl', blurb: '', at: new Date() }];
    const other = Object.fromEntries(['vice', 'epic_news', 'cosmetics'].map((k) => [`source_${k}`, false]));
    const shown = await fortnite(903).show('feed-fortnite', { id: 903, form: { ...other, source_shop: false, source_epic_status: true, channel_id: NEWS } });
    assert.equal(shown.messages[0].embeds[0].author.name, 'Epic status');
    assert.match((await fortnite(904).line('feed-fortnite', { id: 904, form: { ...other, source_shop: false, source_epic_status: false, channel_id: NEWS } })).text, /^Nothing comes yet: /, 'saving refuses it: "Choose at least one thing to post."');
});

test('Steam: a server that watches a Workshop is not told that no game is watched', async () => {
    remember('steam-price:730:us', async () => null);
    const watch = { id: 4, guild_id: GUILD, discord_channel_id: NEWS, watcher_type: 'app_workshop', steam_id: '11', steam_name: 'Colony Game', is_enabled: 1, mention_role_ids: null, mention_user_ids: null };
    const w = previewWorld({ rows: [[/FROM steam_watchers/, [watch]]] });
    assert.equal((await w.line('steam-watch')).text, 'Next post: when there is news of Colony Game.');
    assert.doesNotMatch((await w.show('steam-watch')).note, /no game is watched yet/);
});

test('community support: a supporter whose channel is known has the link behind their name, as in the real summary', async () => {
    const w = previewWorld({ rows: [
        [/FROM community_support_config/, [{ guild_id: GUILD, enabled: 1, shoutout_channel_id: NEWS }]], [/FROM community_support_entries/, [{ user_id: ADMIN, total_points: '12' }]],
        [/FROM streamers s JOIN subscriptions sub/, [{ username: 'ada_live', platform_user_id: '5' }]], [/SHOW COLUMNS/, []],
    ] });
    const shown = await w.show('community-support', { form: { enabled: true, shoutout_channel_id: NEWS } });
    assert.match(shown.messages[0].embeds[0].description, /\(\[ada_live\]\(https:\/\/twitch\.tv\/ada_live\)\) - \*\*12 points\*\*/);
    assert.deepEqual(w.wrote, []);
});

// ── the line about the next post ────────────────────────────────────────────────────────────────

test('Buy Me a Coffee: with the main switch off, the posts that are set up go on, as the switch itself says', async () => {
    const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
    assert.match(FEATURE_SPECS.buymeacoffee.fields.find((f) => f.key === 'enabled').hint, /Posts that are already set up go on/);
    const w = previewWorld({ rows: [[/FROM bmc_announce/, [{ id: 1, guild_id: GUILD, user_id: ADMIN, channel_id: NEWS, enabled: 1, show_names: 1, show_amounts: 1, embed_color: null }]]] });
    assert.equal((await w.line('buymeacoffee', { form: { enabled: false } })).text, 'Next post: when somebody supports one of the creators below.');
});

test('TikTok: a video that is uploaded needs Attach Files, so without it the line says so', async () => {
    const { sendVideoPost } = await import('../jobs/tiktok-video-checker.js');
    const noFiles = { send: async (m) => { if (m.files) throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); return { id: '1' }; } };
    await assert.rejects(sendVideoPost(noFiles, { content: 'New', files: [{ name: 'a.mp4' }] }, 'https://www.tiktok.com/x'), /Missing Permissions/, 'nothing is posted then, not even the link');

    const creator = { streamer_id: 9, announcement_channel_id: NEWS, video_announcement_channel_id: null, custom_message: null, ping_role_id: null, tiktok_embed_video: 1, tiktok_vod_notifications: 1, paused: 0, username: 'maple_makes', profile_image_url: null };
    const w = previewWorld({ lacks: ['AttachFiles'], rows: [[/FROM subscriptions sub JOIN streamers/, [creator]]] });
    assert.match((await w.line('tiktok-video', { id: 5 })).text, /Attach Files/);
    assert.doesNotMatch((await w.line('tiktok-video', { id: 5, form: { tiktok_embed_video: false } })).text, /Attach Files/, 'a link needs nothing more');
});

test('polls and giveaways: what the page refuses is not promised', async () => {
    const line = async (feature, form) => (await previewWorld({}).line(feature, { form: { channel_id: NEWS, ...form } })).text;
    assert.match(await line('poll', { question: 'Which?', options: 'a, b, c, d, e, f, g, h, i, j, k' }), /^Nothing comes yet: /, 'eleven options: invalid_options');
    assert.match(await line('poll', { question: 'Which?', options: `a, ${'b'.repeat(81)}` }), /^Nothing comes yet: /, 'option_over_80_characters');
    assert.match(await line('giveaway', { prize: 'A key', dur_months: '6', dur_weeks: '4' }), /^Nothing comes yet: /, 'at most 6 months');
});

test('birthdays: five in a row who left do not hide the next one', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const left = Array.from({ length: 5 }, (_, i) => ({ user_id: `10000000000000006${i}`, month: 1, day: 10 + i, year: null, last_announced: null }));
    const w = previewWorld({ rows: [
        [/FROM birthday_config/, [{ announcement_channel_id: NEWS, enabled: 1, cards_enabled: 0 }]], [/FROM birthday_cards c/, []],
        [/FROM user_birthdays/, [...left, { user_id: ADMIN, month: 1, day: 20, year: null, last_announced: null }]],
    ] });
    assert.match((await w.line('birthday')).text, /^Next post: on 20 January 2027 at 00:00, .*, for ada\.$/);
});
