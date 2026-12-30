/*
 * "Spam protection counts too", next to the escalation rules (moderation_config.escalation_counts_spam, migration 760): where a
 * server switches it on, the records of adaptive spam, of the spam limits and of a Message spam rule with longer and longer
 * timeouts count like a warning. The real filters and the real rules run here; the database is a list of cases in memory,
 * Discord is a set of fakes, and the clock is turned by hand.
 */
import './fixtures/test-log-dir.js';
import test, { after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Collection, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { countTowardEscalation, describeRule, newSpamToActOn, countedInfractions } from '../core/escalation-manager.js';
import { setEscalationCountsSpam } from '../core/moderation-manager.js';
import { invalidateAutomodRules, processMessage } from '../core/automod.js';
import AdvancedAutomodManager from '../core/advanced-automod-manager.js';
import AdaptiveSpamManager from '../core/adaptive-spam-manager.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { up, down } from '../migrations/760_heat_carries_on_spam_escalation.js';

const G = '100000000000000001', MINUTE = 60_000, HOUR = 60 * MINUTE;
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 29, 12) });
const later = async (ms) => { mock.timers.tick(ms); for (let i = 0; i < 40; i++) await new Promise(setImmediate); };

let cases, rules, counts, did, saved, looked;
beforeEach(async () => {
    cases = []; rules = []; counts = 0; did = []; saved = []; looked = 0;
    await setEscalationCountsSpam(G, false);
    mock.timers.tick(24 * HOUR);   // what one test did is outside the rules' window of the next
});
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
async function answer(q, p = []) {
    const s = String(q).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO infractions/.test(s)) { cases.push({ id: cases.length + 1, user_id: p[1], type: p[3], reason: p[4], created_at: new Date() }); return [{ affectedRows: 1, insertId: cases.length }]; }
    if (/^SELECT id, type, reason, created_at FROM infractions/.test(s)) return [cases.filter((c) => c.user_id === p[1]).map((c) => ({ ...c }))];
    if (/^SELECT LAST_INSERT_ID\(\)/.test(s)) return [[{ last: cases.length + 1 }]];   // the next case number
    if (/^SELECT COUNT\(\*\) as count FROM infractions/.test(s)) return [[{ count: cases.filter((c) => c.user_id === p[1] && c.type === 'AntiSpam').length }]];
    if (/FROM escalation_rules/.test(s)) looked++;
    if (/FROM escalation_rules/.test(s)) return [[...rules].sort((a, b) => b.infraction_count - a.infraction_count)];
    if (/moderation_config/.test(s) && /escalation_counts_spam/.test(s)) { saved.push(s); counts = /^INSERT/.test(s) ? 1 : 0; return [{ affectedRows: 1 }]; }
    if (/^SELECT \* FROM moderation_config/.test(s)) return [[{ guild_id: G, escalation_counts_spam: counts }]];
    if (/FROM automod_rules WHERE guild_id = \? AND is_enabled = 1/.test(s)) return [[{ id: 1, guild_id: G, filter_type: 'antiSpam', is_enabled: 1, action: 'ladder', config: '{"message_limit":3,"time_period":30}' }]];
    if (/^SELECT/i.test(s)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
pool.getConnection = async () => ({ execute: answer, query: answer, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });
after(async () => { mock.timers.reset(); Object.assign(pool, real); await pool.end().catch(() => {}); });

/** A server with one member; `did` hears what happens to them. */
let n = 0;
function world() {
    const id = `20000000000000000${++n}`;
    const user = { id, bot: false, tag: `u${n}`, username: `u${n}`, createdTimestamp: 0, createdAt: new Date(0), send: async () => {} };
    const client = { user: { id: '2', tag: 'Bot#0' }, guilds: { fetch: async () => guild } };
    const channel = { id: '300000000000000001', guildId: G, name: 'general', isThread: () => false, isTextBased: () => true, send: async () => ({ id: 'n', delete: async () => {} }), messages: { fetch: async () => new Collection() } };
    const member = {
        id, user, joinedTimestamp: 0, roles: { cache: new Collection(), highest: { position: 0, id: G } }, permissions: { has: () => false }, moderatable: true, kickable: true, bannable: true,
        timeout: async (ms) => { did.push(`timeout ${ms / MINUTE}`); }, kick: async () => { did.push('kick'); }, ban: async () => { did.push('ban'); },
    };
    const guild = {
        id: G, name: 'Test', ownerId: '1', client, roles: { cache: new Collection() }, channels: { cache: new Collection([[channel.id, channel]]), fetch: async () => channel },
        members: { me: { id: '2', roles: { cache: new Collection(), highest: { position: 9 } }, permissions: new PermissionsBitField(PermissionsBitField.All) }, cache: new Collection(), fetch: async () => member, ban: async (who) => { did.push(`ban ${who === id ? 'by id' : who}`); } },
    };
    member.guild = channel.guild = guild;
    const message = (content = 'zz zz zz') => ({
        id: `4${Math.random()}`, guild, guildId: G, channel, channelId: channel.id, author: user, member, content, system: false, webhookId: null, client, createdTimestamp: Date.now(),
        attachments: new Collection(), embeds: [], mentions: { users: new Collection(), roles: new Collection(), everyone: false }, delete: async () => {},
    });
    const limits = new AdvancedAutomodManager(client), adaptive = new AdaptiveSpamManager(client);
    adaptive.intervals.forEach(clearInterval);
    return {
        id, guild, user, message,
        byLimits: (action) => limits.executeSpamAction(message(), { action }, 'message_spam'),
        byAdaptive: (action) => adaptive.triggerSpamAction(message(), { action }, 90),
    };
}
const rule = (count, action, minutes = null) => ({ id: count, guild_id: G, infraction_count: count, time_period_hours: 24, action, action_duration_minutes: minutes });

// ── what counts ──────────────────────────────────────────────────────────────

const NOW = Date.UTC(2026, 11, 29, 12);
let nextId = 1;
const row = (type, minutesAgo, reason = 'x') => ({ id: nextId++, type, reason, created_at: new Date(NOW - minutesAgo * MINUTE) });
const spam = (rows) => countTowardEscalation(rows, NOW - 24 * HOUR, { spam: true });

test('one burst of spam is one, however many cases it made', () => {
    const rows = [row('Warn', 600), row('AntiSpam', 300), row('AdaptiveSpam', 100), row('AdaptiveSpam', 99.9), row('AntiSpam', 98), row('AdaptiveSpam', 91), row('AdaptiveSpam', 80)];
    assert.equal(spam(rows), 4, 'the warning, 300, 100 and 80 minutes ago');
    assert.equal(countTowardEscalation(rows, NOW - 24 * HOUR), 1, 'the warning only, as long as the server has not switched it on');
    assert.equal(spam([row('AdaptiveSpam', 25), row('AdaptiveSpam', 16), row('AdaptiveSpam', 7)]), 2, 'somebody who does not stop counts again after ten minutes');
});

test('what never counts: an alert that only told staff, raids and self-bots, what was cleared, what the rules did', () => {
    assert.equal(spam([row('AdaptiveSpam', 50, 'Automatic spam detection: alert'), row('RaidDetection', 40), row('SelfbotDetection', 30)]), 0);
    assert.equal(spam([row('AdaptiveSpam', 50), row('ClearInfractions', 40), row('AdaptiveSpam', 30)]), 1);
    assert.equal(spam([row('AdaptiveSpam', 50), row('Mute', 50, 'Automatic action: 3 infractions in 24 hours.')]), 1);
    assert.equal(spam([row('AdaptiveSpam', 25 * 60)]), 0, 'outside the window');
});

test('a Message spam rule that warns counts as it always did, and not twice for the same burst', () => {
    const warned = (ago) => row('Warn', ago, 'Automod: Message spam rule.');
    assert.equal(spam([warned(60), row('AdaptiveSpam', 60)]), 1);
    assert.equal(spam([row('AdaptiveSpam', 61), warned(60)]), 1, 'whichever came first');
    assert.equal(spam([warned(60), warned(59)]), 2, 'warnings are never put together: that would count less than before');
    assert.equal(spam([row('Warn', 60, 'Be nice.'), row('AdaptiveSpam', 60)]), 2, 'a moderator\'s warning is about something else');
});

test('a rule acts once for each burst, also when its cases arrive together', () => {
    const [one, two] = [row('AdaptiveSpam', 60), row('AntiSpam', 60)];
    const counted = countedInfractions([one, two], 0, { spam: true });
    assert.deepEqual(counted, [one]);
    assert.ok(newSpamToActOn(one.id, counted, [one, two]));
    assert.ok(newSpamToActOn(two.id, counted, [one, two]), 'asked about the second before the first was acted on');
    assert.ok(!newSpamToActOn(two.id, counted, [one, two, row('Mute', 59.9, 'Automatic action: 1 infractions in 24 hours.')]));
    assert.ok(!newSpamToActOn(999, counted, [one, two]));
});

// ── what happens ─────────────────────────────────────────────────────────────

test('the spam limits: nothing changes until it is switched on, then the rule acts on somebody who keeps spamming', async () => {
    rules = [rule(2, 'mute', 120)];
    const off = world();
    await off.byLimits('mute'); await later(20 * MINUTE); await off.byLimits('mute');
    assert.deepEqual(did, ['timeout 10', 'timeout 10']);
    assert.equal(looked, 0, 'the rules are not even read');

    did = [];
    await setEscalationCountsSpam(G, true);
    const on = world();
    await on.byLimits('mute');
    assert.deepEqual(did, ['timeout 10'], 'once is not twice');
    await later(20 * MINUTE); await on.byLimits('mute');
    assert.deepEqual(did, ['timeout 10', 'timeout 10', 'timeout 120'], 'the rule after the filter, so that the longer timeout stays');
    assert.equal(cases.at(-1).reason, 'Automatic action: 2 infractions in 24 hours.');
    await later(MINUTE); await on.byLimits('mute');
    assert.deepEqual(did.slice(3), ['timeout 10'], 'the same burst: the rule has acted already');
    await later(20 * MINUTE); await on.byLimits('mute');
    assert.deepEqual(did.slice(4), ['timeout 10', 'timeout 120'], 'and again');
});

test('two filters notice one burst: that is one', async () => {
    rules = [rule(2, 'kick')];
    await setEscalationCountsSpam(G, true);
    const w = world();
    await w.byLimits('warn'); await w.byAdaptive('mute'); await later(MINUTE); await w.byLimits('warn');
    assert.deepEqual([cases.length, did], [3, ['timeout 60']]);
});

test('a filter that kicks: a rule can still ban, and a rule with less to do records nothing', async () => {
    rules = [rule(2, 'ban')];
    await setEscalationCountsSpam(G, true);
    for (const by of ['byLimits', 'byAdaptive']) {
        did = []; cases = [];
        const w = world();
        await w[by]('kick'); await later(20 * MINUTE); await w[by]('kick');
        assert.deepEqual(did, ['kick', 'kick', 'ban by id'], by);
        assert.equal(cases.at(-1).type, 'Ban');
    }
    did = []; cases = []; rules = [rule(1, 'mute', 60)];
    await world().byLimits('kick');
    assert.deepEqual([did, cases.map((c) => c.type)], [['kick'], ['AdaptiveSpam']], 'nobody can time out who is not there');
});

test('adaptive spam: the rule after the filter\'s own timeout; an alert does nothing; switched off all is as before', async () => {
    rules = [rule(2, 'mute', 1440)];
    await setEscalationCountsSpam(G, true);
    const w = world();
    await w.byAdaptive('mute'); await later(HOUR); await w.byAdaptive('alert'); await later(HOUR);
    assert.deepEqual(did, ['timeout 60']);
    await w.byAdaptive('mute');
    assert.deepEqual(did, ['timeout 60', 'timeout 60', 'timeout 1440']);
    assert.deepEqual(cases.map((c) => c.reason), ['Automatic spam detection: mute', 'Automatic spam detection: alert', 'Automatic spam detection: mute', 'Automatic action: 2 infractions in 24 hours.']);

    // Off, and two warnings on the record: the case still makes the rules look, before the filter acts, and does not count itself.
    did = []; cases = [];
    await setEscalationCountsSpam(G, false);
    const old = world();
    await old.byAdaptive('mute'); await old.byAdaptive('mute');
    assert.deepEqual(did, ['timeout 60', 'timeout 60']);
    for (let i = 0; i < 2; i++) cases.push({ id: cases.length + 1, user_id: old.id, type: 'Warn', reason: 'x', created_at: new Date() });
    await old.byAdaptive('mute');
    assert.deepEqual(did.slice(2), ['timeout 1440', 'timeout 60']);
});

test('a Message spam rule: the timeout that gets longer each time, then the rule', async () => {
    rules = [rule(1, 'mute', 60)];
    for (const on of [false, true]) {
        did = []; cases = [];
        await setEscalationCountsSpam(G, on);
        invalidateAutomodRules(G);
        const w = world();
        for (let i = 0; i < 3; i++) await processMessage(w.message('the same line again'));
        assert.deepEqual(did, []);
        await later(MINUTE);   // the spam has stopped
        assert.deepEqual(did, on ? ['timeout 1', 'timeout 60'] : ['timeout 1']);
        assert.equal(cases[0].type, 'AntiSpam');
    }
});

// ── where it is set ──────────────────────────────────────────────────────────

test('saving: on writes the row, off needs none; the migration leaves both choices off and can run twice', async () => {
    await setEscalationCountsSpam(G, true);
    await setEscalationCountsSpam(G, false);
    assert.match(saved.at(-2), /^INSERT INTO moderation_config \(guild_id, escalation_counts_spam\) VALUES \(\?, 1\) ON DUPLICATE KEY UPDATE escalation_counts_spam = 1$/);
    assert.match(saved.at(-1), /^UPDATE moderation_config SET escalation_counts_spam = 0 WHERE guild_id = \?$/);
    const said = [], db = { query: async (q) => { said.push(q); return [[]]; } };
    await up(db); await up(db);
    assert.equal(said.length, 4);
    for (const q of said) assert.match(q, /ADD COLUMN IF NOT EXISTS (carry_on|escalation_counts_spam) TINYINT\(1\) NOT NULL DEFAULT 0$/);
    await down(db);
    assert.match(said.at(-1), /DROP COLUMN IF EXISTS escalation_counts_spam/);
});

test('the Moderation page shows the switch as saved, and calls spam cases by their name', async () => {
    const views = path.join(import.meta.dirname, '..', 'dashboard/views');
    const page = (settings, infractions = []) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/moderation.ejs'),
        { guild: { id: G, name: 'Test' }, channels: [], roles: [], settings, infractions, escalationRules: [], banAvailable: false, user: { username: 'x' } });
    const box = (html) => /<input[^>]*id="f-moderation-escalation_counts_spam"[^>]*>/.exec(html)[0];
    assert.doesNotMatch(box(await page(null)), /checked/);
    assert.doesNotMatch(box(await page({ escalation_counts_spam: 0 })), /checked/);
    assert.match(box(await page({ escalation_counts_spam: 1 })), /checked/);
    const html = await page({}, [{ type: 'AdaptiveSpam', reason: 'x', created_at: new Date(), user_id: '1', moderator_id: '2' }, { type: 'AntiSpam', reason: 'x', created_at: new Date(), user_id: '1', moderator_id: '2' }]);
    assert.match(html, new RegExp(`action="/manage/${G}/escalation-spam" method="POST"`));
    assert.match(html, /cf-pill ">Spam<[\s\S]*cf-pill ">Spam filter</);
});

test('a rule in words', () => {
    assert.equal(describeRule(rule(3, 'mute', 60)), 'After 3 infractions within 24 hours: timeout for 1 hour');
    assert.equal(describeRule({ ...rule(1, 'mute'), time_period_hours: 1 }), 'After 1 infraction within 1 hour: timeout for 1 hour', 'without a length it is the usual hour');
    assert.equal(describeRule(rule(5, 'ban')), 'After 5 infractions within 24 hours: ban');
});
