import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { WEB_SLUG_RE, canPreview } from '../dashboard/routes/public/stream-team.js';
import { cleanPanel } from '../dashboard/routes/features/ticket-panels.js';
import { webPageColumns, up, down } from '../migrations/533_ticket_panel_web_page.js';

/*
 * A website application page for any ticket panel (migration 533, 2026-12-10): /apply/<web_slug>.
 * /stream-team keeps its own wiring and behaviour; these pin the new page, its closed preview, the panel
 * editor fields and the migration.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const GUILD = '1000000000090693544';
const MANAGE_GUILD = (1n << 5n).toString();

test('page addresses: 3-40 lowercase letters, digits and dashes, no dash at either end', () => {
    for (const ok of ['abc', 'crispys-crew', 'team-2027', 'a'.repeat(40)]) assert.ok(WEB_SLUG_RE.test(ok), ok);
    for (const bad of ['ab', '-abc', 'abc-', 'Member72', 'a b c', 'a_b_c', 'a'.repeat(41), '../x', '']) assert.ok(!WEB_SLUG_RE.test(bad), bad);
});

test('a closed page shows its questions only to the server admins and the panel viewer', () => {
    const panel = { guild_id: GUILD, extra_viewer_id: '100000000041565612' };
    assert.equal(canPreview(null, panel), false);
    assert.equal(canPreview({ id: '1', guilds: [] }, panel), false);
    assert.equal(canPreview({ id: '100000000041565612', guilds: [] }, panel), true, 'the panel viewer');
    assert.equal(canPreview({ id: '2', guilds: [{ id: GUILD, permissions: MANAGE_GUILD }] }, panel), true, 'Manage Server');
    assert.equal(canPreview({ id: '2', guilds: [{ id: GUILD, permissions: '0' }] }, panel), false, 'member without Manage Server');
    assert.equal(canPreview({ id: '2', guilds: [{ id: '999', permissions: MANAGE_GUILD }] }, panel), false, 'admin of another server');
    assert.equal(canPreview({ id: '2', guilds: [{ id: GUILD, permissions: 'junk' }] }, panel), false, 'bad permission value');
});

test('the routes: closed pages refuse, questions only when open or previewing, /stream-team unchanged', () => {
    const src = read('dashboard/routes/public/stream-team.js');
    const pageApply = src.slice(src.indexOf("router.post('/page/:slug/apply'"), src.indexOf('export async function openApplication'));
    assert.ok(pageApply.indexOf("web_open) !== 1") > 0 && pageApply.indexOf("web_open) !== 1") < pageApply.indexOf('openApplication('),
        'refused before a ticket can open');
    assert.match(pageApply, /status\(403\)\.json\(\{ error: 'Applications are not open yet\.' \}\)/);
    assert.match(src, /router\.post\('\/page\/:slug\/apply', applyLimiter, requireTurnstile,/);
    assert.match(src, /questions: \(open \|\| preview\) \? publicQuestions\(questions\) : \[\]/);
    assert.match(src, /openApplication\(req, res, \{ \.\.\.resolved, guildId: GUILD_ID, twitchRequired: true, legacy: true \}\)/);
    assert.match(src, /twitchRequired: Number\(resolved\.panel\.web_twitch_required\) === 1/);
    assert.match(src, /if \(twitchRequired \|\| twitchGiven\)/, 'a given channel is still checked');
    assert.match(src, /panel_id = \? AND user_id = \? AND status != 'closed'/, 'one open application per panel');
    const server = read('dashboard/server.js');
    assert.match(server, /app\.get\('\/apply\/:slug', async \(req, res, next\) => \{\n\s+const slug = String\(req\.params\.slug \|\| ''\)\.toLowerCase\(\);\n\s+if \(!TEAM_APPLY_SLUG_RE\.test\(slug\)\) return next\(\);/);
});

test('the panel editor checks the page address and the two switches', () => {
    assert.deepEqual(cleanPanel(GUILD, { web_slug: '  Crispys-Crew ' }, true), { data: { web_slug: 'crispys-crew' } });
    assert.deepEqual(cleanPanel(GUILD, { web_slug: '' }, true), { data: { web_slug: null } });
    assert.match(cleanPanel(GUILD, { web_slug: 'no spaces' }, true).error, /Page address/);
    assert.deepEqual(cleanPanel(GUILD, { web_open: true, web_twitch_required: false }, true), { data: { web_open: 1, web_twitch_required: 0 } });
    const route = read('dashboard/routes/features/ticket-panels.js');
    assert.match(route, /'web_slug', 'web_open', 'web_twitch_required'\n\s+\];/);
    assert.match(route, /That page address is taken\. Choose another\./);
    const view = read('dashboard/views/partials/manage/tickets.ejs');
    for (const id of ['cfk-tk-web-slug', 'cfk-tk-web-open', 'cfk-tk-web-twitch']) assert.ok(view.includes(`id="${id}"`), id);
    assert.match(view, /web_open: 'cfk-tk-web-open', web_twitch_required: 'cfk-tk-web-twitch'/);
});

test('the page renders, and builds its API path from the checked address', async () => {
    const html = await ejs.renderFile(path.join(root, 'dashboard/views/team-apply-tailwind.ejs'),
        { user: null, slug: 'crispys-crew', pageTitle: 'Team application', guildName: 'A Server' }, { async: false });
    assert.match(html, /<h1 id="ap-title">Team application<\/h1>/);
    assert.match(html, /'\/api\/public\/stream-team\/page\/' \+ encodeURIComponent\('crispys-crew'\)/);
    assert.match(html, /Applications are closed, so only this server's admins can see the questions/);
});

test('migration 533 adds the three columns and the unique address, once', async () => {
    const cols = new Set();
    let index = false;
    const db = {
        async query(sql, params) {
            if (/information_schema\.TABLES/.test(sql)) return [[{ 1: 1 }]];
            if (/information_schema\.COLUMNS/.test(sql)) return [cols.has(params[1]) ? [{ 1: 1 }] : []];
            if (/information_schema\.STATISTICS/.test(sql)) return [index ? [{ 1: 1 }] : []];
            let m = sql.match(/ADD COLUMN `(\w+)`/); if (m) { cols.add(m[1]); return [[]]; }
            if (/ADD UNIQUE KEY/.test(sql)) { index = true; return [[]]; }
            m = sql.match(/DROP COLUMN `(\w+)`/); if (m) { cols.delete(m[1]); return [[]]; }
            if (/DROP INDEX/.test(sql)) { index = false; return [[]]; }
            throw new Error('unexpected ' + sql);
        },
    };
    await up(db);
    await up(db);
    assert.deepEqual([...cols].sort(), webPageColumns().map(([n]) => n).sort());
    assert.equal(index, true);
    assert.match(webPageColumns()[1][1], /NOT NULL DEFAULT 0/, 'closed by default');
    await down(db);
    assert.equal(cols.size, 0);
    assert.equal(index, false);
});

test('every answer is shown in full: one field per question, long ones continue, full embeds spill over', async () => {
    const { answerEmbeds } = await import('../core/ticket-answers.js');
    const { EmbedBuilder } = await import('discord.js');
    const make = () => new EmbedBuilder();
    const short = answerEmbeds(new EmbedBuilder().setTitle('Team application'), { 'Streaming goals?': 'Affiliate', 'Anything else?': '' }, make);
    assert.equal(short.length, 1);
    assert.deepEqual(short[0].data.fields, [{ name: 'Streaming goals?', value: 'Affiliate' }, { name: 'Anything else?', value: '(no answer)' }]);
    const long = answerEmbeds(new EmbedBuilder(), { 'About you': 'x'.repeat(2500) }, make);
    assert.deepEqual(long[0].data.fields.map(f => [f.name, f.value.length]), [['About you', 1024], ['About you (continued)', 1024], ['About you (continued)', 452]]);
    const many = {};
    for (let i = 0; i < 12; i++) many['Question ' + i] = 'y'.repeat(1000);
    const spill = answerEmbeds(new EmbedBuilder(), many, make);
    assert.ok(spill.length >= 2, 'a second embed');
    assert.equal(spill.flatMap(e => e.data.fields).length, 12, 'nothing dropped');
    for (const e of spill) {
        const n = e.data.fields.reduce((a, f) => a + f.name.length + f.value.length, 0);
        assert.ok(n <= 6000 && e.data.fields.length <= 25);
    }
});
