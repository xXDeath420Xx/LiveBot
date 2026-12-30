import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * Adaptive spam had settings that did nothing, or less than the page said (audit of 29 December 2026, MOD-10, MOD-31): a
 * "deviation multiplier" the detector never read, boosts for new accounts it cut off, a timeframe it did not keep to,
 * and an action level of six channels nobody could see. And every bot worked out a "normal message rate" for everybody
 * once an hour, for nothing. One list of limits serves the detector, both pages and the command now.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000901';
let config = {};
const writes = [];
async function answer(q, params = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM adaptive_spam_config/.test(flat)) return [[{ guild_id: G, enabled: 1, action: 'mute', ...config }]];
    if (/COUNT\(\*\) as count/.test(flat)) return [[{ count: 3 }]];
    if (/^SELECT/i.test(flat)) return [[]];
    writes.push({ q: flat, params });
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = answer;
pool.query = answer;
pool.getConnection = async () => ({ execute: async (q, p) => (/moderation_case_counters/.test(q) ? [{ affectedRows: 1 }] : answer(q, p)), query: async () => [[{ last: 1 }]],
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { SPAM_NUMBERS, SPAM_ACTIONS, spamNumber, saveSpamSettings } = await import('../core/adaptive-spam-settings.js');
const { default: AdaptiveSpamManager } = await import('../core/adaptive-spam-manager.js');
const { default: protection } = await import('../commands/admin/protection.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { stubs } = await import('./fixtures/kit-rollout-a-stubs.js');
const { default: configCache } = await import('../utils/configCache.js');

beforeEach(() => { config = {}; writes.length = 0; configCache.invalidate('adaptive_spam_config', G); });

test('only what was sent is saved, within the limits; what servers saved for the unused setting stays', async () => {
    const saved = await saveSpamSettings(G, { enabled: true, cross_channel_threshold: '99', new_account_multiplier_24h: '5', action: 'explode', deviation_multiplier: 3, near_duplicate_matching: undefined, exempt_channels: undefined });
    assert.deepEqual(saved, { enabled: 1, cross_channel_threshold: 10, new_account_multiplier_24h: 2, action: 'alert' });
    assert.equal(writes.length, 1);
    assert.doesNotMatch(writes[0].q, /deviation_multiplier|near_duplicate|exempt_channels|decisive/);
    assert.deepEqual(writes[0].params, [G, 1, 10, 2, 'alert']);
    assert.deepEqual(await saveSpamSettings(G, { exempt_channels: ['1', '1', '2'], alert_channel_id: '' }), { alert_channel_id: null, exempt_channels: '["1","2"]' });
    assert.equal(spamNumber('decisive_channel_count', undefined), 6);
});

test('the pages and the command offer exactly the limits the detector keeps to', async () => {
    const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spam-page-'));
    let page;
    try {
        fs.writeFileSync(path.join(dir, 'p.ejs'), `<%- include(${JSON.stringify(path.join(root, 'dashboard/views/partials/manage/advanced-protection'))}) %>`);
        page = await engine.renderFile(path.join(dir, 'p.ejs'), { ...stubs()['advanced-protection'], adaptiveSpamConfig: {
            enabled: 1, action: 'alert', cross_channel_threshold: 3, cross_channel_timeframe_minutes: 5, new_account_multiplier_7d: '2.50', new_account_multiplier_24h: '3.00', near_duplicate_matching: 1 } });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const auditBot = fs.readFileSync(path.join(root, 'dashboard/views/audit-bot.ejs'), 'utf8');
    const options = protection.data.toJSON().options.find((o) => o.name === 'spam').options.find((o) => o.name === 'config').options;
    const NAMES = { cross_channel_threshold: 'cross_channel_threshold', decisive_channel_count: 'act_at_channels', cross_channel_timeframe_minutes: 'cross_channel_timeframe', new_account_multiplier_7d: 'new_account_7d', new_account_multiplier_24h: 'new_account_24h' };
    for (const [key, { min, max, def }] of Object.entries(SPAM_NUMBERS)) {
        for (const [where, html] of [['Raid lockdown page', page], ['AuditBot page', auditBot]]) {
            const input = html.match(new RegExp(`<input[^>]*name="${key}"(?:[^>%]|%(?!>)|%>)*?>`))?.[0] || '';
            assert.match(input, new RegExp(`min="${min}"`), `${where}: ${key}`);
            assert.match(input, new RegExp(`max="${max}"`), `${where}: ${key}`);
        }
        const option = options.find((o) => o.name === NAMES[key]);
        assert.deepEqual([option.min_value, option.max_value], [min, max], `command: ${key}`);
        assert.ok(option.description.includes(`default: ${Number(def).toFixed(Number.isInteger(def) && SPAM_NUMBERS[key].whole ? 0 : 1)}`), option.description);
    }
    // Saved above the limit, from before: the page shows what the detector uses, or it could not be saved again.
    assert.match(page, /name="new_account_multiplier_7d" value="1\.5"/);
    assert.match(page, /name="new_account_multiplier_24h" value="2"/);
    assert.match(page, /name="near_duplicate_matching"[^>]*checked/);
    for (const html of [page, auditBot]) assert.doesNotMatch(html, /deviation|baselines|normal message rate|Learns/i);
    assert.ok(!options.some((o) => /deviation/.test(o.name)));
    assert.deepEqual(options.find((o) => o.name === 'action').choices.map((c) => c.value).sort(), [...SPAM_ACTIONS].sort());
});

/** One member posting the same text in one channel after the other; how many posts until something is done. */
async function actsAtChannel(t, settings, { gapMs, ageDays = 400, channels = 8 }) {
    config = settings;
    configCache.invalidate('adaptive_spam_config', G);
    const manager = new AdaptiveSpamManager({ user: { id: '900000000000000002' } });
    manager.stop();
    let acted = null;
    manager.triggerSpamAction = async () => {};
    let now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    try {
        for (let i = 1; i <= channels && !acted; i++) {
            const m = fakePost(G, { content: 'buy my very special offer today', channelId: `30000000000000090${i}`, ageDays });
            if (await manager.analyzeMessage(m)) acted = i;
            manager.cleanupOldData();
            now += gapMs;
        }
    } finally { clock.mock.restore(); }
    return acted;
}

test('the number of channels to act on is the server\'s own, and never below the threshold', async (t) => {
    const quick = { gapMs: 1000 };
    assert.equal(await actsAtChannel(t, {}, quick), 6, 'the default, as before');
    assert.equal(await actsAtChannel(t, { decisive_channel_count: 4 }, quick), 4);
    assert.equal(await actsAtChannel(t, { decisive_channel_count: 4, cross_channel_threshold: 7 }, quick), 7);
    assert.equal(await actsAtChannel(t, {}, { ...quick, ageDays: 0.5 }), 4, 'an account under a day old: earlier, as before');
});

test('only copies within the server\'s timeframe are one spread', async (t) => {
    // Every four minutes, in a server that chose one minute: the count used to go on to six and act.
    assert.equal(await actsAtChannel(t, { cross_channel_timeframe_minutes: 1 }, { gapMs: 4 * 60_000 }), null);
    assert.equal(await actsAtChannel(t, { cross_channel_timeframe_minutes: 1 }, { gapMs: 5_000 }), 6);
    // Thirty minutes means thirty minutes: copies used to be forgotten after five.
    assert.equal(await actsAtChannel(t, { cross_channel_timeframe_minutes: 30 }, { gapMs: 5.9 * 60_000 }), 6);
});

test('no hourly job for everybody in every server', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const manager = new AdaptiveSpamManager({ user: { id: '900000000000000002' } });
    const asked = [];
    pool.execute = async (q) => { asked.push(q); return [[]]; };
    try {
        t.mock.timers.tick(3 * 3_600_000);
        await new Promise((r) => setImmediate(r));
    } finally { pool.execute = answer; manager.stop(); }
    assert.deepEqual(asked, []);
});

test('/protection spam config saves what was chosen, status shows what the detector uses', async () => {
    const replies = [];
    const run = (subcommand, given = {}) => {
        const get = (name) => given[name] ?? null;
        return protection.execute({
            guild: { id: G }, guildId: G, client: {}, member: { permissions: { has: () => true } }, user: { id: '1' },
            options: { getSubcommandGroup: () => 'spam', getSubcommand: () => subcommand, getInteger: get, getNumber: get, getString: get, getChannel: get },
            reply: async (p) => { replies.push(p); }, editReply: async (p) => { replies.push(p); }, deferReply: async () => {},
        });
    };
    await run('config', { act_at_channels: 5, new_account_7d: 1.2, alert_channel: { id: '300000000000000999' } });
    assert.match(writes[0].q, /\(guild_id, decisive_channel_count, new_account_multiplier_7d, alert_channel_id\)/);
    assert.deepEqual(writes[0].params, [G, 5, 1.2, '300000000000000999']);
    await run('config');
    assert.equal(writes.length, 1, 'nothing chosen, nothing saved');
    config = { new_account_multiplier_7d: '2.50', decisive_channel_count: 6, cross_channel_threshold: 3 };
    await run('status');
    const status = JSON.stringify(replies.at(-1).embeds[0].data);
    assert.match(status, /Act at once from","value":"6 channels/);
    assert.match(status, /New accounts \(7 days\)","value":"1\.5x/);
});
