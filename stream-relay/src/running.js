'use strict';
const { keyHash } = require('./keys');

/**
 * What the streamer changes on the page counts for a stream that is running, too: it ends when its key was renewed, switched off or deleted;
 * a destination that was switched off or removed stops, and starts again when it is switched on. A key that ran out meanwhile (a guest's)
 * does not end a stream, and neither does a database that does not answer.
 *
 * sessions: streamId -> { keyId, streamKey }, streamers: streamId -> Multistreamer, end(streamId): closes the connection of the stream
 */
async function checkRunning({ db, sessions, streamers, end, log = console }) {
  for (const [id, { keyId, streamKey }] of [...sessions]) {
    try {
      const [key] = await db.query('SELECT enabled, stream_key, stream_key_hash FROM stream_keys WHERE id = ?', [keyId]);
      const same = Boolean(key) && (key.stream_key_hash ? key.stream_key_hash === keyHash(streamKey) : key.stream_key === streamKey);
      if (!same || !key.enabled) {
        log.log(`[relay] stream ${id} is ended: its key was ${!key ? 'deleted' : same ? 'switched off' : 'renewed'}`);
        end(id);
        continue;
      }
      const wanted = await db.query('SELECT id FROM stream_destinations WHERE stream_key_id = ? AND enabled = 1', [keyId]);
      streamers.get(id)?.keep(id, new Set(wanted.map((d) => String(d.id))));
    } catch (err) {
      log.error('[relay] could not look after the running streams:', err.message);
      return;
    }
  }
}

module.exports = { checkRunning };
