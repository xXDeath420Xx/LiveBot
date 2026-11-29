import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDefaultHandlers, DEFAULT_COMMANDS, DEFAULT_KEYS, EIGHT_BALL_ANSWERS, lovePercent } from '../core/stream-bot/channel-basics/defaults.js';
import { builtinOn } from '../services/certifried-bot/command-registry.js';
import { FUN_DEFAULTS } from '../migrations/510_wave_g_economy.js';

/*
 * Wave G fun defaults pack (gap #63): !8ball, !lovemeter, !vanish, !winner and !emotes as channel bot built-ins in the same system
 * as Wave A's ready-made commands, switched OFF in every channel until turned on. Fakes only: nothing is sent to a chat and
 * nobody is timed out.
 */
function harness(deps = {}) {
    const sent = [];
    const h = makeDefaultHandlers({
        streamInfo: async () => null, profileFor: async () => 7, now: () => Date.parse('2026-11-23T12:00:00Z'), rng: () => 0, ...deps,
    });
    const ctx = (o = {}) => ({ platform: 'twitch', channelId: '900', channelName: 'maplehollow_tv', userId: '55', username: 'wren', args: [], reply: (t) => sent.push(t), channel: { id: 31, command_prefix: '!' }, commandConfig: null, ...o });
    return { h, sent, ctx };
}

test('the pack: five built-ins, off until switched on, with rows in migration 510', () => {
    for (const k of ['8ball', 'lovemeter', 'vanish', 'winner', 'emotes']) {
        assert.ok(DEFAULT_KEYS.has(k), k);
        assert.equal(builtinOn(k, null), false, `${k} is off in a channel with no row`);
        assert.equal(builtinOn(k, { enabled: true }), true);
    }
    assert.deepEqual(FUN_DEFAULTS.map((r) => r[0]).sort(), ['8ball', 'emotes', 'lovemeter', 'vanish', 'winner']);
    assert.equal(DEFAULT_COMMANDS.find((c) => c.key === 'winner').modOnly, true, '!winner is for moderators');
    assert.equal(EIGHT_BALL_ANSWERS.length, 15);
});

test('!8ball: needs a question; answers from its list, or the channel\'s own answers separated by |', async () => {
    const { h, sent, ctx } = harness();
    await h['8ball'](ctx());
    assert.match(sent.pop(), /Ask it a yes or no question/);
    await h['8ball'](ctx({ args: ['Will', 'it', 'rain?'] }));
    assert.equal(sent.pop(), `wren, the 8-ball says: ${EIGHT_BALL_ANSWERS[0]}`);
    await h['8ball'](ctx({ args: ['Pizza?'], commandConfig: { response: 'Absolutely | Never' } }));
    assert.equal(sent.pop(), 'wren, the 8-ball says: Absolutely');
});

test('!lovemeter: the same pair gets the same answer all day, whichever way round', async () => {
    const { h, sent, ctx } = harness();
    assert.equal(lovePercent('a', 'b', '2026-11-23'), lovePercent('B', 'A', '2026-11-23'));
    assert.ok(lovePercent('a', 'b', '2026-11-23') >= 0 && lovePercent('a', 'b', '2026-11-23') <= 100);
    await h.lovemeter(ctx({ args: ['@moss'] }));
    assert.equal(sent.pop(), `wren and moss: ${lovePercent('wren', 'moss', '2026-11-23')}% love.`);
    await h.lovemeter(ctx());
    assert.match(sent.pop(), /^wren and maplehollow_tv: \d+% love\.$/);
});

test('!vanish: a 1-second timeout of the viewer who asked (Twitch only); moderators are told why not; failures say what to reconnect', async () => {
    const calls = [];
    const { h, sent, ctx } = harness({ timeoutUser: async (o) => { calls.push(o); return { ok: true }; } });
    await h.vanish(ctx());
    assert.deepEqual(calls, [{ platform: 'twitch', channelId: '900', profileId: 7, userId: '55', seconds: 1, reason: 'Asked to vanish (!vanish)' }]);
    assert.equal(sent.pop(), 'wren vanished in a puff of smoke.');
    await h.vanish(ctx({ isMod: true }));
    assert.match(sent.pop(), /does not let bots time out moderators/);
    await h.vanish(ctx({ platform: 'kick' }));
    assert.match(sent.pop(), /only works on Twitch/);
    assert.equal(calls.length, 1);
    const bad = harness({ timeoutUser: async () => { throw Object.assign(new Error('x'), { code: 'missing_scope' }); } });
    await bad.h.vanish(bad.ctx());
    assert.match(bad.sent.pop(), /reconnect Twitch on CertiFried/);
});

test('!winner: a random recent chatter, never the streamer or the moderator asking; none says so', async () => {
    const { h, sent, ctx } = harness({ recentChatters: async (ch, min) => { assert.equal(ch, 31); assert.equal(min, 15); return [{ id: '900', name: 'maplehollow_tv' }, { id: '55', name: 'wren' }, { id: '7', name: 'moss' }]; } });
    await h.winner(ctx());
    assert.equal(sent.pop(), 'And the winner is… @moss!');
    const empty = harness({ recentChatters: async () => [] });
    await empty.h.winner(empty.ctx());
    assert.match(empty.sent.pop(), /Nobody else has chatted/);
});

test('!emotes: the channel\'s own Twitch emotes, kept under the chat length; Kick says it cannot', async () => {
    const many = Array.from({ length: 80 }, (_, i) => `maple${'Hype'.repeat(2)}${i}`);
    const { h, sent, ctx } = harness({ channelEmotes: async () => many });
    await h.emotes(ctx());
    const line = sent.pop();
    assert.match(line, /^maplehollow_tv's emotes: maple/);
    assert.ok(line.length <= 500 && line.endsWith('…'));
    const none = harness({ channelEmotes: async () => [] });
    await none.h.emotes(none.ctx());
    assert.match(none.sent.pop(), /has no channel emotes yet/);
    await h.emotes(ctx({ platform: 'kick' }));
    assert.match(sent.pop(), /only works on Twitch/);
});

test('the live wiring: Helix chat emotes with the app token, the shared timeout, the giveaway chatter list; never user:read:follows', () => {
    const src = fs.readFileSync(new URL('../services/certifried-bot/commands/defaults.js', import.meta.url), 'utf8');
    assert.match(src, /helix\/chat\/emotes/);
    assert.match(src, /control\.twitch\.ban/);
    assert.match(src, /giveaways\.recentChatters/);
    assert.ok(!src.includes('user:read:follows'));
});
