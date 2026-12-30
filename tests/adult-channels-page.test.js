import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { realDialog } from './fixtures/dialog.js';

/*
 * What the servers with cannabis or grow commands see about the 18+ rule (MKT-8): the notice and their channels on the two
 * settings pages, the button that marks one, and the line on the overview. No database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { PermissionFlagsBits: P } = await import('discord.js');
const { default: pool } = await import('../utils/db.js');
const { ADULT_ONLY_FROM, ADULT_ONLY_FROM_DAY } = await import('../core/adult-channels.js');
const { adultChannelState, adultChannelNeed, ADULT_ONLY_FROM_TEXT } = await import('../core/adult-channel-notice.js');
const { invalidate } = await import('../core/feature-config.js');
const { agreementNeeds, loadAgreementState } = await import('../core/settings-agreement.js');
const { findProblems } = await import('../core/perm-drift-logic.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const { registerAdultChannelRoute } = await import('../dashboard/routes/adult-channels.js');
const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', BOT = '500000000000000001', MOD = '200000000000000001', HELPER = '200000000000000002', MEMBER = '200000000000000003';
const LOUNGE = '300000000000000001', ADULTS = '300000000000000002', LOCKED = '300000000000000003', GENERAL = '300000000000000004', CATEGORY = '300000000000000005';

let config, clocks, failing;
const real = { execute: pool.execute, query: pool.query };
test.after(() => { Object.assign(pool, real); });
pool.execute = pool.query = async (sql, p = []) => {
    if (/FROM guild_feature_config/.test(sql)) return [config[p[1]] ? [{ config: JSON.stringify(config[p[1]]) }] : []];
    if (failing) throw new Error('database away');
    if (/FROM fourtwenty_panels/.test(sql)) return [clocks.map((id) => ({ channel_id: id }))];
    return [[]];
};

const allow = (...flags) => ({ has: (f) => [].concat(f).every((x) => flags.includes(x)) });
let edits, guild;
function makeGuild() {
    edits = [];
    const me = { id: BOT };
    const people = new Map([[MOD, allow(P.ManageGuild, P.ManageChannels)], [HELPER, allow(P.ManageGuild)], [MEMBER, allow(P.ManageGuild)]]
        .map(([id, permissions]) => [id, { id, permissions, user: { username: id }, roles: { highest: { position: 3 } } }]));
    const g = { id: G, name: 'A server', ownerId: '900000000000000001', memberCount: 50, channels: { cache: new Map() }, roles: { cache: new Map() },
        members: { me, cache: people, fetch: async (id) => people.get(id) ?? Promise.reject(new Error('Unknown Member')) } };
    const add = (id, name, over = {}) => g.channels.cache.set(id, { id, name, type: 0, nsfw: false, parent: null, guild: g,
        // The helper may manage #lounge only; the bot may not manage #locked.
        permissionsFor: (who) => (who.id === BOT ? allow(P.ViewChannel, ...(id === LOCKED ? [] : [P.ManageChannels])) : who.id === HELPER && id === LOUNGE ? allow(P.ManageChannels) : who.permissions),
        edit: async function (change) { edits.push([this.name, change]); this.nsfw = change.nsfw; return this; }, ...over });
    add(LOUNGE, 'lounge'); add(ADULTS, 'adults', { nsfw: true }); add(LOCKED, 'locked'); add(GENERAL, 'general'); add(CATEGORY, 'Community', { type: 4 });
    return g;
}
/** A pattern with the date of the rule in it, so that moving the date is one change (core/adult-channels.js). */
const dated = (pattern) => new RegExp(pattern.source.replaceAll('THE_MOMENT', ADULT_ONLY_FROM_TEXT).replaceAll('THE_DAY', ADULT_ONLY_FROM_DAY));
const at = (t, ms) => { t.mock.timers.reset(); t.mock.timers.enable({ apis: ['Date'], now: ADULT_ONLY_FROM.getTime() + ms }); };
const BEFORE = -86_400_000, AFTER = 60_000;
test.beforeEach(() => { guild = makeGuild(); config = { cannabis: { enabled: 1, leaderboard_channel_id: LOCKED, circle_channel_id: LOUNGE } }; clocks = [LOUNGE]; failing = false; for (const f of ['cannabis', 'grow']) invalidate(f, G); });

const app = express();
app.set('views', path.join(ROOT, 'dashboard/views')); app.set('view engine', 'ejs');
app.engine('ejs', createViewEngine({ viewsDir: path.join(ROOT, 'dashboard/views'), publicDir: path.join(ROOT, 'dashboard/public') }).engine);
app.use(express.urlencoded({ extended: true }));
const recorded = [];
const asUser = (req, res, next) => { req.user = { id: req.get('x-user') || MOD, username: 'maple' }; req.guildObject = guild; next(); };
app.get('/page/:feature', async (req, res) => res.render('partials/manage/feature-config', {
    guild, channels: [...(guild.channels.cache.values?.() ?? [])], roles: [], featureKey: req.params.feature, featureConfigSpecs: FEATURE_SPECS, ...await loadManageSection(req.params.feature, G, guild),
}));
registerAdultChannelRoute(app, { checkAuth: asUser, checkGuildAdmin: (req, res, next) => next(), record: async (row) => { recorded.push(row); } });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.closeAllConnections(); server.close(); });
/** The section about 18+ channels, as text and as markup. */
async function section(feature = 'cannabis') {
    const page = await (await fetch(`${base}/page/${feature}`)).text();
    const html = page.slice(page.indexOf('<section class="cf-section" id="adult-channels"'), page.indexOf('<div id="fc-root">'));
    return { html, text: html.replace(/<script>[^]*<\/script>/, '').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
}
const mark = async (body, user = MOD) => (await fetch(`${base}/manage/${G}/edit-adult-channel`, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded', 'x-user': user }, body: new URLSearchParams({ page: 'cannabis', ...body }) })).json();

test('the page before the date: when, what changes, which channels are marked, and what goes on where', async (t) => {
    at(t, BEFORE);
    const { html, text } = await section();
    assert.match(text, dated(/From THE_MOMENT, these commands only answer in channels marked 18\+ in Discord\. Until then nothing changes\./));
    assert.match(text, /Marked already .* #adults /);
    assert.match(text, dated(/#lounge Not marked Chosen under Smoke circle channel\. From THE_DAY commands do not answer here until it is marked\. The bot posts here by itself: 4:20 clock\. From THE_DAY that stops until the channel is marked\. Mark #lounge as age-restricted/));
    assert.match(text, dated(/#locked Not marked The bot posts here by itself: Leaderboard\. From THE_DAY that stops until the channel is marked\. The bot does not have Manage Channels here, so mark it in Discord\./));
    assert.match(html, /href="https:\/\/support\.discord\.com\/hc\/en-us\/articles\/115000084051-Age-Restricted-Channels-and-Content"/);
    assert.doesNotMatch(text, /undefined|null|\[object/);
    // Everything one can press or choose has a name, and the list offers only what the bot can mark and what is not on the page already.
    for (const [, id] of html.matchAll(/<select[^>]* id="([^"]+)"/g)) assert.match(html, new RegExp(`<label[^>]* for="${id}"`));
    for (const [, inside] of html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)) assert.ok(inside.trim());
    assert.deepEqual([...html.matchAll(/<option value="(\d+)">/g)].map((m) => m[1]), [GENERAL]);
});

test('the page after the date, and a server where the commands answer nowhere', async (t) => {
    at(t, AFTER);
    let { text } = await section();
    assert.match(text, /These commands only answer in channels marked 18\+ in Discord\. Somebody who uses one/);
    assert.match(text, /Commands do not answer here until it is marked/);
    assert.match(text, /4:20 clock\. That has stopped until the channel is marked\./);
    assert.doesNotMatch(text, dated(/THE_DAY|Until then|answer nowhere/));
    guild.channels.cache.get(ADULTS).nsfw = false;
    ({ text } = await section());
    assert.match(text, /No channel in this server is marked, so they answer nowhere\./);
    assert.match(text, /Marked already .* None yet/);
});

test('grow: limited to a channel that is not marked', async (t) => {
    at(t, BEFORE);
    config.grow = { enabled: 1, allowed_channels: JSON.stringify([GENERAL]), journal_channel_id: GENERAL };
    const { text } = await section('grow');
    assert.match(text, /None of the channels the commands are limited to is marked yet\./);
    assert.match(text, /Of these, commands answer in the ones that are chosen under Restrict to channels\. #adults/);
    assert.match(text, dated(/#general Not marked Chosen under Restrict to channels\. .* The bot posts here by itself: Journal posts\. From THE_DAY that stops until the channel is marked\./));
    assert.match(text, /What the bot posts by itself follows the same rule: journal posts, daily tips, competitions and reminders\. A reminder comes by DM instead, or waits where reminder DMs are off\./);
});

test('the notice shows when the channels cannot be read, and no other page has it', async (t) => {
    at(t, BEFORE);
    guild.channels.cache = { get: () => null };
    assert.match((await section()).text, dated(/From THE_DAY.*could not be read just now/));
    guild = makeGuild();
    assert.equal((await section('fun')).html, '');
});

test('marking a channel: with the right in Discord, and the name in the audit log', async () => {
    assert.deepEqual(await mark({ channelId: LOUNGE }), { success: true, message: '#lounge is marked as age-restricted now.' });
    assert.deepEqual(edits, [['lounge', { nsfw: true, reason: `Marked as age-restricted on the dashboard by maple (${MOD})` }]]);
    assert.equal(recorded.at(-1).summary, 'Marked #lounge as age-restricted (18+)');
    assert.match((await mark({ channelId: LOUNGE })).message, /marked already/);
    assert.equal(edits.length, 1);
});

test('marking a channel: who may not, and what cannot be', async () => {
    assert.match((await mark({ channelId: GENERAL }, MEMBER)).error, /You need the Manage Channels permission/);
    assert.match((await mark({ channelId: GENERAL }, HELPER)).error, /You need the Manage Channels permission/);
    assert.match((await mark({ channelId: LOCKED })).error, /The bot does not have Manage Channels in #locked\. Mark it in Discord/);
    for (const channelId of ['', CATEGORY, '300000000000000099']) assert.match((await mark({ channelId })).error, /Pick one of the channels/);
    assert.deepEqual(edits, []);
    assert.equal((await mark({ channelId: LOUNGE }, HELPER)).success, true, 'the right in that one channel is enough');
    guild.channels.cache.get(GENERAL).edit = async () => { throw new Error('Missing Permissions'); };
    assert.match((await mark({ channelId: GENERAL })).error, /Discord refused, so #general is not marked/);
});

test('the button asks first, by the name of the channel', async (t) => {
    let parseHTML;
    try { ({ parseHTML } = await import('linkedom')); } catch { return t.skip('linkedom is not installed'); }
    at(t, BEFORE);
    const { html } = await section();
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    const d = realDialog(window), sent = [];
    document.addEventListener('submit', (e) => sent.push(e.target));
    const [one, any] = document.querySelectorAll('form');
    await d.fire(one, 'submit');
    assert.deepEqual([d.title(), d.buttons()], ['Mark #lounge as age-restricted?', ['Not now', 'Mark it']]);
    assert.match(d.text(), /^Discord then asks everybody who opens it to confirm that they are 18 or older/);
    await d.press('Not now');
    assert.equal(sent.length, 0, 'nothing is sent');
    any.querySelectorAll('option')[1].setAttribute('selected', '');
    await d.fire(any, 'submit');
    assert.equal(d.title(), 'Mark #general as age-restricted?', 'the channel that was picked');
    await d.press('Mark it');
    assert.deepEqual(sent, [any]);
});

test('the overview: for these servers until the date, afterwards only when something is missing, and never posted', async (t) => {
    const lines = async () => agreementNeeds(await loadAgreementState(G, async () => [], guild));
    at(t, BEFORE);
    let [need, ...others] = await lines();
    assert.deepEqual([need.page, others.length], ['cannabis', 0], 'grow is off here');
    assert.match(need.text, dated(/^From THE_MOMENT, the Cannabis Community commands only answer in channels marked 18\+ in Discord\. 1 channel is marked here\. These stop too until their channel is marked: Leaderboard in #locked, 4:20 clock in #lounge\.$/));
    assert.equal(findProblems([need], {})[0].quiet, true, 'shown on the dashboard only');
    at(t, AFTER);
    [need] = await lines();
    assert.equal(need.text, 'Not posted any more, because the channel is not marked 18+ in Discord: Leaderboard in #locked, 4:20 clock in #lounge.');
    assert.equal(findProblems([need], {})[0].quiet, true, 'still on the dashboard only');
    for (const id of [LOUNGE, LOCKED]) guild.channels.cache.get(id).nsfw = true;
    assert.deepEqual(await lines(), [], 'marked: nothing left to say');
    guild.channels.cache.get(LOUNGE).nsfw = false;
    guild.channels.cache.set('300000000000000006', { id: '300000000000000006', name: 'a thread', type: 11, isThread: () => true, parentId: LOUNGE, parent: guild.channels.cache.get(LOUNGE), guild });
    clocks = ['300000000000000006'];
    assert.match((await lines())[0].text, /4:20 clock in #lounge\.$/, 'a thread counts as its channel');
    clocks = [];
    assert.deepEqual(await lines(), []);
    for (const id of [ADULTS, LOCKED]) guild.channels.cache.get(id).nsfw = false;
    assert.match((await lines())[0].text, /No channel here is marked, so they answer nowhere/);
    config.cannabis.enabled = 0; invalidate('cannabis', G);
    assert.deepEqual(await lines(), []);
    assert.equal(adultChannelNeed(await adultChannelState(guild, 'grow')), null);
});
