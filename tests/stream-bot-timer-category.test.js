import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { streamBotPages } from '../scripts/site-shots/stream-bot-demo.mjs';
import { validateTimer, fireTimer, cleanTimerCategory, categoryMatches, timerView, _resetAllChatLines } from '../core/stream-bot/timers.js';
import { runDueGroups } from '../core/stream-bot/channel-basics/timer-groups.js';

/*
 * "Only while my category is ..." for stream bot timers (core/stream-bot/timers.js, migration 532). DB-free: fireTimer
 * gets faked stream info and sends; the timer group job gets a faked pool. The SQL round trip is in
 * tests/stream-bot-timers.test.js.
 */

const TW = { platform: 'twitch', channelId: '900000001', login: 'maplehollow_tv' };
const KI = { platform: 'kick', channelId: '800000001', login: 'maplehollow' };

function deps(info, over = {}) {
    const sent = [];
    const ran = [];
    return {
        sent, ran,
        targets: [TW, KI],
        streamInfo: async (p) => (typeof info === 'function' ? info(p) : info[p] ?? null),
        render: async (text) => text,
        send: async (m) => { sent.push(m.platform); return true; },
        runAutomation: async (target) => { ran.push(target.platform); return { status: 'running' }; },
        ...over,
    };
}
const timer = (over = {}) => ({ id: 1, message: 'Drop your Fortnite requests', extra_messages: '[]', rotation: 'rotate', next_index: 0, only_live: 0, min_chat_lines: 0, ...over });

test.beforeEach(() => _resetAllChatLines());

test('category is: posts only where the category matches, case-insensitive; a mismatch is skipped with a note', async () => {
    const d = deps({ twitch: { live: true, category: 'fortnite' }, kick: { live: true, category: 'Just Chatting' } });
    const r = await fireTimer(timer({ only_category: 'Fortnite' }), d);
    assert.equal(r.sent, true);
    assert.deepEqual(d.sent, ['twitch']);
    assert.match(r.detail, /kick: category is "Just Chatting"/);
    assert.match(r.detail, /twitch: sent/);
});

test('category is: nowhere matches → nothing posts and the message does not advance', async () => {
    const d = deps({ twitch: { live: true, category: 'Just Chatting' }, kick: { live: true, category: 'Minecraft' } });
    const r = await fireTimer(timer({ only_category: 'Fortnite', next_index: 0, extra_messages: '["Two"]' }), d);
    assert.deepEqual([r.sent, r.nextIndex, d.sent.length], [false, 0, 0]);
    assert.equal(r.detail, 'twitch: category is "Just Chatting"; kick: category is "Minecraft"');
    assert.equal(r.heldByCategory, true);
    // "is" is a whole-name match: "Fortnite" does not match "Fortnite Creative".
    const d2 = deps({ twitch: { live: true, category: 'Fortnite Creative' }, kick: null });
    assert.equal((await fireTimer(timer({ only_category: 'Fortnite' }), d2)).sent, false);
});

test('contains, and several categories separated by |', async () => {
    let d = deps({ twitch: { live: true, category: 'Fortnite Creative' }, kick: { live: true, category: 'Just Chatting' } });
    let r = await fireTimer(timer({ only_category: 'fortnite', only_category_op: 'contains' }), d);
    assert.deepEqual([r.sent, d.sent], [true, ['twitch']]);
    d = deps({ twitch: { live: true, category: 'Fortnite Creative' }, kick: { live: true, category: 'Fortnite' } });
    r = await fireTimer(timer({ only_category: 'Fortnite | FORTNITE CREATIVE' }), d);
    assert.deepEqual([r.sent, d.sent], [true, ['twitch', 'kick']]);
    d = deps({ twitch: { live: true, category: 'Minecraft' }, kick: { live: true, category: 'Just Chatting' } });
    r = await fireTimer(timer({ only_category: 'Fortnite|Minecraft' }), d);
    assert.deepEqual(d.sent, ['twitch']);
});

test('the category cannot be read → skipped (fails closed); a stream with no category is "not set"', async () => {
    let d = deps({}, { streamInfo: async () => { throw new Error('Helix down'); } });
    let r = await fireTimer(timer({ only_category: 'Fortnite' }), d);
    assert.deepEqual([r.sent, d.sent.length], [false, 0]);
    assert.equal(r.detail, 'twitch: could not read the category; kick: could not read the category');
    d = deps({ twitch: null, kick: { live: false, category: '' } });
    r = await fireTimer(timer({ only_category: 'Fortnite' }), d);
    assert.equal(r.detail, 'twitch: could not read the category; kick: category is not set');
    // A synchronous throw from streamInfo is caught too.
    d = deps({}, { streamInfo: () => { throw new Error('boom'); } });
    assert.equal((await fireTimer(timer({ only_category: 'Fortnite' }), d)).sent, false);
});

test('offline: follows the category stream info reports (channel category) unless only while live is on', async () => {
    let d = deps({ twitch: { live: false, category: 'Fortnite' }, kick: { live: false, category: 'Just Chatting' } });
    let r = await fireTimer(timer({ only_category: 'Fortnite' }), d);
    assert.deepEqual([r.sent, d.sent], [true, ['twitch']]);
    d = deps({ twitch: { live: false, category: 'Fortnite' }, kick: { live: true, category: 'Fortnite' } });
    r = await fireTimer(timer({ only_category: 'Fortnite', only_live: 1 }), d);
    assert.deepEqual(d.sent, ['kick'], 'only while live and the category together');
    assert.match(r.detail, /twitch: not live/);
    d = deps({ twitch: { live: true, category: 'Just Chatting' }, kick: { live: false, category: 'Fortnite' } });
    r = await fireTimer(timer({ only_category: 'Fortnite', only_live: 1 }), d);
    assert.equal(r.sent, false);
    assert.equal(r.detail, 'twitch: category is "Just Chatting"; kick: not live');
    assert.equal(r.heldByCategory, undefined, 'held back by more than the category');
});

test('no filter (NULL or empty): unchanged, and stream info is not even read without only while live', async () => {
    let reads = 0;
    for (const only_category of [null, undefined, '', ' | ']) {
        const d = deps({}, { streamInfo: async () => { reads++; return null; } });
        const r = await fireTimer(timer({ only_category }), d);
        assert.deepEqual([r.sent, d.sent], [true, ['twitch', 'kick']]);
    }
    assert.equal(reads, 0);
});

test('a timer that runs an automation respects the filter before running it', async () => {
    let d = deps({ twitch: { live: true, category: 'Just Chatting' }, kick: { live: true, category: 'Just Chatting' } });
    let r = await fireTimer(timer({ only_category: 'Fortnite', automation_id: 12 }), d);
    assert.deepEqual([r.sent, d.ran], [false, []]);
    d = deps({ twitch: { live: true, category: 'Just Chatting' }, kick: { live: true, category: 'Fortnite' } });
    r = await fireTimer(timer({ only_category: 'Fortnite', automation_id: 12 }), d);
    assert.deepEqual([r.sent, d.ran], [true, ['kick']], 'runs for the matching channel');
});

test('validateTimer cleans the category and the operator; Kick channel page timers get none', () => {
    const v = (b, ctx) => validateTimer({ messages: 'x', intervalMin: 10, ...b }, ctx).value;
    assert.deepEqual([v({}).onlyCategory, v({}).onlyCategoryOp], [null, 'eq']);
    assert.equal(v({ onlyCategory: '   ' }).onlyCategory, null);
    assert.equal(v({ onlyCategory: ' | |' }).onlyCategory, null);
    assert.equal(v({ onlyCategory: '  Fortnite  ||  Fortnite   Creative |' }).onlyCategory, 'Fortnite | Fortnite Creative');
    assert.equal(v({ onlyCategory: 'Fortnite', onlyCategoryOp: 'contains' }).onlyCategoryOp, 'contains');
    assert.equal(v({ onlyCategory: 'Fortnite', onlyCategoryOp: 'neq' }).onlyCategoryOp, 'eq', 'allow-list');
    assert.equal(v({ onlyCategory: '', onlyCategoryOp: 'contains' }).onlyCategoryOp, 'eq', 'no category, no operator');
    const long = v({ onlyCategory: 'A'.repeat(299) + ' | B' }).onlyCategory;
    assert.ok(long.length <= 300 && !/[\s|]$/.test(long), 'at most 300 characters, no dangling separator');
    assert.equal(v({ onlyCategory: 'Fortnite' }, { kickPage: true }).onlyCategory, null);
    assert.equal(validateTimer({ messages: 'x', intervalMin: 10, onlyCategory: 'Fortnite' }).errors.length, 0);
    assert.equal(cleanTimerCategory(null), null);
    assert.equal(cleanTimerCategory('Line\nbreak'), 'Line break');
    assert.equal(categoryMatches('Anything', null), true);
    assert.equal(categoryMatches('', 'Fortnite'), false);
});

test('timerView shows the filter; rows from before migration 532 read as no filter', () => {
    const base = { id: 3, profile_id: 7, message: 'm', interval_min: 10, is_enabled: 1, only_live: 0, min_chat_lines: 0 };
    assert.deepEqual([timerView(base).onlyCategory, timerView(base).onlyCategoryOp], [null, 'eq']);
    const vw = timerView({ ...base, only_category: 'Fortnite | Fortnite Creative', only_category_op: 'contains' });
    assert.deepEqual([vw.onlyCategory, vw.onlyCategoryOp], ['Fortnite | Fortnite Creative', 'contains']);
});

test('timer groups: a member held back only by its category does not stall the group', async () => {
    const group = { id: 1, profile_id: 7, interval_min: 15, min_chat_lines: 0, only_live: 0, platforms: 'twitch', rotation: 'rotate', next_index: 0, enabled: 1 };
    const members = [
        { id: 3, profile_id: 7, is_enabled: 1, message: 'Fortnite requests', only_category: 'Fortnite', only_live: 0, min_chat_lines: 0 },
        { id: 5, profile_id: 7, is_enabled: 1, message: 'Socials', only_category: null, only_live: 0, min_chat_lines: 0 },
    ];
    const writes = [];
    const pool = { query: async (sql, params) => {
        if (/FROM `stream_bot_timer_groups` WHERE enabled = 1/.test(sql)) return [[group]];
        if (/WHERE t.group_id = \?/.test(sql)) return [members];
        writes.push([sql, params]); return [{ affectedRows: 1 }];
    } };
    const fired = [];
    const fireRow = (category) => async (row) => { fired.push(row.id); return fireTimer(row, deps({ twitch: { live: true, category } }, { targets: [TW] })); };
    let r = await runDueGroups({ pool, fireRow: fireRow('Just Chatting') });
    assert.equal(r.sent, 1);
    assert.deepEqual(fired, [3, 5], 'the Fortnite timer is passed over, the next one posts');
    assert.ok(writes.some((w) => /UPDATE `stream_bot_timer_groups` SET last_sent_at/.test(w[0]) && w[1][0] === 0), 'the turn after the one that posted');
    fired.length = 0;
    r = await runDueGroups({ pool, fireRow: fireRow('Fortnite') });
    assert.deepEqual([r.sent, fired], [1, [3]]);
    // Held back by something else (not live): the group waits, as before.
    fired.length = 0;
    r = await runDueGroups({ pool, fireRow: async (row) => { fired.push(row.id); return { sent: false, detail: 'twitch: not live' }; } });
    assert.deepEqual([r.sent, fired], [0, [3]]);
    // Every member held by its category: each is tried once, nothing posts.
    members[1].only_category = 'Minecraft';
    fired.length = 0;
    r = await runDueGroups({ pool, fireRow: fireRow('Just Chatting') });
    assert.deepEqual([r.sent, fired], [0, [3, 5]]);
});

test('Timers page: the category field and the list summary, in Dark, Light and Sand', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const pages = await streamBotPages(demo, { root });
    const t = pages['stream-bot-timers'];
    assert.ok(t.locals.own.length >= 2, 'the demo has timers');
    const own = t.locals.own.map((x, i) => (i === 0 ? { ...x, onlyCategory: 'Fortnite | Fortnite Creative', onlyCategoryOp: 'eq' }
        : i === 1 ? { ...x, onlyCategory: 'Fortnite', onlyCategoryOp: 'contains' } : x));
    for (const theme of ['dark', 'light', 'sand']) {
        const html = engine.renderFile(path.join(views, `${t.template}.ejs`), {
            user: demo.user, uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 'stream-bot-test', clientId: demo.BOT_ID,
            userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' },
            ...t.locals, own, settings: {}, _locals: {},
        });
        assert.match(html, /<label class="cf-row-label" for="sb-t-category">Only while my category is<\/label>/);
        assert.match(html, /Leave empty for any category\. Several categories: separate them with \|, such as Fortnite \| Fortnite Creative\./);
        assert.match(html, /<select id="sb-t-category-op"><option value="eq">is<\/option><option value="contains">contains<\/option><\/select>/);
        assert.match(html, /<li class="cf-chip"><span>Only in Fortnite or Fortnite Creative<\/span><\/li>/);
        assert.match(html, /<li class="cf-chip"><span>Only while the category contains Fortnite<\/span><\/li>/);
        const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((x) => x[1]);
        assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], `${theme}: ids unique`);
    }
});
