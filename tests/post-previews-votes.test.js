/*
 * The previews of polls and giveaways (core/post-previews/votes.js): what is posted at the start, and what comes by itself at the end.
 */
import { previewWorld, NEWS, GUILD, ADMIN } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { endedPost, giveawayPost, noWinnerText, winnersText } from '../core/giveaway-manager.js';

const user = { id: ADMIN, username: 'ada' };

test('a poll: the post as the form stands, and the result it ends with', async () => {
    const w = previewWorld({});
    const form = { question: 'Which game?', options: 'Chess, Go; Checkers', duration: '2h', channel_id: NEWS, hide_results: true, allow_write_in: true };
    const shown = await w.show('poll', { form, user });
    const [post, result] = shown.messages;
    assert.equal(post.embeds[0].title, '📊 Which game?');
    assert.equal(post.embeds[0].footer.text, 'Created by ada');
    assert.deepEqual(post.buttons.map((b) => b.label).slice(0, 3), ['Chess', 'Go', 'Checkers']);
    assert.ok(post.embeds[0].fields.some((f) => /Hidden until the poll ends/.test(f.value)));
    assert.match(result.embeds[0].description, /\*\*Which game\?\*\*\n\n🏆 \*\*Winner:\*\* Chess \(2 votes\)/);
    assert.match(shown.line.text, /^The result: (today|tomorrow) \d\d:\d\d, your server's time, if you start it now\.$/);
    assert.match(shown.note, /The votes in it are made up\. A test posts the first of them\.$/);
    await w.test('poll', { form, user });
    assert.equal(w.sent.length, 1);
    assert.ok(w.sent[0].components.flatMap((r) => r.components).every((c) => c.disabled), 'nobody votes in a test');
    assert.deepEqual(w.wrote, [], 'and no poll is kept');
});

test('a poll: what the form still needs, in the words of the page', async () => {
    const line = async (form) => (await previewWorld({}).line('poll', { form })).text;
    assert.equal(await line({ question: '', options: 'one', channel_id: '' }), 'Nothing comes yet: write a question, give at least two options and choose a channel.');
    assert.equal(await line({ question: 'a', options: 'b, c', duration: '2 hours', channel_id: NEWS }), 'Nothing comes yet: write the duration like 30m, 2h or 1d.');
    assert.equal(await line({ question: 'a', options: 'b, c', channel_id: NEWS }), 'The result: when you end the poll, it has no time limit.');
});

test('an open poll: what would be posted if it ended now', async () => {
    const row = { id: 3, guild_id: GUILD, channel_id: NEWS, question: 'Tea?', options: '["Yes","No"]', votes: '{"1":[0],"2":[1]}', write_in_answers: null, is_active: 1, ends_at: new Date(Date.now() + 3_600_000) };
    const w = previewWorld({ rows: [[/FROM polls WHERE id = \? AND guild_id/, ([id]) => (Number(id) === 3 ? [row] : [])]] });
    const shown = await w.show('poll-end', { id: 3 });
    assert.match(shown.messages[0].embeds[0].description, /\*\*Tie\*\* between Yes, No \(1 vote each\)/);
    assert.equal(shown.note, 'Made from the votes so far.');
    await assert.rejects(w.show('poll-end', { id: 4 }), { status: 404 });
    const hidden = previewWorld({ rows: [[/FROM polls/, [{ ...row, hide_results: 1, votes: JSON.stringify({ 1: [1], 2: [1], 3: [1], 4: [1] }) }]]] });
    const secret = await hidden.show('poll-end', { id: 3 });
    assert.match(secret.note, /^Example: the votes are made up, because this poll hides its results until it ends\.$/);
    await hidden.test('poll-end', { id: 3 });
    assert.doesNotMatch(JSON.stringify([secret.messages, hidden.sent[0].embeds[0].toJSON()]), /4 votes/, 'the real result is told to nobody before the end');
    assert.equal((await previewWorld({ rows: [[/FROM polls/, [{ ...row, is_active: 0 }]]] }).line('poll-end', { id: 3 })).text, 'Nothing comes yet: this poll has ended.');
});

test('a giveaway: the post, the message to the winners and what becomes of the post', async () => {
    const w = previewWorld({});
    const form = { prize: 'A key', winner_count: '2', dur_hours: '1', description: 'Any region', channel_id: NEWS };
    const shown = await w.show('giveaway', { form, user });
    assert.deepEqual(shown.messages.map((m) => m.content || m.embeds[0].description), ['Prize: **A key**\nWinners: **2**\nReact with 🎉 to enter!', `Congratulations <@${ADMIN}>! You won the **A key**!`, `Giveaway has ended.\n\n**Winner(s):** <@${ADMIN}>`]);
    assert.deepEqual([shown.messages[0].reactions, shown.messages[1].reactions], [[{ emoji: '🎉', count: 1 }], []]);
    assert.equal(shown.messages[0].embeds[0].fields[0].value, 'Any region');
    assert.match(shown.line.text, /^The winners: (today|tomorrow) \d\d:\d\d, your server's time, if you start it now\.$/);
    assert.equal((await w.line('giveaway', { form: { prize: '', channel_id: '' } })).text, 'Nothing comes yet: name the prize, set how long it runs and choose a channel.');
    await w.test('giveaway', { form, user });
    assert.deepEqual([w.sent.length, w.wrote], [1, []]);
});

test('the texts of a giveaway are the ones that were always posted', () => {
    assert.equal(winnersText('Cake', '<@1>, <@2>'), 'Congratulations <@1>, <@2>! You won the **Cake**!');
    assert.equal(winnersText('Cake', '<@1>', true), 'A new winner has been drawn! Congratulations <@1>!');
    assert.equal(noWinnerText('Cake', 0), 'The giveaway for **Cake** ended with no entries.');
    assert.equal(noWinnerText('Cake', 3), 'The giveaway for **Cake** has ended. Nobody who entered is still in the server, so there is no winner.');
    const post = giveawayPost(GUILD, { prize: 'Cake', winnerCount: 1, endsAt: new Date(0), host: { displayName: 'Ada', user: { displayAvatarURL: () => 'https://cdn.example/a.png' } } });
    const [ended] = endedPost(post.embeds[0].toJSON(), '<@1>').embeds;
    assert.deepEqual([ended.data.title, ended.data.fields, ended.data.color], ['🎉 GIVEAWAY 🎉', [], 0x95A5A6]);
});
