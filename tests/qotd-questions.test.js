/*
 * Question of the Day: which question comes next, and that the schedule, "Post one now", /qotd post and the preview all ask the same one
 * (core/qotd-poster.js), what a channel may be changed to (core/qotd-channels.js), and decks (core/qotd-decks.js).
 */
import { ADMIN, BOT, G, GENERAL, GONE, HELPER, NEWS_ROLE, OTHER, OWNER, QUIET, STAFF, TALK, VIP, asked, closeServer, putBack, qotdWorld } from './fixtures/qotd-world.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder } from 'discord.js';

const { nextQuestion, postNow, postQOTD, questionMessage, questionsLeft, roundOf, upcoming } = await import('../core/qotd-poster.js');
const { localParts, nextPostAt, whenText } = await import('../core/qotd-schedule.js');
const { themeColor } = await import('../core/guild-theme.js');
const { createChannel, removeChannel, updateChannel } = await import('../core/qotd-channels.js');
const { applyFeature } = await import('../core/setup-wizard.js');
const { showPost, postLine } = await import('../core/post-previews/index.js');
after(async () => { closeServer(); await putBack(); });

const DAY = 86_400_000;
const at = (s) => new Date(s);

test('the schedule, the button, the command and the preview ask the same question, wherever it comes from', async () => {
    for (const source_mode of ['library', 'deck', 'mixed']) {
        for (const mode of ['random', 'sequential']) {
            const world = async () => {
                const w = await qotdWorld();
                w.library(12);
                const deck = w.deck('Ours', ['Deck one?', 'Deck two?', 'Deck three?', 'Deck four?']);
                w.channel(GENERAL, { source_mode, mode, active_deck_id: deck, last_posted_at: new Date(Date.now() - DAY) });
                return w;
            };
            let w = await world();
            const next = nextPostAt(w.row(GENERAL));
            const { content } = await nextQuestion(w.row(GENERAL), { at: next });
            assert.match(content, source_mode === 'library' ? /^Library question/ : mode === 'sequential' ? /^Deck one/ : /^Deck /);

            const { messages: [shown] } = await showPost(w.guild, 'qotd', { id: GENERAL, form: {}, user: { id: ADMIN } });
            assert.ok(JSON.stringify(shown).includes(content), `${source_mode}, ${mode}: shown on the page`);
            assert.equal(w.posts.length, 0);

            // What the scheduler does when the time has come.
            assert.equal((await postQOTD(w.client, w.row(GENERAL), { at: next })).content, content, `${source_mode}, ${mode}: the schedule`);
            w = await world();
            assert.match(await w.command('post'), /Question posted\nPosted in #general\. The next one comes /);
            assert.equal(asked(w.posts[0]), content, `${source_mode}, ${mode}: /qotd post`);
            w = await world();
            assert.match((await w.call('POST', `/feature-config/qotd/rows/${GENERAL}/post`)).message, /^Posted in #general\. The next one comes /);
            assert.equal(asked(w.posts[0]), content, `${source_mode}, ${mode}: the button`);
            assert.notEqual((await nextQuestion(w.row(GENERAL))).content, content, 'and it does not come again at once');
        }
    }
});

test('/qotd post finds its channel: the one named, the one it is typed in, or the only one', async () => {
    const w = await qotdWorld();
    w.library(5);
    assert.match(await w.command('post'), /No channel asks questions here yet\. Add one with `\/qotd setup channel`/);
    w.channel(GENERAL);
    assert.match(await w.command('post', { channel: STAFF }), /<#1000000000000000\d\d> is not set up for questions\. <#\d+> is\./);
    assert.match(await w.command('post'), /Question posted/, 'typed in #staff, but there is only one');
    w.channel(TALK);
    assert.match(await w.command('post'), new RegExp(`Several channels ask questions here: <#${GENERAL}>, <#${TALK}>\\.`));
    await w.command('post', {}, { channelId: TALK });
    await w.command('post', {}, { channelId: '1', parentId: TALK });
    assert.deepEqual(w.posts.map((p) => p.to), [GENERAL, TALK, TALK], 'in the channel it is typed in, or in its thread');
});

test('nobody has the bot post or ping where they could not', async () => {
    const w = await qotdWorld();
    w.library(5);
    const no = async (cid, who, values = {}) => (await postNow(w.guild, { ...w.channel(cid, values) }, who)).error;
    assert.match(await no(STAFF, ADMIN), /You cannot write in #staff yourself/);
    assert.match(await no(QUIET, ADMIN), /The bot cannot post the question in #quiet: it needs Send Messages and Embed Links there/);
    assert.match(await no(GONE, ADMIN), /The channel is gone/);
    assert.match(await no(GENERAL, HELPER, { ping_role_ids: JSON.stringify([VIP]) }), /You cannot ping "VIP" yourself/);
    assert.equal(w.posts.length, 0);
    assert.equal((await postNow(w.guild, w.channel(TALK, { ping_role_ids: JSON.stringify([VIP, NEWS_ROLE]) }), OWNER)).ok, true);
    assert.equal(w.posts[0].content, `<@&${VIP}> <@&${NEWS_ROLE}>`);
    assert.deepEqual(w.posts[0].allowedMentions.roles, [VIP, NEWS_ROLE]);
});

test('nobody has their own words ping a role they cannot ping, or chooses a channel they cannot write in', async () => {
    const w = await qotdWorld({ config: { default_ping_roles: JSON.stringify([VIP]) } });
    w.library(3);
    const deck = w.deck('Ours', ['One?']), spare = w.deck('Spare', ['Two?']);
    w.channel(GENERAL, { source_mode: 'mixed', active_deck_id: deck, ping_role_ids: JSON.stringify([VIP]) });
    w.db.insert('qotd_suggestions', { guild_id: G, user_id: OTHER, content: 'Hers?', suggestion_type: 'question', created_at: new Date() });
    const no = /You cannot ping "VIP" yourself/, new_ = { channel_id: TALK, source_mode: 'library', schedule_type: 'daily', schedule_time: '09:00', timezone: 'UTC' };
    const ways = [['POST', '/qotd/queue', { channel_id: GENERAL, content: 'Mine?' }], ['POST', `/qotd/decks/${deck}/cards`, { text: 'Mine?' }], ['PUT', '/qotd/cards/1', { content: 'Mine?' }],
        ['POST', '/qotd/suggestions/1/approve', { deck_id: deck }], ['POST', '/feature-config/qotd/rows', new_]];
    for (const [method, path, body] of ways) assert.match((await w.call(method, path, body, HELPER)).error, no, path);
    assert.match((await w.call('POST', '/feature-config/qotd/rows', new_, HELPER)).error, /under "For new channels"/);
    for (const [path, o] of [['card add', { deck_id: deck, content: 'Mine?' }], ['card edit', { card_id: 1, content: 'Mine?' }], ['setup channel', { channel: TALK, schedule: 'daily' }]]) assert.match(await w.command(path, o, { as: HELPER }), no, path);
    assert.deepEqual([w.db.rows('qotd_queue').length, w.db.rows('qotd_cards').map((c) => c.content), w.row(TALK)], [0, ['One?', 'Two?'], null], 'nothing was changed');

    assert.equal((await w.call('POST', `/qotd/decks/${spare}/cards`, { text: 'Mine?' }, HELPER)).ok, true, 'no channel asks from that deck');
    for (const [method, path, body] of ways) assert.equal((await w.call(method, path, body)).error, undefined, `${path}, by somebody who may ping everybody`);
    assert.match(await w.command('setup channel', { channel: STAFF, schedule: 'daily' }), /You cannot write in #staff yourself/);
});

test('a deck is asked through before one comes again, by chance or in its order', async () => {
    const w = await qotdWorld();
    const deck = w.deck('Ours', ['One?', 'Two?', 'Three?', 'Four?']);
    w.channel(GENERAL, { source_mode: 'deck', mode: 'random', active_deck_id: deck });
    w.channel(TALK, { source_mode: 'deck', mode: 'sequential', active_deck_id: deck });
    const round = async (cid, n) => { const out = []; for (let i = 0; i < n; i++) out.push((await postQOTD(w.client, w.row(cid))).content); return out; };
    const all = ['Four?', 'One?', 'Three?', 'Two?'];
    const rounds = [];
    for (let i = 0; i < 4; i++) rounds.push(await round(GENERAL, 4));
    for (const [i, r] of rounds.entries()) {
        assert.deepEqual([...r].sort(), all, `round ${i + 1}`);
        if (i) assert.notEqual(r[0], rounds[i - 1].at(-1), 'it does not start with the one that was just asked');
    }
    assert.deepEqual(await round(TALK, 5), ['One?', 'Two?', 'Three?', 'Four?', 'One?'], 'each channel goes through the deck by itself');
    const ids = (cards, asked) => roundOf(cards.map((card_id) => ({ card_id })), asked).left.map((c) => c.card_id);
    assert.deepEqual([ids([1], [1]), ids([1, 2, 3], [1, 2, 3, 2]), ids([1, 2, 3, 4], [1, 2, 3]), ids([1, 2], [9, 1])], [[1], [1, 3], [4], [2]], 'a deck of one, a second round, a new card, a deleted one');
});

test('a card that is added in the middle of a round joins it, and the others of the round still come', async () => {
    const w = await qotdWorld();
    const deck = w.deck('Ours', ['One?', 'Two?', 'Three?', 'Four?']);
    w.channel(GENERAL, { source_mode: 'deck', mode: 'sequential', active_deck_id: deck });
    for (let i = 0; i < 6; i++) await postQOTD(w.client, w.row(GENERAL));   // one round, and two of the next
    w.db.insert('qotd_cards', { deck_id: deck, position: 5, content: 'Five?' });
    assert.deepEqual((await upcoming(w.row(GENERAL), 4)).map((p) => p.question.content), ['Three?', 'Four?', 'Five?', 'One?']);
    assert.deepEqual((await questionsLeft(w.row(GENERAL))).deck, { left: 3, of: 5 });
});

test('deck first, then the library; a card counts as asked for the no-repeat days', async () => {
    const w = await qotdWorld();
    w.library(6);
    w.channel(GENERAL, { source_mode: 'mixed', mode: 'sequential', active_deck_id: w.deck('Ours', ['One?', 'Two?']) });
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await postQOTD(w.client, w.row(GENERAL)));
    assert.deepEqual(out.map((r) => r.from), ['deck', 'deck', 'library', 'library']);
    assert.equal(new Set(out.map((r) => r.content)).size, 4);
    for (const h of w.db.rows('qotd_history')) await w.db.execute('UPDATE qotd_history SET posted_at = ? WHERE history_id = ?', [new Date(Date.now() - 91 * DAY), h.history_id]);
    assert.equal((await nextQuestion(w.row(GENERAL))).content, 'One?', 'after 90 days the deck starts again');
});

test('the queue comes first, in its order, and the rest is told ahead of time', async () => {
    const w = await qotdWorld();
    w.library(9);
    const deck = w.deck('Ours', ['One?', 'Two?']);
    w.channel(GENERAL, { schedule_time: '09:00:00', timezone: 'Europe/Berlin', last_posted_at: at('2027-01-10T08:00:05Z') });
    const cards = w.db.rows('qotd_cards');
    for (const [i, c] of [cards[1], cards[0]].entries()) w.db.insert('qotd_queue', { channel_id: GENERAL, card_id: c.card_id, position: i + 1 });
    const now = at('2027-01-10T12:00:00Z');   // a Sunday
    const plan = await upcoming(w.row(GENERAL), 5, now);
    assert.deepEqual(plan.map((p) => p.question.from), ['queue', 'queue', 'library', 'library', 'library']);
    assert.deepEqual(plan.map((p) => whenText(p.at, 'Europe/Berlin', now)), ['tomorrow, 09:00', 'Tuesday, 09:00', 'Wednesday, 09:00', 'Thursday, 09:00', 'Friday, 09:00']);
    assert.equal(new Set(plan.map((p) => p.question.content)).size, 5, 'nothing twice');
    const got = [];
    for (const p of plan) got.push((await postQOTD(w.client, w.row(GENERAL), { at: p.at })).content);
    assert.deepEqual(got, plan.map((p) => p.question.content), 'and that is what is asked');
    assert.deepEqual([w.db.rows('qotd_queue'), w.db.rows('qotd_cards').map((c) => c.times_used)], [[], [1, 1]]);
    assert.equal(deck, w.db.rows('qotd_decks')[0].deck_id);
});

test('a library that is used up starts again with the question asked longest ago, and the plan shows it that way', async () => {
    const w = await qotdWorld();
    w.library(4);
    w.channel(GENERAL);
    const first = [];
    for (let i = 0; i < 4; i++) {
        first.push((await postQOTD(w.client, w.row(GENERAL))).content);
        const [last] = w.db.rows('qotd_history').slice(-1);
        await w.db.execute('UPDATE qotd_history SET posted_at = ? WHERE history_id = ?', [new Date(Date.now() - (10 - i) * DAY), last.history_id]);
    }
    assert.equal(new Set(first).size, 4);
    const plan = await upcoming(w.row(GENERAL), 6);
    assert.deepEqual(plan.map((p) => p.question.content), [...first, ...first].slice(0, 6), 'in the order they were asked, not one of them six times');
    assert.equal((await postQOTD(w.client, w.row(GENERAL))).content, first[0]);
});

test('a poll when the channel asks polls and Discord takes it, else the question with its answers', async () => {
    const poll = { content: 'Tea or coffee?', answers: ['Tea', 'Coffee'] }, row = { guild_id: G, post_format: 'poll', poll_duration_hours: 48, poll_multiselect: 1 };
    assert.deepEqual(questionMessage(row, poll).poll, { question: { text: 'Tea or coffee?' }, answers: [{ text: 'Tea' }, { text: 'Coffee' }], duration: 48, allowMultiselect: true });
    for (const [r, q] of [[{ ...row, post_format: 'question' }, poll], [row, { ...poll, answers: ['Tea', 'x'.repeat(56)] }], [row, { ...poll, content: 'x'.repeat(301) }]]) {
        const m = questionMessage(r, q);
        assert.equal(m.poll, undefined);
        assert.match(m.embeds[0].data.description, /\n- Tea\n- /, 'the answers are there to read');
    }
    assert.equal(questionMessage(row, { content: 'Open?', answers: [] }).embeds[0].data.description, 'Open?');
    assert.equal(questionMessage(row, { content: 'x', answers: [], imageUrl: 'not a link' }).embeds[0].data.image, undefined, 'a bad link does not stop the post');
});

test('a question without a colour of its own uses the server theme', async () => {
    const colour = (embed_color) => questionMessage({ guild_id: G, embed_color }, { content: 'x', answers: [] }).embeds[0].data.color;
    assert.equal(colour(null), new EmbedBuilder().setColor(themeColor(G)).data.color);
    assert.equal(colour('#112233'), 0x112233);
});

test('thread and pin: a thread under each, and the new pin takes the place of the old', async () => {
    const w = await qotdWorld();
    w.library(3);
    w.channel(GENERAL, { thread_enabled: 1, pin_message: 1, timezone: 'Asia/Tokyo' });
    for (let i = 0; i < 2; i++) await postQOTD(w.client, w.row(GENERAL));
    assert.deepEqual(w.posts.map((p) => p.pinned), [false, true]);
    assert.match(w.posts[0].thread, /^Discussion: \d{1,2} [A-Z][a-z]+$/);
    assert.equal(w.db.rows('qotd_history')[0].thread_id, `9${w.posts[0].id}`);
});

test('what goes wrong after the post does not make the bot post again', async () => {
    const w = await qotdWorld();
    w.library(3);
    w.channel(GENERAL, { last_posted_at: null });
    const { default: pool } = await import('../utils/db.js');
    const run = pool.execute;
    pool.execute = async (sql, p) => { if (/INTO qotd_history/.test(sql)) throw new Error('disk full'); return run(sql, p); };
    assert.equal((await postQOTD(w.client, w.row(GENERAL))).success, false);
    assert.equal(w.posts.length, 1);
    assert.ok(w.row(GENERAL).last_posted_at instanceof Date);
});

test('a new channel, another time and switching on again wait for the next time; a change of the title does not', async () => {
    const w = await qotdWorld({ timezone: 'Europe/Berlin' });
    const made = await createChannel(G, GENERAL);
    assert.deepEqual([made.created, made.row.timezone, made.row.schedule_time], [true, 'Europe/Berlin', '09:00:00'], 'on the clock of the server');
    const set = () => w.row(GENERAL).schedule_set_at;
    assert.equal(set(), null, 'its own start counts: created_at');
    await updateChannel(G, GENERAL, { embed_title: 'Hello', enabled: true, schedule_time: '9:00' });
    assert.equal(set(), null);
    await updateChannel(G, GENERAL, { schedule_time: '8:00' });
    assert.ok(set() instanceof Date);
    await w.db.execute('UPDATE qotd_channels SET schedule_set_at = NULL, enabled = 0 WHERE channel_id = ?', [GENERAL]);
    await updateChannel(G, GENERAL, { enabled: true });
    assert.ok(set() instanceof Date);

    // The switch of the server: off for a while, then on.
    await w.db.execute('UPDATE qotd_channels SET schedule_set_at = NULL WHERE channel_id = ?', [GENERAL]);
    assert.equal((await w.call('PUT', '/feature-config/qotd', { enabled: false })).success, true);
    assert.equal(set(), null);
    assert.match((await w.call('PUT', '/feature-config/qotd', { enabled: true })).message, /Each channel asks at its next time\.$/);
    assert.ok(set() instanceof Date);

    const before = await qotdWorld({ timezone: 'UTC-7' });
    assert.equal((await createChannel(G, GENERAL)).row.timezone, 'UTC', 'an old fixed offset is no timezone');
    await applyFeature(G, 'qotd', { channelId: TALK });
    assert.deepEqual(before.db.rows('qotd_channels').map((r) => [r.channel_id, r.source_mode, r.mode]), [[GENERAL, 'library', 'random'], [TALK, 'library', 'random']], 'the setup wizard makes the same');
});

test('what a channel cannot be changed to, in plain words', async () => {
    const w = await qotdWorld();
    w.library(3);
    w.channel(GENERAL);
    const other = w.deck('Theirs', ['Secret?'], OTHER);
    const why = async (patch) => (await updateChannel(G, GENERAL, patch)).error;
    assert.equal(await why({ schedule_type: 'weekly' }), 'A weekly schedule needs at least one day.');
    assert.equal(await why({ schedule_type: 'custom' }), 'A custom schedule needs an interval.');
    assert.equal(await why({ source_mode: 'deck' }), 'Choose a deck, or take the questions from the library.');
    assert.equal(await why({ source_mode: 'deck', active_deck_id: other }), 'That deck is not there any more. Choose another one.');
    assert.equal(await why({ theme_blocklist: ['topic-0', 'topic-1', 'topic-2'] }), 'Leave at least one topic of the library in.');
    assert.match(await why({ timezone: 'Mars/Base' }), /"Mars\/Base" is not a timezone/);
    assert.equal((await updateChannel(G, TALK, { enabled: true })).error, 'That channel is not set up for questions on this server.');
    assert.equal((await updateChannel(OTHER, GENERAL, { enabled: false })).ok, false, 'not from another server');
    assert.equal((await updateChannel(G, GENERAL, { theme_blocklist: ['topic-0'], schedule_type: 'weekly', schedule_days: ['monday'] })).ok, true);
    assert.equal((await createChannel(G, TALK, { schedule_type: 'custom' })).ok, false);
    assert.equal(w.row(TALK), null, 'a channel that could not be set up is not left behind');
    assert.equal(await removeChannel(OTHER, GENERAL), false);
    assert.equal(await removeChannel(G, GENERAL), true);
});

test('the preview: the form as it stands, when the next one comes or what is missing, and no deck of another server', async () => {
    const w = await qotdWorld();
    w.library(6);
    const ours = w.deck('Ours', ['Our own?']), empty = w.deck('Empty', []), theirs = w.deck('Theirs', ['Their secret?'], OTHER);
    w.channel(GENERAL, { timezone: 'Europe/Berlin', last_posted_at: new Date() });
    const line = async (form = {}) => (await showPost(w.guild, 'qotd', { id: GENERAL, form, user: { id: ADMIN } })).line.text;
    const show = async (form = {}) => JSON.stringify(await showPost(w.guild, 'qotd', { id: GENERAL, form, user: { id: ADMIN } }));
    assert.match((await postLine(w.guild, 'qotd', { id: GENERAL })).line.text, /^Next post: tomorrow, 09:00\.$/);
    assert.match(await line({ timezone: 'Asia/Tokyo' }), /, 09:00 \(Asia\/Tokyo\)\.$/);
    // A time that is over for today, chosen now, waits for tomorrow, as it will when it is saved.
    const minutes = localParts(new Date(), 'Europe/Berlin').minute;
    await w.db.execute('UPDATE qotd_channels SET last_posted_at = NULL WHERE channel_id = ?', [GENERAL]);
    if (minutes > 1) assert.equal(await line({ schedule_time: '00:01' }), 'Next post: tomorrow, 00:01.');
    await w.db.execute('UPDATE qotd_channels SET last_posted_at = NOW() WHERE channel_id = ?', [GENERAL]);
    assert.match(await show({ source_mode: 'deck', active_deck_id: String(ours), embed_title: 'QOTD', ping_role_ids: [VIP] }), /Our own\?.*QOTD|QOTD.*Our own\?/);
    assert.equal(await line({ enabled: false }), 'Nothing comes yet: switch the channel on.');
    assert.equal(await line({ source_mode: 'deck', active_deck_id: '' }), 'Nothing comes yet: choose a deck, or take the questions from the library.');
    assert.equal(await line({ source_mode: 'deck', active_deck_id: String(empty) }), 'Nothing comes yet: its deck has no questions yet, add some to it.');
    const other = await show({ source_mode: 'deck', active_deck_id: String(theirs) });
    assert.doesNotMatch(other, /Their secret/);
    assert.match(await line({ schedule_type: 'weekly', schedule_days: [] }), /choose a day/);
    assert.match(await line({ schedule_type: 'custom', custom_interval_minutes: '' }), /say after how many minutes/);
    assert.equal(w.posts.length, 0);
    assert.equal(w.db.rows('qotd_history').length, 0);
});

test('decks from Discord: made, filled, chosen, looked at, changed and deleted', async () => {
    const w = await qotdWorld();
    w.library(4);
    w.channel(GENERAL);
    assert.match(await w.command('deck create', { name: 'Movies', type: 'question' }), /\*\*Movies\*\* has the number 1/);
    assert.match(await w.command('card add', { deck_id: 1, content: 'Best film?' }), /It is number 1 in \*\*Movies\*\*/);
    assert.match(await w.command('card add', { deck_id: 1, content: 'x', image_url: 'javascript:alert(1)' }), /The picture has to be a link that starts with https/);
    assert.match(await w.command('deck select', { deck_id: 1 }), /Deck chosen\n<#\d+>: Every day at 09:00 \(UTC\)\. The next question comes .*\nFrom the deck \*\*Movies\*\* \(1 of 1 left\)\./);
    assert.equal(w.row(GENERAL).source_mode, 'deck', 'a chosen deck is asked');
    assert.match(await w.command('deck list'), /\*\*1\. Movies\*\*: 1 question$/);
    assert.match(await w.command('card edit', { card_id: 1, content: 'Worst film?' }), /Worst film\?/);
    assert.match(await w.command('card view', { deck_id: 1 }), /Movies: 1 question\n\*\*1\.\*\* Worst film\?/);
    assert.match(await w.command('library preview', { days: 1 }), /What comes next[\s\S]*Worst film\?/);
    assert.match(await w.command('view'), /From the deck \*\*Movies\*\*[\s\S]*Last question: Never/);
    const theirs = w.deck('Theirs', ['Secret?'], OTHER);
    for (const [path, o] of [['card add', { deck_id: theirs, content: 'x' }], ['card edit', { card_id: 2, content: 'x' }], ['card delete', { card_id: 2 }], ['card view', { deck_id: theirs }], ['deck select', { deck_id: theirs }], ['deck shuffle', { deck_id: theirs }], ['deck delete', { deck_id: theirs }]]) {
        assert.match(await w.command(path, o), /That did not work/, path);
    }
    assert.equal(w.db.rows('qotd_cards').find((c) => c.deck_id === theirs).content, 'Secret?');
    assert.match(await w.command('deck delete', { deck_id: 1 }), /\*\*Movies\*\* and its questions are gone\. Questions in <#\d+> come from the library now\./);
    assert.deepEqual([w.row(GENERAL).source_mode, w.row(GENERAL).active_deck_id], ['library', null]);
    assert.match(await w.command('library themes', { mute: 'topic-1, nope' }), /There is no topic called `nope`/);
    assert.match(await w.command('library themes', { mute: 'topic-1' }), /Topics left out/);
    assert.match(await w.command('library stats'), /\d questions for this server \(as <#\d+> is set\)/);
    assert.match(await w.command('setup appearance'), /Name at least one of/);
    assert.match(await w.command('setup channel', { channel: TALK, schedule: 'weekly' }), /Add `days`, for example `days: monday`/);
    assert.match(await w.command('setup channel', { channel: TALK, schedule: 'custom', interval: 6 }), /Question of the Day is set up\n<#\d+>: Every 6 hours\. The next question comes /);
    assert.equal(BOT.length, 18);
});
