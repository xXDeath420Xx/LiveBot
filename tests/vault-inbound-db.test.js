import './fixtures/test-log-dir.js';
/*
 * Vault inbound links (migration 521, core/vault-inbound.js) against real MariaDB: create link -> resolve by token ->
 * two concurrent starts near the area cap -> exactly one succeeds (across two links, and on one link).
 * Drops/recreates the 521 tables, so it runs only against the CI throwaway database (tests/ci-db-list.txt):
 * CF_CI_SCRATCH_DB=1 and DB_NAME=cf_ci; never when DB_NAME looks like production.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const DB_NAME = String(process.env.DB_NAME || '');
const UNSAFE = /^cert_|prod|staging|certifried/i.test(DB_NAME)
    ? `refusing: DB_NAME "${DB_NAME}" looks like a real database`
    : (process.env.CF_CI_SCRATCH_DB !== '1' || !/^cf_ci(_\d+)?$/.test(DB_NAME))
        ? 'needs the CI throwaway database (CF_CI_SCRATCH_DB=1 and DB_NAME=cf_ci)'
        : null;

if (UNSAFE) {
    test('vault inbound against a throwaway MariaDB', { skip: UNSAFE }, () => {});
} else {
    await suite();
}

async function suite() {
    const pool = (await import('../utils/db.js')).default;
    const { up, down } = await import('../migrations/521_vault_inbound.js');
    const v = await import('../core/vault-inbound.js');
    const GiB = 1024 ** 3;

    async function clear() {
        await pool.query('DELETE FROM vault_inbound_uploads');
        await pool.query('DELETE FROM vault_inbound_links');
    }

    test('migration 521 runs twice, down and up again', async () => {
        await up(pool); await up(pool);
        await down(pool); await up(pool);
        const [t] = await pool.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'vault_inbound_%'");
        assert.equal(t.length, 2);
    });

    test('create, resolve, password, revoke', async () => {
        await clear();
        const { token, link } = await v.createInboundLink({ createdBy: '1', label: 'Bear clips', password: 'pw1', days: 3 });
        assert.equal(Number(link.max_bytes), v.INBOUND.defaultLinkBytes);
        const got = await v.resolveInboundToken(token);
        assert.equal(got.token_hash, link.token_hash);
        assert.equal(await v.resolveInboundToken('x'.repeat(43)), null);
        assert.equal(await v.checkInboundPassword(got, 'pw1'), true);
        assert.equal(await v.checkInboundPassword(got, 'nope'), false);
        assert.equal(v.linkState(got), 'active');
        assert.equal((await v.listInboundLinks()).length, 1);
        assert.equal(await v.revokeInboundLink(link.token_hash), true);
        assert.equal(v.linkState(await v.resolveInboundToken(token)), 'revoked');
        const r = await v.beginInbound({ link: got, name: 'a.zip', size: GiB, report: { folderBytes: 0, freeBytes: 900 * GiB } });
        assert.equal(r.code, 'revoked');
    });

    test('two concurrent 260 GiB starts on two links -> exactly one succeeds', async () => {
        await clear();
        const a = (await v.createInboundLink({ createdBy: '1', label: 'A', maxBytes: 300 * GiB })).link;
        const b = (await v.createInboundLink({ createdBy: '1', label: 'B', maxBytes: 300 * GiB })).link;
        const report = { folderBytes: 0, freeBytes: 2000 * GiB };
        const res = await Promise.all([
            v.beginInbound({ link: a, name: 'x.bin', size: 260 * GiB, report }),
            v.beginInbound({ link: b, name: 'y.bin', size: 260 * GiB, report })
        ]);
        assert.equal(res.filter((r) => r.uploadId).length, 1);
        const bad = res.filter((r) => r.error);
        assert.equal(bad.length, 1);
        assert.equal(bad[0].code, 'area_full');
        assert.equal(await v.openRemainingBytes(), 260 * GiB);
    });

    test('concurrent starts on one link; files_started and max_files; lifecycle', async () => {
        await clear();
        const { link } = await v.createInboundLink({ createdBy: '1', label: 'C', maxBytes: 300 * GiB, maxFiles: 2 });
        const report = { folderBytes: 0, freeBytes: 2000 * GiB };
        const res = await Promise.all([
            v.beginInbound({ link, name: 'p', size: 200 * GiB, report }),
            v.beginInbound({ link, name: 'q', size: 200 * GiB, report })
        ]);
        assert.equal(res.filter((r) => r.uploadId).length, 1);
        assert.equal(res.find((r) => r.error).code, 'link_full');
        const up1 = res.find((r) => r.uploadId);
        assert.match(up1.folder, /^C \d{4}-\d{2}-\d{2}$/);
        assert.equal((await v.getInbound(up1.uploadId)).status, 'uploading');
        assert.equal(await v.setReceived(up1.uploadId, 50 * GiB), true);
        assert.equal(await v.openRemainingBytes(), 150 * GiB);
        assert.equal(await v.markInboundDone(up1.uploadId, 'p.bin'), true);
        assert.equal((await v.getInbound(up1.uploadId)).status, 'done');
        assert.equal(await v.openRemainingBytes(), 0);
        const [[fresh]] = await pool.query('SELECT * FROM vault_inbound_links WHERE token_hash = ?', [link.token_hash]);
        // the refused second start still counted as started? No: only successful starts count.
        assert.equal(Number(fresh.files_started), 1);
        // no report from the PC -> refused before any row
        assert.equal((await v.beginInbound({ link: fresh, name: 'z', size: GiB, report: null })).code, 'no_report');
        // abandon + stale
        const s = await v.beginInbound({ link: fresh, name: 's', size: GiB, report });
        assert.ok(s.uploadId);
        await pool.query('UPDATE vault_inbound_uploads SET updated_at = NOW() - INTERVAL 20 DAY WHERE upload_id = ?', [s.uploadId]);
        assert.deepEqual((await v.staleInbound(14)).map((r) => r.upload_id), [s.uploadId]);
        assert.equal(await v.markAbandoned(s.uploadId), true);
        assert.equal((await v.staleInbound(14)).length, 0);
        assert.equal((await v.listInbound({ limit: 10 })).length, 2);
        const [[done]] = await pool.query('SELECT * FROM vault_inbound_links WHERE token_hash = ?', [link.token_hash]);
        assert.equal(v.linkState(done), 'files_used');
    });

    test.after(async () => {
        await pool.query('DELETE FROM vault_inbound_uploads').catch(() => {});
        await pool.query('DELETE FROM vault_inbound_links').catch(() => {});
        await pool.end().catch(() => {});
    });
}
