import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaCheck, linkState, newToken, hashToken, folderNameFor, INBOUND, beginInbound } from '../core/vault-inbound.js';

const GiB = 1024 ** 3;
const base = { freeBytes: 2000 * GiB, openRemaining: 0, linkCap: 300 * GiB, linkUsed: 0 };

// A pool whose connection answers the area lock as told: what beginInbound does with the connection afterwards.
function lockDb(releaseAnswer) {
    const conn = { released: 0, destroyed: 0, queries: [] };
    conn.query = async (sql) => {
        conn.queries.push(sql);
        if (/GET_LOCK/.test(sql)) return [[{ ok: 1 }]];
        if (/RELEASE_LOCK/.test(sql)) { if (releaseAnswer === 'throw') throw new Error('gone'); return [[{ ok: releaseAnswer }]]; }
        if (/FOR UPDATE/.test(sql)) return [[]];   // no link row: the start ends early, the finally still runs
        return [[]];
    };
    conn.beginTransaction = async () => {};
    conn.rollback = async () => {};
    conn.commit = async () => {};
    conn.release = () => { conn.released++; };
    conn.destroy = () => { conn.destroyed++; };
    return { conn, db: { getConnection: async () => conn } };
}

test('beginInbound: a connection whose area lock could not be released is destroyed, never put back in the pool', async () => {
    const link = { token_hash: 'f'.repeat(64) };
    for (const [answer, released, destroyed] of [[1, 1, 0], [0, 0, 1], [null, 0, 1], ['throw', 0, 1]]) {
        const { conn, db } = lockDb(answer);
        const out = await beginInbound({ link, name: 'a.zip', size: 10, report: null, db });
        assert.equal(out.code, 'gone', String(answer));
        assert.ok(conn.queries.some((q) => /RELEASE_LOCK/.test(q)), String(answer));
        assert.deepEqual([conn.released, conn.destroyed], [released, destroyed], `RELEASE_LOCK answered ${answer}`);
    }
});

test('defaults', () => {
    assert.equal(INBOUND.areaBytes, 500 * GiB);
    assert.equal(INBOUND.minFreeBytes, 50 * GiB);
    assert.equal(INBOUND.defaultLinkBytes, 300 * GiB);
    assert.equal(INBOUND.abandonDays, 14);
});

test('area_full: 300 + 150 open + 60 > 500; exactly 500 is allowed', () => {
    const r = quotaCheck({ ...base, linkCap: 500 * GiB, size: 60 * GiB, folderBytes: 300 * GiB, openRemaining: 150 * GiB });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'area_full');
    assert.ok(r.message.length > 0);
    assert.deepEqual(quotaCheck({ ...base, linkCap: 500 * GiB, size: 50 * GiB, folderBytes: 300 * GiB, openRemaining: 150 * GiB }), { ok: true });
});

test('disk_low when free - open - size < 50 GiB (exactly 50 is fine)', () => {
    const r = quotaCheck({ ...base, size: 10 * GiB, folderBytes: 0, freeBytes: 55 * GiB, openRemaining: 0 });
    assert.equal(r.code, 'disk_low');
    assert.equal(quotaCheck({ ...base, size: 10 * GiB, folderBytes: 0, freeBytes: 60 * GiB }).ok, true);
    assert.equal(quotaCheck({ ...base, size: 10 * GiB, folderBytes: 0, freeBytes: 100 * GiB, openRemaining: 45 * GiB }).code, 'disk_low');
});

test('link_full when linkUsed + size > linkCap', () => {
    const r = quotaCheck({ ...base, size: 11 * GiB, folderBytes: 0, linkCap: 100 * GiB, linkUsed: 90 * GiB });
    assert.equal(r.code, 'link_full');
    assert.equal(quotaCheck({ ...base, size: 10 * GiB, folderBytes: 0, linkCap: 100 * GiB, linkUsed: 90 * GiB }).ok, true);
});

test('no_report when folderBytes is null', () => {
    assert.equal(quotaCheck({ ...base, size: 1, folderBytes: null }).code, 'no_report');
    assert.equal(quotaCheck({ ...base, size: 1, folderBytes: undefined }).code, 'no_report');
});

test('quotaCheck fails closed on non-numeric or negative input', () => {
    const ok = { size: GiB, folderBytes: 0, freeBytes: 900 * GiB, openRemaining: 0, linkCap: 300 * GiB, linkUsed: 0 };
    assert.equal(quotaCheck(ok).ok, true);
    for (const bad of [NaN, '0', '100', -1, Infinity, {}, null, undefined]) {
        assert.equal(quotaCheck({ ...ok, folderBytes: bad }).code, 'no_report', `folderBytes ${String(bad)}`);
        assert.equal(quotaCheck({ ...ok, freeBytes: bad }).code, 'no_report', `freeBytes ${String(bad)}`);
    }
    for (const bad of [NaN, '5', -1, 0, Infinity, null, undefined]) {
        assert.equal(quotaCheck({ ...ok, size: bad }).ok, false, `size ${String(bad)}`);
        assert.equal(quotaCheck({ ...ok, size: bad }).code, 'no_report');
    }
    assert.equal(quotaCheck({ ...ok, openRemaining: NaN }).ok, false);
    assert.equal(quotaCheck({ ...ok, linkUsed: NaN }).ok, false);
    assert.equal(quotaCheck({ ...ok, linkCap: NaN }).ok, false);
    assert.equal(quotaCheck({ ...ok, linkCap: null }).ok, true);
});

test('null freeBytes -> no_report, even when everything else fits', () => {
    assert.equal(quotaCheck({ size: GiB, folderBytes: 0, freeBytes: null }).code, 'no_report');
});

test('review focus 4: two 260 GiB starts, folder empty -> first ok, second area_full', () => {
    const first = quotaCheck({ ...base, linkCap: 300 * GiB, size: 260 * GiB, folderBytes: 0, openRemaining: 0 });
    assert.equal(first.ok, true);
    const second = quotaCheck({ ...base, linkCap: 300 * GiB, size: 260 * GiB, folderBytes: 0, openRemaining: 260 * GiB });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'area_full');
});

test('linkState', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const live = { expires_at: '2026-12-02T00:00:00Z', revoked_at: null, max_files: null, files_started: 5 };
    assert.equal(linkState(live, now), 'active');
    assert.equal(linkState({ ...live, expires_at: '2026-11-30T00:00:00Z' }, now), 'expired');
    assert.equal(linkState({ ...live, expires_at: new Date('2026-12-01T00:00:00Z') }, now), 'expired');
    assert.equal(linkState({ ...live, expires_at: '2026-11-30T00:00:00Z', revoked_at: '2026-11-29T00:00:00Z' }, now), 'revoked');
    assert.equal(linkState({ ...live, max_files: 2, files_started: 2 }, now), 'files_used');
    assert.equal(linkState({ ...live, max_files: 3, files_started: 2 }, now), 'active');
});

test('newToken / hashToken', () => {
    const { token, tokenHash } = newToken();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.match(tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(hashToken(token), tokenHash);
    assert.notEqual(newToken().token, token);
});

test('folderNameFor sanitises and caps the label', () => {
    const created_at = new Date('2026-11-29T12:00:00Z');
    assert.equal(folderNameFor({ label: 'Bear: clips/..\\x', created_at }), 'Bear_ clips_.._x 2026-11-29');
    assert.equal(folderNameFor({ label: null, created_at }), 'Upload 2026-11-29');
    assert.equal(folderNameFor({ label: '..', created_at }), 'Upload 2026-11-29');
    assert.equal(folderNameFor({ label: 'a'.repeat(300), created_at }), 'a'.repeat(80) + ' 2026-11-29');
    assert.match(folderNameFor({ label: 'ünï 😀', created_at }), /^[A-Za-z0-9 ._-]+ \d{4}-\d{2}-\d{2}$/);
});
