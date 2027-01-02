/**
 * The first things a new server meets: /setup (core/setup-wizard.js, interactions/setup-wizard-handler.js), the
 * basics (core/basics.js) and the setup checklist on the overview.
 *
 *   - A preset does not switch a protection on that the bot cannot carry out, and says which permission is
 *     missing; it reads "is it on" where the basics read it, so the two screens of /setup agree.
 *   - A channel the bot cannot write in is refused, with the permission that is missing.
 *   - "Set up on the dashboard" names the page of each feature.
 *   - What /setup writes is read at once (the config cache is emptied), a screen drawn again keeps what was
 *     chosen, and every press is acknowledged before the database is read.
 *   - Two presses of "make a channel" make one channel.
 *   - The checklist says "recommended" only about the recommended steps.
 *
 * No MariaDB, no Discord: the stand-in server of tests/fixtures/basics-world.js.
 */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { G, OWNER, FULL, db, world, close } from './fixtures/basics-world.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { basicsPlan, turnOnBasics, missingForBasic } from '../core/basics.js';
import {
    renderPreset, renderFeature, applyPreset, applyFeature, whatIsOn, refuseProtection, refuseChannel, dashboardPlace, PROTECTIONS, PRESETS,
} from '../core/setup-wizard.js';
import { handleSetupButton, handleSetupSelect, handleSetupChannelSelect, handleSetupRoleSelect } from '../interactions/setup-wizard-handler.js';
import { getSetupChecklist, buildChecklist } from '../core/setup-checklist.js';

after(close);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const LOG = '200000000000000001';
const MUTED = '200000000000000002';
const WEAK = [P.ViewChannel, P.SendMessages, P.EmbedLinks];   // can talk, can do nothing a protection needs
const settle = () => new Promise((r) => setTimeout(r, 20));

/** Every statement sent while `fn` runs, in order, with the other things a test wants in that order. */
async function watching(fn) {
    const inner = pool.execute;
    const order = [];
    pool.execute = pool.query = async (sql, params) => { order.push(`sql: ${String(sql).replace(/\s+/g, ' ').trim().slice(0, 90)}`); return inner(sql, params); };
    try { return { out: await fn(order), order }; } finally { pool.execute = pool.query = inner; }
}
const fieldOf = (message, name) => message.embeds[0].data.fields?.find((f) => f.name.includes(name))?.value ?? null;
const member = (guild) => ({ guild, guildId: G, userId: OWNER.id });

// ── presets and the basics read the same thing ──

test('a preset and the basics agree on what is on', async () => {
    // Raid detection switched off, its automatic lockdown left on: the registry called that "on", the basics "off".
    const { guild, addChannel } = world({ rows: { raid_detection_config: { enabled: 0, auto_lockdown_enabled: 1 }, anti_nuke_config: { enabled: 1 }, phishing_config: { enabled: 0 }, moderation_config: { mod_log_channel_id: LOG } } });
    addChannel(LOG, 'mod-log');
    const plan = await basicsPlan(guild);
    const basics = Object.fromEntries(plan.items.map((i) => [i.key, i.on]));
    const { isOn } = await whatIsOn(G);
    for (const [key, p] of Object.entries(PROTECTIONS)) assert.equal(isOn(key), basics[p.basic], `${key}: /setup and the basics`);
    assert.deepEqual([isOn('anti_raid'), isOn('anti_nuke'), isOn('phishing')], [false, true, false]);

    const shown = await renderPreset(G, 'safety', guild);
    assert.match(fieldOf(shown, 'Apply turns these on now'), /Raid protection/, 'offered here, as the basics offer it');
    assert.match(fieldOf(shown, 'Apply turns these on now'), /Phishing protection/);
    assert.doesNotMatch(fieldOf(shown, 'Apply turns these on now'), /Anti-nuke/);
    assert.match(fieldOf(shown, 'Already on'), /Anti-nuke/);
});

test('a preset leaves a protection off that the bot cannot carry out, and names the permission', async () => {
    const { guild, addChannel } = world({ perms: WEAK, rows: { phishing_config: { enabled: 0 }, moderation_config: { mod_log_channel_id: LOG } } });
    addChannel(LOG, 'mod-log');
    assert.deepEqual(await missingForBasic(guild, 'raid'), ['Kick Members']);
    assert.equal(await refuseProtection(guild, 'anti_raid'), 'It stays off. The bot\'s role needs Kick Members. Give it that in Server Settings, Roles, then try again.');
    assert.equal(await refuseProtection(guild, 'welcome'), null, 'only the three protections are asked about');
    assert.match(await refuseProtection(null, 'anti_nuke'), /could not be read/, 'no server to ask is a refusal, never a yes');

    // Said before the button is pressed.
    const shown = await renderPreset(G, 'safety', guild);
    const stays = fieldOf(shown, 'Stays off for now');
    assert.match(stays, /Raid protection: It stays off\. The bot's role needs Kick Members\./);
    assert.match(stays, /Anti-nuke: It stays off\. The bot's role needs View Audit Log and Manage Roles\./);
    assert.match(stays, /Phishing protection: It stays off\. The bot's role needs Manage Messages and (Timeout|Moderate) Members\./);
    assert.doesNotMatch(fieldOf(shown, 'Apply turns these on now') ?? '', /Raid|Anti-nuke|Phishing/);

    // And held when it is pressed: none of the three is written, each is named in what failed.
    const { out } = await watching(() => applyPreset(G, 'safety', member(guild)));
    assert.deepEqual(db.writes.map(([t]) => t).filter((t) => /raid|nuke|phishing/.test(t)), []);
    assert.equal(out.failed.filter((f) => /It stays off\. The bot's role needs /.test(f)).length, 3);
    assert.ok(!out.enabled.some((name) => /Raid|Anti-nuke|Phishing/.test(name)));

    // The same words the basics use for the same server.
    const basics = await turnOnBasics(guild, { by: OWNER, where: '/setup' });
    assert.equal(basics.stayed.find((s) => s.label === 'Raid detection').why, 'The bot\'s role needs Kick Members. Give it that in Server Settings, Roles, then try again.');
    assert.ok(!basics.on.includes('Raid detection') && !basics.on.includes('Anti-nuke'));

    // With the permissions, the preset switches them on.
    const able = world({ perms: FULL, rows: { phishing_config: { enabled: 0 }, moderation_config: { mod_log_channel_id: LOG } } });
    able.addChannel(LOG, 'mod-log');
    const { out: done, order } = await watching(() => applyPreset(G, 'safety', member(able.guild)));
    assert.deepEqual(['Raid protection', 'Anti-nuke', 'Phishing protection'].filter((k) => done.enabled.includes(k)), ['Raid protection', 'Anti-nuke', 'Phishing protection']);
    assert.deepEqual(done.failed.filter((f) => /stays off/.test(f)), []);
    assert.deepEqual([db.rows.raid_detection_config.enabled, db.rows.anti_nuke_config.enabled].map(Number), [1, 1]);
    assert.ok(order.some((o) => /INSERT INTO phishing_config/.test(o)), 'and phishing is written');
});

test('one protection switched on by its own button is held to the same check', async () => {
    const { guild } = world({ perms: WEAK });
    const p = await press(handleSetupButton, guild, 'setup_on_anti_raid');
    assert.equal(p.said, 'It stays off. The bot\'s role needs Kick Members. Give it that in Server Settings, Roles, then try again.');
    assert.equal(db.writes.length, 0);
});

// ── the channel that is chosen ──

/** One press in /setup. What was shown, what was said, and the order things happened in. */
async function press(handler, guild, customId, values = []) {
    let shown = null; const said = [];
    const { order } = await watching(async (order) => {
        const interaction = {
            customId, values, guild, guildId: G, user: { ...OWNER, tag: 'owner' }, inGuild: () => true, memberPermissions: { has: (p) => p === P.ManageGuild },
            deferred: false, replied: false,
            deferUpdate: async () => { order.push('defer'); interaction.deferred = true; },
            update: async (m) => { order.push('update'); shown = m; },
            editReply: async (m) => { order.push('editReply'); shown = m; },
            reply: async (m) => { order.push('reply'); said.push(m.content); },
            followUp: async (m) => { order.push('followUp'); said.push(m.content); },
        };
        await handler(interaction);
    });
    const parts = (shown?.components ?? []).flatMap((r) => r.components.map((c) => c.toJSON()));
    return { shown, said: said.join('\n'), order, parts, embed: shown?.embeds?.[0]?.data ?? null };
}

test('a channel the bot cannot write in is refused, with the permission that is missing', async () => {
    const { guild, addChannel } = world();
    addChannel(LOG, 'announcements', { bot: [P.ViewChannel] });
    addChannel(MUTED, 'staff-only', { bot: [] });
    const open = addChannel('200000000000000003', 'general');

    assert.equal(refuseChannel(guild, LOG), 'The bot cannot write in #announcements: it is missing Send Messages there. Allow it that in the channel\'s permissions, or pick another channel. Nothing was changed.');
    assert.match(refuseChannel(guild, MUTED), /it is missing View Channels? and Send Messages there/);
    assert.equal(refuseChannel(guild, open.id), null);
    assert.equal(refuseChannel(guild, '200000000000000009'), 'That channel could not be found. Pick another one.');

    const refused = await press(handleSetupChannelSelect, guild, 'setup_chan_welcome', [LOG]);
    assert.match(refused.said, /^The bot cannot write in #announcements: it is missing Send Messages there\./);
    assert.deepEqual(refused.order.filter((o) => /INSERT|UPDATE/.test(o)), [], 'nothing was saved');
    assert.equal(refused.shown, null, 'and the screen is left as it was');

    const taken = await press(handleSetupChannelSelect, guild, 'setup_chan_welcome', [open.id]);
    assert.equal(taken.said, '');
    assert.ok(taken.order.some((o) => /INSERT INTO welcome_settings/.test(o)));
});

test('a screen drawn again keeps what was chosen', async () => {
    const { guild, addChannel } = world();
    const open = addChannel('200000000000000003', 'general');
    const taken = await press(handleSetupChannelSelect, guild, 'setup_chan_welcome', [open.id]);
    const menu = taken.parts.find((c) => c.custom_id === 'setup_chan_welcome');
    assert.deepEqual(menu.default_values, [{ id: open.id, type: 'channel' }], 'the picker starts on the channel that was just chosen');

    // Opened again later: the channel the feature has.
    const inner = pool.execute;
    pool.execute = async (sql, params) => (/FROM `welcome_settings`/.test(sql) ? [[{ channel_id: open.id }]] : inner(sql, params));
    try {
        const again = await renderFeature(G, 'welcome');
        assert.deepEqual(again.components.flatMap((r) => r.components.map((c) => c.toJSON())).find((c) => c.custom_id === 'setup_chan_welcome').default_values, [{ id: open.id, type: 'channel' }]);
    } finally { pool.execute = inner; }
    // Nothing chosen and nothing stored: an empty picker, not a made-up choice.
    const empty = (await renderFeature(G, 'welcome')).components.flatMap((r) => r.components.map((c) => c.toJSON())).find((c) => c.custom_id === 'setup_chan_welcome');
    assert.equal(empty.default_values, undefined);

    const role = (await renderFeature(G, 'verification', { roleId: '300000000000000002' })).components.flatMap((r) => r.components.map((c) => c.toJSON()));
    assert.deepEqual(role.find((c) => c.custom_id === 'setup_role_verification')?.default_values, [{ id: '300000000000000002', type: 'role' }]);
    // The handler hands the choice on to the screen it draws.
    const handler = read('interactions/setup-wizard-handler.js');
    assert.match(handler, /renderFeature\(interaction\.guildId, featureKey, \{ roleId \}\)/);
    assert.match(handler, /renderFeature\(interaction\.guildId, featureKey, \{ channelId \}\)/);
});

test('every press is acknowledged before the database is read', async () => {
    const { guild, addChannel } = world({ rows: { moderation_config: { mod_log_channel_id: LOG } } });
    addChannel(LOG, 'mod-log');
    const open = addChannel('200000000000000003', 'general');
    const presses = [
        [handleSetupButton, 'setup_home_x', []], [handleSetupButton, 'setup_cat_Moderation', []], [handleSetupButton, 'setup_on_leveling', []],
        [handleSetupButton, 'setup_apply_community', []], [handleSetupButton, 'setup_apply_basics', []], [handleSetupButton, 'setup_nonsense_x', []],
        [handleSetupSelect, 'setup_preset_menu', ['safety']], [handleSetupSelect, 'setup_preset_menu', ['basics']], [handleSetupSelect, 'setup_cat_menu', ['Moderation']],
        [handleSetupSelect, 'setup_feat_Moderation', ['automod']],
        [handleSetupChannelSelect, 'setup_chan_welcome', [open.id]], [handleSetupChannelSelect, 'setup_chan_basics', [open.id]],
        [handleSetupRoleSelect, 'setup_role_verification', ['300000000000000002']],   // refused in this stand-in server: said after the acknowledgement
    ];
    for (const [handler, customId, values] of presses) {
        const p = await press(handler, guild, customId, values);
        assert.equal(p.order[0], 'defer', `${customId}: ${p.order.slice(0, 3).join(' | ')}`);
        assert.ok(p.order.some((o) => o.startsWith('sql:')), `${customId} reads the database, so the order matters`);
        assert.ok(!p.order.includes('update'), `${customId}: the screen is drawn by editing the acknowledged message`);
        assert.ok(p.shown || p.said, `${customId} answered`);
    }
});

test('what /setup writes is read at once', async () => {
    const { guild } = world({ perms: FULL });
    const real = configCache.invalidateGuild;
    const emptied = [];
    configCache.invalidateGuild = (id) => { emptied.push(id); return real.call(configCache, id); };
    try {
        await applyFeature(G, 'leveling', {});
        assert.deepEqual(emptied, [G], 'one feature');
        emptied.length = 0;
        const out = await applyPreset(G, 'gaming', member(guild));
        assert.ok(out.enabled.length > 0);
        assert.ok(emptied.includes(G), 'a preset');
    } finally { configCache.invalidateGuild = real; }
});

// ── where a feature is set up ──

test('"Set up on the dashboard" names the page of each feature', async () => {
    assert.equal(dashboardPlace('stream_alerts'), 'Live alerts: set it up on the "Streamers" page, or with /socials');
    assert.match(dashboardPlace('tickets'), /^Support tickets: set it up on the "[^"]+" page$/);
    assert.match(dashboardPlace('word_games'), /^Word games: set it up on the "[^"]+" page, or with \/wordgame$/);

    const { guild } = world();
    const shown = await renderPreset(G, 'support', guild);
    const field = shown.embeds[0].data.fields.find((f) => /Set up on the dashboard \(\d+\)/.test(f.name));
    assert.ok(field, 'the preset has features /setup cannot switch on by itself');
    const lines = field.value.split('\n').filter(Boolean);
    assert.equal(lines.length, Number(/\((\d+)\)/.exec(field.name)[1]), 'one line for each that is counted');
    for (const line of lines) assert.match(line, /: set it up on the "[^"]+" page|: set it up with \//, `names its place: ${line}`);
    // Every feature a preset can hold names a place.
    for (const key of new Set(Object.values(PRESETS).flatMap((p) => p.features))) assert.match(dashboardPlace(key), /set it up (on the "[^"]+" page|with \/)/, key);
});

// ── the basics: one channel for two presses ──

test('two presses of "make a channel" make one channel', async () => {
    const { guild } = world({ perms: FULL });
    const both = await Promise.all([
        turnOnBasics(guild, { by: OWNER, where: '/setup', createChannel: true }),
        turnOnBasics(guild, { by: OWNER, where: '/setup', createChannel: true }),
    ]);
    assert.equal(guild.channels.made.length, 1, 'one #mod-log');
    assert.deepEqual(both.map((r) => r.ok), [true, true]);
    assert.equal(both[0].log.made, true);
    assert.deepEqual(both[1].on, [], 'the second press found the four switched on already');
    assert.equal(db.changes.length, 1, 'one entry in the change history');

    // A press that got as far as the channel and no further (the settings were not saved): the next press uses it.
    const next = world({ perms: FULL });
    const made = next.addChannel('200000000000000098', 'mod-log', { everyone: false });
    made.topic = 'What the bot and your moderators did. Only staff can see this channel.';
    const again = await turnOnBasics(next.guild, { by: OWNER, where: '/setup', createChannel: true });
    assert.equal(next.guild.channels.made.length, 0, 'no second one');
    assert.deepEqual([again.ok, again.log.id, again.log.made], [true, made.id, false]);
    // Somebody's own #mod-log, without that topic, is not taken for it.
    const own = world({ perms: FULL });
    own.addChannel('200000000000000097', 'mod-log', { everyone: false });
    await turnOnBasics(own.guild, { by: OWNER, where: '/setup', createChannel: true });
    assert.equal(own.guild.channels.made.length, 1);

    // A failed press does not block the next one.
    const broken = world({ perms: FULL });
    const create = broken.guild.channels.create;
    broken.guild.channels.create = async () => { throw new Error('Missing Permissions'); };
    assert.equal((await turnOnBasics(broken.guild, { by: OWNER, where: '/setup', createChannel: true })).ok, false);
    broken.guild.channels.create = create;
    assert.equal((await turnOnBasics(broken.guild, { by: OWNER, where: '/setup', createChannel: true })).ok, true);
});

// ── the checklist ──

test('the checklist: a row that is switched off is not a step done', async () => {
    world({ rows: { raid_detection_config: { enabled: 0 } } });
    const inner = pool.execute;
    const asked = [];
    // A server log with a channel that was switched off again, an AutoMod rule that was disabled, a closed ticket panel.
    pool.execute = pool.query = async (sql, params) => { asked.push(String(sql).replace(/\s+/g, ' ')); return inner(sql, params); };
    try {
        const list = await getSetupChecklist(G);
        const done = Object.fromEntries(list.items.map((i) => [i.key, i.done]));
        assert.deepEqual([done.serverLog, done.automod, done.tickets, done.welcome, done.modLog], [false, false, false, false, false]);
    } finally { pool.execute = pool.query = inner; }
    const of = (table) => asked.find((q) => q.includes(`\`${table}\``)) ?? '';
    assert.match(of('logging_config'), /\(enabled IS NULL OR enabled = 1\)/, 'the server log: not while it is switched off');
    assert.match(of('automod_rules'), /is_enabled = 1/, 'an AutoMod rule: only one that is on');
    assert.match(of('ticket_panels'), /is_active = 1/, 'a ticket panel: only one in use');
    assert.match(of('welcome_settings'), /COALESCE\(channel_id, ''\) <> ''/, 'welcome: only with a channel');
});

test('the checklist says "recommended" only about the recommended steps', async () => {
    const { parseHTML } = await import('linkedom');
    const view = read('dashboard/views/partials/manage/_setup-checklist.ejs');
    const script = view.slice(view.lastIndexOf('<script>') + 8, view.lastIndexOf('</script>')).replace(/<%[\s\S]*?%>/g, '');
    const html = view.slice(view.indexOf('<section'), view.indexOf('<style>')).replace(/<%[\s\S]*?%>/g, '');
    const open = async (data) => {
        const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
        window.cfBasicsShow = () => {};
        vm.runInNewContext(script, { window, document, encodeURIComponent, fetch: async () => ({ ok: true, json: async () => data }) });
        await settle();
        return document;
    };
    const list = buildChecklist({
        grid: [{ key: 'raid', page: 'security', on: true }, { key: 'phishing', page: 'phishing', on: false }, { key: 'antiNuke', page: 'security', on: false }],
        basics: { welcome: true, serverLog: false, tickets: false, modLog: true, automod: false },
    });
    const kinds = list.items.reduce((n, i) => ({ ...n, [i.kind]: (n[i.kind] ?? 0) + 1 }), {});
    assert.deepEqual(kinds, { recommended: 5, setup: 2, protection: 1 });
    const recDone = list.items.filter((i) => i.kind === 'recommended' && i.done).length;

    const doc = await open(list);
    assert.equal(doc.getElementById('cfChecklistSub').textContent, `${list.done} of ${list.total} setup steps done, ${recDone} of 5 of the recommended ones`);
    assert.equal(list.done, 3, 'welcome, raid detection and the mod log');
    assert.equal(recDone, 2, 'of which the mod log is not a recommended one');
    assert.doesNotMatch(doc.getElementById('cfChecklistSub').textContent, /\d+ of \d+ recommended setup steps/, 'the count of all steps was called "recommended"');

    // No recommended step in the list: the word is not used.
    const none = await open({ done: 1, total: 2, complete: false, items: list.items.filter((i) => i.kind !== 'recommended') });
    assert.equal(none.getElementById('cfChecklistSub').textContent, '1 of 2 setup steps done');
    assert.equal(none.getElementById('cfChecklistNote').hidden, true, 'nor the note about them');
});

// ── a permission that a channel gives ──

test('a permission counts from a channel only where it is bound to channels', async () => {
    // The roles give timeouts but not Manage Messages.
    const { guild, addChannel } = world({ perms: [...WEAK, P.ModerateMembers] });
    addChannel(LOG, 'general');
    assert.deepEqual(await missingForBasic(guild, 'phishing'), ['Manage Messages']);
    // A channel the bot cannot see, and a voice channel, do not change that.
    addChannel('200000000000000005', 'hidden', { bot: [P.ManageMessages] });
    addChannel('200000000000000006', 'Lounge', { type: ChannelType.GuildVoice, bot: [P.ViewChannel, P.ManageMessages] });
    assert.deepEqual(await missingForBasic(guild, 'phishing'), ['Manage Messages']);
    // A text channel that gives it: the rule can work there, so it is not held back.
    addChannel(MUTED, 'chat', { bot: [P.ViewChannel, P.SendMessages, P.ManageMessages, P.KickMembers, P.ManageRoles, P.ViewAuditLog] });
    assert.deepEqual(await missingForBasic(guild, 'phishing'), []);
    assert.equal(await refuseProtection(guild, 'phishing'), null);

    // Kick, roles and the audit log are the server's to give: a channel that lists them gives nothing.
    assert.deepEqual(await missingForBasic(guild, 'raid'), ['Kick Members']);
    assert.deepEqual(await missingForBasic(guild, 'antiNuke'), ['View Audit Log', 'Manage Roles']);
    const plan = await basicsPlan(guild);
    assert.deepEqual(plan.items.find((i) => i.key === 'raid').missing, ['Kick Members'], 'Basics reads it the same way');
    // And timeouts are server-wide too: without them the channel's Manage Messages is not enough.
    const bare = world({ perms: WEAK });
    bare.addChannel(MUTED, 'chat', { bot: [P.ViewChannel, P.ManageMessages, P.ModerateMembers] });
    const still = await missingForBasic(bare.guild, 'phishing');
    assert.equal(still.length, 1);
    assert.doesNotMatch(still.join(), /Manage Messages/);
});
