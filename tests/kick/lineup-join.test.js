// Kick: Defender's !join stays quiet when the stream bot's line-up !join answers in that channel (services/certifried-bot/lineup-join.js,
// used by command-handler.js), so a viewer joining the line-up gets one reply, not two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { joinAutomationOn, createLineupJoinCheck } from '../../services/certifried-bot/lineup-join.js';

const seeded = (over = {}) => ({
    name: 'Games: !join', enabled: true, trigger_type: 'chat',
    trigger_config: { platforms: ['twitch', 'kick', 'youtube'], match: { mode: 'command', text: '!join', caseSensitive: false } },
    conditions: [], actions: [{ type: 'games.command', command: 'join', reply: 'yes' }], ...over,
});

test('joinAutomationOn: the seeded "Games: !join", switched on, on Kick', () => {
    assert.equal(joinAutomationOn([seeded()], 'kick'), true);
    assert.equal(joinAutomationOn([seeded({ enabled: false })], 'kick'), false, 'switched off');
    assert.equal(joinAutomationOn([seeded({ trigger_config: { platforms: ['twitch'], match: { mode: 'command', text: '!join' } } })], 'kick'), false, 'not on Kick');
    assert.equal(joinAutomationOn([seeded({ trigger_config: { platforms: ['kick'], match: { mode: 'command', text: '!queue' } } })], 'kick'), false, 'renamed: !join is not the line-up any more');
    assert.equal(joinAutomationOn([seeded({ actions: [{ type: 'chat.send', text: 'hi' }] })], 'kick'), false, 'some other !join automation');
    assert.equal(joinAutomationOn([seeded({ trigger_config: { match: { mode: 'command', text: ' !JOIN ' } } })], 'kick'), true, 'no platform list means every platform');
    assert.equal(joinAutomationOn(null, 'kick'), false);
});

test('createLineupJoinCheck: the channel\'s profile and its enabled chat automations, cached 30 s per channel; errors mean no', async () => {
    let t = 1_000_000; let reads = 0; let autos = [seeded()];
    const sb = {
        store: {
            async profilesForChannel(platform, id) { reads++; return platform === 'kick' && id === '800000001' ? [{ profileId: 7, storeChat: false, login: 'maple' }] : []; },
            async enabledAutomationsFor(pid, type) { assert.equal(pid, 7); assert.equal(type, 'chat'); return autos; },
        },
    };
    const check = createLineupJoinCheck({ streamBot: async () => sb, now: () => t });
    assert.equal(await check('kick', '800000001'), true);
    assert.equal(await check('kick', '123'), false, 'no stream bot profile for that channel');
    autos = [];
    t += 10_000;
    assert.equal(await check('kick', '800000001'), true, 'cached');
    assert.equal(reads, 2);
    t += 30_000;
    assert.equal(await check('kick', '800000001'), false, 'switched off: seen after the cache');
    const broken = createLineupJoinCheck({ streamBot: async () => { throw new Error('not started'); } });
    assert.equal(await broken('kick', '800000001'), false);
});

test('command-handler: on Kick, Defender\'s !join is skipped when the line-up !join answers (before the Defender handler runs)', () => {
    const src = fs.readFileSync(new URL('../../services/certifried-bot/command-handler.js', import.meta.url), 'utf8');
    const skip = src.indexOf("if (defCmd && commandName === 'join' && prefix === '!' && await lineupJoinOn(platform, channelId)) return;");
    assert.ok(skip > 0, 'the skip is there, only for the literal !join (the automation matches "!join")');
    assert.ok(skip < src.indexOf('await defCmd.handler(defCtx)'), 'and comes before the Defender handler');
    assert.match(src, /import \{ lineupJoinOn \} from '\.\/lineup-join\.js';/);
});
