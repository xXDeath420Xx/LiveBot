/*
 * What a feature still needs before it works (core/page-needs.js): the daily check takes it in without telling anybody, and the page says
 * it at the top. No database, no Discord.
 */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ejs from 'ejs';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { NOTHING_CHOSEN, PAGE_NEEDS, nothingChosen } = await import('../core/page-needs.js');
const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
const { buildManageNav } = await import('../core/manage-nav.js');
const { collectNeeds, pageProblems } = await import('../core/perm-drift.js');
const { findProblems } = await import('../core/perm-drift-logic.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const real = { execute: pool.execute, query: pool.query };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
const G = id(1), OPEN = id(10), SHUT = id(11), HIDDEN = id(12), GONE = id(19), LOW = id(20), HIGH = id(21);
const POST = [P.ViewChannel, P.SendMessages, P.EmbedLinks];

function guild(bot = [P.ManageRoles]) {
    const channel = (cid, name, may, more = {}) => [cid, { id: cid, name, type: 0, permissionsFor: () => new PermissionsBitField(may), ...more }];
    return {
        id: G, members: { me: { permissions: new PermissionsBitField(bot), roles: { highest: { position: 5, name: 'Bot' } } } },
        channels: { cache: new Map([channel(OPEN, 'open', POST), channel(SHUT, 'shut', [P.ViewChannel]), channel(HIDDEN, '___hidden___', [], { flags: 1 << 17 })]) },
        roles: { cache: new Map([[LOW, { name: 'Birthday', position: 2 }], [HIGH, { name: 'Staff', position: 9 }]]) },
    };
}
/** The tables: part of a query -> its rows. */
function tables(rows) {
    pool.execute = pool.query = async (sql) => [Object.entries(rows).find(([table]) => sql.includes(`FROM ${table} `))?.[1] ?? []];
}
const texts = async (page, rows, g = guild()) => { tables(rows); return (await pageProblems(page, g)).map((p) => p.text); };

test('confessions: the channel, the review channel, or none chosen', async () => {
    const ok = { enabled: 1, channel_id: OPEN, require_approval: 1, mod_channel_id: OPEN };
    assert.deepEqual(await texts('confessions', { confession_config: [ok] }), []);
    assert.deepEqual(await texts('confessions', { confession_config: [{ ...ok, channel_id: SHUT, mod_channel_id: GONE }] }), [
        'The bot cannot Send Messages, Embed Links in #shut, the Confessions channel.', 'The Confession review channel no longer exists.']);
    assert.match((await texts('confessions', { confession_config: [{ ...ok, channel_id: null }] }))[0], /no channel is chosen/);
    assert.deepEqual(await texts('confessions', { confession_config: [{ ...ok, channel_id: SHUT, enabled: 0 }] }), [], 'switched off, nothing is missing');
    assert.deepEqual(await texts('confessions', { confession_config: [{ ...ok, require_approval: 0, mod_channel_id: GONE }] }), [], 'a review channel that is not used does not matter');
    assert.deepEqual(await texts('confessions', {}), [], 'never set up');
});

test('starboards and scheduled messages: every channel they post in', async () => {
    assert.deepEqual(await texts('starboard', { starboard_config: [{ channel_id: OPEN }, { channel_id: HIDDEN, name: 'Hall of fame' }] }),
        ['The bot cannot View Channel, Send Messages, Embed Links in a private channel, the Starboard "Hall of fame" channel.'], 'a channel the bot cannot see is not named');
    assert.deepEqual(await texts('scheduled-messages', { scheduled_announcements: [{ channel_id: SHUT, embed: 0 }, { channel_id: SHUT, embed: 0 }] }),
        ['The bot cannot Send Messages in #shut, the Scheduled messages channel.'], 'said once');
    assert.match((await texts('scheduled-messages', { scheduled_announcements: [{ channel_id: SHUT, embed: 1 }] }))[0], /Send Messages, Embed Links/);
});

test('birthdays: the top of the page has the role; the channels are said by the preview further down', async () => {
    const c = { enabled: 1, announcement_channel_id: SHUT, birthday_role_id: HIGH, cards_enabled: 1, card_channel_id: GONE };
    assert.deepEqual(await texts('birthday', { birthday_config: [c] }), ['@Staff (used by Birthday role) is at or above the bot\'s highest role @Bot, so the bot cannot give or remove it.']);
    assert.deepEqual(await texts('birthday', { birthday_config: [{ ...c, birthday_role_id: LOW }] }), []);
    assert.match((await texts('birthday', { birthday_config: [{ ...c, birthday_role_id: LOW }] }, guild([])))[0], /missing Manage Roles/);
    const all = findProblems(await PAGE_NEEDS.birthday(G, async () => [c]), { has: () => true, channel: () => null, role: () => null, botTop: 1 });
    assert.equal(all.length, 3, 'the daily check has all of them');
});

test('sound drops that are on without a clip say so; with a clip, or switched off, they need nothing', async () => {
    const said = await texts('vc-sounds', { vc_sound_config: [{ enabled: 1 }] });
    assert.deepEqual(said, ['Sound drops are switched on, but there is no clip to play, so nothing is heard.']);
    assert.deepEqual(await texts('vc-sounds', { vc_sound_config: [{ enabled: 1 }], vc_sound_files: [{ 1: 1 }] }), []);
    assert.deepEqual(await texts('vc-sounds', { vc_sound_config: [{ enabled: 0 }] }), []);
    assert.deepEqual(await texts('vc-sounds', {}), []);
});

test('events and questions: said on their pages already, so only in the daily check', async () => {
    const rows = { guild_feature_config: [{ config: JSON.stringify({ announce_enabled: 1 }) }], qotd_channels: [{ channel_id: SHUT, pin_message: 1 }] };
    for (const page of ['event-reminders', 'qotd', 'welcome', 'constructor']) assert.deepEqual(await texts(page, rows), [], page);
    const needs = async (page, list) => PAGE_NEEDS[page](G, async () => list);
    assert.equal((await needs('event-reminders', rows.guild_feature_config))[0].kind, 'setup');
    assert.equal((await needs('event-reminders', [{ config: { announce_enabled: 1, announce_channel_id: OPEN } }]))[0].id, OPEN);
    assert.deepEqual(await needs('event-reminders', [{ config: '{}' }]), []);
});

test('the daily check takes them all in, quietly and with their page', async () => {
    tables({
        confession_config: [{ enabled: 1, channel_id: SHUT }], starboard_config: [{ channel_id: SHUT }], birthday_config: [{ enabled: 1, announcement_channel_id: GONE, birthday_role_id: HIGH }],
        scheduled_announcements: [{ channel_id: SHUT }], qotd_channels: [{ channel_id: SHUT, thread_enabled: 1 }],
    });
    const mine = (await collectNeeds(G)).filter((n) => n.page && n.page in PAGE_NEEDS);
    assert.deepEqual([...new Set(mine.map((n) => n.page))].sort(), ['birthday', 'confessions', 'qotd', 'scheduled-messages', 'starboard']);
    assert.ok(mine.every((n) => n.quiet === true));
    const bot = { has: () => true, channel: () => null, role: () => null, botTop: 1 };
    const problems = findProblems(mine, bot);
    assert.ok(problems.length >= 3 && problems.every((p) => p.quiet && p.page), 'a deleted channel or role is not announced in the server either');
});

test('a role that another feature gives too stays as loud as it was', () => {
    const bot = { has: () => true, channel: () => null, role: () => ({ name: 'Staff', position: 9 }), botTop: 5 };
    const birthday = { kind: 'role', id: HIGH, feature: 'Birthday role', quiet: true, page: 'birthday' };
    const [alone] = findProblems([birthday], bot), [both] = findProblems([birthday, { kind: 'role', id: HIGH, feature: 'Autoroles' }], bot);
    assert.deepEqual([alone.quiet, alone.page, both.quiet, both.page], [true, 'birthday', undefined, undefined]);
    assert.match(both.text, /used by Birthday role, Autoroles/);
});

test('the page shows it at the top, as text', async () => {
    tables({ starboard_config: [{ channel_id: SHUT, name: '<b>Best</b>' }] });
    const { pageNeeds } = await loadManageSection('starboard', G, guild(), {});
    const views = path.resolve(import.meta.dirname, '../dashboard/views');
    const render = (more) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/kit/_help.ejs'), { help: { page: 'starboard', help: 'What it does.' }, commands: null, ...more });
    const html = await render({ pageNeeds });
    assert.match(html, /Something is missing before this works[\s\S]*Starboard &#34;&lt;b&gt;Best&lt;\/b&gt;&#34; channel\. Allow Send Messages, Embed Links for the bot/);
    assert.doesNotMatch(await render({ pageNeeds: [] }), /Something is missing/);
    assert.doesNotMatch(await render({}), /Something is missing|undefined/);
    assert.deepEqual(await loadManageSection('starboard', G, null, {}).then((s) => s.pageNeeds), [], 'the bot cannot see the server right now');
});

/** The database of a server that saved these settings for one rule. */
const saved = (rule, row) => async (sql, p) => (rule.table ? (sql.includes(`FROM ${rule.table} `) ? [row] : [])
    : /FROM guild_feature_config/.test(sql) && (p[1] === rule.managed || sql.includes(`'${rule.managed}'`)) ? [{ config: JSON.stringify(row) }] : []);

test('a switch that is on while nothing is chosen for it: every one in the list, on its page and in the daily check', async () => {
    const pages = new Set(buildManageNav(FEATURE_SPECS).flatMap((s) => (s.items || []).map((i) => i.page)));
    assert.equal(new Set(NOTHING_CHOSEN.map((r) => r.key)).size, NOTHING_CHOSEN.length);
    assert.ok(NOTHING_CHOSEN.length >= 17);
    for (const rule of NOTHING_CHOSEN) {
        const none = Object.fromEntries(rule.to.map((c) => [c, null]));
        const found = async (row) => (await PAGE_NEEDS[rule.page](G, saved(rule, row))).filter((n) => n.key === `setup:${rule.key}`);
        for (const sw of rule.on) {
            for (const yes of [1, true, '1']) assert.equal((await found({ ...none, [sw]: yes })).length, 1, `${rule.key}: ${sw}`);
            assert.equal((await found({ ...none, [rule.to[0]]: '', [sw]: 1 })).length, 1, `${rule.key}: an empty text is empty too`);
            assert.equal((await found({ ...none, [sw]: 0 })).length, 0, `${rule.key}: switched off`);
            assert.equal((await found({ ...Object.fromEntries(rule.to.map((c) => [c, OPEN])), [sw]: 1 })).length, 0, `${rule.key}: chosen`);
            assert.equal((await found({ ...none, [rule.to[0]]: OPEN, [sw]: 1 })).length, rule.each ? 1 : 0, `${rule.key}: is one of them enough`);
        }
        const [need] = await found({ ...none, [rule.on[0]]: 1 });
        assert.deepEqual([need.kind, need.text, need.fix], ['setup', rule.text, rule.fix]);
        assert.ok(pages.has(rule.page), `${rule.key}: ${rule.page} is in the menu`);
        assert.doesNotMatch(rule.text + rule.fix, /[!]|\p{Extended_Pictographic}/u);
        pool.execute = pool.query = async (sql, p) => [await saved(rule, { ...none, [rule.on[0]]: 1 })(sql, p)];
        const daily = (await collectNeeds(G)).filter((n) => n.key === `setup:${rule.key}`);
        assert.deepEqual(daily.map((n) => [n.page, n.quiet]), [[rule.page, true]], `${rule.key}: once in the daily check, never posted`);
    }
    assert.equal(nothingChosen(NOTHING_CHOSEN[0], undefined), false, 'nothing saved, nothing to say');
});

test('every column the list reads exists', () => {
    const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    const migrations = [read('./db/baseline-schema.sql'), ...fs.readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => read(`../migrations/${f}`))];
    for (const rule of NOTHING_CHOSEN) {
        const fields = rule.managed && FEATURE_SPECS[rule.managed].fields.map((f) => f.key);
        for (const c of [...rule.on, ...rule.to]) assert.ok(fields ? fields.includes(c) : migrations.some((s) => s.includes(rule.table) && new RegExp(`\\b${c}\\b`).test(s)), `${rule.table || rule.managed}.${c}`);
    }
});

test('the page with the Twitch alerts says it beside the ticks', () => {
    const src = fs.readFileSync(new URL('../dashboard/views/twitch-analytics.ejs', import.meta.url), 'utf8');
    const from = src.indexOf('<% const toggles = [');
    const part = src.slice(from, src.indexOf('<% toggles.forEach(', from));
    const page = (alertsConfig) => ejs.render(part, { d: { alertsConfig }, alertCfg: alertsConfig || {} });
    assert.match(page({ notify_hype_train: 1, notify_goal_reached: 1 }), /No alert channel is chosen, so the alerts ticked here are not posted\. Choose one above\./);
    assert.match(page({ notify_raid_in: 1 }), /so the alert ticked here is not posted/);
    for (const fine of [{ notify_raid_in: 1, alert_channel_id: OPEN }, { notify_raid_in: 0 }, { weekly_digest_enabled: 1, weekly_digest_dm_user_id: OPEN }, null]) assert.doesNotMatch(page(fine), /No alert channel/);
});
