/*
 * /moderation settings: how offences add up in this server (the escalation rules and AutoMod heat) with the switch of each. It
 * shows what is saved, and saves through the functions of the two pages. The database and Discord are stand-ins.
 */
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits, PermissionsBitField, Collection } from 'discord.js';
import pool from '../utils/db.js';
import featureConfig from '../core/feature-config.js';
import configCache from '../utils/configCache.js';
import command from '../commands/admin/moderation.js';

const G = '100000000000000001', ADMIN = '200000000000000001', MEMBER = '200000000000000002';
let heat, moderation, rules, wrote, broken;
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (q, p = []) => {
    const s = String(q).replace(/\s+/g, ' ').trim();
    if (broken && broken.test(s)) throw new Error('the database is away');
    if (/^SELECT \* FROM `automod_heat_config`/.test(s)) return [heat ? [{ ...heat }] : []];
    if (/^SELECT \* FROM moderation_config/.test(s)) return [moderation ? [{ ...moderation }] : []];
    if (/^SELECT \* FROM escalation_rules/.test(s)) return [rules];
    if (/^SELECT/.test(s)) return [[]];
    wrote.push([s, p]);
    if (/^INSERT INTO `automod_heat_config`/.test(s)) {
        const columns = /\(([^)]*)\) VALUES/.exec(s)[1].match(/\w+/g);
        heat = { ...heat, ...Object.fromEntries(columns.map((c, i) => [c, p[i]])) };
    }
    if (/^INSERT INTO moderation_config/.test(s)) moderation = { ...moderation, escalation_counts_spam: 1 };
    if (/^UPDATE moderation_config/.test(s) && moderation) moderation.escalation_counts_spam = 0;
    return [{ affectedRows: 1 }];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { heat = null; moderation = null; rules = []; wrote = []; broken = null; featureConfig.invalidateGuild(G); configCache.invalidateGuild(G); });

const guild = {
    id: G, ownerId: '1',
    members: { fetch: async (id) => ({ id, permissions: new PermissionsBitField(id === ADMIN ? PermissionFlagsBits.ManageGuild : 0n), roles: { cache: new Collection() } }) },
};
async function run(options = {}, { by = ADMIN, sub = 'settings', group = null } = {}) {
    const replies = [];
    await command.execute({
        guild, user: { id: by }, options: { getSubcommandGroup: () => group, getSubcommand: () => sub, getBoolean: (name) => options[name] ?? null }, reply: async (r) => { replies.push(r); },
    });
    assert.equal(replies.length, 1);
    const [r] = replies;
    return { ...r, said: Object.fromEntries((r.embeds?.[0]?.data.fields ?? []).map((f) => [f.name, f.value])) };
}

test('a server that never set anything: both are off, and it says what that means', async () => {
    const r = await run();
    assert.equal(r.content, undefined);
    assert.equal(r.flags, 64, 'only for whoever asked');
    assert.deepEqual(Object.keys(r.said), ['Escalation rules', 'Spam protection counts too', 'AutoMod heat', 'Heat carries on after a step', 'On the dashboard']);
    assert.match(r.said['Escalation rules'], /^None\./);
    assert.match(r.said['Spam protection counts too'], /^Off\./);
    assert.equal(r.said['AutoMod heat'], 'Off.');
    assert.match(r.said['Heat carries on after a step'], /^Off\. .*starts again at zero.* It has no effect while AutoMod heat is off\.$/);
    assert.match(r.said['On the dashboard'], new RegExp(`/manage/${G}\\?page=moderation#mod-escalation-title\\).*/manage/${G}\\?page=automod-heat\\)`));
    assert.deepEqual(wrote, []);
});

test('what is saved, in words', async () => {
    heat = { guild_id: G, is_enabled: 1, decay_minutes: 15, heat_values: '{"banned_word":30}', action_thresholds: '{"warn":25,"mute_5min":50,"kick":100}', carry_on: 1 };
    moderation = { guild_id: G, escalation_counts_spam: 1 };
    rules = Array.from({ length: 12 }, (_, i) => ({ infraction_count: i + 1, time_period_hours: 24, action: i ? 'kick' : 'mute', action_duration_minutes: i ? null : 60 }));
    const { said } = await run();
    assert.equal(said['Escalation rules'].split('\n')[0], 'After 1 infraction within 24 hours: timeout for 1 hour');
    assert.equal(said['Escalation rules'].split('\n').at(-1), '... and 2 more');
    assert.match(said['Spam protection counts too'], /^On\. .*counts like a warning/);
    assert.equal(said['AutoMod heat'], 'On. Warn at 25, Time out for 5 min at 50, Kick at 100. A violation counts for 15 minutes.');
    assert.equal(said['Heat carries on after a step'], 'On. Somebody who goes on gets the next step.');
    for (const text of Object.values(said)) assert.ok(text.length > 0 && text.length <= 1024);
});

test('switching both, in a server without a row: every column the page would save goes along', async () => {
    const r = await run({ heat_carries_on: true, spam_counts: true });
    assert.equal(r.content, 'Saved.');
    assert.match(r.said['Heat carries on after a step'], /^On\./);
    assert.match(r.said['Spam protection counts too'], /^On\./);
    assert.deepEqual([heat.carry_on, heat.is_enabled, heat.decay_minutes], [1, 0, 60], 'heat itself stays off');
    assert.ok(JSON.parse(heat.heat_values) && JSON.parse(heat.action_thresholds));
    assert.equal(moderation.escalation_counts_spam, 1);
    const off = await run({ spam_counts: false });
    assert.match(off.said['Spam protection counts too'], /^Off\./);
    assert.match(off.said['Heat carries on after a step'], /^On\./, 'what was not named stays');
});

test('what a server had set stays as it was', async () => {
    heat = { guild_id: G, is_enabled: 1, decay_minutes: 15, heat_values: '{"spam":20,"banned_word":30}', action_thresholds: '{"warn":25,"ban":150}' };
    const before = { ...heat };
    await run({ heat_carries_on: true });
    assert.deepEqual(heat, { ...before, carry_on: 1 });
    // The settings cannot be read just now: the defaults must not be saved over them.
    broken = /^SELECT \* FROM `automod_heat_config`/;
    wrote = [];
    assert.match((await run({ heat_carries_on: false })).content, /^That did not work\. Try again in a minute\.$/);
    assert.deepEqual(wrote, []);
});

test('only for people who may manage the bot here, and only its own subcommand', async () => {
    const r = await run({ spam_counts: true }, { by: MEMBER });
    assert.match(r.content, /You need Manage Server/);
    assert.deepEqual(wrote, []);
    assert.match((await run({}, { group: 'namefilter', sub: 'settings' })).content, /not available right now/, 'a mounted command whose mount is missing');
});
