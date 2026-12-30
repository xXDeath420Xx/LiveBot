import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { G, OWNER, db, world, close } from './fixtures/basics-world.js';
import { BASICS } from '../core/basics.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { handleSetupButton, handleSetupChannelSelect, handleSetupSelect } from '../interactions/setup-wizard-handler.js';
import { renderHome } from '../core/setup-wizard.js';
import { extractFields } from '../core/settings-index.js';

/*
 * "Turn on the basics" as people meet it: the button on top of the setup checklist and of Protection settings (_setup-checklist.ejs,
 * protection-settings.ejs and _basics.ejs in partials/manage, run with a DOM and stand-in answers), and the first choice in the
 * preset menu of /setup.
 */
after(close);
const LOG = '200000000000000001';
const settle = () => new Promise((r) => setTimeout(r, 15));

const viewsDir = path.join(import.meta.dirname, '../dashboard/views');
const render = (partial) => createViewEngine({ viewsDir, cache: false }).renderFile(path.join(viewsDir, `partials/manage/${partial}.ejs`), { guild: { id: G }, csrfToken: 'token' });
const html = { checklist: render('_setup-checklist'), settings: render('protection-settings') };

/** A page in a DOM with its scripts running. `answers`: "GET /basics" -> body, or an Error; `own` the same for the page's own requests. */
async function open(page, own, answers = {}) {
    const { window, document } = parseHTML(`<html><head></head><body>${page}</body></html>`);
    const asked = []; let reloads = 0;
    const context = vm.createContext({
        window, document, setTimeout, clearInterval, location: { reload: () => { reloads++; } },
        fetch: async (url, o = {}) => {
            const what = `${o.method || 'GET'} ${url.replace(`/api/guilds/${G}`, '')}`;
            if (what in own) return { ok: true, json: async () => own[what] };
            if (!what.includes('/protection-settings')) asked.push([what, o.body ? JSON.parse(o.body) : null]);
            const a = answers[what];
            return a === undefined || a instanceof Error ? { ok: false, status: 400, json: async () => ({ error: a?.message || 'No such thing' }) } : { ok: true, json: async () => a };
        },
    });
    for (const s of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(s[1], context);
    await settle();
    const $ = (id) => document.getElementById(id);
    const click = async (node) => { node.dispatchEvent(new window.Event('click', { bubbles: true })); await settle(); };
    return { $, click, asked, reloads: () => reloads, text: () => $('cfk-basics-body').textContent, close: () => $('cfk-basics-dialog').dispatchEvent(new window.Event('close')) };
}
/** The overview's checklist card with these protections off. */
const card = (off, answers) => {
    const items = ['raid', 'antiNuke', 'phishing', 'selfbot', 'welcome'].map((key) => ({ key, kind: 'recommended', label: `Turn on ${key}`, why: '', page: 'security', field: null, guide: null, done: !off.includes(key) }));
    return open(html.checklist, { 'GET /insight/checklist': { items, total: 5, done: 5 - off.length, complete: !off.length, hidden: false } }, answers);
};
/** Protection settings with these states: true or false, null = could not be read. */
const settings = (states, answers, canConfigure = true) => open(html.settings, { 'GET /protection-settings/': {
    actor: { canConfigure }, pause: { paused: false }, users: [], roles: [], globalBan: [], bots: [], held: [], managers: [], guildRoles: [],
    overview: { protections: Object.fromEntries(Object.entries(states).map(([k, on]) => [k, on && { on, action: 'alert' }])), otherLists: {} },
} }, answers);
const plan = (more = {}) => ({
    items: [{ key: 'raid', label: 'Raid detection', on: false, does: 'It tells your moderators.', missing: [] }, { key: 'antiNuke', label: 'Anti-nuke', on: false, does: 'It takes roles away.', missing: ['Manage Roles', 'View Audit Log'] },
        { key: 'phishing', label: 'Phishing links', on: true }, { key: 'selfbot', label: 'Self-bot detection', on: true }],
    off: 2, ready: 1, log: { id: LOG, name: 'mod-log' }, channels: [], suggested: null, canCreate: false, ...more,
});

test('the button is there only while one of the four is off, and nothing is asked or changed by itself', async () => {
    assert.equal((await card([])).$('cfk-basics').hidden, true);
    assert.equal((await card(['welcome'])).$('cfk-basics').hidden, true, 'the rest of the checklist is not its business');
    for (const { key } of BASICS) assert.equal((await card([key])).$('cfk-basics').hidden, false, key);
    const c = await card(['raid', 'selfbot', 'welcome']);
    assert.match(c.$('cfk-basics-why').textContent, /2 of the four are off here\. You see what changes before it does\.$/);
    assert.deepEqual(c.asked, []);
});

test('Protection settings has the same button at the top, so it is still found when the checklist was hidden', async () => {
    const four = { raid: true, antiNuke: true, phishing: true, selfbot: true };
    const shown = async (...a) => !(await settings(...a)).$('cfk-basics').hidden;
    assert.equal(await shown({ ...four, joinGate: false, nameFilters: false }), false, 'the others are not its business');
    for (const { key } of BASICS) assert.equal(await shown({ ...four, [key]: false }), true, key);
    assert.equal(await shown({ ...four, raid: null }), false, 'unknown is not off');
    assert.equal(await shown({ ...four, raid: false }, {}, false), false, 'not for people who can only look');

    const s = await settings({ ...four, raid: false }, { 'GET /basics': plan(), 'POST /basics': { on: ['Raid detection'], stayed: [], log: { name: 'mod-log', made: false }, changeId: 7 } });
    assert.equal(s.$('protectionSettingsPage').querySelector('section, .cf-basics').id, 'cfk-basics', 'before every section');
    assert.match(s.$('cfk-basics-why').textContent, /1 of the four is off here\./);
    assert.deepEqual(s.asked, []);
    await s.click(s.$('cfk-basics-open'));
    await s.click(s.$('cfk-basics-go'));
    assert.deepEqual(s.asked, [['GET /basics', null], ['POST /basics', {}]]);
    s.close();
    assert.equal(s.reloads(), 1);
});

test('the settings search finds it on Protection settings, and the way in opens the dialog', () => {
    const found = extractFields(fs.readFileSync(path.join(viewsDir, 'partials/manage/_basics.ejs'), 'utf8')).find((f) => f.label === 'Turn on the basics');
    const { document } = parseHTML(html.settings);
    const dialog = document.getElementById(found.field).closest('dialog');
    assert.equal(document.querySelector(`[aria-controls="${dialog.id}"]`).id, 'cfk-basics-open', 'cf-field-search.js presses what controls a closed dialog');
});

test('the dialog says what is off, what it will do, what is in the way and where alerts go; then one press', async () => {
    const c = await card(['raid', 'antiNuke'], {
        'GET /basics': plan({ items: [{ key: 'raid', label: 'Raid detection', on: false, does: 'It tells your moderators.', except: { text: 'One exception. Off:', name: 'That <b>rule</b>', page: 'phishing', field: 'cfk-x' }, missing: [] }, ...plan().items.slice(1)] }),
        'POST /basics': { on: ['Raid detection'], stayed: [{ label: 'Anti-nuke', why: 'The bot needs <b>Manage Roles</b>.' }], log: { name: 'mod-log', made: false }, changeId: 7 },
        'POST /changes/7/revert': { success: true, message: 'Off again: raid detection' },
    });
    await c.click(c.$('cfk-basics-open'));
    const link = c.$('cfk-basics-body').querySelector('a');
    assert.deepEqual([link.textContent, link.getAttribute('href')], ['That <b>rule</b>', `/manage/${G}?page=phishing&field=cfk-x`]);
    assert.match(c.text(), /Raid detectionIt tells your moderators\.One exception\. Off: That <b>rule<\/b>\.Anti-nukeIt takes roles away\.Stays off for now: the bot's role needs Manage Roles and View Audit Log\./);
    assert.match(c.text(), /On already, and left as they are: Phishing links and Self-bot detection\./);
    assert.match(c.text(), /#mod-log, the log channel this server uses already\./);
    assert.deepEqual([c.$('cfk-basics-go').textContent, c.$('cfk-basics-go').disabled, c.$('cfk-basics-undo').hidden], ['Turn on 1 protection', false, true]);

    await c.click(c.$('cfk-basics-go'));
    assert.deepEqual(c.asked.at(-1), ['POST /basics', {}]);
    assert.match(c.text(), /^Switched on: Raid detection\.Alerts go to #mod-log\.Anti-nuke stays offThe bot needs <b>Manage Roles<\/b>\./, 'said as text');
    assert.deepEqual([c.$('cfk-basics-go').hidden, c.$('cfk-basics-leave').textContent, c.reloads()], [true, 'Done', 0]);
    await c.click(c.$('cfk-basics-undo'));
    assert.deepEqual(c.asked.at(-1), ['POST /changes/7/revert', {}]);
    assert.equal(c.$('cfk-basics-status').textContent, 'Off again: raid detection.');
    c.close();
    assert.equal(c.reloads(), 1, 'the overview is loaded again when something changed');
});

test('no log channel: a private one is offered first, or one of the list; a refusal is shown and can be tried again', async () => {
    const channels = [{ id: LOG, name: 'general', open: true }, { id: '200000000000000002', name: 'staff', open: false }];
    const c = await card(['raid'], { 'GET /basics': plan({ log: null, channels, canCreate: true }), 'POST /basics': new Error('Discord did not let the bot make the channel.') });
    await c.click(c.$('cfk-basics-open'));
    assert.deepEqual([...c.$('cfk-basics-channel').querySelectorAll('option')].map((o) => o.textContent), ['A new channel #mod-log, for staff only', '#general (everyone can read it)', '#staff']);
    assert.match(c.text(), /becomes its mod log/);
    await c.click(c.$('cfk-basics-go'));
    assert.deepEqual(c.asked.at(-1), ['POST /basics', { create_channel: true }]);
    assert.deepEqual([c.$('cfk-basics-status').textContent, c.$('cfk-basics-go').disabled], ['Discord did not let the bot make the channel.', false]);
    c.close();
    assert.equal(c.reloads(), 0);

    const none = await card(['raid'], { 'GET /basics': plan({ log: null, channels }) });
    await none.click(none.$('cfk-basics-open'));
    await none.click(none.$('cfk-basics-go'));
    assert.deepEqual([none.$('cfk-basics-status').textContent, none.asked.length], ['Choose a channel for the alerts first.', 1]);
    const named = await card(['raid'], { 'GET /basics': plan({ log: null, channels, suggested: '200000000000000002', canCreate: true }), 'POST /basics': { on: [], stayed: [], log: null, changeId: null } });
    await named.click(named.$('cfk-basics-open'));
    await named.click(named.$('cfk-basics-go'));
    assert.deepEqual(named.asked.at(-1), ['POST /basics', { channel_id: '200000000000000002' }], 'a channel called like a staff log is chosen beforehand');
    assert.match(named.text(), /^All four are on already\./);
});

// ── /setup ───────────────────────────────────────────────────────────────────

/** A press in /setup by somebody with (or without) Manage Server; resolves to the message as it looks afterwards. */
async function press(handler, guild, customId, values = [], manager = true) {
    let shown = null; let said = null;
    await handler({
        customId, values, guild, guildId: G, user: { ...OWNER, tag: 'owner' }, inGuild: () => true, memberPermissions: { has: (p) => manager && p === P.ManageGuild },
        deferUpdate: async () => {}, update: async (m) => { shown = m; }, editReply: async (m) => { shown = m; }, reply: async (m) => { said = m.content; }, followUp: async (m) => { said = m.content; },
    });
    return { said, embed: shown?.embeds[0].data, buttons: (shown?.components || []).flatMap((r) => r.components.map((c) => c.data.custom_id)) };
}

test('/setup: the basics come first in the menu, with the same plan and the same press', async () => {
    const { guild, addChannel } = world({ rows: { moderation_config: { mod_log_channel_id: LOG }, phishing_config: { enabled: 1 } } });
    addChannel(LOG, 'mod-log');
    const menu = (await renderHome(G)).components[0].components[0].options.map((o) => o.data);
    assert.deepEqual([menu[0].label, menu[0].value], ['The basics', 'basics']);
    assert.ok(menu[0].description.length <= 100);

    const shown = await press(handleSetupSelect, guild, 'setup_preset_menu', ['basics']);
    assert.deepEqual(shown.embed.fields.map((f) => f.name), ['Raid detection', 'Anti-nuke', 'Self-bot detection', 'On already', 'Where alerts go']);
    assert.deepEqual(shown.buttons, ['setup_apply_basics', 'setup_home_x']);
    assert.equal(db.writes.length, 0, 'looking changes nothing');

    const refused = await press(handleSetupButton, guild, 'setup_apply_basics', [], false);
    assert.match(refused.said, /Manage Server/);
    assert.equal(db.writes.length, 0);
    const done = await press(handleSetupButton, guild, 'setup_apply_basics');
    assert.match(done.embed.description, /^Switched on: Raid detection, Anti-nuke, Self-bot detection\. Alerts go to <#200000000000000001>\.$/);
    assert.deepEqual([db.changes[0].revertable, db.changes[0].user_id], [1, OWNER.id], 'can be undone on the dashboard');
    assert.match((await press(handleSetupSelect, guild, 'setup_preset_menu', ['basics'])).embed.description, /are all on\./);
});

test('/setup without a log channel: picking one, or having one made, is the press', async () => {
    const { guild, addChannel } = world();
    addChannel(LOG, 'staff');
    const shown = await press(handleSetupSelect, guild, 'setup_preset_menu', ['basics']);
    assert.deepEqual(shown.buttons, ['setup_chan_basics', 'setup_apply_basics_new', 'setup_home_x']);
    const text = (name) => shown.embed.fields.find((f) => f.name === name).value;
    assert.match(text('Anti-nuke'), /10 channels, 10 roles or 100 messages, bans or kicks 10 people, or makes 10 webhooks, 50 channels or 50 roles within 5 minutes/);
    assert.match(text('Phishing links'), /is banned\. You can switch that off: \[Ban for scam pictures\]\(https:\/\/[^/]+\/manage\/100000000000000001\?page=phishing&field=cfk-phish-picture-ban\)\.$/);
    assert.ok(shown.embed.fields.every((f) => f.value.length <= 1024));
    const done = await press(handleSetupChannelSelect, guild, 'setup_chan_basics', [LOG]);
    assert.match(done.embed.description, /Phishing links, Self-bot detection\. Alerts go to <#200000000000000001>/);
    assert.equal(db.rows.moderation_config.mod_log_channel_id, LOG);

    const other = world();
    await press(handleSetupButton, other.guild, 'setup_apply_basics_new');
    assert.deepEqual([other.guild.channels.made.length, other.guild.channels.made[0].type, db.rows.moderation_config.mod_log_channel_id], [1, ChannelType.GuildText, '200000000000000099']);
});
