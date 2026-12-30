// Application-security fixes from the 2026-11-22 audit (H1-H6, M2-M13, L1/L2/L6/L12/L21, S4).
// No MySQL, Redis or Discord needed (tests/ci-list.txt).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

process.env.SESSION_SECRET ||= 'test-session-secret-for-appsec-tests';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEWS = path.join(ROOT, 'dashboard', 'views');

const { assertPublicUrl, isPublicHttpUrl, isBlockedAddress, ownInterfaceBlocks } = await import('../utils/safe-fetch.js');
const { parseRecoCardsUrl, browserRequestAllowed } = await import('../utils/browser-guard.js');
const card = await import('../utils/card-safety.js');
const { timestampFresh, firstDelivery, _resetMemory } = await import('../utils/webhook-replay.js');
const { liveGuildAccess, forgetGuildAccess } = await import('../dashboard/services/guild-access.js');
const { checkRtmpDestination } = await import('../dashboard/services/stream-store.js');
const { secretMatches, filterReachable } = await import('../dashboard/routes/stream-internal.js');
const { checkDestinationUrl } = await import('../stream-relay/src/dest-guard.js');
const { stateMatches } = await import('../dashboard/routes/auth-twitch.js');
const { kofiVerificationStatus } = await import('../dashboard/routes/webhooks/kofi.js');
const { socketCanManageGuild, socketMayRead, recheckSocket } = await import('../dashboard/socket/index.js');
const { configHandler } = await import('../dashboard/socket/handlers/config.js');
const { allowGuildGame } = await import('../dashboard/routes/cah.js');

const publicDns = async () => [{ address: '8.8.8.8', family: 4 }];
const dnsTo = (address) => async () => [{ address, family: address.includes(':') ? 6 : 4 }];

function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, out); else if (p.endsWith('.ejs')) out.push(p);
    }
    return out;
}

// ---------------------------------------------------------------- H1 / L11: JSON inside <script>

test('H1: no view prints raw JSON.stringify with <%- (every one goes through the < > & U+2028/9 encoder)', () => {
    const bad = [];
    for (const f of walk(VIEWS)) {
        const src = fs.readFileSync(f, 'utf8');
        for (const m of src.matchAll(/<%-\s*JSON\.stringify\(/g)) {
            bad.push(`${path.relative(ROOT, f)}:${src.slice(0, m.index).split('\n').length}`);
        }
    }
    assert.deepEqual(bad, []);
});

test('H1: the encoder turns a hostile role name into inert JSON that parses back to the same string', () => {
    const tpl = fs.readFileSync(path.join(VIEWS, 'manage-tailwind.ejs'), 'utf8')
        .split('\n').find(l => l.includes('roles: <%-'));
    assert.ok(tpl, 'manage-tailwind roles line');
    const line = tpl.trim().replace(/^roles:\s*/, '');
    const name = '</script><script>alert(1)</script>&\u2028\u2029<!--';
    const out = ejs.render(line, { roles: [{ id: '1', name, color: 0 }] });
    assert.ok(!/[<>&\u2028\u2029]/.test(out), out);
    assert.equal(JSON.parse(out)[0].name, name);
});

test('H1: the manage pages and CAH views compile', () => {
    for (const v of ['manage-tailwind.ejs', 'cah-game.ejs', 'cah-lobby.ejs', 'bot-management-tailwind.ejs', 'birthday-card.ejs']) {
        ejs.compile(fs.readFileSync(path.join(VIEWS, v), 'utf8'), { filename: path.join(VIEWS, v) });
    }
});

// ---------------------------------------------------------------- H2 / H3: cards

test('H2: card URLs keep http(s) and same-origin paths, drop javascript:, data:, protocol-relative', () => {
    assert.equal(card.safeCardUrl('https://example.com/wish'), 'https://example.com/wish');
    assert.equal(card.safeCardUrl('/uploads/x.png'), '/uploads/x.png');
    for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.example/x', '/\\evil.example', 'ftp://x/y', '/x" onmouseover="a']) {
        assert.equal(card.safeCardUrl(bad), null, bad);
    }
    assert.equal(card.safeCssColor('#ff00aa'), '#ff00aa');
    assert.equal(card.safeCssColor('red;background:url(x)'), null);
    assert.equal(card.safeFontName('Dancing Script'), 'Dancing Script');
    assert.equal(card.safeFontName("x'; background:url(y)"), null);
    const r = card.sanitizeCardForRender({ id: 1, wishlist_url: 'javascript:alert(1)', profile_link: 'https://ok.example', header_bg_color: 'x;y', title_font: 'Inter' });
    assert.equal(r.wishlist_url, null);
    assert.equal(r.profile_link, 'https://ok.example/');
    assert.equal(r.header_bg_color, null);
    assert.equal(r.title_font, 'Inter');
});

test('H3: ownership cookie is signed; forged, tampered and legacy cookies give no rights', () => {
    const value = card.encodeOwnedCards([5, 9]);
    assert.deepEqual([...card.decodeOwnedCards(value)], [5, 9]);
    const [payload, sig] = value.split('~');
    assert.equal(card.decodeOwnedCards(`${payload}.77~${sig}`).size, 0, 'added id');
    assert.equal(card.decodeOwnedCards('5.9.77~AAAA').size, 0, 'made-up signature');
    assert.equal(card.decodeOwnedCards(card.encodeOwnedCards([5], 'another-key')).size, 0, 'other key');

    const target = { id: 77, slug: 'happy-birthday-abc', creator_user_id: '111', user_id: null };
    assert.equal(card.isCardOwner({ cookies: { my_cards: JSON.stringify(['happy-birthday-abc']) } }, target), false, 'old unsigned slug cookie');
    assert.equal(card.isCardOwner({ cookies: { cf_my_cards: card.encodeOwnedCards([77]) } }, target), true);
    assert.equal(card.isCardOwner({ cookies: {}, user: { id: '111' } }, target), true, 'signed-in creator');
    assert.equal(card.isCardOwner({ cookies: {}, user: { id: '222' } }, target), false);
});

// ---------------------------------------------------------------- H6 / M8 / M9 / M10 / L12: outbound URL guard

test('URL guard: private, loopback, link-local, CGNAT, metadata, this host and mapped IPv6 are refused', async () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0',
        '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::']) {
        assert.equal(isBlockedAddress(a), true, a);
    }
    assert.equal(isBlockedAddress('8.8.8.8'), false);
    // this host's own interface addresses (its public origin address included) are refused too
    for (const block of ownInterfaceBlocks()) assert.equal(isBlockedAddress(block.split('/')[0]), true, block);
    assert.deepEqual(ownInterfaceBlocks({ eth0: [{ family: 'IPv4', address: '198.51.100.7', internal: false }, { family: 'IPv6', address: '2001:db8:1:2::9', internal: false }], lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }),
        ['198.51.100.7/32', '2001:db8:1:2::9/64']);
    await assert.rejects(assertPublicUrl('http://127.0.0.1:3300/'), /port|private/);
    await assert.rejects(assertPublicUrl('http://internal.example/', { resolver: dnsTo('10.0.0.5') }), /private/);
    await assert.rejects(assertPublicUrl('http://rebind.example/', { resolver: async () => [{ address: '8.8.8.8' }, { address: '127.0.0.1' }] }), /private/);
    await assert.rejects(assertPublicUrl('file:///etc/passwd'), /Only/);
    await assert.rejects(assertPublicUrl('http://user:pw' + String.fromCharCode(64) + 'example.com/', { resolver: publicDns }), /username/);
    assert.equal(await isPublicHttpUrl('https://example.com/a', { resolver: publicDns }), true);
    assert.equal(await isPublicHttpUrl('http://localhost/'), false);
});

test('M10: RTMP destinations: public hosts on 1935/443/default only, checked again by the relay', async () => {
    assert.equal((await checkRtmpDestination('rtmp://live.example/app', { resolver: publicDns })).ok, true);
    assert.equal((await checkRtmpDestination('rtmps://live.example:443/app', { resolver: publicDns })).ok, true);
    assert.equal((await checkRtmpDestination('rtmp://127.0.0.1:6379/x')).ok, false);
    assert.equal((await checkRtmpDestination('rtmp://live.example:22/app', { resolver: publicDns })).ok, false);
    assert.equal((await checkRtmpDestination('rtmp://inside.example/app', { resolver: dnsTo('10.0.0.9') })).ok, false);
    assert.equal((await checkRtmpDestination('http://live.example/app', { resolver: publicDns })).ok, false);

    assert.equal((await checkDestinationUrl('rtmp://live.example/app', publicDns)).ok, true);
    assert.equal((await checkDestinationUrl('rtmp://10.0.0.2/app', publicDns)).ok, false);
    assert.equal((await checkDestinationUrl('rtmp://[::ffff:127.0.0.1]/app', publicDns)).ok, false);
    assert.equal((await checkDestinationUrl('rtmp://live.example/app', dnsTo('169.254.169.254'))).ok, false);

    const failed = [];
    const kept = await filterReachable([{ id: 1, rtmp_url: 'good' }, { id: 2, rtmp_url: 'bad' }], failed,
        async (u) => (u === 'good' ? { ok: true } : { ok: false, error: 'nope' }));
    assert.deepEqual(kept.map(d => d.id), [1]);
    assert.equal(failed[0].id, 2);
    assert.equal(secretMatches('abc', 'abc'), true);
    assert.equal(secretMatches('abd', 'abc'), false);
    assert.equal(secretMatches(undefined, 'abc'), false);
    assert.equal(secretMatches('x', undefined), false);
});

test('H6: RecoCards import only takes real recocards.com boards; the browser cannot reach private hosts', async () => {
    assert.equal(parseRecoCardsUrl('https://recocards.com/board/abc123'), 'https://recocards.com/board/abc123');
    assert.equal(parseRecoCardsUrl('https://www.recocards.com/board/x?y=1'), 'https://www.recocards.com/board/x?y=1');
    for (const bad of ['https://evil.example/?recocards.com/board/x', 'http://127.0.0.1:3300/?recocards.com/board/',
        'http://recocards.com/board/x', 'https://recocards.com.evil.example/board/x', 'https://recocards.com/admin', 'https://u:p' + String.fromCharCode(64) + 'recocards.com/board/x']) {
        assert.equal(parseRecoCardsUrl(bad), null, bad);
    }
    const nav = ['recocards.com', 'www.recocards.com'];
    const resolve = async (h) => { if (h === 'cdn.example') return { address: '8.8.8.8' }; throw new Error('private'); };
    assert.equal(await browserRequestAllowed({ url: 'https://recocards.com/board/x', isNavigation: true, navigationHosts: nav, resolve: async () => ({}) }), true);
    assert.equal(await browserRequestAllowed({ url: 'https://evil.example/', isNavigation: true, navigationHosts: nav, resolve: async () => ({}) }), false);
    assert.equal(await browserRequestAllowed({ url: 'https://cdn.example/a.js', isNavigation: false, navigationHosts: nav, resolve }), true);
    assert.equal(await browserRequestAllowed({ url: 'http://127.0.0.1:9090/', isNavigation: false, navigationHosts: nav, resolve }), false);
    assert.equal(await browserRequestAllowed({ url: 'https://inside.example/', isNavigation: false, navigationHosts: nav, resolve }), false);
    assert.equal(await browserRequestAllowed({ url: 'file:///etc/passwd', isNavigation: false, navigationHosts: nav, resolve }), false);
});

// ---------------------------------------------------------------- H4: live guild check

function fakeGuild({ fetchError = null, ok = true } = {}) {
    let fetches = 0;
    const guild = { id: '123456789012345678', members: { fetch: async () => { fetches++; if (fetchError) throw fetchError; return {}; } } };
    return { guild, access: async () => ({ ok, viaManager: false }), fetches: () => fetches };
}

test('H4: demoted or removed admins are refused; answers are cached 5 minutes; outages are "unknown"', async () => {
    forgetGuildAccess();
    const now = 1_000_000;
    const demoted = fakeGuild({ ok: false });
    assert.equal((await liveGuildAccess(demoted.guild, 'u1', { now, access: demoted.access })).ok, false);

    forgetGuildAccess();
    const gone = fakeGuild({ fetchError: Object.assign(new Error('Unknown Member'), { code: 10007 }) });
    assert.equal((await liveGuildAccess(gone.guild, 'u2', { now, access: gone.access })).ok, false);

    forgetGuildAccess();
    const outage = fakeGuild({ fetchError: new Error('ECONNRESET') });
    assert.equal((await liveGuildAccess(outage.guild, 'u3', { now, access: outage.access })).ok, null);

    forgetGuildAccess();
    const admin = fakeGuild({ ok: true });
    assert.equal((await liveGuildAccess(admin.guild, 'u4', { now, access: admin.access })).ok, true);
    const again = await liveGuildAccess(admin.guild, 'u4', { now: now + 60_000, access: admin.access });
    assert.equal(again.cached, true);
    assert.equal(admin.fetches(), 1);
    await liveGuildAccess(admin.guild, 'u4', { now: now + 6 * 60_000, access: admin.access });
    assert.equal(admin.fetches(), 2, 'refetched after the TTL');
});

// ---------------------------------------------------------------- H5: sockets

test('H5: sockets: anonymous and guest users cannot join guild rooms; config:get needs an authorised join', async () => {
    const guild = { id: '123456789012345678' };
    const resolveGuild = () => guild;
    assert.equal(await socketCanManageGuild(undefined, guild.id, { resolveGuild }), false);
    assert.equal(await socketCanManageGuild({ id: 'g_1', kind: 'guest' }, guild.id, { resolveGuild }), false);
    assert.equal(await socketCanManageGuild({ id: '222' }, guild.id, { resolveGuild, access: async () => ({ ok: false }) }), false);
    assert.equal(await socketCanManageGuild({ id: '222' }, guild.id, { resolveGuild, access: async () => ({ ok: null }) }), false);
    assert.equal(await socketCanManageGuild({ id: '222' }, guild.id, { resolveGuild, access: async () => ({ ok: true }) }), true);
    assert.equal(await socketCanManageGuild({ id: '222' }, 'not-a-snowflake', { resolveGuild, access: async () => ({ ok: true }) }), false);
    assert.equal(await socketCanManageGuild({ id: '222' }, guild.id, { resolveGuild: () => null, access: async () => ({ ok: true }) }), false);

    const handlers = {}, emitted = [];
    const socket = { on: (ev, fn) => { handlers[ev] = fn; }, emit: (ev, data) => emitted.push([ev, data]), authorizedGuilds: new Set() };
    configHandler({}, socket);
    assert.equal(handlers['config:update'], undefined, 'config:update removed');
    await handlers['config:get']({ guildId: guild.id, feature: 'moderation' });
    assert.deepEqual(emitted[0], ['config:error', { feature: 'moderation', error: 'Not authorized for this guild' }]);
    assert.equal(socketMayRead(socket, guild.id), false);
    socket.authorizedGuilds.add(guild.id);
    assert.equal(socketMayRead(socket, guild.id), true);

    // An open tab: whoever loses the rights stops receiving; an outage at Discord changes nothing.
    const left = [];
    Object.assign(socket, { user: { id: '222' }, leave: (room) => left.push(room) });
    for (const ok of [true, null]) await recheckSocket(socket, { resolveGuild, access: async () => ({ ok }) });
    assert.deepEqual([socketMayRead(socket, guild.id), left], [true, []]);
    await recheckSocket(socket, { resolveGuild, access: async () => ({ ok: false }) });
    assert.deepEqual([socketMayRead(socket, guild.id), left, emitted.at(-1)], [false, [`guild:${guild.id}`], ['guild:denied', { guildId: guild.id }]]);
});

// ---------------------------------------------------------------- M11 / M12: webhooks

test('M11: Ko-fi refuses payments without a usable verification token, and with a wrong one', () => {
    const cfg = { guild_id: '1' };
    assert.equal(kofiVerificationStatus(cfg, { verificationToken: 'x' }, () => null), 503);
    assert.equal(kofiVerificationStatus(cfg, { verificationToken: 'wrong' }, () => 'right'), 401);
    assert.equal(kofiVerificationStatus(cfg, {}, () => 'right'), 401);
    assert.equal(kofiVerificationStatus(cfg, { verificationToken: 'right' }, () => 'right'), null);
});

test('M12: Kick deliveries: stale or missing timestamps refused, repeated message ids dropped', async () => {
    const now = Date.parse('2026-11-22T12:00:00Z');
    assert.equal(timestampFresh('2026-11-22T11:55:00Z', { now }), true);
    assert.equal(timestampFresh('2026-11-22T11:45:00Z', { now }), false);
    assert.equal(timestampFresh('2026-11-22T12:15:00Z', { now }), false);
    assert.equal(timestampFresh(undefined, { now }), false);
    assert.equal(timestampFresh('yesterday', { now }), false);
    _resetMemory();
    const noRedis = async () => null;
    assert.equal(await firstDelivery('kick', '01JABC', { getRedis: noRedis }), true);
    assert.equal(await firstDelivery('kick', '01JABC', { getRedis: noRedis }), false);
    assert.equal(await firstDelivery('kick', undefined, { getRedis: noRedis }), false);
    const seen = new Set();
    const fakeRedis = async () => ({ set: async (k) => (seen.has(k) ? null : (seen.add(k), 'OK')) });
    assert.equal(await firstDelivery('kick', 'X', { getRedis: fakeRedis }), true);
    assert.equal(await firstDelivery('kick', 'X', { getRedis: fakeRedis }), false);
});

// ---------------------------------------------------------------- small ones

test('S4/L1: OAuth state compare; Discord strategy asks for state', () => {
    assert.equal(stateMatches('abc', 'abc'), true);
    assert.equal(stateMatches('abd', 'abc'), false);
    assert.equal(stateMatches(undefined, 'abc'), false);
    const server = fs.readFileSync(path.join(ROOT, 'dashboard', 'server.js'), 'utf8');
    assert.match(server, /prompt: 'none',[\s\S]{0,400}state: true/);
});

test('M3: guild-tied CAH games: at most 5 per user per 10 minutes', () => {
    const t = 5_000_000;
    for (let i = 0; i < 5; i++) assert.equal(allowGuildGame('cah-user', t + i), true);
    assert.equal(allowGuildGame('cah-user', t + 10), false);
    assert.equal(allowGuildGame('cah-user', t + 11 * 60_000), true);
});

test('M5/M13/M7: ebook upload and GitLab webhook are gone; import-card checks auth before the upload', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'dashboard', 'routes', 'ebook-record.js')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'dashboard', 'routes', 'gitlab-webhook.js')), false);
    const server = fs.readFileSync(path.join(ROOT, 'dashboard', 'server.js'), 'utf8');
    assert.match(server, /'\/manage\/:guildId\/birthday\/import-card', checkAuth, checkGuildAdmin, uploadLarge\.fields/);
    // The other uploads of a server too: a stranger's files are not taken in before the answer is no.
    const uploads = server.match(/app\.post\('\/manage\/[^']+',[^\n]*\bupload\w*\./g);
    assert.ok(uploads.length >= 7, 'the routes are found');
    for (const route of uploads) assert.match(route, /', checkAuth, checkGuildAdmin, upload\w*\.$/);
    assert.doesNotMatch(server, /'\/api\/ebook\/record'|'\/api\/webhooks\/gitlab'/);
    const audio = server.slice(server.indexOf("app.get('/card/resolve-audio'"), server.indexOf('// Turnstile on guest signing'));
    assert.ok(audio.length > 100);
    assert.doesNotMatch(audio, /--cookies/, 'card music never uses the owner cookie jar');
    assert.match(audio, /'--', parsed\.href/);
    assert.match(audio, /ytdlpPool\.execute\(args/, 'and goes through the pool, where links that lead to other sites get the proxy');
    assert.doesNotMatch(audio, /spawn\(/);
});
