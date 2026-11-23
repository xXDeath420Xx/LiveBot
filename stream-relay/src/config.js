'use strict';
require('dotenv').config();
const crypto = require('node:crypto');

function int(val, def) {
  const n = parseInt(val, 10);
  return Number.isFinite(n) ? n : def;
}

// '' / undefined -> the default; '*' -> null (all interfaces); anything else as given.
function bindHost(val, def) {
  if (val === undefined || val === null || String(val).trim() === '') return def;
  const v = String(val).trim();
  return v === '*' ? null : v;
}

function loadConfig(env = process.env) {
  return {
    rtmpPort: int(env.RTMP_PORT, 1936),
    statusPort: int(env.STATUS_PORT, 4090),
    httpPort: int(env.RELAY_HTTP_PORT, 8935),   // node-media-server HTTP (loopback pull only; not opened in ufw)
    // Bind addresses (2026-11-22 audit: ufw was the only layer). NMS HTTP is never needed from outside: loopback.
    // RTMP ingest is public in production (OBS pushes to :1936); staging (RELAY_STAGING=1) keeps it on loopback.
    // '*' means all interfaces.
    httpHost: bindHost(env.RELAY_HTTP_HOST, '127.0.0.1'),
    rtmpHost: bindHost(env.RELAY_RTMP_HOST, env.RELAY_STAGING === '1' ? '127.0.0.1' : null),
    publicHost: env.PUBLIC_HOST || 'certifriedmultitool.com',
    maxDestinationsPerKey: int(env.MAX_DESTINATIONS, 8),
    maxConcurrentStreams: int(env.MAX_CONCURRENT, 10),
    destRetryLimit: int(env.DEST_RETRY_LIMIT, 5),
    destRetryBaseMs: int(env.DEST_RETRY_BASE_MS, 2000),
    // Secret used to sign external playback URLs. We never hand it out, so
    // external HTTP-FLV/RTMP playback is effectively impossible; the relay's
    // own loopback pull is exempt (NMS skips play-auth when isLocal).
    playSecret: env.RELAY_PLAY_SECRET || crypto.randomBytes(24).toString('hex'),
    resolverUrl: env.DASHBOARD_RESOLVER_URL || 'http://127.0.0.1:3001/internal/resolve-destinations',
    internalSecret: env.RELAY_INTERNAL_SECRET || '',
    db: {
      host: env.DB_HOST || 'localhost',
      port: int(env.DB_PORT, 3306),
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      database: env.DB_NAME || 'cert_CertiFriedUtility'
    }
  };
}

module.exports = { loadConfig, bindHost, config: loadConfig() };
