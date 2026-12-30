import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * The scam wording alert ran in every server with a channel called mod-log, could not be switched off, was mentioned
 * nowhere and ignored the channel a server had chosen for its evidence (audit of 29 December 2026, MOD-32). It has a
 * switch on the Message threats page now, on as before, and goes where the other alerts go.
 */
const G = '100000000000000951';
const TEXT = 'please send payment to me first, then I ship';
let row = null;
let modLog = null;
const writes = [];
async function answer(q, params = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM phishing_config/.test(flat)) return [row ? [row] : []];
    if (/FROM moderation_config/.test(flat)) return [[{ mod_log_channel_id: modLog }]];
    if (/^SELECT/i.test(flat)) return [[]];
    writes.push({ q: flat, params });
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query };
pool.execute = answer;
pool.query = answer;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: scamWords } = await import('../events/antiScamDetection.js');
const { invalidate, saveSettings } = await import('../core/message-threats.js');
const { settingsFrom } = await import('../core/message-threat-logic.js');
const { up } = await import('../migrations/576_scam_words_alert.js');
beforeEach(() => { row = null; modLog = null; writes.length = 0; invalidate(G); });

/** Post a message in a server that has these channels; the names of those that got an alert. */
async function alerted(content, channels = ['mod-log'], options = {}) {
    const m = fakePost(G, { content, ...options });
    const made = channels.map((name, i) => {
        const c = { ...m.channel, id: `30000000000000010${i}`, name, sent: [] };
        m.guild.channels.cache.set(c.id, c);
        return c;
    });
    await scamWords.execute(m);
    assert.equal(m.deleted, false, 'never removes anything');
    return made.filter((c) => c.sent.length).map((c) => c.name);
}

test('on until a server switches it off, also before the database knows the switch', async () => {
    assert.equal(settingsFrom(null).scamWords.enabled, true);
    assert.equal(settingsFrom({ enabled: 1 }).scamWords.enabled, true);
    assert.deepEqual(await alerted(TEXT), ['mod-log'], 'as before');
    row = { scam_words_alert: 0 };
    invalidate(G);
    assert.deepEqual(await alerted(TEXT), []);
});

test('it goes to the evidence channel, else the mod log, else a channel with that name', async () => {
    const channels = ['mod-log', 'evidence', 'staff-room'];
    row = { threat_channel_id: '300000000000000101' };
    modLog = '300000000000000102';
    assert.deepEqual(await alerted(TEXT, channels), ['evidence']);
    row = { alert_channel_id: null };
    invalidate(G);
    assert.deepEqual(await alerted(TEXT, channels), ['staff-room']);
    modLog = null;
    assert.deepEqual(await alerted(TEXT, channels), ['mod-log']);
    assert.deepEqual(await alerted(TEXT, ['chat']), []);
});

test('whole words only: "modern" is not a moderator', async () => {
    assert.deepEqual(await alerted("I'm modern and I'm stafford's cousin"), []);
    assert.deepEqual(await alerted("trust me, I'm a mod here"), ['mod-log']);
});

test('the switch on the page is the one that is saved', async () => {
    const page = fs.readFileSync(new URL('../dashboard/views/partials/manage/message-threats.ejs', import.meta.url), 'utf8');
    assert.match(page, /id="mtWordsEnabled"/);
    assert.match(page, /data-save="words"/);
    const [, column] = page.match(/words: \(\) => \(\{ (\w+): \$\('mtWordsEnabled'\)\.checked \}\)/);
    const saved = await saveSettings(fakePost(G).guild, { [column]: false });
    assert.deepEqual(saved, { ok: true, changed: ['scam_words_alert'], text: '**Scam wording alert**\nAlert on scam wording: on, now off' });
    assert.match(writes[0].q, /INSERT INTO phishing_config \(guild_id, enabled, scam_words_alert\) VALUES \(\?, 0, \?\)/, 'a new row does not switch phishing detection on');
    assert.deepEqual(writes[0].params, [G, 0]);
});

test('the migration adds the column once', async () => {
    let has = false;
    const ran = [];
    const db = { query: async (q) => { if (/information_schema/.test(q)) return [has ? [{ 1: 1 }] : []]; ran.push(q); has = true; return [{}]; } };
    await up(db);
    await up(db);
    assert.equal(ran.length, 1);
    assert.match(ran[0], /ADD COLUMN scam_words_alert TINYINT\(1\) NOT NULL DEFAULT 1/);
});
