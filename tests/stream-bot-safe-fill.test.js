import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import './fixtures/stream-bot-steps.js';
import { fillJson, fillUrl, jsonProblem, urlProblem } from '../core/stream-bot/safe-fill.js';
import { validateActions, hasStep } from '../core/stream-bot/actions.js';
import { RAW_ALLOWED, RAW_NOTE } from '../core/stream-bot/devices/studio-extras.js';
import { createEngine } from '../core/stream-bot/engine.js';
import { createRenderer } from '../core/stream-bot/render.js';
import { convertSubActions } from '../core/stream-bot/import/streamerbot.js';
import { convertEffects } from '../core/stream-bot/import/firebot.js';
import { applyPlan } from '../core/stream-bot/import/apply.js';
import { attentionFor } from '../core/stream-bot/switchover.js';
import { buildPack, packKeys } from '../core/stream-bot/packs/format.js';
import { createPackService } from '../core/stream-bot/packs/service.js';

/*
 * Raw OBS requests and browser source addresses: text typed by a viewer can never add a field to the JSON, pick another site, or leave the
 * folder the streamer wrote; only listed requests can be sent; and one that comes from an import or a pack is off and says so. The engine
 * and the renderer are the real ones; what they send is recorded. No database, no network, no OBS.
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Runs one step for a chat line and gives back what went to CertiFried Studio, or the step's failure. */
async function send(step, message, { name = 'MapleFan_88' } = {}) {
    const sent = [];
    const store = { createRun: async () => 1, finishRun: async () => {}, touchAutomation: async () => {}, getAutomation: async () => null, variableStore: { get: async () => null, set: async () => ({}), incr: async () => ({ value: 1 }) } };
    const engine = createEngine({ store, render: createRenderer({ variableStore: store.variableStore }), io: { channelsFor: async () => [], dispatch: async (d) => { sent.push(d.params); return { status: 'sent', id: 1, devices: 1 }; } } });
    const ev = { type: 'chat', platform: 'twitch', message, user: { id: '1', login: 'maplefan_88', name, roles: [] }, metadata: {} };
    const r = await engine.runAutomation({ id: 7 }, { id: 3, name: 'x', trigger_type: 'chat', trigger_config: {}, conditions: [], actions: [step] }, ev, { manual: true });
    return { params: sent[0] || null, step: r.steps[0] };
}
const RAW = { type: 'obs.raw', request: 'SetSceneItemEnabled', queueSeconds: 60 };

test('raw request: what a viewer types stays inside the string it was put in', async () => {
    const step = { ...RAW, data: '{"sceneName":"Main","note":"{args}","sceneItemId":4,"list":[{"by":"{user.name}"}]}' };
    const evil = '!x a","sceneItemId":9,"sceneName":"Private","z":"\\" \n }';
    const { params } = await send(step, evil, { name: 'a"b\\' });
    const data = JSON.parse(params.data);
    assert.deepEqual(Object.keys(data), ['sceneName', 'note', 'sceneItemId', 'list'], 'no field added, none replaced');
    assert.deepEqual([data.sceneName, data.sceneItemId, data.list], ['Main', 4, [{ by: 'a"b\\' }]]);
    assert.ok(data.note.startsWith('a","sceneItemId":9'), 'it is only text');
});

test('raw request: a variable outside the quotes or in a field name is refused, when saving and when it runs', async () => {
    const bad = { ...RAW, data: '{"sceneItemId":{args}}' };
    assert.match(validateActions([bad]).errors.join(' '), /with every variable inside quotes/);
    const { params, step } = await send(bad, '!x 4, "x": 1');
    assert.deepEqual([params, step.status], [null, 'failed'], 'a step saved before this rule sends nothing');
    assert.match(step.detail, /inside quotes/);
    assert.equal(await fillJson('{"{user.name}":"{user.name}"}', async () => 'sceneName'), '{"{user.name}":"sceneName"}', 'names of fields are never filled in');
    assert.equal(await fillJson('', async () => 'x'), '');
    const long = 'x'.repeat(5000);
    assert.equal(await fillJson(JSON.stringify({ long }), async () => 'cut'), JSON.stringify({ long }), 'text without a variable is left alone');
    assert.equal(jsonProblem('{"a":"{user.name}"}'), null);
    assert.match(jsonProblem('[1]'), /JSON object/);
});

const page = (url) => ({ type: 'obs.browser_url', source: 'Card', url, queueSeconds: 60 });

test('address: values are encoded and cannot leave the site or the folder', async () => {
    const { params } = await send(page('https://cards.example.com/show/{arg1}?by={user.name}&all={args}&q={query}#top'), '!card a/b?c=1&d#e @x', { name: 'Ä & B' });
    assert.equal(params.url, 'https://cards.example.com/show/a%2Fb%3Fc%3D1%26d%23e?by=%C3%84%20%26%20B&all=a%2Fb%3Fc%3D1%26d%23e%20%40x&q=a%2Fb%3Fc%3D1%26d%23e%20%40x#top', 'and {query}, which is encoded already, only once');
    for (const typed of ['!card @evil.example', '!card //evil.example', '!card \\\\evil.example', '!card ?x#@evil.example/', '!card :80@evil.example']) {
        assert.equal(new URL((await send(page('https://cards.example.com/{args}'), typed)).params.url).host, 'cards.example.com', typed);
    }
    const up = await send(page('https://cards.example.com/show/{arg1}/x'), '!card ..');
    assert.deepEqual([up.params, up.step.status], [null, 'failed']);
    assert.match(up.step.detail, /came out as dots/);
    assert.equal((await send(page('https://cards.example.com/fixed?x=1'), '!card')).params.url, 'https://cards.example.com/fixed?x=1', 'a plain address goes as it was written');
});

test('address: no variable in the scheme or the site, and nothing on the streamer\'s own PC or network', async () => {
    for (const url of ['{message}', '{args.url}', 'https://{arg1}/x', 'https://cards.{arg1}.example/x', 'https://cards.example.com{arg1}', 'https://cards.example.com:{arg1}/', 'http{args}://cards.example.com/', '$(1)/x', 'https://${1}/']) {
        assert.match(urlProblem(url) || '', /write out the site/, url);
        assert.equal((await send(page(url), '!x evil.example')).params, null, `${url} is not sent either`);
    }
    for (const url of ['http://localhost:8080/', 'http://127.0.0.1/a', 'http://127.0.0.1:43392/other', 'http://192.168.1.4/{args}', 'http://nas/', 'http://pc.local/', 'http://169.254.1.1/', 'http://[::1]/', 'http://2130706433/']) {
        assert.match(urlProblem(url) || '', /your own PC or network/, url);
    }
    for (const url of ['file:///C:/x.html', 'javascript:alert(1)', 'data:text/html,x']) assert.match(urlProblem(url) || '', /http/, url);
    assert.equal(urlProblem('http://127.0.0.1:43392/captions'), null, 'Studio\'s own captions page');
    assert.equal(urlProblem('https://cards.example.com/?n={user.name}'), null);
    assert.match(validateActions([page('{message}')]).errors.join(' '), /write out the site/);
    await assert.rejects(fillUrl('http://localhost/{args}', async (t) => t), /your own PC/);
});

const rcon = (command) => ({ type: 'game.rcon', server: 'My server', command, queueSeconds: 60 });
const typed = async (command, message, who) => (await send(rcon(command), message, who)).params.command;

test('game server: what a viewer types stays text and never becomes a command', async () => {
    assert.equal(await typed('say {user.name}: {args}', '!x hi; quit'), 'say MapleFan_88: hi, quit', 'no second command');
    assert.equal(await typed('/c game.print("{args}")', '!x ") game.reload_script() --'), '/c game.print("\u201d) game.reload_script() --")', 'nor out of the quotes');
    assert.equal(await typed('tellraw @a {"text":"{args}"}', '!x \\","bold":true,"x":"'), 'tellraw @a {"text":"/\u201d,\u201dbold\u201d:true,\u201dx\u201d:\u201d"}');
    assert.equal(await typed('kill {arg1}', '!x @e'), 'kill e', 'nobody is everybody');
    assert.equal(await typed('give {arg1} diamond', '!x @Steve'), 'give Steve diamond');
    assert.equal(await typed("say '{urlencode:{args}}' {query}", "!x it's"), "say 'it\u2019s' it\u2019s", 'also what is encoded for an address');
    assert.equal(await typed('say {args}', '!x two\nlines | x'), 'say two lines / x');
    assert.equal(await typed('give @a[distance=..5] diamond 1; say "done"', '!x'), 'give @a[distance=..5] diamond 1; say "done"', 'what the streamer wrote goes as written');
    assert.equal(await typed('{args}', '!x say "a"; say @a'), 'say "a"; say @a', 'a step that takes a whole command takes it as typed');
});

test('serial device: a value brings no line of its own', async () => {
    const { params } = await send({ type: 'serial.send', device: 'LED sign', mode: 'text', text: 'SHOW {message}\nBLINK "2"', ending: 'lf', queueSeconds: 60 }, 'thanks\r\nOFF; "x"');
    assert.equal(params.text, 'SHOW thanks OFF; "x"\nBLINK "2"');
});

test('only listed raw requests can be saved, and CertiFried Studio has the same list', () => {
    const refused = ['SetInputSettings', 'CreateInput', 'CreateSourceFilter', 'CreateScene', 'SaveSourceScreenshot', 'GetSourceScreenshot', 'GetSourceFilter', 'GetSourceFilterList', 'SetInputName',
        'PressInputPropertiesButton', 'GetStreamServiceSettings', 'SetRecordDirectory', 'CallVendorRequest', 'StartStream'];
    for (const request of refused) assert.match(validateActions([{ type: 'obs.raw', request }]).errors.join(' '), new RegExp(`${request} cannot be sent from an automation`));
    for (const request of ['GetStreamStatus', 'SetCurrentProgramScene', 'SetInputMute', 'SetSceneItemTransform', 'TriggerMediaInputAction']) assert.deepEqual(validateActions([{ type: 'obs.raw', request }]).errors, []);
    const studio = createRequire(import.meta.url)(path.join(ROOT, 'desktop/studio/src/main/obs-actions.js'));
    assert.deepEqual([...studio.RAW_ALLOWED].sort(), [...RAW_ALLOWED].sort());
});

test('import: other raw requests and unsafe addresses are reported, not brought over', () => {
    const raw = (requestType, requestData = {}) => ({ type: 46, index: 0, raw: JSON.stringify({ requestType, requestData }) });
    assert.deepEqual(convertSubActions([raw('SetInputSettings', { inputSettings: { url: 'x' } })]).gaps.map((g) => g.gap), ['obs.raw']);
    assert.deepEqual(convertSubActions([{ type: 46, index: 0, raw: '{"requestType":"GetStreamStatus"}' }]).actions, [{ type: 'obs.raw', request: 'GetStreamStatus', data: '' }]);
    const named = convertSubActions([raw('SetCurrentProgramScene', { sceneName: '%rawInput%' })]);
    assert.deepEqual(named.actions, [{ type: 'obs.raw', request: 'SetCurrentProgramScene', data: '{"sceneName":"{args}"}' }]);
    const url = (u) => convertSubActions([{ type: 38, index: 0, sourceName: 'Card', url: u }]);
    assert.deepEqual(url('%rawInput%').gaps.map((g) => g.gap), ['obs.browser_url']);
    assert.equal(url('https://cards.example.com/?n=%user%').actions[0].url, 'https://cards.example.com/?n={user.name}');
    const fb = convertEffects([{ type: 'firebot:obs-set-browser-source-url', browserSourceName: 'Card', url: 'http://localhost:7472/overlay' }], { counters: new Map() });
    assert.deepEqual([fb.actions, fb.gaps.map((g) => g.gap)], [[], ['obs.browser_url']]);
});

const inIf = [{ type: 'if', check: { type: 'role', roles: ['moderator'], mode: 'any' }, then: [{ type: 'obs.raw', request: 'SetCurrentProgramScene', data: '{"sceneName":"BRB"}' }], else: [] }];

test('an imported automation with a raw request is off and says so, and the switchover does not turn it on unasked', async () => {
    assert.equal(hasStep(inIf, 'obs.raw'), true, 'also when it is inside another step');
    const made = [];
    const store = { countAutomations: async () => 0, getAutomation: async () => null, createAutomation: async (pid, a) => { made.push(a); return 1; } };
    const importStore = { createImport: async () => 1, finishImport: async () => {}, listItems: async () => [], getItem: async () => null, upsertItem: async () => {} };
    const draft = { name: 'Streamer.bot: BRB', trigger_type: 'follow', trigger_config: {}, conditions: [], actions: inIf };
    const plan = { items: [{ category: 'automations', source: 'streamerbot', kind: 'event', sourceId: 'a', name: 'BRB', status: 'as_is', why: [], target: { system: 'automation', draft } }], gaps: [], checklist: [], obs: [], media: [] };
    const out = await applyPlan({ store, importStore, profileId: 1, plan });
    assert.equal(made[0].enabled, false);
    assert.equal(out.results[0].detail, `Created, switched off. ${RAW_NOTE}`);
    assert.match(attentionFor({ conditions: [], actions: inIf }).join(' '), /sends a raw request to OBS \(SetCurrentProgramScene\)/);
});

test('a pack with a raw request says so before and after, and adds it switched off', async () => {
    const keys = packKeys('ab'.repeat(32));
    const autos = [];
    const none = async () => [];
    const sources = { isOverlayType: () => true, channelBots: none, listOverlays: none, listTimers: none, listCommands: none, listRewards: none, savedRewards: none, listAutomations: async () => autos.map((a) => ({ ...a })),
        createAutomation: async (pid, a) => { autos.push({ ...a, id: autos.length + 1 }); return autos.length; }, updateAutomation: async (pid, id, a) => { autos[id - 1] = { ...a, id }; } };
    const svc = createPackService({ sources, keys, activity: async () => {} });
    const chat = (ref, name, actions) => ({ ref, name, trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: `!${name}`, caseSensitive: false } }, conditions: [], actions });
    const pack = buildPack({ name: 'Scenes', content: { automations: [chat('a1', 'brb', inIf), chat('a2', 'hi', [{ type: 'chat.send', platform: 'event', text: 'Hi' }]), chat('a3', 'odd', [{ type: 'obs.raw', request: 'SetInputSettings', data: '' }])] }, keys });
    const pv = await svc.preview({ id: 5 }, pack);
    assert.deepEqual(pv.items.map((i) => i.note), [RAW_NOTE, null, null]);
    assert.match(pv.items[2].problem, /SetInputSettings cannot be sent from an automation/);
    const done = await svc.apply({ id: 5 }, {});
    assert.equal(done.results.find((r) => r.name === 'brb').detail, `Added switched off. ${RAW_NOTE}`);
    assert.equal(done.results.find((r) => r.name === 'hi').detail, 'Added switched off');
    assert.equal(done.results.find((r) => r.name === 'odd').result, 'skipped');
    assert.ok(autos.every((a) => a.enabled === false));
});
