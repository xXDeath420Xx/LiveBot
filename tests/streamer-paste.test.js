import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * "Paste a list" on the Streamers page: how the lines are read (core/streamer-paste.js), what Check says about each and what Add
 * does (core/streamer-add.js), and that one streamer and a whole list go onto the list the same way. No database and no platform is
 * asked: every lookup and every query is handed in.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { parsePastedStreamers, channelFromLink, validName, streamerKey, PASTE_PLATFORMS } = await import('../core/streamer-paste.js');
const { addStreamerToServer, whereOnList, lookUp, checkPasted, addPasted, sayStatus, WINDOW, LIVE_NOW } = await import('../core/streamer-add.js');
after(async () => { await pool.end().catch(() => {}); });

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const GUILD = '100000000000000001';
const CHANNEL = '100000000000000002';
const flat = (q) => String(q).replace(/\s+/g, ' ').trim();
const parse = (text, platform) => parsePastedStreamers(text, platform).entries;
const brief = (e) => (e.status === 'ok' ? `${e.platform}:${e.name}` : e.status);

// ── reading the lines ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('a bare name belongs to the chosen platform, a link says its own', () => {
    assert.deepEqual(parse('first_name\nhttps://kick.com/second-name\nyoutube.com/@ThirdName', 'twitch').map(brief),
        ['twitch:first_name', 'kick:second-name', 'youtube:ThirdName']);
    assert.deepEqual(parse('first_name', 'kick').map(brief), ['kick:first_name']);
    assert.deepEqual(parse('first_name', 'nonsense').map(brief), ['twitch:first_name'], 'an unknown platform is Twitch');
    assert.deepEqual(parse('first_name', 'constructor').map(brief), ['twitch:first_name']);
    assert.deepEqual(PASTE_PLATFORMS, ['twitch', 'youtube', 'kick', 'tiktok'], 'the platforms of the Add a streamer window');
});

test('the links of every platform, with and without the scheme, www, a trailing slash or a query', () => {
    const lines = [
        'https://www.twitch.tv/Some_Name/', 'twitch.tv/some_name2', 'http://m.twitch.tv/some_name3?tab=about', 'https://twitch.tv/some_name4/videos',
        'kick.com/kick-name', 'https://www.kick.com/kick_name2/',
        'https://www.youtube.com/@Handle.One', 'youtube.com/@handle-two/live', 'https://youtube.com/channel/UC' + 'a'.repeat(22),
        'https://www.tiktok.com/@tik.name?lang=en', 'tiktok.com/@tikname2/',
    ];
    assert.deepEqual(parse(lines.join('\n')).map(brief), [
        'twitch:Some_Name', 'twitch:some_name2', 'twitch:some_name3', 'twitch:some_name4',
        'kick:kick-name', 'kick:kick_name2',
        'youtube:Handle.One', 'youtube:handle-two', 'youtube:UC' + 'a'.repeat(22),
        'tiktok:tik.name', 'tiktok:tikname2',
    ]);
});

test('what a copied list carries along is ignored: bullets, numbers, @, commas, quotes, spaces, empty lines, a byte order mark', () => {
    const text = '\uFEFF  - name_one \r\n* name_two,\r\n• name_three\n1. name_four\n2) name_five\n(3) name_six\n@name_seven\n"name_eight";\n\n   \n\t\n> name_nine\n[x] name_ten\n\u200Bname_eleven\u00A0\n';
    assert.deepEqual(parse(text).map(brief), ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'].map((n) => `twitch:name_${n}`));
    assert.deepEqual(parse(text).map((e) => e.line), [1, 2, 3, 4, 5, 6, 7, 8, 12, 13, 14], 'the line numbers are the ones of what was pasted');
});

test('a number that is a name stays a name', () => {
    assert.deepEqual(parse('12345\n1. 67890').map(brief), ['twitch:12345', 'twitch:67890']);
});

test('the row of a table: the link in it counts, else its first cell; a heading row is not a streamer', () => {
    const text = [
        'Streamer\tChannel\tRole',
        'name_one\t#live\t@Live',
        'name_two | #live | @Live',
        '| name_three | #alerts |',
        'name_four,#live,123',
        'name_five    #live    @Live',
        'Display Name\thttps://twitch.tv/name_six\t#live',
        'name_seven #live @Live 42',
        'Name, Platform',
        'name',
    ].join('\n');
    assert.deepEqual(parse(text).map(brief), ['bad', 'twitch:name_one', 'twitch:name_two', 'twitch:name_three', 'twitch:name_four', 'twitch:name_five',
        'twitch:name_six', 'twitch:name_seven', 'bad', 'twitch:name']);
    assert.match(parse(text)[0].reason, /heading/);
});

test('a platform written before the name is taken at its word', () => {
    assert.deepEqual(parse('kick: name_one\nTwitch name_two\nyoutube\t@NameThree\ntiktok:name.four\nyt @NameFive', 'twitch').map(brief),
        ['kick:name_one', 'twitch:name_two', 'youtube:NameThree', 'tiktok:name.four', 'youtube:NameFive']);
    assert.deepEqual(parse('twitch', 'twitch').map(brief), ['twitch:twitch'], 'the word alone is a name');
});

test('links chat programs write: <link> and [name](link)', () => {
    assert.deepEqual(parse('<https://twitch.tv/name_one>\n[Some Name](https://kick.com/name_two)\n- [x](https://www.youtube.com/@NameThree)').map(brief),
        ['twitch:name_one', 'kick:name_two', 'youtube:NameThree']);
});

test('the same streamer twice is said once, whatever the case or the way it was written', () => {
    const entries = parse('Name_One\nname_one\nhttps://twitch.tv/NAME_ONE\nkick.com/name_one\n@name_one');
    assert.deepEqual(entries.map(brief), ['twitch:Name_One', 'duplicate', 'duplicate', 'kick:name_one', 'duplicate']);
    assert.deepEqual(entries.filter((e) => e.status === 'duplicate').map((e) => e.firstLine), [1, 1, 1]);
    const uc = 'UC' + 'a'.repeat(22);
    assert.notEqual(streamerKey('youtube', uc), streamerKey('youtube', 'UC' + 'A'.repeat(22)), 'the code of a YouTube channel is told apart by case');
    assert.equal(streamerKey('youtube', 'Handle'), streamerKey('youtube', 'handle'));
});

test('a line that names nobody says why', () => {
    const why = (line, platform) => { const [e] = parse(line, platform); assert.equal(e.status, 'bad', line); return e.reason; };
    assert.match(why('Some Display Name'), /More than one word/);
    assert.match(why('abc'), /4 to 25/);
    assert.match(why('x'.repeat(26)), /4 to 25/);
    assert.match(why('name-with-dash'), /4 to 25/);
    assert.match(why('https://twitch.tv/directory'), /page of Twitch/);
    assert.match(why('https://www.twitch.tv/videos/123456'), /page of Twitch/);
    assert.match(why('https://kick.com/categories'), /page of Kick/);
    assert.match(why('https://youtu.be/abcdefghijk'), /video/);
    assert.match(why('https://www.youtube.com/watch?v=abcdefghijk'), /video/);
    assert.match(why('https://www.youtube.com/c/OldName'), /@handle/);
    assert.match(why('https://www.tiktok.com/discover'), /@name/);
    assert.match(why('https://example.org/somebody'), /not a link to a Twitch, Kick, YouTube or TikTok channel/);
    assert.match(why('https://www.facebook.com/somebody'), /not a link to/, 'a platform this bot does not follow');
    assert.match(why('日本語の名前'), /4 to 25/);
    assert.ok(why('some name', 'youtube'));
});

test('a platform whose alerts are paused takes no new streamers, as in Add a streamer', async () => {
    const { pausedPlatformText } = await import('../core/paused-platforms.js');
    const [e] = parse('https://rumble.com/c/somebody');
    assert.equal(e.status, 'bad');
    if (pausedPlatformText('rumble')) assert.equal(e.reason, pausedPlatformText('rumble'));
    for (const p of PASTE_PLATFORMS) {
        const [line] = parse('some_name', p);
        assert.equal(line.status, pausedPlatformText(p) ? 'bad' : 'ok', p);
    }
});

test('an address that only looks like a platform is not one', () => {
    const lines = [
        'https://twitch.tv@example.org/some_name', 'https://twitch.tv.example.org/some_name', 'https://example.org/twitch.tv/some_name',
        'https://nottwitch.tv/some_name', 'https://example.org/?next=https://kick.com/some_name', 'ftp://twitch.tv/some_name',
        'javascript:alert(1)', 'data:text/html,some_name', 'https://twitch.tv/some_name%00', '//twitch.tv/some_name?',
        'https://kick.com/', 'https://twitch.tv', 'https://', 'http://[::1', '@', '@@@', '....', '-', '|||',
        'https://constructor/some_name', 'https://__proto__.com/some_name', 'https://tostring.com/some_name',
    ];
    for (const line of lines) {
        const entries = parse(line);
        assert.ok(entries.every((e) => e.status === 'bad' && typeof e.reason === 'string' && e.reason.length > 10), `${line} -> ${JSON.stringify(entries)}`);
    }
    assert.equal(channelFromLink('some_name'), null, 'a bare name is no link');
    assert.equal(channelFromLink('https://twitch.tv@example.org/some_name').platform, undefined);
});

test('words every object knows are not platforms', () => {
    for (const line of ['__proto__ some_name', 'constructor: some_name', 'toString some_name', 'hasOwnProperty\tsome_name', 'constructor:some_name', 'valueOf some_name #live']) {
        const entries = parse(line);
        for (const e of entries) {
            assert.ok(['ok', 'bad'].includes(e.status));
            if (e.status === 'ok') assert.equal(e.platform, 'twitch', line);
            else assert.equal(typeof e.reason, 'string', line);
        }
    }
    assert.deepEqual(parse('__proto__\nconstructor').map(brief), ['twitch:__proto__', 'twitch:constructor'], 'they can be names: the lookup says whether there is such a channel');
});

test('hostile and broken input never becomes a name, and never takes long', () => {
    const nasty = [
        '<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', '${process.env.SECRET}', '{{7*7}}',
        '../../etc/passwd', 'name\u0000null', 'na\u202Eme_rtl', 'name\u0007bell', '\u{1F600}\u{1F600}\u{1F600}\u{1F600}', '%00%00%00%00', 'a'.repeat(100_000),
        'https://twitch.tv/' + 'a'.repeat(5000), ' '.repeat(5000), '\t|\t|\t|', ','.repeat(500), '[](', '[[[[[[', '))))))', '<<<<<<>>>>>>',
        'name_ok\u2028name_two', '1.', '1)', '(1)', '0', '-1',
    ];
    const entries = parse(nasty.join('\n'));
    assert.deepEqual(entries.filter((e) => e.status !== 'bad'), []);
    for (const e of entries) {
        assert.ok(e.text.length <= 120, 'what is shown of a line is short');
        assert.equal(typeof e.reason, 'string');
    }
    // A sentence somebody typed into the list: its first cell is tried as a name, and only that.
    const [quoted] = parse("some_name'; DROP TABLE subscriptions;--");
    assert.deepEqual([quoted.status, quoted.name], ['ok', 'some_name']);
    for (const junk of [null, undefined, 42, {}, []]) assert.deepEqual(parsePastedStreamers(junk).entries.filter((e) => e.status === 'ok'), []);

    const many = Array.from({ length: 20_000 }, (_, i) => (i % 3 ? `name_${i}` : `https://twitch.tv/name_${i} #live @role`)).join('\n');
    const t0 = Date.now();
    const big = parse(many);
    assert.equal(big.length, 20_000);
    assert.ok(big.every((e) => e.status === 'ok'));
    assert.ok(Date.now() - t0 < 5000, `20 000 lines read in ${Date.now() - t0} ms`);
    const t1 = Date.now();
    parse(('- ' + 'a '.repeat(2000) + '\n').repeat(200) + '(((('.repeat(20_000) + '\n' + '1. '.repeat(20_000) + '\n' + '[x] '.repeat(20_000) + '\n' + 'a.'.repeat(30_000) + '/');
    assert.ok(Date.now() - t1 < 5000, `lines made to be slow read in ${Date.now() - t1} ms`);
});

test('names are checked the way each platform writes them', () => {
    assert.ok(validName('twitch', 'abcd') && validName('twitch', 'a'.repeat(25)) && !validName('twitch', 'abc') && !validName('twitch', 'ab cd'));
    assert.ok(validName('kick', 'ab') && validName('kick', 'a-b_c') && !validName('kick', 'a.b'));
    assert.ok(validName('tiktok', 'a.b_c') && !validName('tiktok', 'a-b'));
    assert.ok(validName('youtube', 'Handle.One') && validName('youtube', 'UC' + 'a'.repeat(22)) && !validName('youtube', 'ab'));
    assert.ok(!validName('rumble', 'abcd') && !validName('twitch', null) && !validName('twitch', 42) && !validName('constructor', 'abcd'));
});

// ── one streamer onto the list ─────────────────────────────────────────────────────────────────────────────────────────────────

function fakeDb(subs = []) {
    const calls = [];
    return {
        calls, subs, failInsert: null,
        writes: () => calls.filter(([sql]) => !/^SELECT/.test(sql)),
        async execute(sql, params = []) {
            const s = flat(sql);
            calls.push([s, params]);
            if (/^SELECT subscription_id, paused, departed_at FROM subscriptions WHERE guild_id = \? AND streamer_id = \?/.test(s)) {
                return [subs.filter((x) => x.guild_id === params[0] && x.streamer_id === params[1])];
            }
            if (/^SELECT sub\.paused, sub\.departed_at FROM subscriptions sub JOIN streamers s/.test(s)) {
                return [subs.filter((x) => x.guild_id === params[0] && x.platform === params[1] && (x.platform_user_id === params[2] || x.username?.toLowerCase() === String(params[3]).toLowerCase()))];
            }
            if (/^INSERT INTO subscriptions/.test(s)) {
                if (this.failInsert) throw this.failInsert;
                subs.push({ subscription_id: 500 + subs.length, guild_id: params[0], streamer_id: params[1], paused: 0, departed_at: null });
                return [{ insertId: 500 + subs.length - 1, affectedRows: 1 }];
            }
            return [{ affectedRows: 1 }];
        },
    };
}
const identity = (id, name) => ({ platformUserId: String(id), canonicalUsername: name, profileImageUrl: null });
const idOf = new Map();
const upsert = async (_db, platform, who) => { const k = `${platform}:${who.platformUserId}`; if (!idOf.has(k)) idOf.set(k, 7000 + idOf.size); return idOf.get(k); };

test('a new streamer: the same row "Add a streamer" has always written, and the member only when one was given', async () => {
    const db = fakeDb();
    const links = [];
    const deps = { db, upsert, restartPaused: async () => assert.fail('nobody to start again'), link: async (l) => links.push(l) };
    const out = await addStreamerToServer({
        guildId: GUILD, platform: 'twitch', identity: identity(11, 'name_one'),
        settings: { channelId: CHANNEL, overrideNickname: 'Nick', customMessage: 'live', deleteOnEnd: 0, editOnEnd: 1 },
    }, deps);
    assert.equal(out.status, 'added');
    assert.equal(out.name, 'name_one');
    const [sql, params] = db.writes()[0];
    assert.equal(sql, 'INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, override_nickname, custom_message, delete_on_end, edit_on_end) VALUES (?, ?, ?, ?, ?, ?, ?)');
    assert.deepEqual(params, [GUILD, out.streamerId, CHANNEL, 'Nick', 'live', 0, 1]);
    assert.deepEqual(links, [], 'no member, no link');

    const withMember = await addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity(12, 'name_two'), discordUserId: '100000000000000009' }, deps);
    assert.deepEqual(links, [{ guildId: GUILD, streamerId: withMember.streamerId, userId: '100000000000000009', source: 'staff' }]);
    assert.deepEqual(db.writes()[1][1].slice(2), [null, null, null, 1, 0], 'nothing filled in: the server default channel, deleted when the stream ends');
});

test('a ping role is written only when one was chosen', async () => {
    const db = fakeDb();
    await addStreamerToServer({ guildId: GUILD, platform: 'kick', identity: identity(21, 'name_one'), settings: { channelId: CHANNEL, pingRoleId: 'everyone' } }, { db, upsert, link: async () => {} });
    assert.match(db.writes()[0][0], /^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id, .*, ping_role_id\) VALUES \(\?, \?, \?, \?, \?, \?, \?, \?\)$/);
    assert.equal(db.writes()[0][1].at(-1), 'everyone');
});

test('somebody on the list stays as they are', async () => {
    const sid = await upsert(null, 'twitch', identity(31, 'name_one'));
    const db = fakeDb([{ subscription_id: 1, guild_id: GUILD, streamer_id: sid, paused: 0, departed_at: null }]);
    const out = await addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity(31, 'name_one'), settings: { channelId: CHANNEL } },
        { db, upsert, restartPaused: async () => 0, link: async () => assert.fail('no link for somebody who is on the list') });
    assert.equal(out.status, 'on_list');
    assert.deepEqual(db.writes(), []);
});

test('somebody paused or removed: one streamer starts again with what was filled in, a list leaves them alone', async () => {
    const sid = await upsert(null, 'twitch', identity(41, 'name_one'));
    const row = { subscription_id: 9, guild_id: GUILD, streamer_id: sid, paused: 1, departed_at: null };
    const one = fakeDb([row]);
    const restarted = [];
    const out = await addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity(41, 'name_one'), settings: { channelId: CHANNEL } },
        { db: one, upsert, restartPaused: async (g, what) => { restarted.push([g, what]); return 1; }, link: async () => {} });
    assert.equal(out.status, 'restarted');
    assert.deepEqual(restarted, [[GUILD, { streamerId: sid }]]);
    assert.match(one.writes()[0][0], /^UPDATE subscriptions SET announcement_channel_id = COALESCE\(\?, announcement_channel_id\)/);
    assert.deepEqual(one.writes()[0][1], [CHANNEL, null, null, 9, GUILD]);

    const list = fakeDb([row, { ...row, subscription_id: 10, paused: 0, departed_at: new Date() }]);
    const left = await addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity(41, 'name_one'), restart: false },
        { db: list, upsert, restartPaused: async () => assert.fail('a list starts nobody again'), link: async () => {} });
    assert.equal(left.status, 'paused');
    assert.deepEqual(list.writes(), []);
});

test('two people adding the same streamer in the same second: the second is told they are on the list', async () => {
    const db = fakeDb();
    db.failInsert = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
    const out = await addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity(51, 'name_one') }, { db, upsert, link: async () => assert.fail('not linked') });
    assert.equal(out.status, 'on_list');
    db.failInsert = new Error('the database is away');
    await assert.rejects(addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity(52, 'name_two') }, { db, upsert, link: async () => {} }), /away/);
});

test('where an account stands on a list is read by its id or its name, and writes nothing', async () => {
    const db = fakeDb([
        { guild_id: GUILD, platform: 'twitch', platform_user_id: '61', username: 'old_name', paused: 0, departed_at: null },
        { guild_id: GUILD, platform: 'kick', platform_user_id: '62', username: 'kick_name', paused: 1, departed_at: null },
    ]);
    assert.equal(await whereOnList(GUILD, 'twitch', identity(61, 'new_name'), { db }), 'on_list', 'renamed on Twitch: still the same account');
    assert.equal(await whereOnList(GUILD, 'kick', identity(99, 'KICK_NAME'), { db }), 'paused');
    assert.equal(await whereOnList(GUILD, 'twitch', identity(63, 'nobody_here'), { db }), 'new');
    assert.equal(await whereOnList('100000000000000777', 'twitch', identity(61, 'old_name'), { db }), 'new', 'another server');
    assert.deepEqual(db.writes(), []);
});

// ── who the names are ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const want = (platform, name) => ({ platform, name, key: streamerKey(platform, name) });

test('Twitch names are asked a hundred at a time, and "no such channel" is not "no answer"', async () => {
    const names = Array.from({ length: 230 }, (_, i) => want('twitch', `Name_${i}`));
    const batches = [];
    const found = await lookUp(names, {
        twitchUsers: async (logins, { failed }) => {
            batches.push(logins.length);
            assert.ok(logins.every((l) => l === l.toLowerCase()), 'asked in lower case');
            if (batches.length === 2) { failed.push(...logins); return []; }            // the second call got no answer
            return logins.filter((l) => l !== 'name_7').map((l) => ({ id: `9${l.slice(5)}`, login: l, profile_image_url: 'p' }));
        },
        resolve: async () => assert.fail('Twitch names are not asked one by one'),
    });
    assert.deepEqual(batches, [100, 100, 30]);
    assert.equal(found.size, 230);
    assert.deepEqual(found.get('twitch:name_0'), { identity: { platformUserId: '90', canonicalUsername: 'name_0', profileImageUrl: 'p' } });
    assert.deepEqual(found.get('twitch:name_7'), { missing: true });
    assert.deepEqual(found.get('twitch:name_150'), { noAnswer: true });
    assert.ok(found.get('twitch:name_229').identity);

    const thrown = await lookUp([want('twitch', 'name_one')], { twitchUsers: async () => { throw new Error('away'); } });
    assert.deepEqual(thrown.get('twitch:name_one'), { noAnswer: true });
});

test('the Twitch lookup says which names got no answer, when it is asked to', () => {
    const src = read('utils/platforms/twitch.js');
    const fn = src.split('async function getTwitchUsers(usernames, { failed = null } = {})')[1].split('\n}\n')[0];
    assert.match(fn, /if \(!token\) failed\?\.push\(\.\.\.usernames\);/);
    assert.match(fn, /failed\?\.push\(\.\.\.chunk\);/);
    assert.match(fn, /maxPerRequest = 100/);
});

test('the other platforms are asked with the lookup of one streamer; a YouTube handle is asked about first', async () => {
    const asked = [];
    const found = await lookUp([want('kick', 'kick_one'), want('kick', 'kick_gone'), want('youtube', 'HandleHere'), want('youtube', 'HandleGone'), want('youtube', 'HandleUnsure'), want('tiktok', 'tik.one')], {
        twitchUsers: async () => assert.fail('no Twitch names'),
        resolve: async (platform, name) => { asked.push(`${platform}:${name}`); return name === 'kick_gone' ? null : identity(name, name); },
        youtubeId: async (handle) => (handle === 'HandleGone' ? null : handle === 'HandleUnsure' ? undefined : 'UC' + 'b'.repeat(22)),
    });
    assert.deepEqual(asked, ['kick:kick_one', 'kick:kick_gone', 'youtube:HandleHere', 'youtube:HandleUnsure', 'tiktok:tik.one'], 'a handle YouTube does not have is not kept');
    assert.deepEqual(found.get('kick:kick_gone'), { missing: true });
    assert.deepEqual(found.get('youtube:handlegone'), { missing: true });
    assert.equal(found.get('youtube:handlehere').unverified, undefined);
    assert.equal(found.get('youtube:handleunsure').unverified, true, 'YouTube gave no answer: said so, and still kept as Add a streamer keeps it');
    assert.equal(found.get('youtube:handleunsure').identity.canonicalUsername, 'HandleUnsure');
});

test('a slow platform does not hold a request past its time: the names not reached are asked again', async () => {
    let now = 0;
    const found = await lookUp([want('kick', 'kick_one'), want('kick', 'kick_two'), want('kick', 'kick_three')], {
        resolve: async (_p, name) => { now += 15_000; return identity(name, name); }, clock: () => now, until: 20_000,
    });
    assert.deepEqual([...found.keys()], ['kick:kick_one', 'kick:kick_two']);
});

// ── Check ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const twitchAll = async (logins) => logins.filter((l) => !l.startsWith('gone')).map((l) => ({ id: l === 'renamed_now' ? 'id-name_one' : `id-${l}`, login: l }));

test('Check says what would happen to every line, and changes nothing', async () => {
    const text = ['name_one', 'gone_name', 'on_the_list', 'paused_here', 'blocked_one', 'Some Display Name', 'NAME_ONE', 'renamed_now', 'live_name', 'kick.com/kick_away'].join('\n');
    const db = fakeDb([
        { guild_id: GUILD, platform: 'twitch', platform_user_id: 'id-on_the_list', username: 'on_the_list', paused: 0, departed_at: null },
        { guild_id: GUILD, platform: 'twitch', platform_user_id: 'id-paused_here', username: 'paused_here', paused: 0, departed_at: new Date() },
    ]);
    const out = await checkPasted({ guildId: GUILD, entries: parse(text) }, {
        db, twitchUsers: twitchAll,
        resolve: async () => null,
        blocked: async (guildId, who) => guildId === GUILD && who.username === 'blocked_one',
        live: async (channels) => new Map(channels.map((c) => [c.username, c.username === 'live_name' ? { title: 't' } : null])),
    });
    assert.deepEqual(out.lines.map((l) => [l.line, l.status]), [
        [1, 'new'], [2, 'not_found'], [3, 'on_list'], [4, 'paused'], [5, 'blocked'], [6, 'bad'], [7, 'duplicate'], [8, 'duplicate'], [9, 'new'], [10, 'not_found'],
    ]);
    assert.equal(out.total, 10);
    assert.equal(out.next, null);
    const line = (n) => out.lines.find((l) => l.line === n);
    assert.equal(line(1).say, 'Will be added');
    assert.equal(line(2).say, 'Not found on Twitch');
    assert.equal(line(10).say, 'Not found on Kick');
    assert.equal(line(3).say, 'Already on this list');
    assert.match(line(4).why, /Not changed/);
    assert.match(line(6).why, /More than one word/);
    assert.equal(line(7).why, 'Same as line 1.');
    assert.equal(line(8).why, 'Same account as line 1.', 'two names of one account are one streamer');
    assert.equal(line(9).live, true);
    assert.equal(line(9).why, LIVE_NOW, 'a streamer who is live is said before they are added');
    assert.equal(line(1).live, undefined);
    assert.deepEqual(db.writes(), [], 'Check reads only');
    for (const l of out.lines) assert.ok(typeof l.say === 'string' && l.say.length <= 40 && !/!/.test(l.say + (l.why || '')), l.say);
});

test('Check: a platform that gave no answer is not "not found", and nobody is said to be live without an answer', async () => {
    const out = await checkPasted({ guildId: GUILD, entries: parse('name_one\nname_two') }, {
        db: fakeDb(), blocked: async () => false,
        twitchUsers: async (logins, { failed }) => { failed.push('name_two'); return [{ id: '1', login: 'name_one' }]; },
        live: async () => { throw new Error('away'); },
    });
    assert.deepEqual(out.lines.map((l) => l.status), ['new', 'no_answer']);
    assert.deepEqual(sayStatus('no_answer', 'twitch'), { say: 'No answer from Twitch', why: 'Try again in a moment.' });
    assert.deepEqual(sayStatus('constructor', 'twitch'), { say: 'constructor' });
    assert.equal(out.lines[0].live, undefined);
});

test('Check: a long list is done a hundred names at a time, and says where to go on', async () => {
    const text = Array.from({ length: 250 }, (_, i) => (i === 100 ? 'not a name at all' : `name_${i}`)).join('\n');
    const entries = parse(text);
    const deps = { db: fakeDb(), blocked: async () => false, live: async () => new Map(), twitchUsers: async (logins) => { assert.ok(logins.length <= WINDOW); return twitchAll(logins); } };
    const seen = [];
    let from = 0;
    let rounds = 0;
    while (from !== null) {
        const out = await checkPasted({ guildId: GUILD, entries, from }, deps);
        seen.push(...out.lines.map((l) => l.line));
        from = out.next;
        assert.ok(++rounds < 10);
    }
    assert.equal(rounds, 3);
    assert.deepEqual(seen, Array.from({ length: 250 }, (_, i) => i + 1), 'every line once, in order');
    const junk = await checkPasted({ guildId: GUILD, entries, from: 'x' }, deps);
    assert.equal(junk.from, 0);
    const past = await checkPasted({ guildId: GUILD, entries, from: 9999 }, deps);
    assert.deepEqual([past.lines.length, past.next], [0, null]);
});

test('Check: names a slow platform did not reach are asked again from that line, not dropped', async () => {
    let now = 0;
    const entries = parse('kick.com/kick_one\nkick.com/kick_two\nkick.com/kick_three');
    const deps = { db: fakeDb(), blocked: async () => false, clock: () => now, budgetMs: 20_000, resolve: async (_p, name) => { now += 15_000; return identity(name, name); } };
    const first = await checkPasted({ guildId: GUILD, entries }, deps);
    assert.deepEqual([first.lines.map((l) => l.line), first.next], [[1, 2], 2]);
    const second = await checkPasted({ guildId: GUILD, entries, from: first.next }, deps);
    assert.deepEqual([second.lines.map((l) => l.line), second.next], [[3], null]);
});

// ── Add ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const item = (line, platform, name) => ({ line, platform, name, key: streamerKey(platform, name) });

test('Add: every streamer goes the way of "Add a streamer", with the settings of the list, and each line gets its answer', async () => {
    const added = [];
    const settings = { channelId: CHANNEL, pingRoleId: '100000000000000003', deleteOnEnd: 1, editOnEnd: 0 };
    const out = await addPasted({ guildId: GUILD, settings, items: [item(1, 'twitch', 'name_one'), item(2, 'twitch', 'gone_name'), item(3, 'twitch', 'blocked_one'), item(4, 'twitch', 'on_the_list'), item(5, 'twitch', 'breaks_here'), item(6, 'twitch', 'paused_here')] }, {
        twitchUsers: twitchAll,
        blocked: async (_g, who) => who.username === 'blocked_one',
        add: async (what) => {
            added.push(what);
            if (what.identity.canonicalUsername === 'breaks_here') throw new Error('the database is away');
            return { status: new Map([['on_the_list', 'on_list'], ['paused_here', 'paused']]).get(what.identity.canonicalUsername) || 'added', streamerId: 1, name: what.identity.canonicalUsername };
        },
    });
    assert.deepEqual(out.results.map((r) => [r.line, r.status, r.say]), [
        [1, 'added', 'Added'], [2, 'not_found', 'Not found on Twitch'], [3, 'blocked', 'Blocked here'], [4, 'on_list', 'Already on this list'],
        [5, 'failed', 'Not saved'], [6, 'paused', 'Paused or removed here'],
    ]);
    assert.equal(out.added, 1);
    assert.equal(out.next, null);
    assert.deepEqual(added.map((a) => a.identity.canonicalUsername), ['name_one', 'on_the_list', 'breaks_here', 'paused_here'], 'nobody blocked or not found is added');
    for (const a of added) {
        assert.equal(a.guildId, GUILD);
        assert.equal(a.settings, settings);
        assert.equal(a.restart, false, 'a list starts nobody again');
        assert.equal(a.discordUserId, undefined, 'a list links no member');
    }
});

test('Add: through the real add, a list of new names writes one row each and nothing else', async () => {
    const db = fakeDb();
    const out = await addPasted({ guildId: GUILD, settings: { channelId: CHANNEL, deleteOnEnd: 1, editOnEnd: 0 }, items: [item(1, 'twitch', 'list_one'), item(2, 'twitch', 'list_two'), item(3, 'twitch', 'LIST_ONE_again')] }, {
        db, upsert, blocked: async () => false, link: async () => assert.fail('no member'), restartPaused: async () => assert.fail('nobody started again'),
        twitchUsers: async (logins) => logins.map((l) => ({ id: l === 'list_one_again' ? 'id-list_one' : `id-${l}`, login: l })),
    });
    assert.deepEqual(out.results.map((r) => r.status), ['added', 'added', 'on_list'], 'a second name of an account just added is on the list by then');
    assert.equal(out.added, 2);
    assert.equal(db.writes().length, 2);
    assert.ok(db.writes().every(([sql, p]) => /^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id/.test(sql) && p[0] === GUILD && p[2] === CHANNEL));
});

test('Add: names not looked up in time are handed back, and nothing is added out of order', async () => {
    let now = 0;
    const added = [];
    const out = await addPasted({ guildId: GUILD, settings: {}, items: [item(1, 'kick', 'kick_one'), item(2, 'kick', 'kick_two'), item(3, 'kick', 'kick_three')] }, {
        blocked: async () => false, clock: () => now, budgetMs: 20_000,
        resolve: async (_p, name) => { now += 15_000; return identity(name, name); },
        add: async (what) => { added.push(what.identity.canonicalUsername); return { status: 'added', name: what.identity.canonicalUsername }; },
    });
    assert.deepEqual(added, ['kick_one', 'kick_two']);
    assert.equal(out.next, 2);
    assert.equal(out.added, 2);
});

// ── the page and its routes ────────────────────────────────────────────────────────────────────────────────────────────────────

const addHandler = () => read('dashboard/server.js').split("app.post('/manage/:guildId/add-streamer'")[1].split("app.post('/manage/:guildId/edit-consolidated-streamer'")[0];

test('nothing is posted from here: a streamer who is live gets their alert from the stream check, like one added by hand', () => {
    assert.doesNotMatch(read('core/streamer-add.js').replace(/\/\*[\s\S]*?\*\//g, ''), /requestAnnounceNow|announce-now/);
    assert.doesNotMatch(addHandler(), /requestAnnounceNow/, 'the same holds for one streamer');
});

test('"Add a streamer" and the list share the one way onto the list', () => {
    assert.match(addHandler(), /addStreamerToServer\(\{/);
    assert.doesNotMatch(addHandler(), /INSERT INTO subscriptions/, 'the form has no insert of its own any more');
    const routes = read('dashboard/routes/features/streaming.js');
    assert.match(routes, /router\.post\('\/:guildId\/streaming\/paste\/check', ensureAuth, ensureGuildPerms/);
    assert.match(routes, /router\.post\('\/:guildId\/streaming\/paste\/add', ensureAuth, ensureGuildPerms/);
    assert.doesNotMatch(routes, /INSERT INTO subscriptions/);
    const add = routes.split("streaming/paste/add'")[1];
    assert.match(add, /validName\(platform, name\)/, 'what the page sends is checked again');
    assert.match(add, /isTextBased/, 'the channel is one of this server');
    assert.match(add, /roles\.cache\.has\(pingRoleId\)/, 'the role is one of this server');
    assert.match(add, /raw\.length > WINDOW/);
});

test('the history: a check is no change, an add is one line that names who was added', () => {
    const list = /const NOT_A_CHANGE = new RegExp\([\s\S]*?\]\.join/.exec(read('core/dashboard-changes.js'))[0];
    assert.match(list, /'check'/);
    assert.doesNotMatch(list, /'add'|'paste'/);
    const add = read('dashboard/routes/features/streaming.js').split("streaming/paste/add'")[1];
    assert.match(add, /res\.locals\.changeLogged = true;/);
    assert.match(add, /res\.locals\.changeSummary = `Added \$\{added\} streamer/);
});

test('the window: its own ids, the two steps, and what was checked is what gets added', () => {
    const page = read('dashboard/views/partials/manage/streaming.ejs');
    assert.match(page, /id="cfk-paste-open" data-bs-toggle="modal" data-bs-target="#cfk-paste-modal">Paste a list<\/button>/);
    assert.match(page, /include\('partials\/manage\/paste-streamers', \{ guild, channels, roleOptions: stRoleOpts, defaultChannelId \}\)/);
    const win = read('dashboard/views/partials/manage/paste-streamers.ejs');
    const ids = [...win.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(ids.length >= 10 && ids.every((id) => id.startsWith('cfk-paste-')), ids.join(' '));
    assert.equal(new Set(ids).size, ids.length);
    assert.match(win, /id="cfk-paste-check">Check the list</);
    assert.match(win, /id="cfk-paste-add" hidden>/, 'Add is not there before a check');
    assert.match(win, /\$\('text'\)\.addEventListener\('input', stale\)/, 'another text needs another check');
    assert.match(win, /empty: 'Choose a channel'/, 'the channel is asked for, with the picker of the page');
    assert.doesNotMatch(win, /innerHTML|insertAdjacentHTML|document\.write/, 'what was pasted is shown as text');
    const words = win.replace(/<script>[\s\S]*?<\/script>/g, '').replace(/<%[\s\S]*?%>/g, '').replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(words, /!/);
});

// ── after the review: no answer on every platform, smaller parts, one list at a time, Check's answers taken by Add ──────────────────

const { SLOW_WINDOW, BUSY, oneAtATime, proofFor, identityFromProof } = await import('../core/streamer-add.js');

test('Kick and TikTok: "could not ask" is not "not found", in Check and in Add', async () => {
    const resolve = async (_platform, name, { report }) => { if (name.startsWith('unasked')) report.noAnswer = true; return name.startsWith('here') ? identity(name, name) : null; };
    const found = await lookUp([want('kick', 'unasked_one'), want('kick', 'gone_one'), want('tiktok', 'unasked.two'), want('tiktok', 'gone.two'), want('kick', 'here_one')], { resolve });
    assert.deepEqual(found.get('kick:unasked_one'), { noAnswer: true });
    assert.deepEqual(found.get('kick:gone_one'), { missing: true });
    assert.deepEqual(found.get('tiktok:unasked.two'), { noAnswer: true });
    assert.deepEqual(found.get('tiktok:gone.two'), { missing: true });
    assert.ok(found.get('kick:here_one').identity);

    const entries = parse('kick.com/unasked_one\nkick.com/gone_one\ntiktok.com/@unasked.two\ntiktok.com/@gone.two');
    const checked = await checkPasted({ guildId: GUILD, entries }, { db: fakeDb(), blocked: async () => false, resolve });
    assert.deepEqual(checked.lines.map((l) => [l.status, l.say]), [
        ['no_answer', 'No answer from Kick'], ['not_found', 'Not found on Kick'], ['no_answer', 'No answer from TikTok'], ['not_found', 'Not found on TikTok'],
    ]);
    const added = await addPasted({ guildId: GUILD, settings: {}, items: [item(1, 'kick', 'unasked_one'), item(2, 'tiktok', 'gone.two')] }, {
        resolve, blocked: async () => false, add: async () => assert.fail('nobody to add'),
    });
    assert.deepEqual(added.results.map((r) => [r.status, r.why]), [['no_answer', 'Try again in a moment.'], ['not_found', undefined]]);
});

test('the lookups of Kick and TikTok say which it was to a caller that asks, and answer everybody else as before', async () => {
    const { default: axios } = await import('axios');
    const { resolveStreamerIdentity } = await import('../utils/platforms/resolve-identity.js');
    const real = { get: axios.get, post: axios.post };
    process.env.KICK_CLIENT_ID ||= 'k'.repeat(8);
    process.env.KICK_CLIENT_SECRET ||= 'k'.repeat(8);
    const ask = async (platform, name) => { const report = {}; const who = await resolveStreamerIdentity(platform, name, { report }); return [who?.platformUserId ?? null, report.noAnswer === true]; };
    const fails = (status) => async () => { throw Object.assign(new Error(`status ${status}`), { response: { status } }); };
    try {
        // Kick without a token, with an error, with "no such channel" both ways it is said, and with the channel.
        axios.post = async () => { throw new Error('away'); };
        axios.get = async () => assert.fail('nothing is asked without a token');
        assert.deepEqual(await ask('kick', 'kick_one'), [null, true]);
        axios.post = async () => ({ data: { access_token: 't'.repeat(8), expires_in: 3600 } });
        axios.get = fails(500);
        assert.deepEqual(await ask('kick', 'kick_one'), [null, true]);
        assert.equal(await resolveStreamerIdentity('kick', 'kick_one'), null, 'a caller that hands nothing in gets null, as ever');
        axios.get = fails(404);
        assert.deepEqual(await ask('kick', 'kick_one'), [null, false]);
        axios.get = async () => ({ data: { data: [] } });
        assert.deepEqual(await ask('kick', 'kick_one'), [null, false]);
        axios.get = async () => ({ data: { data: [{ broadcaster_user_id: 77, slug: 'kick_one' }] } });
        assert.deepEqual(await ask('kick', 'kick_one'), ['77', false]);

        // TikTok: a page that tells nothing, a page that says there is no such account, and a profile.
        const page = (detail) => async () => ({ data: `<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: detail ? { 'webapp.user-detail': detail } : {} })}</script></html>` });
        axios.get = async () => ({ data: '<html>Verify to continue</html>' });
        assert.deepEqual(await ask('tiktok', 'tik.blocked'), [null, true]);
        assert.equal(await resolveStreamerIdentity('tiktok', 'tik.blocked'), null);
        axios.get = page(null);
        assert.deepEqual(await ask('tiktok', 'tik.empty'), [null, true]);
        axios.get = page({ statusCode: 0 });
        assert.deepEqual(await ask('tiktok', 'tik.odd'), [null, true]);
        axios.get = async () => { throw new Error('timeout'); };
        assert.deepEqual(await ask('tiktok', 'tik.slow'), [null, true]);
        for (const statusCode of [10202, 10221]) {
            axios.get = page({ statusCode });
            assert.deepEqual(await ask('tiktok', `tik.gone${statusCode}`), [null, false]);
        }
        axios.get = page({ statusCode: 0, userInfo: { user: { id: '555', uniqueId: 'tik.one' }, stats: {} } });
        assert.deepEqual(await ask('tiktok', 'tik.one'), ['555', false]);
    } finally {
        Object.assign(axios, real);
    }
});

test('Twitch: the lookup gives up after fifteen seconds, and a list stops asking when its time is up', async () => {
    const fn = read('utils/platforms/twitch.js').split('async function getTwitchUsers(usernames, { failed = null } = {})')[1].split('\n}\n')[0];
    assert.match(fn, /timeout: 15_000/);
    let now = 0;
    const batches = [];
    const found = await lookUp(Array.from({ length: 230 }, (_, i) => want('twitch', `name_${i}`)), {
        clock: () => now, until: 20_000,
        twitchUsers: async (logins) => { batches.push(logins.length); now += 15_000; return logins.map((l) => ({ id: `id-${l}`, login: l })); },
    });
    assert.deepEqual(batches, [100, 100], 'the third call is left for the next request');
    assert.equal(found.size, 200);
    assert.equal(found.has('twitch:name_229'), false);
});

test('a YouTube handle that is not there is asked about once in ten minutes', async () => {
    let now = 1_000;
    const asked = [];
    const deps = { misses: new Map(), clock: () => now, resolve: async (_p, name) => identity(name, name), youtubeId: async (h) => { asked.push(h); return h === 'HandleGone' ? null : 'UC' + 'c'.repeat(22); } };
    for (let round = 0; round < 3; round++) {
        const found = await lookUp([want('youtube', 'HandleGone'), want('youtube', 'HandleHere')], deps);
        assert.deepEqual(found.get('youtube:handlegone'), { missing: true });
        assert.ok(found.get('youtube:handlehere').identity);
    }
    assert.equal(asked.filter((h) => h === 'HandleGone').length, 1, 'Check, Add and Check again: one question');
    assert.equal((await lookUp([want('youtube', 'handlegone')], deps)).get('youtube:handlegone').missing, true, 'whatever the case it is written in');
    assert.equal(asked.filter((h) => /gone/i.test(h)).length, 1);
    now += 10 * 60_000;
    await lookUp([want('youtube', 'HandleGone')], deps);
    assert.equal(asked.filter((h) => h === 'HandleGone').length, 2, 'after ten minutes it is asked again');

    // "No answer" is never kept: the next request asks.
    const unsure = { misses: new Map(), youtubeId: async () => undefined, resolve: async (_p, name) => identity(name, name) };
    await lookUp([want('youtube', 'HandleUnsure')], unsure);
    assert.equal(unsure.misses.size, 0);
});

test('the platforms that are asked one by one go twenty names a request, in Check and in Add', async () => {
    assert.equal(SLOW_WINDOW, 20);
    const names = Array.from({ length: 45 }, (_, i) => `kick_${i}`);
    const perRequest = [];
    let asked = 0;
    const resolve = async (_p, name) => { asked++; return identity(name, name); };
    const entries = parse(names.map((n) => `kick.com/${n}`).join('\n') + '\n' + Array.from({ length: 150 }, (_, i) => `twitch_${i}`).join('\n'));
    const deps = { db: fakeDb(), blocked: async () => false, live: async () => new Map(), resolve, twitchUsers: twitchAll, secret: '' };
    const seen = [];
    for (let from = 0; from !== null;) {
        asked = 0;
        const out = await checkPasted({ guildId: GUILD, entries, from }, deps);
        perRequest.push(asked);
        seen.push(...out.lines.map((l) => l.line));
        from = out.next;
        assert.ok(perRequest.length < 10);
    }
    assert.deepEqual(perRequest, [20, 20, 5, 0], 'twenty, twenty, the last five with the first hundred Twitch names, then the rest of Twitch');
    assert.deepEqual(seen, Array.from({ length: 195 }, (_, i) => i + 1), 'every line once, in order');

    asked = 0;
    const done = [];
    const out = await addPasted({ guildId: GUILD, settings: {}, items: names.map((n, i) => item(i + 1, 'kick', n)) }, {
        resolve, blocked: async () => false, add: async (what) => { done.push(what.identity.canonicalUsername); return { status: 'added', name: what.identity.canonicalUsername }; },
    });
    assert.equal(asked, 20);
    assert.deepEqual([done.length, out.added, out.next], [20, 20, 20], 'the page sends the rest again from there');
});

test('Add takes what Check found out, signed by this server, and asks the platform again for anything else', async () => {
    const secret = 's'.repeat(32);
    let now = 5_000;
    const base = { db: fakeDb(), blocked: async () => false, live: async () => new Map(), secret, clock: () => now };
    const checked = await checkPasted({ guildId: GUILD, entries: parse('Name_One\nkick.com/kick_one\nyoutube.com/@HandleUnsure\ngone_name') }, {
        ...base, twitchUsers: twitchAll, resolve: async (_p, name) => identity(`id-${name}`, name), youtubeId: async () => undefined,
    });
    const [twitch, kick, youtube, gone] = checked.lines;
    assert.deepEqual([twitch.status, kick.status, youtube.status, gone.status], ['new', 'new', 'new', 'not_found']);
    assert.deepEqual(Object.keys(twitch.proof).sort(), ['exp', 'id', 'image', 'name', 'sig']);
    assert.equal(twitch.proof.exp, now + 15 * 60_000);
    assert.equal(youtube.proof, undefined, 'a name YouTube could not be asked about is asked again by Add');
    assert.equal(gone.proof, undefined);
    assert.equal(proofFor(GUILD, 'twitch', identity('1', 'name_one'), { secret: '' }), null, 'nothing to sign with: no proof, and Add looks every name up');

    // The page sends the name Check gave, with its proof: no platform is asked.
    const added = [];
    const add = async (what) => { added.push(what.identity); return { status: 'added', name: what.identity.canonicalUsername }; };
    const noLookups = { twitchUsers: async () => assert.fail('Twitch is not asked again'), resolve: async () => assert.fail('Kick is not asked again') };
    const items = [{ ...item(1, 'twitch', twitch.name), proof: twitch.proof }, { ...item(2, 'kick', kick.name), proof: kick.proof }];
    const out = await addPasted({ guildId: GUILD, settings: {}, items }, { ...base, ...noLookups, add });
    assert.deepEqual(out.results.map((r) => r.status), ['added', 'added']);
    assert.deepEqual(added, [identity('id-name_one', 'name_one'), identity('id-kick_one', 'kick_one')]);

    // Anything that is not this server's own answer for this name is looked up here.
    const proof = twitch.proof;
    const use = (p, guildId = GUILD, name = 'name_one', at = now) => identityFromProof(guildId, 'twitch', name, p, { secret, clock: () => at });
    assert.deepEqual(use(proof), identity('id-name_one', 'name_one'));
    assert.equal(use({ ...proof, id: 'id-somebody_else' }), null, 'another account under the signature');
    assert.equal(use({ ...proof, name: 'other_name' }, GUILD, 'other_name'), null, 'another name under the signature');
    assert.equal(use(proof, GUILD, 'other_name'), null, 'the proof of another line');
    assert.equal(use(proof, '100000000000000009'), null, 'the proof of another server');
    assert.equal(use(proof, GUILD, 'name_one', now + 15 * 60_000), null, 'too old');
    assert.equal(use({ ...proof, exp: proof.exp + 60_000 }), null, 'a later end written in');
    assert.equal(identityFromProof(GUILD, 'kick', 'name_one', proof, { secret, clock: () => now }), null, 'another platform');
    assert.equal(identityFromProof(GUILD, 'twitch', 'name_one', proof, { secret: 'o'.repeat(32), clock: () => now }), null, 'signed with something else');
    for (const junk of [null, undefined, 'text', 7, [], {}, { ...proof, sig: '' }, { ...proof, sig: 7 }, { ...proof, id: 7 }, { ...proof, image: {} }, { ...proof, exp: 'soon' }]) assert.equal(use(junk), null);

    let lookedUp = 0;
    const forged = await addPasted({ guildId: GUILD, settings: {}, items: [{ ...item(1, 'twitch', 'name_one'), proof: { ...proof, id: 'id-somebody_else' } }] }, {
        ...base, add, twitchUsers: async (logins) => { lookedUp++; return twitchAll(logins); },
    });
    assert.equal(lookedUp, 1);
    assert.equal(added.at(-1).platformUserId, 'id-name_one', 'the account the platform names, not the one written in');
    assert.deepEqual(forged.results.map((r) => r.status), ['added']);
});

// A pool that hands out one connection, which answers GET_LOCK with `free`.
function lockDb({ free = true, releaseWorks = true } = {}) {
    const log = [];
    const conn = {
        async query(sql, p) {
            log.push([flat(sql), p]);
            if (/GET_LOCK/.test(sql)) return [[{ ok: free ? 1 : 0 }]];
            if (!releaseWorks) throw new Error('the connection is gone');
            return [[{ ok: 1 }]];
        },
        release() { log.push(['released']); },
        destroy() { log.push(['destroyed']); },
    };
    return { log, getConnection: async () => conn };
}

test('one at a time: a lock by name in the database, given back whatever happens', async () => {
    const free = lockDb();
    assert.equal(await oneAtATime('cf:test:1', async () => 'done', { db: free }), 'done');
    assert.deepEqual(free.log, [['SELECT GET_LOCK(?, ?) AS ok', ['cf:test:1', 0]], ['SELECT RELEASE_LOCK(?) AS ok', ['cf:test:1']], ['released']]);

    const taken = lockDb({ free: false });
    assert.equal(await oneAtATime('cf:test:1', async () => assert.fail('not run while somebody else holds it'), { db: taken, waitSeconds: 3 }), BUSY);
    assert.deepEqual(taken.log, [['SELECT GET_LOCK(?, ?) AS ok', ['cf:test:1', 3]], ['released']], 'a lock that was not got is not given back');

    const throws = lockDb();
    await assert.rejects(oneAtATime('cf:test:1', async () => { throw new Error('inside'); }, { db: throws }), /inside/);
    assert.deepEqual(throws.log.at(-1), ['released']);
    assert.match(throws.log.at(-2)[0], /RELEASE_LOCK/);

    const stuck = lockDb({ releaseWorks: false });
    assert.equal(await oneAtATime('cf:test:1', async () => 'done', { db: stuck }), 'done');
    assert.deepEqual(stuck.log.at(-1), ['destroyed'], 'a connection that may still hold the lock does not go back to the pool');

    assert.equal(await oneAtATime('cf:test:1', async () => 'plain', { db: { execute: async () => [[]] } }), 'plain', 'a stub that hands out no connection runs unlocked');
});

test('two adds for one server go one after the other: the second waits for the first, and writes nothing when it cannot', async () => {
    const withLock = (lock) => Object.assign(fakeDb(), { getConnection: lock.getConnection });
    const free = lockDb();
    const db = withLock(free);
    const done = await addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity('31', 'lock_one'), settings: { channelId: CHANNEL } }, { db, upsert });
    assert.equal(done.status, 'added');
    assert.deepEqual(free.log[0], ['SELECT GET_LOCK(?, ?) AS ok', [`cf:streamer-add:${GUILD}`, 10]]);
    assert.deepEqual(free.log.at(-1), ['released']);

    const busy = withLock(lockDb({ free: false }));
    await assert.rejects(addStreamerToServer({ guildId: GUILD, platform: 'twitch', identity: identity('32', 'lock_two'), settings: { channelId: CHANNEL } }, { db: busy, upsert: async () => assert.fail('nothing is looked for') }),
        (err) => err.code === 'LIST_BUSY');
    assert.deepEqual(busy.calls, []);

    // From a list, that line is said to be not saved, and the others go on.
    const out = await addPasted({ guildId: GUILD, settings: {}, items: [item(1, 'twitch', 'name_one')] }, { db: busy, upsert, twitchUsers: twitchAll, blocked: async () => false });
    assert.deepEqual(out.results.map((r) => [r.status, r.say]), [['failed', 'Not saved']]);
});

// ── the routes themselves ──────────────────────────────────────────────────────────────────────────────────────────────────────

const { default: streamingRouter } = await import('../dashboard/routes/features/streaming.js');
const handlerOf = (routePath) => streamingRouter.stack.find((l) => l.route?.path === routePath).route.stack.at(-1).handle;
async function send(routePath, body, { guild = null } = {}) {
    const out = { status: 200, body: null, locals: {} };
    const req = { body, guildId: GUILD, params: { guildId: GUILD }, user: { id: '100000000000000031' }, app: { locals: { client: { guilds: { cache: new Map(guild ? [[GUILD, guild]] : []) } } } } };
    await handlerOf(routePath)(req, { locals: out.locals, status(s) { out.status = s; return this; }, json(b) { out.body = b; } });
    return out;
}
const ROLE_HERE = '100000000000000041', VOICE = '100000000000000051';
const serverWith = () => ({
    channels: { cache: new Map([[CHANNEL, { id: CHANNEL, isTextBased: () => true }], [VOICE, { id: VOICE, isTextBased: () => false }]]) },
    roles: { cache: new Map([[ROLE_HERE, { id: ROLE_HERE }], [GUILD, { id: GUILD }]]) },
});

test('the Add route: a channel or a role that is not this server\'s is refused, and nothing is added without the server\'s channels', async () => {
    const items = [{ line: 1, platform: 'twitch', name: 'name_one' }];
    const was = { execute: pool.execute, getConnection: pool.getConnection };
    pool.execute = async () => assert.fail('nothing is read or written');
    pool.getConnection = async () => assert.fail('no lock is asked for');
    try {
        const noCache = await send('/:guildId/streaming/paste/add', { items, announcement_channel_id: CHANNEL });
        assert.deepEqual([noCache.status, noCache.body.error], [503, 'The channels of this server could not be read. Try again in a moment.']);
        assert.equal(noCache.locals.changeLogged, true, 'no line in the history');

        const guild = serverWith();
        for (const channel of ['100000000000000099', VOICE, '', 'general', undefined]) {
            const out = await send('/:guildId/streaming/paste/add', { items, announcement_channel_id: channel }, { guild });
            assert.deepEqual([out.status, out.body.error], [400, 'Choose the channel the alerts are posted in.'], String(channel));
        }
        for (const role of ['100000000000000098', GUILD, 'here', 'admins']) {
            const out = await send('/:guildId/streaming/paste/add', { items, announcement_channel_id: CHANNEL, ping_role_id: role }, { guild });
            assert.deepEqual([out.status, out.body.error], [400, 'Choose a role of this server.'], role);
        }
        const none = await send('/:guildId/streaming/paste/add', { items: [], announcement_channel_id: CHANNEL }, { guild });
        assert.equal(none.status, 400);
        const many = await send('/:guildId/streaming/paste/add', { items: Array.from({ length: WINDOW + 1 }, (_, i) => ({ line: i + 1, platform: 'twitch', name: `name_${i}` })), announcement_channel_id: CHANNEL }, { guild });
        assert.equal(many.status, 400);
        const odd = await send('/:guildId/streaming/paste/add', { items: [{ line: 1, platform: 'facebook', name: 'name_one' }], announcement_channel_id: CHANNEL }, { guild });
        assert.deepEqual([odd.status, odd.body.error], [400, 'The list changed since it was checked. Check it again.']);
    } finally {
        Object.assign(pool, was);
    }
});

test('one list a server at a time: a second request while one runs is told so, and changes nothing', async () => {
    const was = { execute: pool.execute, getConnection: pool.getConnection };
    const taken = lockDb({ free: false });
    pool.execute = async () => assert.fail('nothing is read or written');
    pool.getConnection = taken.getConnection;
    try {
        const out = await send('/:guildId/streaming/paste/check', { text: 'name_one\nname_two', platform: 'twitch' });
        assert.deepEqual([out.status, out.body], [409, { error: 'Another list is being checked for this server. Try again in a moment.', code: 'busy' }]);
        assert.deepEqual(taken.log, [['SELECT GET_LOCK(?, ?) AS ok', [`cf:streamer-paste:${GUILD}`, 0]], ['released']]);
    } finally {
        Object.assign(pool, was);
    }
    const routes = read('dashboard/routes/features/streaming.js');
    assert.equal(routes.match(/await oneAtATime\(pasteLock\(/g).length, 2, 'Check and Add both');
    const win = read('dashboard/views/partials/manage/paste-streamers.ejs');
    assert.match(win, /r\.status === 409 && j\.code === 'busy' && tries < 5/, 'the window waits and asks again');
    assert.match(win, /\.\.\.\(l\.proof \? \{ proof: l\.proof \} : \{\}\)/, 'and sends back what Check found out');
});
