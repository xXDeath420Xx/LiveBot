// scripts/deploy.sh with cf-dashboard (reliability phase 2): which apps a promote touches, depending on .env flags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const src = fs.readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
const pick = (name) => src.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$|^${name}\\(\\) \\{.*\\}$`, 'm'))?.[0];
const fns = ['env_flag', 'dash_enabled', 'dash_serves_all', 'affected_apps'].map((n) => { const f = pick(n); assert.ok(f, n); return f; }).join('\n');

function apps(files, envLines) {
    const prod = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-deploy-'));
    fs.mkdirSync(path.join(prod, 'services/dashboard'), { recursive: true });
    fs.writeFileSync(path.join(prod, 'services/dashboard/run.js'), '');
    fs.writeFileSync(path.join(prod, '.env'), envLines.join('\n') + '\n');
    const script = `PROD='${prod}'\ng() { printf '%s\\n' ${files.map((f) => `'${f}'`).join(' ')}; }\n${fns}\naffected_apps a b`;
    try { return execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).sort(); }
    finally { fs.rmSync(prod, { recursive: true, force: true }); }
}

test('without CF_DASHBOARD_APP=1 nothing changes: the bot restarts, cf-dashboard is never started', () => {
    assert.deepEqual(apps(['dashboard/views/x.ejs'], []), ['CertiFriedUtility']);
    assert.deepEqual(apps(['core/automod.js'], ['CF_DASHBOARD_APP=0']), ['CertiFriedUtility']);
});

test('with cf-dashboard on: shared code reloads both, bot-only code only the bot, the entry only the dashboard', () => {
    const on = ['CF_DASHBOARD_APP=1'];
    assert.deepEqual(apps(['core/automod.js'], on), ['CertiFriedUtility', 'cf-dashboard']);
    assert.deepEqual(apps(['events/messageCreate.js'], on), ['CertiFriedUtility']);
    assert.deepEqual(apps(['commands/utility/ping.js'], on), ['CertiFriedUtility']);
    assert.deepEqual(apps(['services/dashboard/run.js'], on), ['cf-dashboard']);
    assert.deepEqual(apps(['dashboard/views/x.ejs'], on), ['CertiFriedUtility', 'cf-dashboard'], 'views still restart the in-process copy until dash serves every route');
});

test('once cf-edge sends every dashboard route to cf-dashboard, views / static / content changes leave the bot alone', () => {
    const all = ['CF_DASHBOARD_APP=1', 'CF_EDGE_DASH_ROUTES=*'];
    assert.deepEqual(apps(['dashboard/views/x.ejs', 'dashboard/public/css/a.css'], all), ['cf-dashboard']);
    assert.deepEqual(apps(['dashboard/routes/webhooks/kofi.js'], all), ['CertiFriedUtility', 'cf-dashboard'], 'routes (webhooks live there) restart the bot');
    assert.deepEqual(apps(['docs/a.md'], all), []);
});
