import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../core/schedule.js';
import { dropPass } from '../jobs/vc-sound-scheduler.js';

/* Timed sound drops: every server gets its sound in the minute it chose, also when another server's channel is slow to join. */
test('the drops of a minute start side by side, for the minute the check is for, and the next minute does not wait for them', async () => {
    const started = [];
    const slow = new Promise(() => {});   // a channel the bot does not get into: the player tries for a minute
    const manager = {
        getEnabledGuilds: async () => [
            { guild_id: 'slow', mode: 'scheduled', schedule_times: ['16:20'] }, { guild_id: 'broken', mode: 'scheduled', schedule_times: ['16:20'] },
            { guild_id: 'after', mode: 'both', schedule_times: ['16:20', '20:00'] }, { guild_id: 'later', mode: 'scheduled', schedule_times: ['16:21'] }],
        canDrop: () => false,
        executeDrop: async (id) => { started.push(id); if (id === 'slow') await slow; if (id === 'broken') throw new Error('no voice'); },
    };
    // Through the scheduler, which leaves a minute out while the pass before it still runs.
    let now = new Date(2026, 11, 29, 16, 19, 50).getTime(), timer;   // the server's own time, as the times on the page
    const log = { info() {}, warn() {}, error(text) { assert.fail(text); } };
    const cron = createScheduler({ now: () => now, log, ready: () => true, defer: (fn) => { void fn(); }, memory: new Map(), clearTimer() {}, setTimer: (fn, ms) => { timer = { fn, at: now + ms }; return timer; } });
    cron.schedule('* * * * *', (minute) => dropPass(manager, minute), { name: 'voice-sounds' });
    const until = async (hour, minute) => {
        for (const end = new Date(2026, 11, 29, hour, minute, 30).getTime(); timer.at <= end;) {
            now = timer.at;
            timer.fn();
            await new Promise((r) => { setImmediate(r); });
        }
    };
    await until(16, 20);
    assert.deepEqual(started, ['slow', 'broken', 'after']);
    await until(16, 21);
    assert.deepEqual(started, ['slow', 'broken', 'after', 'later']);
});
