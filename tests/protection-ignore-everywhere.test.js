import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';

/*
 * The protection ignore list (protection_allowlist kind 'channel' / 'category', core/protection-exempt.js
 * isIgnoredChannel) covers EVERY automated message protection, not just the message-threat, phishing, link,
 * invite and scam-image checks. A server's scam-report category (that server's "Red Flags") is full of quoted scam
 * links, invites, screenshots and pings posted as evidence: nothing there may be deleted, warned, timed out,
 * kicked or banned, and nothing there may count towards the poster's spam history either.
 *
 * Each protection below: a message in the ignored category, and in a thread under it, is skipped and not
 * counted; the same message elsewhere is still handled. The real isIgnoredChannel runs against a stubbed
 * database (the category is the only ignore row): no query reaches MariaDB.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const G = '100000000000020005';
const RICKROLL_GUILD = '100000000000020006';   // a server that removes rickrolls
const CAT = '918080041609330738';          // "Red Flags": on the ignore list
const REPORTS = '918080041609330752';      // a channel in it
const THREAD = '918080041609330753';       // a thread under that channel
const OTHER_CAT = '918080041609330852';
const GENERAL = '918080041609330853';
const GENERAL2 = '918080041609330854';
const GENERAL3 = '918080041609330855';

// ── stubbed database ─────────────────────────────────────────────────────────

const COMMISSION_CFG = { guild_id: G, enabled: 1, channel_ids: null, phrases: null, soft_sell_enabled: 0, dm_user: 0, log_channel_id: null, review_channel_id: null };
const AUTOMOD_RULES = [
    { id: 1, guild_id: G, filter_type: 'antiSpam', is_enabled: 1, action: 'delete', config: JSON.stringify({ message_limit: 2, time_period: 30 }), ignored_channels: null, ignored_roles: null },
    { id: 2, guild_id: G, filter_type: 'massMention', is_enabled: 1, action: 'delete', config: JSON.stringify({ max_mentions: 5 }), ignored_channels: null, ignored_roles: null },
];
const SPAM_CFG = { guild_id: G, enabled: 1, max_messages: 5, time_window: 30, max_mentions: 3, max_emojis: 10, max_repeated_chars: 15, action: 'delete' };

const sql = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(q, args) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    sql.push(flat);
    if (/^SELECT kind, target_id, via_role_id FROM protection_allowlist/.test(flat)) return [[{ kind: 'category', target_id: CAT, via_role_id: null }]];
    if (/FROM commission_spam_config/.test(flat) && /^SELECT/.test(flat)) return [[COMMISSION_CFG]];
    if (/FROM link_policy_config/.test(flat)) return [[{ guild_id: args?.[0], enabled: 0, rickroll_enabled: args?.[0] === RICKROLL_GUILD ? 1 : 0 }]];
    if (/FROM automod_rules WHERE guild_id = \? AND is_enabled = 1/.test(flat)) return [AUTOMOD_RULES];
    if (/FROM automod_spam_config/.test(flat)) return [[SPAM_CFG]];
    if (/^SELECT/i.test(flat)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });

// ── fake Discord objects ─────────────────────────────────────────────────────

function makeGuild(id = G) {
    const modLog = { id: '918080041609331351', name: 'mod-log', sent: [], isTextBased: () => true, send: async function (p) { this.sent.push(p); return { id: 'm' }; } };
    const channels = new Collection([[modLog.id, modLog]]);
    return { id, name: 'Test server', ownerId: '1', client: { user: { id: '2' } }, channels: { cache: channels, fetch: async (cid) => channels.get(cid) ?? null }, members: { me: null, cache: new Collection(), fetch: async () => null }, roles: { cache: new Collection() }, modLog };
}

/** A text channel (parent = its category) or a thread (parent = its channel, whose parent is the category). */
function makeChannel(guild, id, { parentId, parentParentId = null, name = 'general' } = {}) {
    const ch = {
        id, guildId: guild.id, name, parentId, parent: { id: parentId, parentId: parentParentId },
        sent: [], isThread: () => parentParentId !== null, isTextBased: () => true,
        send: async function (p) { this.sent.push(p); return { id: 'n', delete: async () => {} }; },
        messages: { fetch: async () => new Collection() },
    };
    return ch;
}

let seq = 0;
function makeMessage(guild, channel, { userId, content = '', mentions = 0, ageDays = 365 } = {}) {
    const author = {
        id: userId, bot: false, tag: `u${userId}#0001`, username: `u${userId}`,
        createdAt: new Date(Date.now() - ageDays * 86400000), createdTimestamp: Date.now() - ageDays * 86400000,
        dms: [], send: async function (p) { this.dms.push(p); },
    };
    const member = {
        id: userId, guild, user: author, joinedTimestamp: Date.now() - 86400000,
        roles: { cache: new Collection(), highest: { position: 0, name: '@everyone', id: guild.id } },
        permissions: { has: () => false }, moderatable: true, kickable: true, bannable: true,
        timeout: async () => { member.punished = 'timeout'; }, kick: async () => { member.punished = 'kick'; }, ban: async () => { member.punished = 'ban'; },
    };
    const users = new Collection(Array.from({ length: mentions }, (_, i) => [`70000000000000000${i}`, { id: `70000000000000000${i}` }]));
    const message = {
        id: `95000000000000${String(++seq).padStart(4, '0')}`, guild, guildId: guild.id, channel, channelId: channel.id,
        author, member, content, system: false, webhookId: null, client: guild.client, createdTimestamp: Date.now(),
        attachments: new Collection(), embeds: [], url: `https://discord.com/channels/${guild.id}/${channel.id}/x`,
        mentions: { users, roles: new Collection(), everyone: false },
        deleted: false, delete: async () => { message.deleted = true; },
    };
    return message;
}

function world(guildId = G) {
    const guild = makeGuild(guildId);
    return {
        guild,
        reports: makeChannel(guild, REPORTS, { parentId: CAT, name: 'scam-reports' }),
        thread: makeChannel(guild, THREAD, { parentId: REPORTS, parentParentId: CAT, name: 'report-1234' }),
        general: makeChannel(guild, GENERAL, { parentId: OTHER_CAT }),
        general2: makeChannel(guild, GENERAL2, { parentId: OTHER_CAT, name: 'chat' }),
        general3: makeChannel(guild, GENERAL3, { parentId: OTHER_CAT, name: 'memes' }),
    };
}

const MENTIONS = (n) => Array.from({ length: n }, (_, i) => `<@70000000000000000${i}>`).join(' ');

// ── the shared check itself ──────────────────────────────────────────────────

test('isIgnoredChannel: the category, a channel in it and a thread under that channel; not elsewhere', async () => {
    const { isIgnoredChannel } = await import('../core/protection-exempt.js');
    const w = world();
    assert.equal(await isIgnoredChannel(w.reports), true);
    assert.equal(await isIgnoredChannel(w.thread), true);
    assert.equal(await isIgnoredChannel(w.general), false);
});

// ── commission filter ────────────────────────────────────────────────────────

test('commission filter: an ad quoted in the report category or its thread stays; the same ad elsewhere is removed', async () => {
    const { checkMessage } = await import('../core/commission-spam-filter.js');
    const w = world();
    const AD = 'Commissions open! DM me for my rates, slots are limited';
    for (const ch of [w.reports, w.thread]) {
        const m = makeMessage(w.guild, ch, { userId: '600000000000000001', content: AD });
        assert.equal(await checkMessage(m), false, ch.name);
        assert.equal(m.deleted, false, `${ch.name}: not deleted`);
    }
    assert.ok(!sql.some(q => q.includes('INSERT INTO commission_spam_decisions')), 'nothing recorded for the ignored channel');
    const m = makeMessage(w.guild, w.general, { userId: '600000000000000001', content: AD });
    assert.equal(await checkMessage(m), true);
    assert.equal(m.deleted, true, 'removed outside the ignore list');
});

// ── AutoMod rules (core/automod.js) ──────────────────────────────────────────

test('AutoMod: mass mentions in the report category or its thread stay; elsewhere the rule deletes', async () => {
    const { processMessage } = await import('../core/automod.js');
    const w = world();
    for (const ch of [w.reports, w.thread]) {
        const m = makeMessage(w.guild, ch, { userId: '600000000000000002', content: `scammer list ${MENTIONS(6)}`, mentions: 6 });
        await processMessage(m);
        assert.equal(m.deleted, false, ch.name);
    }
    const m = makeMessage(w.guild, w.general, { userId: '600000000000000003', content: `look ${MENTIONS(6)}`, mentions: 6 });
    await processMessage(m);
    assert.equal(m.deleted, true, 'the mass-mention rule still acts elsewhere');
});

test('AutoMod message spam: reports in the ignored category do not count towards the duplicate limit', async () => {
    const { processMessage, isUserFiltered } = await import('../core/automod.js');
    const w = world();
    const U = '600000000000000004';
    const TEXT = 'this account sold me fake seeds, screenshots attached';
    // The rule's limit is 2 copies: two in the report channel and thread, then one elsewhere.
    for (const ch of [w.reports, w.thread]) await processMessage(makeMessage(w.guild, ch, { userId: U, content: TEXT }));
    const m = makeMessage(w.guild, w.general, { userId: U, content: TEXT });
    await processMessage(m);
    assert.equal(m.deleted, false, 'one copy outside the ignore list is not spam');
    assert.equal(isUserFiltered(G, U), false, 'not put in the spam filter');
});

// ── advanced AutoMod (patterns, message / mention / emoji spam) ──────────────

test('advanced AutoMod: nothing tracked or acted on in the ignored category; elsewhere mention spam acts', async () => {
    const { default: AdvancedAutomodManager } = await import('../core/advanced-automod-manager.js');
    const mgr = new AdvancedAutomodManager({ user: { id: '2' } });
    const acted = [];
    mgr.executeSpamAction = async (msg, cfg, kind) => { acted.push({ kind, channel: msg.channel.id }); };
    const w = world();
    const U = '600000000000000005';
    for (let i = 0; i < 6; i++) {
        for (const ch of [w.reports, w.thread]) {
            assert.equal(await mgr.checkMessage(makeMessage(w.guild, ch, { userId: U, content: `report ${i} ${MENTIONS(5)}` })), false);
        }
    }
    assert.equal(acted.length, 0, 'no action in the ignored category');
    assert.equal(mgr.spamTracking.has(`${G}_${U}`), false, 'nothing counted towards message spam');
    assert.equal(await mgr.checkMessage(makeMessage(w.guild, w.general, { userId: U, content: `hey ${MENTIONS(5)}` })), true);
    assert.deepEqual(acted, [{ kind: 'mention_spam', channel: GENERAL }]);
    // Twelve reports above, one message here: only this one counts (the message-spam limit is 5).
    assert.equal(mgr.spamTracking.get(`${G}_${U}`).messages.length, 1, 'only the message outside the ignore list is tracked');
});

// ── adaptive spam (the guild's setting is BAN) ───────────────────────────────

function adaptive() {
    return import('../core/adaptive-spam-manager.js').then(({ default: AdaptiveSpamManager }) => {
        const mgr = new AdaptiveSpamManager({ user: { id: '2', tag: 'Bot#0001', username: 'Bot', bot: true } });
        for (const t of mgr.intervals) clearInterval(t);
        const calls = { action: [], profile: 0 };
        mgr.getConfig = async () => ({ enabled: 1, action: 'ban', cross_channel_threshold: 3, decisive_channel_count: 3, action_threshold: 80, exempt_channels: null });
        mgr.getOrCreateProfile = async () => { calls.profile++; return { spam_score: 0 }; };
        mgr.updateProfile = async () => {};
        mgr.calculateSpamScore = async () => 0;
        mgr.logCrossChannelSpam = async () => {};
        mgr.recordCrossChannelAction = async () => {};
        mgr.triggerSpamAction = async (msg, cfg, score) => { calls.action.push({ channel: msg.channel.id, score }); };
        return { mgr, calls };
    });
}

test('adaptive spam: the same report in the category and its thread is not tracked; a 3-channel spread elsewhere is', async () => {
    const { mgr, calls } = await adaptive();
    const w = world();
    const U = '600000000000000006';
    const TEXT = 'SCAM ALERT: this user sends fake nitro links, do not click https://dlscordgift-claim.com';
    for (const ch of [w.reports, w.thread]) assert.equal(await mgr.analyzeMessage(makeMessage(w.guild, ch, { userId: U, content: TEXT })), false);
    assert.equal(mgr.recentMessages.has(`${G}_${U}`), false, 'no recent-message history');
    assert.equal(mgr.messageHashes.size, 0, 'no cross-channel cluster');
    assert.equal(calls.profile, 0, 'no spam profile touched');

    // Elsewhere: the decisive spread (3 channels) still acts.
    const V = '600000000000000007';
    const results = [];
    for (const ch of [w.general, w.general2, w.general3]) results.push(await mgr.analyzeMessage(makeMessage(w.guild, ch, { userId: V, content: TEXT })));
    assert.deepEqual(results, [false, false, true]);
    assert.equal(calls.action.length, 1);
    assert.equal(calls.action[0].channel, GENERAL3);
    mgr.stop();
});

test('adaptive spam: reports in the ignored category do not add to a spread the member then continues elsewhere', async () => {
    const { mgr, calls } = await adaptive();
    const w = world();
    const U = '600000000000000008';
    const TEXT = 'heads up, this person is running a giveaway scam in DMs';
    for (const ch of [w.reports, w.thread]) await mgr.analyzeMessage(makeMessage(w.guild, ch, { userId: U, content: TEXT }));
    // Two channels outside: below the 3-channel spread. Counting the category and thread would make it 4.
    for (const ch of [w.general, w.general2]) assert.equal(await mgr.analyzeMessage(makeMessage(w.guild, ch, { userId: U, content: TEXT })), false);
    assert.equal(calls.action.length, 0, 'not banned for talking elsewhere after reporting');
    assert.deepEqual(mgr.recentMessages.get(`${G}_${U}`).map(m => m.channelId), [GENERAL, GENERAL2]);
    mgr.stop();
});

// ── self-bot detection ───────────────────────────────────────────────────────

function selfbot() {
    return import('../core/selfbot-detection-manager.js').then(({ default: SelfbotDetectionManager }) => {
        const mgr = new SelfbotDetectionManager({ user: { id: '2' } });
        for (const t of mgr.intervals) clearInterval(t);
        const calls = { triggered: [] };
        mgr.getConfig = async () => ({ enabled: 1, exempt_roles: null, min_response_time_ms: 0, message_burst_window_ms: 60000, message_burst_threshold: 3, pattern_threshold: 0 });
        mgr.triggerDetection = async (msg, cfg, detections) => { calls.triggered.push({ channel: msg.channel.id, types: detections.map(d => d.type) }); };
        return { mgr, calls };
    });
}

test('self-bot detection: a burst of reports in the category is not tracked; the same burst elsewhere is detected', async () => {
    const { mgr, calls } = await selfbot();
    const w = world();
    const U = '600000000000000009';
    for (let i = 0; i < 3; i++) {
        for (const ch of [w.reports, w.thread]) assert.equal(await mgr.analyzeMessage(makeMessage(w.guild, ch, { userId: U, content: `evidence ${i}` })), false);
    }
    assert.equal(mgr.userBehavior.has(`${G}_${U}`), false, 'no behaviour tracked');
    assert.equal(mgr.lastMessages.has(REPORTS) || mgr.lastMessages.has(THREAD), false);
    assert.equal(calls.triggered.length, 0);

    // Not counted: one message elsewhere after the burst above is no burst.
    assert.equal(await mgr.analyzeMessage(makeMessage(w.guild, w.general, { userId: U, content: 'hello' })), false);
    assert.equal(mgr.userBehavior.get(`${G}_${U}`).messages.length, 1);

    const V = '600000000000000010';
    const out = [];
    for (let i = 0; i < 3; i++) out.push(await mgr.analyzeMessage(makeMessage(w.guild, w.general, { userId: V, content: `spam ${i}` })));
    assert.deepEqual(out, [false, false, true]);
    assert.equal(calls.triggered[0].types.includes('message_burst'), true);
    mgr.stop();
});

// ── stand-alone message listeners ────────────────────────────────────────────

test('anti-scam flagging: a wallet address quoted in a report is not sent to the mod log; elsewhere it is', async () => {
    const { default: antiScam } = await import('../events/antiScamDetection.js');
    const w = world();
    const TEXT = 'scammer asked me to send payment to 0x52908400098527886E0F7030069857D2E4169EE7';
    for (const ch of [w.reports, w.thread]) await antiScam.execute(makeMessage(w.guild, ch, { userId: '600000000000000011', content: TEXT }));
    assert.equal(w.guild.modLog.sent.length, 0);
    await antiScam.execute(makeMessage(w.guild, w.general, { userId: '600000000000000011', content: TEXT }));
    assert.equal(w.guild.modLog.sent.length, 1);
});

test('marketplace account-age filter: honours the ignore list', async () => {
    const { default: marketplace } = await import('../events/marketplaceFilter.js');
    const w = world();
    const reportMarket = makeChannel(w.guild, '918080041609330762', { parentId: CAT, name: 'marketplace-scam-reports' });
    const reportThread = makeChannel(w.guild, '918080041609330763', { parentId: reportMarket.id, parentParentId: CAT, name: 'marketplace-report' });
    const market = makeChannel(w.guild, '918080041609330862', { parentId: OTHER_CAT, name: 'marketplace' });
    for (const ch of [reportMarket, reportThread]) {
        const m = makeMessage(w.guild, ch, { userId: '600000000000000012', content: 'this seller scammed me', ageDays: 1 });
        await marketplace.execute(m);
        assert.equal(m.deleted, false, ch.name);
    }
    const m = makeMessage(w.guild, market, { userId: '600000000000000012', content: 'WTS stuff', ageDays: 1 });
    await marketplace.execute(m);
    assert.equal(m.deleted, true, 'a new account in a normal marketplace channel is still removed');
});

test('rickroll filter: honours the ignore list', async () => {
    const { default: rickroll } = await import('../events/rickrollFilter.js');
    const w = world(RICKROLL_GUILD);
    const LINK = 'they sent me this https://youtu.be/dQw4w9WgXcQ';
    for (const ch of [w.reports, w.thread]) {
        const m = makeMessage(w.guild, ch, { userId: '600000000000000013', content: LINK });
        await rickroll.execute(m);
        assert.equal(m.deleted, false, ch.name);
    }
    const m = makeMessage(w.guild, w.general, { userId: '600000000000000013', content: LINK });
    await rickroll.execute(m);
    assert.equal(m.deleted, true);
});

// ── wiring ───────────────────────────────────────────────────────────────────

test('wiring: every automated message protection asks isIgnoredChannel', () => {
    for (const f of [
        // covered before
        'core/ai-moderation.js', 'core/auto-escalation.js', 'core/image-blocklist.js', 'core/link-filter.js', 'core/message-threats.js',
        'core/phishing-detection-manager.js', 'core/word-filter.js', 'events/inviteLinkFilter.js',
        // covered now
        'core/commission-spam-filter.js', 'core/automod.js', 'core/advanced-automod-manager.js', 'core/adaptive-spam-manager.js',
        'core/selfbot-detection-manager.js', 'events/antiScamDetection.js', 'events/marketplaceFilter.js', 'events/rickrollFilter.js',
    ]) assert.match(read(f), /isIgnoredChannel\(/, f);

    // The live-promotion filter inline in events/messageCreate.js.
    const mc = read('events/messageCreate.js');
    assert.match(mc, /isLivePromotion && livePromoFilterOn && !\(await isIgnoredChannel\(message\.channel\)\)/);

    // AutoMod keeps each rule's own ignored channels as well.
    assert.match(read('core/automod.js'), /function ruleSkips\(rule, message\)/);

    // Secret scanning still runs everywhere (it only removes a leaked token), and logging is untouched.
    assert.doesNotMatch(read('core/secret-scanner.js'), /isIgnoredChannel/);
    assert.doesNotMatch(read('core/log-manager.js'), /isIgnoredChannel/);

    // The AuditBot runs adaptive spam on its own, outside messageCreate: the guard lives inside analyzeMessage.
    const asm = read('core/adaptive-spam-manager.js');
    const analyze = asm.slice(asm.indexOf('async analyzeMessage('), asm.indexOf('this.recentMessages.set(key, [])'));
    assert.match(analyze, /isIgnoredChannel\(channel\)/);
});
