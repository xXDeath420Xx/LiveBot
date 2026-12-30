/*
 * The row "What gets posted" on a page (partials/kit/_post-preview.ejs, js/post-preview.js): what it sends, what it draws, and what it says.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openPage as open, ROOT } from './fixtures/page-script.js';

const G = '100000000000000001', C = '100000000000000011';
const API = `/api/guilds/${G}/preview/thing`;
const message = (content) => ({ username: 'Bot', avatarUrl: null, content, embeds: [], attachments: [], buttons: [], selects: [], names: { channels: { [C]: 'news' }, roles: {}, users: {} } });
const answers = {
    [`GET ${API}`]: { line: { text: 'Nothing comes yet: choose a channel.', tone: 'warn' } },
    [`POST ${API}`]: (url, init) => ({ line: { text: 'Next post: when it rains.', tone: '' }, note: 'Made from the last shower.', example: false, messages: [message(`In <#${C}>: ${JSON.parse(init.body).form.text}`)] }),
    [`POST ${API}/test`]: { text: 'Posted in #news, marked as a test. Nobody was pinged.', url: 'https://discord.com/channels/1/2/3' },
};
const FORM = `<form id="f"><input name="channel_id" value="${C}"><input name="text" value="hello"><input type="checkbox" name="on" checked>
    <input name="rows[12][colour]" value="red"><input type="hidden" name="_csrf" value="x"><input type="file" name="pic"></form><input id="elsewhere" value="9">`;
const page = async (pp, routes = answers) => {
    const p = await openPage({ view: 'partials/kit/_post-preview', locals: { guild: { id: G }, pp: { feature: 'thing', form: '#f', fields: { far: 'elsewhere' }, ...pp } },
        prepare: (document) => document.body.insertAdjacentHTML('beforeend', FORM), scripts: ['cf-msgpreview.js', 'post-preview.js'], routes });
    await p.settle();
    return p;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** A page of its own: linkedom's window hands on what a script of an earlier page put there. */
function openPage(options) { delete globalThis.CFPostPreview; delete globalThis.CFMsgPreview; return open(options); }

test('the line is there as soon as the row is seen; nothing is drawn before somebody asks', async () => {
    const p = await page({ id: 'x7' });
    assert.deepEqual(p.fetched.map((f) => `${f.method} ${f.url}`), [`GET ${API}?id=x7`]);
    assert.equal(p.text('[data-pp="line"]'), 'Nothing comes yet: choose a channel.');
    assert.match(p.$('[data-pp="line"]').className, /is-warn/);
    assert.equal(p.$('[data-pp="view"]').hidden, true);
});

test('Show me sends the form as it stands and draws the answer; it is drawn again when the form changes', async () => {
    const p = await page({ id: 'x7' });
    p.click(p.$('[data-pp="show"]'));
    await p.settle();
    const sent = p.fetched.at(-1);
    assert.deepEqual([sent.method, sent.url], ['POST', API]);
    assert.deepEqual(sent.body, { form: { channel_id: C, text: 'hello', on: true, colour: 'red', far: '9' }, id: 'x7' });
    assert.match(p.text('.cf-dc-text'), /In #news: hello/);
    assert.equal(p.text('.cf-pp-note'), 'Made from the last shower.');
    assert.equal(p.text('[data-pp="line"]'), 'Next post: when it rains.');
    assert.equal(p.$('[data-pp="show"]').getAttribute('aria-expanded'), 'true');
    p.type(p.$('[name="text"]'), 'bye');
    await wait(30);
    await p.settle();
    assert.match(p.text('.cf-dc-text'), /bye/);
    const count = p.fetched.length;
    p.click(p.$('[data-pp="show"]'));
    p.type(p.$('[name="text"]'), 'nobody looks');
    await wait(30);
    assert.equal(p.fetched.length, count, 'closed: nothing is asked for any more');
});

test('Post a test says where it went, with a link; a refusal is said in its own words', async () => {
    const p = await page();
    p.click(p.$('[data-pp="test"]'));
    await p.settle();
    assert.deepEqual([p.fetched.at(-1).url, p.fetched.at(-1).body.form.text], [`${API}/test`, 'hello']);
    assert.match(p.text('[data-pp="status"]'), /^Posted in #news, marked as a test\. Nobody was pinged\. Open it in Discord$/);
    assert.equal(p.$('[data-pp="status"] a').getAttribute('href'), 'https://discord.com/channels/1/2/3');
    const no = await page({}, { ...answers, [`POST ${API}/test`]: { status: 403, error: 'You cannot write in #quiet yourself, so the bot does not post there for you.' } });
    no.click(no.$('[data-pp="test"]'));
    await no.settle();
    assert.match(no.text('[data-pp="status"]'), /You cannot write in #quiet/);
    assert.match(no.$('[data-pp="status"]').className, /is-bad/);
    assert.equal(no.$('[data-pp="test"]').disabled, false);
});

test('a page that builds its form itself hands the values over; a row can be drawn at once and stands on its own', async () => {
    const p = await openPage({ view: 'partials/kit/_post-preview', locals: { guild: { id: G }, pp: { feature: 'thing', form: '#own', open: true, plain: true, dm: true, label: 'Greeting', scripts: false } },
        prepare: (document) => { const d = document.createElement('div'); d.id = 'own'; d.cfForm = () => ({ text: 'made by the page' }); document.body.append(d); }, scripts: ['cf-msgpreview.js', 'post-preview.js'], routes: answers });
    await p.settle();
    assert.deepEqual(p.fetched.at(-1).body, { form: { text: 'made by the page' } });
    assert.match(p.text('.cf-dc-text'), /made by the page/);
    assert.equal(p.text('.cf-row-label'), 'Greeting');
    assert.equal(p.text('[data-pp="test"]'), 'Send me a test');
    assert.doesNotMatch(p.html, /class="cf-pp cf-row|<script/);
});

test('a drawn message knows Discord\'s times, emoji, menus and pictures', async () => {
    const p = await openPage({ view: 'partials/kit/_post-preview', locals: { guild: { id: G }, pp: { feature: 'thing', form: '' } }, scripts: ['cf-msgpreview.js'], routes: answers });
    const box = p.document.createElement('div');
    p.document.body.append(box);
    const picture = `data:image/webp;base64,${Buffer.from('x').toString('base64')}`;
    p.window.CFMsgPreview.render(box, { content: `<t:${Math.floor(Date.now() / 1000) + 7200}:R> <:party:123456789012345678> <t:0:D>`, embeds: [{ title: 'a', image: { url: picture }, thumbnail: { url: 'javascript:alert(1)' } }],
        buttons: [{ label: '', emoji: '🎉', style: 'primary' }], selects: ['Pick a role'], attachments: [{ url: picture, placeholder: 'a.png' }, { url: null, placeholder: 'clip.mp4' }] }, {});
    assert.match(box.textContent, /in 2 hours/);
    assert.match(box.textContent, /1970|1969/);
    assert.equal(box.querySelector('.cf-dc-emoji').getAttribute('src'), 'https://cdn.discordapp.com/emojis/123456789012345678.png?size=32');
    assert.equal(box.querySelector('.cf-dc-embed .cf-dc-image.is-whole').getAttribute('src'), picture);
    assert.equal(box.querySelector('.cf-dc-select').textContent, 'Pick a role');
    assert.equal(box.querySelector('.cf-dc-btn').textContent, '🎉');
    assert.match(box.textContent, /clip\.mp4/);
    assert.doesNotMatch(box.innerHTML, /javascript:/);
    p.window.CFMsgPreview.render(box, { poll: { question: 'What on Friday?', answers: [{ text: 'Film', emoji: '🎬' }, { text: '<b>Games</b>' }], hours: 48, multi: false } }, {});
    assert.deepEqual([...box.querySelectorAll('.cf-dc-poll-list li')].map((x) => x.textContent), ['🎬 Film', '<b>Games</b>']);
    assert.match(box.querySelector('.cf-dc-poll').textContent, /^What on Friday\?Select one answer.*0 votes • 2 days left$/);
    const under = (timestamp) => { p.window.CFMsgPreview.render(box, { content: 'x', embeds: [{ title: 'a', timestamp }] }, {}); return box.querySelector('.cf-dc-embed').textContent; };
    assert.match(under(true), /Today at/);
    assert.match(under(new Date(Date.now() - 86_400_000).toISOString()), /Yesterday at/);
    assert.match(under('2019-06-15T12:00:00.000Z'), /2019/, 'the post of an older thing has its date');
});

test('a preview or a test is no change: it is not in "Recent changes", clears no cache and is not in the server log', () => {
    const server = fs.readFileSync(`${ROOT}/dashboard/server.js`, 'utf8');
    const skip = new RegExp(/DASHBOARD_ACTION_SKIP = \/(.+)\/i;/.exec(server)[1], 'i');
    const notChange = fs.readFileSync(`${ROOT}/core/dashboard-changes.js`, 'utf8');
    for (const path of ['/preview/holiday', '/preview/holiday/test']) {
        assert.match(path, skip);
        assert.match(path, /^\/preview\//);
    }
    assert.match(notChange, /'previews\?'/);
    assert.match(server, /!\/\^\\\/preview\\\/\/\.test\(req\.path\)/);
});

test('the editor of scheduled messages shows what it would save, for a new message and for a saved one, and again when the schedule changes', async () => {
    const saved = { id: 7, name: 'Rules', channel_id: C, message_content: 'Read the rules', ping_role_id: '', embed: null, poll: null, schedule: { mode: 'days', days: [1], time: '09:00' }, enabled: true, next_run: null, summary: 'Every Monday' };
    const shown = { line: { text: 'Next post: Monday 09:00.', tone: '' }, note: null, messages: [message('Read the rules')] };
    const p = await openPage({ view: 'partials/manage/scheduled-messages', locals: { guild: { id: G } }, scripts: ['cf-msgpreview.js', 'post-preview.js'], inline: true, only: 'smForm',
        routes: { [`GET /api/guilds/${G}/scheduled-messages`]: { posts: [saved], channels: [{ id: C, name: 'news' }], roles: [], timezone: 'UTC', timezoneLabel: 'UTC', limits: { maxPosts: 50 } }, [`POST /api/guilds/${G}/preview/scheduled-message`]: shown } });
    const asked = () => p.fetched.filter((f) => f.url.includes('/preview/'));
    assert.deepEqual(asked(), [], 'nothing is asked for before the editor opens');
    await p.click(p.$('#smNew'));
    await p.settle();
    assert.deepEqual([asked().length, asked()[0].body.id, asked()[0].body.form.schedule.mode, asked()[0].body.form.message_content], [1, undefined, 'interval', '']);
    await p.click(p.$('#smCancel'));
    await p.click(p.byText('Edit'));
    await p.settle();
    const { body } = asked()[1];
    assert.deepEqual([body.id, body.form.message_content, body.form.channel_id, body.form.schedule.mode, body.form.schedule.days], ['7', 'Read the rules', C, 'days', [1]]);
    assert.match(p.text('#smForm .cf-dc-text'), /Read the rules/);
    assert.equal(p.text('#smForm [data-pp="line"]'), 'Next post: Monday 09:00.');
    await p.click(p.$('[data-mode="monthly"]'));
    await wait(30);
    await p.settle();
    assert.equal(asked().at(-1).body.form.schedule.mode, 'monthly');
});
