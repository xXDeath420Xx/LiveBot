import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { createMyToolsRouter } from '../dashboard/routes/my-tools.js';
import { database } from './fixtures/personal-db.js';

/* The Your tools page (/settings/tools): the same time zone, language, reminders and followed words as in Discord, for the signed-in person only. */

const root = path.resolve(import.meta.dirname, '..');
const ANA = '400000000000000001', BO = '400000000000000002', MAPLE = '100000000000000001', OAK = '100000000000000002', GONE = '100000000000000003';

/** The page as somebody signed in sees it. `post` follows the redirect, so it returns the page with its note. */
async function site(t, { dmError = null } = {}) {
    const db = database();
    const dms = [], sessions = new Map();
    const app = express();
    app.engine('ejs', createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), publicDir: path.join(root, 'dashboard/public') }).engine);
    app.set('view engine', 'ejs'); app.set('views', path.join(root, 'dashboard/views'));
    app.use((req, res, next) => {
        const id = req.headers['x-user'];
        req.user = id ? { id, username: 'ana', guilds: [{ id: MAPLE, name: 'Maple Hollow' }, { id: OAK, name: 'Oak & Ash' }] } : null; req.isAuthenticated = () => !!id;
        if (!sessions.has(id)) sessions.set(id, {});
        req.session = sessions.get(id); res.locals.csrfToken = 'token-1';
        next();
    });
    const userFromBot = async (id) => ({ id, send: async (m) => { if (dmError) throw Object.assign(new Error('no'), { code: dmError }); dms.push(m.content); } });
    const inServer = async (guildId, id) => (guildId === GONE ? null : { guild: { id: guildId, name: guildId === MAPLE ? 'Maple Hollow' : 'Oak & Ash' }, user: await userFromBot(id) });
    app.use(createMyToolsRouter({ userFromBot, inServer, limits: false }));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => { server.close(); db.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const as = (user) => (user ? { 'x-user': user } : {});
    const get = async (user = ANA) => (await fetch(`${base}/settings/tools`, { headers: as(user) })).text();
    return {
        db, dms, base, get,
        post: async (url, body, user = ANA) => {
            const r = await fetch(`${base}/settings/tools/${url}`, { method: 'POST', redirect: 'manual', headers: { ...as(user), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
            return { status: r.status, to: r.headers.get('location'), html: user ? await get(user) : '' };
        },
    };
}
const note = (html, section) => html.slice(html.indexOf(`id="${section}"`)).split('<section')[0].match(/role="status">([^<]*)</)?.[1] ?? '';

test('the account menu, on phones too, and the settings lead there', () => {
    const links = (view) => fs.readFileSync(path.join(root, `dashboard/views/${view}.ejs`), 'utf8').split('href="/settings/tools"').length - 1;
    // The old header has a second menu for phones; the new one shows the same account menu there.
    assert.deepEqual(['partials/site-header', 'partials/site-header-places', 'settings-tailwind'].map(links), [2, 1, 1]);
});

test('signed out: to the sign-in, for the page and for every change', async (t) => {
    const s = await site(t);
    const r = await fetch(`${s.base}/settings/tools`, { redirect: 'manual' });
    assert.match(r.headers.get('location'), /^\/auth\/discord\?returnTo=%2Fsettings%2Ftools/);
    assert.match((await s.post('time', { zone: 'Berlin' }, null)).to, /^\/auth\/discord/);
    assert.equal(s.db.zones.size, 0);
});

test('the page renders with nothing saved and with everything: no "undefined", and every control has a label', async (t) => {
    const s = await site(t);
    const empty = await s.get();
    assert.match(empty, /data-own-zone/, 'the browser suggests its zone');
    await s.post('time', { zone: 'berlin', clock: '24', hidden: '1' });
    await s.post('language', { language: 'fr' });
    await s.post('reminders', { about: 'Water the plants', when: 'tomorrow 8pm', repeat: 'day' });
    s.db.alertsOn.push(MAPLE);
    s.db.words.push({ id: 91, guild_id: MAPLE, user_id: ANA, word: 'pizza' }, { id: 92, guild_id: OAK, user_id: ANA, word: 'pasta' });
    s.db.reminders.push({ id: 90, user_id: ANA, guild_id: '100000000000000001', channel_id: '1', message: 'Stand up', remind_at: new Date(Date.now() + 9e6), is_dm: 0, recurring_interval: null });
    const full = await s.get();
    assert.match(full, /It is \w+, \w+ \d+ · \d\d:\d\d CES?T for you/);
    assert.match(full, /value="fr" selected/);
    assert.match(full, /Water the plants[\s\S]*Delete/);
    assert.match(full, /every day/);
    assert.match(full, /in a server channel/);
    assert.match(empty, /None of your servers has word alerts switched on/);
    assert.match(full, /Maple Hollow<\/option>/);
    assert.doesNotMatch(full, /Oak &(amp;|#38;) Ash<\/option>/, 'no word can be added where it is off');
    assert.match(full, /Oak &(amp;|#38;) Ash[\s\S]*turned off there[\s\S]*pasta/, 'but one can still be removed');
    for (const html of [empty, full]) {
        const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
        assert.doesNotMatch(main, /undefined|\bnull\b|NaN|\[object/);
        for (const [tag, , attrs] of main.matchAll(/<(input|select|textarea)([^>]*)>/g)) {
            if (/type="hidden"/.test(attrs)) continue;
            const id = attrs.match(/\sid="([^"]+)"/)?.[1];
            assert.ok(/aria-label=/.test(attrs) || main.includes(`<label class="cf-row-label" for="${id}"`), `no label: ${tag}`);
        }
        assert.equal((main.match(/<form/g) || []).length, (main.match(/name="_csrf" value="token-1"/g) || []).length, 'every form carries the token');
    }
});

test('time zone: a city is enough, a wrong one is explained, an empty one deletes it', async (t) => {
    const s = await site(t);
    const saved = await s.post('time', { zone: 'New York', clock: '12' });
    assert.deepEqual([saved.status, saved.to], [303, '/settings/tools#time']);
    assert.match(note(saved.html, 'time'), /^Saved\. In America\/New_York it is /);
    assert.deepEqual(s.db.zones.get(ANA), { time_zone: 'America/New_York', time_format: '12', private_mode: 0 });
    assert.match(note((await s.post('time', { zone: 'Atlantis' })).html, 'time'), /no time zone (&#34;|&quot;)Atlantis/);
    assert.equal(s.db.zones.get(ANA).time_zone, 'America/New_York');
    await s.post('time', { zone: '' });
    assert.equal(s.db.zones.size, 0);
    assert.equal(note(await s.get(), 'time'), '', 'a note is shown once');
});

test('language: one of the list, or the one of their Discord', async (t) => {
    const s = await site(t);
    assert.match(note((await s.post('language', { language: 'de' })).html, 'language'), /in German/);
    assert.equal(s.db.language, 'de');
    assert.match(note((await s.post('language', { language: 'xx' })).html, 'language'), /Choose a language/);
    await s.post('language', { language: 'auto' });
    assert.equal(s.db.language, null);
});

test('words: followed in a server that has it switched on, and removed only by their owner', async (t) => {
    const s = await site(t);
    s.db.alertsOn.push(MAPLE);
    const r = await s.post('words', { server: MAPLE, word: ' Movie  Night! ' });
    assert.match(note(r.html, 'words'), /You follow (&#34;|&quot;)movie night(&#34;|&quot;) in Maple Hollow now/);
    assert.equal(s.dms.length, 1, 'the first one is announced by private message');
    assert.match(note((await s.post('words', { server: MAPLE, word: 'movie night' })).html, 'words'), /already/);
    assert.match(note((await s.post('words', { server: OAK, word: 'pizza' })).html, 'words'), /turned off in this server/);
    for (const server of [GONE, 'x', '']) assert.match(note((await s.post('words', { server, word: 'pizza' })).html, 'words'), /does not find you in that server/);
    const [{ id }] = s.db.words;
    await s.post('words/delete', { id }, BO);
    assert.equal(s.db.words.length, 1);
    assert.match(note((await s.post('words/delete', { id })).html, 'words'), /no longer follow/);
    assert.equal(s.db.words.length, 0);
});

test('reminders: set like in Discord, announced by private message, and deleted only by their owner', async (t) => {
    const s = await site(t);
    assert.match(note((await s.post('reminders', { about: 'Tea', when: '8pm' })).html, 'reminders'), /time zone above first/);
    const r = await s.post('reminders', { about: '<b>Tea</b>', when: '2h' });
    assert.match(note(r.html, 'reminders'), /^Saved\. CertiFried will message you on /);
    assert.equal(s.dms.length, 1);
    assert.ok(r.html.includes('&lt;b&gt;Tea&lt;/b&gt;') && !r.html.includes('<b>Tea</b>'));
    const [{ id }] = s.db.reminders;
    assert.match(note((await s.post('reminders/delete', { id }, BO)).html, 'reminders'), /not there any more/);
    assert.equal(s.db.reminders.length, 1);
    assert.doesNotMatch(await s.get(BO), /Tea/);
    await s.post('reminders/delete', { id });
    assert.equal(s.db.reminders.length, 0);

    const closed = await site(t, { dmError: 50007 });
    const no = await closed.post('reminders', { about: 'Tea', when: '2h' });
    assert.match(note(no.html, 'reminders'), /cannot send you a direct message.*Nothing was saved/);
    assert.equal(closed.db.reminders.length, 0);
});

test('the name the bot says for them: saved, refused without a letter, and emptied again', async (t) => {
    const s = await site(t);
    let r = await s.post('name', { name: ' Otto  <b> ' });
    assert.equal(s.db.spoken.get(ANA), 'Otto');
    assert.match(note(r.html, 'name'), /it says .*Otto says/);
    assert.match(r.html, /id="yt-name"[^>]* value="Otto"/);
    r = await s.post('name', { name: '123' });
    assert.match(note(r.html, 'name'), /at least one letter/);
    assert.equal(s.db.spoken.get(ANA), 'Otto', 'the old one stays');
    assert.doesNotMatch(await s.get(BO), /value="Otto"/, 'nobody else sees it');
    r = await s.post('name', { name: '' });
    assert.equal(s.db.spoken.get(ANA), null);
    assert.match(note(r.html, 'name'), /Discord name again/);
});
