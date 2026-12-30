// The audit bot's own page. Since one of the regular bots joined the same server, that bot's overview took its place and the page
// could not be reached any more (29 December 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ChannelType } from 'discord.js';
import { auxBotFor, registerAuditBotRoutes, renderAuditBotPage } from '../dashboard/routes/audit-bot.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import pool from '../utils/db.js';

test.after(() => pool.end().catch(() => {}));
const G = '100000000000000771', OTHER = '100000000000000772';
const audit = { key: 'audit', page: 'audit-bot', label: 'Audit bot' };
const bots = { getAuxiliaryForGuild: (id) => (id === G ? audit : null) };

test('a server only the audit bot is in: every request is about it', () => {
    for (const url of [`/manage/${G}`, `/manage/${G}?page=logging`, `/manage/${G}/update-logging`]) assert.deepEqual(auxBotFor(bots, G, url, null), { bot: audit, ownPage: false }, url);
    assert.deepEqual(auxBotFor(bots, G, `/manage/${G}/audit-bot/watcher`, null), { bot: audit, ownPage: true });
});

test('a server one of the regular bots is in as well: only its own page is about it', () => {
    const guild = { id: G };
    for (const url of [`/manage/${G}/audit-bot`, `/manage/${G}/audit-bot/?saved=1`, `/manage/${G}/audit-bot/adaptive-spam`]) assert.equal(auxBotFor(bots, G, url, guild)?.ownPage, true, url);
    for (const url of [`/manage/${G}`, `/manage/${G}?page=audit-bot`, `/manage/${G}/audit-bots`, `/manage/${G}/logging`]) assert.equal(auxBotFor(bots, G, url, guild), null, url);
});

test('no audit bot there, or none at all', () => {
    assert.equal(auxBotFor(bots, OTHER, `/manage/${OTHER}/audit-bot`, { id: OTHER }), null);
    assert.equal(auxBotFor(null, G, `/manage/${G}/audit-bot`, null), null);
});

test('the page shows the channels and roles it can be set to, and what is set', async (t) => {
    const [REPORTS, GONE, MOD] = ['300000000000000001', '300000000000000009', '200000000000000001'];
    const channel = (id, name, type, parent = null) => ({ id, name, type, parent, rawPosition: 1, permissionsFor: () => ({ has: () => true }) });
    const guild = {
        id: G, name: 'Maple', memberCount: 12, iconURL: () => null, members: { me: {} },
        channels: { fetch: async () => {}, cache: new Map([channel(REPORTS, 'ban-reports', ChannelType.GuildText, { id: '1', name: 'Staff', rawPosition: 0 }), channel('300000000000000002', 'Lounge', ChannelType.GuildVoice)].map((c) => [c.id, c])) },
        roles: { fetch: async () => {}, cache: new Map([[G, { id: G, name: '@everyone' }], [MOD, { id: MOD, name: 'Moderator', position: 3, hexColor: '#ff0000' }]]) },
    };
    const rows = [
        [/audit_watch_channels/, [REPORTS, GONE].map((channel_id) => ({ channel_id, category: 'auto', label: null, enabled: 1, updated_by: null, updated_at: new Date() }))],
        [/audit_watch_roles/, [{ role_id: MOD }]], [/adaptive_spam_config/, [{ guild_id: G, enabled: 1, action: 'alert', alert_channel_id: REPORTS, exempt_channels: '[]' }]],
        [/LIMIT 15/, []], [/COUNT\(\*\) total/, [{ total: 3, last30: 1, unattributed: 0 }]],
    ];
    t.mock.method(pool, 'query', async (sql) => [rows.find(([re]) => re.test(sql))?.[1] || []]);
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const engine = createViewEngine({ viewsDir: views, cache: false });
    let page = null;
    const res = { locals: { csrfToken: 'x' }, status() { return res; }, render: (name, locals) => { page = engine.renderFile(path.join(views, `${name}.ejs`), { uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', clientId: '1', ...locals, settings: {}, _locals: {} }); } };
    await renderAuditBotPage({ guildObject: guild, user: { id: '1', username: 'owner' }, query: {}, auxBot: { ...audit, client: { user: { tag: 'audit#1', displayAvatarURL: () => '' } } } }, res);
    const html = await page;
    assert.match(html, new RegExp(`<option value="${REPORTS}" selected>#ban-reports · Staff</option>`), 'the alert channel, chosen');
    assert.ok(html.includes('Moderator') && !html.includes('#Lounge') && !html.includes('could not be shown'));
});

test('for everybody but the bot owner the page does not exist, and the owner console leads to it', () => {
    const routes = {};
    const app = { get: (path, ...h) => { routes[path] = h.at(-1); }, post: () => {} };
    registerAuditBotRoutes(app, { checkAuth: null, checkGuildAdmin: null });
    let passed = 0;
    for (const req of [{ params: { guildId: G } }, { params: { guildId: G }, auxBot: audit }, { params: { guildId: G }, isSuperAdmin: true }]) routes['/manage/:guildId/audit-bot'](req, {}, () => { passed++; });
    assert.equal(passed, 3, 'left to the not-found page');
    const server = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    assert.match(server, /'\/super-admin\/audit-bot'[\s\S]{0,900}res\.redirect\(`\/manage\/\$\{guildId\}\/audit-bot`\)/);
});
