/* The takeover believes its own scan: the owner's questions follow it, and the removal gates know the bot by name. */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { getQuestionnaire, keyedQuestions } from '../core/takeover-questionnaire.js';
import { evaluate, isAutoVerifiable } from '../core/bot-retirement.js';
import { setUpHere, handConfirmed } from '../core/takeover-manager.js';

const G = '100000000000000001', BOT = '200000000000000001', ME = '200000000000000009';
const real = pool.execute;
after(() => { pool.execute = real; });

/** One guild's rows, answered by what the query asks for. */
function db({ row = null, scan = 7, bots = [], answers = [], shapes = [] }) {
    const saved = [];
    pool.execute = async (sql, params) => {
        if (/FROM takeover_profiles p/.test(sql)) return [row ? [row] : []];
        if (/INSERT INTO takeover_profiles/.test(sql)) { saved.push(JSON.parse(params[1])); return [{}]; }
        if (/FROM guild_scans/.test(sql)) return [scan ? [{ id: scan }] : []];
        if (/SELECT name FROM guild_scan_bots/.test(sql)) return [bots.filter((b) => b.bot_id === params[1])];
        if (/FROM guild_scan_bots/.test(sql)) return [bots.map((b) => ({ present: 1, ...b }))];
        if (/FROM takeover_questionnaire/.test(sql)) return [answers.map((item_key) => ({ item_key }))];
        if (/DISTINCT attributed_to/.test(sql)) { assert.match(sql, /attributed_by <> 'auto'/); return [shapes.filter((s) => s.by !== 'auto').map((s) => ({ attributed_to: s.to }))]; }
        if (/COUNT\(\*\) AS n FROM guild_scan_templates/.test(sql)) return [[{ n: 0 }]];
        return [[]];
    };
    return saved;
}
const stored = (set, o = {}) => ({ questionnaire_json: JSON.stringify(set), reread: 0, rescanned: 0, ...o });
const NOT_YET = { scanned: false, decisions: [], catalogue: [] };

test('"not scanned yet" does not outlive the first scan, and is never saved', async () => {
    let saved = db({ row: stored(NOT_YET, { rescanned: 1 }), bots: [{ bot_id: BOT, name: 'QOTD Bot' }] });
    const set = await getQuestionnaire(G);
    assert.equal(set.scanned, true);
    assert.equal(set.decisions.some((d) => d.key === 'bot_qotd'), true);
    assert.equal(saved.length, 1);

    saved = db({ row: null, scan: null });
    assert.equal((await getQuestionnaire(G)).scanned, false);
    assert.equal(saved.length, 0);
});

test('a set newer than the scan is served as it is; a later scan or reading builds it again', async () => {
    const set = { scanned: true, wording: 2, decisions: [], catalogue: [] };
    for (const [o, builds] of [[{}, 0], [{ rescanned: 1 }, 1], [{ reread: 1 }, 1], [{ rescanned: null }, 0]]) {
        const saved = db({ row: stored(set, o) });
        await getQuestionnaire(G);
        assert.equal(saved.length, builds, JSON.stringify(o));
    }
    for (const [wording, builds] of [[2, 0], [1, 1]]) {
        const saved = db({ row: stored({ ...set, wording, scanId: 7 }) });
        await getQuestionnaire(G);
        assert.equal(saved.length, builds, `wording ${wording}`);
    }
    for (const [scanId, builds] of [[7, 0], [6, 1]]) {
        const saved = db({ row: stored({ ...set, scanId }) });
        await getQuestionnaire(G);
        assert.equal(saved.length, builds, `made from scan ${scanId}`);
    }
});

test('the spare roles are asked about by name', async () => {
    const role = (name) => ({ id: '1', name, position: 1 });
    const data = JSON.stringify({ roleHygiene: { value: { duplicates: [role('Old')], empty: [role('Quiet'), role('Away')] } } });
    db({ row: stored(NOT_YET, { rescanned: 1 }) });
    const inner = pool.execute;
    pool.execute = async (sql, p) => (/SELECT data, status/.test(sql) ? [[{ data, status: 'proposed' }]] : inner(sql, p));
    const set = await getQuestionnaire(G);
    const by = Object.fromEntries(set.decisions.map((d) => [d.key, d]));
    assert.match(by.spare_roles.why, /"Old", "Quiet" and "Away"/);
    assert.match(by.roles_ok.why, /^Renaming "Old", "Quiet" and "Away" into/);
});

test('what staff confirmed by hand is read with a name, never an id', async () => {
    const g = { id: G, members: { cache: new Map([['7', { displayName: 'Robin' }]]) } };
    const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
    pool.execute = async () => [[
        { bot_id: 'a', snapshot: JSON.stringify({ parity_ack: { by: '7' } }) },
        { bot_id: 'b', snapshot: { parity_ack: { by: '8', at, features: ['tts'] } } },
        { bot_id: 'c', snapshot: JSON.stringify({ extraction_ack: { by: '7' } }) },
        { bot_id: 'd', snapshot: '{' },
        // Confirmed, then removed by us; confirmed, then seen gone: neither is about the bot that is here now.
        { bot_id: 'e', snapshot: JSON.stringify({ parity_ack: { by: '7', at } }), retired_at: new Date(Date.now() - 86_400_000) },
        { bot_id: 'f', snapshot: JSON.stringify({ parity_ack: { by: '7', at }, left_at: new Date(Date.now() - 86_400_000).toISOString() }) },
    ]];
    assert.deepEqual([...await handConfirmed(g)], [['a', { by: 'Robin', features: [] }], ['b', { by: 'staff', features: ['tts'] }]]);
});

const ask = (name) => ({ q: { key: 'bot_streams', q: name }, name });
const keys = (list) => Object.fromEntries(list.map((q) => [q.q, q.key]));

test('an answer stays with the bot it was given about', () => {
    const first = keyedQuestions([ask('One'), ask('Two'), ask('One')]);
    assert.deepEqual(keys(first), { One: 'bot_streams', Two: 'bot_streams_two' });
    const before = { decisions: first };
    assert.deepEqual(keys(keyedQuestions([ask('Two'), ask('One')], before)), { Two: 'bot_streams_two', One: 'bot_streams' }, 'the other one posts more now');
    assert.deepEqual(keys(keyedQuestions([ask('Three')], before, { bot_streams: 'One' })), { Three: 'bot_streams_three' }, 'One has left, its answer has not');
    assert.deepEqual(keys(keyedQuestions([ask('Three')], before)), { Three: 'bot_streams' }, 'nobody answered, so the key is free');
    assert.deepEqual(keys(keyedQuestions([ask('One')], { decisions: [] }, { bot_streams: 'One' })), { One: 'bot_streams' }, 'back again, with its answer');
});

test('the answered keys are remembered across two rebuilds', async () => {
    const set = { scanned: true, catalogue: [], decisions: [{ key: 'bot_qotd', q: 'Gone Bot' }] };
    let saved = db({ row: stored(set, { rescanned: 1 }), answers: ['bot_qotd'] });
    await getQuestionnaire(G);
    assert.deepEqual(saved[0].owners, { bot_qotd: 'Gone Bot' });
    saved = db({ row: stored(saved[0]), scan: 8, answers: ['bot_qotd'], bots: [{ bot_id: BOT, name: 'QOTD Bot' }] });
    const now = await getQuestionnaire(G);
    assert.equal(now.decisions.some((d) => d.key === 'bot_qotd'), false);
    assert.equal(now.decisions.some((d) => d.key === 'bot_qotd_qotd_bot'), true);
});

const guild = (username) => ({
    id: G, name: 'Test', channels: { cache: new Map() },
    members: {
        fetch: async () => ({ user: { username, tag: `${username}#1` }, roles: { highest: { name: 'Bots' } } }),
        me: { id: ME, roles: { highest: { name: 'Us', comparePositionTo: () => 1 } }, permissions: { has: () => true } },
    },
});
const gates = async (name, o = {}) => {
    db({ bots: [{ bot_id: BOT, name }], ...o });
    const v = await evaluate(guild(name), BOT, 7);
    return { ...v, by: Object.fromEntries(v.gates.map((g) => [g.id, g])) };
};

test('a catalog bot without a known id is recognised by its name in the gates too', async () => {
    const v = await gates('TTS Bot');
    assert.equal(v.by.known.pass, true);
    assert.deepEqual(v.features, ['tts']);
    assert.match(v.by.parity.detail, /"tts" cannot be checked automatically/, 'which is what shows the button to confirm it');
});

test('a feature that is switched on here is said to be, with its channel', async () => {
    const g = { id: G, channels: { cache: new Map([['5', { name: 'daily' }]]) } };
    const rows = (list) => { pool.execute = async (sql, p) => { assert.match(sql, /FROM `qotd_channels` WHERE guild_id = \? AND enabled = 1/); assert.deepEqual(p, [G]); return [list]; }; };
    rows([{ channel_id: '5' }]);
    assert.equal(await setUpHere('qotd', g), 'Set up here already, in #daily.');
    rows([{ channel_id: '6' }]);
    assert.equal(await setUpHere('qotd', g), 'Set up here already.');
    rows([]);
    assert.equal(await setUpHere('qotd', g), null);
    pool.execute = async () => { throw new Error('no such table'); };
    assert.equal(await setUpHere('qotd', g), null);
    assert.equal(await setUpHere('lastfm', g), null, 'not one we can read');
    assert.deepEqual(['qotd', 'starboard', 'suggestions', 'tickets'].map(isAutoVerifiable), [true, true, true, false]);
});

test('an unknown bot counts as what staff read its messages as, never as what we guessed', async () => {
    let v = await gates('Zzyzx', { shapes: [{ to: 'logging', by: 'auto' }] });
    assert.equal(v.by.known.pass, false);
    v = await gates('Zzyzx', { shapes: [{ to: 'tts', by: '7' }, { to: 'manual', by: '7' }, { to: 'n/a:unknown', by: '7' }] });
    assert.equal(v.by.known.pass, true);
    assert.deepEqual(v.features, ['tts']);
    assert.equal(v.ready, false);
});
