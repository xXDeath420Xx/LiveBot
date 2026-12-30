import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanOptions, parseOptions, isExpired, whenAllows, createCrowdGate, styleText, describeOptions } from '../services/certifried-bot/command-options.js';
import { parseChatEdit, parseFlags, chatEditAllowed, runChatEdit, addCustomCommand, editCustomCommand, deleteCustomCommand, setCustomCommandEnabled, sweepExpired } from '../services/certifried-bot/command-edit.js';
import { setActivityLog } from '../core/stream-bot/activity/log.js';

/*
 * Wave H, gaps #44 and #45: chat-side command editing (permissions, parsing, the one store) and the command options matrix.
 * An in-memory tokes_custom_commands; the activity log is a recorder. No chat is sent.
 */
const NOW = Date.parse('2026-11-23T12:00:00Z');
const logged = [];
setActivityLog({ record: async (e) => { logged.push(e); return true; } });

function fakeDb({ builtins = ['uptime', 'so'] } = {}) {
    const rows = []; let id = 0;
    const query = async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ');
        if (/FROM tokes_global_command_config WHERE command_key = \?/.test(s)) return [[builtins.includes(p[0]) ? { command_key: p[0] } : undefined].filter(Boolean)];
        if (/COUNT\(\*\) AS n FROM tokes_custom_commands/.test(s)) return [[{ n: rows.filter((r) => r.channel_id === p[0]).length }]];
        if (/^SELECT id, command_name, .* WHERE channel_id = \? AND command_name = \?/.test(s)) return [rows.filter((r) => r.channel_id === p[0] && r.command_name === p[1])];
        if (/^SELECT id, command_name, .* WHERE channel_id = \? ORDER BY/.test(s)) return [rows.filter((r) => r.channel_id === p[0])];
        if (/^INSERT INTO tokes_custom_commands/.test(s)) {
            id += 1; rows.push({ id, channel_id: p[0], command_name: p[1], response: p[2], cooldown: p[3], mod_only: p[4], is_enabled: p[5], created_by: p[6], cmd_options: p[7], broadcaster_only: p[8], use_count: 0 });
            return [{ insertId: id }];
        }
        if (/^UPDATE tokes_custom_commands SET is_enabled = \? WHERE id = \?/.test(s)) { const r = rows.find((x) => x.id === p[1]); r.is_enabled = p[0]; return [{ affectedRows: 1 }]; }
        if (/^UPDATE tokes_custom_commands SET is_enabled = 0, cmd_options = \?/.test(s)) { const r = rows.find((x) => x.id === p[1]); r.is_enabled = 0; r.cmd_options = p[0]; return [{ affectedRows: 1 }]; }
        if (/^UPDATE tokes_custom_commands SET/.test(s)) {
            const cols = [...s.matchAll(/(\w+) = \?/g)].map((m) => m[1]).filter((c) => c !== 'id');
            const r = rows.find((x) => x.id === p[p.length - 1]);
            cols.forEach((c, i) => { r[c] = p[i]; });
            return [{ affectedRows: 1 }];
        }
        if (/^DELETE FROM tokes_custom_commands/.test(s)) { rows.splice(rows.findIndex((x) => x.id === p[0]), 1); return [{ affectedRows: 1 }]; }
        if (/cmd_options LIKE '%expiresAt%'/.test(s)) return [rows.filter((r) => String(r.cmd_options || '').includes('expiresAt'))];
        if (/JOIN stream_bot_channels/.test(s)) return [[{ profile_id: 7 }]];
        throw new Error(`unexpected SQL: ${s}`);
    };
    return { query, rows };
}

test('options: defaults store nothing; each field is checked; a saved value is read back', () => {
    assert.deepEqual(cleanOptions({}), { ok: true, errors: [], value: null });
    const v = cleanOptions({ reply: 'reply', when: 'live', expiresAt: '2026-12-31', onExpiry: 'delete', crowd: { count: 5, seconds: 60 } }, { now: NOW });
    assert.equal(v.ok, true);
    assert.deepEqual(parseOptions(JSON.stringify(v.value)), { reply: 'reply', when: 'live', expiresAt: '2026-12-31T00:00:00.000Z', onExpiry: 'delete', crowd: { count: 5, seconds: 60 } });
    for (const bad of [{ reply: 'shout' }, { when: 'sometimes' }, { expiresAt: 'yesterday' }, { expiresAt: '2020-01-01' }, { onExpiry: 'explode' }, { crowd: { count: 1 } }, { crowd: { count: 5, seconds: 2 } }]) {
        assert.equal(cleanOptions(bad, { now: NOW }).ok, false, JSON.stringify(bad));
    }
    assert.deepEqual(parseOptions('not json'), { reply: 'plain', when: 'any', expiresAt: null, onExpiry: 'off', crowd: { count: 0, seconds: 60 } });
    assert.match(describeOptions(v.value), /answers as a reply, only while live, deleted after 2026-12-31, fires after 5 viewers/);
});

test('the option matrix: end date, live/offline, crowd, reply style text', () => {
    assert.equal(isExpired({ expiresAt: '2026-11-23T11:00:00Z' }, NOW), true);
    assert.equal(isExpired({ expiresAt: '2026-11-24T11:00:00Z' }, NOW), false);
    assert.equal(isExpired(null, NOW), false);
    const cases = [['any', true, true], ['any', false, true], ['live', true, true], ['live', false, false], ['offline', true, false], ['offline', false, true], ['live', null, true], ['offline', null, true]];
    for (const [when, live, want] of cases) assert.equal(whenAllows({ when }, live), want, `${when}/${live}`);
    let t = 0;
    const g = createCrowdGate({ now: () => t });
    const crowd = { count: 3, seconds: 10 };
    assert.equal(g.hit('k', 'a', crowd), false);
    assert.equal(g.hit('k', 'a', crowd), false, 'the same viewer twice counts once');
    assert.equal(g.hit('k', 'b', crowd), false);
    t = 11_000;
    assert.equal(g.hit('k', 'c', crowd), false, 'a and b fell out of the window');
    assert.equal(g.hit('k', 'd', crowd), false);
    assert.equal(g.hit('k', 'e', crowd), true, 'three different viewers in time: it answers');
    assert.equal(g.waiting('k'), 0, 'and counts again from zero');
    assert.equal(g.hit('x', 'a', { count: 0 }), true);
    assert.equal(styleText('mention', 'hello', 'ann'), '@ann hello');
    assert.equal(styleText('mention', 'hi @Ann there', 'ann'), 'hi @Ann there');
    assert.equal(styleText('plain', 'hello', 'ann'), 'hello');
});

test('chat edits parse: words, flags, mistakes', () => {
    assert.deepEqual(parseChatEdit('addcmd', ['!hug', 'cd=10', 'role=mods', 'reply=mention', 'when=live', 'crowd=4/30', '{{username}}', 'hugs', 'everyone']),
        { op: 'add', name: 'hug', response: '{{username}} hugs everyone', cooldown: 10, modOnly: true, options: { reply: 'mention', when: 'live', crowd: { count: 4, seconds: 30 } } });
    assert.deepEqual(parseChatEdit('editcmd', ['hug', 'cd=0']), { op: 'edit', name: 'hug', cooldown: 0 });
    assert.deepEqual(parseChatEdit('delcmd', ['!hug']), { op: 'delete', name: 'hug' });
    assert.deepEqual(parseChatEdit('cmd', ['off', '!hug']), { op: 'off', name: 'hug' });
    assert.deepEqual(parseChatEdit('cmd', ['!hug', 'on']), { op: 'on', name: 'hug' });
    assert.match(parseChatEdit('addcmd', ['!hug']).error, /Add the reply/);
    assert.match(parseChatEdit('addcmd', ['!hug', 'cd=lots', 'x']).error, /cd= takes seconds/);
    assert.match(parseChatEdit('editcmd', ['!hug']).error, /Say what to change/);
    assert.match(parseChatEdit('cmd', ['maybe', '!hug']).error, /!cmd on/);
    assert.equal(parseChatEdit('lurk', []), null);
    const f = parseFlags(['expires=7d', 'text']);
    assert.ok(Date.parse(f.flags.options.expiresAt) > Date.now());
    assert.equal(parseFlags(['expires=off']).flags.options.expiresAt, null);
});

test('who may edit from chat: off by default, then moderators (or only the broadcaster)', () => {
    const viewer = { isBroadcaster: false, isMod: false }; const mod = { isBroadcaster: false, isMod: true }; const owner = { isBroadcaster: true, isMod: false };
    for (const who of [viewer, mod, owner]) assert.equal(chatEditAllowed({}, who).allowed, false);
    assert.deepEqual([viewer, mod, owner].map((w) => chatEditAllowed({ chat_cmd_edit: 'mods' }, w).allowed), [false, true, true]);
    assert.deepEqual([viewer, mod, owner].map((w) => chatEditAllowed({ chat_cmd_edit: 'broadcaster' }, w).allowed), [false, false, true]);
    assert.equal(chatEditAllowed({ chat_cmd_edit: 'everyone' }, mod).allowed, false, 'an unknown mode is off');
});

test('chat edits go through the one store, are refused silently to viewers, and are logged with the moderator', async () => {
    const db = fakeDb();
    logged.length = 0;
    const ctx = (extra) => ({ db, channelRowId: 4, features: { chat_cmd_edit: 'mods' }, platform: 'twitch', userId: '77', username: 'modjo', isBroadcaster: false, isMod: true, profileId: 7, ...extra });
    assert.equal(await runChatEdit('addcmd', ['!hug', 'hi'], ctx({ isMod: false, username: 'viewer' })), null, 'a viewer gets no answer at all');
    assert.equal(await runChatEdit('addcmd', ['!hug', 'hi'], ctx({ features: {} })), null, 'off: silent');
    assert.equal(db.rows.length, 0);
    assert.equal(await runChatEdit('addcmd', ['!hug', 'cd=10', 'reply=mention', 'hugs', '{{args}}'], ctx()), '@modjo !hug added.');
    assert.deepEqual([db.rows[0].command_name, db.rows[0].response, db.rows[0].cooldown, JSON.parse(db.rows[0].cmd_options).reply], ['hug', 'hugs {{args}}', 10, 'mention']);
    assert.match(await runChatEdit('addcmd', ['!hug', 'again'], ctx()), /already exists/);
    assert.match(await runChatEdit('addcmd', ['!uptime', 'x'], ctx()), /built-in/);
    assert.match(await runChatEdit('addcmd', ['!addcmd', 'x'], ctx()), /kept for CertiFried/);
    assert.match(await runChatEdit('editcmd', ['!hug', 'when=offline'], ctx()), /!hug changed \(answers with an @mention, only while offline\)/);
    assert.equal(JSON.parse(db.rows[0].cmd_options).reply, 'mention', 'an edit keeps the options it does not name');
    assert.equal(await runChatEdit('cmd', ['off', '!hug'], ctx()), '@modjo !hug switched off.');
    assert.equal(db.rows[0].is_enabled, 0);
    assert.equal(await runChatEdit('delcmd', ['!hug'], ctx()), '@modjo !hug deleted.');
    assert.equal(db.rows.length, 0);
    assert.deepEqual(logged.map((e) => [e.area, e.action, e.target, e.actor.kind, e.actor.name, e.profileId]), [
        ['commands', 'add', '!hug', 'chat', 'modjo', 7], ['commands', 'edit', '!hug', 'chat', 'modjo', 7], ['commands', 'off', '!hug', 'chat', 'modjo', 7], ['commands', 'delete', '!hug', 'chat', 'modjo', 7]]);
    assert.equal(logged[0].actor.id, 'twitch:77');
});

test('role=me makes a command the streamer\'s own; from chat a moderator cannot open it up, change it or remove it', async () => {
    const db = fakeDb();
    const as = (who) => ({ db, channelRowId: 4, features: { chat_cmd_edit: 'mods' }, platform: 'twitch', userId: '1', username: 'x', isBroadcaster: who === 'streamer', isMod: who === 'mod', profileId: 7 });
    const limits = () => [db.rows[0].mod_only, db.rows[0].broadcaster_only];
    await runChatEdit('addcmd', ['!panic', 'role=me', 'scene', 'off'], as('streamer'));
    assert.deepEqual(limits(), [0, 1]);
    for (const [word, args] of [['editcmd', ['!panic', 'role=everyone']], ['editcmd', ['!panic', 'something', 'else']], ['cmd', ['off', '!panic']], ['delcmd', ['!panic']]]) {
        assert.match(await runChatEdit(word, args, as('mod')), /only for the streamer/, word);
    }
    assert.deepEqual([db.rows.length, db.rows[0].is_enabled, db.rows[0].response, ...limits()], [1, 1, 'scene off', 0, 1]);
    await runChatEdit('editcmd', ['!panic', 'role=mods'], as('streamer'));
    assert.deepEqual(limits(), [1, 0], 'the streamer can hand it to the moderators');
    assert.match(await runChatEdit('editcmd', ['!panic', 'role=everyone'], as('mod')), /changed/, 'and from then on it is an ordinary command');
    assert.deepEqual(limits(), [0, 0]);
});

test('the store: validation, names, options, the end-date sweep', async () => {
    const db = fakeDb();
    assert.equal((await addCustomCommand(db, 4, { name: 'bad name!', response: 'x' })).ok, false);
    assert.equal((await addCustomCommand(db, 4, { name: 'ok', response: '' })).ok, false);
    assert.match((await addCustomCommand(db, 4, { name: 'ok', response: 'x', options: { reply: 'shout' } })).error, /Pick how the command answers/);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    assert.equal((await addCustomCommand(db, 4, { name: '!Promo', response: 'Use code X', options: { expiresAt: tomorrow, onExpiry: 'delete' } })).ok, true);
    assert.equal((await addCustomCommand(db, 4, { name: 'sale', response: 'Sale on', options: { expiresAt: tomorrow } })).ok, true);
    assert.equal(db.rows[0].command_name, 'promo');
    assert.equal((await editCustomCommand(db, 4, 'nope', { response: 'x' })).ok, false);
    assert.equal((await setCustomCommandEnabled(db, 4, 'sale', true)).ok, true);
    const r = await sweepExpired(db, Date.now() + 3 * 86_400_000);
    assert.deepEqual(r, { off: 1, deleted: 1 });
    assert.deepEqual(db.rows.map((x) => [x.command_name, x.is_enabled, JSON.parse(x.cmd_options || 'null')?.expiresAt ?? null]), [['sale', 0, null]]);
    assert.equal((await deleteCustomCommand(db, 4, 'sale')).ok, true);
});
