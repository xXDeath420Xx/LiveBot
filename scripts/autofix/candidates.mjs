/**
 * Auto-fix, step 1 CLI: pick today's error signatures to investigate.
 *
 *   node scripts/autofix/candidates.mjs          record a `running` run (with the picked list) and print it; first marks
 *                                                runs still `running` after 3 hours as failed ('abandoned')
 *   node scripts/autofix/candidates.mjs --dry    same output, writes nothing (runId is null). Also writes nothing when there are no candidates
 *
 * Prints one JSON object: { runId, days, candidates }. Exits 0 with `candidates: []` when there is nothing to do.
 * Runs as `death` on the server; the desktop runner reads the JSON over ssh.
 */
import { writeSync } from 'node:fs';
import { abandonStaleRunsQuery, daysToCheck, pickCandidates } from '../../core/autofix/candidates.js';

// The app logger and dotenv write to stdout. Send everything to stderr while the app modules load and run, so stdout
// carries exactly one line of JSON for the runner.
process.stdout.write = (...args) => process.stderr.write(...args);
await import('dotenv/config');
const { default: pool } = await import('../../utils/db.js');
const { digestFor } = await import('../../jobs/health-digest.js');

const dry = process.argv.includes('--dry');

/** mysql2 here runs with jsonStrings: JSON columns come back as text. */
const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

async function lastDoneDay() {
    const [runs] = await pool.query("SELECT days FROM autofix_runs WHERE status = 'done' ORDER BY id DESC LIMIT 10");
    for (const r of runs) {
        const days = asJson(r.days);
        if (Array.isArray(days) && days.length) return days.reduce((a, b) => (a > b ? a : b));
    }
    return null;
}

try {
    const now = new Date();
    const days = daysToCheck(await lastDoneDay(), now.toISOString().slice(0, 10));

    const flagged = [];
    for (const day of days) {
        const d = await digestFor(day);
        for (const r of d.flagged) flagged.push({ ...r, day });
    }

    // Open proposals block at any age; closed ones for at most 30 days (the longest quiet period), counted from the owner's decision.
    const [history] = await pool.query(
        `SELECT signature, status, COALESCE(decided_at, created_at) AS created_at FROM autofix_items
          WHERE status IN ('proposed','approved','shipping') OR COALESCE(decided_at, created_at) >= DATE_SUB(NOW(), INTERVAL 30 DAY)`);

    const candidates = pickCandidates({ flagged, history, now });

    let runId = null;
    if (!dry) await pool.query(...abandonStaleRunsQuery()); // runs left 'running' by a killed runner end as failed
    if (!dry && candidates.length) { // nothing to investigate: no run row, runId stays null
        const [res] = await pool.query(
            'INSERT INTO autofix_runs (days, candidates, status) VALUES (?, ?, ?)',
            [JSON.stringify(days), JSON.stringify(candidates), 'running']);
        runId = res.insertId;
    }
    writeSync(1, JSON.stringify({ runId, days, candidates }) + '\n'); // fd 1 directly: process.stdout is redirected above
} catch (e) {
    process.stderr.write(`autofix candidates failed: ${e.message}\n`);
    process.exitCode = 1;
} finally {
    await pool.end().catch(() => {});
}
