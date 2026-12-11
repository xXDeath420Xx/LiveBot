import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, createTargetFinder, namedTarget, templateValues, templateWarnings, STREAM_VARS } from '../core/stream-bot/render.js';
import { renderTemplate, validateTemplate, parse, MAX_DB_OPS, TARGET_KEY_PREFIX, TARGET_ONLY_TEXT } from '../core/custom-command-vars.js';
import { createMemoryStore } from '../core/custom-command-store.js';
import { translateStreamElements, translateNightbot } from '../core/stream-bot/import/variables.js';
import { commandEntry } from '../core/stream-bot/import/bot-common.js';
import { createStore } from '../core/stream-bot/store.js';

/*
 * {tdb:…} (2026-12-09): a counter owned by the person named after the command ({touser}), else whoever used it.
 * DB-free: an in-memory variable store, a fake viewer lookup and a fake Helix resolver; the /privacy part runs the real
 * store.js exportViewer / deleteViewer against a fake pool that keeps stream_bot_variables rows in memory.
 */

const PID = 7;
const Member73_SE = '${sender} grabs ${touser} and gives them a hug. ${touser} has been hugged ${count ${touser}} times.';
const HUG = '{user.name} grabs {touser} and gives them a hug. {touser} has been hugged {tdb:incr:count_hug} times.';

const chat = (message, { id = '100', login = 'crispyfan', name = 'CrispyFan', platform = 'twitch' } = {}) =>
    ({ type: 'chat', platform, channelId: '900', user: { id, login, name }, message });

/** Viewer records by login (lower case) per platform, and a Helix fake that counts its calls. */
function fakes({ viewers = { twitch: { bob: '201', carol: '202' }, kick: { kbob: '301' } }, helix = { dave: '401' } } = {}) {
    const calls = { viewers: [], helix: [] };
    const viewerByLogin = async (profileId, platform, login) => {
        calls.viewers.push([profileId, platform, login]);
        const id = viewers[platform]?.[login];
        return id ? { platformUserId: id, login } : null;
    };
    const resolveLogins = async (platform, logins) => {
        calls.helix.push([platform, ...logins]);
        const m = new Map();
        for (const l of logins) if (helix[l]) m.set(l, { id: helix[l], name: l });
        return m;
    };
    return { calls, viewerByLogin, resolveLogins };
}

function setup(opts) {
    const store = createMemoryStore();
    const f = fakes(opts);
    const findTarget = createTargetFinder({ viewerByLogin: f.viewerByLogin, resolveLogins: f.resolveLogins });
    const render = createRenderer({ variableStore: store, findTarget });
    const say = (message, who) => render(HUG, { ev: chat(message, who), profileId: PID });
    const rows = () => Object.fromEntries([...store.owners].filter(([, m]) => m.size).map(([k, m]) => [k, Object.fromEntries(m)]));
    return { store, f, render, say, rows };
}

// ── {touser} and who {tdb:} means ───────────────────────────────────────────

test('{touser} on a chat command is the first word typed without @, else the sender', () => {
    assert.equal(templateValues(chat('!hug @Bob')).touser, 'Bob');
    assert.equal(templateValues(chat('!hug bob extra words')).touser, 'bob');
    assert.equal(templateValues(chat('!hug')).touser, 'CrispyFan');
    assert.equal(templateValues(chat('!hug @')).touser, 'CrispyFan');
    assert.equal(templateValues({ type: 'cheer', platform: 'twitch', user: { id: '1', name: 'Tipper' }, message: 'nice one bob' }).touser, 'Tipper', 'other events: the sender');
    assert.deepEqual(namedTarget(chat('!hug @crispyFAN')), { touser: 'crispyFAN', typed: null }, 'naming yourself is the sender');
});

test('tdb incr counts for the named viewer (viewer records), @ stripped, login case-insensitive', async () => {
    const { say, rows, f } = setup();
    assert.equal(await say('!hug @Bob'), 'CrispyFan grabs Bob and gives them a hug. Bob has been hugged 1 times.');
    assert.equal(await say('!hug BOB'), 'CrispyFan grabs BOB and gives them a hug. BOB has been hugged 2 times.');
    assert.equal(await say('!hug bob', { id: '150', login: 'other', name: 'Other' }), 'Other grabs bob and gives them a hug. bob has been hugged 3 times.', 'someone else hugging bob adds to the same counter');
    assert.deepEqual(rows(), { [`${PID}|twitch:201`]: { [`${TARGET_KEY_PREFIX}count_hug`]: '3' } });
    assert.deepEqual(f.calls.helix, [], 'a known viewer needs no Helix call');
    assert.equal(f.calls.viewers.length, 1, 'the lookup is cached');
});

test('two different targets have separate counters', async () => {
    const { say, rows } = setup();
    await say('!hug bob');
    await say('!hug carol');
    await say('!hug carol');
    assert.equal(await say('!hug @Bob'), 'CrispyFan grabs Bob and gives them a hug. Bob has been hugged 2 times.');
    assert.deepEqual(rows(), { [`${PID}|twitch:201`]: { '@count_hug': '2' }, [`${PID}|twitch:202`]: { '@count_hug': '2' } });
});

test('a name never seen in chat resolves through Helix (Twitch only)', async () => {
    const { say, rows, f } = setup();
    assert.match(await say('!hug @Dave'), /Dave has been hugged 1 times/);
    assert.deepEqual(f.calls.helix, [['twitch', 'dave']]);
    assert.deepEqual(rows(), { [`${PID}|twitch:401`]: { '@count_hug': '1' } });
});

test('nothing typed: the counter belongs to whoever used it', async () => {
    const { say, rows } = setup();
    assert.equal(await say('!hug'), 'CrispyFan grabs CrispyFan and gives them a hug. CrispyFan has been hugged 1 times.');
    assert.match(await say('!hug @CrispyFan'), /hugged 2 times/, 'naming yourself is the same counter');
    assert.deepEqual(rows(), { [`${PID}|twitch:100`]: { '@count_hug': '2' } });
});

test('an unknown name writes nothing: incr shows 0, get/set/del show nothing', async () => {
    const { render, say, rows, f } = setup();
    assert.equal(await say('!hug @nobody_xyz'), 'CrispyFan grabs nobody_xyz and gives them a hug. nobody_xyz has been hugged 0 times.');
    assert.equal(await render('[{tdb:get:count_hug}][{tdb:set:note:hi}][{tdb:del:count_hug}]', { ev: chat('!x nobody_xyz'), profileId: PID }), '[][][]');
    assert.equal(await say('!hug not/a-login!'), 'CrispyFan grabs not/a-login! and gives them a hug. not/a-login! has been hugged 0 times.');
    assert.deepEqual(rows(), {}, 'no rows for strings typed by viewers');
    assert.deepEqual(f.calls.helix, [['twitch', 'nobody_xyz']], 'an impossible login is never looked up; the miss is cached');
});

test('Kick: viewer records only, never Helix; YouTube: unresolvable unless known', async () => {
    const { say, rows, f } = setup();
    assert.match(await say('!hug @KBob', { id: 'k1', login: 'kfan', name: 'KFan', platform: 'kick' }), /KBob has been hugged 1 times/);
    assert.match(await say('!hug dave', { id: 'k1', login: 'kfan', name: 'KFan', platform: 'kick' }), /dave has been hugged 0 times/);
    assert.match(await say('!hug dave', { id: 'y1', login: 'yfan', name: 'YFan', platform: 'youtube' }), /dave has been hugged 0 times/);
    assert.deepEqual(f.calls.helix, []);
    assert.deepEqual(rows(), { [`${PID}|kick:301`]: { '@count_hug': '1' } });
});

test('Helix lookups are capped per minute so random names cannot use up the app limit', async () => {
    let t = 0;
    const f = fakes({ helix: {} });
    const find = createTargetFinder({ resolveLogins: f.resolveLogins, now: () => t, limits: { ttlMs: 600_000, missTtlMs: 60_000, cacheMax: 3, helixPerMinute: 2 } });
    for (const l of ['a1', 'a2', 'a3', 'a4']) assert.equal(await find({ profileId: PID, platform: 'twitch', login: l }), null);
    assert.equal(f.calls.helix.length, 2);
    t = 61_000;
    await find({ profileId: PID, platform: 'twitch', login: 'a5' });
    assert.equal(f.calls.helix.length, 3, 'the budget refills after a minute');
});

test('tdb, db and sdb never share a value', async () => {
    const { render, rows } = setup();
    const ev = chat('!x @Bob');
    assert.equal(await render('{tdb:incr:hugs} {db:incr:hugs} {sdb:incr:hugs} {tdb:incr:hugs:5}', { ev, profileId: PID }), '1 1 1 6');
    assert.equal(await render('{tdb:get:hugs} {db:get:hugs} {sdb:get:hugs}', { ev: chat('!x'), profileId: PID }), ' 1 1', 'no name: the sender has no tdb hugs yet');
    assert.deepEqual(rows(), {
        [`${PID}|twitch:201`]: { '@hugs': '6' },
        [`${PID}|twitch:100`]: { hugs: '1' },
        [`${PID}|server`]: { hugs: '1' },
    });
});

test('tdb ops count towards MAX_DB_OPS', async () => {
    const { render, rows } = setup();
    const tpl = Array.from({ length: MAX_DB_OPS + 3 }, () => '{tdb:incr:n}').join(' ');
    const out = await render(tpl, { ev: chat('!x bob'), profileId: PID });
    assert.equal(out.split(' ').filter(Boolean).at(-1), String(MAX_DB_OPS));
    assert.equal(rows()[`${PID}|twitch:201`]['@n'], String(MAX_DB_OPS));
});

test('validation: tdb keys, help text, stream bot templates accept it', () => {
    assert.deepEqual(templateWarnings(HUG), []);
    assert.deepEqual(parse('{tdb:incr:Hugs}', { targetDb: true }), [{ t: 'db', scope: 'target', op: 'incr', key: 'hugs', by: 1 }]);
    assert.match(templateWarnings(`{tdb:get:${'k'.repeat(64)}}`).join(), /must be 1–63 characters/);
    assert.deepEqual(templateWarnings(`{tdb:get:${'k'.repeat(63)}}`), []);
    assert.deepEqual(templateWarnings('{{tdb:incr:hugs}}'), []);
    const help = STREAM_VARS.find((v) => v.token === '{tdb:incr:hugs}');
    assert.match(help.description, /^A counter for the person named after the command \(or whoever used it\), such as \{tdb:incr:hugs\}/);
    assert.ok(STREAM_VARS.some((v) => v.token === '{touser}'));
});

test('Discord custom commands: {tdb:} warns and renders nothing', async () => {
    assert.deepEqual(validateTemplate('{sender} hugged {tdb:incr:hugs}').warnings, [TARGET_ONLY_TEXT]);
    assert.match(TARGET_ONLY_TEXT, /only in stream bot automations/);
    const store = createMemoryStore();
    const r = await renderTemplate('[{tdb:incr:hugs}]', { values: { sender: 'x' }, args: ['@bob'] }, null, { store, guildId: 'g', userId: 'u' });
    assert.equal(r.text, '[]');
    assert.deepEqual(r.storage, []);
    assert.equal(store.owners.size, 0);
});

// ── /privacy ────────────────────────────────────────────────────────────────

/** A pool fake holding stream_bot_variables rows; answers the queries store.js makes for values and viewer privacy. */
function fakePool() {
    const rows = [];
    const query = async (sql, p = []) => {
        if (/FROM `stream_bot_events`/.test(sql)) return [/^DELETE/.test(sql) ? { affectedRows: 0 } : []];
        if (!/`stream_bot_variables`/.test(sql)) throw new Error(`unexpected SQL ${sql}`);
        if (/^SELECT value_text .* AND key_name = \?/.test(sql)) return [[rows.find((r) => r.profile_id === p[0] && r.owner === p[1] && r.key_name === p[2])].filter(Boolean).map(({ value_text }) => ({ value_text }))];
        if (/^SELECT COUNT\(\*\) AS n FROM/.test(sql)) return [[{ n: rows.filter((r) => r.profile_id === p[0] && r.owner === p[1]).length }]];
        if (/^INSERT INTO/.test(sql)) {
            const [profile_id, owner, key_name, value_text] = p;
            const cur = rows.find((r) => r.profile_id === profile_id && r.owner === owner && r.key_name === key_name);
            if (cur) cur.value_text = value_text; else rows.push({ profile_id, owner, key_name, value_text, updated_at: new Date(0) });
            return [{ affectedRows: 1 }];
        }
        if (/^SELECT profile_id, key_name, value_text, updated_at FROM .* WHERE owner = \?/.test(sql)) return [rows.filter((r) => r.owner === p[0]).map(({ owner, ...r }) => r)];
        if (/^DELETE FROM .* WHERE owner = \?$/.test(sql)) {
            const before = rows.length;
            for (let i = rows.length - 1; i >= 0; i--) if (rows[i].owner === p[0]) rows.splice(i, 1);
            return [{ affectedRows: before - rows.length }];
        }
        throw new Error(`unexpected SQL ${sql}`);
    };
    const conn = { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
    return { rows, query, getConnection: async () => conn };
}

test('/privacy export and delete of a viewer include the {tdb:} values others gave them', async () => {
    const pool = fakePool();
    const store = createStore({ db: pool, prefix: 'stream_bot_' });
    const f = fakes();
    const render = createRenderer({ variableStore: store.variableStore, findTarget: createTargetFinder({ viewerByLogin: f.viewerByLogin }) });
    await render(HUG, { ev: chat('!hug @bob'), profileId: PID });
    await render(HUG, { ev: chat('!hug @bob', { id: '150', login: 'other', name: 'Other' }), profileId: PID });
    await render('{db:incr:cookies}', { ev: chat('!c', { id: '201', login: 'bob', name: 'Bob' }), profileId: PID });
    await render(HUG, { ev: chat('!hug carol'), profileId: PID });

    const bob = [{ platform: 'twitch', id: '201' }];
    const exp = await store.exportViewer(bob);
    assert.deepEqual(exp.variables.map((r) => [r.profile_id, r.key_name, r.value_text]).sort(), [[PID, '@count_hug', '2'], [PID, 'cookies', '1']]);
    const counts = await store.deleteViewer(bob);
    assert.equal(counts.stream_bot_variables, 2);
    assert.deepEqual(pool.rows.map((r) => [r.owner, r.key_name, r.value_text]), [['twitch:202', '@count_hug', '1']], 'carol\'s counter stays');
});

// ── Import ──────────────────────────────────────────────────────────────────

test("importer: Member72's StreamElements hug command becomes a counter for the person named", () => {
    const t = translateStreamElements(Member73_SE, { countKey: 'count_hug' });
    assert.equal(t.text, HUG);
    assert.deepEqual(t.unsupported, []);
    assert.ok(t.changes.some((c) => /became a counter for the person named \(\{tdb:incr:count_hug\}\)/.test(c)), t.changes.join(' | '));

    const { entry, counters } = commandEntry({ sourceId: 'se-1', name: 'hug', reply: Member73_SE, translate: translateStreamElements });
    assert.equal(entry.actions[0].text, HUG);
    assert.deepEqual(counters, [], 'no channel use counter for a per-person count');
    assert.deepEqual(templateWarnings(entry.actions[0].text), []);

    const nb = translateNightbot('$(user) hugs $(touser): $(count $(touser))', { countKey: 'count_hug' });
    assert.equal(nb.text, '{user.name} hugs {touser}: {tdb:incr:count_hug}');
    assert.deepEqual(translateStreamElements('${count ${touser}}').unsupported, ['${count}'], 'without a command name there is no key');
});
