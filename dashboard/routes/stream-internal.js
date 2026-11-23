// Localhost-only, secret-gated endpoint the relay calls at go-live.
import crypto from 'crypto';
import express from 'express';
import { resolveDestinations } from '../services/platforms/resolver.js';
import { checkRtmpDestination } from '../services/stream-store.js';
import logger from '../../utils/logger.js';

const router = express.Router();
const SECRET = process.env.RELAY_INTERNAL_SECRET;

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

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

router.post('/internal/resolve-destinations', async (req, res) => {
  // The relay runs on this host and calls 127.0.0.1:3001 directly; anything that came through nginx/Cloudflare
  // arrives from nginx on loopback too, but with X-Forwarded-For set, so that is refused as well.
  const peer = req.socket?.remoteAddress || '';
  if (!LOOPBACK.has(peer) || req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']) {
    return res.status(404).end();
  }
  if (!secretMatches(req.headers['x-relay-secret'], SECRET)) {
    return res.status(403).json({ error: 'forbidden' });
  }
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

export default router;
