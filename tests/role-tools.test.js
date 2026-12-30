/*
 * Role lookups (core/role-tools.js): /server role info and /server role members, both text commands under
 * /server (a lookup, core/command-registration.js). Checks reading what was typed, the member list pages
 * (escaping, no pings, Discord's limits, stateless Previous/Next ids), the member fetch fallback, the role
 * info embed, the command JSON, and the takeover catalog entries that point at these commands.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MAX_ROLES, DESCRIPTION_MAX, parseRoleQuery, inputNotes, toB36, fromB36, pageButtonId, parsePageButtonId,
    membersWithAny, memberListView, paginateLines, safeName, loadMembers, forgetMembers, compactMember,
    roleInfoView, buildRoleInfo, colourText, managedText, snowflakeTime,
} from '../core/role-tools.js';
import { resolveBotMeta, FEATURES, BOT_CATALOG } from '../core/takeover-bots.js';
import { buildDeployJson, commandChars, MAX_COMMAND_CHARS } from '../core/command-mounts.js';
import { registrationOf, isSlashPath } from '../core/command-registration.js';
import server from '../commands/info/server.js';

const GUILD = '100000000000020005';
const roles = [
    { id: GUILD, name: '@everyone', position: 0 },
    { id: '111111111111111111', name: 'Moderators', position: 5 },
    { id: '222222222222222222', name: 'Mod Helpers', position: 4 },
    { id: '333333333333333333', name: 'Lead Mods', position: 6 },
    { id: '444444444444444444', name: 'VIP', position: 3 },
];

test('typed roles: mentions, IDs and names (exact first, then a unique start), in order, no repeats', () => {
    const r = parseRoleQuery('<@&333333333333333333> moderators, 444444444444444444, @vip, Mod H, Mod, nope, 999999999999999999', roles);
    assert.deepEqual(r.roles.map(x => x.name), ['Lead Mods', 'Moderators', 'VIP', 'Mod Helpers']);
    assert.deepEqual(r.unknown, ['nope', '999999999999999999']);
    // "Mod" starts both Moderators and Mod Helpers, so it is not guessed: both are offered, highest first.
    assert.deepEqual(r.ambiguous.map(a => [a.input, a.matches.map(m => m.name)]), [['Mod', ['Moderators', 'Mod Helpers']]]);
    assert.deepEqual(parseRoleQuery('Lead Mods', roles).roles.map(x => x.id), ['333333333333333333'], 'names may have spaces');
    assert.deepEqual(parseRoleQuery('<@&555555555555555555>', roles), { roles: [], unknown: ['<@&555555555555555555>'], ambiguous: [] });
    assert.deepEqual(parseRoleQuery('', roles), { roles: [], unknown: [], ambiguous: [] });
    for (const name of ['everyone', '@everyone', 'Everyone']) {
        assert.deepEqual(parseRoleQuery(name, roles).roles.map(x => x.id), [GUILD], name);
    }
});

test('two roles with the same name never resolve to one of them', () => {
    const twins = [...roles,
        { id: '600000000000000001', name: 'Server Admin', position: 20 },
        { id: '600000000000000002', name: 'Server Admin', position: 9 }];
    for (const input of ['Server Admin', 'server admin', 'Server']) {
        const r = parseRoleQuery(input, twins);
        assert.deepEqual(r.roles, [], input);
        assert.deepEqual(r.ambiguous[0].matches.map(m => m.id), ['600000000000000001', '600000000000000002'], input);
    }
    // The id picks one, and still reports nothing else.
    assert.deepEqual(parseRoleQuery('600000000000000002', twins), { roles: [twins.at(-1)], unknown: [], ambiguous: [] });
    const notes = inputNotes(parseRoleQuery('Server Admin, Nope', twins));
    assert.match(notes, /Not found: `Nope`/);
    assert.match(notes, /`Server Admin` matches 2 roles\. Run it again with the ID/);
    assert.match(notes, /- `<@&600000000000000001>` · ID 600000000000000001 · position 20/);
    assert.match(notes, /- `<@&600000000000000002>` · ID 600000000000000002 · position 9/);
    assert.match(notes, /ID also works for a role whose name has a comma/);
    assert.ok(!/(^|[^`])<@&\d+>(?!`)/.test(notes), 'every mention is inside a code span');
    assert.equal(inputNotes({ unknown: [], ambiguous: [] }), '');
});

test('page buttons: base 36 state round-trips and fits Discord\'s 100-character custom id', () => {
    const big = '18446744073709551615';        // largest 64-bit snowflake
    assert.equal(fromB36(toB36(big)), big);
    assert.equal(fromB36(toB36('377796671113003008')), '377796671113003008');
    const ids = Array.from({ length: MAX_ROLES }, () => big);
    const id = pageButtonId(big, ids, 99999);
    assert.ok(id.length <= 100, `${id.length} characters`);
    assert.deepEqual(parsePageButtonId(id), { invokerId: big, roleIds: ids, page: 99999 });
    assert.equal(parsePageButtonId('rlist:zz'), null);
    assert.equal(parsePageButtonId(pageButtonId('1', Array(MAX_ROLES + 1).fill('2'), 0)), null, 'too many roles');
    assert.equal(parsePageButtonId('fw_shop_page:x:1'), null);
});

const member = (id, displayName, username, roleIds) => ({
    id, displayName, user: { username }, roles: { cache: new Set(roleIds) },
});

test('members with ANY of the roles; @everyone is everybody', () => {
    const ms = [
        member('1', 'a', 'a', ['111111111111111111']),
        member('2', 'b', 'b', ['222222222222222222']),
        member('3', 'c', 'c', []),
    ];
    assert.deepEqual(membersWithAny(ms, ['111111111111111111', '222222222222222222']).map(m => m.id), ['1', '2']);
    assert.equal(membersWithAny(ms, [GUILD], GUILD).length, 3);
    // Compact snapshot rows (id, names, role ids) answer the same way.
    const compact = ms.map(compactMember);
    assert.deepEqual(compact[0], { id: '1', displayName: 'a', username: 'a', roleIds: ['111111111111111111'] });
    assert.deepEqual(membersWithAny(compact, ['222222222222222222']).map(m => m.id), ['2']);
});

test('member list: sorted, escaped, no pings, inside the embed limits', () => {
    const ms = [
        member('3', 'zed', 'zed', []),
        member('1', '__Shadow*Ninja__', 'shadow_ninja', []),
        member('2', '@everyone <@123> [x](https://e.x)', 'pinger', []),
        member('4', 'Alice', 'alice', []),
    ];
    const view = memberListView({ roles: [roles[1]], members: ms, invokerId: '9' });
    assert.deepEqual(view.allowedMentions, { parse: [], repliedUser: false });
    const d = view.embeds[0].description;
    assert.ok(d.startsWith('Role: <@&111111111111111111>\n**4** members'), d);
    const lines = d.split('\n').slice(3);
    // Symbols sort before letters; case is ignored.
    assert.deepEqual(lines.map(l => l.replace(/^`\s*\d+` /, '')), [
        '\\_\\_Shadow\\*Ninja\\_\\_ (shadow\\_ninja)',
        '@\u200beveryone \\<@\u200b123> \\[x\\](https:\u200b//e.x) (pinger)',
        'Alice',
        'zed',
    ]);
    assert.ok(!/@everyone|<@\d/.test(lines.join('\n')), 'no live mention text');
    assert.deepEqual(view.components, [], 'one page, no buttons');
    assert.equal(view.content, '', 'every view sets content, so a page turn clears an earlier note');
    assert.equal(view.embeds[0].title, 'Members with Moderators');
    assert.equal(safeName('a\nb'), 'a b');
    assert.equal(safeName('https://x.example/a'), 'https:\u200b//x.example/a', 'Discord links a bare address by itself');
    assert.equal(safeName('x'.repeat(200)).length, 80);
    assert.equal(safeName('x'.repeat(200), 120).length, 120);
    assert.equal(safeName('ab‮cd​ef⁦g‏h'), 'abcdefgh', 'direction and zero-width characters are removed');
});

test('member list pages: every page fits, Previous/Next carry the state, out-of-range pages clamp', () => {
    const long = 'W'.repeat(80);
    const ms = Array.from({ length: 250 }, (_, i) => member(String(1000 + i), `${long}${String(i).padStart(3, '0')}`, `user_${i}`, []));
    const pick = [roles[1], roles[2]];
    const first = memberListView({ roles: pick, members: ms, invokerId: '42' });
    const total = Number(first.embeds[0].footer.text.match(/Page 1 of (\d+)/)[1]);
    assert.ok(total > 5);
    assert.equal(first.embeds[0].title, 'Members with any of 2 roles');
    let seen = 0;
    for (let p = 0; p < total; p++) {
        const v = memberListView({ roles: pick, members: ms, page: p, invokerId: '42' });
        const e = v.embeds[0];
        assert.ok(e.description.length <= DESCRIPTION_MAX, `page ${p}: ${e.description.length}`);
        seen += e.description.split('\n').slice(3).length;
        const [prev, pos, next] = v.components[0].components;
        assert.equal(prev.disabled, p === 0);
        assert.equal(next.disabled, p === total - 1);
        assert.equal(pos.label, `${p + 1} / ${total}`);
        const ids = v.components[0].components.map(c => c.custom_id);
        assert.equal(new Set(ids).size, 3, 'custom ids unique in the message');
        if (p < total - 1) assert.deepEqual(parsePageButtonId(next.custom_id), { invokerId: '42', roleIds: pick.map(r => r.id), page: p + 1 });
    }
    assert.equal(seen, 250, 'every member on exactly one page');
    const clamped = memberListView({ roles: pick, members: ms, page: 9999, invokerId: '42' });
    assert.match(clamped.embeds[0].footer.text, new RegExp(`Page ${total} of ${total}`));
    assert.deepEqual(paginateLines(['a', 'b', 'c'], { maxLines: 2 }), [['a', 'b'], ['c']]);
    assert.deepEqual(paginateLines(['aaaa', 'bbbb'], { maxChars: 8 }), [['aaaa'], ['bbbb']]);
});

test('member list: empty and incomplete', () => {
    const empty = memberListView({ roles: [roles[4]], members: [], invokerId: '1' });
    assert.match(empty.embeds[0].description, /\*\*0\*\* members\n\nNobody has this role\./);
    const part = memberListView({ roles: [roles[4]], members: [member('1', 'a', 'a', [])], complete: false, checked: 900, total: 1200 });
    assert.match(part.embeds[0].description, /found so far/);
    assert.equal(part.embeds[0].footer.text, 'only 900 of 1,200 members could be checked');
});

function fakeGuild({ cached, total, fetchImpl }) {
    const cache = new Map(cached.map(m => [m.id, m]));
    let calls = 0;
    return {
        id: GUILD,
        memberCount: total,
        members: { cache, fetch: async (opts) => { calls++; return fetchImpl(opts); } },
        get calls() { return calls; },
    };
}

test('member loading: cache when complete, one timed fetch otherwise, cache fallback on failure', async () => {
    const all = [member('1', 'a', 'a', []), member('2', 'b', 'b', [])];
    const full = fakeGuild({ cached: all, total: 2, fetchImpl: () => { throw new Error('should not fetch'); } });
    assert.deepEqual(await loadMembers(full), { members: all, complete: true });

    let seenOpts = null;
    const partial = fakeGuild({ cached: [all[0]], total: 2, fetchImpl: (o) => { seenOpts = o; return new Map(all.map(m => [m.id, m])); } });
    let t = 1000;
    const now = () => t;
    const [a, b] = await Promise.all([loadMembers(partial, { now, timeoutMs: 5000 }), loadMembers(partial, { now })]);
    assert.equal(partial.calls, 1, 'concurrent callers share one fetch');
    assert.equal(seenOpts.time, 5000, 'the fetch has a timeout');
    assert.equal(a.members.length, 2);
    assert.equal(a.complete, true);
    assert.equal(b, a);
    t += 60_000;
    await loadMembers(partial, { now });
    assert.equal(partial.calls, 1, 'page turns reuse the fetch for a while');
    t += 120_000;
    await loadMembers(partial, { now });
    assert.equal(partial.calls, 2, 'then fetch again');

    assert.ok(a.members.every(m => !m.user && Array.isArray(m.roleIds)), 'the snapshot keeps compact rows, not members');
    forgetMembers(partial);

    const failing = fakeGuild({ cached: [all[0]], total: 2, fetchImpl: () => { throw new Error('GuildMembersTimeout'); } });
    t = 5_000_000;
    assert.deepEqual(await loadMembers(failing, { now }), { members: [compactMember(all[0])], complete: false });
    t += 30_000;
    await loadMembers(failing, { now });
    assert.equal(failing.calls, 1, 'a failed fetch is not retried on every page turn');
    t += 31_000;
    await loadMembers(failing, { now });
    assert.equal(failing.calls, 2, 'after a minute it is tried again');
    forgetMembers(failing);
});

test('member loading: a snapshot is dropped when its window ends, even if nobody asks again', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const all = [member('1', 'a', 'a', []), member('2', 'b', 'b', [])];
    const g = fakeGuild({ cached: [all[0]], total: 2, fetchImpl: () => new Map(all.map(m => [m.id, m])) });
    const frozen = () => 1;                     // the clock never moves: only the timer can clear it
    await loadMembers(g, { now: frozen });
    await loadMembers(g, { now: frozen });
    assert.equal(g.calls, 1);
    t.mock.timers.tick(2 * 60_000 + 1);
    await loadMembers(g, { now: frozen });
    assert.equal(g.calls, 2, 'the timer released the member list');
    forgetMembers(g);
});

test('role info for several roles: one embed each, one member load', async () => {
    const members = [member('1', 'a', 'a', ['111111111111111111']), member('2', 'b', 'b', ['111111111111111111', '444444444444444444'])];
    const roleCache = new Map(roles.map(r => [r.id, { ...r, mentionable: false, hoist: false, managed: false, color: 0 }]));
    const guild = {
        id: GUILD, memberCount: 2,
        roles: { cache: roleCache },
        members: { cache: new Map(members.map(m => [m.id, m])), fetch: async () => { throw new Error('cached already'); } },
        client: { users: { cache: new Map() } },
    };
    const view = await buildRoleInfo(guild, [roleCache.get('111111111111111111'), roleCache.get('444444444444444444'), roleCache.get(GUILD)]);
    assert.equal(view.content, '');
    assert.deepEqual(view.embeds.map(e => e.title), ['Role: Moderators', 'Role: VIP', 'Role: @everyone']);
    assert.deepEqual(view.embeds.map(e => e.fields.find(f => f.name === 'Members').value), ['2', '1', '2']);
    const six = Array.from({ length: 6 }, () => roleCache.get('444444444444444444'));
    assert.equal((await buildRoleInfo(guild, six)).embeds.length, MAX_ROLES);
});

test('role info: every field, managed-by-bot, colours, created date from the id', () => {
    const role = {
        id: '1466950362702282822', name: 'Stream Pings', position: 12, hoist: true, mentionable: false,
        managed: true, colors: { primaryColor: 0xFF0000, secondaryColor: null, tertiaryColor: null },
        tags: { botId: '377796671113003008' },
    };
    const { embeds: [e], allowedMentions } = roleInfoView(role, { memberCount: 1234, rankFromTop: 3, roleCount: 40, botName: 'Lurker_tv' });
    assert.deepEqual(allowedMentions, { parse: [], repliedUser: false });
    const f = Object.fromEntries(e.fields.map(x => [x.name, x.value]));
    assert.deepEqual(Object.keys(f), ['ID', 'Colour', 'Position', 'Hoisted', 'Mentionable', 'Managed', 'Members', 'Created']);
    assert.equal(f.ID, '`1466950362702282822`');
    assert.equal(f.Colour, '#FF0000');
    assert.equal(f.Position, '12 (3rd from the top of 40)');
    assert.match(f.Hoisted, /^Yes/);
    assert.equal(f.Mentionable, 'No');
    assert.equal(f.Managed, 'Yes, by the bot **Lurker\\_tv** (`377796671113003008`)');
    assert.equal(f.Members, '1,234');
    const ts = Math.floor(snowflakeTime(role.id) / 1000);
    assert.equal(f.Created, `<t:${ts}:D> (<t:${ts}:R>)`);
    assert.equal(e.color, 0xFF0000);
    assert.equal(e.description, '<@&1466950362702282822>');

    assert.equal(roleInfoView({ ...role, managed: false, tags: null }, { memberCount: 5, complete: false }).embeds[0].fields[6].value, 'at least 5');
    assert.equal(colourText({ color: 0 }), 'Default (no colour)');
    assert.equal(colourText({ colors: { primaryColor: 1, secondaryColor: 2, tertiaryColor: null } }), 'Gradient #000001 to #000002');
    assert.match(colourText({ colors: { primaryColor: 1, secondaryColor: 2, tertiaryColor: 3 } }), /^Holographic/);
    assert.equal(managedText({ managed: true, tags: { premiumSubscriberRole: true } }), 'Yes, the Server Booster role');
    assert.equal(managedText({ managed: true, tags: { integrationId: '77' } }), 'Yes, by an integration (`77`)');
    assert.equal(managedText({ managed: false, tags: {} }), 'No');
    assert.equal(new Date(snowflakeTime('175928847299117063')).toISOString(), '2016-04-30T11:18:25.796Z');
});

test('command: /server role info|members, text only, inside the mount limits', () => {
    const json = server.data.toJSON();
    const group = json.options.find(o => o.name === 'role');
    assert.equal(group.type, 2);
    assert.deepEqual(group.options.map(o => o.name), ['info', 'members']);
    for (const sub of group.options) {
        assert.ok(sub.description.length <= 100);
        const [opt] = sub.options;
        assert.equal(opt.type, 3, 'a text option: a role can be named without a mention');
        assert.equal(opt.required, true);
        assert.equal(sub.options.length, 1, 'the last string option takes every typed word');
    }
    // /server is a text command (a lookup): nothing new reaches Discord's 100-command list.
    assert.equal(registrationOf('server', server), 'text');
    assert.equal(isSlashPath('server', 'role members', server), false);
    assert.deepEqual(buildDeployJson([server]).map(c => c.name), []);
    // Were it ever registered, it would still fit a parent's budget.
    const [deployed] = buildDeployJson([server], { applyRegistration: false });
    assert.ok(deployed.options.length <= 25);
    assert.ok(commandChars(deployed) <= MAX_COMMAND_CHARS, `${commandChars(deployed)} characters`);
});

test('typed as text: `/server role members A B, C` and the bare `/role info` reach the right path with every word', async () => {
    const { buildIndex, resolve, parseOptions } = await import('../core/universal-commands.js');
    buildIndex({ commands: new Map([['server', server]]) });
    const cases = [
        [['server', 'role', 'members', 'Twitch', 'Mods,', 'Lead', 'Mods'], 'server role members', { roles: 'Twitch Mods, Lead Mods' }],
        [['role', 'info', 'Lead', 'Mods,', 'VIP'], 'server role info', { roles: 'Lead Mods, VIP' }],
    ];
    for (const [words, path, args] of cases) {
        const hit = resolve(words);
        assert.equal(hit?.path, path, words.join(' '));
        assert.deepEqual(parseOptions(hit.entry.options, hit.rest), args);
    }
});

test('takeover catalog: the four MAPLE bots resolve, and every feature a bot lists is a real one', () => {
    const expect = {
        '377796671113003008': ['Lurker.tv', ['streams'], 'partial'],
        '739823232651100180': ['Auto Publisher', ['auto_publish'], 'full'],
        '508391840525975553': ['Tickets', ['tickets'], 'full'],
        '674885857458651161': ['MemberList', ['role_lists'], 'full'],
    };
    for (const [id, [name, features, coverage]] of Object.entries(expect)) {
        const meta = resolveBotMeta(id, 'whatever it is called');
        assert.equal(meta?.name, name, id);
        assert.deepEqual([...meta.features], features);
        assert.equal(meta.coverage, coverage);
        assert.ok(meta.why, `${name} says why`);
    }
    assert.match(resolveBotMeta('377796671113003008').why, /lurk points and levels/);
    assert.match(resolveBotMeta('508391840525975553').why, /March 2025/);
    assert.equal(FEATURES.auto_publish.replacement, '/alerts autopublish');
    assert.equal(FEATURES.auto_publish.kind, 'config');
    assert.equal(FEATURES.role_lists.kind, 'standing');
    assert.equal(FEATURES.role_lists.replacement, '/server role members');
    // Webhook personas and unknown ids still resolve by name.
    assert.equal(resolveBotMeta('wh:Auto Publisher')?.name, 'Auto Publisher');
    assert.equal(resolveBotMeta('1', 'MemberList')?.name, 'MemberList');
    const ticketTool = resolveBotMeta('557628352828014614');
    for (const word of [/closed category/, /Reopen/, /claiming/, /several staff roles/, /open-ticket limit/, /by DM/, /OPEN tickets do not migrate/]) {
        assert.match(ticketTool.why, word);
    }
    for (const bot of BOT_CATALOG) {
        for (const f of bot.features) assert.ok(FEATURES[f], `${bot.name}: unknown feature ${f}`);
    }
});
