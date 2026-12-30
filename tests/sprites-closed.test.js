/*
 * The sprite tracker, closed on 30 December 2026 (core/sprites-closed.js): its posts become one sentence, /privacy still works on what is
 * stored, and nothing else of it is left. The Fortnite news feed and Fortnite in Game news stay. No database, Discord or network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { POST_TEXT, closeTrackerPosts, deleteTrackerAccounts, exportTrackerAccounts } from '../core/sprites-closed.js';
import closedPages from '../dashboard/routes/closed-pages.js';
import { retiredMessage } from '../core/retired-commands.js';
import { GAME_NEWS_PRESETS } from '../core/game-news-presets.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const G = '100000000000000001', NEWS = '100000000000000005';

/** Tables in memory; null: they are gone. */
function store(tables) {
    const asked = [];
    return { asked, tables, execute: async (sql, params = []) => {
        const q = sql.replace(/\s+/g, ' ').trim(); asked.push(q);
        const t = /(?:FROM|UPDATE) (\w+)/.exec(q)[1], rows = tables?.[t];
        if (!rows) throw Object.assign(new Error(`Table ${t} does not exist`), { code: 'ER_NO_SUCH_TABLE' });
        const only = (r) => (/WHERE discord_user_id = \?/.test(q) ? r.discord_user_id === params[0] : /WHERE (account_id|sprite_account_id) = \?/.test(q) ? (r.account_id ?? r.sprite_account_id) === params[0]
            : true)
            && (!/broken <> \?/.test(q) || r.broken !== params.at(-1));
        if (q.startsWith('SELECT')) return [rows.filter(only).map((r) => ({ ...r, id: r.id ?? r.sprite_account_id }))];
        if (q.startsWith('DELETE')) { const gone = rows.filter(only); tables[t] = rows.filter((r) => !gone.includes(r)); return [{ affectedRows: gone.length }]; }
        const row = rows.find((r) => r.id === params.at(-1));
        assert.match(q, /^UPDATE epic_sprite_discord_embeds SET broken = \? WHERE id = \?$/, 'nothing else is ever written');
        row.broken = params[0];
        return [{ affectedRows: 1 }];
    } };
}
function discord({ fails = {} } = {}) {
    const edits = [];
    const channel = { id: NEWS, guildId: G, messages: { fetch: async (id) => { if (fails[id]) throw Object.assign(new Error('no'), { code: fails[id] }); return { edit: async (m) => edits.push([id, m]) }; } } };
    const guild = { id: G, channels: { fetch: async () => channel, cache: new Map([[NEWS, channel]]) } };
    channel.guild = guild;
    const client = { guilds: { cache: new Map([[G, guild]]) }, channels: { fetch: async () => channel, cache: new Map([[NEWS, channel]]) } };
    return { edits, clientFor: () => client };
}
const world = () => ({
    epic_sprite_discord_embeds: ['11', '12', '13'].map((m, i) => ({ id: i + 1, guild_id: G, channel_id: NEWS, message_id: m, sprite_account_id: 'acc', broken: 0 })),
});

test('each tracker post becomes one sentence, once', async () => {
    const db = store(world()), { clientFor, edits } = discord({ fails: { 12: 10008, 13: 500 } });
    assert.equal(await closeTrackerPosts({ db, clientFor }), 2);
    assert.deepEqual(edits, [['11', { content: POST_TEXT, embeds: [], components: [], attachments: [], allowedMentions: { parse: [] } }]]);
    assert.doesNotMatch(POST_TEXT, /http|sprites\b/);
    assert.deepEqual(db.tables.epic_sprite_discord_embeds.map((e) => e.broken), [2, 2, 0], 'a deleted post is done, one Discord did not answer for is tried again');
    assert.deepEqual([await closeTrackerPosts({ db, clientFor }), edits.length], [0, 1]);
});

const MINE = '100000000000000011';
const kept = () => ({
    epic_sprite_discord_links: [{ discord_user_id: MINE, sprite_account_id: 'acc' }, { discord_user_id: '9', sprite_account_id: 'other' }],
    epic_sprite_accounts: ['acc', 'other'].map((account_id) => ({ account_id, display_name: 'Hazel', state_json: '{"a":1}', refresh_token_enc: 'SECRET' })),
    epic_sprite_buyback: [{ account_id: 'acc', variant_name: 'x' }], epic_sprite_events: [{ account_id: 'acc' }, { account_id: 'other' }],
    epic_sprite_discord_embeds: [{ id: 1, guild_id: G, channel_id: NEWS, message_id: '11', sprite_account_id: 'acc', broken: 0 }],
});

test('/privacy hands out and deletes what a member linked, from the database alone', async () => {
    const db = store(kept());
    const [mine, ...more] = await exportTrackerAccounts(MINE, db);
    assert.deepEqual([mine.display_name, mine.collection, mine.buy_back_list.length, more.length], ['Hazel', { a: 1 }, 1, 0]);
    assert.ok(!db.asked.some((q) => /\*|_enc|password/.test(q)), 'the sign-in is not even read');
    const { clientFor, edits } = discord();
    const deleted = await deleteTrackerAccounts(MINE, { db, clientFor });
    assert.deepEqual(deleted, { epic_sprite_events: 1, epic_sprite_buyback: 1, epic_sprite_discord_embeds: 1, epic_sprite_accounts: 1, epic_sprite_discord_links: 1 });
    assert.equal(edits.length, 1, 'their post says no more than that it is closed');
    assert.deepEqual([db.tables.epic_sprite_accounts.map((a) => a.account_id), db.tables.epic_sprite_events.length], [['other'], 1]);
});

test('after the tables are gone all of it does nothing', async () => {
    const db = store(null), { clientFor } = discord();
    assert.equal(await closeTrackerPosts({ db, clientFor }), 0);
    assert.deepEqual([await exportTrackerAccounts(MINE, db), await deleteTrackerAccounts(MINE, { db, clientFor })], [[], {}]);
});

test('old addresses answer with a short page or JSON, and 410', async () => {
    const app = express();
    app.set('views', path.join(ROOT, 'dashboard/views')); app.set('view engine', 'ejs');
    app.use(closedPages, (req, res) => res.send('on'));
    const s = app.listen(0, '127.0.0.1'); await new Promise((r) => s.once('listening', r));
    const get = (p, o) => fetch(`http://127.0.0.1:${s.address().port}${p}`, o);
    try {
        for (const p of ['/sprites', '/sprites/u/abc', '/sprites/img/a.png']) {
            const r = await get(p, { headers: { accept: 'text/html,*/*' } }), html = await r.text();
            assert.equal(r.status, 410, p);
            assert.match(html, /The sprite tracker was closed on 30 December 2026\./);
            assert.doesNotMatch(html, /href="\/sprites/);
        }
        for (const [p, o] of [['/api/public/sprites/catalog', { headers: { accept: 'text/html' } }], ['/sprites/resync', { method: 'POST' }], ['/sprites', { headers: { accept: 'application/json' } }]]) {
            const r = await get(p, o);
            assert.deepEqual([r.status, (await r.json()).error], [410, 'The sprite tracker was closed on 30 December 2026.'], p);
        }
        assert.equal(await (await get('/spritesheet')).text(), 'on', 'nothing else is caught');
    } finally { s.close(); }
});

test('nothing else is left: no other code reads the tables or the sign-ins, asks Epic for an account, or leads to the tracker', () => {
    const found = [];
    const walk = (at) => {
        for (const e of fs.readdirSync(path.join(ROOT, at), { withFileTypes: true })) {
            if (['node_modules', 'dist', 'vendor'].includes(e.name)) continue;
            const f = at === '.' ? e.name : `${at}/${e.name}`;
            if (e.isDirectory()) { if (at !== '.' || ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils'].includes(e.name)) walk(f); continue; }
            if (!/\.(?:js|mjs|cjs|ejs|html|css)$/.test(e.name)) continue;
            const s = read(f);
            if (/\b(?:FROM|INTO|UPDATE|JOIN) epic_sprite_/.test(s) && f !== 'core/sprites-closed.js') found.push(`${f}: reads a table`);
            if (/device_secret_enc|account-public-service|deviceAuth/.test(s) && f !== 'core/sprites-closed.js') found.push(`${f}: Epic`);
            if (/["'`(]\/sprites(?:["'`/?#)]|$)/m.test(s) && f !== 'dashboard/routes/closed-pages.js') found.push(`${f}: leads to /sprites`);
        }
    };
    walk('.');
    assert.deepEqual(found, []);
    assert.ok(!fs.existsSync(path.join(ROOT, 'dashboard/public/sprites')));
    // What stays: the news feed and Game news.
    assert.ok(GAME_NEWS_PRESETS.some((p) => p.key === 'fortnite' && p.provider === 'fortnite-news'));
    assert.match(read('index.js'), /^ {2}startFortniteFeedChecker\(client\);/m);
    assert.match(read('dashboard/views/partials/manage/feeds.ejs'), /id="fd-fortnite-title"/);
    assert.match(retiredMessage('/sprites link'), /closed on 30 December 2026/);
    assert.match(read('index.js'), /^ {2}closeTrackerPostsSoon\(\);/m);
});
