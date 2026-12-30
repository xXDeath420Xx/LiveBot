// The Restream page + JSON API.
//   GET  /stream                      — dashboard (Discord-authed)
//   GET  /stream/quick                — guest landing (creates a temp key)
//   GET  /stream/api/destinations     — list current key's destinations
//   POST /stream/api/destinations     — add a destination
//   PATCH/DELETE /stream/api/destinations/:id
//   POST /stream/api/key/regenerate   — rotate the Discord user's key
//   GET  /stream/api/status           — live status (proxied from relay)
//   GET  /stream/api/sessions         — recent relay sessions with per-destination results
import express from 'express';
import rateLimit from 'express-rate-limit';
import { query } from '../../utils/db.js';
import { sealSecret, lookupHash } from '../../utils/secret-field.js';
import logger from '../../utils/logger.js';
import { PLATFORMS } from '../services/stream-platforms.js';
import {
  getOrCreateDiscordKey, createGuestKey, listDestinations, openKeyRow,
  validateDestinationInput, checkRtmpDestination, generateStreamKey, listRecentSessions
} from '../services/stream-store.js';
import { getRelayStatus } from '../services/relay-client.js';
import { listConnectable } from '../services/platforms/registry.js';
import { accountStore } from '../services/platforms/accounts.js';
import { getPreferences } from '../../core/user-preferences.js';

const router = express.Router();
const db = { query };
/**
 * The server address OBS streams to (stream-relay). The default is the host name that leads straight to the server: the site's own
 * name goes through Cloudflare, which passes on web pages but not RTMP, so nothing could connect there.
 */
export function ingestServer(env = process.env) {
  return `rtmp://${env.STREAM_PUBLIC_HOST || 'server.certifriedmultitool.com'}:${env.STREAM_RTMP_PORT || '1936'}/live`;
}

function ensureDiscordAuthed(req, res, next) {
  if (req.isAuthenticated && req.isAuthenticated() && req.user?.id) return next();
  res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/stream'));
}

// Resolve the active stream key for this request: Discord user, or guest via session.
async function resolveKey(req) {
  if (req.isAuthenticated && req.isAuthenticated() && req.user?.id) {
    return getOrCreateDiscordKey(db, req.user.id);
  }
  if (req.session?.guestStreamKeyId) {
    const rows = await db.query(
      'SELECT * FROM stream_keys WHERE id = ? AND enabled = 1 AND (expires_at IS NULL OR expires_at > NOW())',
      [req.session.guestStreamKeyId]
    );
    return rows[0] ? openKeyRow(rows[0]) : null;
  }
  return null;
}

router.get('/stream', ensureDiscordAuthed, async (req, res) => {
  const key = await getOrCreateDiscordKey(db, req.user.id);
  const destinations = await listDestinations(db, key.id);
  const connections = await accountStore.listAccounts(req.user.id);
  const connectable = listConnectable({ enableGated: process.env.STREAM_ENABLE_GATED_PLATFORMS === '1' });
  res.render('stream', {
    user: req.user,
    ingestUrl: `${ingestServer()}/${key.stream_key}`,
    streamKey: key.stream_key,
    destinations,
    platforms: PLATFORMS,
    isGuest: false,
    messages: (await getPreferences(req.user.id)).restreamMessages !== false,
    connections,
    connectable,
    notice: { ok: req.query.ok || null, error: req.query.error || null, platform: req.query.platform || null }
  });
});

const guestLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: 'Too many guest sessions from this IP. Try later.' });

router.get('/stream/quick', guestLimiter, async (req, res) => {
  let key;
  if (req.session?.guestStreamKeyId) {
    const rows = await db.query('SELECT * FROM stream_keys WHERE id = ? AND enabled = 1 AND (expires_at IS NULL OR expires_at > NOW())', [req.session.guestStreamKeyId]);
    key = rows[0] ? await openKeyRow(rows[0]) : null;
  }
  if (!key) {
    key = await createGuestKey(db, 6);
    req.session.guestStreamKeyId = key.id;
  }
  const destinations = await listDestinations(db, key.id);
  res.render('stream', {
    user: null,
    ingestUrl: `${ingestServer()}/${key.stream_key}`,
    streamKey: key.stream_key,
    destinations,
    platforms: PLATFORMS,
    isGuest: true,
    expiresAt: key.expires_at,
    connections: [],
    connectable: [],
    notice: { ok: req.query.ok || null, error: req.query.error || null, platform: req.query.platform || null }
  });
});

router.get('/stream/api/destinations', async (req, res) => {
  const key = await resolveKey(req);
  if (!key) return res.status(401).json({ error: 'No active stream key' });
  res.json({ destinations: await listDestinations(db, key.id) });
});

router.post('/stream/api/destinations', async (req, res) => {
  const key = await resolveKey(req);
  if (!key) return res.status(401).json({ error: 'No active stream key' });
  const current = await listDestinations(db, key.id);
  const v = validateDestinationInput(req.body, current.length);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const reach = await checkRtmpDestination(v.value.rtmp_url);
  if (!reach.ok) return res.status(400).json({ error: reach.error });
  await db.query(
    'INSERT INTO stream_destinations (stream_key_id, platform, name, rtmp_url, dest_stream_key, enabled, priority) VALUES (?, ?, ?, ?, ?, 1, ?)',
    [key.id, v.value.platform, v.value.name, v.value.rtmp_url, await sealSecret(v.value.dest_stream_key), current.length + 1]
  );
  res.json({ ok: true });
});

router.patch('/stream/api/destinations/:id', async (req, res) => {
  const key = await resolveKey(req);
  if (!key) return res.status(401).json({ error: 'No active stream key' });
  // Partial update: enable toggle, stream key, and/or label. Scoped to caller's key.
  const sets = [], params = [];
  if (typeof req.body.enabled !== 'undefined') { sets.push('enabled = ?'); params.push(req.body.enabled ? 1 : 0); }
  if (typeof req.body.dest_stream_key === 'string') { sets.push('dest_stream_key = ?'); params.push(await sealSecret(req.body.dest_stream_key.trim().slice(0, 500))); }
  if (typeof req.body.name === 'string' && req.body.name.trim()) { sets.push('name = ?'); params.push(req.body.name.trim().slice(0, 120)); }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  params.push(req.params.id, key.id);
  await db.query(`UPDATE stream_destinations SET ${sets.join(', ')} WHERE id = ? AND stream_key_id = ?`, params);
  res.json({ ok: true });
});

router.delete('/stream/api/destinations/:id', async (req, res) => {
  const key = await resolveKey(req);
  if (!key) return res.status(401).json({ error: 'No active stream key' });
  await db.query('DELETE FROM stream_destinations WHERE id = ? AND stream_key_id = ?', [req.params.id, key.id]);
  res.json({ ok: true });
});

router.post('/stream/api/key/regenerate', ensureDiscordAuthed, async (req, res) => {
  const newKey = generateStreamKey();
  await db.query('UPDATE stream_keys SET stream_key = ?, stream_key_hash = ? WHERE owner_type = "discord" AND owner_id = ?', [await sealSecret(newKey), lookupHash(newKey), req.user.id]);
  res.json({ ok: true, streamKey: newKey, ingestUrl: `${ingestServer()}/${newKey}` });
});

router.get('/stream/api/status', async (req, res) => {
  const key = await resolveKey(req);
  if (!key) return res.status(401).json({ error: 'No active stream key' });
  res.json(await getRelayStatus(key.stream_key));
});

// Recent relay sessions for this key, with each destination's result (Recent sessions card).
router.get('/stream/api/sessions', async (req, res) => {
  const key = await resolveKey(req);
  if (!key) return res.status(401).json({ error: 'No active stream key' });
  try {
    res.json({ sessions: await listRecentSessions(db, key.id, 10) });
  } catch (err) {
    logger.error('[stream] listing sessions failed: ' + err.message);
    res.status(500).json({ error: 'Could not load sessions' });
  }
});

export default router;
