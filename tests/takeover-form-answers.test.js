/**
 * The form a server owner answers on a private link (dashboard/routes/owner-answers.js and its page), and the
 * questions it is given (core/takeover-questionnaire.js).
 *
 *   - Two people on one link do not overwrite each other: only what was changed is sent, and a stored answer
 *     that is newer than the one the page loaded is shown.
 *   - A choice can be taken back. A tab that shows older questions is told so and can load the new ones.
 *   - A bot that left after the scan is not asked about. An answer about roles stays with those roles.
 *   - The link key is not written to a log, and the routes that read are limited like the one that writes.
 *
 * The page is run in a small DOM against the real routes. No database: pool.execute is a fake.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import router, { throttle, clientIp } from '../dashboard/routes/owner-answers.js';
import { botsHere, subjectKeys, keyedQuestions, setIdOf } from '../core/takeover-questionnaire.js';
import { MAX_NOTE } from '../core/takeover-questions.js';
import { keyTag, maskLinkKeys } from '../utils/link-key.js';

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
/** Not in the public copy (.publishignore keeps dashboard/private out): the page's own tests are left out there. */
const FORM_PAGE = ['dashboard', 'private', 'takeover.html'].join('/');
const HAS_PAGE = fs.existsSync(path.join(root, FORM_PAGE));
const noPage = !HAS_PAGE && 'not in the public copy';

const G = '100000000000000001';
const key = (n) => String(n).repeat(43).slice(0, 43);   // a link key has 43 characters
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// ── the server behind the link ──

const QUESTIONS = [
    { key: 'music', section: 'Decisions', q: 'Music (a music bot)', why: 'It plays music.', options: [{ v: 'take', label: 'Take it over' }, { v: 'keep', label: 'Leave it' }] },
    { key: 'spare_roles', section: 'Roles', q: 'The 2 spare roles', why: 'Nobody holds them.', subject: 'roles:1,2', options: [{ v: 'delete', label: 'Delete them' }, { v: 'keep', label: 'Leave them' }] },
];
const MENU = [{ key: 'feat_tickets', group: 'Running the place', name: 'Support tickets', what: 'Private channels with staff.', have: true }];
const setOf = (decisions) => ({ scanned: true, wording: 2, scanId: 7, id: setIdOf(decisions), bots: [], decisions, catalogue: MENU, generatedAt: '2026-01-01T00:00:00Z' });

let db;
function world({ links = [key(1)] } = {}) {
    db = { links: new Set(links), set: setOf(QUESTIONS), answers: new Map(), clock: Date.parse('2026-02-01T00:00:00Z'), writes: [] };
    pool.execute = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ');
        if (/FROM takeover_questionnaire_links/.test(q)) return [db.links.has(params[1]) ? [{ guild_id: G }] : []];
        if (/FROM takeover_profiles p/.test(q)) return [[{ questionnaire_json: JSON.stringify(db.set), reread: 0, rescanned: 0 }]];
        if (/FROM guild_scans WHERE guild_id/.test(q)) return [[{ id: db.set.scanId }]];
        if (/^SELECT item_key, value, note, updated_at FROM takeover_questionnaire/.test(q)) return [[...db.answers].map(([item_key, a]) => ({ item_key, ...a }))];
        if (/^SELECT value, note, updated_at FROM takeover_questionnaire/.test(q)) return [db.answers.has(params[1]) ? [{ ...db.answers.get(params[1]) }] : []];
        if (/^INSERT INTO takeover_questionnaire /.test(q)) {
            const [, item, value, note, hasValue, hasNote] = params;
            assert.match(q, /value = IF\(\?, VALUES\(value\), value\), note = IF\(\?, VALUES\(note\), note\)/, 'a field that was not sent is left as it is');
            const old = db.answers.get(item);
            db.clock += 1000;
            db.answers.set(item, {
                value: !old || hasValue ? value : old.value, note: !old || hasNote ? note : old.note, updated_at: new Date(db.clock).toISOString(),
            });
            db.writes.push({ item, value, note, hasValue, hasNote });
            return [{ affectedRows: 1 }];
        }
        throw new Error(`not in this test: ${q.slice(0, 80)}`);
    };
}

/** One request through the real route. */
const handlerOf = (method, route) => router.stack.find((l) => l.route?.path === route && l.route.methods[method]).route.stack[0].handle;
async function call(method, route, { token = key(1), body, ip = '192.0.2.1', headers = {} } = {}) {
    const out = { status: 200, body: null, file: null };
    const res = {
        status(n) { out.status = n; return res; }, json(b) { out.body = b; return res; }, send(b) { out.body = b; return res; },
        sendFile(f) { out.file = f; return res; },
    };
    await handlerOf(method, route)({ params: { token }, body, ip, headers }, res);
    return out;
}
const save = (body, opts) => call('post', '/:token/save', { body, ...opts });
const answers = (opts) => call('get', '/:token/answers', opts);

// ── the route ──

test('only what is sent is written: a choice does not take somebody else\'s note with it', async () => {
    world();
    const loaded = (await answers()).body;
    assert.equal(loaded.set, db.set.id);
    assert.equal(loaded.maxNote, MAX_NOTE, 'the longest note, from the one constant');

    // One person writes a note, the other (whose page still shows no note) makes a choice.
    assert.equal((await save({ key: 'music', note: 'ask me before the weekend', set: loaded.set, seen: null })).status, 200);
    const second = await save({ key: 'music', value: 'take', set: loaded.set, seen: null });
    assert.equal(second.status, 200);
    assert.deepEqual({ value: db.answers.get('music').value, note: db.answers.get('music').note }, { value: 'take', note: 'ask me before the weekend' });
    assert.deepEqual(db.writes.map((w) => [w.hasValue, w.hasNote]), [[0, 1], [1, 0]]);
    assert.equal(second.body.replaced, null, 'a choice over a note is nobody\'s answer replaced');
    assert.equal(second.body.answer.note, 'ask me before the weekend', 'and the answer says what is stored now');

    assert.equal((await save({ key: 'music', set: loaded.set })).status, 400, 'nothing to save is said, not stored as empty');
    assert.equal(db.writes.length, 2);
});

test('an answer that is newer than the one the page loaded is named when it is written over', async () => {
    world();
    const { set } = (await answers()).body;
    await save({ key: 'music', value: 'keep', set, seen: null });
    const theirs = db.answers.get('music').updated_at;

    // A page that loaded before that answer chooses the other one.
    const over = await save({ key: 'music', value: 'take', set, seen: null });
    assert.deepEqual(over.body.replaced, { value: 'keep', updatedAt: theirs }, 'the field that held another answer, and only that one');
    // The same choice again, or a page that had seen the stored answer: nothing was replaced.
    assert.equal((await save({ key: 'music', value: 'take', set, seen: null })).body.replaced, null);
    assert.equal((await save({ key: 'music', value: 'keep', set, seen: db.answers.get('music').updated_at })).body.replaced, null);

    // A choice can be cleared.
    const cleared = await save({ key: 'music', value: null, set, seen: db.answers.get('music').updated_at });
    assert.equal(cleared.status, 200);
    assert.equal(db.answers.get('music').value, null);
});

test('a page with older questions is told they changed, and nothing of it is written', async () => {
    world();
    const { set } = (await answers()).body;
    // The server was scanned again: the spare roles are other roles now.
    db.set = setOf([QUESTIONS[0], { ...QUESTIONS[1], q: 'The 3 spare roles', subject: 'roles:4,5,6', key: 'spare_roles_1a2b3c4d' }]);
    assert.notEqual(db.set.id, set);

    const stale = await save({ key: 'spare_roles', value: 'delete', set, seen: null });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { error: 'the questions changed', changed: true });
    assert.equal(db.writes.length, 0);
    // Also for a question that is still asked: the page is showing a set that is not the one answered.
    assert.equal((await save({ key: 'music', value: 'take', set, seen: null })).status, 409);
    // The menu is the same after every scan, so a pick on it is kept.
    assert.equal((await save({ key: 'feat_tickets', value: 'yes', set, seen: null })).status, 200);
    // With the new set the new question is saved; a value that was never offered is still refused as that.
    assert.equal((await save({ key: 'spare_roles_1a2b3c4d', value: 'delete', set: db.set.id })).status, 200);
    assert.equal((await save({ key: 'music', value: 'burn', set: db.set.id })).status, 400);
    assert.equal((await save({ key: 'music', note: 'x'.repeat(MAX_NOTE + 1), set: db.set.id })).status, 400);
});

test('reading is limited like writing, and guessing keys is limited by address', async () => {
    const t = throttle(3, 1000);
    assert.deepEqual([t.hit('a', 0), t.hit('a', 1), t.hit('a', 2), t.hit('a', 3)], [false, false, false, true]);
    assert.equal(t.over('a', 4), true);
    assert.equal(t.over('b', 4), false, 'one name does not slow another');
    assert.equal(t.hit('a', 2000), false, 'and the window passes');

    world({ links: [key(2), key(3)] });
    // 40 reads of one link in ten seconds, then no more: of the answers and of the page alike.
    const codes = [];
    for (let i = 0; i < 42; i++) codes.push((await answers({ token: key(2), ip: '192.0.2.2' })).status);
    assert.deepEqual([codes.slice(0, 40).every((c) => c === 200), codes[40], codes[41]], [true, 429, 429]);
    assert.equal((await call('get', '/:token', { token: key(2), ip: '192.0.2.2' })).status, 429, 'the page itself is a read of the same link');
    assert.equal((await answers({ token: key(3), ip: '192.0.2.2' })).status, 200, 'another link from the same address is not slowed');

    // Keys that are no link: 404 each, and after twenty of them the address waits, also with a real key.
    const guesses = [];
    for (let i = 0; i < 22; i++) guesses.push((await answers({ token: key('x') + '', ip: '192.0.2.9' })).status);
    assert.deepEqual([guesses.slice(0, 20).every((c) => c === 404), guesses[21]], [true, 429]);
    assert.equal((await answers({ token: key(3), ip: '192.0.2.9' })).status, 429);
    assert.equal((await answers({ token: key(3), ip: '192.0.2.10' })).status, 200, 'the link still opens for everybody else');
});

test('the address that is limited is the visitor\'s, not the proxy\'s in front of the site', async () => {
    // Behind Cloudflare every request has Cloudflare's address in req.ip and the visitor's in a header.
    const EDGE = '198.51.100.7';
    const via = (visitor) => ({ ip: EDGE, headers: { 'cf-connecting-ip': visitor } });
    assert.equal(clientIp(via('192.0.2.50')), '192.0.2.50');
    assert.equal(clientIp({ ip: EDGE, headers: { 'x-forwarded-for': '192.0.2.51, 198.51.100.7' } }), '192.0.2.51', 'behind another proxy');
    assert.equal(clientIp({ ip: '192.0.2.52', headers: {} }), '192.0.2.52', 'and with no proxy, the connection itself');
    assert.equal(clientIp({ ip: '192.0.2.52' }), '192.0.2.52');

    world({ links: [key(4)] });
    // One visitor guesses keys, twenty-one times, through the same edge everybody comes through.
    const guesses = [];
    for (let i = 0; i < 22; i++) guesses.push((await answers({ token: key('y'), ...via('192.0.2.60') })).status);
    assert.deepEqual([guesses.slice(0, 20).every((c) => c === 404), guesses[21]], [true, 429]);
    assert.equal((await answers({ token: key(4), ...via('192.0.2.60') })).status, 429, 'that visitor waits');
    assert.equal((await answers({ token: key(4), ...via('192.0.2.61') })).status, 200, 'somebody else through the same edge is not locked out');
    assert.equal((await save({ key: 'x', value: 'y' }, { token: key(4), ...via('192.0.2.62') })).status !== 429, true, 'nor for saving');
});

test('the link key is not written to a log', () => {
    const k = key('Ab3_');
    assert.match(keyTag(k), /^link:[0-9a-f]{8}$/);
    assert.equal(keyTag(k), keyTag(k));
    assert.notEqual(keyTag(k), keyTag(key(1)));
    assert.equal(maskLinkKeys(`/owner/${k}/save`), `/owner/${keyTag(k)}/save`);
    assert.equal(maskLinkKeys(`/owner/${k}`), `/owner/${keyTag(k)}`);
    assert.equal(maskLinkKeys(`/owner/${k}?x=1`), `/owner/${keyTag(k)}?x=1`);
    assert.equal(maskLinkKeys('/manage/100000000000000001/takeover'), '/manage/100000000000000001/takeover', 'a path with no key is left as it is');

    const route = read('dashboard/routes/owner-answers.js');
    for (const line of route.split('\n').filter((l) => /logger\./.test(l))) {
        assert.doesNotMatch(line.replace(/keyTag\(req\.params\.token\)/g, ''), /token/, `a log line names the key: ${line.trim()}`);
    }
    // The dashboard logs the path of every POST: the key in it is masked there.
    const server = read('dashboard/server.js');
    const logged = server.split('\n').filter((l) => /logger\.\w+\(/.test(l) && /req\.(path|originalUrl|url)\b/.test(l));
    assert.ok(logged.some((l) => /\[Dashboard POST\]/.test(l)), 'the line that logs the path of every POST was found');
    // The one line that may log an address as it came is mounted on /manage, where no link key is.
    assert.match(server, /app\.use\('\/manage\*', \(req, res, next\) => \{\s*if \(req\.method === 'POST'\) \{\s*logger\.debug\('\[Manage POST\]'/);
    for (const line of logged.filter((l) => !/\[Manage POST\]/.test(l))) {
        assert.match(line, /maskLinkKeys\(req\.(path|originalUrl|url)\)/, `a path is logged as it came: ${line.trim()}`);
    }
});

// ── the questions ──

test('a bot that left after the scan is not asked about', async () => {
    const GONE = Object.assign(new Error('Unknown Member'), { code: 10007 });
    const scanBots = [
        { bot_id: '300000000000000001', name: 'Stayed', present: 1 },
        { bot_id: '300000000000000002', name: 'Left since', present: 1 },
        { bot_id: '300000000000000003', name: 'Not reachable', present: 1 },
        { bot_id: '300000000000000004', name: 'Gone at the scan, back now', present: 0 },
        { bot_id: 'wh:Announcer', name: 'Announcer', present: 1 },
    ];
    let retired = [];
    pool.execute = async (sql) => {
        if (/FROM guild_scan_bots/.test(sql)) return [scanBots];
        if (/SELECT finished_at FROM guild_scans/.test(sql)) return [[{ finished_at: '2026-01-10T00:00:00Z' }]];
        if (/FROM guild_retire_state/.test(sql)) { if (retired instanceof Error) throw retired; return [retired]; }
        throw new Error(`not in this test: ${sql}`);
    };
    // With the server at hand, Discord is asked about each bot.
    const guild = { id: G, members: { fetch: async (id) => {
        if (id === '300000000000000002') throw GONE;
        if (id === '300000000000000003') throw new Error('Discord is not answering');
        return { id };
    } } };
    assert.deepEqual((await botsHere(G, 7, guild)).map((b) => b.name), ['Stayed', 'Not reachable', 'Gone at the scan, back now', 'Announcer'],
        'gone is left out, back is asked about, and one Discord could not be asked about keeps what the scan said');

    // Without it, the record of bots seen gone since the scan ended.
    retired = [
        { bot_id: '300000000000000002', retired_at: '2026-01-12T00:00:00Z', snapshot: null },
        { bot_id: '300000000000000001', retired_at: '2026-01-05T00:00:00Z', snapshot: null },   // before the scan: it was back when the scan saw it
        { bot_id: '300000000000000003', retired_at: null, snapshot: JSON.stringify({ left_at: '2026-01-11T00:00:00Z' }) },
    ];
    assert.deepEqual((await botsHere(G, 7, null)).map((b) => b.name), ['Stayed', 'Announcer']);
    // The record cannot be read: the scan's own flag, as before.
    retired = new Error('connection lost');
    assert.deepEqual((await botsHere(G, 7, null)).map((b) => b.name), ['Stayed', 'Left since', 'Not reachable', 'Announcer']);
});

test('an answer about roles stays with those roles', () => {
    const asked = (subject) => [{ key: 'spare_roles', q: 'The spare roles', subject, options: [{ v: 'delete' }] }, { key: 'tree', q: 'The tree', options: [{ v: 'carry' }] }];
    // Nothing answered yet: the plain key.
    assert.deepEqual(subjectKeys(asked('roles:1,2'), {}).map((d) => d.key), ['spare_roles', 'tree']);
    // Answered about these roles: the same key, so the answer is shown.
    assert.deepEqual(subjectKeys(asked('roles:1,2'), { spare_roles: 'roles:1,2' }).map((d) => d.key), ['spare_roles', 'tree']);
    // Answered about other roles: a key of its own, and the old answer is not its answer.
    const moved = subjectKeys(asked('roles:4,5'), { spare_roles: 'roles:1,2' });
    assert.match(moved[0].key, /^spare_roles_[0-9a-f]{8}$/);
    assert.equal(moved[0].base, 'spare_roles', 'the plan still finds it by what it is about');
    // The roles come back as they were: the first answer is theirs again.
    assert.equal(subjectKeys(asked('roles:1,2'), { spare_roles: 'roles:1,2', [moved[0].key]: 'roles:4,5' })[0].key, 'spare_roles');
    assert.equal(subjectKeys(asked('roles:4,5'), { spare_roles: 'roles:1,2', [moved[0].key]: 'roles:4,5' })[0].key, moved[0].key);

    // The id of a set changes with what is asked, and only then.
    assert.equal(setIdOf(asked('roles:1,2')), setIdOf(asked('roles:1,2')));
    assert.notEqual(setIdOf(asked('roles:1,2')), setIdOf(asked('roles:4,5')));
    assert.notEqual(setIdOf(moved), setIdOf(asked('roles:4,5')), 'a question under another key is another set');
});

test('a bot\'s question is never dropped when both of its keys are taken', () => {
    const q = (name) => ({ q: { key: 'moderation', q: `Moderation (${name})`, options: [] }, name });
    // Two answers on record, about two bots that are gone: the plain key and the named one are both taken.
    const owners = { moderation: 'Moderation (Old one)', moderation_helper: 'Moderation (Old helper)' };
    const out = keyedQuestions([q('Helper'), q('Second')], null, owners);
    assert.equal(out.length, 2, 'both are asked');
    assert.deepEqual(out.map((d) => d.key), ['moderation_helper_2', 'moderation_second']);
    assert.equal(new Set([...out.map((d) => d.key), ...Object.keys(owners)]).size, 4, 'and no key holds two questions');
    // A bot keeps the key it had.
    assert.deepEqual(keyedQuestions([q('Second'), q('Helper')], { decisions: out }, owners).map((d) => d.key), ['moderation_second', 'moderation_helper_2']);
});

// ── the page, against the real routes ──

async function openForm(token = key(1), ip = '192.0.2.50') {
    const { parseHTML } = await import('linkedom');
    const source = read(FORM_PAGE);
    const script = source.slice(source.lastIndexOf('<script>') + 8, source.lastIndexOf('</script>'));
    const { window, document } = parseHTML(source.slice(0, source.lastIndexOf('<script>')) + '</body></html>');
    Object.defineProperty(Object.getPrototypeOf(document.createElement('input')), 'checked', {
        configurable: true, get() { return this._checked ?? this.hasAttribute('checked'); }, set(v) { this._checked = !!v; },
    });
    const sent = [];
    const fetch = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        if (init.method === 'POST') sent.push(body);
        const r = await call(init.method === 'POST' ? 'post' : 'get', url.endsWith('/save') ? '/:token/save' : '/:token/answers', { token, body, ip });
        return { ok: r.status < 400, status: r.status, json: async () => r.body };
    };
    const location = { pathname: `/owner/${token}` };
    vm.runInNewContext(script, {
        window: Object.assign(window, { location, matchMedia: () => ({ matches: false }) }), document, fetch, console,
        localStorage: { getItem: () => null, setItem: () => {} },
        setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 5)), clearTimeout,
    });
    await settle();
    const $ = (s) => document.querySelector(s);
    const fire = (el, type) => el.dispatchEvent(new window.Event(type, { bubbles: true }));
    return {
        $, document, sent,
        async choose(k, v) { const input = $(`.opt[data-k="${k}"][data-v="${v}"] input`); input.checked = true; fire(input, 'change'); await settle(); },
        async press(k, v) { fire($(`.opt[data-k="${k}"][data-v="${v}"] input`), 'click'); await settle(); },
        async type(k, text) { const box = $(`#n-${k}`); box.value = text; fire(box, 'input'); await settle(); },
        async click(sel) { fire($(sel), 'click'); await settle(); },
        chosen: (k) => [...document.querySelectorAll(`.opt.sel[data-k="${k}"]`)].map((el) => el.dataset.v),
        pill: () => $('#saveState').textContent,
    };
}

test('the page: two people on one link keep both the choice and the note', { skip: noPage }, async () => {
    world();
    const one = await openForm(key(1), '192.0.2.51');
    const two = await openForm(key(1), '192.0.2.52');

    await one.type('music', 'ask me before the weekend');
    await two.choose('music', 'take');
    assert.deepEqual({ value: db.answers.get('music').value, note: db.answers.get('music').note }, { value: 'take', note: 'ask me before the weekend' },
        'the choice used to be sent with the empty note box of the page it was made on');
    assert.deepEqual(Object.keys(one.sent[0]).sort(), ['key', 'note', 'seen', 'set']);
    assert.deepEqual(Object.keys(two.sent[0]).sort(), ['key', 'seen', 'set', 'value']);
    assert.equal(two.$('#cfk-newer-music').hidden, true, 'nothing of the other person was replaced, so nothing is said');
    assert.equal(two.pill(), 'Saved');

    // The first person now makes the other choice, on a page that never saw one.
    await one.choose('music', 'keep');
    const note = one.$('#cfk-newer-music');
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /Somebody else changed this answer after you opened the page: the choice was "Take it over"\. Yours is the one saved now\./);
    assert.equal(db.answers.get('music').value, 'keep');
    // Their own next change is not somebody else's: the page knows its own save.
    const ownSave = db.answers.get('music').updated_at;
    await two.choose('music', 'take');          // the second person, whose page last saw its own "take"
    assert.equal(two.$('#cfk-newer-music').hidden, false, 'told about the first person\'s "keep"');
    await one.choose('music', 'keep');
    assert.notEqual(one.sent.at(-1).seen, null);
    assert.equal(one.sent[0].seen, null, 'the first save of a page that loaded no answer');
    assert.ok(Date.parse(one.sent.at(-1).seen) >= Date.parse(ownSave), 'sent with the time of its own last save, as the server gave it');
});

test('the page: a choice can be taken back', { skip: noPage }, async () => {
    world();
    const p = await openForm(key(1), '192.0.2.53');
    assert.match(p.$('#cfk-form-hint').textContent, /Press a choice a second time to take it back/);
    await p.choose('music', 'take');
    assert.deepEqual(p.chosen('music'), ['take']);
    await p.press('music', 'take');   // the one that is chosen, pressed again
    assert.deepEqual(p.chosen('music'), []);
    assert.equal(p.$('.opt[data-k="music"][data-v="take"] input').checked, false);
    assert.equal(db.answers.get('music').value, null, 'and it is cleared on the server');
    assert.equal(p.sent.at(-1).value, null);
    // Pressing one that is not chosen is the ordinary choice, and is not cleared by the click.
    await p.press('music', 'keep');
    assert.equal(db.answers.get('music').value, null, 'a click alone on another choice changes nothing: the change event does');
});

test('the page: a tab with older questions says so and loads the new ones', { skip: noPage }, async () => {
    world();
    const p = await openForm(key(1), '192.0.2.54');
    db.set = setOf([QUESTIONS[0], { ...QUESTIONS[1], q: 'The 3 spare roles', subject: 'roles:4,5,6', key: 'spare_roles_1a2b3c4d' }]);

    await p.choose('spare_roles', 'delete');
    assert.equal(db.writes.length, 0);
    const box = p.$('#cfk-form-changed');
    assert.ok(box, 'the page says what happened');
    assert.match(box.textContent, /The questions changed since you opened this page\./);
    assert.match(box.textContent, /Your last change was not saved\./);
    assert.equal(p.pill(), 'Not saved: the questions changed');
    assert.doesNotMatch(p.pill(), /Could not save/);
    await p.choose('music', 'take');
    assert.equal(p.document.querySelectorAll('#cfk-form-changed').length, 1, 'said once');

    await p.click('#cfk-form-reload');
    assert.equal(p.$('#cfk-form-changed'), null);
    assert.ok(p.$('#card-spare_roles_1a2b3c4d'), 'the questions as they are now');
    assert.equal(p.$('#card-spare_roles'), null);
    await p.choose('spare_roles_1a2b3c4d', 'keep');
    assert.equal(db.answers.get('spare_roles_1a2b3c4d').value, 'keep');
    assert.equal(db.writes.length, 1, 'one save for one change: the listeners were not attached a second time');
});

test('the page: the note length comes from the server, a mark says what is on already, and nothing is wider than a phone', { skip: noPage }, async () => {
    world();
    const p = await openForm(key(1), '192.0.2.55');
    assert.equal(p.$('#n-music').getAttribute('maxlength'), String(MAX_NOTE));
    assert.equal(p.$('#row-feat_tickets .have').textContent, 'On in this server already');

    const page = read(FORM_PAGE);
    assert.doesNotMatch(page.slice(page.lastIndexOf('<script>')), /maxlength="\d/, 'no length written into the page');
    const css = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));
    const pressed = /\.pick button\[aria-pressed="true"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(pressed, /color:\s*var\(--[a-z-]+\)/, 'the pressed button\'s text is a colour of the theme');
    assert.doesNotMatch(pressed, /#[0-9a-f]{3,8}\b|\bwhite\b|\brgb/i, 'and no colour of its own');
    assert.match(css, /@media \(max-width: 26rem\)/, 'rules for a narrow screen');
    assert.match(css, /overflow-wrap: anywhere/, 'long words wrap');
    // The choices stand beside each other only on a wide screen; everywhere else they are one column.
    const beside = [...css.matchAll(/\.opts\.cols-\d\s*\{[^}]*grid-template-columns/g)];
    assert.equal(beside.length, 2);
    for (const m of beside) assert.match(css.slice(0, m.index).split('@media').at(-1), /^ \(min-width: 44rem\)/, 'columns only from 44rem up');
    assert.match(css, /\.opt > span \{ min-width: 0; \}/, 'a choice can shrink to its box');
    assert.match(css, /\.pick \{ flex-wrap: wrap; \}/, 'the three buttons of a feature wrap');
});

test('the page: a scan that found nothing to decide says so', { skip: noPage }, async () => {
    world();
    db.set = setOf([]);
    const p = await openForm(key(1), '192.0.2.56');
    assert.match(p.$('#form').textContent, /The scan of this server found nothing that needs a decision\./);
    assert.ok(p.$('#row-feat_tickets'), 'the menu is still there');
});
