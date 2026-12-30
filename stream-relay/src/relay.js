'use strict';
const NodeMediaServer = require('node-media-server');
const { config } = require('./config');
const { validateStreamKey, isSealedKey } = require('./keys');
const { createSession, endSession } = require('./sessions');
const { resolveWithFailures, reportProblem } = require('./resolver-client');
const { createProblemReports } = require('./problems');
const { createTargetTracker, redactError, uniqueNames } = require('./targets');
const { checkDestinationUrl } = require('./dest-guard');
const { checkRunning } = require('./running');

const CHECK_MS = 15_000;   // how soon a change on the page reaches a stream that is running

// db: { query }, registry: StatusRegistry, makeMultistreamer: (onState, refresh) => Multistreamer
// node-media-server 2.x calls server.listen(port, cb) without a host, i.e. on every interface. Wrap the listen of the
// server it creates so it binds to the configured host (null = all interfaces, the NMS default).
function bindListen(server, host) {
  if (!server || !host || server.__cfBound) return server;
  const orig = server.listen;
  server.listen = function (port, ...rest) {
    if (typeof port === 'number' && (rest.length === 0 || typeof rest[0] === 'function')) return orig.call(this, port, host, ...rest);
    return orig.call(this, port, ...rest);
  };
  server.__cfBound = host;
  return server;
}

// Patch the NMS server classes once so the servers they create in run() honour our hosts.
function patchNmsHosts(hosts) {
  const NodeHttpServer = require('node-media-server/src/node_http_server');
  const NodeRtmpServer = require('node-media-server/src/node_rtmp_server');
  for (const [Cls, key, host] of [[NodeHttpServer, 'httpServer', hosts.http], [NodeRtmpServer, 'tcpServer', hosts.rtmp]]) {
    if (!Cls.prototype.__cfOrigRun) Cls.prototype.__cfOrigRun = Cls.prototype.run;
    const origRun = Cls.prototype.__cfOrigRun;
    Cls.prototype.run = function (...a) { bindListen(this[key], host); return origRun.apply(this, a); };
  }
}

function createRelay({ db, registry, makeMultistreamer }) {
  patchNmsHosts({ http: config.httpHost, rtmp: config.rtmpHost });
  const nms = new NodeMediaServer({
    rtmp: { port: config.rtmpPort, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 },
    // NMS v2 always starts an HTTP server; port 0 misbinds to :80 (EACCES), so
    // we give it a high port NOT opened in the firewall. Defense in depth on top
    // of that: disable the admin API (no stream-key enumeration) and tighten CORS.
    http: { port: config.httpPort, allow_origin: '127.0.0.1', api: false },
    // Require a signed URL for playback so live streams can't be replayed by
    // anyone who reaches :8935 locally. The relay's own loopback pull is exempt
    // (NMS skips play-auth when the client isLocal), so fan-out still works.
    auth: { play: true, secret: config.playSecret }
  });

  // streamId -> { sessionId, keyId, streamKey, ... }
  const sessions = new Map();
  // streamId -> Multistreamer instance
  const streamers = new Map();

  nms.on('prePublish', async (id, StreamPath) => {
    const streamKey = StreamPath.split('/')[2];
    const reject = () => { const s = nms.getSession(id); if (s) s.reject(); };

    if (!streamKey) { console.log('[relay] no stream key'); return reject(); }

    let result;
    try {
      result = await validateStreamKey(db, streamKey);
    } catch (err) {
      console.error('[relay] DB error on validate, failing closed:', err.message);
      return reject();
    }
    if (!result.ok) { console.log(`[relay] reject key (${result.reason})`); return reject(); }

    if (registry.size() >= config.maxConcurrentStreams) {
      console.log('[relay] global concurrency cap reached, rejecting');
      return reject();
    }
    console.log(`[relay] accepted key id=${result.key.id}`);
  });

  nms.on('postPublish', async (id, StreamPath) => {
    const streamKey = StreamPath.split('/')[2];
    let result;
    try { result = await validateStreamKey(db, streamKey); } catch { return; }
    if (!result.ok) return;
    const keyId = result.key.id;

    let destinations = [];
    // Destinations the dashboard could not resolve at go-live (e.g. a linked account that lost access):
    // they never start, but they are part of this session's results.
    let failed = [];
    try {
      // Primary path: dashboard resolver (handles dynamic OAuth platforms).
      ({ destinations, failed } = await resolveWithFailures(streamKey));
      console.log(`[relay] resolver returned ${destinations.length} destination(s), ${failed.length} unresolved`);
    } catch (err) {
      console.error('[relay] resolver unavailable, falling back to static rows:', err.message);
      try {
        const rows = await db.query(
          "SELECT id, name, platform, rtmp_url, dest_stream_key FROM stream_destinations WHERE stream_key_id = ? AND enabled = 1 AND resolution = 'static' ORDER BY priority ASC",
          [keyId]
        );
        // Sealed keys (privacy 2026-11-22) open only through the dashboard's resolver: without it they cannot start.
        destinations = rows.filter((r) => !isSealedKey(r.dest_stream_key));
        for (const r of rows) if (isSealedKey(r.dest_stream_key)) failed.push({ id: r.id, name: r.name, platform: r.platform, error: 'Could not start: the dashboard was unreachable to open this stream key' });
      } catch (e) { console.error('[relay] static fallback failed:', e.message); return; }
    }
    destinations = uniqueNames(destinations.slice(0, config.maxDestinationsPerKey));
    // Never push to a private, loopback or metadata address, whatever the resolver or the static rows said.
    {
      const allowed = [];
      for (const d of destinations) {
        const chk = await checkDestinationUrl(d.rtmp_url);
        if (chk.ok) allowed.push(d);
        else failed = [...failed, { id: d.id, name: d.name, platform: d.platform, error: `Destination address refused (${chk.error})` }];
      }
      destinations = allowed;
    }
    if (destinations.length === 0 && failed.length === 0) { console.log('[relay] no destinations enabled'); return; }

    await db.query('UPDATE stream_keys SET last_used_at = NOW() WHERE id = ?', [keyId]);

    let sessionId = null;
    try { sessionId = await createSession(db, keyId, destinations.length + failed.length); } catch {}

    // Per-destination results (stream_session_targets), shown on the dashboard's /stream page.
    const targets = createTargetTracker(db, sessionId);
    const problems = createProblemReports({ send: (msg) => reportProblem({ streamKey, ...msg }) });
    for (const f of failed) {
      const why = f.error || 'Could not get a stream key for this destination';
      await targets.add(f, 'failed', why);
      problems.failed(f.name || f.platform || 'Destination', f.platform, redactError(why));
    }
    for (const d of destinations) await targets.add(d, 'connecting');

    if (destinations.length === 0) {
      console.log('[relay] no destination could be resolved');
      if (sessionId) { try { await endSession(db, sessionId, 'error', 'No destination could start'); } catch {} }
      return;
    }
    sessions.set(id, { sessionId, keyId, streamKey, targets, problems });

    registry.startStream(id, { keyId, startedAt: Date.now() });
    const inputUrl = `rtmp://127.0.0.1:${config.rtmpPort}${StreamPath}`;

    // The destination as it is now, for a slow retry: a key corrected on the page, or null when it was removed or
    // switched off. Throws when the dashboard does not answer (the retry then uses what it has).
    const refresh = async (dest) => {
      const now = (await resolveWithFailures(streamKey)).destinations.find((d) => d.id === dest.id);
      return now && (await checkDestinationUrl(now.rtmp_url)).ok ? { ...now, name: dest.name } : null;
    };
    const platformOf = new Map(destinations.map((d) => [d.name, d.platform]));
    const ms = makeMultistreamer((name, patch) => {
      const clean = patch.lastError ? { ...patch, lastError: redactError(patch.lastError) } : patch;
      registry.setDestination(id, name, clean);
      targets.update(name, clean);
      problems.state(name, clean, platformOf.get(name));
    }, refresh);
    streamers.set(id, ms);
    ms.start(id, inputUrl, destinations);
    console.log(`[relay] fan-out started: ${destinations.length} destinations (key ${keyId})`);
  });

  nms.on('donePublish', async (id) => {
    const ms = streamers.get(id); if (ms) ms.stop(id); streamers.delete(id);
    registry.endStream(id);
    const meta = sessions.get(id);
    if (meta && meta.problems) meta.problems.stop();
    if (meta && meta.targets) await meta.targets.endAll();
    if (meta && meta.sessionId) { try { await endSession(db, meta.sessionId, 'ended'); } catch {} }
    sessions.delete(id);
    console.log(`[relay] stream ${id} ended`);
  });

  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try { await checkRunning({ db, sessions, streamers, end: (id) => nms.getSession(id)?.reject() }); } finally { checking = false; }
  };
  return { nms, run: () => { nms.run(); setInterval(check, CHECK_MS).unref(); } };
}

module.exports = { createRelay, bindListen, patchNmsHosts };
