const { test } = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const { Multistreamer } = require('../src/multistream');

const KICK = { id: 1, name: 'Kick', rtmp_url: 'rtmp://k/app', dest_stream_key: 'x' };

/** ffmpeg by hand: children are listed in `spawned`, retries wait in `retries` until run. */
function setup(options = {}) {
  const spawned = []; const states = []; const retries = []; const clock = { t: 0 };
  const ms = new Multistreamer({
    retryLimit: 2, retryBaseMs: 10, now: () => clock.t,
    spawn: (bin, args) => {
      const child = new EventEmitter();
      Object.assign(child, { bin, args, stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill() { this.killed = true; } });
      child.flows = () => child.stdout.emit('data', Buffer.from('frame=1\nout_time_us=33000\nprogress=continue\n'));
      spawned.push(child); return child;
    },
    scheduleRetry: (fn, delay) => retries.push({ fn, delay }),
    onState: (name, patch) => states.push([name, patch.state, patch.lastError]),
    ...options,
  });
  const drop = (error) => { const c = spawned.at(-1); if (error) c.stderr.emit('data', Buffer.from(`${error}\n`)); c.emit('close', 1); };
  const retry = async () => { const r = retries.shift(); await r.fn(); return r.delay; };
  return { ms, spawned, states, retries, clock, drop, retry, last: () => states.at(-1) };
}

test('one process per destination; live only when data has reached it', () => {
  const s = setup();
  s.ms.start('stream1', 'rtmp://127.0.0.1:1936/live/K', [{ name: 'Twitch', rtmp_url: 'rtmp://t/app', dest_stream_key: 'k1' }, KICK]);
  assert.strictEqual(s.spawned.length, 2);
  assert.strictEqual(s.spawned[0].bin, 'ffmpeg');
  assert.ok(s.spawned[0].args.includes('rtmp://t/app/k1'));
  assert.deepStrictEqual(s.states.map((x) => x[1]), ['connecting', 'connecting']);
  s.spawned[0].stdout.emit('data', Buffer.from('out_time_us=N/A\nout_time_us=0\nprogress=continue\n'));
  assert.strictEqual(s.states.length, 2, 'started is not live');
  s.spawned[0].flows(); s.spawned[0].flows();
  assert.deepStrictEqual(s.states.slice(2), [['Twitch', 'live', undefined]], 'said once');
});

test('quick retries, then slow ones for as long as the stream lasts', async () => {
  const s = setup();
  s.ms.start('s', 'rtmp://in/live/K', [KICK]);
  s.drop('Connection refused'); assert.deepStrictEqual(s.last(), ['Kick', 'connecting', 'Connection refused']);
  assert.strictEqual(await s.retry(), 10); s.drop(); assert.strictEqual(await s.retry(), 20); s.drop();
  assert.deepStrictEqual(s.last(), ['Kick', 'failed', 'Connection refused']);
  const slow = [];
  for (let i = 0; i < 5; i++) { slow.push(await s.retry()); s.drop(); }
  assert.deepStrictEqual(slow, [60000, 120000, 240000, 300000, 300000]);
  await s.retry(); s.spawned.at(-1).flows();
  assert.strictEqual(s.last()[1], 'live');
});

test('a destination that was fine for a while gets its quick retries back', async () => {
  const s = setup();
  s.ms.start('s', 'rtmp://in', [KICK]);
  for (let i = 0; i < 8; i++) {
    s.spawned.at(-1).flows(); s.clock.t += 60000; s.drop('Broken pipe');
    assert.strictEqual(s.last()[1], 'connecting', `drop ${i + 1}`);
    assert.strictEqual(await s.retry(), 10);
  }
  s.spawned.at(-1).flows(); s.clock.t += 5000; s.drop(); await s.retry(); s.spawned.at(-1).flows(); s.clock.t += 5000; s.drop(); await s.retry(); s.drop();
  assert.strictEqual(s.last()[1], 'failed', 'a few seconds at a time is not fine');
});

test('a slow retry uses the destination as it is now, and stops when it was removed', async () => {
  let current = { ...KICK, dest_stream_key: 'fixed' };
  const s = setup({ retryLimit: 0, refresh: async () => { if (current === 'down') throw new Error('dashboard down'); return current; } });
  s.ms.start('s', 'rtmp://in', [KICK]);
  s.drop(); await s.retry(); assert.ok(s.spawned.at(-1).args.includes('rtmp://k/app/fixed'));
  current = 'down'; s.drop(); await s.retry(); assert.ok(s.spawned.at(-1).args.includes('rtmp://k/app/fixed'), 'no answer: as before');
  current = null; s.drop(); const n = s.spawned.length; await s.retry();
  assert.strictEqual(s.spawned.length, n); assert.strictEqual(s.last()[1], 'ended');
});

test('stop() kills all child processes and cancels what is due; the end of the input is not a failure', async () => {
  const s = setup();
  s.ms.start('s', 'rtmp://in', [{ name: 'A', rtmp_url: 'rtmp://a' }, { name: 'B', rtmp_url: 'rtmp://b' }]);
  s.spawned[1].emit('close', 1);
  s.ms.stop('s');
  assert.ok(s.spawned[0].killed); await s.retry(); assert.strictEqual(s.spawned.length, 2);
  s.ms.start('t', 'rtmp://in', [KICK]); s.spawned.at(-1).emit('close', 0);
  assert.strictEqual(s.last()[1], 'ended'); assert.strictEqual(s.retries.length, 0);
});
