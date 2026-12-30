/*
 * The previews on the Streamers page: the go-live post (the server's defaults and one streamer's own settings) and what stays when a stream
 * ends, through the functions that make the real posts (utils/announcer.js).
 */
import { previewWorld, NEWS, QUIET, ROLE } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const YESTERDAY = new Date(Date.now() - 86_400_000);
const stream = (more = {}) => ({
    subscription_id: 7, streamer_id: 3, platform: 'twitch', username: 'under_score', profile_image_url: 'https://cdn.example/a.png', discord_user_id: null, paused: 0,
    title: 'Speedrun night', game: 'Chess', peak_viewers: 41, stream_start: YESTERDAY, stream_end: new Date(+YESTERDAY + 3_600_000), last_seen_at: null, tracking_origin: 'manual', ...more,
});
const world = ({ row = stream(), server = {}, n = 12, more = [], ...options } = {}) => previewWorld({ rows: [
    [/FROM guilds WHERE guild_id/, [{ announcement_channel_id: NEWS, use_webhook_persona: 0, announcement_message: '{streamer} plays {game}: {title}', default_edit_on_end: 0, default_delete_on_end: 1, ...server }]],
    [/LEFT JOIN stream_uptime/, row ? [row] : []],
    [/COUNT\(DISTINCT sub\.streamer_id\)/, [{ n }]],
    [/SHOW COLUMNS|FROM guild_config|FROM stream_render_style|FROM guild_streamer_auto_track/, []],
    [/FROM streamers WHERE username/, [{ streamer_id: 3, profile_image_url: 'https://cdn.example/a.png' }]],
    ...more,
], ...options });

test('the defaults are shown with the last stream of the server, as the real post writes it', async () => {
    const w = world();
    const shown = await w.show('go-live', { form: { announcement_channel_id: NEWS, announcement_message: 'Now: {title} <@&' + ROLE + '>' } });
    const [m] = shown.messages;
    assert.equal(m.content, `Now: Speedrun night <@&${ROLE}>`);
    assert.equal(m.embeds[0].author.name, 'under_score is LIVE on Twitch!');
    assert.deepEqual(m.embeds[0].fields.map((f) => [f.name, f.value]), [['Playing', 'Chess'], ['Viewers', '41']]);
    assert.deepEqual(m.embeds[0].image, { placeholder: 'The picture of the stream' });
    assert.equal(m.username, 'CertiFried');
    assert.match(shown.note, /^Made from the last stream of under_score, \d+ \w+( \d+)?\.$/);
    assert.equal(shown.line.text, 'Next post: when one of your 12 streamers goes live.');
    assert.deepEqual([w.wrote, w.unknown], [[], []]);
});

test('posted as the streamer it carries their name, unless the bot may not use webhooks there', async () => {
    const form = { announcement_channel_id: NEWS, use_webhook_persona: true };
    assert.deepEqual((({ username, avatarUrl }) => [username, avatarUrl])((await world().show('go-live', { form })).messages[0]), ['under_score', 'https://cdn.example/a.png']);
    assert.equal((await world({ lacks: ['ManageWebhooks'] }).show('go-live', { form })).messages[0].username, 'CertiFried');
    assert.match((await world().show('go-live', { form })).note, /\. A test comes under the bot's own name\.$/);
});

test('one streamer: their own message, channel and ping; a test posts both messages and pings nobody', async () => {
    const w = world({ row: stream({ custom_message: 'saved', ping_role_id: null, announcement_channel_id: null }) });
    const form = { announcement_channel_id: '', custom_message: '{username} is on', ping_role_id: ROLE, post_as_streamer: '1', override_nickname: 'Live now' };
    const shown = await w.show('go-live', { id: 7, form });
    assert.deepEqual(shown.messages.map((m) => m.content), [`<@&${ROLE}>`, 'under\\_score is on']);
    assert.equal(shown.messages[1].username, 'Live now');
    assert.equal(shown.line.text, 'Next post: when under_score goes live.');
    await w.test('go-live', { id: 7, form });
    assert.deepEqual(w.sent.map((m) => [m.to, m.allowedMentions]), [[NEWS, { parse: [] }], [NEWS, { parse: [] }]]);
    await assert.rejects(w.test('go-live', { id: 7, form: { ...form, announcement_channel_id: QUIET } }), /You cannot write in #quiet yourself/);
    assert.deepEqual(w.wrote, []);
    assert.equal((await world({ row: stream({ paused: 1 }) }).line('go-live', { id: 7 })).text, 'Nothing comes yet: this streamer is paused.');
    await assert.rejects(world({ row: null }).show('go-live', { id: 7 }), { status: 404 });
});

test('without a stream to show it says that the example is made up', async () => {
    const never = await world({ row: stream({ stream_start: null, title: null, game: null }) }).show('go-live');
    assert.equal(never.note, 'Example: under_score has not been live yet, so the title and the game are made up.');
    assert.equal(never.messages[0].embeds[0].author.name, 'under_score is LIVE on Twitch!');
    const nobody = world({ row: null, n: 0 });
    const shown = await nobody.show('go-live');
    assert.match(shown.note, /there is no streamer on the list yet/);
    assert.equal(shown.line.text, 'Nothing comes yet: add a streamer.');
    const live = await world({ row: stream({ stream_end: null, last_seen_at: new Date() }) }).show('go-live');
    assert.match(live.messages[0].embeds[0].image.url, /live_user_under_score-440x248\.jpg/);
    assert.equal(live.note, 'Made from the stream of under_score that is on now.');
});

test('when a stream ends: changed, kept, or nothing left', async () => {
    const kick = stream({ platform: 'kick', username: 'kicker' });   // its recording needs no request
    const edited = await world({ row: kick }).show('stream-ended', { form: { edit: true, keep: false } });
    assert.equal(edited.messages[0].embeds[0].title, 'Stream has ended');
    assert.match(edited.messages[0].embeds[0].description, /\[Watch past streams on Kick\]\(https:\/\/kick\.com\/kicker\/videos\)/);
    assert.equal(edited.line.text, 'Next one: when the next stream ends.');
    const kept = await world().show('stream-ended', { form: { edit: false, keep: true } });
    assert.equal(kept.messages[0].embeds[0].author.name, 'under_score is LIVE on Twitch!');
    const gone = await world().show('stream-ended');
    assert.deepEqual([gone.messages, gone.note], [[], 'The go-live post is deleted when the stream ends, so nothing stays in the channel.']);
    await assert.rejects(world().test('stream-ended'), /is deleted when the stream ends/);
});

test('"Tell me next time" is under the post where the server switched it on; in a test it does nothing', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });   // the switch is kept for a minute
    const w = world({ server: { go_live_tell_me: 1 } });
    const shown = await w.show('go-live');
    assert.deepEqual(shown.messages[0].buttons.map((b) => b.label), ['Tell me next time']);
    await w.test('go-live');
    assert.deepEqual([w.sent[0].components[0].components.map((c) => c.disabled), w.wrote], [[true], []]);
});
