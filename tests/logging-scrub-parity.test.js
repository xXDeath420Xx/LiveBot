// The log shipper (ops/logging/config.alloy) scrubs with the same rules as utils/error-tracking-scrub.js.
// This test runs the Alloy stage.replace rules in JS (RE2 subset) and compares them with redactText().
// It also checks the rest of the logging stack config: pinned images, alert rules, generated dashboards.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactText } from '../utils/error-tracking-scrub.js';
import { buildDashboards } from '../ops/logging/dashboards/generate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPS = path.join(ROOT, 'ops/logging');
const alloy = fs.readFileSync(path.join(OPS, 'config.alloy'), 'utf8');

function scrubRules() {
    const block = alloy.slice(alloy.indexOf('// scrub:begin'), alloy.indexOf('// scrub:end'));
    const rules = [];
    for (const m of block.matchAll(/stage\.replace \{\s*expression = `([^`]+)`\s*replace\s*= "([^"]*)"\s*\}/g)) {
        let src = m[1];
        let flags = 'gd';
        if (src.startsWith('(?i)')) { src = src.slice(4); flags += 'i'; }
        rules.push({ re: new RegExp(src, flags), replace: m[2], src: m[1] });
    }
    return rules;
}

/** Alloy stage.replace semantics: every match's capture group 1 is replaced. */
function alloyScrub(line, rules = scrubRules()) {
    let s = line;
    for (const { re, replace } of rules) {
        let out = '';
        let last = 0;
        for (const m of s.matchAll(re)) {
            const [a, b] = m.indices[1] ?? [];
            if (a === undefined) continue;
            out += s.slice(last, a) + replace;
            last = b;
        }
        s = out + s.slice(last);
    }
    return s;
}

// built at runtime so the repository secret scan does not see literal tokens or addresses
const TOKEN = ['MTQwOTkwNDQ0MzEyNTY2NTg3NQ', 'Gabcde', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlc2lnbmF0dXJl'].join('.');
const IP_DOC = [203, 0, 113, 7].join('.');
const IP_FOUR = [1, 2, 3, 4].join('.');
const SAMPLES = [
    `2026-11-21T09:10:24: [ERROR] login failed for someone@example.com from ${IP_DOC}`,
    `token ${TOKEN} leaked`,
    'Authorization: Bearer abcdefghijklmnop and Bot abcdefghijklmnopqrst',
    'posting to https://discord.com/api/webhooks/123/abcDEF?wait=true failed',
    'GET https://id.twitch.tv/oauth2/token?client_secret=shh&code=123 -> 400',
    'password=hunter2 api_key: "abcd1234" session_token=xyz9876',
    'oauth:abcdefghijklmnopqrst connected',
    'redis://user:pw@127.0.0.1:6379 refused',
    'peer 2001:db8:85a3:0:0:8a2e:370:7334 reset',
    `jwt ${JWT} ok`,
    'sha 0123456789abcdef0123456789abcdef0123 blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9w==',
    `version 1.2.3 and 10.0 are not IPs; 4 parts ${IP_FOUR} is`,
    'plain line with nothing to hide',
];

test('the Alloy config has the scrub rules', () => {
    const rules = scrubRules();
    assert.ok(rules.length >= 14, `found ${rules.length} rules`);
    for (const r of rules) assert.ok(!/\(\?<[!=]/.test(r.src), `RE2 has no lookbehind: ${r.src}`);
});

test('Alloy scrub matches redactText on shared rules', () => {
    for (const s of SAMPLES) assert.equal(alloyScrub(s), redactText(s, 1e6), `differs for: ${s}`);
});

test('nothing secret survives the Alloy scrub', () => {
    const all = alloyScrub(SAMPLES.join(' | '));
    for (const leak of ['someone@example.com', IP_DOC, TOKEN, 'abcdefghijklmnop', 'webhooks/123', 'client_secret=shh', 'hunter2', 'abcd1234', 'xyz9876', 'oauth:abcdef', 'user:pw', '2001:db8', 'eyJhbGci', IP_FOUR]) {
        assert.ok(!all.includes(leak), `leaked ${leak}`);
    }
    assert.match(all, /version 1\.2\.3 and 10\.0/);
});

test('nginx request lines lose their query string (log-only rule)', () => {
    const line = '[ip] - - [21/Nov/2026:09:09:57 +0000] "GET /auth/twitch/callback?code=abc123&state=xyz HTTP/2.0" 302 0 "-" "Mozilla" rt=0.010 peer=[ip]';
    const out = alloyScrub(line);
    assert.ok(!out.includes('code=abc123'), out);
    assert.match(out, /"GET \/auth\/twitch\/callback\?\[query\] HTTP\/2\.0" 302/);
    // and the status regex used for status_class still matches
    assert.match(out, /" (?<status>[1-5]\d\d) \d+ "/);
});

test('IPv4-mapped IPv6 is redacted', () => {
    assert.equal(alloyScrub('from ::ffff:10.0.0.1 port 1'), 'from [ip] port 1');
});

test('the files pipeline derives app, stream and vhost from file names', () => {
    const pm2 = /\/(?<app>[^/]+?)-(?<stream>out|error)(?:-\d+)?\.log$/;
    assert.deepEqual({ ...'/logs/certifried-pm2/logs/CertiFriedUtility-out-0.log'.match(pm2).groups }, { app: 'CertiFriedUtility', stream: 'out' });
    assert.deepEqual({ ...'/logs/death-pm2/logs/oregon-trail-activity-error.log'.match(pm2).groups }, { app: 'oregon-trail-activity', stream: 'error' });
    assert.deepEqual({ ...'/logs/certifried-pm2/logs/certifried-stream-error-2.log'.match(pm2).groups }, { app: 'certifried-stream', stream: 'error' });
    const ngx = /\/var\/log\/nginx\/(?:(?<vhost>[^/]+)\.)?(?<kind>access|error)\.log$/;
    assert.equal('/var/log/nginx/certifried-net.access.log'.match(ngx).groups.vhost, 'certifried-net');
    assert.equal('/var/log/nginx/access.log'.match(ngx).groups.vhost, undefined);
    assert.ok(alloy.includes('`/(?P<app>[^/]+?)-(?P<stream>out|error)(?:-\\d+)?\\.log$`'), 'config uses the tested pm2 regex');
});

test('compose pins exact image versions, loopback ports, no host root', () => {
    const compose = fs.readFileSync(path.join(OPS, 'compose.yml'), 'utf8');
    const images = [...compose.matchAll(/image: (\S+)/g)].map((m) => m[1]);
    assert.equal(images.length, 3);
    for (const img of images) assert.match(img, /:v?\d+\.\d+\.\d+$/, `pinned: ${img}`);
    for (const m of compose.matchAll(/ports: \[(.+)\]/g)) assert.match(m[1], /^"127\.0\.0\.1:/, `loopback only: ${m[1]}`);
    assert.match(compose, /user: "1001:1001"/);
    assert.doesNotMatch(compose, /privileged|docker\.sock|network_mode: host/);
    assert.match(compose, /--disable-reporting/);
    const loki = fs.readFileSync(path.join(OPS, 'loki.yaml'), 'utf8');
    assert.match(loki, /retention_period: 720h/);
    assert.match(loki, /reporting_enabled: false/);
});

test('alert rules cover error spikes, crash loops, 5xx and the mail queue', () => {
    const rules = fs.readFileSync(path.join(OPS, 'rules/fake/log-alerts.yaml'), 'utf8');
    for (const a of ['LogErrorRateSpike', 'Pm2CrashLoop', 'Nginx5xxBurst', 'MailQueueGrowing', 'BotLogsSilent']) assert.match(rules, new RegExp(`alert: ${a}\\b`));
    const am = fs.readFileSync(path.join(OPS, 'alertmanager.yml'), 'utf8');
    assert.match(am, /webhook_url_file: \/etc\/alertmanager\/secrets\/discord-webhook\.url/);
    assert.doesNotMatch(am, /discord(?:app)?\.com\/api\/webhooks/);
});

test('dashboards: one per app, unique uids, Loki datasource, valid panels', () => {
    const ds = buildDashboards();
    const uids = ds.map((d) => d.uid);
    assert.equal(new Set(uids).size, uids.length);
    for (const want of ['logs-overview', 'logs-certifried', 'logs-havendock', 'logs-oregon', 'logs-windrose', 'logs-yourmafia', 'logs-nginx', 'logs-mail', 'logs-journal', 'logs-mariadb-slow']) assert.ok(uids.includes(want), want);
    for (const d of ds) {
        assert.ok(d.title.startsWith('Logs: '), d.title);
        const ids = d.panels.map((p) => p.id);
        assert.equal(new Set(ids).size, ids.length, `${d.uid} panel ids unique`);
        for (const p of d.panels) {
            assert.equal(p.datasource.uid, 'loki');
            for (const t of p.targets) {
                assert.ok(t.expr.includes('{'), `${d.uid}/${p.title} has a selector`);
                assert.equal((t.expr.match(/\(/g) ?? []).length, (t.expr.match(/\)/g) ?? []).length, `${d.uid}/${p.title} balanced`);
            }
        }
        assert.doesNotThrow(() => JSON.parse(JSON.stringify(d)));
    }
});
