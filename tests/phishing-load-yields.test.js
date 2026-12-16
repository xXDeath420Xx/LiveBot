// Rebuilding the phishing list (431k domains, at boot and after every 4-hourly sync) held the event loop for about a
// second in one loop; the >1 s stalls in [PerfMetrics] were all this. It now pauses every LOAD_SLICE rows, and the
// new list still replaces the old one in one step, so a lookup never sees a half-built list.
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import PhishingDetectionManager, { phishingListSize, phishingLookup, LOAD_SLICE } from '../core/phishing-detection-manager.js';

const N = LOAD_SLICE * 5 + 123;
let rows = [];
pool.execute = async (sql) => {
    if (/link_policy_domains/.test(sql)) return [[]];
    if (/FROM phishing_domains/.test(sql)) return [rows];
    return [[]];
};

test('other callbacks run while the list loads, and lookups see the old list until the new one is complete', async () => {
    rows = [{ domain: 'old-scam.example' }];
    const m = new PhishingDetectionManager(null);
    await m.loadDomains({ force: true });
    assert.equal(phishingListSize(), 1);

    rows = Array.from({ length: N }, (_, i) => ({ domain: `scam-${i}.example` }));
    const seenMidLoad = [];
    let ticks = 0;
    const spin = () => { ticks++; seenMidLoad.push(phishingListSize()); if (ticks < 1000) setImmediate(spin); };
    setImmediate(spin);
    await m.loadDomains({ force: true });
    ticks = 1000;

    assert.ok(seenMidLoad.length >= 3, `the loop let other callbacks run (${seenMidLoad.length} ran)`);
    assert.ok(seenMidLoad.every((n) => n === 1 || n === N), 'never a half-built list');
    assert.ok(seenMidLoad.includes(1), 'the old list served while loading');
    assert.equal(phishingListSize(), N);
    assert.equal(phishingLookup('login.scam-42.example'), 'scam-42.example');
    assert.equal(phishingLookup('old-scam.example'), null);
});
