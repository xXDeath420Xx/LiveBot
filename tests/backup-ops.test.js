// Ops audit 2026-11-22: backup encryption and secrets split (scripts/backup/remote.sh), the R2 usage check
// (scripts/backup/r2-usage.sh), the dependency probe (ops/logging/bin/probe.sh) and their Loki rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REMOTE = path.join(ROOT, 'scripts/backup/remote.sh');
const has = (bin) => spawnSync('bash', ['-c', `command -v ${bin}`]).status === 0;
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function fakeHome() {
    const h = tmp('cfbk-home-');
    const w = (rel, body = 'x') => { fs.mkdirSync(path.dirname(path.join(h, rel)), { recursive: true }); fs.writeFileSync(path.join(h, rel), body); };
    w('CertiFriedUtility/index.js', 'code');
    w('CertiFriedUtility/.secrets/.env', 'DB_PASSWORD=not-a-real-secret');
    fs.symlinkSync('.secrets/.env', path.join(h, 'CertiFriedUtility/.env'));
    w('CertiFriedUtility/.env.example', 'DB_PASSWORD=');
    w('CertiFriedUtility/stream-relay/.env', 'RELAY=1');
    w('CertiFriedUtility/stream-relay/.env.local', 'RELAY=2');
    w('CertiFriedUtility/data/showcase/abc/enc.key', 'k');
    w('CertiFriedUtility/data/showcase/abc/page.json', '{}');
    w('CertiFriedUtility/.music-resolver-secret', 's');
    w('CertiFriedUtility/cookies.txt', 'c');
    w('CertiFriedUtility/node_modules/pkg/.env', 'dep');
    w('CertiFriedUtility/dashboard/public/uploads/a.png', 'png');
    w('certifried-data/sounds/a.mp3', 'mp3');
    w('.pm2/dump.pm2', '[]');
    w('srv/windrose/.env', 'RCON=x');
    return h;
}
const list = (tgz) => execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).split('\n').filter(Boolean);

test('remote.sh: syntax, secrets never run unwrapped, age needs a known mode', () => {
    assert.equal(spawnSync('bash', ['-n', REMOTE]).status, 0);
    const env = { ...process.env, CFBK_TEST_HOME: tmp('cfbk-empty-') };
    const plain = spawnSync('bash', [REMOTE, 'secrets'], { env, encoding: 'utf8' });
    assert.equal(plain.status, 2);
    assert.match(plain.stderr, /only runs wrapped by age/);
    const bogus = spawnSync('bash', [REMOTE, 'age', 'bogus'], { env, encoding: 'utf8' });
    assert.equal(bogus.status, 2);
    assert.match(bogus.stderr, /age needs db, files, extras or secrets/);
    // the real recipient is a public age key; nothing that looks like a private identity is in the script
    const src = fs.readFileSync(REMOTE, 'utf8');
    assert.match(src, /^AGE_RECIPIENT=age1[02-9ac-hj-np-z]{58}$/m);
    assert.doesNotMatch(src, /AGE-SECRET-KEY-/);
});

test('remote.sh files: the secret files are left out, everything else is in', { skip: !has('pigz') && 'pigz missing' }, () => {
    const h = fakeHome();
    const out = path.join(h, 'files.tgz');
    const r = spawnSync('bash', ['-c', `bash "$0" files > "$1"`, REMOTE, out], { env: { ...process.env, CFBK_TEST_HOME: h }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const m = list(out);
    for (const keep of ['CertiFriedUtility/index.js', 'CertiFriedUtility/.env.example', 'CertiFriedUtility/data/showcase/abc/page.json',
        'CertiFriedUtility/dashboard/public/uploads/a.png', 'certifried-data/sounds/a.mp3', '.pm2/dump.pm2']) {
        assert.ok(m.includes(keep), `files must contain ${keep}`);
    }
    for (const secret of ['CertiFriedUtility/.env', 'CertiFriedUtility/.secrets/', 'CertiFriedUtility/.secrets/.env', 'CertiFriedUtility/stream-relay/.env',
        'CertiFriedUtility/stream-relay/.env.local', 'CertiFriedUtility/data/showcase/abc/enc.key', 'CertiFriedUtility/.music-resolver-secret',
        'CertiFriedUtility/cookies.txt']) {
        assert.ok(!m.includes(secret), `files must not contain ${secret}`);
    }
    assert.ok(!m.some(x => x.includes('node_modules')));
    fs.rmSync(h, { recursive: true, force: true });
});

test('remote.sh age secrets: encrypted stream, ciphertext hash reported, decrypts to exactly the secret files',
    { skip: !(has('age') && has('age-keygen') && has('pigz')) && 'age/age-keygen/pigz missing' }, () => {
        const h = fakeHome();
        const key = path.join(h, 'id.key');
        execFileSync('age-keygen', ['-o', key], { stdio: 'ignore' });
        const recipient = execFileSync('age-keygen', ['-y', key], { encoding: 'utf8' }).trim();
        const out = path.join(h, 'secrets.tgz.age');
        const r = spawnSync('bash', ['-c', `bash "$0" age secrets > "$1"`, REMOTE, out],
            { env: { ...process.env, CFBK_TEST_HOME: h, CFBK_TEST_AGE_RECIPIENT: recipient }, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stderr, /CFBK_AGE mode=secrets inner=0 age=0 hash=0/);
        const [, bytes, sha] = r.stderr.match(/CFBK_SHA256 (\d+) ([0-9a-f]{64})/);
        const buf = fs.readFileSync(out);
        assert.equal(buf.length, Number(bytes));
        assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), sha);
        assert.equal(buf.subarray(0, 21).toString(), 'age-encryption.org/v1');
        assert.ok(!buf.includes('not-a-real-secret'));
        const plain = path.join(h, 'secrets.tgz');
        execFileSync('age', ['-d', '-i', key, '-o', plain, out]);
        const m = list(plain).filter(x => !x.endsWith('/') || x.endsWith('.secrets/'));
        assert.deepEqual(m.sort(), ['CertiFriedUtility/.env', 'CertiFriedUtility/.music-resolver-secret', 'CertiFriedUtility/.secrets/',
            'CertiFriedUtility/.secrets/.env', 'CertiFriedUtility/cookies.txt', 'CertiFriedUtility/data/showcase/abc/enc.key',
            'CertiFriedUtility/stream-relay/.env', 'CertiFriedUtility/stream-relay/.env.local', 'srv/windrose/.env'].sort());
        fs.rmSync(h, { recursive: true, force: true });
    });

const R2U = path.join(ROOT, 'scripts/backup/r2-usage.sh');
function r2usage(sizes, limit) {
    const d = tmp('cf-r2u-');
    const log = path.join(d, 'r2.log');
    const env = { ...process.env, R2_USAGE_LOG: log, R2_USAGE_TEST_JSON: JSON.stringify(sizes), ...(limit ? { R2_USAGE_LIMIT_GB: String(limit) } : {}) };
    const r = spawnSync('bash', [R2U], { env, encoding: 'utf8' });
    const text = fs.readFileSync(log, 'utf8');
    fs.rmSync(d, { recursive: true, force: true });
    return { status: r.status, text };
}

test('r2-usage.sh: under 9 GB is info only; over 9 GB or an archives/ prefix logs "[R2Usage] over"', () => {
    const ok = r2usage({ 'restic/': { bytes: 5.5e9, count: 325 } });
    assert.equal(ok.status, 0);
    assert.match(ok.text, /\[R2Usage\] bucket total" bucket=test bytes=5500000000 gb=5.50 limit_gb=9 objects=325 breach=0\n/);
    assert.doesNotMatch(ok.text, /\[R2Usage\] over/);
    const big = r2usage({ 'restic/': { bytes: 5.5e9, count: 325 }, 'backups/': { bytes: 7.5e9, count: 8 } });
    assert.equal(big.status, 1);
    assert.match(big.text, /bucket total" .* breach=1\n/);
    assert.match(big.text, /level=error msg="\[R2Usage\] over 9 GB: bucket test holds 13.00 GB \(free tier 10 GB\). Largest: backups 7.50 GB, restic 5.50 GB/);
    const arch = r2usage({ 'restic/': { bytes: 1e9, count: 1 }, 'archives/': { bytes: 1e6, count: 1 } });
    assert.equal(arch.status, 1);
    assert.match(arch.text, /\[R2Usage\] over policy: an archives\/ prefix exists again/);
    assert.match(arch.text, /bucket total" .* breach=1\n/);
    assert.equal(r2usage({ 'restic/': { bytes: 2e9, count: 1 } }, 1).status, 1);
});

test('probe.sh: ok / down lines per target against local stand-ins', async () => {
    const tags = http.createServer((req, res) => {
        if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'a' }, { name: 'b' }] })); return; }
        res.statusCode = 401; res.end();
    });
    const empty = http.createServer((req, res) => res.end(JSON.stringify({ models: [] })));
    const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
    const pTags = await listen(tags), pEmpty = await listen(empty);
    const closed = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    const d = tmp('cf-probe-');
    const log = path.join(d, 'probe.log');
    const env = { ...process.env, PROBE_LOG: log, PROBE_ONLY: 'pc-ollama server2-ollama pc-voice-worker music-tunnel',
        PROBE_PORT_PC_OLLAMA: String(pTags), PROBE_PORT_SERVER2_OLLAMA: String(pEmpty),
        PROBE_PORT_VOICE_A: String(pTags), PROBE_PORT_VOICE_B: String(closed), PROBE_PORT_MUSIC: String(pTags) };
    const r = await new Promise(resolve => {
        const c = spawn('bash', [path.join(ROOT, 'ops/logging/bin/probe.sh')], { env });
        c.on('close', resolve);
    });
    tags.close(); empty.close();
    assert.equal(r, 0);
    const text = fs.readFileSync(log, 'utf8');
    fs.rmSync(d, { recursive: true, force: true });
    assert.match(text, /level=info msg="\[Probe\] ok: pc-ollama" detail="2 models"/);
    assert.match(text, /level=error msg="\[Probe\] down: server2-ollama" detail="answered but lists no models \(0\)"/);
    assert.match(text, /level=error msg="\[Probe\] down: pc-voice-worker" detail="4650 -> 401, 4651 -> 000/);
    assert.match(text, /level=info msg="\[Probe\] ok: music-tunnel"/);
    assert.equal(text.trim().split('\n').length, 4);
});

test('Loki rules: ProbeDown, ProbeSilent, R2UsageHigh, R2UsageCheckFailed exist and match the scripts\' lines', () => {
    const rules = fs.readFileSync(path.join(ROOT, 'ops/logging/rules/fake/log-alerts.yaml'), 'utf8');
    const block = (name) => rules.slice(rules.indexOf(`- alert: ${name}`)).split('\n      - alert:')[0];
    for (const n of ['ProbeDown', 'ProbeSilent', 'R2UsageHigh', 'R2UsageCheckFailed']) assert.ok(rules.includes(`- alert: ${n}\n`), n);
    const probeRe = new RegExp(block('ProbeDown').match(/regexp `([^`]+)`/)[1].replace('(?P<', '(?<'));
    assert.equal('ts=x level=error msg="[Probe] down: systemd:soak-checks.service" detail="y"'.match(probeRe).groups.probe, 'systemd:soak-checks.service');
    assert.match(block('ProbeDown'), /\{job="probe"\} \|= "\[Probe\] down:"/);
    assert.match(block('R2UsageHigh'), /max\(last_over_time\(\{job="r2-usage"\} \|= "\[R2Usage\] bucket total" \| logfmt breach \| unwrap breach/,
        'R2UsageHigh reads the latest verdict, so it clears once a re-run is under the limit');
    assert.doesNotMatch(block('R2UsageHigh'), /count_over_time/);
    const alloy = fs.readFileSync(path.join(ROOT, 'ops/logging/config.alloy'), 'utf8');
    assert.match(alloy, /"\/logs\/state\/probe\.log",\s+"job" = "probe"/);
    assert.match(alloy, /"\/logs\/state\/r2-usage\.log",\s+"job" = "r2-usage"/);
    const install = fs.readFileSync(path.join(ROOT, 'ops/logging/install.sh'), 'utf8');
    assert.match(install, /\*\/2 \* \* \* \* \/home\/death\/logging\/bin\/probe\.sh/);
    assert.match(install, /30 11 \* \* \* \/home\/death\/CertiFriedUtility\/scripts\/backup\/r2-usage\.sh/);
    assert.match(install, /scripts\/backup\/r2-offsite\\\.sh/, 'install.sh drops the retired r2-offsite cron line');
});
