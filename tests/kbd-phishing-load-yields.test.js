// The Kick defender rebuilds its own copy of the 431k-domain phishing list at boot and every 4 hours; in one loop it
// froze the bot for ~0.8 s (the first [PerfMetrics] minute after a restart). It now pauses every LOAD_SLICE rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { loadDomains, isDomainBlocked, LOAD_SLICE } from '../services/certifried-bot/defender/phishing-domains.js';

const N = LOAD_SLICE * 4 + 7;
pool.execute = async (sql) => {
    if (/FROM phishing_domains/.test(sql)) return [Array.from({ length: N }, (_, i) => ({ domain: `www.kick-scam-${i}.example` }))];
    if (/FROM kbd_malicious_sites/.test(sql)) return [[{ uri: 'https://bad-kick.example/path' }]];
    return [[]];
};

test('other callbacks run while the Kick list loads, and the list is complete afterwards', async () => {
    let ran = 0, stop = false;
    const spin = () => { ran++; if (!stop) setImmediate(spin); };
    setImmediate(spin);
    await loadDomains();
    stop = true;
    assert.ok(ran >= 3, `the loop let other callbacks run (${ran} ran)`);
    assert.equal(isDomainBlocked('kick-scam-0.example').blocked, true);
    assert.equal(isDomainBlocked(`kick-scam-${N - 1}.example`).blocked, true);
    assert.equal(isDomainBlocked('bad-kick.example').blocked, true);
    assert.equal(isDomainBlocked('fine.example').blocked, false);
});
