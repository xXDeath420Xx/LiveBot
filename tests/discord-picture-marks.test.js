import './fixtures/test-log-dir.js';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // made up: the message event loads the music player, which wants a key
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AttachmentFlagsBitField, Collection, Embed, PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * Discord marks pictures it finds sexual, violent or showing self-harm, and bots can read the marks: they come with the
 * message, or a little later in an update that is not an edit. A server chooses what happens for each of them; all are off
 * until then, and nobody is ever punished for self-harm.
 */
const G = '100000000000000851';
const ALERTS = '100000000000000852';
const EXPLICIT = 1 << 4;
const GORE = 1 << 6;
const SELF_HARM = 1 << 7;
let config;
let ignored;
const queued = [];
const recorded = [];
const saved = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM phishing_config/.test(q)) return [[{ guild_id: G, enabled: 0, alert_channel_id: ALERTS, nsfw_img_timeout_minutes: 45, ...config }]];
    if (/^SELECT kind, target_id, via_role_id FROM protection_allowlist/.test(q)) return [ignored.map((id) => ({ kind: 'category', target_id: id, via_role_id: null }))];
    if (/^INSERT INTO phishing_detections/.test(q)) { recorded.push(args); return [{ insertId: 5 }]; }
    if (/^INSERT INTO name_filter_reviews/.test(q)) { queued.push(args); return [{ affectedRows: 1 }]; }
    if (/^INSERT INTO phishing_config/.test(q)) { saved.push({ q, args }); return [{ affectedRows: 1 }]; }
    return /^SELECT/i.test(q) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
const { marksOf, decideMarks, markSettingsFrom } = await import('../core/nsfw-logic.js');
const { markStage, saveSettings } = await import('../core/nsfw-protection.js');
const { invalidate } = await import('../core/message-threats.js');
const { invalidate: protectionChanged } = await import('../core/protection-exempt.js');
const { default: messageUpdate } = await import('../events/messageUpdate.js');
const { default: messageCreate } = await import('../events/messageCreate.js');
const { default: migration } = await import('../migrations/652_discord_picture_marks.js');
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
const choose = (explicit = 'off', gore = 'off', selfHarm = 'off') => { config = { discord_marks_explicit: explicit, discord_marks_gore: gore, discord_marks_self_harm: selfHarm }; invalidate(G); };
beforeEach(() => { ignored = []; queued.length = 0; recorded.length = 0; saved.length = 0; protectionChanged(G); choose(); });

const picture = (flags) => new Collection([['1', { name: 'a.png', contentType: 'image/png', url: 'https://cdn.example/a.png', flags: new AttachmentFlagsBitField(flags) }]]);
let n = 0;
/** A message with a picture that carries these marks, and an alert channel next to it. */
function post(flags, options = {}) {
    const message = fakePost(G, { userId: `2000000000000085${String(++n).padStart(2, '0')}`, ...options });
    message.attachments = picture(flags);
    const alerts = { ...message.channel, id: ALERTS, name: 'alerts', sent: [] };
    message.guild.channels.cache.set(ALERTS, alerts);
    return { message, member: message.member, cards: alerts.sent };
}
const textOf = (card) => JSON.stringify(card.embeds[0].data);

test('the marks are read from pictures, link previews and forwarded messages', () => {
    assert.equal(marksOf({}), 0);
    assert.equal(marksOf({ attachments: picture(1 << 5) }), 0, 'a spoiler is no mark');
    assert.equal(marksOf({ attachments: picture(EXPLICIT | (1 << 2)) }), EXPLICIT);
    assert.equal(marksOf({ embeds: [new Embed({ title: 'x', flags: GORE })] }), GORE);
    const forwarded = { attachments: picture(SELF_HARM), embeds: [new Embed({ flags: EXPLICIT })] };
    assert.equal(marksOf({ attachments: new Collection(), messageSnapshots: new Collection([['1', forwarded]]) }), SELF_HARM | EXPLICIT);
});

test('nothing happens until a server chooses, and before the migration there is nothing to choose', async () => {
    const { message, cards } = post(EXPLICIT | GORE | SELF_HARM);
    assert.equal(await markStage(message), false);
    assert.deepEqual([message.deleted, cards.length, recorded.length], [false, 0, 0]);
    assert.deepEqual(markSettingsFrom({}), { explicit: 'off', gore: 'off', selfHarm: 'off' });
    assert.deepEqual(markSettingsFrom({ discord_marks_self_harm: 'timeout' }), { explicit: 'off', gore: 'off', selfHarm: 'off' }, 'never a timeout for self-harm');
});

test('alert: a card with a link to the message, without the picture, and an entry in the review queue', async (t) => {
    const downloads = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
    choose('alert');
    const { message, cards } = post(EXPLICIT);
    assert.equal(await markStage(message), false);
    assert.equal(message.deleted, false);
    assert.match(textOf(cards[0]), /Picture marked by Discord: Review alert.*sexual content.*discord\.example\/m/);
    assert.doesNotMatch(JSON.stringify(cards[0]), /cdn\.example/);
    assert.equal(queued.length, 1);
    assert.match(JSON.stringify(queued[0]), /nsfw_image.*pending.*marked by Discord: sexual content/);
    assert.doesNotMatch(JSON.stringify(recorded[0]), /cdn\.example/, 'the picture is not kept');
    assert.equal(downloads.mock.callCount(), 0, 'nor looked at');
});

test('delete, and delete with a timeout of the length on the page', async () => {
    choose('delete', 'timeout');
    const first = post(EXPLICIT);
    assert.equal(await markStage(first.message), true);
    assert.deepEqual([first.message.deleted, first.member.removed], [true, null]);
    const second = post(EXPLICIT | GORE);
    second.member.timeout = async (ms) => { second.member.removed = ms / 60_000; };
    assert.equal(await markStage(second.message), true);
    assert.equal(second.member.removed, 45, 'the strongest choice of the two');
    assert.match(textOf(second.cards[0]), /sexual content, blood or violence/);
});

test('self-harm: no timeout even next to another mark, no ban or kick asked for, and the card asks to talk to them', async () => {
    choose('timeout', 'timeout', 'alert');
    const { message, member, cards } = post(GORE | SELF_HARM);
    assert.equal(await markStage(message), true);
    assert.deepEqual([message.deleted, member.removed], [true, null]);
    assert.match(textOf(cards[0]), /talk to them in private first/);
    assert.equal(cards[0].components.length, 0);
    assert.equal(queued.length, 0);
    assert.deepEqual(decideMarks({ explicit: 'timeout', gore: 'off', selfHarm: 'off' }, EXPLICIT, { all: EXPLICIT | SELF_HARM }).action, 'delete', 'also when nothing was chosen for self-harm');
});

test('age-restricted channels: sexual and violent pictures are allowed there, self-harm still counts', async () => {
    choose('delete', 'delete', 'alert');
    const { message, cards } = post(EXPLICIT | GORE);
    message.channel.nsfw = true;
    assert.equal(await markStage(message), false);
    assert.equal(cards.length, 0);
    const other = post(EXPLICIT | SELF_HARM);
    other.message.channel.nsfw = true;
    assert.equal(await markStage(other.message), false);
    assert.match(textOf(other.cards[0]), /preview in this message: self-harm\./);
});

test('bots, staff, and channels for reports or on the ignore list are left alone', async () => {
    choose('delete');
    const bot = post(EXPLICIT);
    bot.message.author.bot = true;
    const staff = post(EXPLICIT, { permissions: [P.ManageMessages] });
    const report = post(EXPLICIT, { channelName: 'scam-reports' });
    ignored = ['300000000000000851'];
    const quiet = post(EXPLICIT, { parentId: '300000000000000851' });
    for (const { message } of [bot, staff, report, quiet]) {
        assert.equal(await markStage(message), false);
        assert.equal(message.deleted, false);
    }
});

test('a mark that comes later: the message is looked at again, once for each mark', async () => {
    choose('alert', 'delete');
    const { message, cards } = post(0);
    await messageUpdate.execute({ ...message, partial: false }, message);
    assert.equal(cards.length, 0);
    message.attachments = picture(EXPLICIT);
    await messageUpdate.execute({ ...message, partial: false }, message);
    await messageUpdate.execute({ ...message, partial: false }, message);
    assert.equal(cards.length, 1, 'Discord sends several updates of one message');
    message.attachments = picture(EXPLICIT | GORE);
    await messageUpdate.execute({ ...message, partial: false }, message);
    assert.equal(message.deleted, true);
    assert.match(textOf(cards[1]), /preview in this message: blood or violence\./);
});

test('an update of an old message (a pin, a link preview) removes nothing', async () => {
    choose('delete');
    const { message } = post(EXPLICIT);
    message.createdTimestamp = Date.now() - 3 * 3_600_000;
    await messageUpdate.execute({ ...message, partial: false }, message);
    assert.equal(message.deleted, false);
});

test('a new message goes through it, and nothing else looks at a removed one', async () => {
    choose('delete');
    let asked = 0, counted = 0;
    const client = { phishingDetectionManager: { checkMessage: async () => { asked++; return false; } }, serverStatsManager: { trackMessage: async () => { counted++; } } };
    const { message } = post(EXPLICIT, { client });
    await messageCreate.execute(message);
    assert.deepEqual([message.deleted, asked, counted], [true, 0, 0], 'no other check, and it counts for nothing');
    choose();
    await messageCreate.execute(post(EXPLICIT, { client }).message);
    assert.deepEqual([asked, counted], [1, 1], 'one that stays goes on as always');
});

test('saving: one of the choices per mark, and the page sends all three', async () => {
    const guild = { id: G };
    assert.equal((await saveSettings(guild, 'marks', { selfHarm: 'timeout' }, '1')).ok, false);
    assert.equal((await saveSettings(guild, 'marks', { explicit: 'ban' }, '1')).ok, false);
    const out = await saveSettings(guild, 'marks', { explicit: 'delete', gore: 'alert', selfHarm: 'alert' }, '1');
    assert.deepEqual(out, { ok: true, changed: ['discord_marks_explicit', 'discord_marks_gore', 'discord_marks_self_harm'],
        text: '**Pictures Discord marks**\nSexual content: Do nothing, now Delete\nBlood or violence: Do nothing, now Alert staff\nSelf-harm: Do nothing, now Alert staff' },
    'and the card in the server log says it in the words of the page');
    assert.match(saved[0].q, /discord_marks_explicit/);
    assert.ok(['delete', 'alert'].every((v) => saved[0].args.includes(v)));
});

test('the migration adds three settings, all off, and can run twice', async () => {
    const columns = new Set();
    const ran = [];
    const db = { query: async (sql, args) => {
        if (/information_schema/.test(sql)) return [columns.has(args[0]) ? [{ 1: 1 }] : []];
        ran.push(sql);
        columns.add(/ADD COLUMN (\w+)/.exec(sql)[1]);
        return [{}];
    } };
    await migration.up(db);
    await migration.up(db);
    assert.equal(ran.length, 3);
    assert.ok(ran.every((s) => /NOT NULL DEFAULT 'off'$/.test(s)));
});
