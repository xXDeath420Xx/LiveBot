import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPollData, pollFields, buildPayload, validatePostInput, payloadIsEmpty, nextRunAfterSkipping } from '../core/scheduled-announcements-manager.js';

const guild = {
    id: '100000000000000001',
    channels: { cache: new Map([['200000000000000002', { type: 0 }]]) },
    roles: { cache: new Map([['300000000000000003', {}]]) },
};
const weekly = { mode: 'days', days: [5, 6], time: '18:00' };
const poll = { question: 'What are we doing this weekend?', answers: 'Movie night\nGame night\n\nKaraoke ', hours: '12', multi: 'on' };

test('buildPollData: answers one per line, blanks dropped, defaults to 24 hours and one answer', () => {
    assert.deepEqual(buildPollData(poll).poll, { question: 'What are we doing this weekend?', answers: ['Movie night', 'Game night', 'Karaoke'], hours: 12, multi: true });
    assert.deepEqual(buildPollData({ question: 'Q', answers: ['A', 'B'] }).poll, { question: 'Q', answers: ['A', 'B'], hours: 24, multi: false });
    assert.deepEqual(buildPollData(null), { poll: null });
});

test('buildPollData: refuses what Discord would refuse', () => {
    assert.match(buildPollData({ question: '', answers: 'A\nB' }).error, /question/);
    assert.match(buildPollData({ question: 'Q', answers: 'A' }).error, /two answers/);
    assert.match(buildPollData({ question: 'Q', answers: Array.from({ length: 11 }, (_, i) => `A${i}`) }).error, /at most 10/);
    assert.match(buildPollData({ question: 'Q', answers: ['A', 'x'.repeat(56)] }).error, /55/);
    assert.match(buildPollData({ question: 'Q', answers: ['Movie', 'movie'] }).error, /same/);
    assert.match(buildPollData({ question: 'Q', answers: 'A\nB', hours: 169 }).error, /168/);
    assert.match(buildPollData({ question: 'x'.repeat(301), answers: 'A\nB' }).error, /300/);
});

test('validatePostInput: a poll needs no text, and is stored as poll_data', () => {
    const r = validatePostInput({ channel_id: '200000000000000002', message_content: '', poll, ping_role_id: '300000000000000003', schedule: weekly }, guild, 'America/New_York');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.row.schedule_type, 'weekly');
    assert.deepEqual(JSON.parse(r.row.poll_data).answers, ['Movie night', 'Game night', 'Karaoke']);
    assert.equal(r.row.embed_data, null);
});

test('validatePostInput: an embed and a poll together are refused, and a bad poll explains why', () => {
    const both = validatePostInput({ channel_id: '200000000000000002', poll, embed: { title: 'Hi' }, schedule: weekly }, guild, 'UTC');
    assert.match(both.error, /embed or a poll/);
    const bad = validatePostInput({ channel_id: '200000000000000002', poll: { question: 'Q', answers: 'A' }, schedule: weekly }, guild, 'UTC');
    assert.match(bad.error, /two answers/);
});

test('buildPayload: the ping and text, then the poll; only the ping notifies', () => {
    const p = buildPayload({ message_content: 'Vote for Friday!', ping_role_id: '300000000000000003', poll_data: JSON.stringify(buildPollData(poll).poll) });
    assert.equal(p.content, '<@&300000000000000003> Vote for Friday!');
    assert.deepEqual(p.allowedMentions.roles, ['300000000000000003']);
    assert.deepEqual(p.poll.question, { text: 'What are we doing this weekend?' });
    assert.deepEqual(p.poll.answers, [{ text: 'Movie night' }, { text: 'Game night' }, { text: 'Karaoke' }]);
    assert.equal(p.poll.duration, 12);
    assert.equal(p.poll.allowMultiselect, true);
    assert.equal(p.embeds, undefined);
    // No poll: the old message shape.
    assert.equal(buildPayload({ message_content: 'Hi' }).poll, undefined);
});

test('pollFields: round trip, and junk reads as no poll', () => {
    assert.deepEqual(pollFields(JSON.stringify({ question: 'Q', answers: ['A', 'B'], hours: 6, multi: false })), { question: 'Q', answers: ['A', 'B'], hours: 6, multi: false });
    assert.equal(pollFields('not json'), null);
    assert.equal(pollFields(null), null);
});

test('payloadIsEmpty: a poll with no text is not empty (Send now crashed on it: no embeds list)', () => {
    // Otter Nonsense's first one: a poll, no text, no ping.
    const row = { message_content: '', ping_role_id: null, poll_data: JSON.stringify({ question: 'Friday Night', answers: ['Karaoke', 'VR Games'], hours: 72, multi: true }) };
    const p = buildPayload(row);
    assert.equal(p.content, undefined);
    assert.equal(payloadIsEmpty(p), false);
    assert.equal(payloadIsEmpty(buildPayload({ message_content: 'Hi' })), false);
    assert.equal(payloadIsEmpty(buildPayload({ message_content: '', embed_data: JSON.stringify({ title: 'T' }) })), false);
    assert.equal(payloadIsEmpty(buildPayload({ message_content: '' })), true);
});

// "Send now" in place of the next post (a poll posted early must not post again at its time).
const tuesdayPoll = { enabled: 1, schedule_type: 'weekly', schedule_value: '2 21:00', next_run: new Date('2026-12-16T02:00:00Z'), end_at: null };

test('nextRunAfterSkipping: a weekly poll moves on to the same time next week', () => {
    assert.equal(nextRunAfterSkipping(tuesdayPoll, 'America/New_York').toISOString(), '2026-12-23T02:00:00.000Z');
});

test('nextRunAfterSkipping: an interval keeps its rhythm from the post it replaced', () => {
    const row = { enabled: 1, schedule_type: 'interval', schedule_value: '1440', next_run: new Date('2026-12-16T09:00:00Z'), end_at: null };
    assert.equal(nextRunAfterSkipping(row, 'UTC').toISOString(), '2026-12-17T09:00:00.000Z');
});

test('nextRunAfterSkipping: null when the replaced post was the last one', () => {
    assert.equal(nextRunAfterSkipping({ ...tuesdayPoll, schedule_type: 'once', schedule_value: '2026-12-16T02:00:00Z' }, 'UTC'), null);
    assert.equal(nextRunAfterSkipping({ ...tuesdayPoll, end_at: new Date('2026-12-20T00:00:00Z') }, 'America/New_York'), null);
});

test('nextRunAfterSkipping: undefined when nothing is scheduled to replace', () => {
    assert.equal(nextRunAfterSkipping({ ...tuesdayPoll, enabled: 0 }, 'UTC'), undefined);
    assert.equal(nextRunAfterSkipping({ ...tuesdayPoll, next_run: null }, 'UTC'), undefined);
    assert.equal(nextRunAfterSkipping(null, 'UTC'), undefined);
});
