#!/usr/bin/env node
/*
 * Backup restore drill, on demand (the monthly run is jobs/restore-drill.js in the bot process).
 *
 *   cd /home/death/CertiFriedUtility && node scripts/backup/restore-drill.mjs [--source=auto|local] [--rate=8] [--json]
 *
 * Restores the newest local weekly dump into cert_restore_drill, compares it with production,
 * drops it. Prints the result; exit code 0 = OK, 1 = FAILED. The result line ("[RestoreDrill] OK: ..." /
 * "[RestoreDrill] FAILED: ...") is also pushed to Loki (127.0.0.1:3100, job="restore-drill"), so a failed manual run
 * alerts in #server-alerts like the monthly one (rule RestoreDrillFailed). --no-loki skips that.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.chdir(REPO);
const { default: dotenv } = await import('dotenv');
dotenv.config({ path: path.join(REPO, '.env') });

const arg = (name, def) => { const a = process.argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : def; };
const flag = (name) => process.argv.includes(`--${name}`);
const source = arg('source', 'auto');
const rate = Number(arg('rate', '8'));
if (!['auto', 'local'].includes(source) || !(rate > 0 && rate <= 200)) {
    console.error('usage: restore-drill.mjs [--source=auto|local] [--rate=MB/s (1-200)] [--json] [--no-loki]');
    if (source === 'r2') console.error('--source=r2 is retired: Cloudflare R2 is no longer used for backups (2026-12-14); the off-site copy is the workstation pull, verified there with the owner\'s key.');
    process.exit(2);
}

const { runRestoreDrill, summaryLine } = await import('../../jobs/restore-drill.js');

async function pushToLoki(line, level) {
    const body = { streams: [{ stream: { job: 'restore-drill', host: 'server', level, app: 'restore-drill' }, values: [[`${Date.now()}000000`, line]] }] };
    try {
        const r = await fetch('http://127.0.0.1:3100/loki/api/v1/push', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
        });
        return r.status;
    } catch (err) { return `error ${err.message}`; }
}

const quiet = { info: () => {}, error: () => {}, warn: () => {} };
const result = await runRestoreDrill({ source, rateMBs: rate, log: quiet });
const line = summaryLine(result);
console.log(line);
if (flag('json')) console.log(JSON.stringify(result, null, 2));
else if (result.checked?.length) {
    for (const r of result.checked) console.log(`  ${r.ok ? 'ok  ' : 'BAD '} ${r.table.padEnd(32)} restored ${String(r.restored ?? '?').padStart(9)}  prod now ${String(r.now ?? '?').padStart(9)}${r.atBackup != null ? `  prod at backup (${r.column}) ${r.atBackup}` : ''}${r.why ? `  ${r.why}` : ''}`);
}
if (!flag('no-loki')) console.log(`loki push: ${await pushToLoki(line, result.ok ? 'info' : 'error')}`);
process.exit(result.ok ? 0 : 1);
