import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { receiveForTest } from '../core/cache-bus.js';
import { FEATURE_SPECS, defaultsFor } from '../core/feature-config-spec.js';
import { heatOutcome, heatSteps, heatStepsToStore, heatValueFor, heatValuesToStore, describeHeatSteps, describeHeatValues } from '../core/automod-heat.js';
import { showValue, sameValue } from '../core/dashboard-changes.js';

/*
 * AutoMod heat (core/automod-heat.js): the page has number boxes and steps instead of two boxes of JSON to type. What the page saves
 * is what the bot reads, both older stored forms still work, and a save reaches the bot at once. "Heat carries on after a step"
 * (carry_on, migration 760) decides what happens to somebody who goes on.
 */
const G = '100000000000000001';
const OLD = '{"warn":25,"mute_5min":50,"mute_30min":75,"kick":100,"ban":150}';
const field = (key) => FEATURE_SPECS['automod-heat'].fields.find((f) => f.key === key);

test('both stored forms are the same steps', () => {
    const list = '[{"type":"warn","threshold":25},{"type":"mute","threshold":50,"duration":5},{"type":"mute","threshold":75,"duration":30},{"type":"kick","threshold":100},{"type":"ban","threshold":150}]';
    const seen = (raw) => heatSteps(raw).map((s) => [s.type, s.threshold, s.duration ?? null]);
    assert.deepEqual(seen(OLD), [['ban', 150, null], ['kick', 100, null], ['mute', 75, 30], ['mute', 50, 5], ['warn', 25, null]], 'the highest first');
    assert.deepEqual(seen(list), seen(OLD));
    assert.equal(describeHeatSteps(OLD), 'Warn at 25, Time out for 5 min at 50, Time out for 30 min at 75, Kick at 100, Ban at 150');
    // Saving the page again without a change is not a change in the history.
    assert.equal(heatStepsToStore(heatSteps(OLD).reverse()), list);
    assert.ok(sameValue(OLD, list, field('action_thresholds')));
    assert.ok(!sameValue(OLD, '[]', field('action_thresholds')));
    for (const empty of [null, '', '[]', '{}', 'warn 25']) assert.deepEqual(heatSteps(empty), []);
});

test('a value is found under every name it was saved under, and adds 1 without one', () => {
    assert.equal(heatValueFor({ banned_word: 20 }, 'bannedWords'), 20);
    assert.equal(heatValueFor({ mentions: 15 }, 'massMention'), 15);
    assert.equal(heatValueFor({ allCaps: 0 }, 'allCaps'), 0);
    assert.equal(heatValueFor({}, 'discordInvites'), 1);
    assert.equal(heatValueFor(null, 'discordInvites'), 1);
    assert.equal(describeHeatValues('{"banned_word":20,"spam":9}'), 'Banned words 20, Invite links 1, Mass mentions 1, All caps 1');
});

test('what could not work is refused, the rest is stored', () => {
    assert.equal(heatValuesToStore('{"banned_word":20,"spam":20,"caps":0}'), '{"banned_word":20,"spam":20,"caps":0}', 'names the page does not list stay');
    for (const bad of ['warn 25', '25', '[1]', '{"caps":"5"}', '{"caps":-1}', '{"caps":null}', null, '']) assert.equal(heatValuesToStore(bad), undefined, String(bad));
    assert.equal(heatStepsToStore('[{"type":"kick","threshold":90,"duration":5},{"type":"mute","threshold":30,"duration":10}]'),
        '[{"type":"mute","threshold":30,"duration":10},{"type":"kick","threshold":90}]', 'lowest first, a length only where it means something');
    assert.equal(heatStepsToStore('[]'), '[]', 'no steps: heat builds up and nothing happens');
    for (const bad of ['', null, '{"warn":25}', '[{"type":"warn","threshold":null}]', '[{"type":"warn","threshold":0}]', '[{"type":"shout","threshold":5}]',
        '[{"type":"mute","threshold":5}]', '[{"type":"mute","threshold":5,"duration":0}]', '[{"type":"mute","threshold":5,"duration":40321}]']) {
        assert.equal(heatStepsToStore(bad), undefined, String(bad));
    }
});

test('the defaults can be stored, and every step of them can be reached', () => {
    const d = defaultsFor('automod-heat');
    assert.equal(heatValuesToStore(d.heat_values), d.heat_values);
    assert.equal(heatStepsToStore(d.action_thresholds), d.action_thresholds);
    // Heat starts again from zero after a step, so nobody is ever further above the lowest one than one violation adds.
    const steps = heatSteps(d.action_thresholds);
    const most = Math.max(...Object.values(JSON.parse(d.heat_values)));
    assert.ok(steps[0].threshold < steps.at(-1).threshold + most);
    assert.equal(showValue(field('action_thresholds'), d.action_thresholds), 'Warn at 25');
    assert.equal(showValue(field('heat_values'), d.heat_values), 'Banned words 20, Invite links 25, Mass mentions 15, All caps 5');
});

test('somebody who goes on: the lowest step again, or with "Heat carries on after a step" the next one', () => {
    const steps = heatSteps(OLD);
    const seen = (before, now, carriesOn) => { const o = heatOutcome(steps, before, now, carriesOn); return o?.threshold ?? o; };
    for (const carriesOn of [false, true]) {
        assert.equal(seen(0, 24, carriesOn), null, 'no step reached');
        assert.equal(seen(20, 25, carriesOn), 25);
        assert.equal(seen(20, 80, carriesOn), 75, 'more than one step reached: the highest');
    }
    // The heat starts again from zero after a step, so "before" says nothing there: whatever is reached is taken.
    assert.equal(seen(30, 45, false), 25);
    assert.equal(seen(30, 45, true), 'remove', 'between two steps only the message goes');
    assert.equal(seen(45, 50, true), 50, 'reached now');
    assert.equal(seen(160, 165, true), 150, 'at the last step every further violation takes it again');
    assert.equal(seen(26, 27, true) === 'remove' && heatOutcome(heatSteps('{"warn":25}'), 26, 27, true).type, 'warn', 'also when it is the only one');
    assert.equal(heatOutcome([], 10, 500, true), null, 'no steps: heat builds up and nothing happens');
});

test('the switch starts off, and its text says what each choice means for somebody who goes on', () => {
    assert.equal(defaultsFor('automod-heat').carry_on, 0);
    assert.equal(field('carry_on').label, 'Heat carries on after a step');
    assert.match(field('carry_on').hint, /^Off: .*Somebody who goes on gets the lowest step again.* On: .*Somebody who goes on gets the next step/);
    assert.equal(showValue(field('carry_on'), 1), 'on');
    // The note above the page describes both, so it says nothing that is only true for one of them.
    assert.doesNotMatch(FEATURE_SPECS['automod-heat'].note, /from zero|never reached/);
});

// ── the bot ──────────────────────────────────────────────────────────────────

let heatRow = null;
let warned = 0;
let paused = false;
let heatReads = 0;
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
async function answer(q, p = []) {
    const s = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM automod_rules WHERE guild_id = \? AND is_enabled = 1/.test(s)) {
        return [[{ id: 1, guild_id: G, filter_type: 'banned_words', is_enabled: 1, action: 'delete', config: '{"words":["zzbadword"]}', ignored_channels: null, ignored_roles: null }]];
    }
    if (/FROM automod_heat_config/.test(s)) { heatReads++; return [heatRow ? [heatRow] : []]; }
    if (/^INSERT INTO infractions/.test(s) && p[3] === 'Warn') warned++;
    if (/FROM guilds WHERE guild_id/.test(s) && /enforcement_paused/.test(s)) return [[{ enforcement_paused: paused ? 1 : 0, paused_until: null }]];
    if (/^SELECT LAST_INSERT_ID\(\)/.test(s)) return [[{ last: 1 }]];
    if (/^SELECT/i.test(s)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
pool.getConnection = async () => ({ execute: answer, query: answer, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const guild = {
    id: G, name: 'Test', ownerId: '1', client: { user: { id: '2', tag: 'Bot#0' } }, channels: { cache: new Collection(), fetch: async () => null },
    members: { me: null, cache: new Collection(), fetch: async () => null }, roles: { cache: new Collection() },
};
let n = 0;
/** One message with the banned word, from a new member or the one named; resolves to what happened to them. */
async function post(processMessage, id = `2000000000000000${10 + ++n}`) {
    const warnings = warned;
    const user = { id, bot: false, tag: `u${n}`, username: `u${n}`, createdAt: new Date(0), createdTimestamp: 0, send: async () => {} };
    const did = [];
    const act = (what) => async () => { did.push(what); };
    const member = {
        id, guild, user, joinedTimestamp: 0, roles: { cache: new Collection(), highest: { position: 0, id: G } }, permissions: { has: () => false },
        moderatable: true, kickable: true, bannable: true, timeout: act('timeout'), kick: act('kick'), ban: act('ban'),
    };
    const channel = { id: '300000000000000001', guildId: G, guild, name: 'general', isThread: () => false, isTextBased: () => true, send: async () => ({ id: 'n', delete: async () => {} }), messages: { fetch: async () => new Collection() } };
    await processMessage({
        id: `40000000000000000${n}`, guild, guildId: G, channel, channelId: channel.id, author: user, member, content: 'zzbadword', system: false, webhookId: null, client: guild.client,
        createdTimestamp: Date.now(), attachments: new Collection(), embeds: [], mentions: { users: new Collection(), roles: new Collection(), everyone: false }, delete: act('deleted'),
    });
    return warned > warnings ? ['warn', ...did] : did;
}

test('the bot acts on what the page stores, and a save applies at once', async () => {
    const { processMessage } = await import('../core/automod.js');
    const saved = (steps) => ({ guild_id: G, is_enabled: 1, decay_minutes: 60, heat_values: heatValuesToStore({ banned_word: 30 }), action_thresholds: heatStepsToStore(steps) });
    heatRow = saved([{ type: 'warn', threshold: 5 }, { type: 'kick', threshold: 30 }, { type: 'ban', threshold: 31 }]);
    assert.deepEqual(await post(processMessage), ['kick'], 'the highest step reached');
    heatRow = saved([{ type: 'ban', threshold: 30 }]);
    assert.deepEqual(await post(processMessage), ['kick'], 'kept in memory');
    assert.equal(heatReads, 1);
    // What the settings page publishes when it saves (core/feature-config.js setConfig), from another process.
    receiveForTest(JSON.stringify({ o: 'the-dashboard', n: 'core/feature-config.js#invalidate', a: ['qotd', G] }));
    assert.deepEqual(await post(processMessage), ['kick'], 'another page: nothing to read again');
    receiveForTest(JSON.stringify({ o: 'the-dashboard', n: 'core/feature-config.js#invalidate', a: ['automod-heat', G] }));
    assert.deepEqual(await post(processMessage), ['ban']);
    assert.equal(heatReads, 2);
});

test('a member who goes on: as it always was, and with the switch on up the steps to the ban', async () => {
    const { processMessage, invalidateAutomodRules } = await import('../core/automod.js');
    const steps = heatStepsToStore([{ type: 'warn', threshold: 25 }, { type: 'mute', threshold: 50, duration: 5 }, { type: 'kick', threshold: 75 }, { type: 'ban', threshold: 100 }]);
    const goesOn = async (who, times) => { const did = []; for (let i = 0; i < times; i++) did.push((await post(processMessage, who)).join(' ')); return did; };
    for (const carry_on of [undefined, 0]) {   // undefined: before the migration has run
        heatRow = { guild_id: G, is_enabled: 1, decay_minutes: 60, heat_values: '{"banned_word":15}', action_thresholds: steps, carry_on };
        invalidateAutomodRules(G);
        assert.deepEqual(await goesOn(`30000000000000000${carry_on ?? 9}`, 6), ['', 'warn deleted', '', 'warn deleted', '', 'warn deleted']);
    }
    heatRow = { ...heatRow, carry_on: 1 };
    invalidateAutomodRules(G);
    // 15, 30, 45, 60, 75, 90, 105, and after the ban from the start: whom staff let back in is not banned again for one word.
    assert.deepEqual(await goesOn('300000000000000001', 9), ['', 'warn deleted', 'deleted', 'timeout', 'kick', 'deleted', 'ban', '', 'warn deleted']);
});

test('paused protections: with the heat carrying on, nothing is deleted either', async () => {
    const { processMessage, invalidateAutomodRules } = await import('../core/automod.js');
    const { invalidate } = await import('../core/protection-exempt.js');
    heatRow = { guild_id: G, is_enabled: 1, decay_minutes: 60, heat_values: '{"banned_word":30}', action_thresholds: '{"warn":25,"kick":500}', carry_on: 1 };
    invalidateAutomodRules(G);
    const who = '300000000000000002';
    assert.deepEqual(await post(processMessage, who), ['warn', 'deleted']);
    assert.deepEqual(await post(processMessage, who), ['deleted']);
    paused = true; invalidate(G);
    assert.deepEqual(await post(processMessage, who), []);
    paused = false; invalidate(G);
});
