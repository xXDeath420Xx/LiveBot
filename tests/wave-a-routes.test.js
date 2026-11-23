import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createBasicsRouter } from '../dashboard/routes/studio-web-basics.js';
import { createBotAccounts } from '../core/stream-bot/channel-basics/bot-accounts.js';

/*
 * Studio Web wave A routes (dashboard/routes/studio-web-basics.js) against a fake stream bot and fake tables: no database, no chat,
 * no Twitch. No ad is started and nothing is posted anywhere.
 *   - every API route needs a session (401); the three pages send a signed-out visitor to sign in
 *   - the public channel page needs NO sign-in, shows only what the streamer chose, never the key, and is a 404 while off
 *   - ready-made commands: list, save (rename, aliases, reply, cooldown, mods only), a name clash is refused, the starter set
 *   - a scope the grant lacks: the read says so per feature and a save that needs it is refused (409) with the reason
 *   - the pages render in Dark, Light and Sand without inline scripts
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000777';

function fakeDb() {
    const channels = [{ id: 31, platform: 'twitch', channel_id: '900000001', channel_name: 'maplehollow_tv', features_enabled: JSON.stringify({ commands: false }), command_prefix: '!' }];
    const overrides = [];
    const custom = [{ channel_id: 31, command_name: 'discord', cooldown: 5, mod_only: 0, broadcaster_only: 0, is_enabled: 1 }, { channel_id: 31, command_name: 'modstuff', cooldown: 5, mod_only: 1, broadcaster_only: 0, is_enabled: 1 }];
    const globals = ['so', 'source', 'uptime', 'game', 'title', 'followage', 'accountage', 'lurk', 'commands', 'cfx'].map((k) => ({ command_key: k, default_aliases: '[]', description: k === 'so' ? 'Shout out a streamer' : '', cooldown_default: 10, mod_only: k === 'so' ? 1 : 0, broadcaster_only: 0 }));
    const ex = async (sql, p = []) => {
        if (/FROM tokes_channels WHERE platform = 'twitch' AND channel_id = \?/.test(sql)) return [channels.filter((c) => c.platform === 'twitch' && c.channel_id === String(p[0]))];
        if (/FROM tokes_channels WHERE platform = 'kick' AND channel_id = \?/.test(sql)) return [[]];
        if (/FROM tokes_channels WHERE platform = \? AND channel_id = \?/.test(sql)) return [channels.filter((c) => c.platform === p[0] && c.channel_id === String(p[1]))];
        if (/SELECT features_enabled(, command_prefix)? FROM tokes_channels WHERE id = \?/.test(sql)) return [channels.filter((c) => c.id === Number(p[0]))];
        if (/^SELECT \* FROM tokes_channel_commands WHERE channel_id = \?/.test(sql)) return [overrides.filter((o) => o.channel_id === Number(p[0]))];
        if (/FROM tokes_global_command_config WHERE is_enabled = 1/.test(sql)) return [globals];
        if (/FROM tokes_global_command_config WHERE command_key = \? AND command_key <> \?/.test(sql)) return [globals.filter((g) => g.command_key === p[0] && g.command_key !== p[1])];
        if (/FROM tokes_custom_commands WHERE channel_id = \? AND command_name = \?/.test(sql)) return [custom.filter((c) => c.channel_id === p[0] && c.command_name === p[1])];
        if (/FROM tokes_custom_commands WHERE channel_id = \? AND is_enabled = 1/.test(sql)) return [custom.filter((c) => c.channel_id === Number(p[0]))];
        if (/FROM tokes_channel_commands WHERE channel_id = \? AND custom_name = \?/.test(sql)) return [overrides.filter((o) => o.channel_id === p[0] && o.custom_name === p[1] && o.command_key !== p[2])];
        if (/^INSERT INTO tokes_channel_commands \(channel_id, command_key, custom_name/.test(sql)) {
            const [channel_id, command_key, custom_name, is_enabled, custom_aliases, custom_response, cooldown_override, mod_only] = p;
            const o = overrides.find((x) => x.channel_id === channel_id && x.command_key === command_key);
            const v = { channel_id, command_key, custom_name, is_enabled, custom_aliases, custom_response, cooldown_override, mod_only };
            if (o) Object.assign(o, v); else overrides.push(v);
            return [{ affectedRows: 1 }];
        }
        if (/^INSERT INTO tokes_channel_commands \(channel_id, command_key, is_enabled\)/.test(sql)) {
            const o = overrides.find((x) => x.channel_id === p[0] && x.command_key === p[1]);
            if (o) o.is_enabled = 1; else overrides.push({ channel_id: p[0], command_key: p[1], is_enabled: 1, custom_name: null, custom_aliases: null, mod_only: 0, cooldown_override: null });
            return [{ affectedRows: 1 }];
        }
        if (/^UPDATE tokes_channels SET features_enabled = JSON_SET\(COALESCE\(features_enabled, '\{\}'\), '\$\.commands'/.test(sql)) {
            const c = channels.find((x) => x.id === p[0]); const f = JSON.parse(c.features_enabled); f.commands = true; c.features_enabled = JSON.stringify(f); return [{ affectedRows: 1 }];
        }
        if (/SELECT id, group_id FROM tokes_timers/.test(sql)) return [[]];
        throw new Error(`unexpected SQL: ${sql.slice(0, 90)}`);
    };
    const query = async (sql, p = []) => {
        if (/FROM `stream_bot_profiles` WHERE enabled = 1 AND JSON_UNQUOTE/.test(sql)) return [db.profileRows.filter((r) => JSON.parse(r.settings).publicPage?.key === p[0])];
        if (/^SELECT 1 FROM `stream_bot_bot_accounts`/.test(sql)) return [[]];
        if (/^SELECT platform, bot_user_id FROM/.test(sql)) return [[]];
        if (/^SELECT platform, bot_user_id, bot_login, status/.test(sql)) return [[]];
        return ex(sql, p);
    };
    const db = { channels, overrides, execute: ex, query, profileRows: [] };
    return db;
}

function fakeSb({ grantScopes = ['moderator:read:followers', 'channel:manage:broadcast'] } = {}) {
    const profile = { id: 7, ownerDiscordId: OWNER, displayName: 'Maple Hollow', settings: {} };
    const store = {
        prefix: 'stream_bot_',
        ensureProfile: async () => profile,
        getProfileByOwner: async (o) => (o === OWNER ? profile : null),
        getProfile: async () => profile,
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv', display_name: 'MapleHollow_TV' }],
        profilesForChannel: async (pl, id) => (String(id) === '900000001' ? [{ profileId: 7 }] : []),
        getTwitchGrant: async () => ({ twitch_user_id: '900000001', twitch_login: 'maplehollow_tv', status: 'active', scopes: grantScopes }),
        setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? undefined : JSON.parse(JSON.stringify(v)); },
    };
    return { sb: { store, helix: { call: async () => { throw new Error('no Twitch in tests'); } }, basics: null }, profile };
}

function app({ user = { id: OWNER, username: 'juniper' }, fake = fakeSb(), db = fakeDb(), theme = 'dark' } = {}) {
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    const bots = createBotAccounts({ db: { query: async () => { throw new Error('no table'); } } });
    a.use('/', createBasicsRouter({ getSb: async () => fake.sb, db, bots, fetchImpl: async () => ({ ok: false, json: async () => ({}) }) }));
    return { a, fake, db };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('every API route needs a session; the pages send a signed-out visitor to sign in', async () => {
    const { a } = app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/basics/commands'], ['PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime'], ['POST', '/stream/bot/api/basics/commands/twitch/900000001/starter'],
        ['PUT', '/stream/bot/api/basics/public-page'], ['GET', '/stream/bot/api/basics/shoutouts'], ['PUT', '/stream/bot/api/basics/shoutouts'], ['GET', '/stream/bot/api/basics/bots'],
        ['POST', '/stream/bot/api/basics/bots/twitch/unlink'], ['GET', '/stream/bot/api/basics/ads'], ['PUT', '/stream/bot/api/basics/ads'], ['GET', '/stream/bot/api/basics/first-wave'],
        ['PUT', '/stream/bot/api/basics/first-wave'], ['GET', '/stream/bot/api/basics/social'], ['PUT', '/stream/bot/api/basics/social'], ['GET', '/stream/bot/api/basics/channel'],
        ['PUT', '/stream/bot/api/basics/tags'], ['POST', '/stream/bot/api/basics/schedule'], ['PATCH', '/stream/bot/api/basics/schedule/abc'], ['DELETE', '/stream/bot/api/basics/schedule/abc'],
        ['PUT', '/stream/bot/api/basics/schedule-break'], ['GET', '/stream/bot/api/basics/timers'], ['POST', '/stream/bot/api/basics/timer-groups'], ['PUT', '/stream/bot/api/basics/timer-groups/1'],
        ['DELETE', '/stream/bot/api/basics/timer-groups/1']]) {
        assert.equal((await req(a, m, u, ['GET', 'DELETE'].includes(m) ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of ['commands', 'channel', 'timers']) {
        const r = await req(a, 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
});

test('ready-made commands: list, rename with aliases and a reply, a clash is refused, the starter set switches them on', async () => {
    const { a, db } = app();
    const g = await req(a, 'GET', '/stream/bot/api/basics/commands');
    assert.equal(g.status, 200, g.text);
    assert.equal(g.body.channels.length, 1);
    const ch = g.body.channels[0];
    assert.equal(ch.commandsOn, false);
    assert.ok(ch.defaults.every((d) => d.enabled === false), 'off until switched on');
    assert.equal(g.body.publicPage.url, null);
    const s = await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/lurk', { enabled: true, name: '!hide', aliases: ['afk', '!brb'], response: '{{username}} went quiet', cooldown: 45, modOnly: false });
    assert.equal(s.status, 200, s.text);
    assert.match(s.body.message, /Chat commands are switched off/);
    const lurk = s.body.defaults.find((d) => d.key === 'lurk');
    assert.deepEqual([lurk.enabled, lurk.name, lurk.aliases, lurk.response, lurk.cooldown], [true, 'hide', ['afk', 'brb'], '{{username}} went quiet', 45]);
    const clash = await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime', { enabled: true, name: 'discord' });
    assert.equal(clash.status, 409, 'a custom command of the channel has that name');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime', { enabled: true, name: 'hide' })).status, 409, 'another renamed command');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime', { enabled: true, name: 'so' })).status, 409, 'a built-in key');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime', { enabled: true, cooldown: 99999 })).status, 400);
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/nonsense', { enabled: true })).status, 404);
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/commands/twitch/123/uptime', { enabled: true })).status, 404, 'not your channel');
    const st = await req(a, 'POST', '/stream/bot/api/basics/commands/twitch/900000001/starter');
    assert.equal(st.status, 200);
    assert.equal(st.body.commandsOn, true);
    assert.ok(st.body.defaults.every((d) => d.enabled));
    assert.equal(st.body.defaults.find((d) => d.key === 'lurk').name, 'hide', 'the starter set keeps a rename');
    assert.equal(JSON.parse(db.channels[0].features_enabled).commands, true);
});

test('the public page: no sign-in needed, only while on, the commands that answer, never the key or mod-only commands', async () => {
    const { a, fake, db } = app({ user: null });
    assert.equal((await req(a, 'GET', '/stream/bot/page/AAAAAAAAAAAAAAAA')).status, 404);
    assert.equal((await req(a, 'GET', '/stream/bot/page/not-a-key')).status, 404);
    // switch it on as the owner
    const owner = app({ fake, db });
    await req(owner.a, 'POST', '/stream/bot/api/basics/commands/twitch/900000001/starter');
    await req(owner.a, 'PUT', '/stream/bot/api/basics/commands/twitch/900000001/lurk', { enabled: true, name: 'hide', aliases: ['afk'] });
    const on = await req(owner.a, 'PUT', '/stream/bot/api/basics/public-page', { public: true, about: 'Cosy farming most evenings', hidden: 'accountage', showSchedule: false });
    assert.equal(on.status, 200);
    const url = on.body.publicPage.url;
    assert.match(url, /\/stream\/bot\/page\/[A-Za-z0-9_-]{16}$/);
    assert.equal(on.body.publicPage.key, undefined, 'the API never hands the key back on its own');
    const key = fake.profile.settings.publicPage.key;
    db.profileRows.push({ id: 7, display_name: 'Maple Hollow', settings: JSON.stringify(fake.profile.settings) });
    const r = await req(a, 'GET', `/stream/bot/page/${key}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
    assert.ok(r.text.includes('Cosy farming most evenings'));
    assert.ok(r.text.includes('!hide') && r.text.includes('!afk'), 'the renamed command and its alias');
    assert.ok(r.text.includes('!uptime') && r.text.includes('!discord'));
    assert.ok(!r.text.includes('!accountage'), 'hidden by the streamer');
    assert.ok(!r.text.includes('!modstuff') && !r.text.includes('!so<'), 'mods-only commands are left out');
    assert.ok(!r.text.includes('!cfx'), 'the closed game');
    assert.ok(!r.text.includes(key), 'the key is not printed in the page');
    assert.ok(r.text.includes('/js/studio-web/public-page.js'), 'its own script is a file');
    // switched off again: gone
    await req(owner.a, 'PUT', '/stream/bot/api/basics/public-page', { public: false });
    db.profileRows[0].settings = JSON.stringify(fake.profile.settings);
    assert.equal((await req(a, 'GET', `/stream/bot/page/${key}`)).status, 404);
});

test('a scope the grant lacks: reads say so per feature; saves that need it are refused with the reason and the Connections link', async () => {
    const fake = fakeSb({ grantScopes: ['moderator:read:followers'] });
    const { a } = app({ fake });
    const ads = await req(a, 'GET', '/stream/bot/api/basics/ads');
    assert.equal(ads.status, 200);
    assert.equal(ads.body.grants['channel:read:ads'].ok, false);
    assert.equal(ads.body.grants['channel:read:ads'].state, 'missing_scope');
    const save = await req(a, 'PUT', '/stream/bot/api/basics/ads', { enabled: true, everyMin: 60, length: 90 });
    assert.equal(save.status, 409);
    assert.equal(save.body.reconnectHref, '/stream/bot/connections');
    assert.match(save.body.message, /read your ad schedule|channel:read:ads/);
    assert.equal(fake.profile.settings.autoAds, undefined, 'nothing saved');
    const off = await req(a, 'PUT', '/stream/bot/api/basics/ads', { enabled: false, everyMin: 60, length: 90 });
    assert.equal(off.status, 200, 'saving it switched off needs no scope');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/first-wave', { enabled: true, count: 3 })).status, 409, 'VIPs need channel:manage:vips');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/tags', { tags: 'Cozy' })).status, 409, 'tags need channel:manage:broadcast');
    assert.equal((await req(a, 'POST', '/stream/bot/api/basics/schedule', { startTime: '2026-12-01T19:00:00Z', timezone: 'UTC', durationMin: 60 })).status, 409, 'the schedule needs channel:manage:schedule');
    const so = await req(a, 'PUT', '/stream/bot/api/basics/shoutouts', { enabled: true, native: true, list: [{ login: 'wren' }] });
    assert.equal(so.status, 409);
    assert.match(so.body.message, /switch off "Also send the Twitch shoutout"/);
    assert.equal((await req(a, 'PUT', '/stream/bot/api/basics/shoutouts', { enabled: true, native: false, list: [{ login: 'wren' }] })).status, 200, 'chat lines alone need no scope');
    const cmds = await req(a, 'GET', '/stream/bot/api/basics/commands');
    assert.equal(cmds.body.titleGrant.ok, false, 'the commands page warns that !title changes need a reconnect');
    assert.equal(cmds.body.followGrant.ok, true);
    const bots = await req(a, 'GET', '/stream/bot/api/basics/bots');
    assert.equal(bots.status, 200);
    assert.equal(bots.body.unavailable, true, 'before migration 503 the page says so');
    assert.equal(bots.body.signIn.twitch, '/auth/twitch/streambot/bot');
});

test('the pages render in Dark, Light and Sand, link their scripts, and the nav reaches them', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = app({ theme });
        for (const p of ['commands', 'channel', 'timers']) {
            const r = await req(a, 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p} ${theme}: ${r.text.slice(0, 200)}`);
            assert.ok(r.text.includes(`data-theme="${theme}"`));
            assert.ok(r.text.includes(`/js/studio-web/${p}.js`));
            assert.ok(r.text.includes('/css/studio-web-basics.css'));
        }
    }
    const nav = read('dashboard/views/partials/studio-web-shell-open.ejs');
    for (const href of ['/studio/web/commands', '/studio/web/channel', '/studio/web/timers']) assert.ok(nav.includes(`'${href}'`), href);
    for (const f of ['commands.js', 'channel.js', 'timers.js']) {
        const src = read(`dashboard/public/js/studio-web/${f}`);
        assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), `${f} builds no markup from strings`);
    }
    const css = read('dashboard/public/css/studio-web-basics.css');
    assert.ok(!/#[0-9a-f]{3,6}\b/i.test(css), 'theme tokens only, no fixed colours');
});

test('the own bot sign-in reuses the registered callbacks (no new redirect URL)', () => {
    const tw = read('dashboard/routes/auth-twitch-streambot.js');
    assert.match(tw, /streamBotOwnBotState/);
    assert.ok(!/redirect_uri: `\$\{DASHBOARD_URL\}\/auth\/twitch\/streambot\/bot/.test(tw));
    const kick = read('dashboard/routes/auth-tokes-bot.js');
    assert.match(kick, /kickOwnBotState/);
    assert.match(read('dashboard/routes/studio-web-basics.js'), /redirect_uri: `\$\{DASHBOARD_URL\}\/tokes-bot\/auth\/kick\/callback`/);
});
