/*
 * /home, the start page after signing in (dashboard/routes/home.js), for the people who open it: somebody with servers and
 * channels, somebody new, a helper on another channel, a manager by role, and a Kick or Twitch sign-in without Discord. It never
 * waits for Discord or Kick, writes nothing, and shows only what is the person's own.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { createHomeRouter, orderServers, otherSignIns } = await import('../dashboard/routes/home.js');
const { layoutLocals } = await import('../core/site-places.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { default: pool } = await import('../utils/db.js');
test.after(() => pool.end().catch(() => {}));

const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: true });
const ME = '100000000000000009';
const g = (n, more = {}) => ({ id: `10000000000000000${n}`, name: `Server ${n}`, icon: null, ...more });

/** A stream bot store with one person's profile; it has no way to write. */
const store = ({ profile = { id: 7, ownerDiscordId: ME }, channels = [], devices = [], events = [] } = {}) => ({
    getProfileByOwner: async (id) => (id === ME ? profile : null), listChannels: async () => channels, listDevices: async () => devices, listEvents: async (_p, { type }) => events.filter((e) => e.type === type),
});
const TWITCH = { id: 1, platform: 'twitch', platform_user_id: '700000001', login: 'owl', display_name: 'Owl' }, KICK = { id: 2, platform: 'kick', platform_user_id: '700000002', login: 'owl', display_name: 'Owl' };

async function visit({ user = { id: ME, username: 'someone', guilds: [] }, session = {}, menus = 'new', guilds = [], guildsFor = null, sb = store(), editableBy = async () => [], problems = {}, health = async () => [], everybody = true, query = '' } = {}) {
    const asked = [];
    const app = express();
    app.engine('ejs', engine.engine); app.set('view engine', 'ejs'); app.set('views', views);
    app.use((req, res, next) => {
        req.user = user; req.session = session; req.isAuthenticated = () => !!user;
        if (user) Object.assign(res.locals, { siteUser: user, uiTheme: 'dark' }, layoutLocals('/home', { everybody: true, prefs: { oldLayout: menus === 'old' } }));
        next();
    });
    app.use(createHomeRouter({
        guildsFor: guildsFor || (async (_req, o) => { asked.push(['servers', o.ask]); return guilds; }), db: { execute: async () => { throw new Error('nothing is written'); }, query: async () => [[]] },
        streamBot: async () => ({ store: sb }), editors: { editableBy }, everybody,
        drift: { countDrift: async (ids) => new Map(ids.filter((i) => problems[i]).map((i) => [i, problems[i].length])), getDriftState: async (id) => ({ problems: problems[id] || [] }) },
        health: async (_db, _s, _p, o) => { asked.push(['health', o.ask]); return health(o); },
    }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/home${query}`, { redirect: 'manual' });
        return { status: r.status, to: r.headers.get('location'), cache: r.headers.get('cache-control'), html: r.status === 200 ? await r.text() : '', asked };
    } finally { server.close(); }
}
const main = (html) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));

test('somebody with servers and channels: their own first, what needs a look, and the state of each channel', async () => {
    const mine = { id: ME, username: 'someone', guilds: [{ id: g(3).id, owner: true }] };
    const r = await visit({ user: mine, guilds: [g(1), g(2, { name: '<b>Owls</b>' }), g(3)], problems: { [g(3).id]: [{ text: 'The bot is missing **Ban Members**.', page: 'security' }], [g(1).id]: [{ text: 'x' }] },
        sb: store({ channels: [TWITCH, KICK], devices: [{ kind: 'studio', name: 'Gaming PC', lastSeenAt: new Date() }], events: [{ id: 1, type: 'stream.online', platform: 'twitch', channelId: '700000001', occurredAt: new Date() }] }),
        health: async () => [{ channel: TWITCH, platform: 'twitch', ok: true }, { channel: KICK, platform: 'kick', ok: false, webhook: { known: true } }] });
    const html = main(r.html);
    assert.deepEqual([r.status, r.cache], [200, 'no-store']);
    assert.ok(html.indexOf('Server 3') < html.indexOf('Server 1') && html.indexOf('Server 1') < html.indexOf('Owls'), 'yours, then what needs fixing, then the rest');
    assert.doesNotMatch(html, /<b>Owls/);
    assert.match(html, new RegExp(`href="/manage/${g(3).id}\\?page=security"[\\s\\S]*The bot is missing Ban Members\\.`));
    assert.match(html, />Live</); assert.match(html, />Bot not connected</); assert.match(html, /Gaming PC/); assert.match(html, />Connected</);
    assert.match(html, /The bot is not connected to your Kick channel\./);
});

test('somebody new: no empty boxes, but what to do first', async () => {
    const r = await visit({ sb: store({ profile: null }) });
    const html = main(r.html);
    assert.match(html, /You do not manage a server with the bot yet\./); assert.match(html, /href="\/invite">Add the bot to a server</);
    assert.match(html, /Connect Twitch, Kick or YouTube/); assert.match(html, /Not set up/); assert.match(html, /Greenhouse Tycoon/);
    assert.doesNotMatch(html, /href="\/manage\//);
});

test('a helper on another channel: that channel with what they may do, and nothing of its owner besides', async () => {
    const editableBy = async (id) => (id === ME ? [{ profileId: 12, ownerName: 'Maple <i>', areas: ['timers', 'filters'] }, { profileId: 13, ownerName: 'Nothing left', areas: [] }] : []);
    const r = await visit({ editableBy });
    assert.match(main(r.html), /<button type="button" data-work-on="12" data-then="\/stream\/bot\/timers">[\s\S]*Maple &lt;i&gt;&rsquo;s channel<small>You help with Timers, Chat filters<\/small>[\s\S]*Work on it</);
    assert.doesNotMatch(r.html, /Nothing left/); assert.doesNotMatch(main(r.html), /Back to your own channel/);
    const at = main((await visit({ editableBy, session: { cfEditFor: { profileId: 12 } }, sb: store({ channels: [KICK], devices: [{ kind: 'studio', name: 'Gaming PC', lastSeenAt: new Date() }] }), health: async () => [{ channel: KICK, platform: 'kick', ok: false, webhook: { known: true } }] })).html);
    assert.match(at, /Working on it[\s\S]*You are working on Maple &lt;i&gt;&rsquo;s channel\.[\s\S]*data-work-on="" data-then="\/home">Back to your own channel</);
    assert.doesNotMatch(at, /href="\/(stream|studio\/web)/, 'their own channel pages would be refused now');
});

test('a manager by role: the page is there at once and asks Discord afterwards', async () => {
    const guildsFor = async (_req, { ask }) => (ask ? [g(1)] : Object.assign([], { unasked: true }));
    const first = await visit({ guildsFor });
    assert.match(first.html, /data-home="more"/); assert.match(main(first.html), /Looking for servers where you hold a manager role\./); assert.doesNotMatch(main(first.html), /You do not manage a server/);
    const then = await visit({ guildsFor, query: '?wait=1' });
    assert.match(then.html, /data-home="all"/); assert.match(main(then.html), new RegExp(`href="/manage/${g(1).id}"`)); assert.doesNotMatch(main(then.html), /Looking for/);
});

test('nobody outside is asked while the page waits, and an answer that did not come is not a broken channel', async () => {
    const kickOnly = { sb: store({ channels: [KICK] }), health: async ({ ask }) => [{ channel: KICK, platform: 'kick', ok: false, webhook: { known: ask } }] };
    const r = await visit(kickOnly);
    assert.deepEqual(r.asked, [['servers', false], ['health', false]]);
    assert.match(r.html, /data-home="more"/); assert.doesNotMatch(main(r.html), /not connected/i);
    assert.match(main((await visit({ ...kickOnly, query: '?wait=1' })).html), />Bot not connected</);
    const started = Date.now();
    const slow = await visit({ sb: store({ channels: [KICK] }), health: () => new Promise(() => {}) });
    assert.ok(slow.status === 200 && Date.now() - started < 3000, 'a store that hangs does not hold the page');
});

test('a part that fails says so, and the rest of the page stands', async () => {
    const r = await visit({ guildsFor: async () => { throw new Error('down'); }, sb: { getProfileByOwner: async () => { throw new Error('down'); } }, editableBy: async () => { throw new Error('no table'); } });
    assert.equal(r.status, 200); assert.equal((main(r.html).match(/could not be loaded/g) || []).length, 2);
});

test('signed in with Kick or Twitch only: what that opens, and what Discord would add; nobody signed in: the sign-in', async () => {
    const kick = { tokesUser: { platform: 'kick', name: 'owl <b>' } };
    const r = await visit({ user: null, session: kick });
    const html = main(r.html);
    assert.equal(r.status, 200);
    assert.match(html, /href="\/kick">[\s\S]*Kick Defender for your channel<small>Kick: owl &lt;b&gt;</); assert.match(html, /href="\/auth\/discord\?returnTo=%2Fhome">Sign in with Discord</);
    assert.doesNotMatch(html, /href="\/(manage|stream\/bot|dashboard)/); assert.match(r.html, />Log in</, 'the header of the public pages');
    assert.deepEqual(otherSignIns({ twitchUser: { display_name: 'Owl' } }), [{ platform: 'Twitch', name: 'Owl', text: 'Your schedules', href: '/my-schedules' }]);
    assert.deepEqual(otherSignIns(undefined), []);
    assert.equal((await visit({ user: null })).to, '/auth/discord?returnTo=%2Fhome');
    assert.equal((await visit({ user: null, session: kick, everybody: false })).to, '/auth/discord?returnTo=%2Fhome', 'as before until the launch');
});

test('the old layout has its own start page', async () => {
    assert.equal((await visit({ menus: 'old' })).to, '/dashboard');
});

test('the order of the servers', () => {
    const out = orderServers([g(1, { name: 'Zebra' }), g(2, { name: 'Alpha' }), g(3, { name: 'Mine' }), g(4, { name: 'Broken' })], [g(3).id], new Map([[g(4).id, 2]]));
    assert.deepEqual(out.map((x) => [x.name, x.own, x.toFix]), [['Mine', true, 0], ['Broken', false, 2], ['Alpha', false, 0], ['Zebra', false, 0]]);
});
