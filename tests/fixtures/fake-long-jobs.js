/**
 * core/long-jobs.js on a table in memory, with a clock the test moves: what every process shares through the database.
 *   const jobs = fakeJobs();  jobs.claimJob(kind, guildId)  jobs.jobState(kind, guildId)  jobs.clock.now += 61_000
 */
import { claimJob, jobState } from '../../core/long-jobs.js';

export function fakeJobs({ signMs = 3_600_000 } = {}) {
    const rows = new Map();
    const clock = { now: 1_000_000 };
    const key = (kind, guild) => `${kind}|${guild}`;
    const db = { async execute(sql, p) {
        if (sql.startsWith('INSERT')) {
            if (rows.has(key(p[0], p[1]))) return [{ affectedRows: 0 }];
            rows.set(key(p[0], p[1]), { run_id: p[2], started_at: clock.now, signed_at: clock.now, finished_at: null, outcome: null });
            return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('SELECT')) {
            const r = rows.get(key(p[1], p[2]));
            return [r ? [{ ...r, running: r.finished_at === null && r.signed_at >= clock.now - p[0] * 1000 ? 1 : 0 }] : []];
        }
        if (/SET run_id/.test(sql)) {
            const r = rows.get(key(p[1], p[2]));
            if (!r || !(r.finished_at !== null || r.signed_at < clock.now - p[3] * 1000)) return [{ affectedRows: 0 }];
            Object.assign(r, { run_id: p[0], started_at: clock.now, signed_at: clock.now, finished_at: null, outcome: null });
            return [{ affectedRows: 1 }];
        }
        if (/SET signed_at/.test(sql)) {
            const r = rows.get(key(p[0], p[1]));
            if (r?.run_id !== p[2] || r.finished_at !== null) return [{ affectedRows: 0 }];
            r.signed_at = clock.now; return [{ affectedRows: 1 }];
        }
        if (/SET finished_at/.test(sql)) {
            const r = rows.get(key(p[1], p[2]));
            if (r?.run_id !== p[3]) return [{ affectedRows: 0 }];
            Object.assign(r, { finished_at: clock.now, outcome: p[0] }); return [{ affectedRows: 1 }];
        }
        throw new Error(sql);
    } };
    return { clock, rows, claimJob: (k, g) => claimJob(k, g, { db, signMs }), jobState: (k, g) => jobState(k, g, { db }) };
}
