// Ops audit 2026-11-22: backup encryption and secrets split (scripts/backup/remote.sh), the dependency probe
// (ops/logging/bin/probe.sh) and its Loki rules. Cloudflare R2 (restic, r2-usage.sh, R2Usage* rules) was removed on
// 2026-12-14: the PC pull's `age system` part holds what restic held.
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
    assert.match(bogus.stderr, /age needs db, files, extras, secrets or system/);
    const sys = spawnSync('bash', [REMOTE, 'system'], { env, encoding: 'utf8' });
    assert.equal(sys.status, 2);
    assert.match(sys.stderr, /system only runs as `age system`/);
    const missing = spawnSync('bash', [REMOTE, 'age', 'system'], { env, encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /offsite-system is missing/);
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

test('remote.sh age system: streams root\'s staged ciphertext unchanged, reports its hash and manifest; refuses stale or foreign sets',
    { skip: !(has('age') && has('age-keygen')) && 'age/age-keygen missing' }, () => {
        const h = tmp('cfbk-sys-');
        const key = path.join(h, 'id.key');
        execFileSync('age-keygen', ['-o', key], { stdio: 'ignore' });
        const recipient = execFileSync('age-keygen', ['-y', key], { encoding: 'utf8' }).trim();
        const stage = path.join(h, 'var/backups/offsite-system');
        fs.mkdirSync(stage, { recursive: true });
        const ct = path.join(stage, 'system.tar.gz.age');
        execFileSync('age', ['-r', recipient, '-o', ct], { input: 'pretend tar.gz of the system set' });
        const buf = fs.readFileSync(ct);
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        const man = path.join(stage, 'manifest.txt');
        const writeManifest = (rcpt) => fs.writeFileSync(man, `created_utc 2026-12-14T09:20:00Z\nrecipient ${rcpt}\n` +
            `file system.tar.gz.age ${buf.length} ${sha}\ndump havendock tables=12\ndump_files 2\ncreate_tables 12\n`);
        writeManifest(recipient);
        const out = path.join(h, 'got.age');
        const env = { ...process.env, CFBK_TEST_HOME: h, CFBK_TEST_AGE_RECIPIENT: recipient };
        const run = () => spawnSync('bash', ['-c', `bash "$0" age system > "$1"`, REMOTE, out], { env, encoding: 'utf8' });
        let r = run();
        assert.equal(r.status, 0, r.stderr);
        assert.ok(fs.readFileSync(out).equals(buf), 'the staged ciphertext leaves byte for byte');
        assert.match(r.stderr, new RegExp(`CFBK_SHA256 ${buf.length} ${sha}`));
        assert.match(r.stderr, /CFBK_AGE mode=system inner=0 age=0 hash=0/);
        assert.match(r.stderr, new RegExp(`CFBK_SYSMAN file system.tar.gz.age ${buf.length} ${sha}`));
        assert.match(r.stderr, /CFBK_SYSMAN dump havendock tables=12/);
        assert.equal(execFileSync('age', ['-d', '-i', key, out], { encoding: 'utf8' }), 'pretend tar.gz of the system set');
        // staged for another key: refused
        const other = path.join(h, 'other.key');
        execFileSync('age-keygen', ['-o', other], { stdio: 'ignore' });
        writeManifest(execFileSync('age-keygen', ['-y', other], { encoding: 'utf8' }).trim());
        r = run();
        assert.equal(r.status, 1);
        assert.match(r.stderr, /not encrypted to this script's recipient/);
        // older than 30 h: refused
        writeManifest(recipient);
        const old = new Date(Date.now() - 31 * 3600e3);
        fs.utimesSync(man, old, old);
        r = run();
        assert.equal(r.status, 1);
        assert.match(r.stderr, /older than 30 h/);
        fs.rmSync(h, { recursive: true, force: true });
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

test('Loki rules: ProbeDown and ProbeSilent match probe.sh; the R2 usage check and its rules are gone', () => {
    const rules = fs.readFileSync(path.join(ROOT, 'ops/logging/rules/fake/log-alerts.yaml'), 'utf8');
    const block = (name) => rules.slice(rules.indexOf(`- alert: ${name}`)).split('\n      - alert:')[0];
    for (const n of ['ProbeDown', 'ProbeSilent']) assert.ok(rules.includes(`- alert: ${n}\n`), n);
    for (const n of ['R2UsageHigh', 'R2UsageCheckFailed']) assert.ok(!rules.includes(`- alert: ${n}`), `${n} was removed with R2`);
    const probeRe = new RegExp(block('ProbeDown').match(/regexp `([^`]+)`/)[1].replace('(?P<', '(?<'));
    assert.equal('ts=x level=error msg="[Probe] down: systemd:soak-checks.service" detail="y"'.match(probeRe).groups.probe, 'systemd:soak-checks.service');
    assert.match(block('ProbeDown'), /\{job="probe"\} \|= "\[Probe\] down:"/);
    const alloy = fs.readFileSync(path.join(ROOT, 'ops/logging/config.alloy'), 'utf8');
    assert.match(alloy, /"\/logs\/state\/probe\.log",\s+"job" = "probe"/);
    assert.doesNotMatch(alloy, /r2-usage/);
    const install = fs.readFileSync(path.join(ROOT, 'ops/logging/install.sh'), 'utf8');
    assert.match(install, /\*\/2 \* \* \* \* \/home\/death\/logging\/bin\/probe\.sh/);
    assert.doesNotMatch(install, /^30 11 .*r2-usage/m, 'no R2 usage cron line any more');
    assert.match(install, /scripts\/backup\/r2-usage\\\.sh\|scripts\/backup\/r2-offsite\\\.sh/, 'install.sh drops old R2 cron lines');
    assert.ok(!fs.existsSync(path.join(ROOT, 'scripts/backup/r2-usage.sh')) && !fs.existsSync(path.join(ROOT, 'scripts/backup/r2-offsite.sh')));
});
