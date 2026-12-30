/**
 * Short-lived cache that correlates `guildAuditLogEntryCreate` events with the
 * matching gateway events (channel/role/ban/kick). Discord emits both for a
 * single admin action, but ordering is not guaranteed; usually the audit entry
 * comes first by a handful of milliseconds.
 *
 * Pre-2026, every destructive handler would `guild.fetchAuditLogs()` to find
 * out who did it — a REST call that costs rate-limit budget. With this
 * correlator, the audit-log entry handler puts the entry in a map keyed by
 * (guildId, action, targetId); the gateway handler reads the entry back
 * instead of hitting REST. If the gateway event races in first, a brief wait
 * gives the audit entry time to arrive before we fall through.
 *
 * Two ways to read:
 *   waitForEntry  by action and target; the entry stays for others. Anti-nuke, the ban and kick handling and the
 *                 purge use it.
 *   claimEntry    for the logs (core/log-who.js): the entry of one very change, taken once, so that of two changes
 *                 in a row each is put down to the person who made it.
 *
 * Entries age out at ENTRY_TTL_MS to bound memory.
 */

const ENTRY_TTL_MS = 30_000;   // live cache lifetime
const WAIT_TIMEOUT_MS = 2000;  // how long gateway handlers wait for the entry to arrive
const CLAIM_BEFORE_MS = 15_000; // an entry may come this long before its change is logged (other work of the same event runs first)
const RECENT_MAX = 2000;

/** key -> { entry, expiresAt } */
const cache = new Map();
/** key -> array of resolver callbacks waiting for an entry */
const waiters = new Map();
/** The entries of the last seconds, oldest first: { place, entry, at, taken: Set } */
let recent = [];
/** Changes waiting for their entry, in the order they happened: { place, part, fits, done } */
const claims = new Set();

const targetOf = (entry) => String(entry.target?.id ?? entry.targetId ?? '');
/** Two of our bots in one server each get the entry and each log the change, so each has its own copy. */
const placeOf = (guild) => `${guild?.client?.user?.id ?? ''}:${guild?.id ?? ''}`;

function keyOf(guildId, action, targetId) {
  return `${guildId}:${action}:${targetId || ''}`;
}

function sweep() {
  const now = Date.now();
  for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
}

/**
 * Store an audit-log entry so a near-future gateway event can find it.
 * Called from events/guildAuditLogEntryCreate.js for every entry we care about.
 */
export function recordEntry(guild, entry) {
  if (!guild?.id || entry?.action == null) return;
  const targetId = entry.target?.id ?? entry.targetId ?? '';
  const k = keyOf(guild.id, entry.action, targetId);
  cache.set(k, { entry, expiresAt: Date.now() + ENTRY_TTL_MS });

  // Wake anyone waiting on this (action, target) tuple.
  const ws = waiters.get(k);
  if (ws) {
    waiters.delete(k);
    for (const resolve of ws) resolve(entry);
  }

  // Opportunistic sweep so the map doesn't grow unbounded on quiet servers.
  if (cache.size > 500) sweep();

  const now = Date.now();
  const rec = { place: placeOf(guild), entry, at: now, taken: new Set() };
  recent = recent.filter((r) => now - r.at < CLAIM_BEFORE_MS).slice(-RECENT_MAX);
  recent.push(rec);
  for (const claim of [...claims]) if (take(rec, claim)) claim.done(entry);
}

/** Give this entry to this change when it fits and nobody has taken that part of it yet. */
function take(rec, claim) {
  if (rec.place !== claim.place || rec.taken.has(claim.part)) return false;
  try { if (!claim.fits(rec.entry)) return false; } catch { return false; }
  rec.taken.add(claim.part);
  return true;
}

/**
 * The entry of one change, which then counts for no other. Of several that fit, the oldest: changes and entries come in
 * the same order.
 *
 * @param {object} guild
 * @param {object} what
 * @param {number[]} what.actions        the audit-log actions this change can be
 * @param {string|null} [what.targetId]  what was changed; left out where Discord's entry names no target (pins, invites)
 * @param {(entry: object) => boolean} [what.match]  is it this very change: its new name, this role?
 * @param {string} [what.part]           one entry can hold two changes that are logged apart (a nickname and a timeout)
 * @param {number} [what.waitMs]         0: only what has come already
 * @returns {Promise<object|null>} null when none came in time
 */
export function claimEntry(guild, { actions, targetId = null, match = null, part = 'all', waitMs = WAIT_TIMEOUT_MS }) {
  const claim = {
    place: placeOf(guild), part,
    fits: (entry) => actions.includes(entry.action) && (targetId == null || targetOf(entry) === String(targetId)) && (!match || !!match(entry)),
  };
  const now = Date.now();
  for (const rec of recent) if (now - rec.at < CLAIM_BEFORE_MS && take(rec, claim)) return Promise.resolve(rec.entry);
  if (!(waitMs > 0)) return Promise.resolve(null);
  return new Promise((resolve) => {
    claim.done = (entry) => { clearTimeout(timer); claims.delete(claim); resolve(entry); };
    const timer = setTimeout(() => claim.done(null), waitMs);
    claims.add(claim);
  });
}

/** The entries of these actions that came within `spanMs` of `at`, taken or not (oldest first). */
export function entriesNear(guild, actions, at, spanMs) {
  const place = placeOf(guild);
  return recent.filter((r) => r.place === place && Math.abs(r.at - at) <= spanMs && actions.includes(r.entry.action)).map((r) => r.entry);
}

/** Immediate (non-blocking) lookup — returns the cached entry or null. */
export function peekEntry(guildId, action, targetId) {
  if (!guildId || action == null) return null;
  const k = keyOf(guildId, action, targetId);
  const v = cache.get(k);
  if (!v) return null;
  if (v.expiresAt <= Date.now()) { cache.delete(k); return null; }
  return v.entry;
}

/**
 * Wait up to `timeoutMs` for the audit-log entry matching (action, target) to arrive.
 * Resolves to the entry, or null on timeout.
 */
export function waitForEntry(guildId, action, targetId, timeoutMs = WAIT_TIMEOUT_MS) {
  const hit = peekEntry(guildId, action, targetId);
  if (hit) return Promise.resolve(hit);

  const k = keyOf(guildId, action, targetId);
  return new Promise(resolve => {
    // Wrap the resolver so timeout and arrival both clear the pending timer.
    const wrapped = entry => { clearTimeout(t); resolve(entry); };
    const t = setTimeout(() => {
      // Remove our resolver before timing out.
      const ws = waiters.get(k);
      if (ws) {
        const idx = ws.indexOf(wrapped);
        if (idx >= 0) ws.splice(idx, 1);
        if (!ws.length) waiters.delete(k);
      }
      resolve(null);
    }, timeoutMs);

    const ws = waiters.get(k);
    if (ws) ws.push(wrapped); else waiters.set(k, [wrapped]);
  });
}

/** Diagnostics; used only in tests. */
export function _dumpCache() {
  sweep();
  return { entries: cache.size, waiters: waiters.size, claims: claims.size };
}

/** Explicit reset for tests. */
export function _reset() {
  cache.clear();
  waiters.clear();
  recent = [];
  claims.clear();
}
