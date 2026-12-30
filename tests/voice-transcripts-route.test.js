/*
 * The transcripts on the Voice transcription page (dashboard/routes/api/features/voice-transcripts.js and
 * partials/manage/_voice-transcripts.ejs): staff open, download, post by hand and delete this server's own, each only for a
 * voice channel they can see in Discord; whoever opted out is left out, and what is past the keeping time is gone. Deleting
 * asks first and is in Recent changes with the name of who did it. A fake database and a fake server; nothing is sent.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { changeLogMiddleware, _setDb } from '../core/dashboard-changes.js';
import { dialogStandIn } from './fixtures/dialog.js';

// linkedom is not a direct dependency (it comes with rettiwt-api): without it the page test is skipped, never failed.
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below */ }

const pool = (await import('../utils/db.js')).default;
const GUILD = '200000000000000001', OTHER = '200000000000000002', VOICE = '300000000000000001', STAFFROOM = '300000000000000002', TRANSCRIPTS = '300000000000000003', BOT = '900000000000000001';
const OWNER = '100000000000000001', MOD = '100000000000000002';
const DAY = 86_400_000;

let rows, phrases, optouts, config, posts, refuse, messages, changes;
/** The tables as far as the queries go: this server, ended, within the keeping time, and nobody who opted out. */
const kept = (r) => r.ended_at && Date.now() - r.started_at < (config.retention_days ?? 30) * DAY;
pool.query = async (q, p) => {
    if (/COUNT\(\*\) AS n FROM voice_transcription_segments/.test(q)) return [p[0].map((id) => ({ session_id: id, n: phrases.filter((s) => s.session === id && !optouts.includes(s.user)).length }))];
    if (/FROM voice_transcription_sessions s/.test(q)) {
        const [guildId, ...rest] = p, limit = rest.pop(), id = / s\.id = \?/.test(q) ? rest.shift() : null, before = / s\.id < \?/.test(q) ? rest.shift() : Infinity;
        return [rows.filter((r) => r.guild_id === guildId && kept(r) && (id === null || r.id === id) && r.id < before).sort((a, b) => b.id - a.id).slice(0, limit)];
    }
    throw new Error(`unexpected: ${q}`);
};
pool.execute = async (q, p) => {
    if (/FROM voice_transcription_config/.test(q)) return [[{ guild_id: GUILD, ...config }]];
    if (/transcript_state = 'posted'/.test(q)) { const r = rows.find((x) => x.id === p[0] && x.guild_id === p[1] && x.transcript_state === 'kept'); if (r) r.transcript_state = 'posted'; return [{ affectedRows: r ? 1 : 0 }]; }
    if (/SET transcript_state = \?/.test(q)) { rows.find((x) => x.id === p[1]).transcript_state = p[0]; return [{ affectedRows: 1 }]; }
    if (/SET transcript_channel_id = \?/.test(q)) { Object.assign(rows.find((x) => x.id === p[2]), { transcript_channel_id: p[0], transcript_message_id: p[1] }); return [{ affectedRows: 1 }]; }
    if (/^DELETE s, g FROM/.test(q)) { const before = rows.length; rows = rows.filter((r) => !(r.id === p[0] && r.guild_id === p[1])); if (rows.length < before) phrases = phrases.filter((s) => s.session !== p[0]); return [{ affectedRows: before - rows.length }]; }
    if (/FROM voice_transcription_segments/.test(q)) return [phrases.filter((s) => s.session === p[0]).map((s) => ({ display_name: s.name, offset_ms: s.at, duration_ms: 500, text: s.text, opted_out: optouts.includes(s.user) ? 1 : 0 }))];
    throw new Error(`unexpected: ${q}`);
};
_setDb({ execute: async (q, p) => { changes.push({ guild: p[0], user: p[2], page: p[3], summary: p[6], revertable: p[8] }); return [{ insertId: 1 }]; } });
const router = (await import('../dashboard/routes/api/features/voice-transcripts.js')).default;

const channel = (id, name, hiddenFrom = []) => ({
    id, name, permissionsFor: (who) => new PermissionsBitField(hiddenFrom.includes(who.id) ? [] : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles]),
    send: async (m) => { if (refuse) throw new Error('Missing Access'); posts.push([id, m]); const message = { id: `90000000000000${posts.length}`, author: { id: BOT } }; messages.set(message.id, message); return message; },
    messages: { fetch: async (mid) => { const m = messages.get(mid); if (!m) throw Object.assign(new Error('Unknown Message'), { code: 10008 }); return { ...m, delete: async () => { messages.delete(mid); } }; } },
});
const member = (id) => ({ id, permissions: new PermissionsBitField([PermissionFlagsBits.ManageGuild]), roles: { highest: { position: 1 }, cache: new Map() } });
const guild = {
    id: GUILD, name: 'Test server', ownerId: OWNER, members: { me: { id: BOT }, cache: new Map(), fetch: async (id) => member(id) },
    channels: { cache: new Map([[VOICE, channel(VOICE, 'lounge')], [STAFFROOM, channel(STAFFROOM, 'staff', [MOD])], [TRANSCRIPTS, channel(TRANSCRIPTS, 'transcripts')]]), fetch: async () => { throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); } },
};
let server, base, botManager, who = OWNER;
test.before(async () => {
    botManager = global.botManager;
    global.botManager = { getClientForGuild: (id) => (id === GUILD ? { guilds: { cache: new Map([[GUILD, guild]]) } } : null) };
    const app = express();
    app.use((req, res, next) => { req.user = { id: who, username: who === MOD ? 'Moderator' : 'Owner' }; next(); });
    app.use(changeLogMiddleware());
    app.use('/api/guilds/:guildId/voice-transcripts', router);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server?.close(); global.botManager = botManager; });
test.beforeEach(() => {
    posts = []; refuse = false; messages = new Map(); changes = []; optouts = []; who = OWNER;
    config = { post_transcript: 1, transcript_channel_id: TRANSCRIPTS };
    const started = Date.now() - 2 * DAY;
    const row = (id, transcript_state, over = {}) => ({ id, guild_id: GUILD, transcript_state, voice_channel_id: VOICE, starter_user_id: OWNER, started_at: started, ended_at: new Date(started + 60_000), end_reason: 'stopped', segment_count: 2, ...over });
    rows = [row(1, 'kept'), row(2, 'posted', { transcript_channel_id: TRANSCRIPTS, transcript_message_id: '900000000000000099' }), row(3, 'off'), row(4, 'kept', { guild_id: OTHER }),
        row(5, 'kept', { voice_channel_id: STAFFROOM }), row(6, 'kept', { ended_at: null }), row(7, 'kept', { started_at: Date.now() - 31 * DAY })];
    phrases = rows.flatMap((r) => [{ session: r.id, user: '100000000000000008', name: 'Robin', at: 1000, text: 'hello there <b>you</b>' }, { session: r.id, user: '100000000000000009', name: 'Sam', at: 63_000, text: 'good evening' }]);
    messages.set('900000000000000099', { id: '900000000000000099', author: { id: BOT } });
});
const call = async (path, method = 'GET', guildId = GUILD) => {
    const r = await fetch(`${base}/api/guilds/${guildId}/voice-transcripts${path}`, { method, headers: { Referer: `${base}/manage/${guildId}?page=voice-transcription` } });
    const text = await r.text();
    try { return [r.status, JSON.parse(text)]; } catch { return [r.status, text, r]; }
};
const recorded = async () => { for (let i = 0; i < 50 && !changes.length; i++) await new Promise((r) => setTimeout(r, 5)); return changes; };

test('the list: this server\'s ended sessions within the keeping time, newest first', async () => {
    const [, j] = await call('');
    assert.deepEqual(j.transcripts.map((t) => [t.id, t.channel, t.phrases, t.state, t.postedIn]), [[5, 'staff', 2, 'kept', null], [3, 'lounge', 2, 'off', null], [2, 'lounge', 2, 'posted', 'transcripts'], [1, 'lounge', 2, 'kept', null]]);
    assert.deepEqual([j.hidden, j.older], [0, null]);
    config.retention_days = 1;   // shortened a moment ago: the hourly clean-up has not run yet
    assert.deepEqual((await call(''))[1].transcripts, []);
    assert.equal((await call('/1/phrases'))[0], 404);
    assert.equal((await call('', 'GET', OTHER))[0], 503);
});

test('more than fit on one page: the older ones follow', async () => {
    const one = rows[0];
    rows = Array.from({ length: 60 }, (_, i) => ({ ...one, id: i + 1 }));
    const [, first] = await call('');
    assert.deepEqual([first.transcripts.length, first.older], [50, 11]);
    const [, rest] = await call(`?before=${first.older}`);
    assert.deepEqual([rest.transcripts.map((t) => t.id), rest.older], [[10, 9, 8, 7, 6, 5, 4, 3, 2, 1], null]);
});

test('staff see only what was said in voice channels they can see in Discord', async () => {
    who = MOD;
    const [, j] = await call('');
    assert.deepEqual([j.transcripts.map((t) => t.id), j.hidden], [[3, 2, 1], 1]);
    for (const [path, method] of [['/5/phrases', 'GET'], ['/5', 'GET'], ['/5/post', 'POST'], ['/5', 'DELETE']]) {
        const [status, answer] = await call(path, method);
        assert.deepEqual([status, answer.error], [403, 'You cannot see that voice channel in Discord, so you cannot see what was said there.'], `${method} ${path}`);
    }
    assert.deepEqual([posts, rows.length, changes], [[], 7, []]);
});

test('open and download; whoever opted out is left out; nothing of another server, a running or an old session', async () => {
    assert.deepEqual((await call('/2/phrases'))[1].phrases, [{ at: '00:00:01', name: 'Robin', text: 'hello there <b>you</b>' }, { at: '00:01:03', name: 'Sam', text: 'good evening' }]);
    optouts = ['100000000000000009'];
    assert.deepEqual((await call('/2/phrases'))[1].phrases.map((p) => p.name), ['Robin']);
    assert.equal((await call(''))[1].transcripts[0].phrases, 1);
    const [status, text, r] = await call('/3');
    assert.equal(status, 200);
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="transcript-3\.txt"$/);
    assert.match(r.headers.get('content-type'), /^text\/plain/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(text, /#lounge in Test server[\s\S]*Robin: hello there/);
    assert.doesNotMatch(text, /Sam|good evening/);
    for (const id of ['4', '6', '7', '99', '1%20or%201']) for (const part of ['', '/phrases']) assert.equal((await call(`/${id}${part}`))[0], 404, id + part);
    assert.equal(rows[0].transcript_state, 'kept', 'reading changes nothing');
});

test('post by hand: once, in the transcript channel chosen now; not one that was posted or that posting was off for', async () => {
    assert.deepEqual(await call('/1/post', 'POST'), [200, { success: true, message: 'Posted in #transcripts.', postedIn: 'transcripts' }]);
    assert.deepEqual(posts.map(([id]) => id), [TRANSCRIPTS]);
    for (const id of [1, 2, 3]) assert.deepEqual(await call(`/${id}/post`, 'POST'), [409, { error: 'That transcript has been posted already.' }]);
    assert.equal((await call('/4/post', 'POST'))[0], 404);
    assert.equal(posts.length, 1);
    assert.equal((await recorded())[0].summary, 'Posted the transcript of session #1 in #transcripts');
});

test('no channel to post in, posting switched off, or the channel refuses: it says so and the transcript stays', async () => {
    for (const c of [{ post_transcript: 1, transcript_channel_id: null }, { post_transcript: 1, transcript_channel_id: '300000000000000009' }, { post_transcript: 0, transcript_channel_id: TRANSCRIPTS }]) {
        config = c;
        const [status, j] = await call('/1/post', 'POST');
        assert.equal(status, 400);
        assert.match(j.error, /choose a transcript channel the bot can post in and save, or download it/);
    }
    config = { post_transcript: 1, transcript_channel_id: TRANSCRIPTS }; refuse = true;
    assert.deepEqual(await call('/1/post', 'POST'), [502, { error: 'The bot could not post in #transcripts. The transcript is still here.' }]);
    assert.deepEqual([posts, rows[0].transcript_state], [[], 'kept']);
});

test('delete: the text and the posted file go, and Recent changes says who did it', async () => {
    who = MOD;
    assert.deepEqual(await call('/2', 'DELETE'), [200, { success: true, message: 'Deleted, also the file in #transcripts.' }]);
    assert.deepEqual([rows.some((r) => r.id === 2), phrases.some((s) => s.session === 2), messages.size], [false, false, 0]);
    const day = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
    assert.deepEqual(await recorded(), [{ guild: GUILD, user: 'Moderator', page: 'voice-transcription', summary: `Deleted the transcript of session #2 (lounge, ${day}) and its file in #transcripts`, revertable: 0 }]);
    // The summary under it goes too, also when somebody had deleted the file itself.
    rows[0] = { ...rows[0], transcript_state: 'posted', transcript_channel_id: TRANSCRIPTS, transcript_message_id: '1', summary_message_id: '900000000000000098' };
    messages.set('900000000000000098', { id: '900000000000000098', author: { id: BOT } });
    assert.equal((await call('/1', 'DELETE'))[0], 200);
    assert.equal(messages.size, 0);
    assert.equal((await call('/2', 'DELETE'))[0], 404, 'only once');
    assert.equal((await call('/4', 'DELETE'))[0], 404, 'not another server\'s');
    assert.equal(rows.length, 5);
    assert.deepEqual((await call('/3', 'DELETE'))[1].message, 'Deleted.');
});

/** The page part with its script running, talking to the routes above. */
async function openPage({ answer = true } = {}) {
    const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'views');
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/_voice-transcripts.ejs'), { guild: { id: GUILD } });
    const { document } = parseHTML(`<!doctype html><html><body>${html.replace(/<script>[\s\S]*<\/script>/, '')}</body></html>`);
    const asked = [];
    vm.runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)[1], { document, Date, fetch: (url, init) => fetch(base + url, init), CFDialog: Object.assign(dialogStandIn({ yes: answer }), { asked }) });
    const until = async (done) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(done(), 'in time'); };
    const $ = (id) => document.getElementById(id);
    await until(() => $('vt-loading').hidden);
    const item = (id) => [...$('vt-list').children].find((n) => n.textContent.includes(`Session #${id}`) && !n.textContent.includes(`Session #${id}0`));
    const press = (id, label) => [...item(id).querySelectorAll('button')].find((b) => b.textContent === label).click();
    return { document, $, item, press, until, asked };
}
const page = parseHTML ? test : test.skip;

page('the page: what was said is text and never HTML; Open closes again', async () => {
    const p = await openPage();
    assert.equal(p.$('vt-list').children.length, 4);
    assert.match(p.item(1).textContent, /#lounge, [\s\S]*Session #1\s*Started by[\s\S]*1 minute, stopped\s*2 phrases\s*Not posted/);
    assert.match(p.item(2).textContent, /Posted in #transcripts/);
    assert.equal(p.item(1).querySelector('[data-user-id]').getAttribute('data-user-id'), OWNER);
    assert.equal(p.item(3).querySelector('a[download]').getAttribute('href'), `/api/guilds/${GUILD}/voice-transcripts/3`);
    p.press(1, 'Open');
    await p.until(() => p.item(1).querySelector('.vt-text'));
    const text = p.item(1).querySelector('.vt-text');
    assert.match(text.textContent, /00:00:01Robin: hello there <b>you<\/b>/);
    assert.equal(text.querySelector('b'), null);
    p.press(1, 'Close');
    assert.equal(text.hidden, true);
    for (const n of p.document.querySelectorAll('#vt button, #vt a')) assert.ok(n.getAttribute('aria-label') || n.textContent.trim(), 'every control has a name');
    assert.doesNotMatch(p.$('vt').textContent, /undefined|null|NaN/);
});

page('the page: Post stays on the list as posted; Delete asks first', async () => {
    const no = await openPage({ answer: false });
    no.press(2, 'Delete');
    assert.match(no.asked[0], /^Delete the transcript of #lounge, .*\? Its text is deleted, and so is what the bot posted of it\. Live captions in the chat stay\. It cannot be brought back\.$/);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(rows.some((r) => r.id === 2), 'nothing happens without a yes');

    const p = await openPage();
    p.press(1, 'Post');
    await p.until(() => /Posted in/.test(p.$('vt-status').textContent));
    assert.match(p.item(1).textContent, /Posted in #transcripts/);
    assert.ok(![...p.item(1).querySelectorAll('button')].some((b) => b.textContent === 'Post'));
    p.press(1, 'Delete');
    await p.until(() => /Deleted/.test(p.$('vt-status').textContent));
    assert.equal(p.$('vt-status').textContent, 'Deleted, also the file in #transcripts.');
    assert.equal(p.item(1), undefined);
});

page('the page: the summary, with a word on who wrote it, and one that is still to come', async () => {
    Object.assign(rows[0], { summary_state: 'done', summary: '- They planned <i>the</i> game night.\nAgreed:\n- Robin brings the snacks.' });
    Object.assign(rows[2], { summary_state: 'wanted' });
    const p = await openPage({ answer: false });
    assert.match(p.item(1).textContent, /- They planned <i>the<\/i> game night\.\nAgreed:\n- Robin brings the snacks\.Summary written by a machine from the automatic transcript\. It may be wrong\./);
    assert.equal(p.item(1).querySelector('i'), null);
    assert.match(p.item(3).textContent, /The summary follows when our language model has time\./);
    assert.doesNotMatch(p.item(2).textContent, /ummary/);
    p.press(1, 'Delete');
    assert.match(p.asked[0], /Its text is deleted with the summary\. Live captions/);
});

page('the page: none yet, or some this person may not see', async () => {
    who = MOD;
    const some = await openPage();
    assert.equal(some.$('vt-hidden').textContent, '1 transcript is not listed, because you cannot see the voice channel in Discord.');
    rows = [];
    const none = await openPage();
    assert.deepEqual([none.$('vt-empty').hidden, none.$('vt-hidden').hidden, none.$('vt-older').hidden], [false, true, true]);
});
