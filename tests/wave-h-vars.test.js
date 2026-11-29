import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { evalMath, randomIn, pickOne, spanText, gamesText, charityText, createVars2, registerVars2, RECONNECT_NOTE, SB_VARS } from '../services/certifried-bot/vars2.js';
import { renderCommandReply } from '../services/certifried-bot/command-reply.js';

/* Wave H, gap #46: variable pack 2, with fake lookups (no Twitch, no database, no network). */
const NOW = Date.parse('2026-11-23T20:00:00Z');

test('math: arithmetic only, nothing else is evaluated', () => {
    assert.equal(evalMath('2*(3+4)'), 14);
    assert.equal(evalMath('10 / 4'), 2.5);
    assert.equal(evalMath('2^3^2'), 512);
    assert.equal(evalMath('-3 + 5 % 3'), -1);
    for (const bad of ['', '1/0', '2*', 'process.exit()', '1;2', 'a+1', '(1', '9'.repeat(120), '1e999']) assert.equal(evalMath(bad), null, bad);
});

test('random, pick, spans, games, charity', () => {
    assert.equal(randomIn('1-1', () => 0.99), 1);
    assert.equal(randomIn('10-1', () => 0), 1);
    assert.equal(randomIn('x'), null);
    assert.equal(pickOne('a| b |c', () => 0.5), 'b');
    assert.equal(spanText(400 * 86_400_000), '1 year, 1 month');
    assert.equal(spanText(26 * 3600_000), '1 day, 2 hours');
    assert.equal(spanText(30_000), '1 minute');
    const start = '2026-11-23T18:00:00Z';
    assert.equal(gamesText([{ at: '2026-11-23T18:05:00Z', game: 'Just Chatting' }, { at: '2026-11-23T18:40:00Z', game: 'Just Chatting' }, { at: '2026-11-23T19:00:00Z', game: 'Elden Ring' }], start, NOW),
        'Just Chatting 1h 00m, Elden Ring 1h 00m');
    assert.equal(gamesText([], start, NOW), '');
    assert.equal(charityText({ charity_name: 'Trees', current_amount: { value: 12345, decimal_places: 2, currency: 'USD' }, target_amount: { value: 50000, decimal_places: 2, currency: 'USD' } }), '123.45 USD of 500.00 USD for Trees (24%)');
    assert.equal(charityText(null), 'no charity campaign right now');
});

test('a reply with the new tokens: looked up only when used, then the classic variables, then math', async () => {
    const calls = [];
    const vars = createVars2({
        profileFor: async () => 7,
        recentChatters: async (row, minutes) => { calls.push(['chatters', minutes]); return [{ name: 'ann' }, { name: 'maple' }, { name: 'bo' }]; },
        followedAt: async () => '2024-02-01T10:00:00Z',
        twitchUser: async () => ({ created_at: '2019-05-06T00:00:00Z' }),
        streamInfo: async () => ({ live: false }),
        lastStreamEnd: async () => '2026-11-21T20:00:00Z',
        commandReply: async (row, name, ctx) => (name === 'socials' ? renderCommandReply('Follow {{username}} on {{pick:X|Bluesky}} {{command:socials}}', ctx, { vars }) : ''),
        charity: async () => { throw Object.assign(new Error('scope'), { code: 'missing_scope' }); },
        youtubeLatest: async () => ({ title: 'New video', url: 'https://youtu.be/abc123' }),
    }, { now: () => NOW, rng: () => 0 });
    const ctx = { platform: 'twitch', channelId: '900', channel: { id: 4, channel_name: 'maple' }, channelName: 'maple', userId: '77', username: 'ann', args: ['x'], profile: {}, channelStats: {} };
    const out = await renderCommandReply('{{username}}: {{math:6*7}} | {{chatter}} of {{chatters}} | followed {{followed_on}}, made {{created_on}} | down {{downtime}} | {{command:socials}} | {{charity}} | {{youtube_latest}} | {{random:5-5}} {{unknown}}', ctx, { vars });
    assert.equal(out, 'ann: 42 | ann of 3 | followed 2024-02-01, made 2019-05-06 | down 2 days | Follow ann on X  | ' + RECONNECT_NOTE + ' | New video https://youtu.be/abc123 | 5 {{unknown}}');
    assert.ok(calls.length === 2, 'only the used lookups ran');
    // {{command:…}} goes one level deep only.
    assert.ok(!out.includes('{{command'));
    // Kick has no follow dates.
    const k = await vars.fillAsync('{{followed_on}}', { ...ctx, platform: 'kick' });
    assert.equal(k, 'Kick does not share follow dates');
    // A value can never inject a new token.
    const evil = createVars2({ recentChatters: async () => [{ name: '{{math:1+1}}' }] }, { rng: () => 0 });
    assert.equal(evil.fillPure(await evil.fillAsync('{{chatter}}', { channelRowId: 1 })), 'math:1+1');
});

test('automations get the plain names through render.js registration', async () => {
    let reg = null;
    const renderMod = { registerTemplateVars: (o) => { reg = o; return true; } };
    registerVars2(renderMod, { value: async (key) => `v:${key}` });
    assert.deepEqual(reg.names, SB_VARS.map((v) => v[0]));
    const vals = await reg.values({ ev: { platform: 'twitch', channelId: '9', user: { id: '1', name: 'a' } }, profileId: 7, template: 'Last stream ended {stream.downtime} ago' });
    assert.equal(vals['stream.downtime'], 'v:downtime');
    assert.equal(vals['lastfm.track'], '', 'unused names are not looked up');
});
