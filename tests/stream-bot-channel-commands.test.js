import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { channelCommandsPage } from '../scripts/site-shots/stream-bot-import-demo.mjs';

/*
 * The chat bot's commands page of a Kick channel (views/partials/channel-bot/commands-body.ejs, dashboard/routes/channel-bot-commands.js).
 * The stream bot's own one is Studio Web > Commands now (tests/studio-web-commands-one-page.test.js).
 *
 *   browser  the theme audit for the Kick page; THEME_RENDER_SKIP=1 skips it
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const render = (template, locals, theme = 'dark') => engine.renderFile(path.join(views, `${template}.ejs`), { uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable',
    userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' }, csrfToken: 'stream-bot-test', clientId: demo.BOT_ID, ...locals, settings: {}, _locals: {} });

test('the Kick page renders in Dark, Light and Sand: commands, keyword replies and timers against the Kick API', () => {
    const page = channelCommandsPage();
    for (const theme of ['dark', 'light', 'sand']) {
        const html = render(page.template, page.locals, theme);
        assert.match(html, /var base = "\/kick\/api\/channel\/700000002"/);
        assert.ok(html.includes('id="tm-add"') && html.includes('id="ar-add"'), 'timers and keyword replies');
        assert.ok(html.includes('!rules') && html.includes('!lurk'), 'commands listed');
        assert.ok(html.includes('href="/css/channel-bot.css'), 'the Kick frame links the shared CSS');
        const all = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
        assert.equal(new Set(all).size, all.length, 'ids are unique');
        for (const m of html.matchAll(/<label\b[^>]*\sfor="([^"]+)"/g)) assert.ok(all.includes(m[1]), `label for="${m[1]}" has its control`);
    }
});

test('one copy of the handlers: the Kick routes come from channel-bot-commands.js', () => {
    const kick = read('dashboard/routes/kick-channel.js');
    assert.match(kick, /mountChannelCommandRoutes\(router, \{\s*base: '\/kick\/api\/channel', guard: requireKickAuth/);
    assert.doesNotMatch(kick, /router\.(post|put|delete|get)\('\/kick\/api\/channel\/:channelId\/(custom|responders|commands\/)/, 'no second copy of the handlers in kick-channel.js');
});

test('the Kick commands page in Dark, Light and Sand: no contrast violation, no wrong-family box, no flash, no script error', { skip: process.env.THEME_RENDER_SKIP === '1', timeout: 600000 }, async () => {
    const { audit } = await import('../scripts/theme-audit/run.mjs');
    const id = 'kick-channel-commands';
    const { report } = await audit({ only: [id], concurrency: 1, sheetIds: [], quiet: true });
    const problems = [];
    const p = report.pages[id];
    if (!p) problems.push(`${id}: not in the audit`);
    else for (const t of report.themes) {
        const e = p[t];
        if (e.failed) problems.push(`${id} ${t}: failed (${e.failed})`);
        for (const n of e.nodes) problems.push(`${id} ${t}: contrast ${n.ratio}:1 (${n.fg} on ${n.bg}) ${n.target}`);
        for (const n of e.islands) problems.push(`${id} ${t}: ${n.bg} box ${n.w}x${n.h} ${n.sel}`);
        for (const err of e.errors) problems.push(`${id} ${t}: script error ${err}`);
        if (e.firstPaint && !e.firstPaint.ok) problems.push(`${id} ${t}: first frame differs`);
    }
    assert.deepEqual(problems, []);
});
