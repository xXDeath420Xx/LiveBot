'use strict';
// Bind addresses of the relay's listeners (2026-11-22 audit: NMS HTTP :8935 was on every interface).
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { loadConfig, bindHost } = require('../src/config');
const { bindListen, patchNmsHosts } = require('../src/relay');

test('bindHost: default, all interfaces, explicit', () => {
  assert.strictEqual(bindHost(undefined, '127.0.0.1'), '127.0.0.1');
  assert.strictEqual(bindHost('  ', '127.0.0.1'), '127.0.0.1');
  assert.strictEqual(bindHost('*', '127.0.0.1'), null);
  assert.strictEqual(bindHost('10.0.0.5', null), '10.0.0.5');
});

test('loadConfig: HTTP on loopback; RTMP public in production, loopback in staging', () => {
  assert.strictEqual(loadConfig({}).httpHost, '127.0.0.1');
  assert.strictEqual(loadConfig({}).rtmpHost, null);
  assert.strictEqual(loadConfig({ RELAY_STAGING: '1' }).rtmpHost, '127.0.0.1');
  assert.strictEqual(loadConfig({ RELAY_HTTP_HOST: '*' }).httpHost, null);
  assert.strictEqual(loadConfig({ RELAY_RTMP_HOST: '127.0.0.1' }).rtmpHost, '127.0.0.1');
});

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('bindListen makes listen(port, cb) bind to the host', async () => {
  const s = bindListen(net.createServer(), '127.0.0.1');
  const port = await freePort();
  await new Promise((r) => s.listen(port, r));
  assert.strictEqual(s.address().address, '127.0.0.1');
  await new Promise((r) => s.close(r));
});

test('bindListen with no host leaves the default (all interfaces)', async () => {
  const s = bindListen(net.createServer(), null);
  const port = await freePort();
  await new Promise((r) => s.listen(port, r));
  assert.notStrictEqual(s.address().address, '127.0.0.1');
  await new Promise((r) => s.close(r));
});

test('patchNmsHosts: the NMS HTTP server binds loopback, RTMP all interfaces', async () => {
  patchNmsHosts({ http: '127.0.0.1', rtmp: null });
  const NodeHttpServer = require('node-media-server/src/node_http_server');
  const NodeRtmpServer = require('node-media-server/src/node_rtmp_server');
  const httpPort = await freePort(), rtmpPort = await freePort();
  const h = new NodeHttpServer({ http: { port: httpPort, allow_origin: '127.0.0.1', api: false } });
  const r = new NodeRtmpServer({ rtmp: { port: rtmpPort } });
  h.run(); r.run();
  await new Promise((res) => setTimeout(res, 200));
  assert.strictEqual(h.httpServer.address().address, '127.0.0.1');
  assert.notStrictEqual(r.tcpServer.address().address, '127.0.0.1');
  h.httpServer.close(); h.wsServer?.close?.(); r.tcpServer.close();
});
