import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { G, OWNER, HELPER, FULL, db, world, close } from './fixtures/basics-world.js';

/*
 * "Turn on the basics" (core/basics.js): raid detection, anti-nuke, phishing links and self-bot detection in one go. What is on is
 * not touched; what is off gets a mild response, a channel for its alerts and a way back.
 */
const { BASICS, basicsPlan, turnOnBasics, undoBasics } = await import('../core/basics.js');
const { thresholdsFrom } = await import('../core/anti-nuke-logic.js');
const { default: AntiNukeManager } = await import('../core/anti-nuke-manager.js');
after(close);

const LOG = '200000000000000001';
const by = OWNER;
const on = (guild, more = {}) => turnOnBasics(guild, { by, where: 'Dashboard', ...more });
const change = () => JSON.parse(db.changes.at(-1).detail).basics;

// Over HTTP: the button's API, and Revert in Recent changes. Set up before the first test: a test registered after an await may never run.
let current = null;
const app = express();
app.use(express.json(), (req, _res, next) => { req.guildObject = current; req.user = req.get('x-as') === 'helper' ? HELPER : OWNER; next(); });
app.use('/:guildId/basics', (await import('../dashboard/routes/api/features/basics.js')).default);
app.use('/:guildId/changes', (await import('../dashboard/routes/api/features/changes.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(() => { server.closeAllConnections?.(); server.close(); });
const call = async (path, post = null, as = 'owner') => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/${G}${path}`, { method: post ? 'POST' : 'GET', headers: { 'x-as': as, 'Content-Type': 'application/json' }, body: post ? JSON.stringify(post) : undefined });
    return [r.status, await r.json()];
};

test('never a kick or a ban, whatever was saved before', () => {
    for (const b of BASICS) for (const [col, v] of Object.entries(b.mild)) assert.ok(!/kick|ban/.test(String(v)), `${b.key}.${col}`);
    assert.deepEqual(BASICS.map((b) => [b.key, b.label, b.page]), [['raid', 'Raid detection', 'advanced-protection'], ['antiNuke', 'Anti-nuke', 'security'],
        ['phishing', 'Phishing links', 'phishing'], ['selfbot', 'Self-bot detection', 'advanced-protection']]);
});

test('the plan says what is off, what it will do and what is in the way, and changes nothing', async () => {
    const { guild, addChannel } = world({
        perms: FULL.filter((p) => p !== P.ManageRoles),
        rows: { anti_nuke_config: { max_channel_deletes: 5, max_kick_bans: 1, action_on_trigger: 'ban' }, phishing_config: { enabled: 1 } },
    });
    addChannel(LOG, 'general');
    addChannel('200000000000000002', 'staff-log', { everyone: false });
    addChannel('200000000000000003', 'locked', { bot: [P.ViewChannel] });
    addChannel('200000000000000004', 'Voice', { type: ChannelType.GuildVoice });
    const plan = await basicsPlan(guild);
    const item = (key) => plan.items.find((i) => i.key === key);
    assert.deepEqual([plan.off, plan.ready], [3, 2]);
    assert.match(item('raid').does, /^When 10 people join within 30 seconds and at least 70% of the accounts are less than 24 hours old, /);
    assert.match(item('antiNuke').does, /^When somebody deletes 5 channels, 3 roles or 100 messages, bans or kicks 1 person, or makes 5 webhooks within 5 minutes, the bot takes away their roles with powerful permissions and messages the server owner\. When somebody makes 50 channels or 50 roles in that time, you only get an alert\.$/, 'its own limits, the mild response; it had anti-nuke before that counted what is created');
    assert.deepEqual(item('antiNuke').missing, ['Manage Roles'], 'by the name Discord uses');
    assert.deepEqual(item('phishing'), { key: 'phishing', label: 'Phishing links', page: 'phishing', on: true });
    assert.equal(plan.log, null);
    assert.deepEqual(plan.channels, [{ id: LOG, name: 'general', open: true }, { id: '200000000000000002', name: 'staff-log', open: false }], 'only where the bot can write');
    assert.deepEqual([plan.suggested, plan.canCreate], ['200000000000000002', false], 'without Manage Roles it cannot make a private channel');
    assert.equal(db.writes.length, 0);
});

test('anti-nuke starts at ten of the same in five minutes, which nobody does by hand; a server that used it keeps its limits', async () => {
    const { guild, addChannel, posts } = world({ rows: { moderation_config: { mod_log_channel_id: LOG } } });
    addChannel(LOG, 'mod-log');
    const said = (await basicsPlan(guild)).items.find((i) => i.key === 'antiNuke').does;
    assert.match(said, /deletes 10 channels, 10 roles or 100 messages, bans or kicks 10 people, or makes 10 webhooks, 50 channels or 50 roles within 5 minutes, the bot takes away/);
    await on(guild);
    assert.deepEqual(thresholdsFrom(db.rows.anti_nuke_config), { channelDeletes: 10, roleDeletes: 10, bans: 10, webhookCreates: 10, messageDeletes: 100, channelCreates: 50, roleCreates: 50 }, 'what was said is what is saved');
    assert.ok(!('create_action' in db.rows.anti_nuke_config), 'left to the column default, the same response (migration 651)');
    assert.match(posts.find((p) => p.title === 'Anti-nuke switched on').description, /Bans and kicks: 3 or more, now 10 or more/);
    db.rows.anti_nuke_config.max_kick_bans = 6;   // tuned since: no reason to refuse the undo, and kept
    assert.equal((await undoBasics(guild, change(), { by })).ok, true);
    assert.deepEqual([db.rows.anti_nuke_config.enabled, db.rows.anti_nuke_config.max_kick_bans], [0, 6]);

    const used = world({ rows: { moderation_config: { mod_log_channel_id: LOG }, anti_nuke_config: { max_kick_bans: 4, max_role_deletes: null } } });
    used.addChannel(LOG, 'mod-log');
    assert.match((await basicsPlan(used.guild)).items.find((i) => i.key === 'antiNuke').does, /3 channels, 10 roles or .* kicks 4 people/);
    await on(used.guild);
    assert.deepEqual(thresholdsFrom(db.rows.anti_nuke_config), { channelDeletes: 3, roleDeletes: 10, bans: 4, webhookCreates: 5, messageDeletes: 100, channelCreates: 50, roleCreates: 50 }, 'only what was empty is filled in');
});

test('three bans by hand after a raid cost a moderator nothing, ten in a row do', async () => {
    const { guild, addChannel } = world({ rows: { moderation_config: { mod_log_channel_id: LOG } } });
    addChannel(LOG, 'mod-log');
    await on(guild);
    const nuke = new AntiNukeManager({ user: { id: '100000000000000002' }, guilds: { cache: new Map() } });
    const acted = [];
    nuke._triggerAction = async (_guild, executor, what, count) => { acted.push([executor.id, what, count]); };
    nuke.exemptionFor = async () => null;
    for (let i = 0; i < 9; i++) await nuke.trackBan(guild, { id: String(i) }, HELPER);
    assert.deepEqual(acted, []);
    await nuke.trackKick(guild, { id: '9' }, HELPER);
    assert.deepEqual(acted, [[HELPER.id, 'kick', 10]], 'bans and kicks count together');
});

test('phishing links: the ban for scam pictures is named with its switch, while that is on', async () => {
    const item = async (rows) => (await basicsPlan(world({ rows }).guild)).items.find((i) => i.key === 'phishing');
    const now = await item({});
    assert.match(now.does, /The sender is not punished\.$/);
    assert.match(now.except.text, /known scam pictures in three channels within two hours is banned/);
    const page = fs.readFileSync(new URL(`../dashboard/views/partials/manage/${now.except.page}.ejs`, import.meta.url), 'utf8');
    assert.ok(page.includes(`<label class="cf-row-label" for="${now.except.field}">${now.except.name}</label>`), 'the setting it links to, by its name');
    assert.equal((await item({ phishing_config: { enabled: 0, scam_picture_ban: 0 } })).except, undefined);
});

test('anti-nuke says which roles it could not take away, and nothing when the bot stands above them', async () => {
    const { guild } = world();
    const text = async () => (await basicsPlan(guild)).items.find((i) => i.key === 'antiNuke').does;
    assert.doesNotMatch(await text(), /cannot/, 'the bot is at 50, Admin at 30 and Moderator at 20');
    guild.members.me.roles.highest.position = 30;
    assert.match(await text(), /messages the server owner\. It cannot take away @Admin, because the bot's own role is lower\. Drag the bot's role above it in /);
    guild.members.me.roles.highest.position = 4;
    assert.match(await text(), /cannot take away @Admin and @Moderator, .* above them/, 'a role without powerful permissions is not named');
});

test('what is on stays as it is; the rest is switched on mildly, said in the log channel and recorded', async () => {
    const { guild, posts, addChannel } = world({ rows: {
        moderation_config: { mod_log_channel_id: LOG }, phishing_config: { enabled: 1, action: 'ban', alert_channel_id: '5' },
        anti_nuke_config: { max_channel_deletes: 5, action_on_trigger: 'ban', lockdown_on_trigger: 1 },
    } });
    addChannel(LOG, 'mod-log');
    const phishing = { ...db.rows.phishing_config };
    const out = await on(guild);
    assert.deepEqual([out.ok, out.on, out.stayed, out.log], [true, ['Raid detection', 'Anti-nuke', 'Self-bot detection'], [], { id: LOG, name: 'mod-log', made: false }]);

    assert.deepEqual(db.rows.phishing_config, phishing, 'on already: untouched, even though it bans');
    const { raid_detection_config: raid, anti_nuke_config: nuke, selfbot_detection_config: selfbot } = db.rows;
    assert.deepEqual([raid.enabled, raid.action, raid.join_threshold, raid.auto_lockdown_enabled], [1, 'alert', 10, 0]);
    assert.deepEqual([nuke.enabled, nuke.action_on_trigger, nuke.lockdown_on_trigger, nuke.max_channel_deletes, nuke.alert_channel_id], [1, 'strip', 0, 5, LOG], 'its limits stay, its response is mild, its alerts have a place');
    assert.deepEqual([selfbot.enabled, selfbot.action], [1, 'alert']);
    assert.deepEqual(db.writes.filter(([t]) => t === 'moderation_config'), [], 'the mod log was there');

    const [nukeCard, card] = [posts.find((p) => p.title === 'Anti-nuke switched on'), posts.find((p) => p.title === 'The basics are on')];
    assert.match(nukeCard.description, /Anti-nuke: off, now on/);
    assert.equal(card.description, '**Raid detection** is on.\n**Anti-nuke** is on.\n**Self-bot detection** is on.');
    assert.deepEqual(card.fields.map((f) => f.value), ['<@100000000000000010> (owner)', 'Dashboard']);
    assert.ok(posts.every((p) => p.at === LOG && p.mentions.parse.length === 0));

    const row = db.changes[0];
    assert.deepEqual([db.changes.length, row.user_id, row.page, row.revertable, row.summary, out.changeId],
        [1, OWNER.id, 'overview', 1, 'Turned on the basics: raid detection, anti-nuke and self-bot detection. Alerts go to #mod-log.', 1]);
    assert.deepEqual((await on(guild)).on, [], 'a second press finds nothing off');
    assert.equal(db.changes.length, 1);
});

test('a server log does as well: nothing is asked, no mod log is chosen for them, and nothing is said twice', async () => {
    const { guild, posts, addChannel } = world({ rows: { logging_config: { enabled: 1, log_channel_id: LOG } } });
    addChannel(LOG, 'server-log');
    assert.deepEqual((await basicsPlan(guild)).log, { id: LOG, name: 'server-log' });
    const out = await on(guild);
    assert.deepEqual([out.on.length, out.log.id, db.rows.moderation_config, db.rows.anti_nuke_config.alert_channel_id], [4, LOG, undefined, LOG]);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(posts.map((p) => p.title), ['Anti-nuke switched on', 'The basics are on']);
});

test('a missing permission: that one stays off and says which; when none is possible nothing changes', async () => {
    const { guild, addChannel, posts } = world({ perms: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.KickMembers], rows: { moderation_config: { mod_log_channel_id: LOG } } });
    addChannel(LOG, 'mod-log');
    const out = await on(guild);
    assert.deepEqual(out.on, ['Raid detection', 'Self-bot detection']);
    assert.deepEqual(out.stayed, [
        { label: 'Anti-nuke', why: "The bot's role needs View Audit Log and Manage Roles. Give it that in Server Settings, Roles, then try again." },
        { label: 'Phishing links', why: "The bot's role needs Manage Messages and Timeout Members. Give it that in Server Settings, Roles, then try again." },
    ]);
    assert.ok(!db.rows.anti_nuke_config && !db.rows.phishing_config);
    assert.match(posts.at(-1).description, /\*\*Phishing links\*\* stays off\. The bot's role needs Manage Messages/);

    const none = world({ perms: [P.ViewChannel, P.SendMessages, P.EmbedLinks], rows: { moderation_config: { mod_log_channel_id: LOG }, selfbot_detection_config: { enabled: 1 } } });
    none.addChannel(LOG, 'mod-log');
    const no = await on(none.guild);
    assert.equal(no.ok, false);
    assert.match(no.error, /^Nothing was switched on\. Raid detection: The bot's role needs Kick Members\./);
    assert.deepEqual([db.writes, none.posts, db.changes], [[], [], []]);
});

test('no log channel yet: one is asked for, or a private one is made, and it becomes the mod log', async () => {
    const { guild, addChannel } = world();
    addChannel('200000000000000005', 'Staff area', { type: ChannelType.GuildCategory });
    addChannel(LOG, 'general', { bot: [P.ViewChannel, P.SendMessages] });
    assert.deepEqual(await on(guild), { ok: false, error: 'Pick a channel for the alerts first.' });
    assert.match((await on(guild, { channelId: LOG })).error, /cannot write in #general\. Pick another channel, or allow it View Channel, Send Messages and Embed Links there\./);
    assert.match((await on(guild, { channelId: '999999999999999999' })).error, /Pick a channel/, 'a channel of another server is not one of this server');
    assert.deepEqual(db.writes, []);

    const made = await on(guild, { createChannel: true });
    assert.deepEqual(made.log, { id: '200000000000000099', name: 'mod-log', made: true });
    const [spec] = guild.channels.made;
    assert.deepEqual([spec.name, spec.parent], ['mod-log', '200000000000000005']);
    const who = Object.fromEntries(spec.permissionOverwrites.map((o) => [o.id, (o.allow || []).includes(P.ViewChannel) ? 'sees' : (o.deny || []).includes(P.ViewChannel) ? 'hidden' : '']));
    assert.deepEqual(who, { [G]: 'hidden', '100000000000000002': 'sees', '300000000000000001': 'sees' }, 'the bot and the moderators, not every member');
    assert.equal(db.rows.moderation_config.mod_log_channel_id, '200000000000000099');
    assert.equal(db.rows.anti_nuke_config.alert_channel_id, '200000000000000099');

    const picked = world();
    picked.addChannel(LOG, 'staff');
    assert.equal((await on(picked.guild, { channelId: LOG })).log.made, false);
    assert.equal(db.rows.moderation_config.mod_log_channel_id, LOG);

    const refused = world();
    refused.guild.channels.create = async () => { throw new Error('Missing Permissions'); };
    assert.match((await on(refused.guild, { createChannel: true })).error, /Nothing was changed/);
    assert.deepEqual(db.writes, []);
});

test('undo puts everything back, and is refused when something was changed since', async () => {
    const { guild, posts, addChannel } = world({ rows: { anti_nuke_config: { action_on_trigger: 'ban', lockdown_on_trigger: 1 }, phishing_config: { enabled: 1 } } });
    addChannel(LOG, 'staff');
    await on(guild, { channelId: LOG });
    const detail = change();

    db.rows.raid_detection_config.action = 'mute';   // somebody changed it on its page
    db.writes = [];
    assert.deepEqual(await undoBasics(guild, detail, { by }), { ok: false, error: 'Changed again since: raid detection. Switch off what you do not want on its own page.' });
    assert.deepEqual(db.writes, []);
    db.rows.raid_detection_config.action = 'alert';
    db.rows.raid_detection_config.join_threshold = 25;   // not something the button set: no reason to refuse, and kept

    posts.length = 0;
    assert.deepEqual(await undoBasics(guild, detail, { by, changeId: 1 }), { ok: true, message: 'Off again: raid detection, anti-nuke and self-bot detection. #staff was kept' });
    const { raid_detection_config: raid, anti_nuke_config: nuke, selfbot_detection_config: selfbot, phishing_config: phishing, moderation_config: mod } = db.rows;
    assert.deepEqual([raid.enabled, raid.join_threshold, selfbot.enabled, phishing.enabled], [0, 25, 0, 1]);
    assert.deepEqual([nuke.enabled, nuke.action_on_trigger, nuke.lockdown_on_trigger, nuke.alert_channel_id], [0, 'ban', 1, null], 'as it was saved before');
    assert.equal(mod.mod_log_channel_id, null);
    assert.deepEqual(posts.map((p) => p.title), ['Anti-nuke switched off', 'The basics are off again']);
    assert.deepEqual([db.changes.at(-1).method, db.changes.at(-1).revert_of, db.changes.at(-1).summary], ['REVERT', 1, 'Reverted. Off again: raid detection, anti-nuke and self-bot detection.']);
});

test('undo leaves a mod log alone that somebody chose since', async () => {
    const { guild, addChannel } = world();
    addChannel(LOG, 'staff');
    await on(guild, { channelId: LOG });
    db.rows.moderation_config.mod_log_channel_id = '200000000000000007';
    assert.equal((await undoBasics(guild, change(), { by })).ok, true);
    assert.equal(db.rows.moderation_config.mod_log_channel_id, '200000000000000007');
});

test('the API: only people who may change the settings, one press, and Revert in Recent changes', async () => {
    const w = world();
    current = w.guild;
    w.addChannel(LOG, 'staff');
    assert.equal((await call('/basics'))[1].ready, 4);
    const [status, refused] = await call('/basics', { channel_id: LOG }, 'helper');
    assert.deepEqual([status, refused.error, db.writes.length], [403, 'You need Manage Server, Administrator or a bot-manager role in this server.', 0]);
    assert.deepEqual((await call('/basics', {}))[0], 400);

    const [ok, done] = await call('/basics', { channel_id: LOG });
    assert.deepEqual([ok, done.success, done.on.length, done.changeId], [200, true, 4, 1]);
    const [undone, back] = await call('/changes/1/revert', {});
    assert.deepEqual([undone, back.success, back.message], [200, true, 'Off again: raid detection, anti-nuke, phishing links and self-bot detection. #staff was kept']);
    assert.ok(db.changes[0].reverted_at);
    assert.equal((await call('/changes/1/revert', {}))[0], 409, 'once');
    assert.deepEqual(['raid_detection_config', 'anti_nuke_config', 'phishing_config', 'selfbot_detection_config'].map((t) => db.rows[t].enabled), [0, 0, 0, 0]);
});
