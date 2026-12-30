// Localhost-only, secret-gated endpoints the relay calls: the destinations at go-live, and a destination that is not getting the stream.
import crypto from 'crypto';
import express from 'express';
import { resolveDestinations } from '../services/platforms/resolver.js';
import { checkRtmpDestination, discordOwnerOfKey } from '../services/stream-store.js';
import { tellStreamer } from '../../core/restream-alerts.js';
import { query } from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { fromThisMachine } from '../../utils/local-request.js';

const SECRET = process.env.RELAY_INTERNAL_SECRET;

/** Constant-time secret compare (audit 2026-11-22 L6). */
export function secretMatches(given, expected) {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Drop destinations the relay must not push to (audit 2026-11-22 M10): checked again here, right before
 * the relay starts ffmpeg, because DNS can change after a destination was saved, and destinations saved
 * before the save-time check existed were never checked.
 */
export async function filterReachable(destinations, failed, check = checkRtmpDestination) {
  const out = [];
  for (const d of destinations || []) {
    const r = await check(d.rtmp_url);
    if (r.ok) out.push(d);
    else {
      failed.push({ id: d.id, name: d.name, platform: d.platform, error: r.error });
      logger.warn(`[stream-internal] refused destination ${d.id} (${d.platform}): ${r.error}`);
    }
  }
  return out;
}

/** Only the relay on this host: it calls 127.0.0.1:3001 directly. */
function relayOnly(req, res, next) {
  if (!fromThisMachine(req)) return res.status(404).end();
  if (!secretMatches(req.headers['x-relay-secret'], SECRET)) return res.status(403).json({ error: 'forbidden' });
  return next();
}

export function createStreamInternalRouter({ ownerOf = (key) => discordOwnerOfKey({ query }, key), tell = tellStreamer } = {}) {
const router = express.Router();
router.post('/internal/resolve-destinations', relayOnly, async (req, res) => {
  const streamKey = req.body && req.body.streamKey;
  if (!streamKey) return res.status(400).json({ error: 'streamKey required' });
  try {
    const failed = [];
    const resolved = await resolveDestinations({ failed }, streamKey);
    const destinations = await filterReachable(resolved, failed);
    // `failed`: destinations that could not be resolved or are not allowed; the relay records them per session.
    res.json({ destinations, failed });
  } catch (err) {
    logger.error('[stream-internal] resolve failed: ' + err.message);
    res.status(500).json({ error: 'resolve_failed' });
  }
});

// { streamKey, ref, destinations: [{ name, platform, error, downAt, backAt }] } -> { ref } (core/restream-alerts.js)
router.post('/internal/stream-problem', relayOnly, async (req, res) => {
  const { streamKey, ref, destinations } = req.body || {};
  if (!streamKey || !Array.isArray(destinations)) return res.status(400).json({ error: 'streamKey and destinations required' });
  try {
    const userId = await ownerOf(String(streamKey));
    return res.json(userId ? await tell({ userId, destinations, ref: ref ? String(ref) : null }) : { ref: null });
  } catch (err) {
    logger.error('[stream-internal] telling the streamer failed: ' + err.message);
    return res.status(500).json({ error: 'failed' });
  }
});
return router;
}

export default createStreamInternalRouter();
