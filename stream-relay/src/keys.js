'use strict';

const crypto = require('crypto');

// Stream keys are sealed at rest (privacy 2026-11-22, the dashboard's utils/secret-field.js) and found by
// stream_key_hash, the SHA-256 of the key. The plain match covers rows written before the migration.
function keyHash(streamKey) {
  return crypto.createHash('sha256').update(String(streamKey || ''), 'utf8').digest('hex');
}

// db: { query(sql, params) -> rows[] }
async function validateStreamKey(db, streamKey, now = Date.now()) {
  if (isSealedKey(streamKey)) return { ok: false, reason: 'not_found' };   // what lies in the database is not the key
  const rows = await db.query(
    'SELECT * FROM stream_keys WHERE stream_key_hash = ? OR stream_key = ? LIMIT 1',
    [keyHash(streamKey), String(streamKey || '')]
  );
  const key = rows[0];
  if (!key) return { ok: false, reason: 'not_found' };
  if (!key.enabled) return { ok: false, reason: 'disabled' };
  if (key.expires_at && new Date(key.expires_at).getTime() < now) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, key };
}

/** A destination key the relay cannot use on its own: sealed at rest (only the dashboard's resolver opens it). */
function isSealedKey(value) {
  return typeof value === 'string' && value.startsWith('enc1:');
}

module.exports = { validateStreamKey, keyHash, isSealedKey };
