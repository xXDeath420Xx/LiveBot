import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, renderPage } from './fixtures/page-script.js';
import { channelCommandsPage } from '../scripts/site-shots/stream-bot-import-demo.mjs';

/*
 * The Commands page of the channel bot on Kick (views/partials/channel-bot/commands-body.ejs), and the keyword replies it shares with
 * Studio Web > Commands (partials/channel-bot/responders.ejs, /js/channel-responders.js):
 *   SBOT-24  Edit on a keyword reply and on a Kick timer fills the form above; saving changes that row and nothing else about it
 *   SBOT-36  the texts say what is there
 * The page's own script runs in a small DOM; the server is a table of answers. No database, no network.
 */
const { locals } = channelCommandsPage();
const API = '/kick/api/channel/700000002';
const RESPONDERS = [
    { id: 5, trigger_text: 'discord', match_type: 'word', response: 'Join us', cooldown: 30, is_enabled: 1, rule: { all: [], any: [], none: ['nitro', '@spoilers'] }, use_count: 2 },
    { id: 6, trigger_text: 'help group', match_type: 'groups', response: 'Ask a mod', cooldown: 0, is_enabled: 0, rule: { all: ['help'], any: ['how do i', '@questions'], none: [] }, use_count: 0 },
];
const TIMERS = [{ id: 9, message: 'Drink water', interval_min: 45, is_enabled: 0, send_count: 3 }];
const open = () => openPage({ view: 'kick/channel-commands', locals, scripts: ['kick-dashboard.js', 'channel-responders.js'], inline: true, only: 'KickDash', routes: {
    [`GET ${API}/responders`]: { responders: structuredClone(RESPONDERS), phraseLists: {} }, [`GET ${API}/timers`]: { timers: structuredClone(TIMERS) },
    [`PUT ${API}/`]: { success: true }, [`POST ${API}/`]: { success: true }, [`DELETE ${API}/`]: { success: true },
} });
const row = (page, list, n) => page.$$(`#${list} .cf-list-item`)[n];
const btn = (el, text) => [...el.querySelectorAll('button')].find((b) => b.textContent === text);
const sent = (page) => page.fetched.filter((f) => f.method !== 'GET').map(({ method, url, body: { _csrf, ...body } }) => ({ method, url: url.replace(API, ''), body }));

test('a keyword reply: Edit fills every field, saving keeps whether it is on, and the form adds again afterwards', async () => {
    const page = await open();
    await page.click(btn(row(page, 'ar-list', 0), 'Edit'));
    const v = (id) => page.$(`#${id}`).value;
    assert.deepEqual(['ar-trigger', 'ar-match', 'ar-resp', 'ar-cd', 'ar-none'].map(v), ['discord', 'word', 'Join us', '30', 'nitro, @spoilers']);
    assert.equal(page.text('#ar-add'), 'Save changes');
    assert.equal(page.$('#ar-cancel').hidden, false);
    page.$('#ar-resp').value = 'Join the grove';
    await page.click(page.$('#ar-add'));
    assert.deepEqual(sent(page), [{ method: 'PUT', url: '/responders/5', body: { trigger_text: 'discord', match_type: 'word', response: 'Join the grove', cooldown: '30', rule: { all: [], any: [], none: ['nitro', '@spoilers'] }, is_enabled: true } }]);
    assert.deepEqual([page.text('#ar-add'), v('ar-trigger'), v('ar-none'), page.$('#ar-cancel').hidden], ['Add keyword reply', '', '', true]);
    assert.match(page.text('#ar-msg'), /^Saved\.$/);
    page.$('#ar-trigger').value = 'socials'; page.$('#ar-resp').value = 'Here';
    await page.click(page.$('#ar-add'));
    assert.deepEqual([sent(page)[1].method, sent(page)[1].url], ['POST', '/responders'], 'the next one is new');
});

test('a phrase group keeps its phrases, one that is off stays off, and Cancel changes nothing', async () => {
    const page = await open();
    await page.click(btn(row(page, 'ar-list', 1), 'Edit'));
    assert.equal(page.$('#ar-group-fields').hidden, false, 'the group fields are shown');
    assert.deepEqual([page.$('#ar-all').value, page.$('#ar-any').value], ['help', 'how do i, @questions']);
    await page.click(page.$('#ar-cancel'));
    assert.deepEqual([page.$('#ar-trigger').value, page.$('#ar-group-fields').hidden, sent(page).length], ['', true, 0]);
    await page.click(btn(row(page, 'ar-list', 1), 'Edit'));
    await page.click(page.$('#ar-add'));
    assert.equal(sent(page)[0].body.is_enabled, false);
    await page.click(btn(row(page, 'ar-list', 0), 'Edit'));
    await page.click(btn(row(page, 'ar-list', 0), 'Delete'));
    assert.equal(page.text('#ar-add'), 'Add keyword reply', 'a row that is gone is no longer being edited');
});

test('a Kick timer: Edit changes the message and the minutes, and a timer that is off stays off', async () => {
    const page = await open();
    await page.click(btn(row(page, 'tm-list', 0), 'Edit'));
    assert.deepEqual([page.$('#tm-msg').value, page.$('#tm-int').value], ['Drink water', '45']);
    page.$('#tm-msg').value = 'Stretch a little';
    await page.click(page.$('#tm-add'));
    assert.deepEqual(sent(page), [{ method: 'PUT', url: '/timers/9', body: { message: 'Stretch a little', interval_min: '45', is_enabled: false } }]);
    assert.deepEqual([page.text('#tm-add'), page.$('#tm-int').value], ['Add timer', '30']);
});

test('the Kick page names no aliases and replies its built-in commands do not have', async () => {
    const html = await renderPage('kick/channel-commands', locals);
    assert.doesNotMatch(html, /aliases, cooldown and reply/, 'a built-in command\'s reply cannot be changed on this page');
    assert.match(html, /Keyword replies <span/);
});
