/*
 * Weekly dependency audit (2026-11-22).
 *
 * Mondays 05:40 UTC (and 10 minutes after a start when the last run is over 8 days old, or never happened), in the
 * bot process:
 *   - `npm audit --omit=dev --json` in each package production runs from (. dashboard stream-relay cf-jellyfin)
 *   - the repo's own dependency check, scripts/ci/check-deps.mjs (every imported package declared and installed)
 * High and critical advisories log ONE error line per package:
 *   [DepAudit] High or critical vulnerabilities in <pkg>: <n> high, <n> critical (<names>)
 * and a failed check-deps logs
 *   [DepAudit] Dependency check failed: <n> problem(s) (<first>)
 * The Loki rule DependencyAuditHigh (ops/logging/rules/fake/log-alerts.yaml) sends either to #server-alerts. Everything
 * else (moderate/low counts, a clean run) is an info line, so the trend is visible in Grafana. Free: the npm registry's
 * audit endpoint and a local script. Never throws.
 */
import cron from '../core/schedule.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PACKAGES = ['.', 'dashboard', 'stream-relay', 'cf-jellyfin'];
const STATE_FILE = path.join(ROOT, 'data', 'dep-audit-state.json');
const STALE_MS = 8 * 24 * 3600 * 1000;
const TIMEOUT_MS = 180_000;

/** Pure: an `npm audit --json` report -> counts and the high/critical package names. */
export function summariseAudit(report) {
    const meta = report?.metadata?.vulnerabilities || {};
    const counts = {
        critical: Number(meta.critical) || 0, high: Number(meta.high) || 0,
        moderate: Number(meta.moderate) || 0, low: Number(meta.low) || 0,
    };
    const serious = Object.values(report?.vulnerabilities || {})
        .filter((v) => v && (v.severity === 'high' || v.severity === 'critical'))
        .sort((a, b) => (a.severity === b.severity ? String(a.name).localeCompare(String(b.name)) : a.severity === 'critical' ? -1 : 1))
        .map((v) => `${v.name}${v.severity === 'critical' ? ' (critical)' : ''}${v.isDirect ? ' [direct]' : ''}`);
    if (report?.error) return { ...counts, serious, error: String(report.error.summary || report.error.code || 'npm audit error') };
    return { ...counts, serious };
}

/** Pure: check-deps output + exit code -> { ok, problems }. */
export function summariseCheckDeps(stdout, code) {
    const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const problems = lines.filter((l) => /: '.+' (is not declared|is not installed)/.test(l));
    return { ok: code === 0, problems, summary: lines[0] || '' };
}

function run(file, args, { cwd, env = {} } = {}) {
    return new Promise((resolve) => {
        execFile(file, args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), killed: !!err?.killed });
        });
    });
}

function npmCli() {
    const guess = path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return fs.existsSync(guess) ? guess : null;
}

async function auditPackage(pkg) {
    const cwd = path.join(ROOT, pkg);
    if (!fs.existsSync(path.join(cwd, 'package-lock.json'))) return { pkg, skipped: 'no package-lock.json' };
    const cli = npmCli();
    if (!cli) return { pkg, skipped: 'npm not found next to node' };
    const cache = path.join(os.tmpdir(), 'cf-dep-audit-npm-cache');
    const res = await run(process.execPath, [cli, 'audit', '--omit=dev', '--json', '--cache', cache, '--no-update-notifier', '--no-fund'], { cwd });
    let report = null;
    try { report = JSON.parse(res.stdout); } catch { /* not JSON */ }
    if (!report) return { pkg, failed: (res.stderr || res.stdout || `exit ${res.code}`).split('\n')[0].slice(0, 200) };
    return { pkg, ...summariseAudit(report) };
}

async function checkDeps() {
    // The bot runs as another user than the repo's owner: tell git the working copy is safe for this one command.
    const res = await run(process.execPath, [path.join(ROOT, 'scripts', 'ci', 'check-deps.mjs')], {
        cwd: ROOT, env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: ROOT },
    });
    if (res.code !== 0 && !/check-deps:/.test(res.stdout)) return { ok: null, failed: (res.stderr || `exit ${res.code}`).split('\n')[0].slice(0, 200) };
    return summariseCheckDeps(res.stdout, res.code);
}

/** One full audit. Logs its findings; returns them (for tests and a one-shot run). */
export async function runDependencyAudit({ packages = PACKAGES } = {}) {
    const results = [];
    try {
        for (const pkg of packages) {
            const r = await auditPackage(pkg);
            results.push(r);
            const name = pkg === '.' ? 'the main package' : pkg;
            if (r.skipped) { logger.info(`[DepAudit] ${name} skipped: ${r.skipped}`, { category: 'depAudit' }); continue; }
            if (r.failed || r.error) { logger.warn(`[DepAudit] npm audit could not run in ${name}: ${r.failed || r.error}`, { category: 'depAudit' }); continue; }
            const detail = { category: 'depAudit', pkg, critical: r.critical, high: r.high, moderate: r.moderate, low: r.low };
            if (r.high + r.critical > 0) {
                logger.error(`[DepAudit] High or critical vulnerabilities in ${name}: ${r.high} high, ${r.critical} critical (${r.serious.slice(0, 12).join(', ')}${r.serious.length > 12 ? ', ...' : ''})`, detail);
            } else {
                logger.info(`[DepAudit] ${name}: no high or critical vulnerabilities (${r.moderate} moderate, ${r.low} low)`, detail);
            }
        }
        const deps = await checkDeps();
        results.push({ pkg: 'check-deps', ...deps });
        if (deps.ok === false) {
            logger.error(`[DepAudit] Dependency check failed: ${deps.problems.length} problem(s) (${deps.problems.slice(0, 3).join('; ')})`, { category: 'depAudit' });
        } else if (deps.ok === null) {
            logger.warn(`[DepAudit] Dependency check could not run: ${deps.failed}`, { category: 'depAudit' });
        } else {
            logger.info(`[DepAudit] Dependency check passed (${deps.summary})`, { category: 'depAudit' });
        }
        try { fs.writeFileSync(STATE_FILE, JSON.stringify({ lastRun: new Date().toISOString() })); } catch { /* read-only: the cron still runs weekly */ }
    } catch (err) {
        logger.warn(`[DepAudit] audit failed: ${err.message}`, { category: 'depAudit' });
    }
    return results;
}

function lastRunMs() {
    try { return Date.parse(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastRun) || 0; } catch { return 0; }
}

let task = null;
let first = null;
export function startDependencyAudit() {
    if (task || process.env.CF_OFFLINE_MODE === '1') return;
    task = cron.schedule('40 5 * * 1', () => runDependencyAudit(), { name: 'dependency-audit', timezone: 'UTC' });
    if (Date.now() - lastRunMs() > STALE_MS) {
        first = setTimeout(() => { runDependencyAudit(); }, 10 * 60_000);
        first.unref?.();
    }
}
export function stopDependencyAudit() {
    task?.stop(); task = null;
    clearTimeout(first); first = null;
}

export default { runDependencyAudit, startDependencyAudit, stopDependencyAudit, summariseAudit, summariseCheckDeps };
