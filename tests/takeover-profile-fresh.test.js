/**
 * The profile of a server on "Replace other bots" (core/takeover-profile.js and its section of the page).
 *
 * Seen on a real server: "Proposed. Read ? messages across ? channels." over an empty "What it found". The row
 * behind it was no reading at all: the form keeps its questions in the same table and makes the row when there
 * is none, with an empty profile. So:
 *   - a row with no reading in it is "no profile yet";
 *   - a reading that is older than the newest finished scan is read again when the scan ends, unless a person
 *     approved it (then the page says a newer scan exists);
 *   - the page never prints "?" where a number belongs, and says in one sentence when a reading found nothing.
 *
 * No database: pool.execute is a fake. The page runs in a small DOM.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { getProfile, refreshAfterScan } from '../core/takeover-profile.js';

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const G = '100000000000000001';
const settle = () => new Promise((r) => setTimeout(r, 20));

const field = (value, evidence = 'Read from the history.') => ({ value, confidence: 'high', evidence });
const reading = (over = {}) => ({
    guildId: G, guildName: 'A server',
    streamers: field([]), panels: field([]), selfAssignChannel: field(null), customCommands: field([]), birthdayRole: field(null),
    platformEmoji: field([]), roleHygiene: field({ duplicates: [], empty: [] }),
    stats: { messagesRead: 1234, channelsRead: 12 }, ...over,
});

let row = null;
let wrote = [];
function table(next) {
    row = next;
    wrote = [];
    pool.execute = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ');
        if (/^SELECT data, status, derived_at/.test(q)) {
            assert.match(q, /MAX\(s\.finished_at\) FROM guild_scans s WHERE s\.guild_id = t\.guild_id AND s\.status = 'complete'\) > t\.derived_at AS stale/,
                'older than the newest scan that finished, not one that is running or failed');
            return [row ? [row] : []];
        }
        if (/INTO takeover_profiles/.test(q)) { wrote.push(params); return [{ affectedRows: 1 }]; }
        return [[]];
    };
}
const stored = (data, { status = 'proposed', stale = 0 } = {}) => ({ data: typeof data === 'string' ? data : JSON.stringify(data), status, derived_at: '2026-01-01T00:00:00Z', approved_by: null, approved_at: null, stale });

test('a row with no reading in it is no profile', async () => {
    table(null);
    assert.equal(await getProfile(G), null);
    // The row the form makes to keep its questions in: an empty profile, status "proposed".
    table(stored('{}'));
    assert.equal(await getProfile(G), null, 'this was shown as a proposed profile with "?" for its numbers');
    table(stored({}, { status: 'approved' }));
    assert.equal(await getProfile(G), null, 'and an approved one of these gave the plan an approved profile with nothing in it');
    table({ ...stored('{}'), data: {} });
    assert.equal(await getProfile(G), null, 'also when the driver hands the column over as an object');

    table(stored(reading()));
    const p = await getProfile(G);
    assert.deepEqual([p.status, p.stale, p.stats.messagesRead], ['proposed', false, 1234]);
    table(stored(reading(), { stale: 1 }));
    assert.equal((await getProfile(G)).stale, true);
});

test('after a scan: a reading older than it is read again, an approved one is left for a person', async () => {
    const guild = {
        id: G, name: 'A server', memberCount: 0,
        channels: { cache: new Collection(), fetch: async () => new Collection() },
        roles: { cache: new Collection(), everyone: { id: G } },
        members: { cache: new Collection(), me: { id: '1', permissions: { has: () => true } }, fetch: async () => new Collection() },
        emojis: { cache: new Collection() },
    };
    table(null);
    assert.equal(await refreshAfterScan(guild), 'no profile');
    table(stored('{}', { stale: 1 }));
    assert.equal(await refreshAfterScan(guild), 'no profile', 'the form\'s row is not a reading to bring up to date');
    table(stored(reading()));
    assert.equal(await refreshAfterScan(guild), 'up to date');
    table(stored(reading(), { status: 'approved', stale: 1 }));
    assert.equal(await refreshAfterScan(guild), 'approved: left for a person', 'reading it again would take the approval away');
    assert.equal(wrote.length, 0, 'nothing was written in any of these');

    table(stored(reading(), { stale: 1 }));
    assert.equal(await refreshAfterScan(guild), 'read again');
    assert.equal(wrote.length, 1, 'the new reading is stored');
    const fresh = JSON.parse(wrote[0].find((v) => typeof v === 'string' && v.startsWith('{')));
    assert.equal(typeof fresh.stats.messagesRead, 'number');
    assert.equal(typeof fresh.stats.channelsRead, 'number', 'a reading always has its numbers');

    // The scan calls it when it is marked complete, and a failure there does not fail the scan.
    const analyzer = read('core/guild-analyzer.js');
    const done = analyzer.slice(analyzer.indexOf("SET status = 'complete', finished_at = NOW()"));
    assert.match(done.slice(0, 900), /try \{\s*const \{ refreshAfterScan \} = await import\('\.\/takeover-profile\.js'\);\s*const did = await refreshAfterScan\(guild\);[\s\S]*?\} catch \(err\) \{\s*logger\.warn\(/);
});

// ── the page ──

async function page({ profile, forbidden = false }) {
    const { parseHTML } = await import('linkedom');
    const view = read('dashboard/views/partials/manage/takeover.ejs');
    const script = view.slice(view.lastIndexOf('<script>') + 8, view.lastIndexOf('</script>'));
    const html = view.slice(view.indexOf('</style>') + 8, view.lastIndexOf('<script>')).replace(/<%[\s\S]*?%>/g, 'x');
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    const asked = [];
    const answer = (url) => {
        const p = url.split('/takeover')[1];
        if (p === '/') return { isOwner: true, scanning: true, scan: { status: 'complete', pct: 100, channels_done: 1, channels_total: 1, messages_scanned: 3 }, bots: [] };
        if (p === '/plan') return { steps: [], actionable: [], summary: { counts: {} } };
        if (p === '/profile') return { profile, review: [], roles: [] };
        if (p === '/catalogue') return { items: [] };
        if (p === '/questionnaire') return null;
        throw new Error('not in this test');
    };
    const fetch = async (url) => {
        asked.push(url.split('/takeover')[1]);
        if (forbidden) return { ok: false, status: 403, json: async () => ({ error: 'Bot is not in this server', code: 'bot_not_in_server' }) };
        try { const b = answer(url); return { ok: true, status: 200, json: async () => b }; } catch (err) { return { ok: false, status: 500, json: async () => ({ error: err.message }) }; }
    };
    const timers = { set: 0, cleared: 0 };
    vm.runInNewContext(script, {
        window, document, fetch, console, navigator: {}, CFDialog: { ask: async () => true }, setTimeout,
        setInterval: () => { timers.set++; return 1; }, clearInterval: () => { timers.cleared++; },
    });
    await settle();
    return { $: (q) => document.querySelector(q), text: (q) => (document.querySelector(q)?.textContent ?? '').replace(/\s+/g, ' ').trim(), asked, timers };
}

test('the page: the numbers of a reading are numbers, or are not there', async () => {
    const full = await page({ profile: { ...reading({ streamers: field([{ platform: 'twitch', username: 'somebody' }]) }), status: 'proposed' } });
    assert.match(full.text('#toProfile'), /Read 1,234 message\(s\) across 12 channel\(s\)\./);
    assert.match(full.text('#toProfile'), /What it found/);
    assert.match(full.text('#toProfile'), /twitch\/somebody/);
    assert.equal(full.$('#cfk-to-profile-none'), null);
    assert.equal(full.$('#cfk-to-profile-stale'), null);

    // A reading from before the numbers were kept: no sentence about them, and no "?".
    for (const stats of [undefined, {}, { messagesRead: null, channelsRead: 12 }, { messagesRead: '', channelsRead: '' }]) {
        const p = await page({ profile: { ...reading({ stats, streamers: field([{ platform: 'twitch', username: 'somebody' }]) }), status: 'proposed' } });
        assert.doesNotMatch(p.text('#toProfile .to-qsum'), /\?/, JSON.stringify(stats));
        assert.doesNotMatch(p.text('#toProfile .to-qsum'), /Read .* message/, 'half a sentence is not printed either');
    }
    assert.match((await page({ profile: { ...reading({ stats: { messagesRead: 0, channelsRead: 3 } }), status: 'proposed' } })).text('#toProfile'), /Read 0 message\(s\) across 3 channel\(s\)\./, 'nought is a number');
});

test('the page: a reading that found nothing says so in one sentence', async () => {
    const p = await page({ profile: { ...reading({ streamers: field([], 'No go-live posts were found. Not everything was read: 2 channel(s) could not be opened.') }), status: 'proposed' } });
    assert.equal(p.text('#cfk-to-profile-none .to-qa'), 'The reading found nothing to carry over: no streamer, no role panels, no custom commands and no spare roles.');
    assert.match(p.text('#cfk-to-profile-none'), /Not everything was read: 2 channel\(s\) could not be opened\./, 'with what the reading could not cover');
    assert.doesNotMatch(p.text('#toProfile'), /What it found/, 'no heading over an empty list');
    assert.doesNotMatch(p.text('#toProfile'), /Streamer|Role panels|Spare roles/, 'and no rows of dashes');
});

test('the page: a scan newer than the reading is said, with what to do', async () => {
    const proposed = await page({ profile: { ...reading(), status: 'proposed', stale: true } });
    assert.match(proposed.text('#cfk-to-profile-stale'), /^The server was scanned after this was read, so this may be out of date\. Press "Read it again" to bring it up to date\.$/);
    const approved = await page({ profile: { ...reading(), status: 'approved', stale: true } });
    assert.match(approved.text('#cfk-to-profile-stale'), /It will need to be approved again\.$/);
});

test('the page: no reading is "No profile yet"', async () => {
    const p = await page({ profile: null });
    assert.match(p.text('#toProfile'), /^No profile yet\./);
    assert.doesNotMatch(p.text('#toProfile'), /\?|Proposed/);
});

test('the page: a server the bot has left says that, once, and stops asking', async () => {
    const p = await page({ profile: null, forbidden: true });
    const all = p.text('body');
    const said = all.match(/The bot is no longer in this server, so nothing on this page can be loaded or changed\. Add the bot to the server again to go on\. What was saved here is kept for now\./g) ?? [];
    assert.equal(said.length, 1, 'the whole sentence, one time');
    assert.doesNotMatch(all, /Could not load/, 'not seven boxes that each could not load');
    assert.doesNotMatch(all, /Loading/, 'and nothing left waiting');
    assert.equal(p.timers.set, 0, 'the page does not go on asking every three seconds');

    // The answer the page reads: both places that refuse a server the bot is not in say it the same way.
    const auth = read('dashboard/middleware/auth.js');
    assert.equal((auth.match(/res\.status\(403\)\.json\(\{ error: 'Bot is not in this server', code: 'bot_not_in_server' \}\)/g) ?? []).length, 2);
    assert.doesNotMatch(auth, /json\(\{ error: 'Bot is not in this server' \}\)/);
});
