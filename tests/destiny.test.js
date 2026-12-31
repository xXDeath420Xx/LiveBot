// Destiny 2 (core/destiny/) without a database: what is asked of Bungie, what is made of the answers, and what the bot says.
import './fixtures/test-log-dir.js';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as F from './fixtures/destiny-answers.js';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const B = await import('../core/destiny/bungie.js');
const C = await import('../core/destiny/career.js');
const D = await import('../core/destiny/definitions.js');
const { distill } = await import('../core/destiny/definitions-worker.mjs');
const K = await import('../core/destiny/clans.js');
const M = await import('../core/destiny/messages.js');
const W = await import('../core/destiny/weekly.js');
const X = await import('../core/destiny/xur.js');
const S = await import('../core/destiny/signin.js');
const { default: command } = await import('../commands/games/destiny.js');

const KEY = 'fake-key-for-this-test';
const GUILD = '900000000000000001', ANN = '800000000000000001', BOB = '800000000000000002';
const DAY = 86_400_000, HOUR = 3_600_000;
let slept, sql, answers;

/** Bungie answers as `over` says from now on; returns the calls it gets. */
function use(over) { const b = F.bungie(over); B.seams.fetch = b.fetch; return b.calls; }

beforeEach(() => {
    process.env.BUNGIE_API_KEY = KEY;
    slept = []; sql = []; answers = () => null;
    B.seams.sleep = async (ms) => { slept.push(ms); };
    B._reset(); D._useNames(F.NAMES); use();
    pool.execute = pool.query = async (q, p) => {
        sql.push([q, p]);
        const a = answers(q, p);
        if (a) return a;
        if (/destiny_accounts WHERE/.test(q)) return [[]];
        if (/destiny_api_state/.test(q)) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' });
        return [[]];
    };
});

const textOf = (m) => { const e = m.embeds[0].toJSON(); return [e.title, e.description, ...(e.fields || []).flatMap((f) => [f.name, f.value]), e.footer?.text].join('\n'); };
const who = { type: 2, id: F.ME, name: 'Sample Guardian#0042' };

// ── the client ──────────────────────────────────────────────────────────────────────────────

test('without a key nothing is asked, and a key that cannot be sent is none', async () => {
    const calls = use();
    for (const key of ['', '   ', 'has\nnewline']) {
        process.env.BUNGIE_API_KEY = key;
        assert.equal(B.isSetUp(), false);
        await assert.rejects(B.askBungie('/Settings/'), { kind: 'not_set_up', message: /not set up/ });
    }
    assert.equal(calls.length, 0);
});

test('a call sends the key and our name without an e-mail address, and follows no redirect', async () => {
    const calls = use();
    await B.askBungie('/Settings/');
    const { headers, redirect, method } = calls[0].options;
    assert.deepEqual([headers['X-API-Key'], redirect, method], [KEY, 'manual', 'GET']);
    assert.match(headers['User-Agent'], /^CertiFried \(\+https:\/\/[a-z.]+\)$/);
});

test('the pace: calls are apart, and one that would wait too long is not made', async () => {
    const calls = use();
    for (let i = 0; i < 4; i++) await B.askBungie('/Settings/');
    assert.ok(slept.length >= 3 && slept.at(-1) > B.PACE_MS * 2, String(slept));
    await assert.rejects(B.askBungie('/Settings/', { maxWait: 100 }), { kind: 'busy' });
    assert.equal(calls.length, 4);
});

test('the shared pace: the moment comes from the table, and a pause of another process counts', async () => {
    const calls = use();
    answers = (q) => (/LAST_INSERT_ID/.test(q) ? [{ affectedRows: 1, insertId: Date.now() + 1000 + B.PACE_MS }] : /destiny_api_state/.test(q) ? [{ affectedRows: 1 }] : null);
    await B.askBungie('/Settings/');
    assert.ok(slept[0] > 900 && slept[0] <= 1000);
    answers = (q) => (/LAST_INSERT_ID/.test(q) ? [{ affectedRows: 0 }] : /SELECT paused/.test(q) ? [[{ paused_until_ms: Date.now() + 9000, paused_why: 'maintenance' }]] : null);
    await assert.rejects(B.askBungie('/Settings/'), { kind: 'maintenance' });
    assert.equal(calls.length, 1);
});

test('maintenance, too many calls and a bad key stop the calls after them; other errors do not', async () => {
    for (const [answer, kind, stops] of [
        [F.refusal(503, 5), 'maintenance', true], [{ status: 503, body: '<html>' }, 'maintenance', true], [F.refusal(500, 5), 'off', true], [F.refusal(200, 36, 7), 'busy', true],
        [{ status: 429, body: '', headers: { 'retry-after': '20' } }, 'busy', true], [F.refusal(401, 2101), 'not_set_up', true],
        [F.refusal(404, 1601), 'not_found', false], [F.refusal(500, 1665), 'private', false], [F.refusal(500, 3), 'failed', false],
        [{ status: 502, body: '<html>' }, 'failed', false], [{ throws: new TypeError(`header ${KEY}`) }, 'failed', false],
    ]) {
        B._reset();
        const calls = use(() => answer);
        await assert.rejects(B.askBungie('/Settings/'), (err) => err.kind === kind && !err.message.includes(KEY) && !/text of the error/.test(err.message), kind);
        await assert.rejects(B.askBungie('/Settings/'), { kind });
        assert.equal(calls.length, stops ? 1 : 2, kind);
    }
});

test('ThrottleSeconds in a good answer is a pause as well', async () => {
    const calls = use(() => ({ body: { Response: { fine: true }, ErrorCode: 1, ThrottleSeconds: 30 } }));
    assert.deepEqual(await B.askBungie('/Settings/'), { fine: true });
    await assert.rejects(B.askBungie('/Settings/'), { kind: 'busy' });
    assert.equal(calls.length, 1);
});

test('memory: two askers share one call, a failure is not kept', async () => {
    let made = 0;
    const make = async () => { made++; if (made === 1) throw new Error('no'); return made; };
    await assert.rejects(B.remember('x', 1000, make));
    assert.deepEqual(await Promise.all([B.remember('x', 1000, make), B.remember('x', 1000, make)]), [2, 2]);
});

// ── who ─────────────────────────────────────────────────────────────────────────────────────

test('names as people type them', () => {
    assert.deepEqual(C.parseBungieName(' Sample Guardian #0042 '), { displayName: 'Sample Guardian', displayNameCode: 42 });
    assert.deepEqual(C.parseBungieName('守護者#1'), { displayName: '守護者', displayNameCode: 1 });
    for (const bad of ['', 'Sample', '#12', 'a#12345', null]) assert.equal(C.parseBungieName(bad), null);
    assert.equal(C.bungieName({ bungieGlobalDisplayName: 'A', bungieGlobalDisplayNameCode: 7 }), 'A#0007');
    assert.equal(C.bungieName({ displayName: 'Old', bungieGlobalDisplayName: '' }), 'Old');
});

test('with cross save only the account that counts is asked', async () => {
    const calls = use();
    assert.deepEqual(await C.findPlayer('Sample Guardian#42'), who);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].options.body), { displayName: 'Sample Guardian', displayNameCode: 42 });
});

test('several platforms without cross save: the one played last', async () => {
    use((p) => {
        if (p.includes('SearchDestinyPlayer')) return { response: [F.card(1, '11'), F.card(3, '33')] };
        return { response: { profiles: [{ membershipId: '11', dateLastPlayed: '2020-01-01T00:00:00Z' }, { membershipId: '33', dateLastPlayed: '2024-01-01T00:00:00Z' }] } };
    });
    assert.equal((await C.findPlayer('Sample Guardian#42')).id, '33');
    use();
    await assert.rejects(C.findPlayer('Nobody#1'), { kind: 'not_found', message: /Nobody in Destiny 2/ });
    await assert.rejects(C.findPlayer('no number'), { message: /Name#1234/ });
});

// ── what is made of the answers ─────────────────────────────────────────────────────────────

test('profile: last played first, an old power is not shown as of today, titles with gildings', async () => {
    const p = await C.profileOf(who);
    assert.deepEqual(p.characters.map((c) => c.cls), ['Warlock', 'Titan']);
    assert.deepEqual(p.seals, [{ title: 'Rivensbane', gilded: 2 }]);
    const text = textOf(M.profileMessage(GUILD, who, p, { by: { id: ANN }, clan: { name: 'Sample Clan', tag: 'SMPL' } }));
    assert.match(text, /<@800000000000000001> says that this is their account\./);
    assert.match(text, /Warlock\*\* \(Awoken\), Rivensbane: last played <t:\d+:R>, power 1,810 back then, 30 minutes/);
    assert.match(text, /Titan\*\* \(Human\): last played <t:\d+:R>, power 10 back then, 100 hours/);
    assert.match(text, /Last played <t:\d+:D>\.\nAccount: PlayStation\./);
    assert.match(textOf(M.profileMessage(GUILD, who, p, { by: { id: ANN, confirmed: true } })), /The account of <@800000000000000001>, confirmed by signing in with Bungie\./);
    assert.match(text, /Titles: 1\nRivensbane \(gilded 2 times\)/);
    assert.match(text, /Not affiliated with Bungie/);
    assert.doesNotMatch(M.characterLine({ cls: 'Titan', power: 550, played: Date.now() - DAY, minutes: 60 }), /back then/);
});

test('a title that came back every season is one title', () => {
    const records = { 1: { state: 1 }, 2: { state: 4 }, 3: { state: 1 }, 9: { completedCount: 1 } };
    assert.deepEqual(C.sealsOf({ profileRecords: { data: { records } } }, [['1', 'Conqueror', null], ['2', 'Conqueror', null], ['3', 'Conqueror', '9']]), [{ title: 'Conqueror', gilded: 1 }]);
});

test('private and missing parts are said in words', () => {
    const closed = C.shapeProfile({ profile: { privacy: 2 }, characters: { privacy: 2 }, profileRecords: { privacy: 2 } }, F.NAMES.seals);
    const text = textOf(M.profileMessage(GUILD, who, closed));
    assert.match(text, /keeps their characters private/);
    assert.match(text, /keeps their triumphs private/);
    assert.match(textOf(M.profileMessage(GUILD, who, C.shapeProfile({}, []))), /shows no characters[\s\S]*did not send them/);
    assert.match(textOf(M.loadoutMessage(GUILD, who, { id: '1', cls: 'Titan', minutes: 0 }, C.shapeEquipment({ characterEquipment: { privacy: 2 } }, {}))), /equipment private/);
});

test('numbers: K/D is kills divided by deaths, whatever Bungie displays', async () => {
    const text = textOf(M.numbersMessage(GUILD, who, 'pvp', await C.numbersOf(who, 'pvp')));
    assert.match(text, /Matches: 60, won 33 \(55%\)/);
    assert.match(text, /Kills per death: \*\*1\.20\*\* \(600 kills, 500 deaths\)/);
    assert.match(textOf(M.numbersMessage(GUILD, who, 'pve', await C.numbersOf(who, 'pve'))), /Activities: 100 started, 80 finished/);
    const calls = use();
    assert.match(textOf(M.numbersMessage(GUILD, who, 'trials', await C.numbersOf(who, 'trials'))), /Trials of Osiris\nBungie counted nothing there/);
    assert.match(calls[0].path, /\/Character\/0\/Stats\/\?groups=General&periodType=AllTime&modes=84$/);
});

test('clears: every version of a raid and deleted characters count, unknown activities and visits do not', async () => {
    const c = await C.clearsOf(who);
    assert.deepEqual(c, { raids: [{ name: 'Glass Vault', clears: 6, fastest: 2_500_000 }], dungeons: [{ name: 'Deep Pit', clears: 1, fastest: null }] });
    const text = textOf(M.clearsMessage(GUILD, who, 'raids', c.raids, await C.historyOf(who, 'raids')));
    assert.match(text, /\*\*6 clears\*\* in 1 raid\./);
    assert.match(text, /fastest 41:40/);
    assert.match(text, /Glass Vault, finished after 1:01:01\n<t:\d+:R>: Glass Vault, not finished/);
    D._useNames({}); B._reset();
    await assert.rejects(C.clearsOf(who), { kind: 'names', message: /still being loaded/ });
});

test('weapons that came back are one, and equipment is in the order of the game', async () => {
    const weapons = await C.weaponsOf(who);
    assert.deepEqual(weapons, [{ name: 'Good Rifle', kind: 'Hand Cannon', kills: 120, precision: 60 }]);
    assert.match(textOf(M.weaponsMessage(GUILD, who, weapons)), /1\. \*\*Good Rifle\*\* \(Hand Cannon\): 120 kills, 50% precision/);
    const worn = await C.equipmentOf(who);
    assert.deepEqual(worn.characters[F.WARLOCK].map((i) => i.place), ['Subclass', 'Kinetic', 'Helmet']);
    const text = textOf(M.loadoutMessage(GUILD, who, (await C.profileOf(who)).characters[0], worn));
    assert.match(text, /Subclass: \*\*Sunbreaker\*\*\nKinetic: \*\*Good Rifle\*\* \(Hand Cannon\), 1,800\nHelmet: \*\*Odd Hat\*\* \(exotic Helmet\)/);
});

// ── definitions ─────────────────────────────────────────────────────────────────────────────

test('names out of the definitions', () => {
    const called = (name) => ({ displayProperties: { name } });
    const d = distill({
        activities: {
            1: { ...called('Glass Vault: Master'), originalDisplayProperties: { name: 'Glass Vault' }, activityTypeHash: 2043403989, activityModeTypes: [82] },
            2: { ...called('Deep Pit'), activityTypeHash: 1, activityModeTypes: [82, 7] }, 3: { ...called('A Strike'), activityTypeHash: 1 },
            4: { ...called('Featured: Argos: The Pantheon'), activityTypeHash: 2043403989 }, 5: { ...called(''), activityTypeHash: 2043403989 },
            6: { ...called('Featured Encore: Warpriest: Somebody'), activityTypeHash: 2043403989 },
        },
        items: { 1: { ...called('Gun'), itemType: 3, itemTypeDisplayName: 'Bow', inventory: { tierType: 6 } }, 2: { ...called('Mod'), itemType: 19 } },
        vendors: { 2190858386: { itemList: [{ itemHash: 1, currencies: [{ itemHash: 9 }] }] }, 7: { itemList: [{ itemHash: 5 }] } },
        records: {
            1: { titleInfo: { hasTitle: true, titlesByGender: { Male: 'Seeker' }, gildingTrackingRecordHash: 2 } },
            2: { forTitleGilding: true, titleInfo: { hasTitle: true, titlesByGender: { Male: 'Seeker' } } }, 3: { titleInfo: { hasTitle: false } },
        },
    });
    assert.deepEqual(d.raids, { 1: 'Glass Vault', 4: 'The Pantheon', 6: 'The Pantheon' });
    assert.deepEqual(d.dungeons, { 2: 'Deep Pit' });
    assert.deepEqual(d.items, { 1: ['Gun', 'Bow', 6] });
    assert.deepEqual(d.seals, [['1', 'Seeker', '2']]);
    assert.deepEqual(Object.keys(d.wares), ['1', '9'], 'what Xûr can have and what he takes, of no other vendor');
});

test('the file is made once for a version, and a file that is there is read', async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'destiny-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const files = Object.fromEntries(['DestinyActivityDefinition', 'DestinyRecordDefinition', 'DestinyMilestoneDefinition', 'DestinyVendorDefinition', 'DestinyInventoryItemLiteDefinition']
        .map((n) => [n, `/common/destiny2_content/json/en/${n}.json`]));
    use(() => ({ response: { version: 'v1', jsonWorldComponentContentPaths: { en: files } } }));
    const made = [];
    const make = async (input, out) => { made.push(input); fs.writeFileSync(out, JSON.stringify({ version: input.version, raids: { 1: 'R' } })); };
    assert.equal(await D.refreshDefinitions({ folder, make }), 'made');
    assert.equal(await D.refreshDefinitions({ folder, make }), 'same');
    assert.equal(made.length, 1);
    assert.deepEqual(made[0].files, files);
    D._useNames(null);
    assert.deepEqual((await D.names({ folder })).raids, { 1: 'R' });
    D._useNames(null);
    assert.equal((await D.names({ folder: path.join(folder, 'nothing') })).version, null);
});

// ── clans ───────────────────────────────────────────────────────────────────────────────────

test('what a clan can be called', () => {
    assert.deepEqual(K.parseClan('4123456'), { id: '4123456' });
    for (const url of ['https://www.bungie.net/en/ClanV2?groupid=4123456', 'https://www.bungie.net/7/en/Clan/Profile/4123456', 'https://bungie.net/en/ClanV2/Index?x=1&groupId=4123456']) {
        assert.deepEqual(K.parseClan(url), { id: '4123456' }, url);
    }
    assert.deepEqual(K.parseClan('My 2 Clan'), { name: 'My 2 Clan' });
    assert.equal(K.parseClan('https://example.org/1234'), null);
    assert.equal(K.parseClan(' '), null);
});

test('a group that is no clan is none', async () => {
    use(() => ({ response: { detail: { ...F.CLAN.detail, groupType: 0 } } }));
    await assert.rejects(K.findClan('123'), { message: /no clan with that name/ });
    use(() => F.refusal(404, 686));
    await assert.rejects(K.findClan('Unknown Clan'), { message: /no clan with that name/ });
});

test('members over two pages, and half an answer is not complete', async () => {
    const many = Array.from({ length: 50 }, (_, i) => F.member(i));
    use((p) => ({ response: { results: p.endsWith('=1') ? many : [F.member(51)], totalResults: 51, hasMore: p.endsWith('=1'), useTotalResults: true } }));
    const all = await K.membersOf('1');
    assert.deepEqual([all.members.length, all.complete], [51, true]);
    use(() => ({ response: { results: [F.member(1)], totalResults: 51, hasMore: false, useTotalResults: true } }));
    assert.equal((await K.membersOf('2')).complete, false);
    use(() => ({ response: { results: [], totalResults: 0 } }));
    assert.equal((await K.membersOf('3')).complete, false);
});

test('whether a list is whole says hasMore, not the size of a page nor a total that is a guess', async () => {
    use((p) => ({ response: { results: p.endsWith('=1') ? [F.member(1), F.member(2)] : [F.member(3)], totalResults: 2, hasMore: p.endsWith('=1'), useTotalResults: false } }));
    const short = await K.membersOf('1');
    assert.deepEqual([short.members.length, short.complete], [3, true], 'a short page is not the last one');
    use(() => ({ response: { results: [F.member(1)], hasMore: true, useTotalResults: false } }));
    assert.equal((await K.membersOf('2')).complete, false, 'it never ended');
    use(() => ({ response: { results: [F.member(1)] } }));
    assert.equal((await K.membersOf('3')).complete, false, 'it does not say');
    use(() => ({ response: { results: [F.member(1), { memberType: 2 }], totalResults: 2, hasMore: false, useTotalResults: true } }));
    const nameless = await K.membersOf('4');
    assert.deepEqual([nameless.members.length, nameless.complete], [1, true], 'a row without an account was sent, too');
});

test('joined, missing once, gone', () => {
    const now = [{ id: '1', name: 'A#1' }, { id: '3', name: 'New#3' }, { id: '5', name: 'Back#5' }];
    const before = [{ membership_id: '1', name: 'Old#1' }, { membership_id: '2', name: 'B#2' }, { membership_id: '4', name: 'D#4', missing_since: new Date() }, { membership_id: '5', name: 'Back#5', missing_since: new Date() }];
    const d = K.compareMembers(before, now);
    const ids = (l) => l.map((m) => m.id ?? m.membership_id);
    assert.deepEqual([ids(d.joined), ids(d.left), ids(d.missing), ids(d.back), ids(d.renamed)], [['3'], ['4'], ['2'], ['5'], ['1']]);
});

test('a clan as an answer: names cannot format or ping, and nothing is silent', async () => {
    const clan = await K.findClan('Sample Clan');
    const { members } = await K.membersOf(clan.id);
    const m = M.clanMessage(GUILD, clan, members, { others: ['Second'] });
    assert.match(textOf(m), /Sample Clan \[SMPL\]\nWe \\\*try\\\*\n3 members\.\nOther clans of this server: Second\.\nOnline now: 1\nGuardian 1#0001\nOffline: 2/);
    assert.match(textOf(m), /Guardian 1#0001 \(founder\)/);
    assert.deepEqual(m.allowedMentions, { parse: [] });
    assert.equal(m.flags, undefined);
    const change = M.clanChangeMessage(GUILD, { clan, joined: [{ name: '**x**#1' }, { name: 'y#2' }], left: [{ name: 'z#3' }] });
    assert.match(textOf(change), /2 joined the clan\n\\\*\\\*x\\\*\\\*#1\ny#2\nLeft the clan\nz#3/);
});

// ── the week ────────────────────────────────────────────────────────────────────────────────

test('the week is what most milestones say, or Tuesday 17:00 UTC', () => {
    const from = Date.UTC(2026, 0, 6, 17);
    assert.equal(W.weekOf(F.milestones(from), from + DAY).key, '2026-01-06');
    assert.equal(W.weekOf(F.milestones(from, 90), from + 10 * DAY).key, '2026-01-13');
    assert.equal(W.weekOf({}, from - 1).key, '2025-12-30');
    assert.equal(W.weekOf({}, from + 7 * HOUR).key, '2026-01-06');
});

test('after a reset, the old week is not the new one: there is none until Bungie names it', () => {
    const from = Date.UTC(2026, 0, 6, 17), old = F.milestones(from - 7 * DAY);
    assert.equal(W.weekOf(old, from + 3 * 60_000), null);
    assert.deepEqual(W.whatIsOn(old, F.NAMES, from + 3 * 60_000), []);
    assert.deepEqual(W.whatIsOn(F.milestones(from), F.NAMES, from - 60_000), [], 'nor what has not begun');
    assert.equal(W.weekOf(old, from + 7 * HOUR).key, '2026-01-06');
    assert.match(textOf(M.weeklyMessage(GUILD, { week: null, on: [] })), /has not named the new week yet/);
});

test('an event of seven days that starts on another day is no week', () => {
    const from = Date.UTC(2026, 0, 6, 17);
    const event = { milestoneHash: 9, startDate: new Date(from + 2 * DAY).toISOString(), endDate: new Date(from + 9 * DAY).toISOString() };
    assert.equal(W.weekOf({ 9: event, [F.M_RAID]: F.milestones(from)[F.M_RAID] }, from + 3 * DAY).key, '2026-01-06');
});

test('what is on: in Bungie\'s order, names once, nothing without a name', () => {
    const from = Date.UTC(2026, 0, 6, 17);
    const on = W.whatIsOn(F.milestones(from), F.NAMES, from + 1);
    assert.deepEqual(on.map((m) => [m.name, m.activities]), [['Glass Vault', ['Deep Pit']], ['Weekly Mission', ['A Strike']]]);
    const text = textOf(M.weeklyMessage(GUILD, { week: W.weekOf(F.milestones(from), from + 1), on }));
    assert.match(text, /next weekly reset is <t:1768323600:R>\.\n\n\*\*Glass Vault\*\*: Deep Pit\n\*\*Weekly Mission\*\*: A Strike/);
});

test('messages fit into Discord', () => {
    const clears = Array.from({ length: 200 }, (_, i) => ({ name: `Raid with a long name ${i}`, clears: 5, fastest: 1000 }));
    const e = M.clearsMessage(GUILD, who, 'raids', clears, []).embeds[0].toJSON();
    assert.ok(e.description.length <= 4096);
    assert.match(e.description, /and \d+ more$/);
    const members = Array.from({ length: 100 }, (_, i) => ({ name: `A quite long Guardian name ${i}#0001`, online: i % 2 === 0, rank: 2 }));
    for (const f of M.clanMessage(GUILD, { name: 'x' }, members).embeds[0].toJSON().fields) assert.ok(f.value.length <= 1024);
});

// ── /destiny ────────────────────────────────────────────────────────────────────────────────

async function say(sub, options = {}) {
    const out = [];
    await command.execute({
        guildId: GUILD, user: { id: ANN }, options: { getSubcommand: () => sub, getString: (n) => options[n] ?? null, getUser: (n) => options[n] ?? null, getBoolean: (n) => options[n] ?? null },
        reply: async (m) => out.push(m), deferReply: async () => {}, editReply: async (m) => out.push(m),
    });
    return out.at(-1).content ?? textOf(out.at(-1));
}

test('every subcommand answers', async () => {
    answers = (q) => {
        if (/FROM destiny_clans/.test(q)) return [[{ clan_id: F.CLAN_ID, name: 'Sample Clan' }]];
        if (/FROM `destiny_settings`/.test(q)) return [[{ enabled: 1, leaderboards_enabled: 1 }]];
        return /FROM destiny_links l[\s\S]*ORDER BY/.test(q) ? [[{ user_id: BOB, bungie_name: 'Bob_x#0001', value: '1.2345' }]] : null;
    };
    const player = 'Sample Guardian#42';
    for (const [sub, options, expected] of [
        ['profile', { player }, /Sample Guardian#0042[\s\S]*Clan: Sample Clan \[SMPL\]/], ['stats', { player, mode: 'pvp' }, /Crucible, everything/],
        ['clears', { player, kind: 'dungeons' }, /1 clear\*\* in 1 dungeon/], ['weapons', { player }, /Good Rifle/], ['loadout', { player }, /: Warlock/],
        ['loadout', { player, character: 'Hunter' }, /no such character/], ['clan', {}, /Online now: 1/], ['weekly', {}, /Destiny 2 this week/], ['xur', {}, /What Xûr has[\s\S]*Odd Hat/],
        ['leaderboard', { board: 'kd' }, /1\. <@800000000000000002> \(Bob\\_x#0001\): 1\.23[\s\S]*From 50 matches on\./],
        ['stats', { player, mode: 'nonsense' }, /no such part/], ['profile', { player: 'Nobody#1' }, /Nobody in Destiny 2/], ['profile', {}, /\/destiny link/],
        ['profile', { member: { id: BOB } }, /<@800000000000000002> has not linked/],
    ]) assert.match(await say(sub, options), expected, sub);
    const [board] = sql.find(([q]) => /FROM destiny_links l[\s\S]*ORDER BY/.test(q));
    assert.match(board, /opt_out_leaderboards = 1/);
    assert.match(board, /pvp_matches >= 50/);
});

test('without a key every answer says so, and unlinking still works', async () => {
    process.env.BUNGIE_API_KEY = '';
    for (const sub of ['link', 'profile', 'clan', 'leaderboard', 'weekly', 'xur']) assert.equal(await say(sub, { player: 'A#1' }), 'Destiny 2 is not set up on this bot yet.');
    answers = (q) => (/DELETE FROM destiny_links/.test(q) ? [{ affectedRows: 1 }] : null);
    assert.match(await say('unlink'), /^Removed\./);
});

test('maintenance is one sentence, not an error', async () => {
    use(() => F.refusal(503, 5));
    assert.match(await say('profile', { player: 'Sample Guardian#42' }), /^Bungie is doing maintenance/);
});

test('nothing of this may ever be sold: it says so where a paid plan would be added', () => {
    assert.match(fs.readFileSync(new URL('../core/destiny/bungie.js', import.meta.url), 'utf8').slice(0, 1200), /TERMS[\s\S]*Nothing here may ever be sold/);
});

// ── what a second reader found ──────────────────────────────────────────────────────────────

test('without the names of the game nothing false is said, and nothing of it is remembered', async () => {
    D._useNames({});
    const text = textOf(M.profileMessage(GUILD, who, await C.profileOf(who)));
    assert.match(text, /names of the titles are still being loaded/);
    assert.match(text, /Warlock/);
    for (const ask of [C.weaponsOf, C.equipmentOf, C.clearsOf]) await assert.rejects(ask(who), { kind: 'names' });
    await assert.rejects(W.thisWeek(), { kind: 'names' });
    await assert.rejects(X.xurNow(), { kind: 'names' });
    D._useNames(F.NAMES);
    assert.equal((await C.profileOf(who)).seals.length, 1);
    assert.equal((await C.weaponsOf(who)).length, 1);
});

test('who asks while the names are read waits for them', async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'destiny-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    fs.writeFileSync(path.join(folder, 'names-en.json'), JSON.stringify({ version: 'v', raids: {} }));
    D._useNames(null);
    assert.deepEqual((await Promise.all([D.names({ folder }), D.names({ folder }), D.names({ folder })])).map((n) => n.version), ['v', 'v', 'v']);
});

test('a version whose names cannot be made is tried again after an hour, then six, then a day; a new one at once', async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'destiny-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
    let version = 'v1', tries = 0;
    const en = Object.fromEntries(['DestinyActivityDefinition', 'DestinyRecordDefinition', 'DestinyMilestoneDefinition', 'DestinyVendorDefinition', 'DestinyInventoryItemLiteDefinition'].map((n) => [n, `/common/destiny2_content/json/en/${n}.json`]));
    use(() => ({ response: { version, jsonWorldComponentContentPaths: { en } } }));
    const make = async () => { tries++; throw new Error('out of memory'); };
    D._useNames(null);
    const look = () => D.refreshDefinitions({ folder, make }).catch(() => 'failed');
    const seen = [];
    for (const hours of [0, 0.5, 0.6, 5, 1.1, 23, 2]) { t.mock.timers.tick(hours * HOUR); D._useNames(null); seen.push(await look()); }   // _useNames(null): as after a restart
    assert.deepEqual(seen, ['failed', 'waiting', 'failed', 'waiting', 'failed', 'waiting', 'failed']);
    version = 'v2';
    assert.equal(await look(), 'failed');
    assert.equal(tries, 5);
});

test('one system of Bungie that is switched off stops only what needs it', async () => {
    const calls = use((p) => (p.startsWith('/GroupV2/') ? F.refusal(200, 5) : null));
    await assert.rejects(K.findClan('123'), { kind: 'off', message: /switched this part/ });
    await assert.rejects(K.membersOf('123'), { kind: 'off' });
    assert.equal(calls.length, 1, 'clans are not asked for again within a minute');
    assert.equal((await C.profileOf(who)).characters.length, 2);
});

test('names and mottos of strangers format nothing, link nowhere and are still readable', () => {
    const motto = '[Free Silver](https://bad.example/x) discord.gg/abc # big';
    const text = textOf(M.clanMessage(GUILD, { name: '[Clan](https://bad.example)', motto }, [{ name: '[x](https://bad.example)#1', online: true, rank: 'member' }]));
    assert.doesNotMatch(text, /https?:\/\/|discord\.gg\/|(?<!\\)\[(?:Free|Clan|x)/);
    assert.match(text, /Free Silver/);
    for (const m of [M.clanChangeMessage(GUILD, { clan: { name: 'c' }, joined: [{ name: 'https://bad.example' }], left: [] }), M.xurMessage(GUILD, { until: null, wares: [{ name: '[x](https://bad.example)', kind: null, cost: [] }] })]) assert.doesNotMatch(textOf(m), /https?:\/\//);
});

test('Nightfall and Gambit are several modes for Bungie: added up, the best of the best', async () => {
    const calls = use((p) => (p.includes('modes=16') ? { response: {
        nightfall: F.allTime({ activitiesEntered: 2, activitiesCleared: 1, kills: 10, deaths: 5, bestSingleGameKills: 9 }), scored_nightfall: F.allTime({ activitiesEntered: 8, activitiesCleared: 8, kills: 90, deaths: 15, bestSingleGameKills: 40 }), scored_heroicNightfall: {} } } : null));
    const n = await C.numbersOf(who, 'nightfall');
    assert.match(calls[0].path, /modes=16,17,46,47$/);
    assert.deepEqual([n.played, n.cleared, n.kills, n.kd, n.bestGame, n.won], [10, 9, 100, 5, 40, null]);
});

// ── Xûr ─────────────────────────────────────────────────────────────────────────────────────

test('Xûr: what he has and what it costs; an entry of his menu is nothing he sells', async () => {
    const xur = await X.xurNow();
    assert.deepEqual(xur.wares.map((w) => [w.name, w.cost]), [['Odd Hat', [{ name: 'Strange Coin', quantity: 41 }]], ['Good Rifle', []], ['Exotic Cipher', [{ name: 'Strange Coin', quantity: 23 }]]]);
    assert.match(textOf(M.xurMessage(GUILD, xur, { arrived: true })), /Xûr has arrived\nWhat he has changes <t:\d+:R>\.\n\n\*\*Odd Hat\*\* \(exotic Helmet\): 41 Strange Coin\n/);
});

test('Xûr away is said without promising a day; an answer that is none is said, too', async () => {
    use(() => ({ response: F.vendors(false) }));
    assert.match(await say('xur'), /not here right now\. Bungie does not say when/);
    for (const response of [null, {}, { vendors: { data: {} } }]) {
        B._reset();
        use(() => ({ response }));
        assert.match(await say('xur'), /does not say what Xûr has/);
    }
});

// ── signing in ──────────────────────────────────────────────────────────────────────────────

test('the sign-in is offered with an id, a key and https only', async () => {
    const was = process.env.DASHBOARD_URL;
    try {
        for (const [id, url, can] of [['', 'https://site.example', false], ['12345', 'https://site.example/', true], ['12345', 'http://site.example', false], ['x', 'https://site.example', false]]) {
            Object.assign(process.env, { BUNGIE_CLIENT_ID: id, DASHBOARD_URL: url });
            assert.equal(S.canSignIn(), can, `${id} ${url}`);
        }
        process.env.DASHBOARD_URL = 'https://site.example/';
        assert.equal(S.redirectUrl(), 'https://site.example/link/bungie/callback');
        process.env.BUNGIE_CLIENT_ID = '12345';
        assert.equal(S.authorizeUrl('abc'), 'https://www.bungie.net/en/oauth/authorize?client_id=12345&response_type=code&state=abc');
        const calls = use();
        assert.deepEqual(await S.whoSignedIn('the-code'), who);
        const [token, asked] = calls;
        assert.deepEqual([token.path, token.options.body, token.options.redirect], ['/App/OAuth/token/', 'grant_type=authorization_code&code=the-code&client_id=12345', 'manual']);
        assert.equal(token.options.headers.Authorization, undefined, 'a public client has nothing to authorize with');
        assert.deepEqual([asked.path, asked.options.headers.Authorization], ['/User/GetMembershipsForCurrentUser/', 'Bearer token-of-a-test']);
        assert.equal(calls.length, 2);

        for (const [answer, message] of [
            [{ status: 400, token: { error: 'invalid_grant', error_description: 'secret words' } }, /took too long or was used/],
            [{ status: 500, token: { error: 'server_error', error_description: 'NotFound (SQL Return Value: 1)' } }, /did not finish the sign-in/],
            [{ status: 200, token: {} }, /did not finish the sign-in/], [{ status: 502, token: null }, /did not finish the sign-in/],
        ]) {
            use((p) => (p.includes('token') ? answer : null));
            await assert.rejects(S.whoSignedIn('x'), (err) => message.test(err.message) && !/SQL|secret/.test(err.message));
        }
        B._reset();
        use((p) => (p.includes('GetMemberships') ? F.refusal(401, 99) : null));
        await assert.rejects(S.whoSignedIn('x'), { kind: 'failed' });
        use();
        assert.equal((await C.profileOf(who)).characters.length, 2, 'a token that is refused stops nobody else');
        use((p) => (p.includes('GetMemberships') ? { response: { destinyMemberships: [] } } : null));
        await assert.rejects(S.whoSignedIn('x'), { message: /no Destiny 2 account/ });
    } finally { delete process.env.BUNGIE_CLIENT_ID; if (was === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = was; }
});

test('/destiny link offers the sign-in as a button to our own page, with the server in it', async () => {
    Object.assign(process.env, { BUNGIE_CLIENT_ID: '12345', DASHBOARD_URL: 'https://site.example' });
    try {
        const out = [];
        await command.execute({ guildId: GUILD, user: { id: ANN }, options: { getSubcommand: () => 'link', getString: () => null, getBoolean: () => null }, deferReply: async () => {}, editReply: async (m) => out.push(m) });
        assert.equal(out[0].components[0].toJSON().components[0].url, `https://site.example/link/bungie?guild=${GUILD}`);
        assert.match(out[0].content, /keeps no access/);
    } finally { delete process.env.BUNGIE_CLIENT_ID; delete process.env.DASHBOARD_URL; }
});
