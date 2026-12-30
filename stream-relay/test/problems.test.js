const { test } = require('node:test');
const assert = require('node:assert');
const { createProblemReports } = require('../src/problems');

/** Timers by hand: advance(ms) runs what is due, in order. */
function clock() {
  let t = 1000; let id = 0; const due = new Map();
  return {
    now: () => t, setTimer: (fn, ms) => { due.set(++id, { at: t + ms, fn }); return id; }, clearTimer: (x) => due.delete(x),
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = [...due].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        t = next[1].at; due.delete(next[0]); next[1].fn(); await new Promise(setImmediate);
      }
      t = end; await new Promise(setImmediate);
    },
  };
}
function setup(answer = (n) => ({ ref: `m${n}` })) {
  const c = clock(); const sent = []; const log = { error: (...a) => sent.push(['log', ...a]) };
  const p = createProblemReports({ send: async (msg) => { sent.push(JSON.parse(JSON.stringify(msg))); return answer(sent.length); }, log, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  return { c, p, sent };
}

test('a short blip is not mentioned; a real one is, once, and the same message says when it is back', async () => {
  const { c, p, sent } = setup();
  p.state('Kick', { state: 'connecting' }, 'kick'); await c.advance(5000); p.state('Kick', { state: 'live' });
  p.state('Kick', { state: 'connecting', lastError: 'Broken pipe' }, 'kick'); await c.advance(20000); p.state('Kick', { state: 'live' });
  await c.advance(60000);
  assert.equal(sent.length, 0);

  const downAt = c.now();
  p.state('Kick', { state: 'connecting', lastError: 'Broken pipe' }, 'kick');
  await c.advance(10000); p.state('Kick', { state: 'connecting' }, 'kick'); p.state('Kick', { state: 'failed', lastError: 'Connection refused' }, 'kick');
  await c.advance(600000);
  assert.deepEqual(sent, [{ ref: null, destinations: [{ name: 'Kick', platform: 'kick', error: 'Connection refused', downAt, backAt: null }] }]);
  p.state('Kick', { state: 'live' }); await c.advance(0);
  assert.equal(sent.length, 2); assert.equal(sent[1].ref, 'm1'); assert.equal(sent[1].destinations[0].backAt, c.now());

  p.state('Kick', { state: 'connecting' }, 'kick'); await c.advance(60000);
  assert.equal(sent[2].ref, null, 'the next outage is a new message');
});

test('destinations that go down together share a message; one that recovers while it is gathered is left out', async () => {
  const { c, p, sent } = setup();
  for (const n of ['A', 'B', 'C']) p.state(n, { state: 'connecting' }, 'custom');
  await c.advance(31000); p.state('B', { state: 'live' });
  await c.advance(5000);
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].destinations.map((d) => d.name), ['A', 'C']);
  p.state('A', { state: 'live' }); await c.advance(0);
  assert.deepEqual(sent[1].destinations.map((d) => !!d.backAt), [true, false]); assert.equal(sent[1].ref, 'm1');
});

test('a destination that cannot start is told right away; nothing is said once the stream is over', async () => {
  const { c, p, sent } = setup();
  p.failed('YouTube', 'youtube', 'The linked account lost access'); await c.advance(3000);
  assert.equal(sent.length, 1); assert.equal(sent[0].destinations[0].error, 'The linked account lost access');
  p.state('Twitch', { state: 'connecting' }, 'twitch'); p.stop(); await c.advance(600000);
  assert.equal(sent.length, 1);
});

test('a destination removed during the stream is not reported', async () => {
  const { c, p, sent } = setup();
  p.state('X', { state: 'connecting' }, 'custom'); p.state('X', { state: 'ended' }); await c.advance(600000);
  assert.equal(sent.length, 0);
});

test('a message that cannot be sent is logged, and the next one is still tried', async () => {
  let fail = true;
  const { c, p, sent } = setup(() => { if (fail) throw new Error('down'); return { ref: 'x' }; });
  p.state('A', { state: 'connecting' }, 'custom'); await c.advance(40000);
  assert.deepEqual(sent[1], ['log', '[relay] could not tell the streamer:', 'down']);
  fail = false; p.state('A', { state: 'live' }); await c.advance(0);
  assert.equal(sent.at(-1).destinations[0].name, 'A');
});
