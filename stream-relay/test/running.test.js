const { test } = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const { checkRunning } = require('../src/running');
const { Multistreamer } = require('../src/multistream');
const { keyHash } = require('../src/keys');

/* A new stream key, or a destination that is switched off, counts for a stream that is running: it used to go on until OBS stopped. */

const quiet = { log() {}, error() {} };

/** One stream with two destinations. `page` is what the database says; ffmpeg is played by hand. */
function setup() {
  const page = { keys: { 7: { enabled: 1, stream_key: 'enc1:x', stream_key_hash: keyHash('old-key') } }, on: [1, 2], down: false };
  const db = { query: async (sql, [id]) => {
    if (page.down) throw new Error('no database');
    if (sql.includes('FROM stream_keys')) return page.keys[id] ? [page.keys[id]] : [];
    return page.on.map((d) => ({ id: d }));
  } };
  const spawned = [], states = [], retries = [], ended = [];
  const ms = new Multistreamer({
    retryLimit: 1, retryBaseMs: 1,
    spawn: (bin, args) => {
      const child = new EventEmitter();
      Object.assign(child, { to: args.at(-1), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill() { this.killed = true; } });
      spawned.push(child);
      return child;
    },
    refresh: async (dest) => ({ ...dest, dest_stream_key: 'fresh' }),
    scheduleRetry: (fn) => retries.push(fn), onState: (name, { state }) => states.push(`${name} ${state}`),
  });
  ms.start('s1', 'rtmp://in/live/k', [{ id: 1, name: 'Twitch', rtmp_url: 'rtmp://t/app', dest_stream_key: 'a' }, { id: 2, name: 'Kick', rtmp_url: 'rtmp://k/app', dest_stream_key: 'b' }]);
  const sessions = new Map([['s1', { keyId: 7, streamKey: 'old-key' }]]), streamers = new Map([['s1', ms]]);
  const look = () => checkRunning({ db, sessions, streamers, end: (id) => { ended.push(id); sessions.delete(id); ms.stop(id); }, log: quiet });
  const running = () => spawned.filter((c) => !c.killed && !c.gone).map((c) => c.to);
  return { page, look, ended, spawned, states, retries, running, ms };
}

test('nothing changed: the stream goes on', async () => {
  const s = setup();
  await s.look(); await s.look();
  assert.deepStrictEqual([s.ended, s.running().length, s.states.length], [[], 2, 2]);
});

for (const [what, change] of [
  ['renewed', (page) => { page.keys[7].stream_key_hash = keyHash('new-key'); }], ['switched off', (page) => { page.keys[7].enabled = 0; }], ['deleted', (page) => { page.keys = {}; }],
]) test(`the key was ${what}: the stream that uses it ends`, async () => {
  const s = setup();
  change(s.page);
  await s.look();
  assert.deepStrictEqual([s.ended, s.running()], [['s1'], []]);
});

test('a database that does not answer ends nothing', async () => {
  const s = setup();
  s.page.down = true;
  await s.look();
  assert.deepStrictEqual([s.ended, s.running().length], [[], 2]);
});

test('a destination that is switched off stops, and starts again once when it is switched on', async () => {
  const s = setup();
  s.page.on = [1];
  await s.look(); await s.look();
  assert.deepStrictEqual(s.running(), ['rtmp://t/app/a'], 'the others go on');
  assert.deepStrictEqual(s.states.slice(2), ['Kick ended'], 'said once');
  s.page.on = [1, 2];
  await s.look();
  await new Promise(setImmediate);
  assert.deepStrictEqual(s.running(), ['rtmp://t/app/a', 'rtmp://k/app/fresh'], 'with the key the page has now');
  // The ffmpeg that was stopped says goodbye only now: that is not a failure of the new one.
  s.spawned[1].emit('close', 255);
  s.spawned[1].stdout.emit('data', Buffer.from('out_time_us=5\n'));
  assert.deepStrictEqual([s.spawned.length, s.retries.length, s.states.at(-1)], [3, 0, 'Kick connecting']);
});

test('a retry that was waiting when the destination was switched off does not start a second one', async () => {
  const s = setup();
  Object.assign(s.spawned[1], { gone: true }).emit('close', 1);
  assert.strictEqual(s.retries.length, 1);
  s.page.on = [1];
  await s.look();
  s.retries[0]();
  assert.strictEqual(s.running().length, 1, 'switched off is off');
  s.page.on = [1, 2];
  await s.look();
  await new Promise(setImmediate);
  s.retries[0]();
  await new Promise(setImmediate);
  assert.strictEqual(s.running().length, 2);
});
