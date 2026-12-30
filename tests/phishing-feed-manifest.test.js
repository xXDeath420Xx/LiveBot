/**
 * Phishing feed upkeep (2026-12-28): the Phishing.Database list moved and was split into parts listed by a manifest,
 * so the old single-file URL 404ed from 2026-12-21. jobs/phishing-list-updater.js now reads the manifest and joins
 * the parts, and the 30-day prune only touches sources that answered, so a feed outage never deletes its list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const db = (await import('../utils/db.js')).default;
const calls = [];
db.execute = async (sql, params) => { calls.push({ sql, params }); return [[{ total_before: 0, total_after: 0, c: 0 }]]; };
db.query = async (sql, params) => { calls.push({ sql, params }); return [{ affectedRows: 0 }]; };

const { parseManifest, updateLists } = await import('../jobs/phishing-list-updater.js');

const MANIFEST = 'https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE/phishing-domains-ACTIVE.manifest.txt';

test('parseManifest: part files beside the manifest, each once, nothing but plain .txt names', () => {
    const parts = parseManifest('a1.txt\na1.txt\n a2.txt \n../evil.txt\nhttps://x.example/b.txt\n\n# note\n', MANIFEST);
    const base = MANIFEST.slice(0, MANIFEST.lastIndexOf('/') + 1);
    assert.deepEqual(parts, [base + 'a1.txt', base + 'a2.txt']);
});

function stubFetch(routes) {
    globalThis.fetch = async (url) => {
        const body = routes[url];
        if (body === undefined) return { ok: false, status: 404, text: async () => '404: Not Found' };
        return { ok: true, status: 200, text: async () => body };
    };
}

test('a split feed is fetched part by part and joined; the prune covers only sources that answered', async () => {
    const base = MANIFEST.slice(0, MANIFEST.lastIndexOf('/') + 1);
    stubFetch({
        [MANIFEST]: 'p1.txt\np1.txt\np2.txt\n',
        [base + 'p1.txt']: 'bad-one.example\nbad-two.example\n',
        [base + 'p2.txt']: 'bad-three.example\n',
        // discord-antiscam answers; discord-phishing-links is down (no route = 404)
        'https://raw.githubusercontent.com/Discord-AntiScam/scam-links/main/list.txt': 'scam-four.example\n',
    });
    calls.length = 0;
    await updateLists();
    const insert = calls.find((c) => /INSERT INTO phishing_domains/.test(c.sql));
    assert.ok(insert, 'domains were written');
    const written = insert.params.filter((_, i) => i % 2 === 0);
    for (const d of ['bad-one.example', 'bad-two.example', 'bad-three.example', 'scam-four.example']) assert.ok(written.includes(d), d);
    const prune = calls.find((c) => /last_seen_at < DATE_SUB/.test(c.sql));
    assert.ok(prune, 'the prune ran');
    assert.match(prune.sql, /source IN \(\?\)/);
    assert.deepEqual([...prune.params[0]].sort(), ['discord-antiscam', 'phishing-database'], 'the feed that was down is not pruned');
});

test('a manifest whose part is missing fails that source instead of writing half a list', async () => {
    const base = MANIFEST.slice(0, MANIFEST.lastIndexOf('/') + 1);
    stubFetch({ [MANIFEST]: 'p1.txt\np2.txt\n', [base + 'p1.txt']: 'only-half.example\n' });
    calls.length = 0;
    await updateLists();
    assert.equal(calls.some((c) => /INSERT INTO phishing_domains/.test(c.sql)), false, 'nothing written');
    assert.equal(calls.some((c) => /last_seen_at < DATE_SUB/.test(c.sql)), false, 'nothing pruned');
});

test('home page scam count: read from the table (plus the Kick list) and cached for 10 minutes', async () => {
    const { scamDomainCount, _resetScamCountCache } = await import('../core/scam-domain-count.js');
    _resetScamCountCache();
    let n = 0;
    const fake = { execute: async (sql) => { n++; return [[{ c: /kbd_malicious_sites/.test(sql) ? 2 : 431579 }]]; } };
    assert.equal(await scamDomainCount(fake, 1_000_000), 431581);
    assert.equal(await scamDomainCount(fake, 1_000_000 + 9 * 60 * 1000), 431581);
    assert.equal(n, 2, 'second read came from the cache');
    await scamDomainCount(fake, 1_000_000 + 11 * 60 * 1000);
    assert.equal(n, 4, 're-read after 10 minutes');
});

test('a domain already marked this week is not written again', async () => {
    const { SEEN_REFRESH_DAYS } = await import('../jobs/phishing-list-updater.js');
    const base = MANIFEST.slice(0, MANIFEST.lastIndexOf('/') + 1);
    stubFetch({ [MANIFEST]: 'p1.txt\n', [base + 'p1.txt']: 'bad-one.example\n' });
    calls.length = 0;
    await updateLists();
    const sql = calls.find((c) => /INSERT INTO phishing_domains/.test(c.sql)).sql.replace(/\s+/g, ' ');
    assert.ok(SEEN_REFRESH_DAYS >= 1 && SEEN_REFRESH_DAYS <= 15, 'well inside the 30-day prune');
    assert.match(sql, /last_seen_at = IF\(last_seen_at >= NOW\(\) - INTERVAL 7 DAY, last_seen_at, NOW\(\)\)/);
    // MariaDB applies these in order, so source has to be decided while last_seen_at still holds the old mark.
    assert.ok(sql.indexOf('source = IF(') < sql.indexOf('last_seen_at = IF('));
});
