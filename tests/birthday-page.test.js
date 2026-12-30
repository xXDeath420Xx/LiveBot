import './fixtures/test-log-dir.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

/*
 * The Birthdays page can add, change and remove a member's birthday and post the sign-up panel; until now only
 * /engage birthday setfor, remove and panel could. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: birthdays } = await import('../dashboard/routes/api/features/birthdays.js');
const { handlePanel } = await import('../commands/community/engage-birthday-handler.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const G = '200000000000000001', ANN = '300000000000000001', BEN = '300000000000000002', GONE = '300000000000000003';
const TEXT = '400000000000000001', VOICE = '400000000000000002', LOCKED = '400000000000000003';

let saved; // user id -> { month, day, year }
const real = { execute: pool.execute, query: pool.query };
pool.query = pool.execute = async (sql, params) => {
    if (/^SELECT user_id, month, day, year FROM user_birthdays/.test(sql)) {
        const [guildId, ids] = params;
        assert.equal(guildId, G);
        return [ids.filter(id => saved.has(id)).map(id => ({ user_id: id, ...saved.get(id) }))];
    }
    if (/^SELECT month, day FROM user_birthdays/.test(sql)) return [saved.has(params[0]) ? [saved.get(params[0])] : []];
    if (/INSERT INTO user_birthdays/.test(sql)) {
        const [userId, guildId, month, day, year] = params;
        assert.equal(guildId, G);
        saved.set(userId, { month, day, year });
        return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM user_birthdays/.test(sql)) { assert.equal(params[1], G); return [{ affectedRows: saved.delete(params[0]) ? 1 : 0 }]; }
    if (/FROM birthday_cards/.test(sql)) return [[]];
    throw new Error('unexpected SQL: ' + sql);
};

const posted = [];
const channel = (id, name, { voice = false, allowed = true } = {}) => ({
    id, name, isTextBased: () => true, isVoiceBased: () => voice, permissionsFor: () => ({ has: () => allowed }),
    toString: () => `<#${id}>`, send: async (m) => { posted.push([id, m]); return { id: '9' }; },
});
const channels = new Map([channel(TEXT, 'welcome'), channel(VOICE, 'lounge', { voice: true }), channel(LOCKED, 'rules', { allowed: false })].map(c => [c.id, c]));
const people = new Map([[ANN, 'Ann'], [BEN, 'Ben']].map(([id, name]) => [id, { id, displayName: name, user: { id, username: name.toLowerCase(), bot: false, displayAvatarURL: () => null } }]));
const client = { user: { id: '1' }, users: { cache: new Map() }, guilds: { cache: new Map() } };
const guild = {
    id: G, name: 'Test server', client, channels: { cache: channels },
    members: {
        me: { id: '1' }, cache: people,
        fetch: async (id) => people.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 })),
        search: async ({ query }) => new Map([...people].filter(([, m]) => m.displayName.toLowerCase().startsWith(query.toLowerCase()))),
    },
};

let server, base;
before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/birthdays', (req, res, next) => { req.guildObject = guild; req.user = { id: '7', username: 'admin' }; next(); }, birthdays);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/api/guilds/${G}/birthdays`;
});
after(async () => { server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
test.beforeEach(() => { saved = new Map([[BEN, { month: 3, day: 2, year: 1999 }], [GONE, { month: 5, day: 5, year: null }]]); posted.length = 0; });

const call = async (path, method = 'GET', body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return [res.status, await res.json()];
};

test('finding a member shows the birthday they have', async () => {
    const [, byName] = await call('/members?q=be');
    assert.deepEqual(byName.members.map(m => [m.user.id, m.birthday]), [[BEN, { month: 3, day: 2, year: 1999 }]]);
    const [, byMention] = await call(`/members?q=${encodeURIComponent(`<@${ANN}>`)}`);
    assert.deepEqual(byMention.members.map(m => [m.user.id, m.birthday]), [[ANN, null]]);
    assert.deepEqual((await call(`/members?q=${GONE}`))[1].members, [], 'someone who left cannot be added');
});

test('a birthday can be added and changed, with or without a year', async () => {
    assert.equal((await call(`/${ANN}`, 'PUT', { month: '10', day: '14', year: '' }))[0], 200);
    assert.deepEqual(saved.get(ANN), { month: 10, day: 14, year: null });
    assert.equal((await call(`/${BEN}`, 'PUT', { month: '3', day: '4', year: '1999' }))[0], 200);
    assert.deepEqual(saved.get(BEN), { month: 3, day: 4, year: 1999 });
});

test('a wrong date, a person who left and a made-up ID are refused, and nothing changes', async () => {
    const before = new Map(saved);
    const [status, body] = await call(`/${ANN}`, 'PUT', { month: 2, day: 30, year: '' });
    assert.equal(status, 400);
    assert.match(body.error, /between 1 and 29/);
    assert.equal((await call(`/${ANN}`, 'PUT', { month: 2, day: 3, year: 'abc' }))[0], 400);
    assert.deepEqual(await call(`/${GONE}`, 'PUT', { month: 2, day: 3 }), [404, { error: 'That person is not in this server.' }]);
    assert.equal((await call('/everyone', 'PUT', { month: 2, day: 3 }))[0], 400);
    assert.deepEqual(saved, before);
});

test('a birthday can be removed, also of someone who left, and nothing to remove is said', async () => {
    assert.equal((await call(`/${GONE}`, 'DELETE'))[0], 200);
    assert.equal(saved.has(GONE), false);
    assert.equal((await call(`/${GONE}`, 'DELETE'))[0], 404);
});

test('the page posts the same panel as /engage birthday panel, only where the bot can post', async () => {
    const [status, body] = await call('/panel', 'POST', { channelId: TEXT });
    assert.equal(status, 200);
    assert.equal(body.message, 'The panel was posted in #welcome.');
    let reply;
    await handlePanel({ member: { permissions: { has: () => true } }, options: { getChannel: () => channels.get(TEXT) }, reply: async (r) => { reply = r; } });
    assert.match(reply.content, /panel posted/);
    assert.equal(posted.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(posted[0])), JSON.parse(JSON.stringify(posted[1])));
    assert.deepEqual(posted[0][1].components.flatMap(r => r.toJSON().components.map(c => c.custom_id)), ['bday:open', 'bday:removeself', 'bday:adminstart', 'bday:adminremove']);

    assert.equal((await call('/panel', 'POST', { channelId: VOICE }))[0], 400);
    assert.match((await call('/panel', 'POST', { channelId: LOCKED }))[1].error, /needs View Channel, Send Messages and Embed Links in #rules/);
    assert.equal((await call('/panel', 'POST', {}))[0], 400);
    assert.equal(posted.length, 2);
});

test('the page lists the birthdays with their year for the form, and has the form when there are none', () => {
    const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
    const page = (rows) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/birthday.ejs'), {
        guild, channels: [], roles: [], birthdays: rows, birthdayStats: null, birthdayConfig: {}, birthdayCards: [],
    });
    const filled = page([{ user_id: BEN, username: 'Ben', month: 3, day: 2, year: 1999 }, { user_id: GONE, username: null, month: 5, day: 5, year: null }]);
    assert.match(filled, new RegExp(`data-bd-edit="${BEN}" data-bd-name="Ben" data-bd-date="3/2/1999"`));
    assert.match(filled, new RegExp(`data-bd-edit="${GONE}" data-bd-name="" data-bd-date="5/5/"`));
    assert.match(filled, new RegExp(`data-bd-remove="${BEN}"`));
    const empty = page([]);
    assert.match(empty, /No birthdays saved yet/);
    for (const html of [filled, empty]) for (const id of ['cfk-bd-find', 'cfk-bd-save', 'cfk-bd-panel-post']) assert.ok(html.includes(`id="${id}"`), id);
});
