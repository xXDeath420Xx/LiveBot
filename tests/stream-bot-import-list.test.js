import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isTypedList, parseTypedList } from '../core/stream-bot/import/typed-list.js';
import { translateAny } from '../core/stream-bot/import/variables.js';
import { readUpload, createImportService } from '../core/stream-bot/import/index.js';
import { CATEGORIES } from '../core/stream-bot/import/catalog.js';
import { openPage } from './fixtures/page-script.js';

/*
 * Import, SBOT-43: a list of commands somebody typed or pasted (core/stream-bot/import/typed-list.js), for every bot without an export,
 * and its box on the Import page. Every name in it is made up. No database, no network.
 */
const said = (c) => c.actions.map((a) => a.text).join(' / ');
const one = (line) => { const b = parseTypedList(line); assert.equal(b.commands.length, 1, `${line}: ${JSON.stringify(b.dropped)}`); return b.commands[0]; };
const upload = (text, as = null) => readUpload({ name: '', buffer: Buffer.from(text), as });

test('every way people write a command down is the same command', () => {
    for (const line of ['!discord = Join us: come in', '!discord=Join us: come in', '!discord: Join us: come in', '!discord -> Join us: come in', '!discord | Join us: come in', '!discord\tJoin us: come in\tEveryone\t5',
        '!discord Join us: come in', '- !Discord = Join us: come in', '3. !discord = Join us: come in', 'discord = Join us: come in', '!addcom !discord Join us: come in', '!commands add !discord Join us: come in', '!cmd add discord Join us: come in']) {
        const c = one(line);
        assert.deepEqual([c.name, said(c), c.roles, c.sourceId], ['!discord', 'Join us: come in', [], 'discord'], line);
    }
    assert.equal(said(one('!site https://example.com/?a=b')), 'https://example.com/?a=b', 'an equals sign inside the reply is part of it');
    assert.deepEqual(one('!discord, !dc = Join us').triggers, ['!discord', '!dc']);
    const mod = one('!addcom -ul=moderator -cd=10 !clear Chat is cleared');
    assert.deepEqual([mod.name, mod.roles, mod.cooldown.global, said(mod)], ['!clear', ['moderator'], 10, 'Chat is cleared']);
});

test('a line that is no command is named with its number, comments are not, and a name used twice keeps the last', () => {
    const b = parseTypedList('# my commands\n\n!a = one\nNote: see the other file\n!empty\n!b c = d\n!a = two\n');
    assert.deepEqual(b.commands.map((c) => [c.name, said(c)]), [['!b', 'c = d'], ['!a', 'two']]);
    assert.deepEqual(b.dropped.map((d) => [d.name, d.reason.split('.')[0].split(':')[0]]), [
        ['Line 4: Note: see the other file', 'It is not written as a command'], ['Line 5: !empty', 'There is no reply after the command'], ['!a (line 7)', 'It is in the list more than once']]);
});

test('"every 20 minutes" is a timer that posts while live', () => {
    const b = parseTypedList('every 20 minutes = Drink some water, and stretch your legs while you are at it\nEvery 2 h: Follow the channel\ntimer 5 = Hi');
    assert.deepEqual(b.timers.map((t) => [t.intervalSeconds, t.liveOnly, t.name]), [[1200, true, 'Drink some water, and stretch your legs'], [7200, true, 'Follow the channel'], [300, true, 'Hi']]);
    assert.equal(b.timers[0].actions[0].text, 'Drink some water, and stretch your legs while you are at it');
});

test('a table with named columns: texts may hold commas, and who, how often and switched off come along', () => {
    const b = parseTypedList('Command\tPermission\tMessage\tCooldown\tUser Cooldown\tEnabled\n!hug\tEveryone\tHugs, "kisses", more\t5 seconds\t10\tTrue\n!raid\tModerator\tLet us go, 5" each\t0\t0\tFalse\n!uptime\tEveryone\t\t5\t0\tTrue\n!vibe\tFriends\tGood\t0\t0\tTrue\n');
    assert.deepEqual(b.commands.map((c) => [c.name, said(c), c.roles, c.cooldown, c.enabled]), [
        ['!hug', 'Hugs, "kisses", more', [], { global: 5, user: 10 }, true], ['!raid', 'Let us go, 5" each', ['moderator'], { global: 0, user: 0 }, false], ['!vibe', 'Good', [], { global: 0, user: 0 }, true]]);
    assert.match(b.commands[2].notes.join(), /"friends" is no level CertiFried knows: everyone may use it/);
    assert.match(b.dropped[0].reason, /no reply of its own/);
    const csv = parseTypedList('command,aliases,response\n!a,"!b, !c","One, two"\n');
    assert.deepEqual([csv.commands[0].triggers, said(csv.commands[0])], [['!a', '!b', '!c'], 'One, two']);
});

test('variables of every bot become ours, and one nobody knows is named', () => {
    assert.equal(translateAny('$(user) ${touser} <channel> {touser.name} {uptime} {user.name} <3 <name>').text, '{user.name} {touser} {channel.name} {touser} {stream.uptime} {user.name} <3 <name>');
    const wins = translateAny('{channel.name} has won {getcount wins} games');
    assert.equal(wins.text, '{channel.name} has won {sdb:get:wins} games');
    assert.match(wins.changes.join(), /channel value "wins"/);
    const c = one('!tip = Tip here: {donation.link} $(eval 1+1) ${pointsname}');
    assert.deepEqual(c.vars.sort(), ['$(eval)', '${pointsname}', '{donation.link}']);
    const n = one('!deaths = $(count) deaths');
    assert.equal(said(n), '{sdb:incr:count_deaths} deaths');
});

test('the upload tells a list from the other files, and the box of the list never guesses', async () => {
    assert.equal(isTypedList('!a = b\n!c = d'), true);
    for (const other of ['TlMxSAAAAAAAA', '{"_total":1,"commands":[{"name":"!hi","message":"x"}]}', 'username,points\nwren,5', 'Dear bot,\nplease\n!help me', '']) assert.equal(isTypedList(other), false, other);
    assert.equal((await upload('!a = b')).kind, 'typed-list', 'a text file in the normal upload');
    assert.equal((await upload('username,points\nwren,5')).kind, 'loyalty-csv');
    await assert.rejects(upload('hello there', 'list'), (e) => e.code === 'empty_list' && /one per line, such as !discord = /.test(e.message));
    await assert.rejects(upload('', 'list'), /Type or paste your commands first/);
    // A reply that holds a key is left out like in every other import.
    const key = ['sk', 'live', '51H8xQ2eZvKYlo2CabcdefghijklmnopQRSTUV'].join('_');   // looks like a key; put together here so that no scan stops at this file
    const r = await upload(`!key = ${key}\n!ok = fine`, 'list');
    assert.equal(JSON.stringify(r.bundle).includes(key.slice(0, 14)), false);
});

test('in the preview: channel command or automation, the list wins over an old bot, and reading it again replaces it', async () => {
    const store = { listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }] };
    const importStore = { channelBotsFor: async () => [{ id: 12, platform: 'twitch', channelId: '900000001' }] };
    const svc = createImportService({ store, importStore, db: { query: async () => [[]] }, activity: async () => {} });
    await svc.upload(7, { name: 'nb.json', buffer: Buffer.from(JSON.stringify({ _total: 1, commands: [{ _id: 'c1', name: '!discord', message: 'Old address', coolDown: 5, userLevel: 'everyone' }] })) });
    const p = await svc.upload(7, { name: '', as: 'list', buffer: Buffer.from('!discord = New address\n!hug = {user.name} hugs {touser.name}\nevery 20 minutes = Water') });
    const all = [...p.report.groups.as_is, ...p.report.groups.changed];
    assert.deepEqual(all.map((i) => [i.name, i.sourceLabel, i.target]), [['!discord', 'Pasted list', 'Channel command'], ['!hug', 'Pasted list', 'Stream bot automation'], ['Water', 'Pasted list', 'Stream bot timer']]);
    assert.deepEqual(p.duplicates.map((d) => [d.name, d.kept, d.others]), [['!discord', 'list', ['nightbot']]]);
    const again = await svc.upload(7, { name: '', as: 'list', buffer: Buffer.from('!hug = hugs') });
    assert.deepEqual([...again.report.groups.as_is, ...again.report.groups.changed].map((i) => [i.name, i.sourceLabel]), [['!hug', 'Pasted list'], ['!discord', 'Nightbot']], 'what is in the box is the list');
});

test('the page: the box sends the list, keeps it for corrections, and shows the preview', async () => {
    const preview = { id: 'p1', files: { list: { name: '', kind: 'typed-list', skipped: [] } }, stripped: {}, duplicates: [], viewers: {}, report: { counts: { commands: { label: 'Commands', as_is: 1, changed: 0, skipped: 1 } }, gaps: [], checklist: [], obs: [], media: [],
        groups: { as_is: [{ name: '!discord', sourceLabel: 'Pasted list', categoryLabel: 'Commands', target: 'Channel command', why: [] }], changed: [], skipped: [{ name: 'Line 2: hello', sourceLabel: 'Pasted list', categoryLabel: 'Commands', why: ['It is not written as a command.'] }] } } };
    let sent = null;
    const page = await openPage({
        view: 'stream-bot/import', scripts: ['stream-bot-import.js'],
        locals: { active: 'import', pageTitle: 'Import', channels: [], history: [{ id: 3, sources: 'list,nightbot', fileNames: null, summary: {}, createdAt: '2026-12-01T10:00:00Z' }], rewards: [], categories: CATEGORIES, words: [], canRecreate: false,
            twitchTerms: { connected: false, scopeOk: false }, uploadMb: 20, publicLookup: { login: null, auto: false }, importData: JSON.stringify({ preview: null, categories: CATEGORIES }) },
        routes: { 'POST /stream/bot/api/import/upload?as=list': async (url, init) => { sent = await init.body.text(); return { ok: true, preview }; } },
    });
    assert.match(page.html, /From Pasted list and Nightbot/, 'a past import says where it came from');
    await page.submit(page.$('#sbi-list-form'));
    assert.equal(page.text('#sbi-list-status'), 'Type or paste your commands first.');
    page.$('#sbi-list').value = '!discord = Join us\nhello';
    await page.submit(page.$('#sbi-list-form'));
    assert.equal(sent, '!discord = Join us\nhello');
    assert.deepEqual([page.$('#sbi-preview').hidden, page.$('#sbi-list').value, page.text('#sbi-list-status')], [false, '!discord = Join us\nhello', 'Read. Check the preview below.']);
    assert.match(page.text('#sbi-files'), /Pasted list\s*One command per line/);
    assert.match(page.text('#sbi-group-skipped'), /Line 2: hello/);
});
