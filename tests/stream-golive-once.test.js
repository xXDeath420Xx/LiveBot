/*
 * A go-live is handled once per streamer, not once per bot (2026-11-27).
 *
 * On 26 Nov the owner went live in servers owned by 26 bots. checkStreamerNow ran a whole checkStreamers
 * pass per bot, each holding a pooled connection for its full run (up to the 90 s per-streamer guard),
 * reading the whole subscriptions table and fetching the same Helix details. The 30-connection pool ran dry
 * ("Queue limit reached") on every go-live and go-offline from 24 to 26 Nov.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { subscriptionsByOwner } from '../core/feeds/fanout.js';

const def = { isDefaultBot: true, botId: null, name: 'main' };
const kuma = { isDefaultBot: false, botId: '111', name: 'kuma' };
const vinny = { isDefaultBot: false, botId: '222', name: 'vinny' };
const sub = (guild_id, n = 1) => ({ guild_id, subscription_id: `${guild_id}#${n}` });
const names = (byOwner) => new Map([...byOwner].map(([c, subs]) => [c.name, subs.map(s => s.subscription_id)]));

test('each server goes to the bot that owns it, the same split as the per-bot SQL filter', () => {
    const mapping = new Map([['g-kuma', '111'], ['g-vinny', '222']]);
    const subs = [sub('g-main'), sub('g-kuma'), sub('g-vinny'), sub('g-kuma', 2), sub('g-other')];
    const { byOwner, unowned } = subscriptionsByOwner([def, kuma, vinny], subs, mapping);
    assert.deepEqual(names(byOwner), new Map([
        ['main', ['g-main#1', 'g-other#1']],
        ['kuma', ['g-kuma#1', 'g-kuma#2']],
        ['vinny', ['g-vinny#1']],
    ]));
    assert.deepEqual(unowned, []);
});

test('a server mapped to a bot that is not loaded is not posted by the default bot', () => {
    // The default bot's pass excludes every mapped server, so this matches the old behaviour.
    const { byOwner, unowned } = subscriptionsByOwner([def, kuma], [sub('g-gone'), sub('g-main')], new Map([['g-gone', '999']]));
    assert.deepEqual(names(byOwner), new Map([['main', ['g-main#1']]]));
    assert.deepEqual(unowned.map(s => s.subscription_id), ['g-gone#1']);
});

test('guild ids are compared as strings (BIGINT rows, string mapping)', () => {
    const { byOwner } = subscriptionsByOwner([def, kuma], [{ guild_id: 123456789012345678n.toString(), subscription_id: 'a' }],
        new Map([['123456789012345678', '111']]));
    assert.deepEqual(names(byOwner), new Map([['kuma', ['a']]]));
});

test('no subscriptions or no clients: nothing to post', () => {
    assert.equal(subscriptionsByOwner([def], [], new Map()).byOwner.size, 0);
    const none = subscriptionsByOwner([], [sub('g-main')], new Map());
    assert.equal(none.byOwner.size, 0);
    assert.equal(none.unowned.length, 1);
});

// ---- wiring: the stream manager is not imported (it opens the real pool), so check its source.
const src = fs.readFileSync(new URL('../core/stream-manager.js', import.meta.url), 'utf8');
const body = (name) => {
    const start = src.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `${name} not found`);
    const next = src.indexOf('\nasync function ', start + 1);
    const nextPlain = src.indexOf('\nfunction ', start + 1);
    const ends = [next, nextPlain, src.indexOf('\nexport {', start)].filter(i => i > start);
    return src.slice(start, Math.min(...ends));
};

test('the go-live push reads, checks and records once, then splits by owner', () => {
    const now = body('checkStreamerNow');
    assert.doesNotMatch(now, /checkStreamers\(/, 'no per-bot checkStreamers pass');
    assert.match(now, /loadStreamContext\(null, \{ onlyStreamerIds: new Set\(\[id\]\) \}\)/);
    assert.equal(now.match(/resolveLiveState\(/g)?.length, 1, 'one live check per streamer');
    assert.match(now, /subscriptionsByOwner\(allClients, subs, mapping\)/);
    assert.match(now, /processUniqueStreamer\(client, streamerInfo, ownSubs, guildsMap, teamsMap, roleOperationsByGuild, false, forceLive, live\)/);
    assert.match(now, /applyRoleOperations\(roleOperationsByGuild\)/);
});

test('no connection is held across a streamer check', () => {
    const load = body('loadStreamContext');
    assert.match(load, /finally \{\s*if \(connection\) connection\.release\(\);/);
    assert.doesNotMatch(load, /processUniqueStreamer|resolveLiveState/);
    assert.doesNotMatch(body('checkStreamers'), /getConnection/);
    assert.doesNotMatch(body('checkStreamerNow'), /getConnection/);
});

test('a targeted read filters to the streamer in SQL, and paused subscriptions stay excluded', () => {
    const load = body('loadStreamContext');
    assert.match(load, /where\.push\('s\.streamer_id IN \(\?\)'\)/);
    assert.match(load, /where\.push\('sub\.paused = 0'\)/);
    assert.match(load, /WHERE \$\{where\.join\(' AND '\)\}/);
    assert.match(load, /dropBlockedSubscriptions\(subscriptions\)/);
    assert.match(load, /attachGoLiveFilters\(connection, subscriptions\)/);
});

test('processUniqueStreamer uses a shared live state when given one', () => {
    const pu = body('processUniqueStreamer');
    assert.match(pu, /sharedLive \|\| await resolveLiveState\(streamer, eventsubLive\)/);
    assert.doesNotMatch(pu, /platformCache\.get\(/, 'the live lookup lives in resolveLiveState');
    assert.doesNotMatch(pu, /recordObservation\(/, 'the history write lives in resolveLiveState');
});
