/*
 * Stale rows in the local EventSub ledger (twitch_eventsub_subscriptions), 2026-11-23.
 *
 * reconcile() in core/twitch-eventsub-manager.js removes a ledger row when it deletes the matching subscription at
 * Twitch. A row whose broadcaster is no longer tracked AND whose subscription is already gone at Twitch was never
 * reached by that loop, so it stayed forever. pruneStaleLedger() deletes those rows after the remote loop.
 *
 * Guards (each one returns without deleting):
 *   - the remote list must have been fetched (an array; reconcile stops earlier when the fetch fails),
 *   - the tracked list must not be empty (an empty list is far more likely a failed query than zero streamers),
 *   - only rows not touched since `before` (reconcile's start minus a margin), so a subscription created while
 *     reconcile ran is not removed because the remote list predates it,
 *   - at most `cap` rows per run (default 500); the rest go on the next run.
 */

export const PRUNE_CAP = 500;

/**
 * The ledger rows to delete: broadcaster not tracked and Twitch subscription id not in the remote list.
 * rows: [{ id, twitch_sub_id, broadcaster_id }]; trackedIds / remoteIds: Set or Map of strings.
 * Returns { ids, total } where ids is capped at `cap` and total counts every stale row.
 */
export function staleLedgerRows(rows, trackedIds, remoteIds, cap = PRUNE_CAP) {
    const stale = [];
    for (const r of rows || []) {
        if (trackedIds.has(String(r.broadcaster_id))) continue;
        if (r.twitch_sub_id && remoteIds.has(String(r.twitch_sub_id))) continue;
        stale.push(r.id);
    }
    return { ids: stale.slice(0, Math.max(0, cap)), total: stale.length };
}

/**
 * Delete stale ledger rows. db: a mysql2 pool (execute/query). remote: the full remote subscription list
 * ([{ id }], every type) or null when it was not fetched. trackedById: Map/Set of tracked broadcaster ids.
 * { dryRun: true } counts without deleting. Returns { deleted, total, skipped? }.
 */
export async function pruneStaleLedger(db, { remote, trackedById, before = new Date(), cap = PRUNE_CAP, dryRun = false, logger = null } = {}) {
    if (!Array.isArray(remote)) return { deleted: 0, total: 0, skipped: 'remote_list_missing' };
    if (!trackedById || trackedById.size === 0) return { deleted: 0, total: 0, skipped: 'tracked_list_empty' };
    const remoteIds = new Set(remote.map(s => String(s?.id ?? '')).filter(Boolean));
    const [rows] = await db.execute(
        'SELECT id, twitch_sub_id, broadcaster_id FROM twitch_eventsub_subscriptions WHERE updated_at < ?', [before]);
    const { ids, total } = staleLedgerRows(rows, trackedById, remoteIds, cap);
    if (dryRun || !ids.length) return { deleted: 0, total };
    let deleted = 0;
    for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const [res] = await db.query('DELETE FROM twitch_eventsub_subscriptions WHERE id IN (?)', [chunk]);
        deleted += res?.affectedRows ?? chunk.length;
    }
    logger?.info?.(`[EventSub] reconcile: removed ${deleted} stale ledger row(s) (broadcaster untracked, subscription gone at Twitch)${total > deleted ? `; ${total - deleted} left for the next run (cap ${cap})` : ''}`);
    return { deleted, total };
}

/*
 * Ledger sync for kept subscriptions (2026-11-23). reconcile() wrote a ledger row only when it CREATED a
 * subscription; one it found already at Twitch ("kept") was left as it was, so 2,532 rows of tracked broadcasters
 * held a subscription id Twitch no longer has (the subscription had been recreated with a new id). syncKeptLedger()
 * makes each kept (broadcaster_id, sub_type) row match Twitch: the live twitch_sub_id and status, updated_at now,
 * and adds the row when it is missing. Rows already matching are not written.
 *
 * Guards: only with the remote list (reconcile stops earlier without it); a row touched since `before` (reconcile's
 * start minus a margin) is left alone; at most `cap` writes per run (default 1,000), the rest on later runs.
 */
export const SYNC_CAP = 1000;

/**
 * kept: Map `${broadcaster_id}:${sub_type}` -> { id, status, login } (the remote subscription reconcile kept).
 * rows: ledger rows [{ broadcaster_id, sub_type, twitch_sub_id, status, updated_at }].
 * Returns { writes: [{ broadcaster_id, sub_type, twitch_sub_id, status, login, kind }], counts: { inserted, id, status,
 * skippedRecent }, total } where kind is 'insert' | 'id' | 'status', writes is capped and total counts all needed.
 */
export function ledgerSyncPlan(rows, kept, before, cap = SYNC_CAP) {
    const byKey = new Map();
    for (const r of rows || []) byKey.set(`${r.broadcaster_id}:${r.sub_type}`, r);
    const cutoff = before instanceof Date ? before.getTime() : Number(before);
    const all = [];
    let skippedRecent = 0;
    for (const [key, remote] of kept) {
        if (!remote?.id) continue;
        const sep = key.indexOf(':');
        const broadcaster_id = key.slice(0, sep), sub_type = key.slice(sep + 1);
        const row = byKey.get(key);
        let kind = null;
        if (!row) kind = 'insert';
        else if (String(row.twitch_sub_id || '') !== String(remote.id)) kind = 'id';
        else if (remote.status && row.status !== remote.status) kind = 'status';
        if (!kind) continue;
        if (row && new Date(row.updated_at).getTime() >= cutoff) { skippedRecent++; continue; }
        all.push({ broadcaster_id, sub_type, twitch_sub_id: String(remote.id), status: remote.status || 'enabled', login: remote.login ?? null, kind });
    }
    const writes = all.slice(0, Math.max(0, cap));
    const counts = { inserted: 0, id: 0, status: 0, skippedRecent };
    for (const w of writes) counts[w.kind === 'insert' ? 'inserted' : w.kind]++;
    return { writes, counts, total: all.length };
}

/**
 * Apply ledgerSyncPlan with one multi-row upsert per 200 rows. Returns { written, inserted, id, status, skippedRecent,
 * pending } (pending = needed writes left for later runs). { dryRun: true } plans without writing.
 */
export async function syncKeptLedger(db, { kept, before = new Date(), cap = SYNC_CAP, dryRun = false, logger = null } = {}) {
    const empty = { written: 0, inserted: 0, id: 0, status: 0, skippedRecent: 0, pending: 0 };
    if (!kept || kept.size === 0) return empty;
    const [rows] = await db.execute('SELECT broadcaster_id, sub_type, twitch_sub_id, status, updated_at FROM twitch_eventsub_subscriptions');
    const { writes, counts, total } = ledgerSyncPlan(rows, kept, before, cap);
    const result = { ...empty, ...counts, pending: total - writes.length };
    if (dryRun || !writes.length) return dryRun ? { ...result, planned: writes.length } : result;
    for (let i = 0; i < writes.length; i += 200) {
        const chunk = writes.slice(i, i + 200);
        await db.query(
            `INSERT INTO twitch_eventsub_subscriptions (twitch_sub_id, broadcaster_id, broadcaster_login, sub_type, status) VALUES ?
             ON DUPLICATE KEY UPDATE twitch_sub_id = VALUES(twitch_sub_id), status = VALUES(status),
                                     broadcaster_login = COALESCE(VALUES(broadcaster_login), broadcaster_login), updated_at = CURRENT_TIMESTAMP`,
            [chunk.map(w => [w.twitch_sub_id, w.broadcaster_id, w.login, w.sub_type, w.status])]);
        result.written += chunk.length;
    }
    logger?.info?.(`[EventSub] reconcile: ledger synced ${result.written} kept subscription row(s): ${result.id} id fixed · ${result.status} status · ${result.inserted} added · ${result.skippedRecent} skipped (touched in the last minutes)${result.pending ? ` · ${result.pending} left for the next run (cap ${cap})` : ''}`);
    return result;
}
