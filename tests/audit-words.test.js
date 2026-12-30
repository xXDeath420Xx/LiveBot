import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { describeLog, peopleIn, kindLabel, SELF_KINDS } from '../core/audit-words.js';
import { openPage } from './fixtures/page-script.js';

/*
 * The Action log showed From {"name":"pick-roles","topic":... and the member twice. A row reads like a sentence now: who, what,
 * where or whom, details, when. The page, Show and the CSV all say the same, and "Done by" finds what somebody did.
 */

const G = '100000000000000001', ANA = '400000000000000001', BEN = '400000000000000002', ME = '400000000000000099', CHAT = '300000000000000001', RED = '500000000000000001';
const NAMES = { [ANA]: 'Ana', [BEN]: 'Ben', [ME]: 'Helper' };
/** A row in words, with the names the page would have, as one sentence. */
function read(row, { thing = null, channel = null } = {}) {
    const p = peopleIn(row);
    const w = describeLog(row, { who: NAMES[p.who], whom: NAMES[p.whom], for: NAMES[p.forId], inviter: NAMES[p.inviter], thing, channel });
    return [w.who ?? '?', w.whoNote, w.what, w.whom, w.where && `in ${w.where}`, w.details.join('; '), w.reason && `(${w.reason})`].filter(Boolean).join(' | ');
}
const meta = (m) => JSON.stringify(m);

test('rows read like sentences', () => {
    const changes = (...list) => ({ metadata: meta({ changes: list }) });
    assert.equal(read({ event_type: 'CHANNEL_UPDATE', target_id: CHAT, moderator_id: ANA, ...changes('**Name:** chat → general') }, { thing: '#general' }), 'Ana | renamed a channel | #general | Name: chat → general');
    assert.equal(read({ event_type: 'CHANNEL_UPDATE', target_id: CHAT, moderator_id: ANA, ...changes('**Permissions:** @Red may send messages now', '**Slowmode:** off → 5s') }, { thing: '#general' }),
        'Ana | changed a channel | #general | Permissions: @Red may send messages now; Slowmode: off → 5s');
    assert.equal(read({ event_type: 'MEMBER_ROLES_ADDED', user_id: BEN, target_id: BEN, moderator_id: ANA, new_value: 'Red, Blue' }), 'Ana | gave a role | Ben | Red, Blue');
    assert.equal(read({ event_type: 'MEMBER_TIMEOUT', target_id: BEN, moderator_id: ANA, reason: 'Spam', new_value: meta({ timeoutUntil: 1767096000000 }) }), 'Ana | timed out a member | Ben | Until <t:1767096000:f> | (Spam)');
    assert.equal(read({ event_type: 'VOICE_MOVE', user_id: BEN, target_id: BEN, moderator_id: ANA, channel_id: CHAT, old_value: 'Lounge', new_value: 'Stage' }, { channel: '#Stage' }), 'Ana | moved a member to another voice channel | Ben | in #Stage | Lounge → Stage');
    assert.equal(read({ event_type: 'INVITE_DELETE', target_id: 'abc12', moderator_id: ANA, channel_id: CHAT, old_value: 'abc12', metadata: meta({ uses: 3 }) }, { channel: '#general' }), 'Ana | deleted an invite | in #general | Invite abc12; Used 3 times');
    assert.equal(read({ event_type: 'CHANNEL_PINS_UPDATE', target_id: CHAT, channel_id: CHAT, moderator_id: ANA, metadata: meta({ did: 'pinned', messageId: '600000000000000001' }) }, { thing: '#general', channel: '#general' }), 'Ana | pinned a message | #general');
    assert.equal(read({ event_type: 'MESSAGE_BULK_DELETE', target_id: CHAT, new_value: meta({ messageCount: 12, deletedBy: ANA }) }, { thing: '#general' }), 'Ana | deleted many messages at once | in #general | 12 messages', 'who did it was among the values before');
});

test('what a member does themselves names them once', () => {
    const own = (event_type, extra = {}) => read({ event_type, user_id: BEN, target_id: BEN, ...extra }, { channel: extra.channel_id ? '#Lounge' : null });
    assert.equal(own('VOICE_JOIN', { channel_id: CHAT, new_value: 'Lounge' }), 'Ben | joined a voice channel | in #Lounge');
    assert.equal(own('GUILD_MEMBER_LEAVE'), 'Ben | left the server');
    assert.equal(own('GUILD_MEMBER_JOIN', { moderator_id: ANA, metadata: meta({ inviteCode: 'abc12' }) }), 'Ben | joined the server | Invited by Ana; Invite abc12', 'who invited them did not do it');
    assert.equal(read({ event_type: 'COMMAND_USAGE', user_id: BEN, channel_id: CHAT, action: '/qotd post', metadata: meta({ options: [{ name: 'channel', says: '#off-topic' }, { name: 'message', hidden: true }] }) }, { channel: '#general' }),
        'Ben | used /qotd post | in #general | channel: #off-topic; message: not shown here');
    assert.equal(read({ event_type: 'COMMAND_USAGE', user_id: BEN, action: '/qotd', metadata: meta({ options: [{ name: 'post' }] }) }), 'Ben | used /qotd post', 'also from before the whole name was kept');
    assert.equal(read({ event_type: 'COMMAND_USAGE', user_id: ANA, target_id: BEN, action: '[user menu] User Info', metadata: meta({ contextMenu: 'user' }) }), 'Ana | used the menu "User Info" | Ben');
});

test('a bot of ours says for whom; a member who changed their own nickname is who and whom', () => {
    assert.equal(read({ event_type: 'MEMBER_TIMEOUT', target_id: BEN, moderator_id: ME, for_user_id: ANA, metadata: meta({ by: { bot: true, ours: true, how: '/mod timeout' } }) }), 'Helper | for Ana, /mod timeout | timed out a member | Ben');
    assert.equal(read({ event_type: 'MEMBER_ROLES_ADDED', user_id: BEN, target_id: BEN, moderator_id: ME, new_value: 'Red', metadata: meta({ by: { bot: true, ours: true, how: 'level reward' } }) }), 'Helper | level reward | gave a role | Ben | Red');
    assert.equal(read({ event_type: 'MEMBER_NICKNAME_UPDATE', user_id: BEN, target_id: BEN, moderator_id: BEN, old_value: 'None', new_value: 'Benny' }), 'Ben | changed a nickname | Ben | None → Benny');
    assert.equal(read({ event_type: 'MEMBER_TIMEOUT', target_id: BEN, reason: 'Rule: Bad words', metadata: meta({ by: { name: 'Discord AutoMod' } }) }), 'Discord AutoMod | timed out a member | Ben | (Rule: Bad words)');
});

test('a role somebody picked is not said to be "for" them again', () => {
    assert.equal(read({ event_type: 'MEMBER_ROLES_ADDED', user_id: BEN, target_id: BEN, moderator_id: ME, for_user_id: BEN, new_value: 'Red', metadata: meta({ by: { bot: true, ours: true, how: 'reaction roles' } }) }), 'Helper | reaction roles | gave a role | Ben | Red');
});

test('rows from before the log knew: nobody is named, and the raw words are read as well as they can be', () => {
    assert.equal(read({ event_type: 'MEMBER_ROLES_ADDED', user_id: BEN, target_id: BEN, new_value: 'Red' }), '? | role added | Ben | Red', 'the member is not named as who did it');
    const old = (type, ...changes) => read({ event_type: type, target_id: CHAT, metadata: meta({ changes }) }, { thing: 'X' });
    assert.equal(old('CHANNEL_UPDATE', '**Permissions Added:** role override'), '? | channel changed | X | Permissions: a role got its own rules in this channel');
    assert.equal(old('GUILD_UPDATE', 'verification: 0 → 1', 'content filter changed'), '? | server settings changed | Verification level: none → low; Content filter changed');
    assert.equal(old('THREAD_UPDATE', 'archived: false → true'), '? | thread changed | X | Archived: no → yes');
    assert.equal(old('ROLE_UPDATE', 'color: #000000 → #ff0000', 'permissions changed'), '? | role changed | X | Color: #000000 → #ff0000; Permissions: changed');
    assert.equal(read({ event_type: 'CHANNEL_DELETE', target_id: CHAT, old_value: 'old-chat', metadata: meta({ typeName: 'Text Channel' }) }), '? | channel deleted | #old-chat | Text Channel', 'a channel that is gone keeps its name');
    assert.equal(read({ event_type: 'ROLE_DELETE', target_id: RED, old_value: 'Old role' }), '? | role deleted | @Old role');
});

test('a kind or a value nobody has thought of is still readable, and nothing breaks on a broken row', () => {
    assert.equal(read({ event_type: 'SOME_NEW_THING', action: 'Did_a thing', moderator_id: ANA, old_value: meta({ slow_mode: 0, name: 'a' }), new_value: meta({ slow_mode: 5, name: 'a' }) }), 'Ana | did a thing | Slow mode: 0 → 5');
    assert.equal(kindLabel('SOME_NEW_THING'), 'Some new thing');
    assert.equal(kindLabel('MEMBER_ROLES_ADDED'), 'Role added');
    for (const row of [{}, { event_type: null }, { event_type: 'CHANNEL_UPDATE', metadata: '{broken', old_value: null }, { event_type: 'COMMAND_USAGE', metadata: 'null' }]) assert.ok(describeLog(row).what !== undefined);
});

test('every kind of row the code writes has words of its own', () => {
    const kinds = new Map();
    const read1 = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { if (!['node_modules', 'public'].includes(e.name)) read1(p); continue; }
            if (!/\.(c|m)?js$/.test(e.name)) continue;
            for (const [, one, more] of fs.readFileSync(p, 'utf8').matchAll(/saveAuditLog\(\s*[^,]+,\s*(?:'([A-Z_]+)'|([^,]+)),/g)) {
                for (const kind of one ? [one] : (more.match(/'[A-Z][A-Z_]{3,}'/g) || []).map((k) => k.slice(1, -1))) kinds.set(kind, e.name);
            }
        }
    };
    for (const top of ['core', 'events', 'commands', 'dashboard', 'handlers', 'interactions', 'jobs']) read1(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', top));
    assert.ok(kinds.size > 50, `${kinds.size} kinds`);
    assert.deepEqual([...kinds].filter(([kind]) => kindLabel(kind).toLowerCase() === kind.replace(/_/g, ' ').toLowerCase()), [], 'write them into KINDS in core/audit-words.js');
});

test('no row shows JSON, asterisks or "undefined", whatever its kind', () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core/audit-words.js'), 'utf8');
    const kinds = [...source.matchAll(/^ {4}([A-Z_]+): \['/gm)].map((m) => m[1]);
    assert.ok(kinds.length > 60);
    for (const event_type of kinds) {
        for (const extra of [{}, { moderator_id: ANA }, { user_id: BEN, target_id: BEN, moderator_id: ANA, old_value: 'a', new_value: 'b' }, { old_value: meta({ name: 'a' }), new_value: meta({ name: 'b' }), metadata: meta({ changes: ['**Name:** a → b'] }) }]) {
            const said = read({ event_type, action: 'x', ...extra });
            assert.ok(!/undefined|null|\*\*|[{}[\]]|NaN/.test(said), `${event_type}: ${said}`);
        }
    }
});

// ── the route ─────────────────────────────────────────────────────────────────────────

test('"Done by" finds what somebody did, "Member" also what was done to them', async (t) => {
    const asked = [];
    let column = true;
    const real = pool.execute;
    pool.execute = async (sql, params = []) => {
        asked.push([sql.replace(/\s+/g, ' '), params]);
        if (/SELECT for_user_id/.test(sql)) { if (!column) throw new Error('Unknown column'); return [[]]; }
        if (/COUNT\(\*\)/.test(sql)) return [[{ total: 1 }]];
        if (/DISTINCT event_type/.test(sql)) return [[{ event_type: 'CHANNEL_UPDATE' }]];
        return [[{ id: 1, event_type: 'CHANNEL_UPDATE', target_id: CHAT, channel_id: CHAT, moderator_id: ANA, metadata: meta({ changes: ['**Name:** chat → general'] }), timestamp: '2026-12-30T10:00:00Z' }]];
    };
    const people = { [ANA]: { id: ANA, username: 'ana', displayAvatarURL: () => null } };
    const guild = { id: G, name: 'Test', channels: { cache: new Map([[CHAT, { id: CHAT, name: 'general' }]]) }, roles: { cache: new Map() }, emojis: { cache: new Map() }, members: { cache: new Map(), fetch: async () => {} } };
    guild.client = { guilds: { cache: new Map([[G, guild]]) }, users: { cache: new Map(Object.entries(people)), fetch: async () => null } };
    const before = global.botManager;
    global.botManager = { getClientForGuild: () => guild.client };
    const { default: router } = await import('../dashboard/routes/features/statistics.js');
    const app = express().use(router);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    t.after(() => { server.close(); server.closeAllConnections?.(); pool.execute = real; global.botManager = before; });
    await new Promise((r) => server.once('listening', r));
    const get = async (q) => { asked.length = 0; return (await fetch(`http://127.0.0.1:${server.address().port}/manage/${G}/audit-logs?${q}`)).json(); };

    const data = await get(`by=${ANA}`);
    assert.deepEqual([data.logs[0].words.who, data.logs[0].words.what, data.logs[0].words.whom], ['ana', 'renamed a channel', '#general']);
    assert.equal(data.logs[0].people.who.id, ANA);
    assert.deepEqual(data.typeNames, { CHANNEL_UPDATE: 'Channel changed' });
    const [sql, params] = asked.find(([q]) => /^SELECT \*/.test(q));
    assert.match(sql, /moderator_id = \? AND event_type <> 'GUILD_MEMBER_JOIN'/, 'who invited somebody did not do the joining');
    assert.match(sql, /OR for_user_id = \?/);
    assert.equal((sql.match(/\?/g) || []).length, params.length, 'every place has its value');
    assert.ok(!/target_id = \?/.test(sql), 'what was done to them is not looked for');
    assert.ok(SELF_KINDS.includes('VOICE_JOIN') && SELF_KINDS.includes('COMMAND_USAGE') && !SELF_KINDS.includes('MEMBER_ROLES_ADDED'));
    await get(`user=${ANA}`);
    const [both, values] = asked.find(([q]) => /^SELECT \*/.test(q));
    assert.match(both, /user_id = \? OR target_id = \? OR moderator_id = \? OR for_user_id = \?/);
    assert.equal((both.match(/\?/g) || []).length, values.length);
});

// ── the page ──────────────────────────────────────────────────────────────────────────

const LOGS = [
    { id: 1, event_type: 'CHANNEL_UPDATE', target_id: CHAT, channel_id: CHAT, moderator_id: ME, for_user_id: ANA, timestamp: '2026-12-30T10:00:00Z',
        people: { who: { id: ME, username: 'helper', displayName: 'Helper', bot: true }, whom: null, for: { id: ANA } },
        words: { who: 'Helper', whoNote: 'for Ana, dashboard', what: 'changed a channel', whom: '#general', where: null, details: ['Permissions: @Red may send messages now', 'Topic: a → b', 'Slowmode: off → 5s', 'NSFW: No → Yes'], reason: 'Clean up', messageId: null } },
    { id: 2, event_type: 'MEMBER_TIMEOUT', target_id: BEN, channel_id: null, timestamp: '2026-12-30T09:00:00Z', people: { who: null, whom: { id: BEN, username: 'ben', displayName: 'Ben' }, for: null },
        words: { who: null, whoNote: null, what: 'member timed out', whom: 'Ben', where: null, details: ['Until <t:1767096000:f>', '=1+1'], reason: '=HYPERLINK("https://example.com")', messageId: null } },
    { id: 3, event_type: 'REACTION_REMOVE_ALL', target_id: '600000000000000001', channel_id: CHAT, timestamp: '2026-12-30T08:00:00Z', people: {},
        words: { who: null, whoNote: null, what: 'reactions of a message cleared', whom: null, where: '#general', details: [], reason: null, messageId: '600000000000000001' } },
];
const open = (routes = {}, options = {}) => openPage({
    view: 'partials/manage/action-log', locals: { guild: { id: G, name: 'Test' } }, scripts: ['cf-user.js'], inline: true, ...options,
    routes: { [`GET /manage/${G}/audit-logs`]: { logs: LOGS, total: 3, page: 1, totalPages: 1, eventTypes: ['CHANNEL_UPDATE', 'MEMBER_TIMEOUT'], typeNames: { CHANNEL_UPDATE: 'Channel changed', MEMBER_TIMEOUT: 'Member timed out' } }, ...routes },
});
const flat = (n) => n.textContent.replace(/\s+/g, ' ').trim();

test('the page: who, what, where or whom, details, when', async () => {
    const p = await open();
    assert.deepEqual(p.$$('thead th').map(flat), ['Who', 'What', 'Where or whom', 'Details', 'When']);
    const rows = p.$$('#al-body tr:not(.al-more)').map((tr) => [...tr.querySelectorAll('td')].map((td) => flat(td.querySelector('.al-cell'))));
    assert.match(rows[0][0], /^Helper.*bot.*for Ana, dashboard$/, 'a bot has a mark, and ours says for whom');
    assert.deepEqual(rows[0].slice(1, 3), ['changed a channel', '#general']);
    assert.ok(rows[0][3].startsWith('Permissions: @Red may send messages now'));
    assert.equal(rows[1][0], 'Not known');
    assert.match(rows[1][3], /^Until Dec \d+(?:, \d{4})? \d\d:\d\d [AP]M/, 'a time in the reader\'s own time');
    assert.equal(rows[2][2], '#general');
    assert.ok(!/undefined|\[object|\{"/.test(p.text('#al-body')));
    assert.ok(p.$$('#al-body td .al-cell').every((c) => c.parentNode.getAttribute('data-label')), 'every cell has its label on a phone');
    assert.deepEqual(p.$$('#al-type-filter option').map(flat), ['Everything', 'Channel changed', 'Member timed out']);
});

test('an answer that comes before the script that draws people waits for it', async () => {
    const p = await open({}, {
        scripts: [],
        prepare: (document) => {
            // The page is still coming in when the answer is there: its last scripts run a moment later.
            Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
            document.addEventListener = (type, fn) => setTimeout(() => {
                document.defaultView.CFUser = { cell: (bits) => Object.assign(document.createElement('b'), { textContent: `${bits.displayName}${bits.bot ? ', a bot' : ''}` }) };
                fn();
            }, 30);
        },
    });
    await new Promise((r) => setTimeout(r, 60));
    await p.settle();
    assert.deepEqual(p.$$('#al-body b').map(flat), ['Helper, a bot', 'Ben']);
});

test('Show has every line, the reason and the ids; a message can be opened', async () => {
    const p = await open();
    const [first, , third] = p.$$('.al-toggle');
    assert.equal(p.$$('.al-more')[0].hidden, true);
    await p.click(first);
    assert.equal(first.getAttribute('aria-expanded'), 'true');
    const full = flat(p.$$('.al-more')[0]);
    for (const part of ['NSFW: No → Yes', 'Clean up', 'Helper (for Ana, dashboard)', `Who: ${ME}`, `For: ${ANA}`, 'Event: CHANNEL_UPDATE']) assert.ok(full.includes(part), `${part} in ${full}`);
    await p.click(third);
    assert.equal(p.$$('.al-more')[2].querySelector('a').getAttribute('href'), `https://discord.com/channels/${G}/${CHAT}/600000000000000001`);
});

test('the filters: a name from the list, an ID or a mention; anything else is said to be wrong', async () => {
    const p = await open({ [`GET /api/guilds/${G}/role-manager/members/search`]: { members: [{ id: ANA, username: 'ana', displayName: 'Ana B' }] } });
    await p.type(p.$('#cfk-al-by'), 'ana');
    await new Promise((r) => setTimeout(r, 30));
    await p.settle();
    assert.deepEqual(p.$$('#cfk-al-by-list option').map((o) => o.getAttribute('value') ?? o.value), ['Ana B (@ana)']);
    await p.change(p.$('#cfk-al-by'), 'Ana B (@ana)');
    assert.match(p.fetched.at(-1).url, new RegExp(`&by=${ANA}$`));
    p.$('#cfk-al-by').value = '';
    p.$('#al-user-filter').value = `<@${BEN}>`;
    p.window.loadAuditLogs(1); await p.settle();   // the Filter button
    assert.match(p.fetched.at(-1).url, new RegExp(`&user=${BEN}$`));
    const asked = p.fetched.length;
    p.$('#al-user-filter').value = 'somebody';
    p.window.loadAuditLogs(1); await p.settle();   // the Filter button
    assert.equal(p.fetched.length, asked, 'nothing is loaded');
    assert.match(p.text('#al-user-filter-error'), /^Pick somebody from the list/);
    for (const input of p.$$('.al-filters input, .al-filters select')) assert.ok(p.$(`label[for="${input.id}"]`), `${input.id} has a label`);
});

test('the CSV says what the page says, and no cell of it can run as a formula', async () => {
    const p = await open();
    let file = null;
    const real = URL.createObjectURL;
    URL.createObjectURL = (blob) => { file = blob; return 'blob:x'; };
    try { await p.click(p.$('#cfk-al-csv')); } finally { URL.createObjectURL = real; }
    assert.equal(p.text('#cfk-al-csv-status'), '3 rows');
    const csv = await file.text();
    const lines = csv.trim().split('\r\n');
    assert.equal(lines[0], 'time_utc,who,for,what,where_or_whom,channel,details,reason,event_type,who_id,for_id,target_id,channel_id');
    assert.ok(lines[1].startsWith('2026-12-30T10:00:00.000Z,Helper,"for Ana, dashboard",changed a channel,#general,,Permissions: @Red may send messages now; Topic: a → b;'), lines[1]);
    assert.ok(lines[1].includes(`,Clean up,CHANNEL_UPDATE,${ME},${ANA},${CHAT},${CHAT}`));
    assert.match(lines[2], /^2026-12-30T09:00:00\.000Z,,,member timed out,Ben,,"?Until Dec \d+/);
    assert.ok(lines[2].includes(`,"'=HYPERLINK(""https://example.com"")",MEMBER_TIMEOUT,`), lines[2]);
    assert.ok(!csv.includes('{"') && !csv.includes('**'));
});
