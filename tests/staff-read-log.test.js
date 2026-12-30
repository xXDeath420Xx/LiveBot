import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { staffReadLog, privateRead, managesGuild } from '../dashboard/services/staff-read-log.js';

/*
 * Two people can open every server's dashboard. When one of them opens Message lookup, Modmail, a ticket or a transcript of a
 * server they do not run, that server's own log gets a line (dashboard/services/staff-read-log.js).
 */
const GUILD = '100000000000000001', OTHER = '100000000000000002';
const STAFF = { id: '100000000000000009', username: 'staff', guilds: [{ id: OTHER, permissions: '32' }] };

test('which addresses show what members wrote', () => {
    const what = (u) => privateRead(u)?.what ?? null;
    assert.deepEqual(privateRead(`/manage/${GUILD}?page=modmail`), { guildId: GUILD, what: 'Modmail' });
    assert.equal(what(`/manage/${GUILD}?q=1&page=message-lookup`), 'Message lookup');
    assert.equal(what(`/api/guilds/${GUILD}/message-lookup?q=100000000000000005`), 'A stored message');
    assert.equal(what(`/api/guilds/${GUILD}/modmail/threads/12/messages`), 'Modmail conversation 12');
    assert.equal(what(`/api/guilds/${GUILD}/modmail/threads/12/transcript?format=txt`), 'Modmail conversation 12');
    assert.equal(what(`/api/guilds/${GUILD}/tickets/40`), 'Ticket 40');
    assert.equal(what(`/transcripts/${GUILD}/ticket/40`), 'Transcript of ticket 40');
    assert.equal(what(`/transcripts/${GUILD}/modmail/12`), 'Transcript of Modmail conversation 12');
    assert.deepEqual(privateRead(`/transcripts/transcript-40-${GUILD}.html`), { guildId: GUILD, what: 'Transcript of ticket 40' });
    for (const u of [`/manage/${GUILD}`, `/manage/${GUILD}?page=welcome`, `/manage/${GUILD}?page=constructor`, `/api/guilds/${GUILD}/tickets`, '/transcripts/x.html', '/', undefined]) assert.equal(what(u), null, String(u));
});

test('running a server: its owner, Administrator or Manage Server', () => {
    assert.equal(managesGuild(STAFF, OTHER), true);
    assert.equal(managesGuild({ guilds: [{ id: GUILD, owner: true, permissions: '0' }] }, GUILD), true);
    assert.equal(managesGuild({ guilds: [{ id: GUILD, permissions: '8' }] }, GUILD), true);
    for (const u of [STAFF, null, {}, { guilds: [{ id: GUILD, permissions: '1024' }] }, { guilds: [{ id: GUILD, permissions: 'x' }] }]) assert.equal(managesGuild(u, GUILD), false);
});

/** A site with the log in front and one route that behaves like the admin check: it sets guildObject, and isSuperAdmin for staff. */
async function site(posts) {
    const app = express(), due = [];
    app.use((req, _res, next) => {
        req.user = { staff: STAFF, admin: { id: '100000000000000003', username: 'admin', guilds: [] } }[req.headers.who];
        if (req.headers.shadow) req.cfShadow = {};
        next();
    });
    app.use(staffReadLog({ later: (post, ms, key) => { assert.equal(ms, 60_000); due.push([post, key]); }, logFeatureEvent: async (guild, action, details) => { posts.push({ guild: guild().id, action, ...details() }); } }));
    app.use((req, res) => {
        const guildId = req.originalUrl.match(/\d{17,20}/)?.[0];
        if (req.headers.own !== '1') { req.guildObject = { id: guildId }; req.isSuperAdmin = req.headers.who === 'staff'; }
        res.status(Number(req.headers.answer || 200)).send('ok');
    });
    const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const minute = () => { for (const [post, key] of due.splice(0)) post(key); };   // a minute goes by
    return { server, minute, open: (url, headers = {}, method = 'GET') => fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { who: 'staff', ...headers } }).then((r) => r.text()) };
}

test('one post per person and server, with what was opened and nothing they read', async () => {
    const posts = []; const { server, open, minute } = await site(posts);
    await open(`/manage/${GUILD}?page=modmail`);
    await open(`/api/guilds/${GUILD}/modmail/threads/12/messages`);
    await open(`/api/guilds/${GUILD}/modmail/threads/12/transcript`);
    await open(`/api/guilds/${GUILD}/message-lookup?q=100000000000000005`);
    assert.equal(posts.length, 0, 'not at once');
    minute();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].guild, GUILD);
    assert.equal(posts[0].action, 'http.staffAction');
    assert.equal(posts[0].description, '• Modmail\n• Modmail conversation 12 ×2\n• A stored message');
    assert.ok(!/<@/.test(JSON.stringify(posts[0])), 'a name, never a mention');
    assert.ok(!JSON.stringify(posts[0]).includes('100000000000000005'), 'not which message');
    await open(`/api/guilds/${GUILD}/tickets/40`); minute();
    assert.equal(posts.length, 2, 'a later visit is a post of its own');
    server.close();
});

test('nothing for a server they run, an admin of the server, their own ticket, an answer that showed nothing, or other pages', async () => {
    const posts = []; const { server, open, minute } = await site(posts);
    await open(`/manage/${OTHER}?page=modmail`);
    await open(`/manage/${GUILD}?page=modmail`, { who: 'admin' });
    await open(`/transcripts/transcript-40-${GUILD}.html`, { own: '1' });
    await open(`/api/guilds/${GUILD}/message-lookup?q=1`, { answer: '404' });
    await open(`/manage/${GUILD}?page=welcome`);
    await open(`/api/guilds/${GUILD}/tickets/40`, { shadow: '1' });
    await open(`/api/guilds/${GUILD}/tickets/40`, {}, 'POST');
    minute();
    assert.deepEqual(posts, []);
    server.close();
});

test('server.js uses it before any of those pages', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../dashboard/server.js'), 'utf8');
    const at = src.indexOf('app.use(staffReadLog());');
    assert.ok(at > src.indexOf('app.use(passport.session())') && at < src.indexOf("app.get('/transcripts/:file'") && at < src.indexOf("app.use('/manage/:guildId', checkAuth, checkGuildAdmin);"));
});

test('/privacy and /terms say what the two people can read, and which log shows it', () => {
    const view = (f) => fs.readFileSync(path.join(import.meta.dirname, '../dashboard/views', f), 'utf8');
    const part = (html, id) => { const at = html.indexOf(`<h2 id="${id}">`); return html.slice(at, html.indexOf('<h2 id=', at + 10)); };
    const privacy = part(view('privacy-tailwind.ejs'), 'administrator-access-disclosure');
    const terms = part(view('terms-tailwind.ejs'), 'administrator-dashboard-access-transparency-disc');
    for (const [name, html] of [['privacy', privacy], ['terms', terms]]) {
        assert.ok(html.length > 500, name);
        for (const s of [/stored (?:copies of )?messages/i, /tickets/i, /Modmail/, /own log/, /Dashboard changes/]) assert.ok(s.test(html), `${name}: ${s}`);
        for (const wrong of [/Reading private messages or DM content/, /not<\/strong> include reading private messages/, /never<\/strong> log in to/]) assert.ok(!wrong.test(html), `${name}: ${wrong}`);
    }
    assert.ok(view('partials/manage/logging.ejs').includes("{ key: 'http', label: 'Dashboard changes'"), 'the Logging page calls it that');
});
