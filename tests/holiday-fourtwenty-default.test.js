import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Lazy imports: a missing export must fail the test, not be masked by --test-force-exit.
const mgr = () => import('../core/holiday-manager.js');
const reply = () => import('../core/holiday-auto-reply.js');

test('4/20 is off for a server with no stored choice; other holidays stay on', async () => {
    const { applyGuildHolidayConfig, holidayOnByDefault, getHoliday } = await mgr();
    assert.equal(getHoliday('fourtwenty').defaultEnabled, false);
    assert.equal(holidayOnByDefault('fourtwenty'), false);
    assert.equal(holidayOnByDefault('christmas'), true);
    assert.equal(holidayOnByDefault('no-such-holiday'), true);
    assert.equal(applyGuildHolidayConfig({ slug: 'fourtwenty' }, null).enabled, false);
    assert.equal(applyGuildHolidayConfig({ slug: 'christmas' }, null).enabled, true);
});

test('a stored choice wins over the default, both ways', async () => {
    const { applyGuildHolidayConfig } = await mgr();
    assert.equal(applyGuildHolidayConfig({ slug: 'fourtwenty' }, { enabled: 1 }).enabled, true);
    assert.equal(applyGuildHolidayConfig({ slug: 'christmas' }, { enabled: 0 }).enabled, false);
});

test('slugAllowedByList: no list, an empty one or an unreadable one allows every holiday, 4/20 included', async () => {
    const { slugAllowedByList } = await reply();
    for (const slug of ['fourtwenty', 'christmas']) {
        assert.equal(slugAllowedByList(null, slug), true, slug);
        assert.equal(slugAllowedByList(undefined, slug), true, slug);
        assert.equal(slugAllowedByList('[]', slug), true, slug);
        assert.equal(slugAllowedByList([], slug), true, slug);
        assert.equal(slugAllowedByList('not json', slug), true, slug);
    }
});

test('a server with 4/20 off gets no 4/20 auto-reply even from an every-holiday channel; switched on it does', async () => {
    const { handleCountdownUrlInMessage } = await reply();
    const { default: pool } = await import('../utils/db.js');
    const origQ = pool.query, origE = pool.execute;
    let rows;
    pool.query = async (sql) => /holiday_countdown_auto_channels/.test(sql) ? [[{ channel_id: 'C1', enabled_slugs: null }], []] : [[], []];
    const run = async (holidayRows) => {
        rows = holidayRows;
        pool.execute = async () => [rows, []];
        const sent = [];
        const message = { guild: { id: 'G9' }, author: { id: 'U1', bot: false }, channel: { id: 'C1' },
            content: 'https://certifriedmultitool.com/countdown/fourtwenty', id: 'M1',
            reply: async (o) => { sent.push(o); return { id: 'R1' }; } };
        const ok = await handleCountdownUrlInMessage(message);
        return { ok, sent: sent.length };
    };
    try {
        const off = await run([]);
        assert.equal(off.ok, false, 'no 4/20 choice stored: off');
        assert.equal(off.sent, 0);
        const on = await run([{ enabled: 1 }]);
        assert.equal(on.ok, true, '4/20 switched on: the every-holiday channel replies');
        assert.equal(on.sent, 1);
    } finally { pool.query = origQ; pool.execute = origE; }
});

test('slugAllowedByList: a named list decides; 4/20 only when listed', async () => {
    const { slugAllowedByList } = await reply();
    assert.equal(slugAllowedByList('["fourtwenty"]', 'fourtwenty'), true);
    assert.equal(slugAllowedByList(['fourtwenty'], 'fourtwenty'), true);
    assert.equal(slugAllowedByList('["christmas"]', 'fourtwenty'), false);
    assert.equal(slugAllowedByList('["fourtwenty"]', 'christmas'), false);
});

test('a first 4/20 save without Enabled inserts it off; an update never touches Enabled', async () => {
    const { upsertGuildConfig } = await mgr();
    const { default: pool } = await import('../utils/db.js');
    const calls = [];
    const orig = pool.execute;
    pool.execute = async (sql, params) => { calls.push({ sql, params }); return [[], []]; };
    try {
        await upsertGuildConfig('G1', 'fourtwenty', { announceChannelId: '123', labelOverride: 'Fourtwenty' });
        await upsertGuildConfig('G1', 'christmas', { announceChannelId: '123' });
        await upsertGuildConfig('G1', 'fourtwenty', { enabled: true });
    } finally { pool.execute = orig; }
    const [a, b, c] = calls;
    const insertCols = q => /\(([^)]*)\) VALUES/.exec(q.sql)[1].split(',').map(x => x.trim());
    const updatePart = q => q.sql.split('ON DUPLICATE KEY UPDATE')[1];
    assert.ok(insertCols(a).includes('enabled'));
    assert.equal(a.params[insertCols(a).indexOf('enabled')], 0);
    assert.doesNotMatch(updatePart(a), /enabled/);
    assert.ok(!insertCols(b).includes('enabled'), 'other holidays keep the column default');
    assert.equal(c.params[insertCols(c).indexOf('enabled')], 1, 'an explicit save wins');
});

test('the dashboard says what an empty channel list means', () => {
    const src = readFileSync(path.join(root, 'dashboard/views/partials/manage/holidays.ejs'), 'utf8');
    assert.match(src, /Every holiday you have switched on/);
});
