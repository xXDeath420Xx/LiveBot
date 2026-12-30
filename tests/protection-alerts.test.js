import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';

/*
 * Many servers switched a protection on without choosing where its alerts go, and then nothing was shown when it acted:
 * raid detection in 15 servers, the shared ban list in 16. Without a chosen channel the mod log is told, else the
 * server log. Known scam pictures told nobody at all, banned in silence, and ignored the Phishing page's exempt channels.
 */
const G = '100000000000000801';
const CHOSEN = '100000000000000811';
const MOD_LOG = '100000000000000812';
const SERVER_LOG = '100000000000000813';
let modLog = null;
let logging = null;      // logging_config row
let phishing = null;     // phishing_config row
let pictures = [];       // blocked_images rows
let hits = [];           // channels one member posted a listed picture in
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM moderation_config/.test(q)) return [[{ mod_log_channel_id: modLog }]];
    if (/FROM logging_config/.test(q)) return [logging ? [logging] : []];
    if (/FROM phishing_config/.test(q)) return [phishing ? [phishing] : []];
    if (/FROM blocked_images WHERE kind = 'message'$/.test(q)) return /COUNT/.test(q) ? [[{ n: 1 }]] : [pictures];
    if (/^INSERT INTO blocked_image_hits/.test(q)) { if (!hits.includes(args[2])) hits.push(args[2]); return [{ affectedRows: 1 }]; }
    if (/FROM blocked_image_hits/.test(q)) return [[{ n: hits.length }]];
    if (/^SELECT/i.test(q)) return [[]];
    return [{ affectedRows: 1, insertId: 4 }];
}
pool.execute = answer;
pool.query = answer;
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { modLog = null; logging = null; phishing = null; pictures = []; hits = []; configCache.invalidate('phishing_config', G); });

const { alertChannel, standInChannelIds } = await import('../core/protection-alert.js');
const { default: RaidDetectionManager } = await import('../core/raid-detection-manager.js');
const { default: SelfbotDetectionManager } = await import('../core/selfbot-detection-manager.js');
const { default: AdaptiveSpamManager } = await import('../core/adaptive-spam-manager.js');
const { default: GlobalBanManager } = await import('../core/global-ban-manager.js');
const { default: PhishingDetectionManager } = await import('../core/phishing-detection-manager.js');
const { checkBlockedImage, copiesText, invalidateBlocklistCache, fingerprint } = await import('../core/image-blocklist.js');
const { sigToHex } = await import('../core/image-fingerprint.js');
// Every await belongs above the first test: --test-force-exit ends the file when the tests known so far are done.
const noise = Buffer.from(Array.from({ length: 64 * 64 * 3 }, (_, i) => (i * 7919 + ((i % 97) ** 2)) % 256));
const PICTURE = await sharp(noise, { raw: { width: 64, height: 64, channels: 3 } }).resize(256, 256, { kernel: 'nearest' }).png().toBuffer();
const fp = await fingerprint(PICTURE);

function server({ blind = [] } = {}) {
    const channel = (id) => ({
        id, name: `c${id.slice(-2)}`, sent: [], isTextBased: () => true, toString: () => `<#${id}>`,
        permissionsFor: () => ({ has: () => !blind.includes(id) }),
        send: async function (p) { this.sent.push(p); return { id: '1', channelId: id }; },
    });
    const channels = new Collection([CHOSEN, MOD_LOG, SERVER_LOG].map((id) => [id, channel(id)]));
    const guild = {
        id: G, name: 'Test server', ownerId: '1', bans: [], roles: { cache: new Collection() },
        channels: { cache: channels, fetch: async (id) => channels.get(id) ?? null },
        members: { me: { permissions: { has: () => true }, roles: { highest: { position: 50, name: 'Bot' } } }, cache: new Collection(), fetch: async () => null, ban: async (id) => { guild.bans.push(id); } },
        client: { user: { id: '2', tag: 'Bot' } },
        titles: (id) => channels.get(id).sent.map((p) => p.embeds[0].data.title),
    };
    return guild;
}
const person = { id: '100000000000000821', tag: 'someone', username: 'someone', bot: false, createdTimestamp: Date.now() - 9e10, displayAvatarURL: () => 'https://cdn.test/a.png', toString: () => '<@100000000000000821>', send: async () => {} };
const LOG_ON = (events) => ({ log_channel_id: SERVER_LOG, enabled_events: JSON.stringify(events), enabled: 1, events_saved_at: new Date() });

test('the chosen channel, else the mod log, else the server log; never one the bot cannot post in', async () => {
    const guild = server();
    assert.equal(await alertChannel(guild, null), null, 'nowhere at all');
    logging = LOG_ON(['memberJoin']);
    assert.equal(await alertChannel(guild, null), null, 'a log that only takes joins is not a place for this');
    logging = LOG_ON(['automodAction']);
    assert.equal((await alertChannel(guild, null)).id, SERVER_LOG);
    logging = LOG_ON(['moderation']);
    modLog = MOD_LOG;
    assert.deepEqual(await standInChannelIds(G), [MOD_LOG, SERVER_LOG]);
    assert.equal((await alertChannel(guild, undefined, '')).id, MOD_LOG);
    assert.equal((await alertChannel(guild, CHOSEN)).id, CHOSEN);
    assert.equal((await alertChannel(guild, '100000000000000899')).id, MOD_LOG, 'the chosen one was deleted');
    assert.equal((await alertChannel(server({ blind: [CHOSEN, MOD_LOG] }), CHOSEN)).id, SERVER_LOG);
});

test('raid detection, self-bots, adaptive spam and shared bans are heard without a chosen channel', async () => {
    modLog = MOD_LOG;
    const guild = server();
    const raid = new RaidDetectionManager(guild.client);
    clearInterval(raid.cleanupInterval);
    const none = { muted: 0, kicked: 0, banned: 0, purged: 0, failed: 0, held: 0 };
    await raid.sendRaidAlert(guild, { action: 'alert', join_timeframe_seconds: 10 }, [{ userId: person.id, accountAgeHours: 1 }], 1, 5, none);
    const selfbot = new SelfbotDetectionManager(guild.client);
    for (const t of selfbot.intervals || []) clearInterval(t);
    await selfbot.sendAlert(guild, { action: 'alert' }, person, [{ type: 'mass_operation', confidence: 80, evidence: {} }], 80, 3, { purged: 0 });
    const spam = new AdaptiveSpamManager(guild.client);
    for (const t of spam.intervals) clearInterval(t);
    await spam.sendSpamAlert(guild, { action: 'alert' }, person, 90);
    const bans = new GlobalBanManager(guild.client);
    bans.confidenceOf = () => 90;
    await bans.sendAlert(guild, person, { severity: 'high', category: 'scam', entryId: 1 }, 'alert', {});
    assert.equal(guild.titles(MOD_LOG).length, 4);
    assert.match(guild.titles(MOD_LOG).join('|'), /RAID DETECTED.*SELF-BOT.*SPAM DETECTED.*Global Ban Alert/);
    assert.equal(guild.channels.cache.get(MOD_LOG).sent[0].components[0].components.length, 4, 'with the raid buttons');

    await raid.sendRaidAlert(guild, { action: 'alert', join_timeframe_seconds: 10, alert_channel_id: CHOSEN }, [{ userId: person.id, accountAgeHours: 1 }], 1, 6, none);
    assert.equal(guild.titles(CHOSEN).length, 1);
    assert.equal(guild.titles(MOD_LOG).length, 4, 'a chosen channel is the only one told');
});

// ── known scam pictures ──────────────────────────────────────────────────────

let n = 0;
function picturePost(guild, { channelId = `1000000000000008${String(50 + ++n)}`, name = 'chat', bannable = true } = {}) {
    const member = {
        id: person.id, guild, user: person, bannable, permissions: { has: () => false },
        roles: { cache: new Collection(), highest: bannable ? { position: 1, name: 'Member', id: '9' } : { position: 90, name: 'Above', id: '9' } },
    };
    const message = {
        id: String(n), guild, author: person, member, content: '', client: guild.client, deleted: false, delete: async () => { message.deleted = true; },
        channel: { id: channelId, name, guild, parentId: null, toString: () => `<#${channelId}>`, permissionsFor: () => ({ has: () => true }) },
        attachments: new Collection([['1', { name: 'win.png', contentType: 'image/png', url: `https://cdn.test/${n}.png` }]]),
        mentions: { users: new Collection(), roles: new Collection() },
    };
    return message;
}
function pictureListed(t) {
    assert.ok(fp.usable, 'the test picture has enough detail');
    pictures = [{ id: 12, guild_id: '0', dhash: fp.dhash.toString(16).padStart(16, '0'), bits_set: fp.bitsSet, colour_sig: sigToHex(fp.colourSig), label: 'fake casino' }];
    invalidateBlocklistCache();
    t.mock.method(globalThis, 'fetch', async () => new Response(PICTURE, { headers: { 'content-length': String(PICTURE.length) } }));
}

test('a known scam picture: removed and told, and the third channel is a ban that is told too', async (t) => {
    pictureListed(t);
    phishing = { guild_id: G, enabled: 1, action: 'delete', alert_channel_id: null };
    modLog = MOD_LOG;
    const guild = server();
    for (let i = 0; i < 3; i++) assert.equal(await checkBlockedImage(picturePost(guild)), true);
    assert.deepEqual(guild.bans, [person.id]);
    const actions = guild.channels.cache.get(MOD_LOG).sent.map((p) => p.embeds[0].data.fields.find((f) => f.name === 'Action Taken').value);
    assert.deepEqual(actions, ['Message deleted', 'Message deleted', 'Banned: the same kind of picture in 3 channels']);
    assert.match(JSON.stringify(guild.channels.cache.get(MOD_LOG).sent[0].embeds[0].data), /#12 fake casino/);
});

test('the ban for scam pictures has a switch: off, the pictures still go and the moderators hear about the third channel', async (t) => {
    pictureListed(t);
    modLog = MOD_LOG;
    assert.match(await copiesText(G), /^Copies are not deleted yet, because phishing detection is off/);
    phishing = { guild_id: G, enabled: 1, action: 'ban', alert_channel_id: null, scam_picture_ban: 0 };
    configCache.invalidate('phishing_config', G);
    const guild = server();
    const posts = [picturePost(guild), picturePost(guild), picturePost(guild)];
    for (const p of posts) assert.equal(await checkBlockedImage(p), true);
    assert.ok(posts.every((p) => p.deleted));
    assert.deepEqual(guild.bans, []);
    const actions = guild.channels.cache.get(MOD_LOG).sent.map((p) => p.embeds[0].data.fields.find((f) => f.name === 'Action Taken').value);
    assert.deepEqual(actions, ['Message deleted', 'Message deleted', 'Message deleted. The same kind of picture in 3 channels; the ban for that is switched off.']);
    assert.equal(await copiesText(G), 'Copies of these pictures are deleted.');
    phishing = { guild_id: G, enabled: 1 };   // the database does not know the switch yet
    configCache.invalidate('phishing_config', G);
    assert.equal(await copiesText(G), 'Copies of these pictures are deleted. Whoever posts them in 3 channels within 2 hours is banned.');
});

test('a ban the bot cannot carry out is not called a ban', async (t) => {
    pictureListed(t);
    phishing = { guild_id: G, enabled: 1, action: 'delete', alert_channel_id: CHOSEN };
    hits = ['1', '2'];
    const guild = server();
    await checkBlockedImage(picturePost(guild, { bannable: false }));
    assert.deepEqual(guild.bans, []);
    assert.match(JSON.stringify(guild.channels.cache.get(CHOSEN).sent[0].embeds[0].data.fields), /I could not ban them/);
});

test('the Phishing page\'s exempt channels, and channels for reports and evidence, are left alone', async (t) => {
    pictureListed(t);
    phishing = { guild_id: G, enabled: 1, action: 'ban', exempt_channels: JSON.stringify(['100000000000000888']) };
    modLog = MOD_LOG;
    const guild = server();
    for (const where of [{ channelId: '100000000000000888' }, { name: 'scam-reports' }, { name: 'ban-evidence' }]) {
        const message = picturePost(guild, where);
        assert.equal(await checkBlockedImage(message), false);
        assert.equal(message.deleted, false);
    }
    assert.equal(guild.titles(MOD_LOG).length, 0);
    assert.equal(hits.length, 0);
    const links = new PhishingDetectionManager(null);
    assert.equal(links.isExemptChannel({ id: '100000000000000888', name: 'x' }, phishing), true, 'the same rule as for links');
    assert.equal(links.isExemptChannel({ id: '1', name: 'chat' }, phishing), false);
});
