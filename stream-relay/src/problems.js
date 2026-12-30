'use strict';
/**
 * Tells the streamer that a destination is not getting the stream. The dashboard writes the message (POST
 * /internal/stream-problem, dashboard/routes/stream-internal.js); this decides when there is something to say:
 *
 *   - a destination that is back within downAfterMs is never mentioned
 *   - destinations that go down together (within gatherMs) share one message
 *   - when they are back, that same message is updated
 *
 * send({ ref, destinations: [{ name, platform, error, downAt, backAt }] }) resolves to { ref }: no ref asks for a new
 * message, a ref updates that one. Never throws: a message that cannot be sent must not touch the stream.
 */
function createProblemReports({ send, downAfterMs = 30000, gatherMs = 3000, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, log = console }) {
  const rows = new Map(); // destination name -> { platform, error, downAt, timer, group }
  let gathering = null;   // the group that has not been sent yet
  let stopped = false;

  const deliver = (group) => {
    group.chain = group.chain.then(async () => {
      const res = await send({ ref: group.ref, destinations: group.members.map((m) => ({ ...m })) });
      if (res && res.ref) group.ref = res.ref;
    }).catch((err) => log.error('[relay] could not tell the streamer:', err.message));
    return group.chain;
  };

  function mention(name, row) {
    row.timer = null;
    row.member = { name, platform: row.platform, error: row.error || null, downAt: row.downAt, backAt: null };
    if (!gathering) {
      const group = { ref: null, members: [], chain: Promise.resolve() };
      gathering = group;
      setTimer(() => { gathering = null; if (!stopped && group.members.length) deliver(group); }, gatherMs);
    }
    row.group = gathering;
    gathering.members.push(row.member);
  }

  function down(name, { platform = null, error = null, at = now(), wait = downAfterMs } = {}) {
    if (stopped) return;
    const row = rows.get(name) || {};
    rows.set(name, row);
    if (platform) row.platform = platform;
    if (error) { row.error = error; if (row.member && !row.member.backAt) row.member.error = error; }
    if (row.downAt) return;           // already counting, or already told
    row.downAt = at;
    if (wait <= 0) mention(name, row); else row.timer = setTimer(() => { if (!stopped) mention(name, row); }, wait);
  }

  function up(name) {
    const row = rows.get(name);
    if (stopped || !row || !row.downAt) return;
    if (row.timer) clearTimer(row.timer);
    const { group, member } = row;
    Object.assign(row, { downAt: null, timer: null, group: null, member: null, error: null });
    if (!group) return;
    if (group === gathering) { group.members.splice(group.members.indexOf(member), 1); return; }
    member.backAt = now();
    deliver(group);
  }

  return {
    /** A destination's state from src/multistream.js. */
    state(name, patch, platform) {
      if (patch.state === 'live') up(name);
      else if (patch.state === 'ended') { const row = rows.get(name); if (row && row.timer) clearTimer(row.timer); rows.delete(name); }
      else down(name, { platform, error: patch.lastError || null });
    },
    /** A destination that could not be started at all. */
    failed(name, platform, error) { down(name, { platform, error, wait: 0 }); },
    stop() { stopped = true; for (const row of rows.values()) if (row.timer) clearTimer(row.timer); rows.clear(); },
  };
}

module.exports = { createProblemReports };
