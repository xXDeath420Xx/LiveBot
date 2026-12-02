/*
 * /api/guilds/:guildId/bot-profile (dashboard/routes/api/features/bot-profile.js): the route's own rules with Discord and
 * the database replaced by fakes (DB-free), and that it is mounted behind the guild-admin gate and the global CSRF check.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createBotProfileRouter } from '../dashboard/routes/api/features/bot-profile.js';
import { COOLDOWN_MS, IMAGE_MAX_BYTES } from '../core/bot-server-profile.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUILD = '999000000000000611';
const BOT = '999000000000000612';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

function harness({ row = null, applyImpl, guildMissing = false, now = 1_800_000_000_000 } = {}) {
    const state = { rows: new Map(row ? [[GUILD, row]] : []), applied: [], logs: [], saved: [] };
    const pool = {
        async execute(sql, params) {
            if (/^SELECT bio, changed_at FROM bot_server_profile/.test(sql)) { const r = state.rows.get(params[0]); return [r ? [r] : []]; }
            if (/^INSERT INTO bot_server_profile/.test(sql)) {
                const [gid, bio, at, bioChanged] = params;
                const prev = state.rows.get(gid) || { bio: null };
                state.rows.set(gid, { bio: bioChanged ? bio : prev.bio, changed_at: at });
                state.saved.push(params);
                return [{ affectedRows: 1 }];
            }
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
    const guild = { id: GUILD, members: { me: { id: BOT, nickname: null, avatar: null, banner: null } } };
    const client = { user: { id: BOT }, guilds: { cache: new Map(guildMissing ? [] : [[GUILD, guild]]) } };
    const router = createBotProfileRouter({
        pool,
        getClient: () => client,
        now: () => now,
        apply: async (args) => { state.applied.push(args); return applyImpl ? applyImpl(args) : { nick: null, avatar: 'newavatar', banner: null }; },
        logFeatureEvent: (g, action, details) => { state.logs.push({ guild: g(), action, details: details() }); },
    });
    const app = express();
    app.use((req, _res, next) => { req.user = { id: '555000000000000001', username: 'admin' }; next(); });
    app.use('/api/guilds/:guildId/bot-profile', router);
    return { app, state };
}

async function call(h, method, form, guildId = GUILD) {
    const server = h.app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${guildId}/bot-profile`, { method, body: form });
        return { status: res.status, body: await res.json() };
    } finally { server.close(); }
}

function formOf(fields = {}, files = {}) {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    for (const [k, buf] of Object.entries(files)) f.append(k, new Blob([buf], { type: 'application/octet-stream' }), `${k}.bin`);
    return f;
}

test('a valid save edits the bot of that server once, names the dashboard user, records the bio and logs it', async () => {
    const h = harness();
    const r = await call(h, 'PUT', formOf({ bio: 'Hello there' }, { avatar: PNG }));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.changed, ['avatar', 'bio']);
    assert.equal(h.state.applied.length, 1);
    const a = h.state.applied[0];
    assert.equal(a.guildId, GUILD);
    assert.ok(a.body.avatar.startsWith('data:image/png;base64,'));
    assert.equal(a.body.bio, 'Hello there');
    assert.match(a.reason, /by admin \(555000000000000001\)/);
    assert.equal(r.body.profile.bio, 'Hello there');
    assert.match(r.body.profile.avatarUrl, /\/avatars\/newavatar\.png/);
    assert.equal(r.body.profile.cooldownLeftMs, COOLDOWN_MS);
    assert.equal(h.state.rows.get(GUILD).bio, 'Hello there');
    assert.equal(h.state.logs.length, 1);
    assert.equal(h.state.logs[0].action, 'http.botProfile');
    assert.match(h.state.logs[0].details.description, /Avatar replaced\nBio set: Hello there/);
    assert.equal(h.state.logs[0].details.fields[0][0], 'By');
});

test('a second change inside a minute is refused with the time left, and Discord is not called', async () => {
    const now = 1_800_000_000_000;
    const h = harness({ row: { bio: null, changed_at: now - 20_000 }, now });
    const r = await call(h, 'PUT', formOf({ bio: 'again' }));
    assert.equal(r.status, 429);
    assert.equal(r.body.retryAfterSeconds, 40);
    assert.match(r.body.error, /Try again in 40 seconds/);
    assert.equal(h.state.applied.length, 0);
    const later = harness({ row: { bio: null, changed_at: now - COOLDOWN_MS - 1 }, now });
    assert.equal((await call(later, 'PUT', formOf({ bio: 'again' }))).status, 200);
});

test('resets send null, an untouched bio is not re-sent, and a clean save keeps the old bio when only the avatar changes', async () => {
    const h = harness({ row: { bio: 'Keep me', changed_at: 0 } });
    const r = await call(h, 'PUT', formOf({ reset_avatar: 'on', reset_banner: 'on', bio: 'Keep me' }));
    assert.equal(r.status, 200);
    assert.deepEqual(h.state.applied[0].body, { avatar: null, banner: null });
    assert.equal(h.state.rows.get(GUILD).bio, 'Keep me');
    assert.equal(r.body.profile.bio, 'Keep me');

    const clear = harness({ row: { bio: 'Old', changed_at: 0 } });
    await call(clear, 'PUT', formOf({ reset_bio: 'on' }));
    assert.deepEqual(clear.state.applied[0].body, { bio: null });
    assert.equal(clear.state.rows.get(GUILD).bio, null);
});

test('bad input is refused before Discord is called: not an image, bio too long, nothing to change', async () => {
    const h = harness();
    let r = await call(h, 'PUT', formOf({}, { avatar: Buffer.from('definitely not an image, just text') }));
    assert.equal(r.status, 400); assert.match(r.body.error, /PNG, JPEG, GIF or WebP/);
    r = await call(h, 'PUT', formOf({ bio: 'x'.repeat(500) }));
    assert.equal(r.status, 400); assert.match(r.body.error, /characters/);
    r = await call(h, 'PUT', formOf({ bio: '' }));
    assert.equal(r.status, 400); assert.match(r.body.error, /nothing to change/);
    assert.equal(h.state.applied.length, 0);
    assert.equal(h.state.logs.length, 0);
});

test('an image over the size cap is refused with 413', async () => {
    const h = harness();
    const r = await call(h, 'PUT', formOf({}, { banner: Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]) }));
    assert.equal(r.status, 413);
    assert.match(r.body.error, /8 MB/);
    assert.equal(h.state.applied.length, 0);
});

test('what Discord says is shown in plain words, nothing is recorded or logged, and the minute is not used up', async () => {
    const err = Object.assign(new Error('Invalid Form Body'), { name: 'DiscordAPIError[50035]', code: 50035, status: 400,
        rawError: { errors: { banner: { _errors: [{ message: 'Animated banners need Nitro.' }] } } } });
    const h = harness({ applyImpl: () => { throw err; } });
    const r = await call(h, 'PUT', formOf({}, { banner: PNG }));
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'Discord rejected the banner: Animated banners need Nitro.');
    assert.equal(h.state.rows.size, 0);
    assert.equal(h.state.logs.length, 0);
    // the retry is allowed straight away
    const retry = await call(h, 'PUT', formOf({}, { banner: PNG }));
    assert.equal(retry.status, 502);
});

test('a bot that is not connected to the server, or a bad server id, is refused', async () => {
    const h = harness({ guildMissing: true });
    assert.equal((await call(h, 'PUT', formOf({ bio: 'x' }))).status, 409);
    assert.equal((await call(h, 'GET')).status, 409);
    assert.equal((await call(harness(), 'PUT', formOf({ bio: 'x' }), 'notanid')).status, 400);
});

test('GET shows the current server profile from the bot member and the stored bio', async () => {
    const h = harness({ row: { bio: 'Stored', changed_at: 0 } });
    const r = await call(h, 'GET');
    assert.equal(r.status, 200);
    assert.equal(r.body.profile.bio, 'Stored');
    assert.equal(r.body.profile.hasServerAvatar, false);
});

test('mounted behind the guild-admin gate, after login, with the page, nav and CSRF wiring in place', () => {
    const index = fs.readFileSync(path.join(root, 'dashboard/routes/api/index.js'), 'utf8');
    const gate = index.indexOf("router.use('/guilds/:guildId', apiCheckGuildAdmin, botContext);");
    const login = index.indexOf('router.use(apiCheckAuth);');
    const mount = index.indexOf("router.use('/guilds/:guildId/bot-profile', botProfileRoutes);");
    assert.ok(login > 0 && gate > login && mount > gate, 'apiCheckAuth, then the guild-admin gate, then the route');

    const route = fs.readFileSync(path.join(root, 'dashboard/routes/api/features/bot-profile.js'), 'utf8');
    assert.doesNotMatch(route, /isSuperAdmin|checkGuildAdmin|skipCsrf/, 'the route adds no bypass of its own');
    assert.match(route, /getClientForGuild/, 'acts through the bot that serves the server');

    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const skipLine = server.split('\n').find((l) => l.includes('const DASHBOARD_ACTION_SKIP =')) || '';
    assert.match(skipLine, /[(|]bot-profile[|)]/, 'the generic dashboard-action log skips this route (it has its own log entry)');
    assert.match(server, /botServerProfile: botServerProfile,/);
    for (const shell of ['manage-tailwind.ejs', 'manage-classic.ejs']) {
        assert.match(fs.readFileSync(path.join(root, 'dashboard/views', shell), 'utf8'), /'appearance': \{ partial: 'appearance', data: \{[^}]*botServerProfile/, shell);
    }
});
