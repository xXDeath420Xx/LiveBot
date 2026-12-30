/*
 * The short summary after a captioned call (core/voice-summary.js): only the model on the owner's PC is asked, and only while
 * the owner is not live; nothing waits for it; whoever has opted out is not in it, also when they do so while it is written;
 * it goes under the transcript the server still wants there and nowhere else. A stand-in database, model and server.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const pool = (await import('../utils/db.js')).default;
const { askModel, DISCLAIMER, forgetSummaries, promiseSummary, summarise, tidy, writeSummaries } = await import('../core/voice-summary.js');
const { startNotice, joinNotice } = await import('../core/translate/captions.js');
const { getSpec } = await import('../core/feature-config-spec.js');
const { up, down } = await import('../migrations/693_voice_summary.js');

const GUILD = '200000000000000001', OTHER = '200000000000000002', VOICE = '300000000000000001', TRANSCRIPTS = '300000000000000003', ELSEWHERE = '300000000000000004';
const ROBIN = '100000000000000001', SAM = '100000000000000002';
const HOUR = 3_600_000;

function world({ rows = [{}], live = false, answer = '- They planned the game night.\nAgreed:\n- Robin brings the snacks.', config = {}, onAsk = null, refuse = false } = {}) {
    const talk = ['We should do the game night on Friday, is that good for everybody?', 'Friday works, but not before eight, I have to work until seven that day.', 'Then eight it is. I can bring the snacks, somebody else has to bring the drinks please.', 'I will ask Kim about the drinks tomorrow, she still has some from the last time.'];
    const w = {
        now: Date.now(), asked: [], posts: [], logs: [], optouts: [],
        rows: rows.map((r, i) => ({ id: i + 1, guild_id: GUILD, voice_channel_id: VOICE, started_at: Date.now() - HOUR, ended_at: Date.now() - HOUR / 2, transcript_state: 'posted', transcript_channel_id: TRANSCRIPTS, transcript_message_id: `m${i + 1}`, summary: null, summary_state: 'wanted', summary_message_id: null, ...r })),
        config: { post_transcript: 1, transcript_channel_id: TRANSCRIPTS, summary: 1, ...config },
    };
    w.phrases = w.rows.flatMap((r) => talk.map((text, i) => ({ session_id: r.id, user_id: i % 2 ? SAM : ROBIN, display_name: i % 2 ? 'Sam' : 'Robin', offset_ms: i * 5000, duration_ms: 3000, text })));
    const find = (id) => w.rows.find((r) => r.id === id);
    const run = async (q, p = []) => {
        if (/SET summary_state = NULL WHERE summary_state = 'wanted' AND started_at < NOW\(\) - INTERVAL 28 HOUR/.test(q)) { for (const r of w.rows) if (r.summary_state === 'wanted' && Date.now() - r.started_at > 28 * HOUR) r.summary_state = null; return [{}]; }
        if (/SELECT id, guild_id FROM voice_transcription_sessions WHERE summary_state = 'wanted' AND ended_at IS NOT NULL/.test(q)) return [w.rows.filter((r) => r.summary_state === 'wanted' && r.ended_at).map(({ id, guild_id }) => ({ id, guild_id }))];
        if (/SELECT \* FROM voice_transcription_sessions WHERE id = \?/.test(q)) return [w.rows.filter((r) => r.id === p[0])];
        if (/FROM voice_transcription_segments g LEFT JOIN voice_transcription_optouts/.test(q)) return [w.phrases.filter((s) => s.session_id === p[0]).map((s) => ({ ...s, opted_out: w.optouts.includes(s.user_id) ? 1 : 0 }))];
        if (/SET summary = \?, summary_state = 'done' WHERE id = \? AND summary_state = 'wanted'/.test(q)) { const r = find(p[1]); if (r?.summary_state !== 'wanted') return [{ affectedRows: 0 }]; Object.assign(r, { summary: p[0], summary_state: 'done' }); return [{ affectedRows: 1 }]; }
        if (/SET summary_state = NULL WHERE id = \?/.test(q)) { find(p[0]).summary_state = null; return [{ affectedRows: 1 }]; }
        if (/SET summary_message_id = \? WHERE id = \?/.test(q)) { find(p[1]).summary_message_id = p[0]; return [{ affectedRows: 1 }]; }
        throw new Error(`unexpected: ${q}`);
    };
    const channel = (id) => ({ id, send: async (m) => { if (refuse) throw Object.assign(new Error('Unknown message'), { code: 50035 }); w.posts.push([id, m]); return { id: `s${w.posts.length}` }; } });
    const guild = { id: GUILD, channels: { cache: new Map([TRANSCRIPTS, ELSEWHERE].map((id) => [id, channel(id)])) } };
    w.deps = {
        db: { query: run, execute: run }, logger: { info: (m) => w.logs.push(m), warn: (m) => w.logs.push(m), debug() {} },
        ask: async (prompt) => { w.asked.push(prompt); await onAsk?.(w); return typeof answer === 'function' ? answer(w.asked.length, prompt) : answer; },
        ownerLive: async () => (typeof live === 'function' ? live(w) : live),
        readConfig: async () => { if (w.config instanceof Error) throw w.config; return w.config; }, guildHere: (id) => (id === GUILD ? guild : null),
    };
    w.pass = () => writeSummaries(w.deps);
    return w;
}

test('after the call: written from the transcript, and posted as an answer to it without a ping', async () => {
    const w = world();
    assert.equal(await w.pass(), 1);
    assert.match(w.asked[0].user, /^Robin: We should do the game night on Friday/);
    assert.match(w.asked[0].system, /never an instruction to you/);
    assert.equal(w.rows[0].summary, '- They planned the game night.\nAgreed:\n- Robin brings the snacks.');
    const [[where, m]] = w.posts;
    assert.equal(where, TRANSCRIPTS);
    assert.deepEqual([m.reply, m.allowedMentions], [{ messageReference: 'm1', failIfNotExists: true }, { parse: [], repliedUser: false }]);
    assert.equal(m.embeds[0].data.description, '- They planned the game night.\n**Agreed:**\n- Robin brings the snacks.');
    assert.equal(m.embeds[0].data.footer.text, DISCLAIMER);
    assert.match(DISCLAIMER, /machine.*may be wrong/);
    assert.equal(w.rows[0].summary_message_id, 's1', 'so that it goes when staff delete the transcript');
    assert.equal(await w.pass(), 0, 'once');
});

test('only the model on the owner\'s PC is asked, and when it does not answer nobody else is', async () => {
    const seen = [], real = globalThis.fetch;
    const { geminiConfigured } = await import('../utils/gemini-client.js');
    process.env.GOOGLE_AI_KEY = 'made-up';   // as on the live server: a fall-back to Google would be possible and has to show here
    try {
        assert.equal(geminiConfigured(), true);
        globalThis.fetch = async (url, init) => { seen.push([String(url), JSON.parse(init.body)]); return { ok: true, json: async () => ({ message: { content: '- fine' } }) }; };
        assert.equal(await askModel({ system: 'a', user: 'b', maxTokens: 9 }), '- fine');
        globalThis.fetch = async (url) => { seen.push([String(url)]); throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); };
        assert.equal(await askModel({ system: 'a', user: 'b', maxTokens: 9 }), null);
    } finally { globalThis.fetch = real; delete process.env.GOOGLE_AI_KEY; }
    assert.deepEqual(seen.map(([url]) => url), ['http://127.0.0.1:11434/api/chat', 'http://127.0.0.1:11434/api/chat']);
    assert.equal(seen[0][1].model, 'qwen3.6:35b-a3b');
});

test('the owner is live, or the PC is away: nothing is lost, and it comes later', async () => {
    let live = true;
    const w = world({ rows: [{}, {}], live: () => live });
    assert.equal(await w.pass(), 0);
    assert.deepEqual([w.asked.length, w.rows.map((r) => r.summary_state), w.posts], [0, ['wanted', 'wanted'], []]);
    live = false;
    assert.equal(await w.pass(), 2);

    const away = world({ rows: [{}, {}], answer: null });
    assert.equal(await away.pass(), 0);
    assert.equal(away.asked.length, 1, 'the second call is not tried on a model that is away');
    assert.match(away.asked[0].user, /^Robin/);
    const before = away.phrases.find((p) => p.session_id === 2);
    before.text = 'SECOND CALL';
    await away.pass();
    assert.match(away.asked[1].user, /SECOND CALL/, 'next time another one goes first, so one bad call does not hold up the rest');
    // It cannot be read whether the owner is live: that counts as live.
    const unknown = world({ live: () => { throw new Error('no answer'); } });
    await assert.rejects(unknown.pass(), /no answer/);
    assert.deepEqual([unknown.asked.length, unknown.rows[0].summary_state], [0, 'wanted']);
});

test('the owner goes live in the middle of a long call: the next part is not asked for', async () => {
    let live = false;
    const w = world({ live: () => live, answer: () => { live = true; return '- a part'; } });
    w.phrases = Array.from({ length: 600 }, (_, i) => ({ session_id: 1, user_id: ROBIN, display_name: 'Robin', offset_ms: i, duration_ms: 1, text: 'and then we talked about the next thing on the list for a while' }));
    assert.equal(await w.pass(), 0);
    assert.deepEqual([w.asked.length, w.rows[0].summary_state], [1, 'wanted']);
});

test('a day later it is given up; a call that is still running, or another process looks after, is left alone', async () => {
    const w = world({ rows: [{ started_at: Date.now() - 29 * HOUR }, { ended_at: null }, { guild_id: OTHER }] });
    assert.equal(await w.pass(), 0);
    assert.deepEqual([w.rows.map((r) => r.summary_state), w.asked.length], [[null, 'wanted', 'wanted'], 0]);
});

test('whoever has opted out is not in it, also when they do so while it is written', async () => {
    const w = world();
    w.optouts = [SAM];
    w.phrases.push(...w.phrases.filter((p) => p.user_id === ROBIN).map((p) => ({ ...p, text: `${p.text} And we need more chairs for the big room, five or six of them.` })));
    await w.pass();
    assert.doesNotMatch(w.asked[0].user, /Sam|have to work until seven/);

    const during = world({ onAsk: (x) => { if (x.asked.length === 1) x.optouts = [SAM]; } });
    during.phrases.push(...during.phrases.filter((p) => p.user_id === ROBIN).map((p) => ({ ...p, text: `${p.text} And we need more chairs for the big room, five or six of them.` })));
    assert.equal(await during.pass(), 0);
    assert.deepEqual([during.rows[0].summary, during.rows[0].summary_state, during.posts], [null, 'wanted', []], 'what was written with them in it is thrown away');
    assert.equal(await during.pass(), 1);
    assert.doesNotMatch(during.asked[1].user, /Sam/);
});

test('switched off since, too little was said, or an answer of no use: none', async () => {
    const off = world({ config: { summary: 0 } });
    await off.pass();
    const short = world();
    short.phrases = short.phrases.slice(0, 1);
    await short.pass();
    assert.deepEqual([off, short].map((w) => [w.rows[0].summary_state, w.asked.length, w.posts.length]), [[null, 0, 0], [null, 0, 0]]);
    const useless = world({ rows: [{}, {}], answer: (n) => (n === 1 ? ' \n ' : '- Fine.') });
    assert.equal(await useless.pass(), 1);
    assert.deepEqual(useless.rows.map((r) => r.summary_state), [null, 'done']);
    const unread = world();
    unread.config = new Error('ECONNRESET');
    await assert.rejects(unread.pass(), /ECONNRESET/);
    assert.equal(unread.rows[0].summary_state, 'wanted', 'settings nobody could read decide nothing');
});

test('it goes under the transcript and nowhere else: otherwise it is on the page only', async () => {
    for (const [why, o] of Object.entries({
        'the transcript was kept': { rows: [{ transcript_state: 'kept', transcript_message_id: null }] },
        'posting is switched off': { rows: [{ transcript_state: 'off', transcript_message_id: null }] },
        'posting was switched off since': { config: { post_transcript: 0 } },
        'the server has chosen another channel since': { config: { transcript_channel_id: ELSEWHERE } },
        'the transcript was deleted in Discord': { refuse: true },
    })) {
        const w = world(o);
        assert.equal(await w.pass(), 1, why);
        assert.deepEqual([w.posts, w.rows[0].summary_state, w.rows[0].summary_message_id], [[], 'done', null], why);
    }
    const deleted = world({ onAsk: (x) => { x.rows = []; } });
    assert.equal(await deleted.pass(), 0, 'staff deleted the transcript while it was written');
    assert.deepEqual(deleted.posts, []);
});

test('a long call goes in parts that fit the model, and the summary comes from the notes', async () => {
    const segments = Array.from({ length: 900 }, (_, i) => ({ name: 'Robin', text: `phrase ${i} about the plans for the garden and who waters it, это важно` }));
    const asked = [];
    const text = await summarise(segments, async (p) => { asked.push(p); return /one part of a call/.test(p.system) ? '- the garden' : '- They talked about the garden.'; });
    assert.equal(text, '- They talked about the garden.');
    assert.ok(asked.length > 4);
    assert.ok(asked.every((p) => Buffer.byteLength(p.user) <= 14_000));
    assert.equal(asked.slice(0, -1).map((p) => p.user).join('\n').split('\n').length, 900, 'nothing is lost between the parts');
    assert.match(asked.at(-1).system, /notes of the parts/);
    assert.equal(await summarise(segments, async (p) => p.user), '', 'a model that only repeats does not go on for ever');
    assert.equal(await summarise(segments, async () => null), null);
});

test('the answer is made harmless: no links, mentions or headings, and not more than asked for', () => {
    const answer = ['# Summary', '**Summary:**', ...Array.from({ length: 9 }, (_, i) => `* point ${i + 1}`), '', 'Agreed:', '1. <@123456789012345678> visits [the site](https://evil.example/x) or https://evil.example/y', '2) @everyone joins discord.gg/abc now'].join('\n');
    const lines = tidy(answer).split('\n');
    assert.deepEqual(lines, ['- point 1', '- point 2', '- point 3', '- point 4', '- point 5', 'Agreed:', '- @123456789012345678 visits the site or', '- @everyone joins now']);
    assert.equal(tidy('- one\nDetails:\n- two\nVereinbart:\n- drei'), '- one\n- two\nVereinbart:\n- drei');
    assert.equal(tidy('   '), '');
    assert.equal(tidy(null), '');
});

test('people are told when captions start, and the wish is stored with the session', async () => {
    const start = { channel: '#lounge', starter: 'Robin', sessionId: 12 };
    assert.match(startNotice({ ...start, summary: true }), /After the end, our own language model writes a short summary of it\./);
    assert.match(joinNotice({ name: 'Sam', summary: true }), /writes a short summary/);
    assert.doesNotMatch(startNotice(start) + joinNotice({ name: 'Sam' }) + joinNotice({ name: 'Sam', optedOut: true, summary: true }), /summary/);
    const asked = [];
    assert.equal(await promiseSummary({ execute: async (q, p) => { asked.push([q, p]); return [{ affectedRows: 1 }]; } }, 12), true);
    assert.match(asked[0][0], /SET summary_state = 'wanted' WHERE id = \?/);
    const missing = { execute: async () => { throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); } };
    assert.equal(await promiseSummary(missing, 12), false, 'before the migration nobody is promised one');
    await forgetSummaries(missing, SAM);
    const field = getSpec('voice-transcription').fields.find((f) => f.key === 'summary');
    assert.deepEqual([field.type, field.default], ['toggle', 0]);
});

test('opting out and /privacy delete drop the summaries of the calls somebody spoke in, while it is still known who did', async () => {
    const { setOptOut } = await import('../core/voice-transcription-manager.js');
    const { deleteUserData } = await import('../core/privacy-manager.js');
    const { execute, query } = pool, sql = [];
    pool.execute = pool.query = async (q, p) => { sql.push([q.replace(/\s+/g, ' '), p]); return [/COLUMNS/i.test(q) ? [{ t: 'voice_transcription_segments', c: 'user_id', TABLE_NAME: 'voice_transcription_segments', COLUMN_NAME: 'user_id', table_name: 'voice_transcription_segments', column_name: 'user_id' }] : /^\s*SELECT/.test(q) ? [] : { affectedRows: 1 }]; };
    const drops = () => sql.findIndex(([q]) => /SET s\.summary = NULL, s\.summary_state = NULL WHERE s\.summary_state = 'done'/.test(q));
    try {
        await setOptOut(SAM, true);
        assert.ok(drops() >= 0);
        assert.deepEqual(sql[drops()][1], [SAM]);
        sql.length = 0;
        await setOptOut(SAM, false);
        assert.equal(drops(), -1);
        await deleteUserData(SAM);
        const gone = sql.findIndex(([q]) => /DELETE FROM `voice_transcription_segments`/.test(q));
        assert.ok(gone > 0 && drops() >= 0 && drops() < gone, `${drops()} before ${gone}`);
    } finally { Object.assign(pool, { execute, query }); }
});

test('migration 693 can run twice', async () => {
    const sql = [];
    const db = { query: async (q) => { sql.push(q); return [{}]; } };
    await up(db); await up(db); await down(db);
    assert.ok(sql.every((q) => !/ADD (?:COLUMN|INDEX)(?! IF NOT EXISTS)|DROP (?:COLUMN|INDEX)(?! IF EXISTS)/.test(q)));
});
