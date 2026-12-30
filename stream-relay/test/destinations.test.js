const { test } = require('node:test');
const assert = require('node:assert');
const { buildDestinationUrl, buildFfmpegArgs } = require('../src/destinations');

test('joins base url and key with a single slash', () => {
  assert.strictEqual(
    buildDestinationUrl({ rtmp_url: 'rtmp://a.rtmp.youtube.com/live2', dest_stream_key: 'abcd-1234' }),
    'rtmp://a.rtmp.youtube.com/live2/abcd-1234'
  );
});

test('does not double a trailing slash on the base url', () => {
  assert.strictEqual(
    buildDestinationUrl({ rtmp_url: 'rtmp://a.rtmp.youtube.com/live2/', dest_stream_key: 'abcd' }),
    'rtmp://a.rtmp.youtube.com/live2/abcd'
  );
});

test('returns base url unchanged when no key is provided', () => {
  assert.strictEqual(
    buildDestinationUrl({ rtmp_url: 'rtmp://host/app/key-already-in-url', dest_stream_key: '' }),
    'rtmp://host/app/key-already-in-url'
  );
});

test('ffmpeg passes the stream through unchanged, reports progress, and gives up on a destination that stops taking data', () => {
  const args = buildFfmpegArgs('rtmp://127.0.0.1:1936/live/K', 'rtmp://t/app/k');
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.strictEqual(after('-i'), 'rtmp://127.0.0.1:1936/live/K');
  assert.strictEqual(after('-c'), 'copy');
  assert.strictEqual(after('-f'), 'flv');
  assert.strictEqual(after('-progress'), 'pipe:1');
  assert.strictEqual(after('-rw_timeout'), '20000000');
  assert.ok(args.indexOf('-rw_timeout') > args.indexOf('-i'), 'an option of the output');
  assert.strictEqual(args.at(-1), 'rtmp://t/app/k');
});
