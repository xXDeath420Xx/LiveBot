import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import express from 'express';
import { Collection, EmbedBuilder, PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';

/*
 * "Send a test" on the protection pages. The sample is posted by the function that posts the real alert, so it looks the
 * same and goes to the same channel; it is marked, its buttons are off, nobody is pinged, and when it does not arrive the
 * answer says why.
 */
const G = '100000000000000701';
const ALERTS = '100000000000000702';
const MOD_LOG = '100000000000000703';
const SERVER_LOG = '100000000000000704';
const ADMIN = '200000000000000701';
const PING = '400000000000000701';
let rows;            // table -> row
const writes = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    const table = /FROM (\w+)/.exec(q)?.[1];
    if (/^SELECT/i.test(q)) return [rows[table] ? [rows[table]] : []];
    writes.push(q);
    return [{ affectedRows: 0, insertId: 5 }];
}
pool.execute = answer;
pool.query = answer;

const { TESTS, sendTest, testView } = await import('../core/test-alerts.js');
const { default: route } = await import('../dashboard/routes/api/features/test-alerts.js');
const { default: serverCommand } = await import('../commands/info/server.js');
const { default: PhishingDetectionManager } = await import('../core/phishing-detection-manager.js');
const { changeLogMiddleware } = await import('../core/dashboard-changes.js');
await Promise.all(['raid-detection-manager', 'selfbot-detection-manager', 'adaptive-spam-manager', 'global-ban-manager', 'anti-nuke-manager', 'message-threats',
    'link-filter', 'commission-spam-filter', 'word-filter', 'join-gate', 'dm-spam-reports', 'raid-lockdown'].map((m) => import(`../core/${m}.js`)));
const app = express();
app.use((req, res, next) => { req.user = { id: ADMIN }; next(); }, changeLogMiddleware());
app.use('/api/guilds/:guildId/test-alerts', express.json(), route);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.close(); delete global.botManager; pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { rows = {}; writes.length = 0; });

const ALL = [P.ViewChannel, P.SendMessages, P.EmbedLinks];
/** A server with an alert channel, a mod log and a server log. `blind`: { channel id: the permissions the bot lacks there } */
function made({ blind = {}, refuse = null } = {}) {
    const bot = { id: '900000000000000701', tag: 'Bot#0001', username: 'Bot', bot: true, createdTimestamp: Date.now() - 9e10, displayAvatarURL: () => 'https://cdn.example/a.png', toString: () => '<@900000000000000701>' };
    const channel = (id, name) => ({
        id, name, sent: [], type: 0, isTextBased: () => true, toString: () => `<#${id}>`,
        permissionsFor: () => ({ has: (flag) => ALL.includes(flag) && !(blind[id] || []).includes(flag) }),
        send: async function (p) { if (refuse) throw new Error(refuse); this.sent.push(p); return { id: '1', channelId: id }; },
    });
    const cache = new Collection([[ALERTS, channel(ALERTS, 'alerts')], [MOD_LOG, channel(MOD_LOG, 'mod-log')], [SERVER_LOG, channel(SERVER_LOG, 'server-log')]]);
    const guild = {
        id: G, name: 'Test server', ownerId: '1', client: { user: bot }, roles: { cache: new Collection([[PING, { id: PING }]]) },
        channels: { cache, fetch: async (id) => cache.get(id) ?? null }, members: { me: { id: bot.id, user: bot, joinedTimestamp: 1 }, cache: new Collection() },
        owner: { id: '1', dms: [], send: async (p) => { guild.owner.dms.push(p); } }, fetchOwner: async () => guild.owner,
    };
    guild.at = (id) => cache.get(id).sent;
    return guild;
}
/** Settings that name the alert channel, for every protection. */
const ON = {
    raid_detection_config: { enabled: 1, action: 'ban', join_timeframe_seconds: 30, alert_channel_id: ALERTS },
    selfbot_detection_config: { enabled: 1, action: 'mute', alert_channel_id: ALERTS },
    adaptive_spam_config: { enabled: 1, action: 'mute', alert_channel_id: ALERTS },
    invite_filter_config: { enabled: 1, action: 'delete', log_channel_id: ALERTS },
    phishing_config: { enabled: 1, action: 'delete', alert_channel_id: ALERTS, threat_channel_id: ALERTS, obf_enabled: 1 },
    global_ban_config: { enabled: 1, mode: 'standard', alert_channel_id: ALERTS },
    anti_nuke_config: { enabled: 1, action_on_trigger: 'strip', alert_channel_id: ALERTS, notify_owner: 1 },
    link_policy_config: { enabled: 1, review_channel_id: ALERTS },
    commission_spam_config: { enabled: 1, log_channel_id: ALERTS },
    automod_rules: { id: 1, is_enabled: 1, config: JSON.stringify({ words: ['x'], flag_channel_id: ALERTS, ping_role_ids: [PING] }) },
    join_gate_config: { guild_id: G, age_gate_enabled: 1, log_channel_id: ALERTS, dm_report_enabled: 1, dm_report_channel_id: ALERTS },
};
const rowsOf = (p) => (p.components || []).flatMap((r) => r.components);

test('every protection: the sample arrives in its channel, marked, with its buttons off and nobody pinged', async () => {
    rows = { ...ON };
    const titles = {};
    for (const key of Object.keys(TESTS)) {
        const guild = made();
        const out = await sendTest(guild, key, { by: ADMIN });
        assert.equal(out.ok, true, `${key}: ${out.text}`);
        assert.equal(out.warn, false, `${key}: ${out.text}`);
        assert.match(out.text, /^Sent to #alerts\./, key);
        assert.equal(guild.at(ALERTS).length, 1, key);
        const [post] = guild.at(ALERTS);
        const embed = post.embeds[0].data;
        assert.match(`${post.content ?? ''} ${embed.description ?? ''}`, /\*\*This is a test\*\* sent by <@200000000000000701>/, key);
        assert.equal(`${post.content ?? ''} ${embed.description ?? ''}`.match(/This is a test\*\*/g).length, 1, `${key}: said once`);
        assert.deepEqual(post.allowedMentions, { parse: [] }, key);
        assert.ok(rowsOf(post).every((b) => b.disabled === true), `${key}: its buttons are off`);
        assert.doesNotMatch(JSON.stringify(embed), /undefined|null|NaN/, key);
        titles[key] = embed.title;
    }
    assert.match(Object.values(titles).join('|'), /RAID DETECTED.*Server Lockdown Started.*SELF-BOT.*SPAM DETECTED.*Invite Link Blocked.*Phishing Link Detected.*Review alert.*Global Ban Alert.*Anti-Nuke Triggered.*needs a decision.*Commission ad removed.*Filtered word.*account too new.*DM-spam report/);
    assert.deepEqual(writes.filter((q) => /INSERT INTO (phishing_detections|spam_profiles|raid_incidents|infractions|scam_reports)/.test(q)), [], 'nothing is recorded as a detection');
});

test('the sample is the real card: a phishing alert differs only in its data, its mark and its buttons', async () => {
    rows = { ...ON };
    const guild = made();
    await sendTest(guild, 'phishing', { by: ADMIN });
    const manager = Object.create(PhishingDetectionManager.prototype);
    Object.defineProperty(manager, 'domainSet', { value: new Set(['evil.example']) });
    const real = made();
    await manager.takeAction({ guild: real, author: real.client.user, channel: real.channels.cache.get(MOD_LOG), member: null, delete: async () => {} }, 'evil.example', 'https://evil.example/x', { action: 'delete', alert_channel_id: ALERTS, dm_user: 0 });
    const shape = (p) => ({ title: p.embeds[0].data.title, fields: p.embeds[0].data.fields.map((f) => f.name), buttons: rowsOf(p).map((b) => b.label ?? b.data.label) });
    assert.deepEqual(shape(guild.at(ALERTS)[0]), shape(real.at(ALERTS)[0]));
});

test('no channel chosen: it goes where real alerts go, and the answer says so', async () => {
    rows = { raid_detection_config: { enabled: 1, action: 'alert' }, moderation_config: { mod_log_channel_id: MOD_LOG } };
    const guild = made();
    const out = await sendTest(guild, 'raid', { by: ADMIN });
    assert.equal(guild.at(MOD_LOG).length, 1);
    assert.equal(out.text, 'Sent to #mod-log. No alert channel is chosen, so alerts go to your mod log or server log.');
    rows = { raid_detection_config: { enabled: 1 } };
    const nowhere = await sendTest(made(), 'raid', { by: ADMIN });
    assert.deepEqual([nowhere.ok, nowhere.text], [false, 'It could not be sent. No channel is chosen for it. The server has no mod log or server log to use instead.']);
    rows = { link_policy_config: { enabled: 1 } };
    assert.equal((await sendTest(made(), 'links', { by: ADMIN })).text, 'It could not be sent. No channel is chosen for it.');
});

test('a channel the bot cannot post in, or that was deleted, is named with the reason', async () => {
    rows = { ...ON, moderation_config: { mod_log_channel_id: MOD_LOG } };
    for (const [missing, name] of [[P.ViewChannel, 'View Channel'], [P.SendMessages, 'Send Messages'], [P.EmbedLinks, 'Embed Links']]) {
        const guild = made({ blind: { [ALERTS]: [missing] } });
        const out = await sendTest(guild, 'raid', { by: ADMIN });
        assert.equal(out.text, `Sent to #mod-log. You chose #alerts, but the bot has no ${name} permission there.`);
        assert.deepEqual([out.ok, out.warn, guild.at(MOD_LOG).length], [true, true, 1]);
    }
    rows = { link_policy_config: { enabled: 1, review_channel_id: '100000000000000799' } };
    const gone = await sendTest(made(), 'links', { by: ADMIN });
    assert.deepEqual([gone.ok, gone.text], [false, 'It could not be sent. The channel you chose no longer exists.']);
    rows = { ...ON };
    const refused = await sendTest(made({ refuse: 'Missing Access' }), 'globalban', { by: ADMIN });
    assert.deepEqual([refused.ok, refused.text], [false, 'It could not be sent. Discord refused it in #alerts: Missing Access.']);
});

test('switched off: the sample still shows, and the answer says real ones will not come', async () => {
    rows = { selfbot_detection_config: { enabled: 0, alert_channel_id: ALERTS } };
    const out = await sendTest(made(), 'selfbot', { by: ADMIN });
    assert.deepEqual([out.ok, out.warn], [true, true]);
    assert.match(out.text, /Self-bot detection is switched off, so real alerts will not come/);
    rows = { invite_filter_config: { log_channel_id: ALERTS } };
    assert.equal((await sendTest(made(), 'invites', { by: ADMIN })).warn, false, 'the invite filter is on until it is switched off');
});

test('anti-nuke: the server log and the alert channel, marked in the card itself; the owner is left alone', async () => {
    rows = { ...ON, logging_config: { log_channel_id: SERVER_LOG, enabled: 1, enabled_events: JSON.stringify(['automod']), events_saved_at: new Date() } };
    const guild = made();
    const out = await sendTest(guild, 'antinuke', { by: ADMIN });
    assert.match(out.text, /^Sent to #(alerts and #server-log|server-log and #alerts)\. The server owner gets a real one by DM too\.$/);
    assert.equal(guild.at(SERVER_LOG).length, 1);
    assert.match(guild.at(SERVER_LOG)[0].embeds[0].data.description, /^\*\*This is a test/, 'in the card: a log webhook gets nothing else');
    assert.equal(guild.owner.dms.length, 0);
    rows = { anti_nuke_config: { enabled: 1, notify_owner: 0 } };
    const none = await sendTest(made(), 'antinuke', { by: ADMIN });
    assert.equal(none.ok, false);
    assert.match(none.text, /The server log does not take it either: it is off/);
});

test('a lockdown without a channel of its own is in the server log', async () => {
    rows = { raid_detection_config: { enabled: 0 }, logging_config: { log_channel_id: SERVER_LOG, enabled: 1, enabled_events: JSON.stringify(['moderation']), events_saved_at: new Date() } };
    const guild = made();
    const out = await sendTest(guild, 'lockdown', { by: ADMIN });
    assert.deepEqual([out.ok, out.warn, out.text], [true, false, 'Sent to #server-log.']);
    assert.match(guild.at(SERVER_LOG)[0].embeds[0].data.description, /^\*\*This is a test[^]*Every new member is being kicked until it ends/);
    rows = {};
    assert.match((await sendTest(made(), 'lockdown', { by: ADMIN })).text, /"Moderation actions" is not ticked/);
});

test('a card in the new message layout gets the line too', async () => {
    const guild = made();
    const { view, posts } = testView(guild, 'LINE');
    await view.channels.cache.get(ALERTS).send({ flags: 32768, components: [{ type: 17, components: [] }] });
    assert.deepEqual(guild.at(ALERTS)[0].components[0], { type: 10, content: 'LINE' });
    await view.channels.cache.get(ALERTS).send({ embeds: [new EmbedBuilder().setTitle('T')], content: `<@&${PING}>` });
    assert.equal(guild.at(ALERTS)[1].content, `LINE\n<@&${PING}>`);
    assert.equal(posts.length, 2);
});

async function press(protection, body, guild) {
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map(guild ? [[G, guild]] : []) } }) };
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}/test-alerts/${protection}/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
}

test('the page: a channel that is picked but not saved is noticed, and nothing is posted twice', async () => {
    rows = { ...ON };
    const guild = made();
    const unsaved = await press('raid', { channel: MOD_LOG }, guild);
    assert.deepEqual([unsaved.status, unsaved.body.ok], [200, false]);
    assert.match(unsaved.body.text, /have not saved it yet/);
    assert.equal(guild.at(ALERTS).length + guild.at(MOD_LOG).length, 0);
    assert.equal((await press('raid', { channel: ALERTS }, guild)).status, 429, 'a double click');
    assert.match((await press('phishing', { channel: ALERTS }, guild)).body.text, /^Sent to #alerts/);
    assert.equal((await press('nothing', {}, guild)).status, 404);
    assert.equal((await press('constructor', {}, guild)).status, 404);
    assert.equal((await press('spam', {}, null)).status, 503);
    assert.equal(writes.some((q) => /INSERT INTO dashboard_changes/.test(q)), false, 'a test is not a change of settings');
});

test('the button: sends what the select shows, and says the answer next to it', async () => {
    let click;
    const line = { textContent: '', className: '' };
    const elements = { 'cfk-test-raid': line, 'raid-channel': { value: MOD_LOG } };
    const button = { disabled: false, dataset: { testAlert: 'raid', guildId: G, channelField: 'raid-channel' }, getAttribute: () => 'cfk-test-raid' };
    const calls = [];
    let reply = { ok: true, body: { ok: true, warn: false, text: 'Sent to #alerts.' } };
    const window = {};
    const context = {
        window, document: { addEventListener: (_, fn) => { click = fn; }, getElementById: (id) => elements[id] },
        fetch: async (url, init) => { calls.push([url, JSON.parse(init.body)]); assert.equal(button.disabled, true, 'one at a time'); return { ok: reply.ok, json: async () => reply.body }; },
    };
    const code = fs.readFileSync(new URL('../dashboard/public/js/test-alert.js', import.meta.url), 'utf8');
    vm.runInNewContext(code, context);
    const first = click;
    vm.runInNewContext(code, context);
    assert.equal(click, first, 'five rows on a page listen once');
    const press = () => click({ target: { closest: (s) => (s === '[data-test-alert]' ? button : null) } });
    await press();
    assert.deepEqual(calls[0], [`/api/guilds/${G}/test-alerts/raid/test`, { channel: MOD_LOG }]);
    assert.deepEqual([line.textContent, line.className, button.disabled], ['Sent to #alerts.', 'cf-status-line is-ok', false]);
    reply = { ok: true, body: { ok: true, warn: true, text: 'Off.' } };
    await press();
    assert.equal(line.className, 'cf-status-line is-warn');
    reply = { ok: false, body: { error: 'Wait.' } };
    await press();
    assert.deepEqual([line.textContent, line.className], ['Wait.', 'cf-status-line is-bad']);
    await click({ target: { closest: () => null } });
    assert.equal(calls.length, 3);
});

test('/server test-alert: the same, for people with Manage Server', async () => {
    rows = { ...ON };
    const guild = made();
    const ask = (permissions) => {
        const it = {
            guild, guildId: G, user: { id: ADMIN }, memberPermissions: { has: (p) => permissions.includes(p) }, said: [],
            options: { getSubcommandGroup: () => null, getSubcommand: () => 'test-alert', getString: () => 'raid' },
            reply: async (p) => { it.said.push(p.content); }, deferReply: async () => {}, editReply: async (p) => { it.said.push(p.content); },
        };
        return it;
    };
    const member = ask([P.SendMessages]);
    await serverCommand.execute(member);
    assert.match(member.said[0], /need Manage Server/);
    assert.equal(guild.at(ALERTS).length, 0);
    const admin = ask([P.ManageGuild]);
    await serverCommand.execute(admin);
    assert.match(admin.said[0], /^Sent to #alerts/);
});
