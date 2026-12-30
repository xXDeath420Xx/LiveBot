/*
 * Names of the scam lists that were checked one by one (migration 688): three are allowed although a feed names them, one stays blocked
 * although its feed has dropped it. Run here with the real sync and the real matching, over tables in memory.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { up, down, ALLOWED, BLOCKED } from '../migrations/688_scam_list_names.js';

const DAY = 86_400_000;
const FEED = 'https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE/';
const listed = new Map();   // phishing_domains: name -> { source, seen }
const allowed = new Map();  // link_policy_domains of server '0': name -> note
let now = Date.parse('2026-12-30T00:00:00Z');

const run = async (sql, p = []) => {
    if (/SELECT domain FROM link_policy_domains/.test(sql)) return [[...allowed.keys()].map((domain) => ({ domain }))];
    if (/INSERT INTO link_policy_domains/.test(sql)) { allowed.set(p[0], p[1]); return [{ affectedRows: 1 }]; }
    if (/DELETE FROM link_policy_domains/.test(sql)) { if (allowed.get(p[0]) === p[1]) allowed.delete(p[0]); return [{}]; }
    const own = sql.match(/VALUES \(\?, '([\w-]+)', NOW\(\)\)/);
    if (own) { listed.set(p[0], { source: own[1], seen: now }); return [{}]; }
    if (/INSERT INTO phishing_domains/.test(sql)) {
        for (let i = 0; i < p.length; i += 2) {
            const row = listed.get(p[i]);
            if (!row) listed.set(p[i], { source: p[i + 1], seen: now });
            else if (now - row.seen > 7 * DAY) { row.seen = now; if (row.source !== 'manual') row.source = p[i + 1]; }
        }
        return [{}];
    }
    if (/UPDATE phishing_domains SET source/.test(sql)) { const row = listed.get(p[0]); if (row?.source === 'manual') row.source = 'phishing-database'; return [{}]; }
    if (/DELETE FROM phishing_domains WHERE domain IN/.test(sql)) { for (const d of p.flat()) listed.delete(d); return [{ affectedRows: 0 }]; }
    if (/DELETE FROM phishing_domains WHERE last_seen_at/.test(sql)) {
        for (const [d, r] of listed) if (now - r.seen > 30 * DAY && r.source !== 'manual' && p[0].includes(r.source)) listed.delete(d);
        return [{ affectedRows: 0 }];
    }
    if (/SELECT domain FROM phishing_domains/.test(sql)) return [[...listed.keys()].map((domain) => ({ domain }))];
    if (/COUNT\(\*\)/.test(sql)) return [[{ total_before: 0, total_after: 0 }]];
    throw new Error(`not expected here: ${sql}`);
};
pool.execute = run; pool.query = run;
const { updateLists } = await import('../jobs/phishing-list-updater.js');
const { default: PhishingDetectionManager, phishingLookup } = await import('../core/phishing-detection-manager.js');

// What the feeds say: three wrong names, and names nobody asked to change. yotpo.com is not on them any more.
const UNTOUCHED = ['name.com', 'edugl2394846.sitebuilder.name.com', 'getpocket.com', 'totalav.com', 'genspark.ai', 'kpfu.ru'];
const answers = {
    [`${FEED}phishing-domains-ACTIVE.manifest.txt`]: 'p1.txt\n',
    [`${FEED}p1.txt`]: ['asurion.com', 'www.lifeatspotify.com', 'bad.example', ...UNTOUCHED].join('\n'),
    'https://raw.githubusercontent.com/nikolaischunk/discord-phishing-links/main/domain-list.json': JSON.stringify({ domains: ['nitrokey.com', 'nitro-gift.example'] }),
    'https://raw.githubusercontent.com/Discord-AntiScam/scam-links/main/list.txt': 'totalav.com\n',
};
globalThis.fetch = async (url) => ({ ok: url in answers, status: url in answers ? 200 : 404, text: async () => answers[url] ?? '' });
const load = () => new PhishingDetectionManager(null).loadDomains({ force: true });

test('before: the feeds name all of them, and yotpo.com is left over from its feed', async () => {
    await updateLists();
    listed.set('yotpo.com', { source: 'phishing-database', seen: now - 24 * DAY });
    await load();
    for (const d of [...Object.keys(ALLOWED), ...BLOCKED, ...UNTOUCHED]) assert.equal(phishingLookup(d), d);
});

test('the three stay allowed and yotpo.com stays blocked, also after 40 days of syncs', async () => {
    await up(pool);
    await up(pool);   // twice does no harm
    await load();
    for (let day = 0; day <= 40; day += 8) {
        for (const d of Object.keys(ALLOWED)) assert.deepEqual([phishingLookup(d), phishingLookup(`www.${d}`), phishingLookup(`shop.${d}`), listed.has(d)], [null, null, null, false], `${d}, day ${day}`);
        assert.deepEqual([phishingLookup('yotpo.com'), phishingLookup('em.yotpo.com')], ['yotpo.com', 'yotpo.com'], `day ${day}`);
        now += 8 * DAY;
        await updateLists();
        await load();
    }
    for (const d of [...UNTOUCHED, 'bad.example', 'nitro-gift.example']) assert.equal(phishingLookup(d), d, 'nothing else changes');
    assert.equal(phishingLookup('nitrokey.com.evil.example'), null);
    assert.equal(phishingLookup('login-nitrokey.com'), null, 'control: a name of its own is not covered by the allowance, and not on a list either');
});

test('each allowed name says why and when it was checked, and fits its column', () => {
    assert.deepEqual([...allowed.keys()].sort(), ['asurion.com', 'lifeatspotify.com', 'nitrokey.com']);
    for (const note of allowed.values()) { assert.match(note, /Checked 2026-12-30\.$/); assert.ok(note.length <= 255); }
});

test('a server can allow yotpo.com for itself', () => {
    const m = new PhishingDetectionManager(null);
    assert.equal(m.isWhitelisted('yotpo.com', { whitelist_domains: '["yotpo.com"]' }), true);
    assert.equal(m.isWhitelisted('yotpo.com', { whitelist_domains: '[]' }), false);
});

test('taken back, the feeds decide again', async () => {
    await down(pool);
    await load();        // the allow list is read again
    now += 31 * DAY;
    await updateLists();
    await load();
    for (const d of Object.keys(ALLOWED)) assert.equal(phishingLookup(d), d);
    assert.equal(phishingLookup('yotpo.com'), null);
});
