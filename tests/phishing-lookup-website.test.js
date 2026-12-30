import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pool from '../utils/db.js';

/*
 * The website runs in processes without the bots, and those never load the scam list. Every lookup on /scams, the link
 * checkers on the dashboard and "dispute this block" went against an empty list: a known scam site got "Not currently
 * flagged", and every dispute was refused. They now ask the database, and say so when it cannot be read.
 */
let LIST;
let ALLOW;
let SITES;
let down = false;
const reads = [];
const writes = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (down) throw new Error('connection lost');
    if (/COUNT\(\*\) AS n FROM phishing_domains/.test(q)) return [[{ n: LIST.length }]];
    if (/FROM phishing_domains WHERE domain IN \(\?\)/.test(q)) { reads.push(args[0]); return [LIST.filter((d) => args[0].includes(d)).map((domain) => ({ domain }))]; }
    assert.doesNotMatch(q, /^SELECT domain FROM phishing_domains$/, 'the website never reads the whole list');
    if (/FROM link_policy_domains WHERE guild_id = '0'/.test(q)) return [ALLOW.map((domain) => ({ domain }))];
    if (/FROM kbd_malicious_sites/.test(q)) return [SITES.map((uri) => ({ uri }))];
    if (/^SELECT COUNT\(\*\) AS n/i.test(q)) return [[{ n: 0 }]];
    if (/^SELECT/i.test(q)) return [[]];
    writes.push({ q, args });
    return [{ affectedRows: 1, insertId: 31 }];
}
pool.execute = answer;
pool.query = answer;

const pdm = await import('../core/phishing-detection-manager.js');
const { checkUrl } = await import('../core/message-threats.js');
const reports = (await import('../core/domain-reports.js')).default;
const { default: scams } = await import('../dashboard/routes/public/scams.js');
const { default: checkurl } = await import('../dashboard/routes/public/checkurl.js');
const kick = await import('../services/certifried-bot/defender/phishing-domains.js');

const app = express();
app.use('/scams', scams);
app.use('/api', checkurl);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (path) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() }; };
after(async () => { server.close(); pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { down = false; reads.length = 0; writes.length = 0; ALLOW = []; SITES = []; LIST = ['evil.example', 'www.old-row.example', 'telegra.ph', 'bit.ly/2zo2ibr']; });

test('the public lookup knows a scam site, by its own name and by the site above it', async () => {
    const hit = await get('/scams/lookup?domain=https://login.evil.example/claim');
    assert.equal(hit.status, 200);
    assert.deepEqual([hit.body.verdict, hit.body.flagged, hit.body.listed_as, hit.body.domains_checked_against], ['flagged', true, 'evil.example', 4]);
    assert.deepEqual(reads[0].filter((n) => !n.startsWith('www.')), ['login.evil.example', 'evil.example'], 'a handful of names, by key');
    assert.equal((await get('/scams/lookup?domain=old-row.example')).body.flagged, true, 'a row stored with www.');
    const fine = await get('/scams/lookup?domain=fine.example');
    assert.deepEqual([fine.body.verdict, fine.body.flagged, fine.body.domains_checked_against], ['unknown', false, 4]);
    assert.equal((await get('/api/checkurl?url=evil.example')).body.verdict, 'flagged');
    assert.equal(pdm.phishingListSize(), 0, 'and keeps nothing in memory');
});

test('a site where anybody can publish: the answer says it depends on the page', async () => {
    const r = (await get('/scams/lookup?domain=https://telegra.ph/some-page')).body;
    assert.deepEqual([r.verdict, r.flagged, r.shared_host], ['unknown', false, true]);
    assert.equal((await get('/scams/lookup?domain=https://bit.ly/2ZO2iBR')).body.listed_as, 'bit.ly/2zo2ibr');
    const out = await checkUrl('https://telegra.ph/some-page');
    assert.match(out.reasons.join(' '), /anybody can publish/);
    assert.doesNotMatch(out.reasons.join(' '), /Not on any list/);
});

test('an approved dispute is honoured here too', async (t) => {
    ALLOW = ['evil.example'];
    t.mock.method(Date, 'now', ((real) => () => real() + 120_000)(Date.now));   // past the minute the allow list is kept
    assert.equal((await pdm.lookupListed('login.evil.example')).listed, null);
    assert.equal((await checkUrl('evil.example')).verdict, 'safe');
    pdm.applyDomainDecision('evil.example', 'unallow');
    assert.equal((await pdm.lookupListed('evil.example')).listed, 'evil.example');
});

test('no list, no answer: never "not flagged"', async () => {
    down = true;
    const r = await get('/scams/lookup?domain=evil.example');
    assert.equal(r.status, 503);
    assert.match(r.body.message, /cannot be read right now/);
    assert.equal((await get('/api/checkurl?url=evil.example')).status, 503);
    assert.match((await checkUrl('evil.example')).title, /Cannot check right now/);
    const out = await reports.submit({ guild: { id: '100000000000000501' }, user: { id: '100000000000000502' }, kind: 'dispute', url: 'evil.example', reason: 'this is my own site, really' });
    assert.deepEqual([out.ok, /cannot be read right now/.test(out.error)], [false, true]);
    assert.equal(await kick.checkDomain('evil.example'), null);
});

test('disputes and reports work from the dashboard, and a report on a shared site is about the page', async () => {
    const guild = { id: '100000000000000501' };
    const send = (userId, kind, url) => reports.submit({ guild, user: { id: userId }, kind, url, reason: 'a good enough reason' });
    const dispute = await send('100000000000000511', 'dispute', 'https://cdn.evil.example/x');
    assert.deepEqual([dispute.ok, dispute.host], [true, 'evil.example']);
    assert.deepEqual(await send('100000000000000512', 'report', 'https://telegra.ph/Fake-Nitro').then((r) => [r.ok, r.host]), [true, 'telegra.ph/fake-nitro']);
    assert.match((await send('100000000000000513', 'report', 'telegra.ph')).error, /full link of the bad page/);
    assert.match((await send('100000000000000514', 'dispute', 'https://telegra.ph/x')).error, /not removed for being on the phishing list/);
    assert.equal(writes.filter((w) => /INSERT INTO scam_reports/.test(w.q)).length, 2);
});

test('the owner blocking a site here does not turn an empty list into a list of one', async () => {
    pdm.applyDomainDecision('just-blocked.example', 'block');
    assert.equal(pdm.phishingListSize(), 0);
    assert.equal((await pdm.lookupListed('evil.example')).listed, 'evil.example', 'the database still answers');
});

test('the Kick managers\' page checks the same way; a site they added themselves counts whatever it is', async () => {
    SITES = ['https://pastebin.com/raw/x', 'bad-kick.example'];
    assert.deepEqual(await kick.checkDomain('https://login.evil.example/'), { blocked: true, matched: 'evil.example', safe: false });
    assert.deepEqual(await kick.checkDomain('telegra.ph'), { blocked: false, matched: null, safe: false });
    assert.deepEqual(await kick.checkDomain('pastebin.com'), { blocked: true, matched: 'pastebin.com', safe: false });
    assert.deepEqual(await kick.checkDomain('youtube.com'), { blocked: false, matched: null, safe: true });
});
