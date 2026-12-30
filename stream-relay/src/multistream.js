'use strict';
const { spawn: realSpawn } = require('node:child_process');
const { buildDestinationUrl, buildFfmpegArgs } = require('./destinations');

/**
 * One ffmpeg per destination, for as long as the stream lasts.
 *
 * State of a destination, told to onState(name, { state, lastError? }):
 *   connecting   ffmpeg is starting or a quick retry is due
 *   live         data has reached the destination (not merely: ffmpeg started)
 *   failed       the quick retries are used up; it is tried again after 1, 2, 4, then every 5 minutes
 *   ended        the input ended, or the destination was removed or switched off meanwhile (keep() starts it again)
 *
 * The quick retries (retryLimit, 2 s doubling up to 30 s) start afresh once a destination has been live for stableMs, so
 * a destination that drops now and then over a long stream is never given up on. Before a slow retry, refresh(dest)
 * returns the destination as it is now (a stream key fixed on the page), or null when it is no longer wanted.
 */
class Multistreamer {
  constructor({
    retryLimit = 5,
    retryBaseMs = 2000,
    slowRetryMs = 60000,
    slowRetryMaxMs = 300000,
    stableMs = 60000,
    spawn = realSpawn,
    scheduleRetry = (fn, delayMs) => setTimeout(fn, delayMs),
    now = Date.now,
    refresh = async (dest) => dest,
    onState = () => {}
  } = {}) {
    Object.assign(this, { retryLimit, retryBaseMs, slowRetryMs, slowRetryMaxMs, stableMs, spawn, scheduleRetry, now, refresh, onState });
    this.streams = new Map(); // streamId -> [{ name, child, stopped }]
  }

  start(streamId, inputUrl, destinations) {
    const procs = destinations.map((dest) => {
      const entry = { name: dest.name, dest, inputUrl, attempts: 0, child: null, stopped: false, off: false, run: 0, liveSince: null, lastError: null };
      this._launch(inputUrl, entry);
      return entry;
    });
    this.streams.set(streamId, procs);
  }

  _launch(inputUrl, entry) {
    const args = buildFfmpegArgs(inputUrl, buildDestinationUrl(entry.dest));
    const run = ++entry.run;   // what an earlier ffmpeg or a waiting retry still has to say does not count any more
    entry.liveSince = null;
    this.onState(entry.name, { state: 'connecting' });
    const child = this.spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    entry.child = child;

    child.stdout?.on('data', (d) => {
      // out_time_us=N/A or 0 until the first packet has been written, which needs an accepted connection.
      if (entry.run !== run || entry.liveSince !== null || entry.stopped || !/out_time_us=[1-9]/.test(d.toString())) return;
      entry.liveSince = this.now();
      this.onState(entry.name, { state: 'live' });
    });
    child.stderr?.on('data', (d) => {
      const line = d.toString().split('\n').map((l) => l.trim()).filter(Boolean).pop();
      if (line) entry.lastError = line.replace(/^\[[^\]]*\]\s*/, '').slice(0, 480);   // without ffmpeg's "[out#0/flv @ 0x...]"
    });
    child.on('error', (err) => { entry.lastError = err.message; });
    child.on('close', (code) => { if (entry.run === run) this._closed(inputUrl, entry, code); });
  }

  _closed(inputUrl, entry, code) {
    if (entry.stopped) return; // intentional stop
    if (code === 0) { this.onState(entry.name, { state: 'ended' }); return; }
    if (entry.liveSince !== null && this.now() - entry.liveSince >= this.stableMs) entry.attempts = 0;
    const lastError = entry.lastError || `exit ${code}`;
    const attempt = entry.attempts++, run = entry.run;
    if (attempt < this.retryLimit) {
      this.onState(entry.name, { state: 'connecting', lastError });
      this.scheduleRetry(() => { if (!entry.stopped && entry.run === run) this._launch(inputUrl, entry); }, Math.min(this.retryBaseMs * 2 ** attempt, 30000));
      return;
    }
    this.onState(entry.name, { state: 'failed', lastError });
    this.scheduleRetry(() => (entry.run === run ? this._retrySlowly(inputUrl, entry) : undefined), Math.min(this.slowRetryMs * 2 ** (attempt - this.retryLimit), this.slowRetryMaxMs));
  }

  async _retrySlowly(inputUrl, entry) {
    if (entry.stopped) return;
    const run = entry.run;
    let dest = entry.dest;
    try { dest = await this.refresh(entry.dest); } catch { /* the dashboard did not answer: try with what we have */ }
    if (entry.stopped || entry.run !== run) return;
    if (!dest) { entry.stopped = true; this.onState(entry.name, { state: 'ended' }); return; }
    entry.dest = dest;
    this._launch(inputUrl, entry);
  }

  /** The destinations that are switched on now (their ids as text): one that no longer is stops, one that is again starts. */
  keep(streamId, wanted) {
    for (const entry of this.streams.get(streamId) || []) {
      const off = entry.dest.id != null && !wanted.has(String(entry.dest.id));
      if (entry.stopped || off === entry.off) continue;
      entry.off = off;
      entry.run++;
      if (off) {
        if (entry.child && !entry.child.killed) entry.child.kill('SIGTERM');
        this.onState(entry.name, { state: 'ended' });
      } else {
        entry.attempts = 0;
        this._retrySlowly(entry.inputUrl, entry);
      }
    }
  }

  stop(streamId) {
    const procs = this.streams.get(streamId);
    if (!procs) return;
    for (const entry of procs) {
      entry.stopped = true;
      if (entry.child && !entry.child.killed) entry.child.kill('SIGTERM');
    }
    this.streams.delete(streamId);
  }

  count() {
    return this.streams.size;
  }
}

module.exports = { Multistreamer };
