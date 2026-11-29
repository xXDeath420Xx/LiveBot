import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { WIDGET_API, frameDocument, widgetPlugin } from '../core/stream-bot/wave4b/widgets.js';

/*
 * Wave D (#59): the custom widget API contract. window.CertiFried inside the sandboxed frame offers exactly WIDGET_API.methods, answers
 * the messages in WIDGET_API.events, runs a function registered with handle() when an automation calls it, ignores messages that do not
 * come from its parent and host, and the documentation page lists every method and event. A widget that takes events gets goal moves.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const HOST = 'https://certifriedmultitool.com';

/** Run the frame's bootstrap in a fake window; returns { win, send(msg, { source, origin }), posted }. */
function bootFrame(fields = '') {
    const doc = frameDocument({ html: '', css: '', js: '', fields }, { mediaBase: `${HOST}/stream/bot/widget-media/1/${'a'.repeat(43)}/`, hostOrigins: [HOST] });
    const boot = doc.match(/<script>([\s\S]*?)<\/script>/)[1];
    const listeners = [];
    const parent = { posted: [], postMessage(m) { this.posted.push(m); } };
    const win = { parent, addEventListener: (n, fn) => { if (n === 'message') listeners.push(fn); } };
    const ctx = vm.createContext({ window: win, setTimeout: (fn) => fn(), Object, JSON, Array, String });
    vm.runInContext(boot, ctx);
    const send = (data, { source = parent, origin = HOST } = {}) => listeners.forEach((fn) => fn({ source, origin, data }));
    return { win, send, posted: parent.posted };
}

test('window.CertiFried offers exactly the documented methods and says ready to its parent', () => {
    const { win, posted } = bootFrame('title = Hello');
    const plain = (v) => JSON.parse(JSON.stringify(v));   // values from the frame's own realm
    const keys = plain(Object.getOwnPropertyNames(win.CertiFried)).sort();
    assert.deepEqual(keys, [...WIDGET_API.methods].sort());
    assert.ok(Object.isFrozen(win.CertiFried), 'the page cannot be tricked into replacing it');
    assert.deepEqual(plain(posted), [{ cf: 1, kind: 'ready' }]);
    assert.equal(win.CertiFried.field('title'), 'Hello');
});

test('handle(): a function call from an automation runs the named function with its value; other names, other windows and other origins do nothing', () => {
    const { win, send } = bootFrame();
    const got = [];
    const events = [];
    win.CertiFried.handle('flash', (v) => got.push(v));
    win.CertiFried.on('call', (c) => events.push(c.name));
    send({ cf: 1, kind: 'call', call: { name: 'flash', value: 'MapleFan_88 followed' } });
    assert.deepEqual(got, ['MapleFan_88 followed']);
    assert.deepEqual(events, ['flash'], 'and the call event fires too');
    send({ cf: 1, kind: 'call', call: { name: 'unknown', value: 'x' } });
    send({ cf: 1, kind: 'call', call: { name: 'flash', value: 'from elsewhere' } }, { source: {} });
    send({ cf: 1, kind: 'call', call: { name: 'flash', value: 'other origin' } }, { origin: 'https://evil.example' });
    send({ cf: 1, kind: 'call', call: { name: 'hasOwnProperty', value: 'x' } });
    assert.deepEqual(got, ['MapleFan_88 followed']);
    win.CertiFried.handle('flash', null);
    send({ cf: 1, kind: 'call', call: { name: 'flash', value: 'after removal' } });
    assert.deepEqual(got, ['MapleFan_88 followed'], 'handle(name, null) removes it');
    win.CertiFried.handle('bad name!', () => got.push('never'));
    send({ cf: 1, kind: 'call', call: { name: 'bad name!', value: 'x' } });
    assert.deepEqual(got, ['MapleFan_88 followed']);
    const throwing = [];
    win.CertiFried.handle('boom', () => { throw new Error('the widget\'s own bug'); });
    win.CertiFried.on('goal', (g) => throwing.push(g.title));
    assert.throws(() => send({ cf: 1, kind: 'call', call: { name: 'boom', value: '' } }), /own bug/, 'rethrown on its own (setTimeout here runs at once)');
    send({ cf: 1, kind: 'goal', goal: { title: 'Follower goal' } });
    assert.deepEqual(throwing, ['Follower goal'], 'every documented event reaches on()');
});

test('the documentation page lists every method and event, and the step and docs name the same function rule', () => {
    const page = read('dashboard/views/studio-web-widget-api.ejs');
    for (const m of WIDGET_API.methods) assert.ok(page.includes(`data-api="${m}"`), `method ${m}`);
    for (const e of WIDGET_API.events) assert.ok(page.includes(`data-api="${e}"`), `event ${e}`);
    assert.doesNotMatch(page, /data-api="[^"]+" hidden/, 'nothing documented is hidden');
    const steps = read('core/stream-bot/media/steps.js');
    assert.match(steps, /FUNCTION_NAME = \/\^\[A-Za-z_\]\[A-Za-z0-9_\]\{0,39\}\$\//);
    assert.match(read('core/stream-bot/wave4b/widgets.js'), /\/\^\[A-Za-z_\]\[A-Za-z0-9_\]\{0,39\}\$\/\.test\(n\)/, 'handle() takes the same names');
});

test('a goal moving reaches widgets that take events, as plain numbers and labels', () => {
    const sent = [];
    const entries = [{ overlay: { id: 1, profileId: 7, type: 'widget', config: { events: true } }, clients: new Set([{}]) },
        { overlay: { id: 2, profileId: 7, type: 'widget', config: { events: false } }, clients: new Set([{}]) }];
    const p = widgetPlugin({ moderation: { blockedNow: () => false, refresh: async () => {} } });
    p.bind({ forProfile: () => entries, all: () => entries, sendAll: (e, n, d) => { sent.push([e.overlay.id, n, d]); return 1; } });
    p.onGoal(7, { id: 3, config: { title: 'Sub goal <b>', target: 50, tiers: [{ at: 25, label: 'Half' }] }, current: 30 });
    assert.equal(sent.length, 1, 'only the widget that takes events');
    assert.deepEqual(sent[0], [1, 'ext', { cf: 1, kind: 'goal', goal: { id: 3, title: 'Sub goal <b>', current: 30, target: 50, tiers: [{ at: 25, label: 'Half', reached: true }] } }]);
});
