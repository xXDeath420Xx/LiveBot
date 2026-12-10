/*
 * !redeems: the ready-made chat command for per-viewer channel point counts (Twitch only, off until a channel switches it on).
 * DB-free: the command handler runs on fakes; builtinOn() is the real one from the channel bot's command registry.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDefaultHandlers, DEFAULT_COMMANDS, DEFAULT_KEYS, TWITCH_ONLY_DEFAULTS, REPLY_VARS } from '../core/stream-bot/channel-basics/defaults.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const REWARDS = [
    { reward_id: 'a', title: 'Hydrate', kind: 'custom', total: 40 },
    { reward_id: 'b', title: 'Song Request', kind: 'custom', total: 30 },
    { reward_id: 'c', title: 'Song of the Day', kind: 'custom', total: 5 },
];

function harness({ rewards = REWARDS, counts = { a: 12 }, mine = [{ reward_id: 'a', title: 'Hydrate', count: 12 }, { reward_id: 'b', title: 'Song Request', count: 3 }, { reward_id: 'c', title: 'Song of the Day', count: 1 }, { reward_id: 'd', title: 'Fourth', count: 1 }], fail = null } = {}) {
    const sent = [];
    const seen = [];
    const deps = {
        now: () => Date.now(),
        redemptionRewards: async (ch, o) => { seen.push(['rewards', ch, o]); if (fail === 'rewards') throw new Error('db down'); return rewards; },
        viewerRedemptions: async (ch, who, o) => {
            seen.push(['viewer', ch, who, o]);
            if (fail === 'viewer') throw new Error('db down');
            if (o?.rewardId) return counts[o.rewardId] ? [{ reward_id: o.rewardId, title: 'x', count: counts[o.rewardId] }] : [];
            return mine.slice(0, o?.limit ?? 5);
        },
    };
    const h = makeDefaultHandlers(deps);
    const ctx = (over = {}) => ({ platform: 'twitch', channelId: '900000001', channelName: 'maplehollow_tv', channel: { id: 31, channel_name: 'maplehollow_tv' },
        userId: '100', username: 'Juniper', args: [], isBroadcaster: false, isMod: false, reply: (t) => sent.push(t), commandConfig: {}, ...over });
    return { h, sent, seen, ctx };
}

test('!redeems is off until switched on; the Kick starter set skips it', async () => {
    const { builtinOn } = await import('../services/certifried-bot/command-registry.js');
    assert.equal(builtinOn('redeems', null), false);
    assert.equal(builtinOn('redeems', undefined), false);
    assert.equal(builtinOn('redeems', { enabled: false }), false);
    assert.equal(builtinOn('redeems', { enabled: true }), true);
    assert.ok(DEFAULT_KEYS.has('redeems'));
    assert.ok(TWITCH_ONLY_DEFAULTS.has('redeems'));
    assert.match(read('dashboard/routes/studio-web-basics.js'), /TWITCH_ONLY_DEFAULTS\.has\(d\.key\)/);
});

test('a channel with no per-channel config does not answer !redeems (real command lookup path)', async () => {
    const { builtinOn } = await import('../services/certifried-bot/command-registry.js');
    // The registry asks builtinOn(key, override) with override = the channel's own row, or undefined when it has none.
    const channelOverrides = new Map();               // no tokes_channel_commands rows at all
    assert.equal(builtinOn('redeems', channelOverrides.get('redeems')), false);
    channelOverrides.set('redeems', { enabled: false });
    assert.equal(builtinOn('redeems', channelOverrides.get('redeems')), false);
    channelOverrides.set('redeems', { enabled: true });
    assert.equal(builtinOn('redeems', channelOverrides.get('redeems')), true);
    // the global row is inserted enabled (like 503's rows): the per-channel switch is what keeps it quiet
    assert.match(read('migrations/529_redemption_redeemer_id.js'), /VALUES \(\?, 1, \?, NULL, \?, \?, \?, 0, 0\)/);
    // and the handler is wired where the registry reads handlers from
    assert.match(read('services/certifried-bot/command-registry.js'), /\.\.\.defaultHandlers/);
    assert.equal(typeof (await import('../services/certifried-bot/commands/defaults.js')).defaultHandlers.redeems, 'function');
});

test('the command row, its variables and the 529 chat row agree', () => {
    const d = DEFAULT_COMMANDS.find((c) => c.key === 'redeems');
    assert.deepEqual([d.aliases, d.category, d.cooldown, d.modOnly], [[], 'utility', 10, false]);
    for (const v of ['reward', 'count', 'times', 'list', 'args']) assert.ok(REPLY_VARS.includes(v), v);
});

test('!redeems hydrate: own count, case-insensitive, by user id', async () => {
    const { h, sent, seen, ctx } = harness();
    await h.redeems(ctx({ args: ['HYDRATE'] }));
    assert.equal(sent.pop(), 'Juniper has redeemed Hydrate 12 times in the last year.');
    const v = seen.find((s) => s[0] === 'viewer');
    assert.equal(v[1], '900000001');
    assert.deepEqual(v[2], { userId: '100', login: 'juniper' });
    assert.equal(v[3].rewardId, 'a');
    assert.equal(v[3].days, 365);
});

test('once / zero / top list / nothing / ambiguous / no match / Kick / no data / read failure', async () => {
    const one = harness({ counts: { a: 1 } });
    await one.h.redeems(one.ctx({ args: ['hydrate'] }));
    assert.equal(one.sent.pop(), 'Juniper has redeemed Hydrate once in the last year.');

    const zero = harness({ counts: {} });
    await zero.h.redeems(zero.ctx({ args: ['hydrate'] }));
    assert.equal(zero.sent.pop(), 'Juniper has not redeemed Hydrate in the last year.');

    const top = harness();
    await top.h.redeems(top.ctx());
    assert.equal(top.sent.pop(), "Juniper's top rewards this year: Hydrate (12), Song Request (3), Song of the Day (1)");

    const none = harness({ mine: [] });
    await none.h.redeems(none.ctx());
    assert.equal(none.sent.pop(), 'Juniper has not redeemed any channel point rewards here in the last year.');

    const amb = harness();
    await amb.h.redeems(amb.ctx({ args: ['song'] }));
    assert.equal(amb.sent.pop(), 'Which reward? Song Request · Song of the Day');

    const nm = harness();
    await nm.h.redeems(nm.ctx({ args: ['x'.repeat(100)] }));
    assert.equal(nm.sent.pop(), `There is no reward called "${'x'.repeat(60)}" here.`);

    const kick = harness();
    await kick.h.redeems(kick.ctx({ platform: 'kick' }));
    assert.equal(kick.sent.pop(), 'Channel points are a Twitch feature, so !redeems only works on Twitch.');
    assert.equal(kick.seen.length, 0, 'Kick never reads the database');

    const nod = harness({ rewards: [] });
    await nod.h.redeems(nod.ctx());
    assert.equal(nod.sent.pop(), 'CertiFried has no channel point redemptions recorded for maplehollow_tv yet.');

    for (const fail of ['rewards', 'viewer']) {
        const f = harness({ fail });
        await f.h.redeems(f.ctx({ args: ['hydrate'] }));
        assert.equal(f.sent.pop(), 'CertiFried could not read the redemptions just now. Try again in a minute.', fail);
    }
});

test('the viewer is the user id; a display name that is not a login never becomes the login fallback', async () => {
    const a = harness();
    await a.h.redeems(a.ctx({ args: ['hydrate'], username: 'Juni per', userId: '100' }));
    assert.deepEqual(a.seen.find((s) => s[0] === 'viewer')[2], { userId: '100', login: null });
    const b = harness();
    await b.h.redeems(b.ctx({ args: ['hydrate'], username: 'Jüniper', userId: undefined }));
    assert.deepEqual(b.seen.find((s) => s[0] === 'viewer')[2], { userId: null, login: null });
    const c = harness();
    await c.h.redeems(c.ctx({ args: ['hydrate'], username: 'Wren_7', userId: undefined }));
    assert.deepEqual(c.seen.find((s) => s[0] === 'viewer')[2], { userId: null, login: 'wren_7' });
});

test("a channel's own reply text replaces the main reply only", async () => {
    const own = { response: '{{username}} redeemed {{reward}} {{count}} ({{times}})' };
    const { h, sent, ctx } = harness({ counts: { a: 12 } });
    await h.redeems(ctx({ args: ['hydrate'], commandConfig: own }));
    assert.equal(sent.pop(), 'Juniper redeemed Hydrate 12 (12 times)');
    const z = harness({ counts: {} });
    await z.h.redeems(z.ctx({ args: ['hydrate'], commandConfig: own }));
    assert.equal(z.sent.pop(), 'Juniper has not redeemed Hydrate in the last year.');
    const t = harness();
    await t.h.redeems(t.ctx({ commandConfig: own }));
    assert.match(t.sent.pop(), /^Juniper's top rewards this year: /);
});
