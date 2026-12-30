/*
 * Stream bot wave 3 (W3.7): the tip services that are neither a socket (tip-feeds.js) nor an existing CertiFried webhook.
 *
 *   DonorDrive (Extra Life and other DonorDrive charity sites): a public, keyless JSON API, polled once a minute
 *     GET https://<host>/api/participants/<id>/donations?limit=20     (or /api/teams/<id>/donations)
 *     → [{ donationID, displayName, amount, message, createdDateUTC, recipientName }]; each new one is a "Charity donation"
 *     event (platform donordrive). The first read of a source only records what is there; the time of its newest donation stays
 *     with the source (seen_until, migration 590), and after a restart the first read goes on from there.
 *   Patreon and Shopify: webhooks into dashboard/routes/stream-bot-hooks.js (signatures checked there), normalised in events.js.
 *
 *   parseDonorDriveRef(text) → { host, kind, id, ref } | null     a pasted page link or 'host/participants/123' (pure)
 *   createDonorDrivePoller({ store, ingest, fetchImpl, now, everyMs, logger }) → { start, stop, pollOnce }
 *
 * Hosts are limited to DonorDrive's own domains (DONORDRIVE_HOSTS and *.donordrive.com), so a saved source cannot make the
 * server fetch anything else. Not built: Pally.gg and TreatStream have no public API for alerts to read.
 * Tested in tests/stream-bot-wave3.test.js and tests/stream-bot-donordrive.test.js.
 */
export const DONORDRIVE_HOSTS = Object.freeze(['www.extra-life.org', 'extra-life.org', 'www.childrensmiraclenetworkhospitals.org']);
const ID = /^\d{1,12}$/;

export function donorDriveHostOk(host) {
    const h = String(host || '').toLowerCase();
    return DONORDRIVE_HOSTS.includes(h) || /^[a-z0-9-]{1,63}\.donordrive\.com$/.test(h);
}

export function parseDonorDriveRef(text) {
    let t = String(text ?? '').trim();
    if (!t) return null;
    let host;
    let path;
    try {
        const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        host = u.hostname.toLowerCase();
        path = `${u.pathname}?${u.searchParams.toString()}`;
    } catch { return null; }
    if (!donorDriveHostOk(host)) return null;
    // Page links: …/participants/123, …/index.cfm?fuseaction=donorDrive.participant&participantID=123, api paths alike.
    const m = path.match(/(participant|team)s?\/(\d{1,12})/i) || path.match(/(participant|team)ID=(\d{1,12})/i);
    if (!m || !ID.test(m[2])) return null;
    const kind = m[1].toLowerCase() === 'team' ? 'teams' : 'participants';
    return { host, kind, id: m[2], ref: `${host}/${kind}/${m[2]}` };
}

export function createDonorDrivePoller({ store, ingest, fetchImpl = globalThis.fetch, now = () => Date.now(), everyMs = 60_000, logger = null, timeoutMs = 8000 } = {}) {
    const seen = new Map();   // source id → Set<donationID>
    const until = new Map();  // source id → the time last kept with it
    let resuming = null;      // the sources that were on when this process started: they go on where they were left off
    let timer = null;
    let busy = false;

    async function pollOnce() {
        if (busy) return 0;
        busy = true;
        let raised = 0;
        try {
            const rows = await store.pollTipSources('donordrive');
            const live = new Set(rows.map((r) => r.id));
            resuming ||= new Set(live);
            for (const m of [seen, until, resuming]) for (const id of m.keys()) if (!live.has(id)) m.delete(id);
            for (const row of rows) {
                const p = parseDonorDriveRef(row.ref);
                if (!p) { store.setTipSourceStatus(row.id, 'error', 'Not a DonorDrive participant or team link').catch(() => {}); continue; }
                let list;
                try {
                    const r = await fetchImpl(`https://${p.host}/api/${p.kind}/${p.id}/donations?limit=20`, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
                    if (r.status === 404) { store.setTipSourceStatus(row.id, 'error', 'DonorDrive does not know that participant or team').catch(() => {}); continue; }
                    if (!r.ok) throw new Error(`HTTP ${r.status}`);
                    list = await r.json();
                } catch (err) {
                    store.setTipSourceStatus(row.id, 'reconnecting', String(err?.message || 'DonorDrive did not answer').slice(0, 200)).catch(() => {});
                    continue;
                }
                if (!Array.isArray(list)) continue;
                const ids = list.map((d) => String(d?.donationID || '')).filter(Boolean);
                const before = seen.get(row.id);
                const leftOff = resuming.delete(row.id) ? Date.parse(row.seenUntil || '') : NaN;
                const made = (d) => Date.parse(d?.createdDateUTC || '');
                seen.set(row.id, new Set([...(before || []), ...ids].slice(-500)));
                if (!before) store.setTipSourceStatus(row.id, 'listening').catch(() => {});
                for (const d of [...list].reverse()) {
                    if (!d?.donationID || !(before ? !before.has(String(d.donationID)) : made(d) > leftOff)) continue;
                    raised++;
                    await ingest.tipForSource(row, d);
                }
                const newest = Math.max(0, ...list.map(made).filter(Number.isFinite));
                const at = until.get(row.id) || row.seenUntil;
                if (!at || newest > Date.parse(at)) {
                    until.set(row.id, new Date(newest).toISOString());
                    await store.setTipSourceSeen(row.id, until.get(row.id)).catch(() => {});   // before migration 590: as it was
                }
            }
        } catch (err) {
            logger?.warn?.(`[StreamBotTips] DonorDrive poll failed: ${err?.message}`);
        } finally {
            busy = false;
        }
        return raised;
    }

    return {
        pollOnce,
        start() { if (!timer) { timer = setInterval(() => { pollOnce().catch(() => {}); }, everyMs); timer.unref?.(); pollOnce().catch(() => {}); } },
        stop() { if (timer) clearInterval(timer); timer = null; },
        _seen: seen,
    };
}

export default { parseDonorDriveRef, donorDriveHostOk, createDonorDrivePoller, DONORDRIVE_HOSTS };
