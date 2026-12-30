/*
 * The previews of game news, Steam watches, applications, event schedules, weather alerts and modmail (core/post-previews). What other sites answer is
 * put where the previews remember it; no network.
 */
import { previewWorld, words, NEWS, ROLE, GUILD, ADMIN } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { remember } from '../core/post-previews/outside.js';
import { buildConfig, getPreset, GAME_NEWS_PRESETS } from '../core/game-news-presets.js';
import { itemPost } from '../core/game-patch-watcher-manager.js';

const item = { id: 'n1', title: 'Patch 1.2', url: 'https://example.com/n1', description: 'Fixes', posted_at: '2026-12-20T10:00:00Z' };
const newsKey = (provider, config) => `news:${provider}:${JSON.stringify(config)}`;

test('game news: a watcher shows the newest thing its source has, with the words as they stand', async () => {
    const row = { id: 8, guild_id: GUILD, channel_id: NEWS, role_ping_id: null, provider: 'rss', preset_key: null, game_label: 'Deep Rock', embed_color: '#112233', provider_config: '{"url":"https://example.com/rss","include":["patch"]}', check_interval_minutes: 30, is_enabled: 1 };
    const w = previewWorld({ rows: [[/FROM game_patch_watchers WHERE id = \? AND guild_id/, ([id]) => (Number(id) === 8 ? [row] : [])]] });
    remember(newsKey('rss', { url: 'https://example.com/rss', include: ['patch'], exclude: [] }), async () => [item]);
    const shown = await w.show('game-news', { id: 8, form: { role_ping_id: ROLE } });
    assert.deepEqual([shown.messages[0].content, shown.messages[0].embeds[0].title, shown.messages[0].embeds[0].color], [`<@&${ROLE}>`, 'Patch 1.2', 0x112233]);
    assert.match(shown.note, /^Made from the newest item of Deep Rock, 20 December( 2026)?\.$/);
    assert.equal(shown.line.text, 'Next post: when Deep Rock has something new, looked at every 30 minutes.');
    remember(newsKey('rss', { url: 'https://example.com/rss', include: ['dlc'], exclude: ['beta'] }), async () => []);
    assert.match((await w.show('game-news', { id: 8, form: { include: 'dlc', exclude: 'beta' } })).note, /^Example: the source has nothing that gets past the words you set/);
    await assert.rejects(w.show('game-news', { id: 9 }), { status: 404 });
});

test('game news: one that is being added is read from the catalogue, never from an address somebody is still typing', async () => {
    const preset = GAME_NEWS_PRESETS.find((p) => p.provider === 'rss');
    remember(newsKey('rss', { ...preset.config, include: [], exclude: [] }), async () => [item]);
    const w = previewWorld({});
    const shown = await w.show('game-news', { form: { preset_key: preset.key, channel_id: NEWS } });
    assert.deepEqual([shown.messages[0].embeds[0].author.name, shown.messages[0].embeds[0].title], [preset.label, 'Patch 1.2']);
    const typing = await w.show('game-news', { form: { preset_key: '__custom__', provider: 'rss', url: 'http://127.0.0.1/secret', game_label: 'Mine', channel_id: NEWS } });
    assert.deepEqual([typing.messages[0].embeds[0].author.name, typing.note], ['Mine', 'Example: the item is made up.']);
    assert.equal((await w.line('game-news', { form: { channel_id: NEWS } })).text, 'Nothing comes yet: choose a game or source.');
    assert.deepEqual(buildConfig({ preset_key: preset.key, include: ['a'] }), { ...getPreset(preset.key).config, include: ['a'] });
    assert.deepEqual(itemPost({ provider: 'rss', game_label: 'X' }, item).allowedMentions, { roles: [] });
});

test('Steam: one post for each kind of watch there is, in the currency of the form', async () => {
    const watch = (more) => ({ guild_id: GUILD, discord_channel_id: NEWS, mention_role_ids: null, mention_user_ids: null, is_enabled: 1, ...more });
    const rows = [watch({ id: 3, watcher_type: 'app_news', steam_id: '11', steam_name: 'Chess Club' }), watch({ id: 2, watcher_type: 'app_price', steam_id: '12', steam_name: 'Tea Shop', mention_role_ids: JSON.stringify([ROLE]) })];
    remember('steam-news:11', async () => ({ gid: 'g', title: 'New openings', url: 'https://example.com', contents: '[b]Hello[/b]', date: 1_767_000_000, feedlabel: 'News' }));
    remember('steam-price:12:eu', async () => ({ known: true, is_free: false, currency: 'EUR', final: 800, initial: 1000, discount_percent: 20, formatted: '8,00€', initial_formatted: '10,00€' }));
    const w = previewWorld({ rows: [[/FROM steam_watchers/, rows], [/FROM steam_guild_settings/, [{ currency: 'us' }]]] });
    const shown = await w.show('steam-watch', { form: { currency: 'eu' } });
    assert.equal(shown.messages.length, 2);
    assert.match(words(shown), /New openings/);
    assert.match(shown.messages[1].content, new RegExp(`^<@&${ROLE}>\\n\\*\\*Tea Shop - 20% OFF\\*\\*`));
    assert.match(shown.note, /^Made from what Steam has now for Chess Club, Tea Shop\. The old price is made up\. A test posts the first of them\.$/);
    assert.equal(shown.line.text, 'Next post: when there is news of one of the 2 games you watch.');
    await w.test('steam-watch', { form: { currency: 'eu' } });
    assert.deepEqual([w.sent.length, w.wrote], [1, []], 'and it is not noted as announced');
    remember('steam-price:13:us', async () => ({ known: false, why: 'packages', is_free: false, currency: 'USD', initial: 0, final: 0, discount_percent: 0 }));
    const bundle = watch({ id: 5, watcher_type: 'app_price', steam_id: '13', steam_name: 'Big Bundle' });
    const priceless = (rows) => previewWorld({ rows: [[/FROM steam_watchers/, rows], [/FROM steam_guild_settings/, [{ currency: 'us' }]]] }).show('steam-watch', {});
    assert.match((await priceless([bundle])).note, /Steam shows no price for Big Bundle, so that post is made up and none will come for now\./);
    assert.doesNotMatch((await priceless([bundle])).note, /did not answer/);
    assert.match((await priceless([rows[0], bundle])).note, /what Steam has now for Chess Club\. Steam shows no price for Big Bundle/);
    assert.equal((await previewWorld({}).line('steam-watch')).text, 'Nothing comes yet: choose "Watch a game" on this page.');
});

test('applications: the last decision is shown; a test never repeats what somebody answered', async () => {
    const last = { request_id: '5', user_id: '100000000000000041', username: 'grace', status: 'REJECTED', actioned_by_id: ADMIN, actioned_by_name: 'ada', applied_at: new Date(Date.now() - 7_200_000), reviewed_at: new Date(), rejection_reason: 'Too young', form_responses: JSON.stringify([{ label: 'Age?', response: 'eleven' }]) };
    const log = [/FROM (logging_config|log_|guild_log)/, [{ guild_id: GUILD }]];
    const w = previewWorld({ rows: [[/FROM guild_join_requests/, [last]], log] });
    const shown = await w.show('join-request');
    assert.match(words(shown), /grace.*Too young.*eleven/);
    assert.match(shown.note, /A test shows you as the one who applied\.$/);
    const { default: def } = await import('../core/post-previews/join-request.js');
    const made = await def.build({ last, asks: true, channelId: NEWS }, { guild: w.guild, user: { id: ADMIN, username: 'ada' }, now: new Date(), test: true });
    assert.doesNotMatch(JSON.stringify(made.message.embeds[0].toJSON()), /grace|eleven/);
    assert.match((await previewWorld({}).line('join-request')).text, /this server does not ask people to apply/);
});

test('event schedules: the timetable of this week as a picture, also before there is an event', async () => {
    const config = { guild_id: GUILD, is_enabled: 1, mode: 'combined', channel_id: NEWS, title: 'Our week', custom_message: null };
    const event = { id: 1, guild_id: GUILD, user_id: ADMIN, category_id: null, title: 'Quiz', start_time: new Date(), end_time: null, recurrence: 'none', all_day: 0, source: 'manual' };
    const world = (events) => previewWorld({ rows: [[/FROM event_schedule_config/, [config]], [/FROM event_schedule_events/, events], [/FROM event_schedule_categories/, []]] });
    const shown = await world([event]).show('timetable', { form: { custom_message: 'This week' } });
    assert.equal(shown.messages[0].content, 'This week');
    assert.match(shown.messages[0].attachments[0].url, /^data:image\/webp;base64,/);
    assert.equal(shown.note, 'Made from your events of this week.');
    assert.equal(shown.line.text, 'Next change: at once when you save here, and about 15 minutes after a member adds or changes an event. It is always the same post, which is changed.');
    const member = await world([event]).show('timetable', { form: { mode: 'per_user' } });
    assert.equal(member.messages[0].content, `<@${ADMIN}>'s event schedule`);
    const empty = await world([]).show('timetable');
    assert.match(empty.note, /^Example: there is no event yet/);
    assert.match(empty.messages[0].attachments[0].url, /^data:/);
    assert.equal(empty.line.text, 'Nothing comes yet: add an event.');
});

test('weather: the message a member gets, sent to whoever asks for the test', async () => {
    const alert = { event: 'Tornado Watch', severity: 'Severe', headline: 'Tornado watch until 9 PM', areas: 'Adams; Boone', description: 'x', instruction: 'Stay inside.', expires_at: new Date(Date.now() + 3_600_000), link: 'https://www.weather.gov' };
    const w = previewWorld({ rows: [[/FROM weather_config/, [{ enabled: 1 }]], [/FROM user_alert_zones/, [{ n: 3 }]], [/FROM weather_alerts/, [alert]]] });
    const shown = await w.show('weather', { form: { enabled: true } });
    assert.deepEqual([shown.messages[0].embeds[0].title, shown.messages[0].embeds[0].color], ['Tornado Watch', 0xFFCC00]);
    assert.match(words(shown), /Stay inside/);
    assert.match(shown.line.text, /^Next alert: when the National Weather Service warns about a place a member saved, only to that member\. 3 members have saved one\.$/);
    await w.test('weather');
    assert.deepEqual([w.sent[0].to, w.wrote], [`dm:${ADMIN}`, []]);
    assert.equal((await previewWorld({}).line('weather')).text, 'Nothing comes yet: switch the alerts on and a member saves a place with /weather check setlocation.');
});

test('modmail: both messages a member gets, with the texts as they stand; a test sends both to whoever asks', async () => {
    const w = previewWorld({ rows: [[/FROM modmail_config/, [{ enabled: 1, greeting_message: 'Hi', close_message: null }]]] });
    const shown = await w.show('modmail', { form: { greeting_message: 'Hello, what can we do?' } });
    assert.deepEqual(shown.messages.map((m) => m.embeds[0].title), ['Conversation opened', 'Conversation closed']);
    assert.match(shown.messages[0].embeds[0].description, /^Hello, what can we do\?\n\n1 message has been sent to the staff of \*\*Test server\*\*/);
    assert.match(shown.messages[1].embeds[0].description, /^This modmail thread has been closed\. Thank you for contacting us\.\n\n\*\*Reason:\*\* /);
    assert.equal(shown.line.text, 'Next message: when a member writes to the bot and chooses this server.');
    await w.test('modmail');
    assert.deepEqual([w.sent.map((m) => m.to), w.wrote], [[`dm:${ADMIN}`, `dm:${ADMIN}`], []]);
    assert.equal((await previewWorld({}).line('modmail')).text, 'Nothing comes yet: switch modmail on.');
});
