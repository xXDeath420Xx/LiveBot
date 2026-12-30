import './fixtures/test-log-dir.js';
/*
 * Per-server case numbers (migration 518, core/infraction-cases.js) against real MariaDB:
 *   - the migration runs twice, down and up again
 *   - the backfill numbers each server's old rows from 1 in the order they were created (not id order), touches only
 *     rows still unnumbered, and a later run numbers a straggler after the numbers already handed out
 *   - 25 actions at once in one server get 25 different, consecutive numbers
 *   - logInfraction (moderation commands) records the number; public_action_reply exists, off by default
 * Fixture rows are made and removed here. Run only against a throwaway database (tests/ci-db-list.txt).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * This file runs migration 518's down() (drops infractions.case_number and the counter table), so it runs only against
 * the CI job's throwaway database: CF_CI_SCRATCH_DB=1 and DB_NAME=cf_ci (.forgejo/workflows/ci.yml, job "db"), and
 * never when DB_NAME looks like production or staging. Otherwise it is skipped without opening a connection, and the
 * server itself is asked which database it is before anything is dropped.
 */
const DB_NAME = String(process.env.DB_NAME || '');
const UNSAFE = /^cert_|prod|staging|certifried/i.test(DB_NAME)
    ? `refusing: DB_NAME "${DB_NAME}" looks like a real database`
    : (process.env.CF_CI_SCRATCH_DB !== '1' || !/^cf_ci(_\d+)?$/.test(DB_NAME))
        ? 'needs the CI throwaway database (CF_CI_SCRATCH_DB=1 and DB_NAME=cf_ci)'
        : null;

if (UNSAFE) {
    test('migration 518 and case numbers against a throwaway MariaDB', { skip: UNSAFE }, () => {});
} else {
    await suite();
}

async function suite() {
    const pool = (await import('../utils/db.js')).default;
    const { up, down, backfillCaseNumbers } = await import('../migrations/518_moderation_case_numbers.js');
    const { insertInfraction } = await import('../core/infraction-cases.js');
    const { logInfraction, getModerationSettings } = await import('../core/moderation-manager.js');
    const configCache = (await import('../utils/configCache.js')).default;

    const G1 = '100000000000518101';
    const G2 = '100000000000518102';
    const G3 = '100000000000518103';
    const GS = [G1, G2, G3];

    async function cleanup() {
        await pool.query('DELETE FROM infractions WHERE guild_id IN (?)', [GS]).catch(() => {});
        await pool.query('DELETE FROM moderation_case_counters WHERE guild_id IN (?)', [GS]).catch(() => {});
        await pool.query('DELETE FROM moderation_config WHERE guild_id IN (?)', [GS]).catch(() => {});
    }

    /** An old-style row (no case number), as the bot wrote before migration 518. */
    const oldRow = (g, user, type, createdAt) => pool.query(
        'INSERT INTO infractions (guild_id, user_id, moderator_id, type, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [g, user, '200000000000000009', type, 'fixture', createdAt]);

    const numbers = async (g) => {
        const [rows] = await pool.query('SELECT user_id, case_number FROM infractions WHERE guild_id = ? ORDER BY case_number', [g]);
        return rows.map((r) => [r.user_id, r.case_number]);
    };

    test.before(async () => {
        const [[{ db }]] = await pool.query('SELECT DATABASE() AS db');
        if (!/^cf_ci(_\d+)?$/.test(db)) throw new Error(`connected to ${db}, not the throwaway cf_ci; nothing was changed`);
        await up(pool); await up(pool);
        await down(pool); await up(pool);
        await cleanup();
    });

    test.after(async () => {
        await cleanup();
        await pool.end().catch(() => {});
    });

    test('the backfill numbers each server from 1 in the order the records were created', async () => {
        await down(pool);
        // ids go up in insert order; created_at deliberately does not
        await oldRow(G1, 'u3', 'Ban', '2026-03-03 10:00:00');
        await oldRow(G1, 'u1', 'Warn', '2026-01-01 10:00:00');
        await oldRow(G2, 'v1', 'Kick', '2026-02-01 10:00:00');
        await oldRow(G1, 'u2', 'Mute', '2026-02-02 10:00:00');
        await oldRow(G2, 'v2', 'Warn', '2026-02-05 10:00:00');
        await up(pool);
        assert.deepEqual(await numbers(G1), [['u1', 1], ['u2', 2], ['u3', 3]]);
        assert.deepEqual(await numbers(G2), [['v1', 1], ['v2', 2]]);
        const [[c]] = await pool.query('SELECT last_case FROM moderation_case_counters WHERE guild_id = ?', [G1]);
        assert.equal(c.last_case, 3);

        // A re-run changes nothing ...
        assert.equal(await backfillCaseNumbers(pool), 0);
        await up(pool);
        assert.deepEqual(await numbers(G1), [['u1', 1], ['u2', 2], ['u3', 3]]);
        // ... and a row the old bot process wrote after the migration gets the next number, not a reused one.
        await oldRow(G1, 'u0', 'Warn', '2025-12-31 10:00:00');
        assert.equal(await backfillCaseNumbers(pool), 1);
        assert.deepEqual(await numbers(G1), [['u1', 1], ['u2', 2], ['u3', 3], ['u0', 4]]);
    });

    test('batches keep the order across batch boundaries', async () => {
        for (let i = 0; i < 7; i++) await oldRow(G3, `b${i}`, 'Warn', `2026-04-0${7 - i} 10:00:00`);
        assert.equal(await backfillCaseNumbers(pool, { batch: 3 }), 7);
        assert.deepEqual((await numbers(G3)).map(([u]) => u), ['b6', 'b5', 'b4', 'b3', 'b2', 'b1', 'b0']);
        assert.deepEqual((await numbers(G3)).map(([, n]) => n), [1, 2, 3, 4, 5, 6, 7]);
    });

    test('actions at the same moment never share a number', async () => {
        const before = (await numbers(G2)).length;
        const results = await Promise.all(Array.from({ length: 25 }, (_, i) => insertInfraction({
            guildId: G2, userId: `c${i}`, moderatorId: '200000000000000009', type: 'Warn', reason: 'concurrent',
        })));
        const got = results.map((r) => r.caseNumber).sort((a, b) => a - b);
        assert.deepEqual(got, Array.from({ length: 25 }, (_, i) => before + 1 + i));
        const [[dupes]] = await pool.query(
            'SELECT COUNT(*) AS n FROM (SELECT case_number FROM infractions WHERE guild_id = ? GROUP BY case_number HAVING COUNT(*) > 1) d', [G2]);
        assert.equal(Number(dupes.n), 0);
    });

    test('the unique key refuses a second record with the same number in a server, not in another server', async () => {
        await assert.rejects(pool.query(
            "INSERT INTO infractions (guild_id, user_id, moderator_id, type, case_number) VALUES (?, 'x', 'y', 'Warn', 1)", [G1]), /Duplicate/);
        const [[n]] = await pool.query("SELECT COUNT(*) AS n FROM infractions WHERE case_number = 1 AND guild_id IN (?)", [[G1, G2, G3]]);
        assert.equal(Number(n.n), 3);
    });

    test('logInfraction records the next case number; the public line is off by default', async () => {
        const guild = { id: G1, channels: { fetch: async () => null }, client: {}, members: { fetch: async () => null } };
        const interaction = { guild, user: { id: '200000000000000009', tag: 'mod', bot: false } };
        assert.equal(await logInfraction(interaction, { id: '210000000000000001', tag: 'member' }, 'Warn', 'db test'), true);
        const [[row]] = await pool.query('SELECT case_number FROM infractions WHERE guild_id = ? AND user_id = ?', [G1, '210000000000000001']);
        assert.equal(row.case_number, 5);

        await pool.query('INSERT INTO moderation_config (guild_id) VALUES (?)', [G1]);
        configCache.invalidateInProcess('moderation_messages', G1);
        assert.equal((await getModerationSettings(G1)).publicActionReply, false);
        await pool.query('UPDATE moderation_config SET public_action_reply = 1 WHERE guild_id = ?', [G1]);
        configCache.invalidateInProcess('moderation_messages', G1);
        assert.equal((await getModerationSettings(G1)).publicActionReply, true);
    });
}
