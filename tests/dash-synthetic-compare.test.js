// Reliability phase 3: the synthetic dashboard comparison (scripts/ci/dash-synthetic-compare.mjs), the staging offline
// fixture (core/offline-fixture.js) and scripts/dash-flip-check.sh reading the synthetic evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { templateOf, linksIn, apiLiteralsIn, shapeOf, compareAnswers, signedSid, ACTION_WORDS } from '../scripts/ci/dash-synthetic-compare.mjs';

const G = '123456789012345678';

test('templates never carry ids or queries', () => {
    assert.equal(templateOf(`/manage/${G}/streams?tab=2`, [G]), '/manage/:guildId/streams');
    assert.equal(templateOf('/super-admin/users/365905620060340224'), '/super-admin/users/:id');
    assert.equal(templateOf('/docs/guides/12'), '/docs/guides/:n');
    assert.equal(templateOf(`/manage/${G}?page=protection-settings&x=1`, [G]), '/manage/:guildId?page=protection-settings');
    assert.deepEqual(linksIn(`<a href="/manage/${G}?page=leveling&amp;tab=2">x</a><a href="/manage/${G}?page=reset">x</a>`),
        [`/manage/${G}?page=leveling`, `/manage/${G}`]);
    assert.equal(templateOf('/x/media/636ab1f4920060d7/file'), '/x/media/:hex/file');
});

test('only same-origin GET pages are followed, never actions or assets', () => {
    const html = `<a href="/manage/${G}/streams">x</a><a href="/logout">x</a><a href="/auth/discord">x</a>
        <a href="/manage/${G}/streams/delete/5">x</a><a href="https://example.com/a">x</a><a href="//cdn/x">x</a>
        <a href="/img/logo.png">x</a><a href="/css/app.css">x</a><a href="/docs/?q=1#top">x</a><a href="/servers/">x</a>`;
    assert.deepEqual(linksIn(html).sort(), [`/manage/${G}/streams`, '/docs', '/servers'].sort());
    for (const p of ['/logout', '/auth/discord/callback', '/x/delete', '/x/toggle', '/api/x/sync', '/downloads/studio']) assert.match(p, ACTION_WORDS, p);
    for (const p of ['/manage/1/links', '/docs/getting-started', '/servers', '/manage/1/leveling']) assert.doesNotMatch(p, ACTION_WORDS, p);
});

test('api literals from inline scripts, with the page guild filled in', () => {
    const html = "fetch('/api/guilds/' + id); fetch(`/api/guilds/${guildId}/channels`); fetch('/api/user/me'); fetch(`/api/x/${a}/${b}`); fetch('/api/guilds/1/reset')";
    assert.deepEqual(apiLiteralsIn(html, G).sort(), [`/api/guilds/${G}/channels`, '/api/user/me', '/api/guilds'].sort());
    assert.deepEqual(apiLiteralsIn(html, null).sort(), ['/api/user/me', '/api/guilds'].sort());
});

test('body shape: titles, element counts within tolerance, JSON keys', () => {
    const page = (n, title = 'Streams | CertiFried') => `<html><title>${title}</title><form></form>${'<input>'.repeat(n)}<h1>a</h1></html>`;
    const h = (body, status = 200) => ({ status, type: 'text/html; charset=utf-8', body });
    assert.equal(compareAnswers(h(page(40)), h(page(41))).outcome, 'match', 'a csrf token or a clock does not count');
    assert.equal(compareAnswers(h(page(40)), h(page(10))).outcome, 'shape');
    assert.equal(compareAnswers(h(page(4)), h(page(4, 'Error | CertiFried'))).outcome, 'shape');
    assert.equal(compareAnswers(h(page(4)), h(page(4), 500)).outcome, 'status');
    assert.equal(compareAnswers({ status: 302, location: '/login' }, { status: 302, location: '/dashboard' }).outcome, 'redirect');
    assert.equal(compareAnswers({ status: 302, location: '/login' }, { status: 302, location: '/login' }).outcome, 'match');
    const j = (o) => ({ status: 200, type: 'application/json', body: JSON.stringify(o) });
    assert.equal(compareAnswers(j({ a: 1, b: 2 }), j({ b: 3, a: 4 })).outcome, 'match');
    assert.equal(compareAnswers(j({ a: 1 }), j({ a: 1, error: 'x' })).outcome, 'shape');
    assert.equal(compareAnswers({ error: 'timeout' }, j({})).outcome, 'error');
    assert.equal(compareAnswers(h(page(4)), { status: 200, type: 'application/json', body: '{}' }).outcome, 'type');
    assert.deepEqual(shapeOf('[1,2,3]', 'application/json'), { kind: 'json-array', len: 3 });
});

test('the session cookie is what express-session signs (cookie-signature)', () => {
    const secret = 'unit-test-secret';
    const v = decodeURIComponent(signedSid('abc', secret));
    const mac = crypto.createHmac('sha256', secret).update('abc').digest('base64').replace(/=+$/, '');
    assert.equal(v, `s:abc.${mac}`);
});

test('offline fixture: loaded only in offline mode, only from a file that exists', async () => {
    process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
    const { loadOfflineFixture } = await import('../core/offline-fixture.js');
    const { Client, GatewayIntentBits } = await import('discord.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-fixture-'));
    const now = new Date().toISOString();
    const fx = {
        user: { id: '1000000000000000001', username: 'CertiFried (staging)', discriminator: '0', bot: true },
        applicationId: '1000000000000000001',
        guilds: [{
            id: G, name: 'Fixture', owner_id: '365905620060340224', features: [], member_count: 3, unavailable: false,
            roles: [{ id: G, name: '@everyone', permissions: '0', position: 0, color: 0, hoist: false, managed: false, mentionable: false, flags: 0 }],
            channels: [{ id: '123456789012345679', type: 0, name: 'general', guild_id: G, position: 0, permission_overwrites: [] }],
            threads: [], emojis: [], stickers: [],
            me: { user: { id: '1000000000000000001', username: 'CertiFried (staging)', bot: true }, roles: [], joined_at: now },
            owner: { user: { id: '365905620060340224', username: 'synthetic' }, roles: [], joined_at: now },
        }],
    };
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'offline-fixture.json'), JSON.stringify(fx));
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    try {
        assert.equal(loadOfflineFixture(client, { env: {}, cwd: dir }), 0, 'never outside offline mode');
        assert.equal(loadOfflineFixture(client, { env: { CF_OFFLINE_MODE: '1' }, cwd: os.tmpdir() }), 0, 'no file, nothing');
        assert.equal(loadOfflineFixture(client, { env: { CF_OFFLINE_MODE: '1' }, cwd: dir }), 1);
        const g = client.guilds.cache.get(G);
        assert.equal(g.name, 'Fixture');
        assert.equal(g.channels.cache.size, 1);
        assert.equal(g.members.me?.id, '1000000000000000001');
        assert.equal(client.user?.username, 'CertiFried (staging)');
    } finally { client.destroy(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('dash-flip-check.sh: a clean synthetic run of the production commit is evidence; a mismatch or another commit is not', () => {
    const jqOk = spawnSync('jq', ['--version']).status === 0;
    if (!jqOk) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-flip-'));
    try {
        fs.mkdirSync(path.join(dir, 'scripts'));
        fs.mkdirSync(path.join(dir, 'logs', 'dashboard'), { recursive: true });
        fs.copyFileSync(new URL('../scripts/dash-flip-check.sh', import.meta.url), path.join(dir, 'scripts', 'dash-flip-check.sh'));
        const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();
        git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x'); git('tag', '-a', 'prod-20990101-000000', '-m', 'p');
        const sha = git('rev-parse', 'HEAD');
        const run = (routes = '') => spawnSync('bash', [path.join(dir, 'scripts', 'dash-flip-check.sh'), '2000-01-01T00:00:00Z', routes], { encoding: 'utf8' });
        let r = run();
        assert.equal(r.status, 1, 'no evidence at all');
        assert.match(r.stdout, /too little evidence/);
        const line = (o) => JSON.stringify({ at: new Date().toISOString(), source: 'synthetic', sha, primary: { status: 200 }, shadow: { status: 200 }, ...o }) + '\n';
        fs.writeFileSync(path.join(dir, 'logs', 'dash-synthetic.log'), line({ path: '/manage/:guildId', outcome: 'match' }) + line({ path: '/docs', outcome: 'shape' }));
        r = run();
        assert.equal(r.status, 0, r.stdout);
        assert.equal(run('/manage').status, 0);
        r = run('/manage,/super-admin');
        assert.equal(r.status, 1);
        assert.match(r.stdout, /no synthetic match for \/super-admin/);
        fs.appendFileSync(path.join(dir, 'logs', 'dash-synthetic.log'), line({ path: '/servers', outcome: 'status', shadow: { status: 500 } }));
        r = run();
        assert.equal(r.status, 1);
        assert.match(r.stdout, /status \/servers bot=200 dash=500/);
        fs.writeFileSync(path.join(dir, 'logs', 'dash-synthetic.log'), line({ path: '/manage/:guildId', outcome: 'match', sha: 'f'.repeat(40) }));
        assert.equal(run().status, 1, 'a run of another commit proves nothing about production');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
