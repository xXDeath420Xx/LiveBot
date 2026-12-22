// scripts/music-resolver-tunnel.sh (2026-11-23): the ssh target comes from MUSIC_TUNNEL_HOST (environment, else the
// .env key), falls back to the old public server2 name, and the host key is always checked under that old name
// (HostKeyAlias). A fake ssh prints its arguments instead of connecting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const script = new URL('../scripts/music-resolver-tunnel.sh', import.meta.url).pathname;
const OLD = 'server2.certifriedmultitool.com';

function run({ envHost, fileBody } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-tunnel-'));
    const fake = path.join(dir, 'ssh');
    fs.writeFileSync(fake, '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const envFile = path.join(dir, '.env');
    if (fileBody !== undefined) fs.writeFileSync(envFile, fileBody);
    const env = { PATH: process.env.PATH, HOME: dir, MUSIC_TUNNEL_SSH: fake, MUSIC_TUNNEL_ENV_FILE: envFile, MUSIC_TUNNEL_BACKOFF_BASE: '0' };
    if (envHost !== undefined) env.MUSIC_TUNNEL_HOST = envHost;
    const args = execFileSync('bash', [script], { env, encoding: 'utf8' }).trim().split('\n');
    fs.rmSync(dir, { recursive: true, force: true });
    return args;
}

test('the environment value wins over the .env file', () => {
    const args = run({ envHost: 'env.example.test', fileBody: 'MUSIC_TUNNEL_HOST=file.example.test\n' });
    assert.equal(args.at(-1), `death@${'env.example.test'}`);
    assert.ok(args.includes(`HostKeyAlias=${OLD}`));
});

test('the .env key is used (quotes and CRLF stripped) when the environment has none', () => {
    const args = run({ fileBody: 'OTHER=1\nMUSIC_TUNNEL_HOST="file.example.test"\r\nX=2\n' });
    assert.equal(args.at(-1), `death@${'file.example.test'}`);
    assert.ok(args.includes(`HostKeyAlias=${OLD}`));
});

test('unset or malformed -> the old public name, still with the alias', () => {
    assert.equal(run({ fileBody: 'OTHER=1\n' }).at(-1), `death@${OLD}`);
    assert.equal(run({}).at(-1), `death@${OLD}`);
    assert.equal(run({ envHost: '-oProxyCommand=x' }).at(-1), `death@${OLD}`);
    assert.equal(run({ fileBody: 'MUSIC_TUNNEL_HOST=a b;c\n' }).at(-1), `death@${OLD}`);
    assert.ok(run({}).includes(`HostKeyAlias=${OLD}`));
});

test('a connection that dies at once is counted, and the count drives the wait (capped at 120 s)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-tunnel-'));
    const fake = path.join(dir, 'ssh');
    fs.writeFileSync(fake, '#!/usr/bin/env bash\nexit 255\n', { mode: 0o755 });
    const state = path.join(dir, 'fails');
    const env = { PATH: process.env.PATH, HOME: dir, MUSIC_TUNNEL_SSH: fake, MUSIC_TUNNEL_ENV_FILE: path.join(dir, 'none'),
        MUSIC_TUNNEL_BACKOFF_BASE: '0', MUSIC_TUNNEL_STATE: state };
    const runOnce = () => { try { execFileSync('bash', [script], { env }); return 0; } catch (e) { return e.status; } };
    assert.equal(runOnce(), 255, "ssh's exit status is passed on");
    assert.equal(fs.readFileSync(state, 'utf8').trim(), '1');
    runOnce(); runOnce();
    assert.equal(fs.readFileSync(state, 'utf8').trim(), '3');
    fs.writeFileSync(state, 'junk');
    runOnce();
    assert.equal(fs.readFileSync(state, 'utf8').trim(), '1', 'an unreadable count starts again');
    fs.rmSync(dir, { recursive: true, force: true });
    const src = fs.readFileSync(script, 'utf8');
    assert.match(src, /\[ "\$lived" -ge 60 \]/, 'a minute up resets the count');
    assert.match(src, /\[ "\$delay" -gt 120 \] && delay=120/);
});
