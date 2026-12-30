import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStreamElements } from '../core/stream-bot/import/streamelements.js';
import { parseStreamerbot } from '../core/stream-bot/import/streamerbot.js';
import { streamerbotFiles, firebotFiles } from './fixtures/stream-bot-import.js';
import { parseFirebot } from '../core/stream-bot/import/firebot.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { reportOf } from '../core/stream-bot/import/report.js';
import { applyPlan, createImportStore, automationHash } from '../core/stream-bot/import/apply.js';
import { buildPlan as switchPlan, createSwitchover } from '../core/stream-bot/switchover.js';
import { DEFAULT_COMMANDS, PLAIN_DEFAULTS, BASE_REPLY_VARS, templateVars, makeDefaultHandlers } from '../core/stream-bot/channel-basics/defaults.js';

/*
 * An old bot's !lurk (or another ready-made command with no live data in its default reply) carried into CertiFried's ready-made
 * command instead of being skipped (mapper readymade_reply, apply.js, switchover.js). No database: the import store, the chat bot
 * tables and the switchover record run on small in-memory fakes. Nothing reaches Twitch, Kick or Studio.
 */

const BUILTINS = new Set([...DEFAULT_COMMANDS.flatMap((d) => [d.key, ...d.aliases]), 'so', 'points']);
const ctx = (o = {}) => ({
    channels: [{ platform: 'twitch', platformUserId: '900000001' }, { platform: 'kick', platformUserId: '800000001' }],
    channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }, { id: 11, platform: 'kick', channelId: '800000001' }],
    builtins: BUILTINS, ...o,
});
const se = (cmds) => parseStreamElements(cmds.map((c, i) => ({ _id: `se${i}`, aliases: [], keywords: [], cooldown: { user: 0, global: 0 }, accessLevel: 100, enabled: true, type: 'say', cost: 0, ...c })));
const byName = (plan, name) => plan.items.find((i) => i.name === name);
const LURK = 'thanks for lurking, mute the tab so you still count as a viewer';

test('a reply can be carried only into ready-made commands marked replyOnly with a {{username}}-only reply: lurk, not vanish', async () => {
    assert.deepEqual([...PLAIN_DEFAULTS], ['lurk']);
    for (const d of DEFAULT_COMMANDS) assert.equal(PLAIN_DEFAULTS.includes(d.key), d.replyOnly === true && templateVars(d.reply).every((v) => v === 'username'), d.key);
    const vanish = DEFAULT_COMMANDS.find((d) => d.key === 'vanish');
    assert.equal(vanish.replyOnly, undefined, '!vanish also times the viewer out');
    assert.equal(vanish.alsoDoes, 'times the viewer out');
    assert.deepEqual(templateVars('{{Username}} and {{username}} in {{channel_name}}'), ['username', 'channel_name']);
    // A replyOnly handler uses none of its dependencies: it renders and sends its reply, nothing else.
    const deps = new Proxy({}, { get: (t, k) => (k === 'now' || k === 'rng' || k === 'then' ? undefined : () => { throw new Error(`replyOnly handler called ${String(k)}`); }) });
    const h = makeDefaultHandlers(deps);
    for (const d of DEFAULT_COMMANDS.filter((x) => x.replyOnly)) {
        const said = [];
        await h[d.key]({ platform: 'twitch', channelId: '1', userId: '2', username: 'MossFern', channelName: 'maplehollow', args: [], reply: (t) => said.push(t) });
        assert.equal(said.length, 1, d.key);
    }
});

test('the ready-made !lurk fills every BASE_REPLY_VARS variable in its own reply text', async () => {
    const said = [];
    const h = makeDefaultHandlers({});
    const response = BASE_REPLY_VARS.map((v) => `{{${v}}}`).join(' | ');
    await h.lurk({ username: 'MossFern', channelName: 'maplehollow', args: ['brb', 'food'], commandConfig: { response }, reply: (t) => said.push(t) });
    assert.equal(said[0], 'MossFern | maplehollow | MossFern | brb food');
    assert.doesNotMatch(said[0], /\{\{/);
});

test('mapper: a plain !lurk reply goes into the ready-made !lurk on every linked channel', () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: LURK }, { command: 'hidey', reply: '${user} hides', aliases: ['selftimeout'] }])], ctx());
    const lurk = byName(plan, '!lurk');
    assert.equal(lurk.status, 'changed');
    assert.equal(lurk.target.system, 'readymade_reply');
    assert.equal(lurk.target.key, 'lurk');
    assert.equal(lurk.target.response, LURK);
    assert.deepEqual(lurk.target.channels, [{ id: 12, platform: 'twitch' }, { id: 11, platform: 'kick' }]);
    assert.equal(lurk.sourceOn, true);
    assert.match(lurk.why[0], /Its reply goes into CertiFried's ready-made !lurk/);
    // A command that is not a built-in keeps going where it went (its alias is not checked: the name decides).
    assert.equal(byName(plan, '!hidey').target.system, 'channel_command');
    const rep = reportOf(plan);
    assert.ok(rep.groups.changed.some((g) => g.name === '!lurk' && g.target === 'Reply of a ready-made command'));
});

test('mapper: {{username}} and the other variables the ready-made renderer fills are kept', () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: '${user} is lurking in ${channel}, see you ${1:}', enabled: false }])], ctx());
    const lurk = byName(plan, '!lurk');
    assert.equal(lurk.target.response, '{{username}} is lurking in {{channel_name}}, see you {{args}}');
    assert.equal(lurk.sourceOn, false, 'off in StreamElements: the switchover leaves it off');
});

test('mapper: a plain-text !vanish (or its alias !selftimeout) is not carried: CertiFried\'s !vanish also times the viewer out', () => {
    const plan = buildPlan([se([{ command: 'vanish', reply: '${user} poof' }, { command: 'selftimeout', reply: 'bye' }])], ctx());
    for (const [n, key] of [['!vanish', 'vanish'], ['!selftimeout', 'vanish']]) {
        const it = byName(plan, n);
        assert.equal(it.status, 'skipped', n);
        assert.equal(it.target, null, n);
        assert.equal(it.why[0], `CertiFried's ready-made !${key} also times the viewer out, so the old text is not copied. Turn it on on your channel's Commands page if you want that.`);
    }
});

test('mapper: a reply with a variable the ready-made command cannot fill is skipped with the reason', () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: '${user} lurks with ${random.1-100}% focus' }])], ctx());
    const lurk = byName(plan, '!lurk');
    assert.equal(lurk.status, 'skipped');
    assert.equal(lurk.target, null);
    assert.match(lurk.why[0], /\{\{random_number\}\}, which CertiFried's ready-made !lurk cannot fill in/);
    assert.match(lurk.why[0], /Commands page/);
    const pts = buildPlan([se([{ command: 'lurk', reply: '${user} has ${pointsname}' }])], ctx());
    assert.equal(byName(pts, '!lurk').status, 'skipped');
    assert.match(byName(pts, '!lurk').why[0], /\$\{pointsname\}.*cannot fill in/);
    const two = buildPlan([se([{ command: 'lurk', reply: '${random.pick a b}' }])], ctx());
    assert.match(byName(two, '!lurk').why[0], /cannot fill in/);
});

test('mapper: live-data ready-made commands and old built-ins are still skipped, now saying why', () => {
    const plan = buildPlan([se([{ command: 'followage', reply: '${user} followed ages ago' }, { command: 'so', reply: 'go follow ${1}' }, { command: '8ball', reply: 'yes' }])], ctx());
    for (const n of ['!followage', '!so', '!8ball']) {
        const it = byName(plan, n);
        assert.equal(it.status, 'skipped', n);
        assert.equal(it.target, null, n);
        assert.match(it.why[0], /filled in live by CertiFried, so the old text is not copied/, n);
        assert.match(it.why[0], /Commands page/, n);
    }
    assert.match(byName(plan, '!followage').why[0], /a ready-made !followage/);
    assert.match(byName(plan, '!so').why[0], /a built-in !so/);
});

test('mapper: a ready-made name the channel bot does not have yet (no row in its built-ins) imports as before', () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: LURK }])], ctx({ builtins: new Set(['so']) }));
    assert.equal(byName(plan, '!lurk').target.system, 'channel_command');
});

test('mapper: Streamer.bot !lurk (real parser output): carried, other names noted; a plain word, a pattern or "anywhere" is not', () => {
    const lurkOf = (plan) => plan.items.find((i) => i.source === 'streamerbot' && i.category === 'commands' && i.sourceId === 'c1');
    const plan = buildPlan([parseStreamerbot({ files: streamerbotFiles() })], ctx());
    const lurk = lurkOf(plan);
    assert.equal(lurk.name, '!lurk', 'the parser names a command by its first trigger');
    assert.equal(lurk.target.system, 'readymade_reply');
    assert.equal(lurk.target.response, '{{username}} is lurking');
    assert.match(lurk.why.join(' '), /Its other names \(!afk\) were not kept/);
    assert.match(lurk.why.join(' '), /Its cooldown was not copied/);
    // "Send !lurk to chat" in another automation becomes the reply (CertiFried does not answer its own messages).
    const mystery = plan.items.find((i) => i.source === 'streamerbot' && i.name === 'Mystery');
    assert.ok(JSON.stringify(mystery.target?.draft?.actions || []).includes('is lurking'));

    const cmds = (over) => streamerbotFiles({ 'commands.json': { version: 7, commands: [{ id: 'c1', name: 'Lurk', enabled: true, mode: 0, location: 0, sources: 1, permittedGroups: [], ...over }] } });
    const word = lurkOf(buildPlan([parseStreamerbot({ files: cmds({ command: 'lurk' }) })], ctx()));
    assert.equal(word.name, 'lurk');
    assert.equal(word.status, 'skipped');
    assert.match(word.why[0], /It answered to "lurk" without the !, but CertiFried's !lurk answers only to !lurk, so its reply was not copied/);
    const pattern = lurkOf(buildPlan([parseStreamerbot({ files: cmds({ command: '!lurk', mode: 1 }) })], ctx()));
    assert.match(pattern.why[0], /It answered to a pattern, but CertiFried's !lurk answers only to !lurk/);
    const anywhere = lurkOf(buildPlan([parseStreamerbot({ files: cmds({ command: '!lurk', location: 1 }) })], ctx()));
    assert.match(anywhere.why[0], /"!lurk" anywhere in a message/);
    const mods = lurkOf(buildPlan([parseStreamerbot({ files: cmds({ command: '!lurk', permittedGroups: ['Moderators'] }) })], ctx()));
    assert.equal(mods.status, 'skipped');
    assert.match(mods.why[0], /^It was limited to moderators and the broadcaster; CertiFried's ready-made !lurk answers everyone, so its reply was not copied\. Turn it on on your channel's Commands page if that is fine\./);
    assert.match(lurkOf(buildPlan([parseStreamerbot({ files: streamerbotFiles() })], ctx({ channelBots: [] }))).why[0], /does not serve your channel yet/);
});

test('mapper: a !lurk limited to subscribers, VIPs or the broadcaster is not carried; one that also answered on YouTube says where !lurk answers', () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: 'subs only', accessLevel: 250 }])], ctx());
    assert.match(byName(plan, '!lurk').why[0], /^It was limited to subscribers;/);
    const vip = buildPlan([se([{ command: 'lurk', reply: 'vips', accessLevel: 400 }])], ctx());
    assert.match(byName(vip, '!lurk').why[0], /^It was limited to VIPs;/);
    const caster = buildPlan([se([{ command: 'lurk', reply: 'me', accessLevel: 1500 }])], ctx());
    assert.match(byName(caster, '!lurk').why[0], /^It was limited to the broadcaster;/);
    const yt = { source: 'nightbot', commands: [{ sourceId: 'n1', name: '!lurk', triggers: ['!lurk'], enabled: true, platforms: ['twitch', 'youtube'], roles: [], cooldown: {},
        actions: [{ type: 'chat.send', text: '{user.name} lurks' }], gaps: [], notes: [] }] };
    const y = byName(buildPlan([yt], ctx()), '!lurk');
    assert.equal(y.target.system, 'readymade_reply');
    assert.deepEqual(y.target.channels, [{ id: 12, platform: 'twitch' }]);
    assert.match(y.why.join(' '), /It also answered on YouTube; CertiFried's ready-made !lurk answers on Twitch and Kick only/);
});

test('mapper: limits with no role here (Streamer.bot custom groups and named users; any Firebot restriction but an everyone roles list) are not opened to everyone', () => {
    const sbLurk = (over) => {
        const files = streamerbotFiles({ 'commands.json': { version: 7, commands: [{ id: 'c1', name: 'Lurk', command: '!lurk', enabled: true, mode: 0, location: 0, sources: 1, permittedGroups: [], ...over }] } });
        return buildPlan([parseStreamerbot({ files })], ctx()).items.find((i) => i.source === 'streamerbot' && i.category === 'commands' && i.sourceId === 'c1');
    };
    assert.match(sbLurk({ permittedGroups: ['Regulars'] }).why[0], /^It was limited to the "Regulars" group; CertiFried's ready-made !lurk answers everyone/);
    assert.match(sbLurk({ permittedUsers: ['mossfern'] }).why[0], /^It was limited to named users;/);
    assert.match(sbLurk({ permittedGroups: ['VIPs', 'Regulars'] }).why[0], /^It was limited to VIPs and the "Regulars" group;/);
    assert.equal(sbLurk({}).target.system, 'readymade_reply', 'no limits: carried');

    const fbLurk = (restrictions) => {
        const files = firebotFiles({ 'chat/commands.json': { customCommands: { l1: { id: 'l1', trigger: '!lurk', active: true, cooldown: {}, restrictionData: { restrictions },
            effects: { list: [{ id: 'e1', type: 'firebot:chat', message: '$user is lurking', active: true }] } } } } });
        return buildPlan([parseFirebot({ files })], ctx()).items.find((i) => i.source === 'firebot' && i.category === 'commands' && i.name === '!lurk');
    };
    assert.match(fbLurk([{ type: 'firebot:permissions', mode: 'roles', roleIds: ['4b0f0f27-custom'] }]).why[0], /^It was limited to a custom role;/);
    assert.match(fbLurk([{ type: 'firebot:permissions', mode: 'viewer', username: 'mossfern' }]).why[0], /^It was limited to named viewers;/);
    assert.match(fbLurk([{ type: 'firebot:followcheck', checkMode: 'streamer' }]).why[0], /^It was limited to followers;/);
    assert.match(fbLurk([{ type: 'firebot:permissions', mode: 'roles', roleIds: ['mod', 'custom-1'] }]).why[0], /^It was limited to moderators and a custom role;/);
    assert.match(fbLurk([{ type: 'firebot:viewTime', time: 60 }]).why[0], /^It was limited to viewers with enough watch time;/);
    assert.match(fbLurk([{ type: 'firebot:somethingNew' }]).why[0], /^It was limited to a Firebot restriction;/);
    assert.equal(fbLurk([{ type: 'firebot:permissions', mode: 'roles', roleIds: ['everyone'] }]).target.system, 'readymade_reply', 'a roles list with everyone limits nothing');
    const open = fbLurk([]);
    assert.equal(open.target.system, 'readymade_reply');
    assert.equal(open.target.response, '{{username}} is lurking');
});

// ── apply, on an in-memory import store and ready-made rows ─────────────────────────────────────
function fakeImportStore(rows, { items: given = [], cc = [] } = {}) {
    const items = new Map(given.map((g) => [`${g.source}|${g.kind}|${g.source_id}`, g]));
    let n = 0;
    const k = (s, kind, id) => `${s}|${kind}|${id}`;
    return {
        items, rows, cc,
        deleted: [],
        getChannelCommand: async (id) => cc.find((r) => r.id === id) || null,
        deleteChannelCommand: async function (id) { this.deleted.push(id); },
        createImport: async () => ++n,
        finishImport: async () => {},
        listItems: async () => [...items.values()],
        getItem: async (pid, s, kind, id) => items.get(k(s, kind, id)) || null,
        upsertItem: async (pid, v) => {
            const cur = items.get(k(v.source, v.kind, v.sourceId));
            items.set(k(v.source, v.kind, v.sourceId), { id: cur?.id ?? items.size + 1, source: v.source, kind: v.kind, source_id: String(v.sourceId), name: v.name, status: v.status,
                target_kind: v.targetKind, target_ref: v.targetRef, data: v.data, import_id: v.importId });
        },
        setItemData: async (pid, id, data) => { for (const it of items.values()) if (it.id === id) it.data = data; },
        getReadymade: async (ch, key) => rows.find((r) => r.channel_id === ch && r.command_key === key) || null,
        insertReadymade: async ({ channelId, key, response }) => { rows.push({ channel_id: channelId, command_key: key, is_enabled: 0, custom_response: response, custom_aliases: null }); },
        setReadymadeResponse: async (ch, key, response) => {
            const r = rows.find((x) => x.channel_id === ch && x.command_key === key);
            if (r && !String(r.custom_response ?? '').trim()) r.custom_response = response;
        },
        replaceReadymadeResponse: async (ch, key, from, response) => {
            const r = rows.find((x) => x.channel_id === ch && x.command_key === key);
            if (r && String(r.custom_response ?? '').trim() === from) r.custom_response = response;
        },
    };
}
const store = { countAutomations: async () => 0, getAutomation: async () => null, listAutomations: async () => [] };
const hrefs = (c) => (c.platform === 'kick' ? '/kick/channel/800000001/commands' : '/stream/bot/commands/900000001');

test('apply: a new row arrives off with the reply; a hand-set reply is left; re-import is idempotent; !vanish is never written', async () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: LURK }, { command: 'vanish', reply: '${user} poof' }])], ctx());
    const rows = [
        { channel_id: 11, command_key: 'lurk', is_enabled: 1, custom_response: 'my own kick lurk line', custom_aliases: null },   // set by hand
        { channel_id: 12, command_key: 'vanish', is_enabled: 0, custom_response: null, custom_aliases: null },
    ];
    const is = fakeImportStore(rows);
    const out = await applyPlan({ store, importStore: is, profileId: 1, plan, categories: ['commands'], channelPageHref: hrefs });
    const res = (n) => out.results.find((r) => r.name === n);

    const lurkRow = rows.find((r) => r.channel_id === 12 && r.command_key === 'lurk');
    assert.deepEqual([lurkRow.is_enabled, lurkRow.custom_response, lurkRow.custom_aliases], [0, LURK, null], 'new row: off, the reply, default aliases');
    assert.equal(rows.find((r) => r.channel_id === 11 && r.command_key === 'lurk').custom_response, 'my own kick lurk line', 'hand-set reply untouched');
    assert.equal(res('!lurk').result, 'created');
    assert.match(res('!lurk').detail, /ready-made !lurk, switched off/);
    assert.match(res('!lurk').detail, /You set your own reply for !lurk on Kick, so it was left as it is/);
    assert.deepEqual(res('!lurk').links.map((l) => l.href), ['/stream/bot/commands/900000001', '/kick/channel/800000001/commands']);
    const lurkItem = await is.getItem(1, 'streamelements', 'command', 'se0');
    assert.equal(lurkItem.target_kind, 'readymade_reply');
    assert.equal(lurkItem.target_ref, 'rm:12:lurk', 'only the row it wrote');
    assert.deepEqual(lurkItem.data, { key: 'lurk', reply: LURK, enabled: { 'rm:12:lurk': 0 }, everRefs: ['rm:12:lurk'], sourceOn: true });
    assert.equal(res('!vanish'), undefined, 'skipped in the plan, so nothing to write');
    assert.equal(rows.find((r) => r.command_key === 'vanish').custom_response, null);

    const before = JSON.stringify(rows);
    const again = await applyPlan({ store, importStore: is, profileId: 1, plan, categories: ['commands'], channelPageHref: hrefs });
    assert.equal(JSON.stringify(rows), before, 'nothing written twice');
    assert.equal(again.results.find((r) => r.name === '!lurk').result, 'already');
    assert.equal(rows.length, 3);

    // Only the hand-set row is there: nothing recorded, the streamer's reply stays.
    const only = fakeImportStore([{ channel_id: 12, command_key: 'lurk', is_enabled: 0, custom_response: 'mine', custom_aliases: null }]);
    const o = await applyPlan({ store, importStore: only, profileId: 1, plan: buildPlan([se([{ command: 'lurk', reply: LURK }])], ctx({ channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }] })), categories: ['commands'], channelPageHref: hrefs });
    assert.equal(o.results[0].result, 'already');
    assert.match(o.results[0].detail, /You set your own reply/);
    assert.equal(only.items.size, 0);
    assert.equal(only.rows[0].custom_response, 'mine');
});

test('apply: an existing row with no reply gets it, on or off as it was; re-import says already', async () => {
    const plan = buildPlan([se([{ command: 'lurk', reply: '${user} lurks', enabled: false }])], ctx());
    const rows = [
        { channel_id: 12, command_key: 'lurk', is_enabled: 1, custom_response: null, custom_aliases: null },   // on, no reply
        { channel_id: 11, command_key: 'lurk', is_enabled: 0, custom_response: '   ', custom_aliases: null },  // off, blank
    ];
    const is = fakeImportStore(rows);
    const out = await applyPlan({ store, importStore: is, profileId: 1, plan, categories: ['commands'], channelPageHref: hrefs });
    assert.deepEqual(rows.map((r) => [r.channel_id, r.is_enabled, r.custom_response]), [[12, 1, '{{username}} lurks'], [11, 0, '{{username}} lurks']]);
    assert.equal(out.results[0].result, 'updated');
    assert.match(out.results[0].detail, /whether that is on was not changed/);
    const item = await is.getItem(1, 'streamelements', 'command', 'se0');
    assert.equal(item.target_ref, 'rm:12:lurk,rm:11:lurk');
    assert.equal(item.data.sourceOn, false);
    const again = await applyPlan({ store, importStore: is, profileId: 1, plan, categories: ['commands'], channelPageHref: hrefs });
    assert.equal(again.results[0].result, 'already');
    assert.equal(again.results[0].detail, 'Already imported');
});

const oneChannel = ctx({ channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }] });
const lurkPlan = (reply, source = 'firebot') => buildPlan([{ source, commands: [{ sourceId: 'c-lurk', name: '!lurk', triggers: ['!lurk'], enabled: true, roles: [], cooldown: {},
    actions: [{ type: 'chat.send', text: reply }], gaps: [], notes: [] }] }], oneChannel);
const run = (importStore, plan, st = store) => applyPlan({ store: st, importStore, profileId: 1, plan, categories: ['commands'], channelPageHref: hrefs });

test('apply: a !lurk imported earlier as channel commands or an automation is left as it is; the import never deletes anything', async () => {
    const prevItem = { id: 1, source: 'firebot', kind: 'command', source_id: 'c-lurk', name: '!lurk', target_kind: 'channel_command', target_ref: 'cc:15,cc:16', data: { sourceOn: true } };
    const cc = [{ id: 15, is_enabled: 0, use_count: 0, created_by: 'Imported from Firebot' }, { id: 16, is_enabled: 0, use_count: 0, created_by: 'Imported from Firebot' }];
    const is = fakeImportStore([], { items: [prevItem], cc });
    const out = await run(is, lurkPlan(LURK));
    assert.equal(out.results[0].result, 'already');
    assert.equal(out.results[0].detail, "Already imported as a channel command (!lurk). To use CertiFried's ready-made !lurk instead, delete that command on your Commands page and import again.");
    assert.deepEqual(out.results[0].links.map((l) => l.href), ['/stream/bot/commands/900000001']);
    assert.deepEqual(is.deleted, [], 'nothing deleted');
    assert.equal(cc.length, 2);
    assert.equal(is.rows.length, 0, 'no ready-made row written');
    const item = await is.getItem(1, 'firebot', 'command', 'c-lurk');
    assert.deepEqual([item.target_kind, item.target_ref, item.data], ['channel_command', 'cc:15,cc:16', { sourceOn: true }], 'the old item record is untouched');

    const deleted = [];
    const st = { ...store, getAutomation: async () => ({ id: 40, enabled: false, actions: [] }), deleteAutomation: async (p, id) => { deleted.push(id); return true; } };
    const autoItem = { id: 1, source: 'firebot', kind: 'command', source_id: 'c-lurk', name: '!lurk', target_kind: 'automation', target_ref: 'automation:40', data: { hash: 'h' } };
    const is2 = fakeImportStore([], { items: [autoItem] });
    const o2 = await run(is2, lurkPlan(LURK), st);
    assert.equal(o2.results[0].result, 'already');
    assert.equal(o2.results[0].detail, "Already imported as an automation (!lurk). To use CertiFried's ready-made !lurk instead, delete that automation and import again.");
    assert.deepEqual(o2.results[0].links, [{ label: 'Open', href: '/stream/bot/automations/40' }]);
    assert.deepEqual(deleted, []);
    assert.equal(is2.rows.length, 0);
    assert.deepEqual((await is2.getItem(1, 'firebot', 'command', 'c-lurk')).data, { hash: 'h' });
});

test('apply: the importer\'s own earlier reply follows a new one; another import\'s reply, a hand-set one and a cleared one are left', async () => {
    const rows = [];
    const is = fakeImportStore(rows);
    await run(is, lurkPlan('first line'));
    assert.equal(rows[0].custom_response, 'first line');
    const second = await run(is, lurkPlan('second line'));
    assert.equal(second.results[0].result, 'updated');
    assert.match(second.results[0].detail, /The reply an earlier import of it put in CertiFried's ready-made !lurk was updated to this one/);
    assert.equal(rows[0].custom_response, 'second line');
    const item = await is.getItem(1, 'firebot', 'command', 'c-lurk');
    assert.equal(item.data.reply, 'second line');
    assert.deepEqual(item.data.enabled, { 'rm:12:lurk': 0 }, 'the state the import left the row in');

    // Another bot's !lurk later (Streamer.bot then StreamElements): the first import's text stays, no flip-flop.
    const other = await run(is, buildPlan([se([{ command: 'lurk', reply: 'from streamelements' }])], oneChannel));
    assert.equal(other.results[0].result, 'already');
    assert.equal(other.results[0].detail, 'An earlier import (Firebot) set !lurk on Twitch; left as it is');
    assert.equal(rows[0].custom_response, 'second line');
    assert.equal(await is.getItem(1, 'streamelements', 'command', 'se0'), null);
    const again = await run(is, lurkPlan('second line'));
    assert.equal(again.results[0].detail, 'Already imported');

    // The streamer types their own reply: never replaced, not even by the item that wrote the old one.
    rows[0].custom_response = 'my own words';
    const own = await run(is, lurkPlan('third line'));
    assert.equal(own.results[0].result, 'already');
    assert.equal(own.results[0].detail, 'You set your own reply for !lurk on Twitch, so it was left as it is');
    assert.equal(rows[0].custom_response, 'my own words');

    // The streamer clears it to use CertiFried's own reply: not filled again.
    const is2 = fakeImportStore([]);
    await run(is2, lurkPlan(LURK));
    is2.rows[0].custom_response = null;
    const cl = await run(is2, lurkPlan(LURK));
    assert.equal(cl.results[0].result, 'already');
    assert.equal(cl.results[0].detail, "You cleared the reply of !lurk on Twitch to use CertiFried's own reply, so it was left as it is");
    assert.equal(is2.rows[0].custom_response, null);

    // Firebot filled it, the streamer cleared it, then a StreamElements import: not refilled either.
    const is3 = fakeImportStore([]);
    await run(is3, lurkPlan(LURK));
    is3.rows[0].custom_response = '';
    const se3 = await run(is3, buildPlan([se([{ command: 'lurk', reply: 'from streamelements' }])], oneChannel));
    assert.equal(is3.rows[0].custom_response, '');
    assert.match(se3.results[0].detail, /You cleared the reply of !lurk on Twitch to use CertiFried's own reply, so it was left as it is/);
});

test('apply: everRefs (every row an item ever filled) survives later runs and a dismissal, so a cleared reply is never refilled', async () => {
    const rows = [];
    const is = fakeImportStore(rows);
    await run(is, lurkPlan(LURK));
    rows[0].custom_response = 'my own words';
    await run(is, lurkPlan(LURK));   // the streamer's own reply: this run tracks no row, and writes no item
    const item = await is.getItem(1, 'firebot', 'command', 'c-lurk');
    assert.deepEqual(item.data.everRefs, ['rm:12:lurk'], 'kept from the first run');
    // The owner removes it (dismissItem keeps everRefs), then clears the reply; another bot's import must not refill it.
    item.target_kind = 'dismissed';
    item.data = { dismissedAt: 'x', everRefs: item.data.everRefs };
    rows[0].custom_response = null;
    const o = await run(is, buildPlan([se([{ command: 'lurk', reply: 'from streamelements' }])], oneChannel));
    assert.equal(rows[0].custom_response, null);
    assert.match(o.results[0].detail, /You cleared the reply of !lurk on Twitch/);
});

test('import store: dismissItem keeps everRefs; no DELETE for ready-made rows', async () => {
    const seen = [];
    const db = { query: async (sql, params) => {
        seen.push([sql.replace(/\s+/g, ' '), params]);
        if (/^SELECT data FROM/.test(sql.trim())) return [[{ data: JSON.stringify({ key: 'lurk', reply: 'x', everRefs: ['rm:12:lurk', 'rm:11:lurk'] }) }]];
        return [[]];
    } };
    const is = createImportStore({ db, prefix: 'sbt_' });
    await is.dismissItem(1, { source: 'firebot', kind: 'command', sourceId: 'c-lurk', name: '!lurk', reason: 'removed' });
    assert.match(seen[0][0], /^SELECT data FROM `sbt_import_items` WHERE profile_id = \? AND source = \? AND kind = \? AND source_id = \?$/);
    const data = JSON.parse(seen[1][1][5]);
    assert.deepEqual(data.everRefs, ['rm:12:lurk', 'rm:11:lurk']);
    assert.equal(data.reason, 'removed');
    assert.ok(!seen.some(([q]) => /DELETE/i.test(q)));
});

test('import store: the ready-made row SQL (default aliases kept, a set reply never overwritten)', async () => {
    const seen = [];
    const db = { query: async (sql, params) => { seen.push([sql.replace(/\s+/g, ' '), params]); return [[]]; } };
    const is = createImportStore({ db, channelTables: { readymade: 'rm_test' } });
    assert.equal(await is.getReadymade(12, 'lurk'), null);
    await is.insertReadymade({ channelId: 12, key: 'lurk', response: 'hi' });
    await is.setReadymadeResponse(12, 'lurk', 'hi');
    assert.match(seen[0][0], /FROM `rm_test` WHERE channel_id = \? AND command_key = \?/);
    assert.match(seen[1][0], /^INSERT INTO `rm_test` \(channel_id, command_key, is_enabled, custom_response, mod_only, broadcaster_only\) VALUES \(\?, \?, 0, \?, NULL, NULL\)$/);
    assert.match(seen[2][0], /custom_response IS NULL OR TRIM\(custom_response\) = ''/);
    assert.deepEqual(seen[2][1], ['hi', 12, 'lurk']);
});

// ── switchover ─────────────────────────────────────────────────────────────────────────────────
test('switchover plan: a ready-made reply goes on when it was on in the old bot; off there, changed since, or already on are left', () => {
    const items = [
        { id: 1, target_kind: 'readymade_reply', target_ref: 'rm:12:lurk,rm:11:lurk', source: 'streamelements', kind: 'command', source_id: 'se0', data: { key: 'lurk', reply: LURK, sourceOn: true } },
        { id: 2, target_kind: 'readymade_reply', target_ref: 'rm:13:lurk', source: 'nightbot', kind: 'command', source_id: 'nb1', data: { key: 'lurk', reply: 'poof', sourceOn: false } },
    ];
    const readymade = new Map([
        ['12:lurk', { is_enabled: 0, custom_response: LURK, platform: 'twitch' }],
        ['11:lurk', { is_enabled: 0, custom_response: 'changed by hand', platform: 'kick' }],
        ['13:lurk', { is_enabled: 0, custom_response: 'poof', platform: 'twitch' }],
    ]);
    const channels = new Map([[12, { id: 12, platform: 'twitch', name: 'maplehollow_tv', commandsOn: false }], [11, { id: 11, platform: 'kick', name: 'maplehollow', commandsOn: false }],
        [13, { id: 13, platform: 'twitch', name: 'maplehollow_alt', commandsOn: false }]]);
    const p = switchPlan({ importItems: items, readymade, channels });
    const st = Object.fromEntries(p.readymade.map((r) => [r.key, r.state]));
    assert.deepEqual(st, { 'r:12:lurk': 'turn_on', 'r:11:lurk': 'edited', 'r:13:lurk': 'source_off' });
    assert.match(p.readymade.find((r) => r.key === 'r:13:lurk').reasons[0], /switched off in the app it came from/);
    assert.deepEqual(p.channelSwitches.map((s) => [s.key, s.state, s.commandKeys]), [['f:12', 'turn_on', ['r:12:lurk']], ['f:13', 'held', ['r:13:lurk']]]);
    assert.deepEqual(p.counts.readymade, { turn_on: 1, edited: 1, source_off: 1 });
    assert.equal(p.counts.sourceOff, 1);
    readymade.get('12:lurk').is_enabled = 1;
    assert.equal(switchPlan({ importItems: items, readymade, channels }).readymade.find((r) => r.key === 'r:12:lurk').state, 'already_on');
});

test('switchover plan: one row is listed once, from the item whose reply the row has; changed text is the streamer\'s', () => {
    const item = (id, source, extra = {}) => ({ id, target_kind: 'readymade_reply', target_ref: 'rm:12:lurk', source, kind: 'command', source_id: `x${id}`,
        data: { key: 'lurk', reply: LURK, enabled: { 'rm:12:lurk': 0 }, sourceOn: true, ...extra } });
    const channels = new Map([[12, { id: 12, platform: 'twitch', name: 'maplehollow_tv', commandsOn: false }]]);
    const row = (text = LURK) => new Map([['12:lurk', { is_enabled: 0, custom_response: text, platform: 'twitch' }]]);
    const two = switchPlan({ importItems: [item(1, 'firebot'), item(2, 'streamerbot')], readymade: row(), channels });
    assert.equal(two.readymade.length, 1, 'two items pointing at one row: listed once');
    assert.deepEqual(two.counts.readymade, { turn_on: 1 });
    assert.deepEqual(two.channelSwitches[0].commandKeys, ['r:12:lurk']);
    // The item whose reply the row has decides, not the first in the list.
    const pref = switchPlan({ importItems: [item(1, 'firebot', { reply: 'old firebot line', sourceOn: false }), item(2, 'streamerbot')], readymade: row(), channels });
    assert.deepEqual(pref.readymade.map((r) => [r.source, r.state]), [['streamerbot', 'turn_on']]);
    const none = switchPlan({ importItems: [item(1, 'firebot', { reply: 'a' }), item(2, 'streamerbot', { reply: 'b' })], readymade: row(), channels });
    assert.deepEqual(none.readymade.map((r) => [r.source, r.state]), [['firebot', 'edited']], 'neither: the first, and it reads as changed');
    assert.deepEqual(switchPlan({ importItems: [item(1, 'firebot')], readymade: row('  ' + LURK + ' '), channels }).readymade[0].state, 'turn_on', 'spaces around it do not count');
    assert.deepEqual(switchPlan({ importItems: [item(1, 'firebot')], readymade: row(''), channels }).readymade[0].state, 'edited', 'cleared by the streamer');
});

/** The switchover's SQL on in-memory rows: the switchover record, the channel rows and the ready-made rows. */
function fakeSwitchDb({ channels, rows }) {
    const sw = [];
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    return {
        sw, channels, rows,
        async query(sql, params = []) {
            const s = norm(sql);
            if (/^INSERT INTO `t_switchovers`/.test(s)) { sw.push({ id: sw.length + 1, profile_id: params[0], status: 'applying', plan: params[1], previous: params[2], result: params[3], created_at: new Date(), undone_at: null }); return [{ insertId: sw.length }]; }
            if (/^UPDATE `t_switchovers` SET status = \?, previous = \?, result = \? WHERE id = \?/.test(s)) { Object.assign(sw[params[3] - 1], { status: params[0], previous: params[1], result: params[2] }); return [{}]; }
            if (/^UPDATE `t_switchovers` SET previous = \?, result = \? WHERE id = \?/.test(s)) { Object.assign(sw[params[2] - 1], { previous: params[0], result: params[1] }); return [{}]; }
            if (/^UPDATE `t_switchovers` SET status = 'undone'/.test(s)) { Object.assign(sw[params[1] - 1], { status: 'undone', undone_at: params[0] }); return [{}]; }
            if (/^UPDATE `t_switchovers` SET previous = \? WHERE id = \?/.test(s)) { sw[params[1] - 1].previous = params[0]; return [{}]; }
            if (/^SELECT previous FROM `t_switchovers`/.test(s)) return [sw.filter((x) => x.profile_id === params[0]).reverse()];
            if (/^SELECT \* FROM `t_switchovers` WHERE profile_id = \? AND status IN/.test(s)) return [sw.filter((x) => x.profile_id === params[0] && ['applying', 'applied', 'partial'].includes(x.status)).reverse().slice(0, 1)];
            if (/^SELECT id, platform, channel_name, features_enabled FROM `t_ch` WHERE platform = \? AND channel_id = \?/.test(s)) return [channels.filter((c) => c.platform === params[0] && c.channel_id === params[1])];
            if (/^SELECT features_enabled FROM `t_ch` WHERE id = \?/.test(s)) return [channels.filter((c) => c.id === params[0])];
            if (/^UPDATE `t_ch` SET features_enabled = JSON_SET/.test(s)) { const c = channels.find((x) => x.id === params[1]); c.features_enabled = JSON.stringify({ ...JSON.parse(c.features_enabled || '{}'), commands: JSON.parse(params[0]) }); return [{}]; }
            if (/^UPDATE `t_ch` SET features_enabled = JSON_REMOVE/.test(s)) { const c = channels.find((x) => x.id === params[0]); const f = JSON.parse(c.features_enabled || '{}'); delete f.commands; c.features_enabled = JSON.stringify(f); return [{}]; }
            if (/^SELECT channel_id, command_key, is_enabled, custom_response FROM `t_rm` WHERE channel_id = \? AND command_key = \?/.test(s)) return [rows.filter((r) => r.channel_id === params[0] && r.command_key === params[1])];
            if (/^UPDATE `t_rm` SET is_enabled = 1 WHERE channel_id = \? AND command_key = \?/.test(s)) { for (const r of rows) if (r.channel_id === params[0] && r.command_key === params[1]) r.is_enabled = 1; return [{}]; }
            if (/^UPDATE `t_rm` SET is_enabled = \? WHERE channel_id = \? AND command_key = \?/.test(s)) { for (const r of rows) if (r.channel_id === params[1] && r.command_key === params[2]) r.is_enabled = params[0]; return [{}]; }
            throw new Error(`fake db: unexpected SQL ${s.slice(0, 90)}`);
        },
    };
}

test('switchover apply turns on only the ready-made rows that were on in the old bot, with Chat commands; Undo puts back exactly what was there', async () => {
    const channels = [
        { id: 12, platform: 'twitch', channel_id: '900000001', channel_name: 'maplehollow_tv', features_enabled: '{"commands":false}' },
        { id: 11, platform: 'kick', channel_id: '800000001', channel_name: 'maplehollow', features_enabled: null },
        { id: 13, platform: 'twitch', channel_id: '900000002', channel_name: 'maplehollow_alt', features_enabled: null },
        { id: 14, platform: 'kick', channel_id: '800000002', channel_name: 'maplehollow_alt', features_enabled: '{"commands":true}' },
    ];
    const rows = [
        { channel_id: 12, command_key: 'lurk', is_enabled: 0, custom_response: LURK },        // created by the import
        { channel_id: 11, command_key: 'lurk', is_enabled: 0, custom_response: LURK },        // was there with no reply; the import filled it
        { channel_id: 13, command_key: 'lurk', is_enabled: 0, custom_response: 'poof' },      // off in the old bot
        { channel_id: 14, command_key: 'lurk', is_enabled: 1, custom_response: 'poof' },      // was there and on already
        { channel_id: 99, command_key: 'lurk', is_enabled: 0, custom_response: LURK },        // another streamer's channel
    ];
    const items = [
        { id: 1, target_kind: 'readymade_reply', target_ref: 'rm:12:lurk,rm:11:lurk,rm:99:lurk', source: 'streamelements', kind: 'command', source_id: 'se0', data: { key: 'lurk', reply: LURK, sourceOn: true } },
        { id: 2, target_kind: 'readymade_reply', target_ref: 'rm:13:lurk,rm:14:lurk', source: 'nightbot', kind: 'command', source_id: 'nb1', data: { key: 'lurk', reply: 'poof', sourceOn: false } },
    ];
    const db = fakeSwitchDb({ channels, rows });
    const busted = [];
    const sstore = {
        listAutomations: async () => [], getSettingsKey: async () => null, setAutomationEnabled: async () => true,
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001' }, { platform: 'kick', platform_user_id: '800000001' },
            { platform: 'twitch', platform_user_id: '900000002' }, { platform: 'kick', platform_user_id: '800000002' }],
    };
    const simport = { listItems: async () => items, listImports: async () => [], getImport: async () => null };
    const swo = createSwitchover({ db, store: sstore, importStore: simport, prefix: 't_', channelTables: { channels: 't_ch', readymade: 't_rm', commands: 't_cc', timers: 't_tm' }, invalidateChannel: (id) => busted.push(id) });

    const plan = await swo.preview(1);
    assert.deepEqual(plan.readymade.map((r) => [r.key, r.state]), [['r:12:lurk', 'turn_on'], ['r:11:lurk', 'turn_on'], ['r:13:lurk', 'source_off'], ['r:14:lurk', 'already_on']],
        'another channel\'s row is not in it');
    const r = await swo.apply(1, {});
    assert.equal(r.status, 'applied');
    assert.equal(r.result.readymade, 2);
    const en = (ch, key) => rows.find((x) => x.channel_id === ch && x.command_key === key).is_enabled;
    assert.deepEqual([en(12, 'lurk'), en(11, 'lurk'), en(13, 'lurk'), en(14, 'lurk'), en(99, 'lurk')], [1, 1, 0, 1, 0]);
    assert.equal(channels[2].features_enabled, null, 'a channel with only a held row keeps its Chat commands switch');
    assert.equal(JSON.parse(channels[0].features_enabled).commands, true, 'Chat commands on for the Twitch channel');
    assert.equal(JSON.parse(channels[1].features_enabled).commands, true, 'and for the Kick channel');
    assert.ok(busted.includes(12) && busted.includes(11), 'the chat bot cache is told');
    assert.deepEqual(JSON.parse(db.sw[0].previous).readymade, [{ channelId: 12, key: 'lurk', enabled: false }, { channelId: 11, key: 'lurk', enabled: false }]);

    const u = await swo.undo(1);
    assert.equal(u.ok, true);
    assert.equal(u.result.readymade, 2);
    assert.deepEqual([en(12, 'lurk'), en(11, 'lurk'), en(13, 'lurk'), en(14, 'lurk'), en(99, 'lurk')], [0, 0, 0, 1, 0], 'back to what each row had');
    assert.deepEqual(JSON.parse(channels[0].features_enabled), { commands: false }, 'the old false comes back');
    assert.deepEqual(JSON.parse(channels[1].features_enabled), {}, 'a switch that was not there is removed again');
    assert.equal(db.sw[0].status, 'undone');

    // Ticking the held one turns it on too.
    const t = await swo.apply(1, { include: ['r:13:lurk'] });
    assert.equal(t.result.readymade, 3);
    assert.equal(en(13, 'lurk'), 1);
    assert.equal(JSON.parse(channels[2].features_enabled).commands, true);
});
