import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplyLimits, createGuardBudget } from '../core/stream-bot/ai-chat/limits.js';
import { aiOf } from '../core/stream-bot/ai-chat/settings.js';

/* Wave E reply rate limits (core/stream-bot/ai-chat/limits.js). In memory, a fake clock. */
const cfg = (over = {}) => ({ ...aiOf({}).reply, userCooldownSec: 60, globalCooldownSec: 10, perHour: 3, ...over, youtube: { gapSec: 180, perHour: 2, ...(over.youtube || {}) } });

test('per viewer, per channel and per hour; moderators skip only the per-viewer wait', () => {
    let t = 0;
    const L = createReplyLimits({ now: () => t });
    const c = cfg();
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:a', cfg: c }).ok, true);
    L.take(1, { platform: 'twitch', viewer: 'twitch:a' })();
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:b', cfg: c }).reason, 'cooldown', 'the channel waits 10 s');
    t += 11_000;
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:a', cfg: c }).reason, 'viewer_cooldown', 'the same viewer waits a minute');
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:a', mod: true, cfg: c }).ok, true, 'a moderator does not');
    assert.equal(L.check(2, { platform: 'twitch', viewer: 'twitch:a', cfg: c }).ok, true, 'other channels are separate');
    L.take(1, { platform: 'twitch', viewer: 'twitch:b' })();
    t += 11_000;
    L.take(1, { platform: 'twitch', viewer: 'twitch:c' })();
    t += 11_000;
    const capped = L.check(1, { platform: 'twitch', viewer: 'twitch:d', cfg: c });
    assert.equal(capped.reason, 'hourly_cap');
    assert.ok(capped.waitSec > 3500 && capped.waitSec <= 3600);
    t += 3_600_000;
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:d', cfg: c }).ok, true, 'the hour rolls');
    assert.equal(L.counts(1).lastHour, 0);
});

test('one question at a time per channel, and at most four on the server', () => {
    const L = createReplyLimits({ now: () => 0, processMax: 4 });
    const c = cfg({ globalCooldownSec: 0, userCooldownSec: 0, perHour: 100 });
    const release = L.take(1, { platform: 'twitch', viewer: 'twitch:a' });
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:b', cfg: c }).reason, 'busy');
    release(); release();
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:b', cfg: c }).ok, true, 'a double release counts once');
    const held = [2, 3, 4, 5].map((pid) => L.take(pid, { platform: 'twitch' }));
    assert.equal(L.check(6, { platform: 'twitch', cfg: c }).reason, 'server_busy');
    held.forEach((r) => r());
    assert.equal(L.check(6, { platform: 'twitch', cfg: c }).ok, true);
});

test('YouTube is stricter: its own gap and hourly cap on top of the channel\'s', () => {
    let t = 0;
    const L = createReplyLimits({ now: () => t });
    const c = cfg({ perHour: 50 });
    L.take(1, { platform: 'youtube', viewer: 'youtube:a' })();
    t += 11_000;
    assert.equal(L.check(1, { platform: 'twitch', viewer: 'twitch:b', cfg: c }).ok, true, 'Twitch is not held by the YouTube gap');
    const yt = L.check(1, { platform: 'youtube', viewer: 'youtube:b', cfg: c });
    assert.equal(yt.reason, 'youtube_gap');
    assert.equal(yt.waitSec, 169);
    t += 180_000;
    L.take(1, { platform: 'youtube', viewer: 'youtube:b' })();
    t += 181_000;
    assert.equal(L.check(1, { platform: 'youtube', viewer: 'youtube:c', cfg: c }).reason, 'youtube_hourly_cap', 'two an hour');
    assert.equal(L.check(1, { platform: 'youtube', viewer: 'youtube:c', mod: true, cfg: c }).reason, 'youtube_hourly_cap', 'moderators too');
});

test('the guard\'s model budget per channel per minute', () => {
    let t = 0;
    const B = createGuardBudget({ now: () => t });
    for (let i = 0; i < 5; i++) assert.equal(B.take(1, 5), true);
    assert.equal(B.take(1, 5), false);
    assert.equal(B.take(2, 5), true);
    t += 60_001;
    assert.equal(B.take(1, 5), true);
});
