import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * The Messages page script (dashboard/public/js/bot-messages.js) run against the rendered partial in a small DOM, with
 * fetch and the shared preview stubbed. DB-free. What has to stay true:
 *   - the Edit button of a recorded row opens the editor for that channel and message, filled with what Discord has
 *   - editing the text and an embed, then Save, posts { content, embeds } to the edit route and nothing else
 *   - a read-only (live) message opens with its reason and cannot be saved
 *   - a channel and a pasted link list their messages; a refused link shows plain words
 *   - the counters and the 2000 / 6000 limits disable Save before the server has to refuse
 */
// linkedom is not a direct dependency (it comes with rettiwt-api): without it these tests are skipped, never failed.
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below */ }
const spec = parseHTML ? test : test.skip;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
const script = new vm.Script(fs.readFileSync(path.join(root, 'dashboard/public/js/bot-messages.js'), 'utf8'), { filename: 'bot-messages.js' });

const G = '100000000000000001';
const CH = '200000000000000001';
const MSG = '300000000000000001';

async function pageHtml() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-s-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/bot-messages'))}) %>`);
        return await engine.renderFile(file, {
            guild: { id: G, name: 'Fixture' },
            channels: [{ id: CH, name: 'general', type: 0 }],
            roles: [],
            data: {
                items: [{ id: 1, channel_id: CH, message_id: MSG, template_key: 'welcome.joined', feature: 'welcome', last_edited_at: null, created_at: '2026-11-30T10:00:00Z', lock: null }],
                total: 1, features: [], filter: '', q: '', page: 1, pages: 1, pageSize: 50, everything: 1, botName: 'Member75', botAvatar: '',
            },
        });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Load the page into a DOM and run the script. `routes` maps "METHOD url-prefix" to a JSON answer (or a function). */
async function boot(routes) {
    const html = await pageHtml();
    const { window, document } = parseHTML(`<!doctype html><html><body>${html.replace(/<script[\s\S]*?<\/script>/g, '')}</body></html>`);
    const fetched = [];
    const previews = [];
    const fetchStub = async (url, init = {}) => {
        const method = init.method || 'GET';
        fetched.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
        const key = Object.keys(routes).find(k => `${method} ${url}`.startsWith(k));
        if (!key) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'no route in the test' }) };
        const out = typeof routes[key] === 'function' ? routes[key](url, init) : routes[key];
        const status = out.status || 200;
        const { status: _s, ...body } = out;
        return { ok: status < 400, status, json: async () => body };
    };
    window.CFMsgPreview = { render: (_t, msg) => previews.push(msg) };
    const timers = [];
    // the script's free variables come from a plain context, so nothing here touches the real globals
    const context = vm.createContext({ window, document, fetch: fetchStub, setTimeout: (fn) => { timers.push(fn); return timers.length; } });
    script.runInContext(context);
    const click = (el) => el.dispatchEvent(new window.Event('click', { bubbles: true }));
    const type = (el, value) => { el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
    const settle = () => new Promise(r => setImmediate(() => setTimeout(r, 15)));
    return { window, document, fetched, previews, timers, click, type, settle, $: (s) => document.querySelector(s), $$: (s) => [...document.querySelectorAll(s)] };
}

const view = (o = {}) => ({
    ok: true,
    view: {
        id: MSG, channelId: CH, url: `https://discord.com/channels/${G}/${CH}/${MSG}`, editable: true, lock: null,
        content: 'Welcome to the server', embeds: [{ title: 'Rules', description: 'Be kind', color: 0x5865f2, fields: [{ name: 'a', value: 'b', inline: true }] }],
        attachments: [{ name: 'card.png' }], keeps: { attachments: 1, components: 0, otherEmbeds: 0 }, ...o,
    },
});

spec('Edit opens the editor for that message, filled with what Discord has, and Save posts the change', async () => {
    const t = await boot({ [`GET /manage/${G}/bot-messages/message/${CH}/${MSG}`]: view(), [`POST /manage/${G}/bot-messages/message/${CH}/${MSG}/edit`]: { ok: true, changed: { text: true, embeds: false } } });
    const btn = t.$('.bm-edit-btn');
    assert.equal(btn.getAttribute('data-bm-channel'), CH);
    t.click(btn);
    await t.settle();
    assert.equal(t.fetched[0].url, `/manage/${G}/bot-messages/message/${CH}/${MSG}`);
    const boxes = t.$$('#bmEditBody textarea');
    assert.equal(boxes[0].value, 'Welcome to the server', 'the text box holds the current text');
    assert.equal(t.$$('#bmEditBody details.bm-embed').length, 1);
    assert.equal(t.$('#bmEditBody input[type="color"]').value, '#5865f2', 'the colour is read from Discord\'s number');
    assert.match(t.$('#bmEditBody').textContent, /Stays as it is: 1 attachment\./);
    assert.match(t.$('#bmEditBody').textContent, /Mentions in the text do not notify anyone/);
    const last = t.previews.at(-1);
    assert.equal(last.content, 'Welcome to the server');
    assert.equal(last.username, 'Member75');
    assert.equal(last.embeds[0].title, 'Rules');
    assert.deepEqual(JSON.parse(JSON.stringify(last.attachments)), [{ placeholder: 'card.png' }], 'the attachment shows as a placeholder (compared across the script realm)');

    // change the text and the embed title, then save
    t.type(boxes[0], 'Welcome, friends');
    const title = t.$$('#bmEditBody input[type="text"]')[0];
    t.type(title, 'House rules');
    assert.equal(t.previews.at(-1).content, 'Welcome, friends', 'the preview follows the text');
    assert.equal(t.previews.at(-1).embeds[0].title, 'House rules');
    assert.match(t.$('#bmEditBody').textContent, /16 \/ 2000/, 'the counter');
    t.click(t.$('#bmEditSave'));
    await t.settle();
    const post = t.fetched.find(f => f.method === 'POST');
    assert.equal(post.url, `/manage/${G}/bot-messages/message/${CH}/${MSG}/edit`);
    assert.deepEqual(Object.keys(post.body).sort(), ['content', 'embeds']);
    assert.equal(post.body.content, 'Welcome, friends');
    assert.equal(post.body.embeds[0].title, 'House rules');
    assert.equal(post.body.embeds[0].description, 'Be kind');
    assert.equal(post.body.embeds[0].color, '#5865f2');
    assert.deepEqual(post.body.embeds[0].fields, [{ name: 'a', value: 'b', inline: true }]);
    assert.match(t.$('#bmEditStatus').textContent, /Saved/);
});

spec('a failed save says why and keeps the editor open', async () => {
    const t = await boot({ [`GET /manage/${G}/`]: view(), [`POST /manage/${G}/`]: { status: 429, ok: false, error: 'That message was only just edited. Wait a moment before editing it again.' } });
    t.click(t.$('.bm-edit-btn'));
    await t.settle();
    t.click(t.$('#bmEditSave'));
    await t.settle();
    assert.match(t.$('#bmEditStatus').textContent, /Could not save: That message was only just edited/);
    assert.equal(t.$('#bmEditSave').disabled, false, 'Save is available again');
    assert.equal(t.timers.length, 0, 'the dialog did not close');
});

spec('embeds can be added, removed and capped; blank ones are not sent', async () => {
    const t = await boot({ [`GET /manage/${G}/`]: view({ embeds: [] }), [`POST /manage/${G}/`]: { ok: true, changed: {} } });
    t.click(t.$('.bm-edit-btn'));
    await t.settle();
    assert.equal(t.$$('#bmEditBody details.bm-embed').length, 0);
    const add = t.$$('#bmEditBody button').find(b => b.textContent === 'Add an embed');
    for (let i = 0; i < 12; i++) t.click(add);
    assert.equal(t.$$('#bmEditBody details.bm-embed').length, 10, 'ten at most');
    assert.equal(add.disabled, true);
    // remove one, fill one
    t.click(t.$$('#bmEditBody details.bm-embed summary button')[0]);
    assert.equal(t.$$('#bmEditBody details.bm-embed').length, 9);
    t.type(t.$$('#bmEditBody details.bm-embed input[type="text"]')[0], 'Only this one');
    t.click(t.$('#bmEditSave'));
    await t.settle();
    const post = t.fetched.find(f => f.method === 'POST');
    assert.equal(post.body.embeds.length, 1, 'the empty embeds are left out');
    assert.equal(post.body.embeds[0].title, 'Only this one');
});

spec('the counters stop a save over 2000 characters or over 6000 embed characters, and an empty message', async () => {
    const t = await boot({ [`GET /manage/${G}/`]: view({ attachments: [], keeps: { attachments: 0, components: 0, otherEmbeds: 0 }, embeds: [{ description: 'x' }] }) });
    t.click(t.$('.bm-edit-btn'));
    await t.settle();
    const text = t.$('#bmEditBody textarea');
    t.type(text, 'x'.repeat(2001));
    assert.equal(t.$('#bmEditSave').disabled, true);
    assert.match(t.$('#bmEditBody').textContent, /over 2000 characters/);
    assert.match(t.$('#bmEditBody').textContent, /2001 \/ 2000/);
    t.type(text, 'ok');
    assert.equal(t.$('#bmEditSave').disabled, false);
    const desc = t.$$('#bmEditBody details.bm-embed textarea')[0];
    t.type(desc, 'd'.repeat(4096));
    const add = t.$$('#bmEditBody button').find(b => b.textContent === 'Add an embed');
    t.click(add);
    t.type(t.$$('#bmEditBody details.bm-embed textarea')[1], 'e'.repeat(1905));
    assert.equal(t.$('#bmEditSave').disabled, true);
    assert.match(t.$('#bmEditBody').textContent, /over 6000 characters in total/);
    // nothing left at all
    t.type(t.$$('#bmEditBody details.bm-embed textarea')[1], '');
    t.type(desc, '');
    t.type(text, '  ');
    assert.equal(t.$('#bmEditSave').disabled, true);
    assert.match(t.$('#bmEditBody').textContent, /needs some text, an embed or an attachment/);
});

spec('a live message opens read-only with its reason and a link to the page that controls it', async () => {
    const lock = { kind: 'live', label: 'Poll', how: 'The bot updates its votes and result.', page: 'polls', pageTitle: 'Polls' };
    const t = await boot({ [`GET /manage/${G}/`]: view({ editable: false, lock }) });
    t.click(t.$('.bm-edit-btn'));
    await t.settle();
    const box = t.$('#bmEditLock');
    assert.match(box.textContent, /Poll: The bot updates its votes and result\./);
    assert.equal(box.querySelector('a').getAttribute('href'), `/manage/${G}?page=polls`);
    assert.equal(box.querySelector('a').textContent, 'Open Polls');
    assert.equal(t.$('#bmEditSave').disabled, true);
    assert.ok(t.$$('#bmEditBody textarea').every(x => x.disabled));
    t.click(t.$('#bmEditSave'));
    await t.settle();
    assert.ok(!t.fetched.some(f => f.method === 'POST'), 'nothing is sent');
});

spec('an advisory message opens editable, with its note', async () => {
    const lock = { kind: 'advisory', label: 'Custom embed', how: 'It is the posted copy of a saved embed.', page: 'custom-embeds', pageTitle: 'Custom embeds' };
    const t = await boot({ [`GET /manage/${G}/`]: view({ editable: true, lock }) });
    t.click(t.$('.bm-edit-btn'));
    await t.settle();
    assert.match(t.$('#bmEditLock').textContent, /Custom embed\. It is the posted copy of a saved embed\. Open Custom embeds/);
    assert.equal(t.$('#bmEditSave').disabled, false);
});

spec('by channel: lists the bot\'s messages, marks live ones, and continues with before', async () => {
    const item = (id, preview, lock = null) => ({ id, channelId: CH, url: `https://discord.com/channels/${G}/${CH}/${id}`, preview, createdAt: '2026-11-30T10:00:00Z', editedAt: null, embedCount: 1, attachmentCount: 0, componentCount: 0, editable: !lock, lock });
    let calls = 0;
    const t = await boot({
        [`GET /manage/${G}/bot-messages/channel/${CH}`]: (url) => {
            calls++;
            return url.includes('before=')
                ? { ok: true, items: [item('300000000000000011', 'older one')], next: null, looked: 50 }
                : { ok: true, items: [item('300000000000000012', 'a poll', { kind: 'live', label: 'Poll', how: 'The bot updates its votes.', page: 'polls', pageTitle: 'Polls' }), item('300000000000000013', 'rules post')], next: '300000000000000012', looked: 100 };
        },
    });
    const select = t.$('#bmChannel');
    t.$(`#bmChannel option[value="${CH}"]`).setAttribute('selected', '');
    select.dispatchEvent(new t.window.Event('change', { bubbles: true }));
    await t.settle();
    const rows = t.$$('#bmChannelList .cf-list-item');
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /Read-only/);
    assert.match(rows[0].textContent, /Poll: The bot updates its votes\./);
    assert.equal(rows[0].querySelector('.bm-edit-btn'), null, 'no Edit button on a live message');
    assert.equal(rows[1].querySelector('.bm-edit-btn').getAttribute('data-bm-message'), '300000000000000013');
    assert.match(rows[1].textContent, /1 embed/);
    assert.match(t.$('#bmChannelStatus').textContent, /2 messages from the bot in the 100 newest/);
    assert.equal(t.$('#bmChannelMore').hidden, false, 'older messages are available');
    t.click(t.$('#bmChannelMoreBtn'));
    await t.settle();
    assert.equal(t.fetched.at(-1).url, `/manage/${G}/bot-messages/channel/${CH}?before=300000000000000012`);
    assert.equal(t.$$('#bmChannelList .cf-list-item').length, 3);
    assert.equal(t.$('#bmChannelMore').hidden, true);
    // the text filter narrows what is shown
    t.type(t.$('#bmChannelFilter'), 'older');
    assert.deepEqual(t.$$('#bmChannelList .cf-list-item').map(r => r.hidden), [true, true, false]);
    assert.equal(calls, 2);
});

spec('by link: shows the message, or says plainly why not', async () => {
    const good = `https://discord.com/channels/${G}/${CH}/${MSG}`;
    const t = await boot({
        [`GET /manage/${G}/bot-messages/find?link=${encodeURIComponent(good)}`]: { ok: true, view: { id: MSG, channelId: CH, url: good, preview: 'Rules', createdAt: null, editedAt: null, embedCount: 0, attachmentCount: 0, componentCount: 0, editable: true, lock: null } },
        [`GET /manage/${G}/bot-messages/find?link=`]: { status: 400, ok: false, error: 'That link is for a different server. Only messages in this server can be edited here.' },
    });
    t.type(t.$('#bmLink'), good);
    t.click(t.$('#bmLinkFind'));
    await t.settle();
    assert.equal(t.$$('#bmLinkResult .cf-list-item').length, 1);
    assert.equal(t.$('#bmLinkResult .bm-edit-btn').getAttribute('data-bm-message'), MSG);
    t.type(t.$('#bmLink'), `https://discord.com/channels/${G.replace(/1$/, '2')}/${CH}/${MSG}`);
    t.click(t.$('#bmLinkFind'));
    await t.settle();
    assert.equal(t.$$('#bmLinkResult .cf-list-item').length, 0);
    assert.match(t.$('#bmLinkStatus').textContent, /different server/);
    t.type(t.$('#bmLink'), '  ');
    t.click(t.$('#bmLinkFind'));
    assert.match(t.$('#bmLinkStatus').textContent, /Paste a message link first/);
});

spec('the three tabs switch the panels', async () => {
    const t = await boot({});
    const shown = () => t.$$('[data-bm-panel]').filter(p => !p.hidden).map(p => p.getAttribute('data-bm-panel'));
    assert.deepEqual(shown(), ['recorded']);
    t.click(t.$('[data-bm-tab="channel"]'));
    assert.deepEqual(shown(), ['channel']);
    assert.equal(t.$('[data-bm-tab="channel"]').getAttribute('aria-selected'), 'true');
    assert.equal(t.$('[data-bm-tab="recorded"]').getAttribute('aria-selected'), 'false');
    t.click(t.$('[data-bm-tab="link"]'));
    assert.deepEqual(shown(), ['link']);
});
