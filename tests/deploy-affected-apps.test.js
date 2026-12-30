// scripts/deploy.sh affected_apps(): which pm2 apps a promote touches (2026-11-21: cf-edge / cf-web never restart the bot).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const src = fs.readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
const fn = src.match(/^affected_apps\(\) \{[\s\S]*?^\}$/m)?.[0];

function apps(files) {
    // g() stands in for git: `g diff --name-only A B` prints the changed files.
    const script = `g() { printf '%s\\n' ${files.map((f) => `'${f}'`).join(' ')}; }\n${fn}\naffected_apps a b`;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
}

test('affected_apps is in deploy.sh', () => { assert.ok(fn); });

test('edge and web files reload only cf-edge / cf-web', () => {
    assert.deepEqual(apps(['services/edge/edge.js']), ['cf-edge']);
    assert.deepEqual(apps(['services/web/server.js']), ['cf-web']);
    assert.deepEqual(apps(['scripts/deploy.sh']), []);
    assert.deepEqual(apps(['docs/x.md', 'tests/a.test.js']), []);
});

test('bot files restart the bot; shared files also reload what uses them', () => {
    assert.deepEqual(apps(['core/bot-manager.js']), ['CertiFriedUtility']);
    assert.deepEqual(apps(['dashboard/routes/downloads.js']), ['CertiFriedUtility', 'cf-web']);
    assert.deepEqual(apps(['ecosystem.config.cjs']), ['CertiFriedUtility', 'cf-edge', 'cf-web']);
    assert.ok(apps(['package-lock.json']).includes('cf-web'));
    assert.deepEqual(apps(['stream-relay/src/server.js']), ['certifried-stream']);
});

// 2026-11-21: a ship printed "line 293: base: unbound variable". Bash reads a script as it runs; deploy.sh was
// rewritten (by another agent's edit, or by rollback's git restore) while a ship was running, and after ship()
// returned bash went on reading the NEW file at the old byte offset, landing inside promote(). The dispatch is
// now one line (`main "$@"; exit $?`), read whole before it runs, so nothing after it is ever read.
test('deploy.sh parses, ends in a one-line main, and base is always set under set -u', () => {
    execFileSync('bash', ['-n', new URL('../scripts/deploy.sh', import.meta.url).pathname]);
    const lines = src.trimEnd().split('\n');
    assert.equal(lines.at(-1), 'main "$@"; exit $?');
    assert.match(src, /^set -Eeuo pipefail$/m);
    assert.match(src, /local base=""; \[ -z "\$prev" \] \|\| base=/);
    assert.doesNotMatch(src, /\n(cmd=|case "\$cmd" in\n)/);   // no top-level dispatch left
});

test('a script rewritten while it runs does not execute stray lines after main', () => {
    // Model of the failure: the file is rewritten in place (same inode, as an editor or git restore does) mid-run.
    const dir = fs.mkdtempSync('/tmp/deploy-main-');
    const f = `${dir}/s.sh`;
    const body = (extra) => `set -u\nmain() { sleep 0.3; echo done; }\nmain "$@"; exit $?\n${extra}`;
    fs.writeFileSync(f, body(''));
    const child = execFileSync('bash', ['-c', `bash ${f} & sleep 0.1; printf '%s' '${body('echo STRAY\n').replace(/'/g, "'\''")}' > ${f}; wait`], { encoding: 'utf8' });
    assert.equal(child.trim(), 'done');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('the voice service restarts alone', () => assert.deepEqual(apps(['services/voice-sidecar/server.py']), ['voice-sidecar']));
test('the helpers on the owner\'s PC, the Studio app, docs and tests restart nothing', () => {
    assert.deepEqual(apps(['windows/shared/LiveState.ps1', 'windows/voice-worker/voice-worker.ps1', 'desktop/main.js', 'docs/agent-deploy.md', 'tests/a.test.js', 'scripts/deploy.sh']), []);
    assert.deepEqual(apps(['windows/shared/LiveState.ps1', 'core/basics.js'])[0], 'CertiFriedUtility');
});
test('custom bots restart with the main bot only when something they load changed, and always when that cannot be told', () => {
    const need = src.match(/^workers_need_restart\(\) \{[\s\S]*?^\}$/m)[0];
    const bots = (answer) => execFileSync('bash', ['-c', `set -Eeuo pipefail; PROD=/tmp; resolve() { echo "$1"; }; next_tree() { [ "$1" = b ] && echo /tmp; }; prod_node_bin() { echo /usr/bin; }; timeout() { ${answer}; }
        workers_enabled() { true; }; dash_enabled() { true; }; dash_serves_all() { true; }; g() { echo dashboard/routes/x.js; }\n${need}\n${fn}\naffected_apps a b`], { encoding: 'utf8' }).trim().split(/\s+/);
    assert.deepEqual(bots('echo "skip none of the 1 changed file(s) is loaded by the custom bots"'), ['CertiFriedUtility', 'cf-dashboard']);
    assert.deepEqual(bots('echo "restart 1 of 1"'), ['CertiFriedUtility', 'cf-bots', 'cf-dashboard']);
    assert.deepEqual(bots('return 124'), ['CertiFriedUtility', 'cf-bots', 'cf-dashboard']);
    assert.deepEqual(bots('true'), ['CertiFriedUtility', 'cf-bots', 'cf-dashboard'], 'an empty answer is not a skip');
});
