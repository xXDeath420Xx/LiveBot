'use strict';
// Last check before ffmpeg pushes (audit 2026-11-22 M10): rtmp/rtmps only, default port, 1935 or 443, and a
// host whose every address is public. The dashboard checks on save and when it resolves the list; this covers
// the relay's static fallback (dashboard down) and DNS that changed since. Same ranges as utils/safe-fetch.js.
const net = require('node:net');
const dns = require('node:dns/promises');

const V4 = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) V4.addSubnet(ip, bits, 'ipv4');
const V6 = new net.BlockList();
for (const [ip, bits] of [
  ['::', 128], ['::1', 128], ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) V6.addSubnet(ip, bits, 'ipv6');
// This host's own addresses (read from the interfaces, so the origin address is not written in the public repo).
try {
  for (const list of Object.values(require('node:os').networkInterfaces() || {})) {
    for (const a of list || []) {
      if (!a || a.internal || !a.address) continue;
      if (a.family === 'IPv4' || a.family === 4) V4.addAddress(a.address, 'ipv4');
      else if (!/^fe80:/i.test(a.address)) V6.addSubnet(a.address.replace(/%.*$/, ''), 64, 'ipv6');
    }
  }
} catch { /* no interface list */ }

function blockedAddress(address) {
  const ip = String(address || '').replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const fam = net.isIP(ip);
  if (fam === 4) return V4.check(ip, 'ipv4');
  if (fam !== 6) return true;
  const mapped = ip.toLowerCase().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return blockedAddress(mapped[1]);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(ip)) return true; // hex-form mapped v4: refuse outright
  return V6.check(ip, 'ipv6');
}

const BLOCKED_NAMES = /^(?:localhost|metadata|metadata\.google\.internal)$|\.(?:localhost|local|internal|lan|home\.arpa)$/i;

async function checkDestinationUrl(raw, lookup = (h) => dns.lookup(h, { all: true, verbatim: true })) {
  let url;
  try { url = new URL(String(raw || '')); } catch { return { ok: false, error: 'not a valid URL' }; }
  if (url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:') return { ok: false, error: 'only rtmp/rtmps' };
  if (!['', '1935', '443'].includes(url.port)) return { ok: false, error: 'port not allowed' };
  if (url.username || url.password) return { ok: false, error: 'credentials in URL' };
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_NAMES.test(host)) return { ok: false, error: 'host not allowed' };
  let addrs;
  if (net.isIP(host)) addrs = [{ address: host }];
  else {
    try { addrs = await lookup(host); } catch { return { ok: false, error: 'host does not resolve' }; }
  }
  if (!addrs.length || addrs.some((a) => blockedAddress(a.address))) return { ok: false, error: 'private or reserved address' };
  return { ok: true };
}

module.exports = { checkDestinationUrl, blockedAddress };
