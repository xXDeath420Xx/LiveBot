import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import PollsManager from '../core/polls-manager.js';
import { applyVote, pollResults } from '../core/poll-votes.js';
import { handlePollWriteInSubmit } from '../interactions/modals/poll_write_in_submit.js';
import { handleResults } from '../commands/community/manage-poll-handler.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * Polls: a new choice replaces the old one, two members voting in the same moment both count, an anonymous poll keeps
 * names off write-in answers, and the results are on the dashboard and in /manage poll results (write-ins included).
 * The fake database keeps one poll row and really holds it between SELECT ... FOR UPDATE and COMMIT.
 */
const G = '200000000000000001', CH = '400000000000000001', MSG = '500000000000000001';
const U = (n) => `30000000000000000${n}`;
const tick = () => new Promise(setImmediate);

let row;
let lock = Promise.resolve();
async function run(sql, p = []) {
    await tick();
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM polls WHERE (message_id|id) = \?/.test(s)) {
        const byMessage = s.includes('message_id');
        const hit = String(p[0]) === String(byMessage ? row.message_id : row.id) && (!s.includes('"active"') || row.status === 'active');
        return [hit ? [{ ...row }] : []];
    }
    const m = /^UPDATE polls SET (.+) WHERE id = \?$/.exec(s);
    if (m) { m[1].split(',').forEach((c, i) => { row[c.trim().split(' ')[0]] = p[i]; }); return [{ affectedRows: 1 }]; }
    throw new Error(`unexpected SQL: ${s.slice(0, 90)}`);
}
const real = { execute: pool.execute, getConnection: pool.getConnection };
pool.execute = run;
pool.getConnection = async () => {
    let release = () => {};
    return {
        beginTransaction: async () => {},
        execute: async (sql, p) => {
            if (/FOR UPDATE/.test(sql)) { const before = lock; lock = new Promise(r => { release = r; }); await before; }
            return run(sql, p);
        },
        commit: async () => release(), rollback: async () => release(), release: () => {},
    };
};
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const poll = (over = {}) => ({
    id: 7, guild_id: G, channel_id: CH, message_id: MSG, creator_id: U(9), question: 'Movie night?', options: JSON.stringify(['Friday', 'Saturday', 'Sunday']),
    votes: null, allow_multiple: 0, anonymous: 0, hide_results: 0, allow_write_in: 0, betting_enabled: 0, write_in_answers: null, ends_at: null, is_active: 1, status: 'active', ...over,
});
const edits = [];
const client = {
    guilds: { cache: new Map([[G, { channels: { cache: new Map([[CH, { messages: { fetch: async () => ({ embeds: [], edit: async (m) => { edits.push(m); } }) } }]]) } }]]) },
    users: { fetch: async (id) => ({ username: `name-${id.at(-1)}` }) },
};
const manager = new PollsManager(client);
client.pollsManager = manager;
async function press(user, option) {
    let said;
    await manager.handleVote({ customId: `poll_vote_${option}`, user: { id: U(user), tag: 'x' }, message: { id: MSG }, deferReply: async () => {}, editReply: async (m) => { said = m; } });
    return typeof said === 'string' ? said : said.content;
}
const votes = () => JSON.parse(row.votes ?? '{}');
test.beforeEach(() => { row = poll(); edits.length = 0; });

test('one choice: another option replaces the vote; the same one changes nothing', async () => {
    assert.match(await press(1, 0), /^Your vote for \*\*Friday\*\* is counted\. Press another option to change it\.$/);
    assert.equal(await press(1, 2), 'Your vote is now **Sunday** instead of **Friday**.');
    assert.deepEqual(votes(), { [U(1)]: [2] });
    const redraws = edits.length;
    assert.match(await press(1, 2), /^You already voted for \*\*Sunday\*\*/);
    assert.equal(edits.length, redraws, 'nothing to redraw');
});

test('more than one choice: pressing a chosen option again takes it back', async () => {
    row = poll({ allow_multiple: 1 });
    await press(1, 0);
    await press(1, 1);
    assert.deepEqual(votes(), { [U(1)]: [0, 1] });
    assert.equal(await press(1, 0), 'Your vote for **Friday** is taken back.');
    await press(1, 1);
    assert.deepEqual(votes(), {}, 'nobody is counted as a voter without a vote');
    assert.deepEqual(applyVote(2, 1, false), { votes: [1], action: 'changed', from: 2 }, 'older rows hold a bare index');
});

test('votes in the same moment all count, and so do write-in answers', async () => {
    await Promise.all([1, 2, 3, 4, 5].map((n) => press(n, n % 3)));
    assert.deepEqual(Object.keys(votes()).sort(), [1, 2, 3, 4, 5].map(U));

    row = poll({ allow_write_in: 1 });
    const send = (n, answer) => handlePollWriteInSubmit({
        customId: 'poll_write_in_submit_7', guildId: G, user: { id: U(n), tag: 'x' }, client, fields: { getTextInputValue: () => answer }, deferReply: async () => {}, editReply: async () => {},
    });
    await Promise.all([send(1, 'Monday'), send(2, 'Tuesday')]);
    await send(1, 'Wednesday');
    assert.deepEqual(JSON.parse(row.write_in_answers).map(w => w.answer), ['Wednesday', 'Tuesday'], 'one answer each, a new one replaces it');
});

test('an answer others have voted for stays what they voted for; a form or a bet from another server finds no poll', async () => {
    let said;
    const send = (n, answer, guildId = G) => handlePollWriteInSubmit({
        customId: 'poll_write_in_submit_7', guildId, user: { id: U(n), tag: 'x' }, client, fields: { getTextInputValue: () => answer }, deferReply: async () => {}, editReply: async (m) => { said = m.content; },
    });
    row = poll({ allow_write_in: 1 });
    await send(1, 'Monday');
    await press(1, 3);
    await send(1, 'Tuesday');
    assert.deepEqual(JSON.parse(row.write_in_answers).map(w => w.answer), ['Tuesday'], 'only their own vote so far');
    await press(2, 3);
    await send(1, 'Something else');
    assert.match(said, /voted for your answer already/);
    assert.deepEqual(JSON.parse(row.write_in_answers).map(w => w.answer), ['Tuesday']);
    await send(3, 'Friday', '200000000000000009');
    assert.match(said, /no longer active/);
    assert.equal(JSON.parse(row.write_in_answers).length, 1);
    row = poll({ betting_enabled: 1, min_bet: 1, max_bet: 10 });
    assert.deepEqual(await manager.placeBet(7, U(1), 0, 5, '200000000000000009'), { success: false, error: 'This poll is no longer active.' });
});

test('a vote for an answer that is not in the poll any more is not counted', async () => {
    assert.match(await press(1, 7), /not in this poll any more/);
    assert.match(await press(1, 'x'), /not in this poll any more/);
    assert.equal(row.votes, null);
});

test('a vote after the poll ended is refused', async () => {
    row = poll({ status: 'ended' });
    assert.match(await press(1, 0), /has ended/);
    assert.equal(row.votes, null);
});

test('an anonymous poll leaves the name off write-in answers', async () => {
    const answers = JSON.stringify([{ user_id: U(4), answer: 'Monday' }]);
    await manager.renderPoll(poll({ write_in_answers: answers }), {});
    await manager.renderPoll(poll({ write_in_answers: answers, anonymous: 1 }), {});
    const [open, anonymous] = edits.map(m => m.embeds[0].toJSON().description);
    assert.match(open, /by name-4/);
    assert.match(anonymous, /Monday/);
    assert.doesNotMatch(anonymous, /name-4/);
});

const ENDED = { status: 'ended', is_active: 0, votes: JSON.stringify({ [U(1)]: [0], [U(2)]: [3], [U(3)]: 3 }), write_in_answers: JSON.stringify([{ user_id: U(4), answer: 'Monday' }]) };

test('results count write-in answers, in the command and for the page', async () => {
    assert.deepEqual(pollResults(poll(ENDED)), {
        voters: 3,
        options: [
            { label: 'Friday', votes: 1, percent: 33, leads: false }, { label: 'Saturday', votes: 0, percent: 0, leads: false },
            { label: 'Sunday', votes: 0, percent: 0, leads: false }, { label: 'Monday', votes: 2, percent: 67, leads: true },
        ],
    });
    assert.deepEqual(pollResults({ options: 'broken' }), { voters: 0, options: [] });
    row = poll(ENDED);
    let said;
    await handleResults({ client, guild: { id: G }, guildId: G, user: { id: U(9), tag: 'x' }, options: { getString: () => MSG }, deferReply: async () => {}, editReply: async (m) => { said = m; } });
    assert.match(said.embeds[0].toJSON().description, /Monday[\s\S]*67% \(2 votes\)/);
});

test('the Polls page shows the results, except while a poll that hides them is still open', () => {
    const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
    const page = (p) => createViewEngine({ viewsDir: views, cache: false })
        .renderFile(path.join(views, 'partials/manage/polls.ejs'), { guild: { id: G }, channels: [{ id: CH, name: 'general', type: 0 }], polls: [{ ...p, results: pollResults(p) }] })
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/\s+/g, ' ');
    assert.match(page(poll(ENDED)), /<summary>Results<\/summary>[\s\S]*class="is-lead"><span>Monday<\/span><span class="pl-share">2 votes, 67%<\/span>/);
    assert.match(page(poll({ votes: ENDED.votes })), /Results so far/);
    assert.doesNotMatch(page(poll({ votes: ENDED.votes, hide_results: 1 })), /pl-share|Results so far/);
    assert.doesNotMatch(page(poll()), /<summary>/, 'nothing to show before the first vote');
});
