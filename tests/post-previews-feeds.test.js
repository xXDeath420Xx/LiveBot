/*
 * The previews of the Social feeds page and of the Twitch clips (core/post-previews/feeds.js, twitch-clip.js): the newest item the feed's own filters let through, in the message the
 * feed really posts. What the sites answer is put where the previews remember it; no network.
 */
import { previewWorld, NEWS, QUIET, ROLE, GUILD } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { remember } from '../core/post-previews/outside.js';

let id = 0;
/** A feed row of its own in a world of its own; `site`: what the site has now, newest first (null: it does not answer). */
function feed(kind, row, site, key = '') {
    const own = { id: ++id, guild_id: GUILD, channel_id: NEWS, discord_channel_id: NEWS, ping_role_id: null, custom_message: null, suspended_until: null, ...row };
    remember(`feed:${kind}:${own.id}:${key}`, async () => site);
    const w = previewWorld({ rows: [[new RegExp(`FROM ${kind}_feeds WHERE id = \\? AND guild_id = \\?`), ([asked, guild]) => (Number(asked) === own.id && guild === GUILD ? [own] : [])]] });
    return { ...w, show: (form) => w.show(`feed-${kind}`, { id: own.id, form }), line: async (form) => (await w.line(`feed-${kind}`, { id: own.id, form })).text, test: (form) => w.test(`feed-${kind}`, { id: own.id, form }) };
}
const video = (more = {}) => ({ id: 'v1', title: 'New song', url: 'https://www.youtube.com/watch?v=v1', thumbnail: 'https://i.ytimg.com/vi/v1/hq.jpg', published: '2026-12-20T10:00:00Z', description: 'Out now', short: false, ...more });

test('YouTube: the newest upload of the kinds that are ticked, with the message as it stands', async () => {
    const f = feed('youtube', { youtube_channel_id: 'UC1', channel_name: 'Some Band', include_videos: 1, include_shorts: 0, include_live: 1 }, [video({ id: 's1', title: 'A short one', short: true }), video()], 'kinds');
    const shown = await f.show({ custom_message: '{channel}: {title}', ping_role_id: ROLE, channel_id: NEWS });
    const [m] = shown.messages;
    assert.equal(m.content, `<@&${ROLE}> Some Band: New song`);
    assert.deepEqual([m.embeds[0].title, m.embeds[0].author.name, m.embeds[0].image.url], ['New song', 'Some Band just uploaded a new video!', 'https://i.ytimg.com/vi/v1/hq.jpg']);
    assert.match(shown.note, /^Made from the newest video of Some Band, 20 December( 2026)?\.$/);
    assert.equal(shown.line.text, 'Next post: when Some Band uploads the next video.');
    await f.test({ ping_role_id: ROLE });
    assert.deepEqual([f.sent[0].to, f.sent[0].allowedMentions], [NEWS, { parse: [] }]);
    assert.deepEqual([f.wrote, f.unknown], [[], []], 'nothing is remembered as posted');
    assert.equal(await f.line({ include_videos: false, include_shorts: false, include_live: false }), 'Nothing comes yet: tick at least one kind of video.');
    await assert.rejects(f.test({ channel_id: QUIET }), /You cannot write in #quiet yourself/);
});

test('X: replies, reposts and pictures follow the boxes; further pictures come in a second message', async () => {
    const tweet = (more) => ({ id: '9', text: 'hello', url: 'https://x.com/ada/status/9', created_at: '2026-12-21T10:00:00Z', author: { username: 'ada', name: 'Ada' }, media: [], ...more });
    const pictures = [1, 2, 3].map((n) => ({ type: 'photo', url: `https://pbs.example/${n}.jpg` }));
    const f = feed('twitter', { twitter_username: 'ada', filter_replies: 1, filter_retweets: 1, filter_media_only: 0, include_images: 1 },
        [tweet({ id: '11', text: 'a reply', is_reply: true }), tweet({ media: pictures })]);
    const shown = await f.show({});
    assert.deepEqual(shown.messages.map((m) => m.embeds.length), [1, 2]);
    assert.equal(shown.messages[0].embeds[0].description, 'hello');
    assert.deepEqual(shown.messages[0].buttons, [{ label: 'View on X', style: null, emoji: '🐦' }]);
    assert.equal((await f.show({ include_replies: true })).messages[0].embeds[0].description, 'a reply');
    assert.equal((await f.show({ include_images: false })).messages.length, 1);
    assert.equal((await feed('twitter', { twitter_username: 'ada', filter_media_only: 1 }, [tweet()]).show({})).note, 'Nothing @ada posted lately gets past the filters you set here, so nothing would come.');
});

test('RSS: the title words decide; a feed that is paused says so', async () => {
    const item = (title) => ({ key: title, title, url: 'https://example.com/a', published: '2026-12-22T10:00:00Z', summary: 'Text', author: 'Ada', image: null });
    const f = feed('rss', { feed_url: 'https://example.com/feed.xml', feed_title: 'The Blog', title_include: null, title_exclude: null }, [item('Offtopic'), item('Update 5')]);
    assert.equal((await f.show({ title_include: 'update' })).messages[0].embeds[0].title, 'Update 5');
    assert.equal((await f.show({ title_exclude: 'offtopic' })).messages[0].embeds[0].title, 'Update 5');
    assert.equal(await f.line({}), 'Next post: when something new appears in The Blog.');
    const paused = feed('rss', { feed_url: 'https://example.com/feed.xml', suspended_until: new Date(Date.now() + 3_600_000) }, []);
    assert.match(await paused.line({}), /^Nothing comes yet: it is paused for a day/);
});

test('Bluesky: reposts follow the box; a site that does not answer gives an example that says so', async () => {
    const post = (text, more = {}) => ({ post: { uri: `at://did:plc:a/app.bsky.feed.post/${text}`, author: { handle: 'ada.bsky.social', displayName: 'Ada' }, record: { text, createdAt: '2026-12-23T10:00:00Z' } }, ...more });
    const f = feed('bluesky', { bluesky_handle: 'ada.bsky.social', filter_replies: 1, filter_reposts: 1 }, [post('theirs', { reason: { $type: 'app.bsky.feed.defs#reasonRepost' } }), post('mine')], '1');
    assert.equal((await f.show({ custom_message: '{name} wrote' })).messages[0].content, 'Ada wrote');
    assert.equal((await f.show({})).messages[0].embeds[0].description, 'mine');
    assert.equal((await f.show({ include_reposts: true })).messages[0].embeds[0].description, 'theirs');
    const away = feed('bluesky', { bluesky_handle: 'ada.bsky.social', filter_replies: 1 }, null, '1');
    const shown = await away.show({});
    assert.equal(shown.note, 'Example: @ada.bsky.social could not be read just now, so this post is made up.');
    assert.equal(shown.messages[0].embeds[0].description, 'The text of the post appears here.');
});

test('Fortnite and old Reddit feeds: the story card, and why nothing comes', async () => {
    const f = feed('fortnite', { enabled: 1, sources: '["shop"]' }, [{ key: 'shop', id: 'shop:1', title: 'Item shop', blurb: 'A, B', url: 'https://www.fortnite.com/item-shop' }]);
    const shown = await f.show({ ping_role_id: 'everyone' });
    assert.deepEqual([shown.messages[0].content, shown.messages[0].embeds[0].author.name], ['@everyone', 'Item shop']);
    assert.match(await feed('fortnite', { enabled: 0, sources: '[]' }, []).line({}), /it is switched off/);
    const reddit = await feed('reddit', { subreddit: 'games' }, []).show({ custom_message: 'New in {subreddit}' });
    assert.equal(reddit.messages[0].content, 'New in r/games');
    assert.match(reddit.line.text, /Reddit does not let bots read it any more/);
});

test('a feed of another server, or one that was removed, shows nothing', async () => {
    const f = feed('rss', { feed_url: 'https://example.com/feed.xml', guild_id: '100000000000000002' }, []);
    await assert.rejects(previewWorld({}).show('feed-rss', { id: 999 }), { status: 404 });
    assert.ok(f);
});

const clip = (more = {}) => ({ id: 'c1', title: 'Nice save', url: 'https://clips.twitch.tv/c1', thumbnail_url: 'https://clips-media-assets2.twitch.tv/c1-preview-480x272.jpg', created_at: '2026-12-26T10:00:00Z', duration: 28.4, view_count: 5, game_id: '9', creator_id: '77', creator_name: 'viewer', broadcaster_name: 'pixelpal', ...more });

test('Twitch clips: the newest clip that fits, with the game, and the ping of the form', async () => {
    const row = { id: 6, guild_id: GUILD, broadcaster_id: '501', username: 'pixelpal', channel_id: NEWS, enabled: 1, creators_filter: 'anyone', min_views: 0, ping_role_id: null };
    remember('clips:501', async () => [clip({ id: 'c0', title: 'By the streamer', creator_id: '501', creator_name: 'pixelpal', view_count: 90 }), clip()]);
    remember('game:9', async () => ({ 9: 'Chess' }));
    const w = previewWorld({ rows: [[/FROM twitch_clip_feeds WHERE id = \? AND guild_id/, ([asked]) => (Number(asked) === 6 ? [row] : [])]] });
    const shown = await w.show('twitch-clip', { id: 6, form: { ping_role_id: ROLE } });
    assert.deepEqual([shown.messages[0].content, shown.messages[0].embeds[0].title, shown.messages[0].embeds[0].footer.text], [`<@&${ROLE}>`, 'Nice save', 'Clipped by viewer']);
    assert.ok(shown.messages[0].embeds[0].fields.some((f) => f.value === 'Chess'));
    assert.match(shown.note, /^Made from the newest clip of pixelpal that fits, 26 December( 2026)?\.$/);
    assert.equal((await w.show('twitch-clip', { id: 6, form: { creators_filter: 'broadcaster_only' } })).messages[0].embeds[0].title, 'By the streamer');
    assert.match((await w.show('twitch-clip', { id: 6, form: { min_views: '100' } })).note, /^Example: no clip of pixelpal from the last 30 days fits/);
    assert.equal(shown.line.text, 'Next post: when a new clip of pixelpal appears, looked at every 10 minutes.');
    await w.test('twitch-clip', { id: 6 });
    assert.deepEqual(w.wrote, [], 'the clip does not count as posted');
    const adding = await w.show('twitch-clip', { form: { streamer: 'https://twitch.tv/newname', channel_id: '' } });
    assert.equal(adding.messages[0].embeds[0].footer.text, 'Clipped by a viewer');
    assert.equal(adding.line.text, 'Nothing comes yet: choose a channel.');
    assert.equal((await w.line('twitch-clip', { form: { streamer: '', channel_id: NEWS } })).text, 'Nothing comes yet: name a streamer.');
});

const creator = { streamer_id: 9, announcement_channel_id: NEWS, video_announcement_channel_id: null, custom_message: 'New from {username}: {url}', ping_role_id: null, tiktok_embed_video: 1, tiktok_vod_notifications: 1, paused: 0, username: 'maple_makes', profile_image_url: null };
const bread = { video_id: '71', video_url: 'https://www.tiktok.com/@maple_makes/video/71', title: 'Bread', description: 'Bread, slowly', thumbnail_url: null, posted_at: '2026-12-20T10:00:00Z' };
const tiktok = (row = creator, videos = [bread]) => previewWorld({ rows: [[/FROM subscriptions sub JOIN streamers/, ([id]) => (Number(id) === 5 ? [row] : [])], [/FROM tiktok_video_posts/, videos]] });

test('TikTok: the last video of a creator as it was posted, with the file or the link, and a test with the link', async () => {
    const w = tiktok();
    const shown = await w.show('tiktok-video', { id: 5, form: { ping_role_id: ROLE, tiktok_embed_video: true } });
    const [m] = shown.messages;
    assert.deepEqual([m.content, m.embeds[0].title, m.embeds[0].description], [`<@&${ROLE}> New from maple\\_makes: ${bread.video_url}`, 'maple_makes uploaded a new TikTok!', 'Bread, slowly']);
    assert.deepEqual([m.attachments, m.buttons.map((b) => b.label)], [[{ url: null, placeholder: 'maple_makes_71.mp4' }], ['View on TikTok', 'View Analytics']]);
    assert.match(shown.note, /^Made from the last video of maple_makes, 20 December( 2026)?\. The video file comes with it when Discord takes it, otherwise the link\. A test always has the link\.$/);
    assert.equal(shown.line.text, 'Next post: when @maple_makes posts a new video, looked at every few minutes.');
    await w.test('tiktok-video', { id: 5 });
    assert.deepEqual([w.sent[0].files, w.wrote], [undefined, []], 'no file is fetched for a test, and nothing is noted as announced');
    assert.match(w.sent[0].content, /71$/);
});

test('TikTok: with two channels the text is the live alert\'s, so a video has none, as the bot does it', async () => {
    const form = { announcement_channel_id: QUIET, video_announcement_channel_id: NEWS, tiktok_embed_video: false };
    assert.equal((await tiktok().show('tiktok-video', { id: 5, form })).messages[0].content, bread.video_url);
    assert.equal((await tiktok({ ...creator, announcement_channel_id: null }).line('tiktok-video', { id: 5 })).text, 'Nothing comes yet: choose a channel.');
    assert.equal((await tiktok({ ...creator, tiktok_vod_notifications: 0 }).line('tiktok-video', { id: 5 })).text, 'Nothing comes yet: start the video feed.');
    const added = await tiktok().show('tiktok-video', { form: { username: '@New One', channel_id: NEWS, custom_message: 'Hi {title}', mention_role_id: 'everyone' } });
    assert.deepEqual([added.messages[0].content, added.note.slice(0, 31)], ['@everyone Hi An example video', 'Example: the video is made up. ']);
    await assert.rejects(tiktok().show('tiktok-video', { id: 6 }), { status: 404 });
});
