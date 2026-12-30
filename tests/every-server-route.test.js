import { wholeDashboard } from './fixtures/whole-dashboard.js';
import { HERE, THERE, OURS, THEIRS } from './fixtures/two-servers.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Every route of a server, /manage/:guildId/... and /api/guilds/:guildId/..., and every other one with a server's id in its address, as
 * Express has them in the running dashboard, those that are written later included: who gets in, and that none of the first takes a
 * channel of another server. No database, Discord or network.
 */
const site = await wholeDashboard();
const { forgetGuildAccess, NOT_ASKED } = await import('../dashboard/services/guild-access.js');
const all = [...new Map(site.routes().filter((r) => typeof r.path === 'string').map((r) => [`${r.method} ${r.path}`, r])).values()];
const routes = all.filter((r) => /^\/(?:manage|api\/guilds)\/:/.test(r.path));
const changes = routes.filter((r) => r.method !== 'GET' && r.method !== 'HEAD');
const elsewhere = all.filter((r) => !routes.includes(r) && /:guildId\b/.test(r.path));

// Open to everybody, each with the reason. Nothing here may take a channel or role; the first may not read anything either.
const OLD_ADDRESS = 'the old address of a page: it only sends on to ?page=, where the sign-in is asked for';
const PUBLIC = {
    ...Object.fromEntries(['achievements', 'confessions', 'emojistats', 'event-schedule', 'serverstats', 'sticky', 'timecapsules', 'weather'].map((page) => [`GET /manage/:guildId/${page}`, OLD_ADDRESS])),
    'GET /lb/:guildId': 'the public leaderboard of a server, while its levels are switched on',
    'GET /supporters/:guildId': 'the public list of a server\'s supporters, while that is switched on',
    'GET /cah/leaderboard/:guildId([0-9]{17,20})': 'who won the card games of a server',
};
const isPublic = (r) => Object.hasOwn(PUBLIC, `${r.method} ${r.path}`);
// Open to everybody who is signed in: the reason, and the only answer they may get.
const ANYBODY = {
    'GET /auth/twitch/broadcaster-write/:guildId': { why: 'only starts the sign-in at Twitch: the way back takes no other account than the one connected to that server',
        answer: (a) => a.status === 302 && a.to.startsWith('https://id.twitch.tv/') },
    'DELETE /api/me/go-live-pings/:guildId/:streamerId': { why: 'takes a streamer off their own list, also after they left that server: nothing but rows with their own id (core/go-live-pings.js forgetTellMe)',
        answer: (a) => a.status === 200 && a.text === '{"success":true}' },
};

const OUTSIDER = { id: '300000000000000009', username: 'kestrel', guilds: [{ id: THERE, owner: true, permissions: '8' }] };
const MANAGER = { id: '300000000000000008', username: 'ada', guilds: [{ id: HERE, permissions: '32' }] };
let discord = 'answers';
site.w.guild.members.fetch = async (who) => {
    const id = typeof who === 'object' ? who.user : who;
    if (discord !== 'answers') throw new Error('Discord did not answer');
    if (id !== MANAGER.id) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
    return { id, permissions: { has: (flag) => [flag].flat().every((f) => f === 32n || f === 'ManageGuild') }, roles: { cache: new Map(), highest: { position: 1 } } };
};
test.after(() => site.close());
test.beforeEach(() => { discord = 'answers'; forgetGuildAccess(); });

/** The address with something in every place: the server first, then ids, words or numbers as the names suggest. */
function filled(path, channel = OURS) {
    let first = true;
    return path.replace(/:(\w+)(\((?:[^()]|\([^()]*\))*\))?\??/g, (_all, name, re) => {
        if (first) { first = false; return HERE; }
        if (re?.includes('|')) return re.slice(1).split('|')[0];
        return !re && /channel/i.test(name) ? channel : '1';
    }).replace(/\*/g, 'x');
}
/** Ask every route the same; what does not answer as it should comes back as "METHOD path: answer". */
async function wrong(list, options, fine) {
    const bad = [];
    for (let i = 0; i < list.length; i += 24) {
        await Promise.all(list.slice(i, i + 24).map(async (r) => {
            const a = await site.ask(r.method, filled(r.path, options.channel), options);
            if (!fine(a, r)) bad.push(`${r.method} ${r.path}: ${a.status} ${a.to || a.text.replace(/\s+/g, ' ').slice(0, 120)}`);
        }));
    }
    return bad;
}

test('the list is the real one', () => {
    assert.ok(routes.length > 900 && changes.length > 500, `${routes.length} routes, ${changes.length} that change something`);
    for (const known of ['GET /manage/:guildId', 'POST /manage/:guildId/update-welcome', 'POST /manage/:guildId/ticket/:ticketId/reply', 'PUT /api/guilds/:guildId/scheduled-messages/:id', 'POST /api/guilds/:guildId/bot-messages/message/:channelId/:messageId/edit']) {
        assert.ok(routes.some((r) => `${r.method} ${r.path}`.replace('/api/guilds', '/manage') === known.replace('/api/guilds', '/manage')), known);
    }
    for (const name of Object.keys({ ...PUBLIC, ...ANYBODY })) assert.ok(all.some((r) => `${r.method} ${r.path}` === name), `${name} is public but does not exist any more`);
    assert.deepEqual(site.failed, [], 'every group of routes loaded');
});

test('a server named in any other address: not without a sign-in, and not for somebody who is not in that server', async () => {
    assert.ok(elsewhere.length >= 20, `${elsewhere.length} routes`);
    const closed = elsewhere.filter((r) => !isPublic(r));
    assert.deepEqual(await wrong(closed, { channel: THEIRS, body: { channel_id: THEIRS } }, (a) => a.status === 401 || a.status === 403 || (a.status === 302 && a.to.startsWith('/auth/discord'))), []);
    assert.deepEqual(await wrong(closed, { user: OUTSIDER, body: { channel_id: OURS } }, (a, r) => (ANYBODY[`${r.method} ${r.path}`] ? ANYBODY[`${r.method} ${r.path}`].answer(a) : a.status === 403 || a.status === 404)), []);
});

test('nobody signed in: sent to the sign-in, whatever the request names', async () => {
    assert.deepEqual(await wrong(routes, { channel: THEIRS, body: { channel_id: THEIRS } }, (a, r) => (isPublic(r)
        ? a.status === 302 && a.to.startsWith(`/manage/${HERE}?page=`)
        : a.status === 401 || a.status === 403 || (a.status === 302 && a.to.startsWith('/auth/discord')))), []);
});

test('somebody who manages another server is refused everywhere', async () => {
    assert.deepEqual(await wrong(routes, { user: OUTSIDER, body: { channel_id: OURS } }, (a, r) => (isPublic(r) ? a.status === 302 : a.status === 403)), []);
});

test('somebody who manages this server is refused with a channel of another one, in whatever they send', async () => {
    assert.deepEqual(await wrong(changes, { user: MANAGER, body: { some: [{ where: THEIRS }] } }, (a) => a.status === 400 && /That channel is not in this server\./.test(a.text)), []);
});

test('while Discord does not answer, nothing can be changed by the rights from the sign-in', async () => {
    discord = 'is away';
    assert.deepEqual(await wrong(changes, { user: MANAGER, body: {} }, (a) => a.status === 503 && a.text.includes(NOT_ASKED)), []);
    const looks = await site.ask('GET', `/api/guilds/${HERE}/giveaways/host-roles`, { user: MANAGER });
    assert.equal(looks.status, 200, 'looking goes on');
});

test('a server none of our bots is in: no page of it answers, whatever the sign-in says', async () => {
    // Every route behind these gates has the server at hand, so one that checks an id only `if (guild)` never saves it unchecked.
    const { cache } = site.w.client.guilds;
    cache.delete(HERE);
    try {
        for (const user of [MANAGER, { ...MANAGER, guilds: [] }]) {
            assert.deepEqual(await wrong(routes, { user, body: { channel_id: OURS } }, (a, r) => (isPublic(r) ? a.status === 302 : a.status === 403 || a.status === 503)), []);
        }
    } finally { cache.set(HERE, site.w.guild); }
});
