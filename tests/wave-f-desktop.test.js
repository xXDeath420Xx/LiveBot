import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as actions from '../core/stream-bot/actions.js';
import { STUDIO_TOOL_ACTIONS, serverToolSteps } from '../core/stream-bot/desktop-tools/steps.js';
import { createChatTap } from '../core/stream-bot/desktop-tools/chat.js';
import { attachDesktopTools } from '../core/stream-bot/desktop-tools/index.js';

/*
 * Wave F, desktop half (CertiFried Studio 0.2.23): the new steps' checks through actions.js validateActions, the two steps
 * that wait for Studio's answer ("Ask me on my PC", "OBS: read the text in a source") with a fake hub, the 'desktop.chat'
 * tap (memory only, Twitch and Kick only, only while Studio asks), and the request chaining. Nothing reaches a PC or a chat.
 */
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

test('desktop tools: steps register once and validate', async () => {
    const box = { hub: null, feed: null };
    await attachDesktopTools(box, { actionsMod: actions });
    const v = (list) => actions.validateActions(list);
    const ok = v([
        { type: 'obs.tween', source: 'Cam', positionX: '1920', scaleX: '1.5', durationMs: 800, easing: 'bounce_out' },
        { type: 'obs.tween', what: 'opacity', source: 'Cam', filter: 'Fade', to: '0' },
        { type: 'obs.tween', what: 'filter', source: 'Cam', filter: 'Blur', setting: 'radius', to: '12', from: '0' },
        { type: 'app.window', program: 'spotify.exe', action: 'minimise' },
        { type: 'app.volume', program: 'Spotify.exe', action: 'set', volume: 30 },
        { type: 'printer.print', printer: 'Desk printer', text: 'Thanks {user.name}', bold: 'yes', feed: 20 },
        { type: 'serial.send', device: 'Sign', text: '01 ff 0a', mode: 'hex' },
        { type: 'studio.prompt', kind: 'choice', message: 'Pick one for {user.name}', choices: 'Red|Blue', timeoutSec: 500, into: 'pick' },
        { type: 'obs.ocr', source: 'Game capture', language: 'en-US' },
    ]);
    assert.equal(ok.ok, true, ok.errors.join(' | '));
    assert.equal(ok.value[0].positionX, '1920');
    assert.equal(ok.value[0].easing, 'bounce_out');
    assert.equal(ok.value[5].feed, 10, 'feed capped');
    assert.equal(ok.value[7].timeoutSec, 120, 'wait capped');
    const bad = v([
        { type: 'obs.tween', source: 'Cam' },
        { type: 'obs.tween', source: 'Cam', positionX: 'left' },
        { type: 'obs.tween', what: 'opacity', source: 'Cam', filter: 'Fade', to: '150' },
        { type: 'app.window', program: 'C:\\Windows\\x.exe', action: 'close' },
        { type: 'app.volume', program: 'spotify', action: 'set', volume: 300 },
        { type: 'printer.print', printer: 'x;rm', text: '' },
        { type: 'serial.send', device: 'Sign', text: 'zz', mode: 'hex' },
        { type: 'studio.prompt', kind: 'choice', message: 'Pick', choices: 'only', into: 'Bad Name' },
        { type: 'obs.ocr', source: '', language: 'english please' },
    ]);
    assert.equal(bad.ok, false);
    for (const want of [/at least one value/, /not a number/, /0 to 100 %/, /program file name/, /0 to 100\./, /printer's name/, /enter what to print/, /hex bytes/, /2 choices/, /argument name/, /enter the source/, /tag such as en-US/]) {
        assert.ok(bad.errors.some((e) => want.test(e)), `missing ${want}: ${bad.errors.join(' | ')}`);
    }
    for (const d of STUDIO_TOOL_ACTIONS) assert.equal(d.target, 'studio');
    assert.deepEqual(STUDIO_TOOL_ACTIONS.map((d) => d.capability), ['obsmotion', 'appcontrol', 'appcontrol', 'printer', 'printer']);
});

function fakeHub({ has = true, answer = { status: 'acked', result: { value: 'Blue', answered: true } }, delay = 1 } = {}) {
    const sent = [];
    const acks = new Map();
    return {
        sent,
        hasDevice: (pid, target, cap) => has && target === 'studio' && ['prompt', 'ocr'].includes(cap),
        async dispatch(d) {
            sent.push(d);
            const id = sent.length;
            if (answer) setTimeout(() => acks.get(id)?.(answer), delay);
            return { id, status: 'sent' };
        },
        onAck(id, fn) { acks.set(id, fn); return () => acks.delete(id); },
    };
}
const ctxOf = (extra = {}) => ({ profile: { id: 9 }, runId: 4, vars: {}, render: async (t) => String(t).replace('{user.name}', 'Maple'), ...extra });

test('desktop tools: "Ask me on my PC" waits for Studio and puts the answer into {args}', async () => {
    const hub = fakeHub();
    const [prompt] = serverToolSteps({ hub, promptExtraMs: 100 });
    const ctx = ctxOf();
    const r = await prompt.execute({ kind: 'choice', message: 'Pick for {user.name}', choices: 'Red|Blue\nGreen', timeoutSec: 5, fallback: '', into: 'pick' }, ctx);
    assert.equal(r.status, 'ok');
    assert.deepEqual(hub.sent[0], { profileId: 9, runId: 4, target: 'studio', capability: 'prompt', actionType: 'studio.prompt', queueSeconds: 0,
        params: { kind: 'choice', message: 'Pick for Maple', timeoutSec: 5, fallback: '', choices: ['Red', 'Blue', 'Green'] } });
    assert.equal(ctx.vars['args.pick'], 'Blue');
    assert.equal(ctx.vars['args.pick_given'], 'yes');
    const fb = ctxOf();
    await prompt.execute({ kind: 'yesno', message: 'Go?', timeoutSec: 5, fallback: 'no', into: 'answer' }, { ...fb, vars: fb.vars });
    const noAns = fakeHub({ answer: { status: 'acked', result: { value: 'no', answered: false } } });
    const c2 = ctxOf();
    const r2 = await serverToolSteps({ hub: noAns, promptExtraMs: 100 })[0].execute({ kind: 'yesno', message: 'Go?', timeoutSec: 5, fallback: 'no', into: 'answer' }, c2);
    assert.match(r2.detail, /fallback/);
    assert.equal(c2.vars['args.answer_given'], 'no');
    assert.equal((await serverToolSteps({ hub: fakeHub({ has: false }) })[0].execute({ kind: 'yesno', message: 'x', timeoutSec: 5, into: 'a' }, ctxOf())).status, 'skipped');
    assert.equal((await prompt.execute({ kind: 'yesno', message: 'x', timeoutSec: 5, into: 'a' }, ctxOf({ dryRun: true }))).status, 'dry');
    const failing = fakeHub({ answer: { status: 'failed', error: 'off: Questions are off in Studio (Tools tab)' } });
    assert.match((await serverToolSteps({ hub: failing })[0].execute({ kind: 'yesno', message: 'x', timeoutSec: 5, into: 'a' }, ctxOf())).detail, /off in Studio/);
});

test('desktop tools: "OBS: read the text in a source" returns only the text; times out cleanly', async () => {
    const hub = fakeHub({ answer: { status: 'acked', result: { value: 'Score 10\nWave 2' } } });
    const ocr = serverToolSteps({ hub })[1];
    const ctx = ctxOf();
    const r = await ocr.execute({ source: 'Game', language: '', into: 'text' }, ctx);
    assert.equal(r.status, 'ok');
    assert.equal(ctx.vars['args.text'], 'Score 10\nWave 2');
    assert.deepEqual(hub.sent[0].params, { source: 'Game', language: '' });
    const silent = serverToolSteps({ hub: fakeHub({ answer: null }), ocrWaitMs: 30 })[1];
    const keep = setInterval(() => {}, 5);   // the step's own wait timer is unref'd, as in production
    const r2 = await silent.execute({ source: 'Game', into: 'text' }, ctxOf()).finally(() => clearInterval(keep));
    assert.equal(r2.status, 'failed');
    assert.match(r2.detail, /no answer/);
});

test('desktop tools: the chat tap keeps nothing until Studio asks, Twitch and Kick only, newest 50, forgets when Studio stops asking', () => {
    let t = 0;
    const tap = createChatTap({ now: () => t, keepMs: 1000, max: 3 });
    const ev = (msg, platform = 'twitch', extra = {}) => ({ type: 'chat', platform, message: msg, user: { name: 'Maple', login: 'maple' }, ...extra });
    assert.equal(tap.onPublish(9, ev('before')), false, 'not asked yet: not kept');
    assert.deepEqual(tap.request(9, {}), { lines: [], latest: 0 });
    tap.onPublish(9, ev('hola'));
    tap.onPublish(9, ev('yt line', 'youtube'));
    tap.onPublish(9, ev('test line', 'twitch', { test: true }));
    tap.onPublish(9, { type: 'follow', platform: 'twitch' });
    tap.onPublish(9, ev('bonjour', 'kick'));
    tap.onPublish(8, ev('other channel'));
    let r = tap.request(9, { since: 0 });
    assert.deepEqual(r.lines.map((l) => [l.id, l.platform, l.text]), [[1, 'twitch', 'hola'], [2, 'kick', 'bonjour']]);
    assert.equal(tap.request(9, { since: 2 }).lines.length, 0);
    for (const m of ['a', 'b', 'c', 'd']) tap.onPublish(9, ev(m));
    r = tap.request(9, { since: 0 });
    assert.deepEqual(r.lines.map((l) => l.text), ['b', 'c', 'd'], 'only the newest are kept');
    assert.equal(r.latest, 6);
    t = 5000;
    assert.equal(tap.onPublish(9, ev('late')), false, 'Studio stopped asking: nothing kept');
    assert.equal(tap._state.kept.has(9), false, 'and the old lines are gone');
    assert.deepEqual(tap.request('x', {}), { lines: [], latest: 0 });
});

test('desktop tools: desktop.chat is answered in front of the existing Studio request handler, which still gets the rest', async () => {
    let handlers = { onRequest: async (conn, method) => ({ from: 'older', method }) };
    const hub = { use(h) { handlers = { ...handlers, ...h }; }, handler: (n) => handlers[n] || null, hasDevice: () => false };
    const published = [];
    const feed = { publish(pid, ev) { published.push([pid, ev.type]); } };
    const { chat } = await attachDesktopTools({ hub, feed, logger: null }, { actionsMod: actions });
    assert.deepEqual(await handlers.onRequest({ profileId: 3 }, 'desktop.chat', { since: 0 }), { lines: [], latest: 0 });
    feed.publish(3, { type: 'chat', platform: 'twitch', message: 'hej', user: { name: 'Oak' } });
    await tick();
    assert.deepEqual(published, [[3, 'chat']], 'the feed still publishes');
    assert.deepEqual((await handlers.onRequest({ profileId: 3 }, 'desktop.chat', { since: 0 })).lines.map((l) => l.text), ['hej']);
    assert.deepEqual(await handlers.onRequest({ profileId: 3 }, 'games.event', {}), { from: 'older', method: 'games.event' });
    assert.ok(chat);
});
