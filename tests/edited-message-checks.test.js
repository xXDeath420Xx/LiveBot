import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { fakePost } from './fixtures/fake-post.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the voices members made are stored encrypted; their module reads the key while loading

/*
 * A member could post something harmless and edit in an invite, a blocked link or a banned word: only filtered words,
 * leaked secrets and AI moderation looked at edits (audit of 29 December 2026, MOD-16). The same checks as for a new
 * message run on an edit now. They judge only what the edit brought in, never the same content twice, and an edit never
 * counts towards spam. Below, the real filters and the real event handlers run against a stubbed database.
 *
 * Also here, because it is the same chain of checks: a message AutoMod removed goes no further (MOD-55), and the spam
 * limits leave support tickets alone and leave a case behind (MOD-34).
 */
const G = '100000000000000501';
const QUIET = '100000000000000502';      // the invite filter only logs here
const EXEMPT = '300000000000000555';     // the adaptive spam settings' exempt channel
const TICKET = '300000000000000556';
const LISTED = 'evil.example';

const sql = [];
const cases = [];
const CFG = {
    commission: { enabled: 1, channel_ids: null, phrases: null, soft_sell_enabled: 0, dm_user: 0, log_channel_id: null, review_channel_id: null },
    link: { enabled: 1, unknown_action: 'review', monetisation_action: 'review', blocked_action: 'delete', dm_user: 0 },
    spam: { enabled: 1, max_messages: 3, time_window: 30, max_mentions: 3, max_emojis: 10, max_repeated_chars: 15, action: 'warn' },
    phishing: { enabled: 1, action: 'delete', scan_images: 0, log_detections: 0, alert_channel_id: null, obf_enabled: 1, obf_action: 'delete' },
};
const RULES = [
    { id: 1, filter_type: 'banned_words', is_enabled: 1, action: 'delete', config: '{"words":["badword"]}', ignored_channels: null, ignored_roles: null },
    { id: 2, filter_type: 'all_caps', is_enabled: 1, action: 'delete', config: '{"min_length":15,"caps_percentage":70}', ignored_channels: null, ignored_roles: null },
    { id: 3, filter_type: 'anti_spam', is_enabled: 1, action: 'delete', config: '{"message_limit":2,"time_period":30}', ignored_channels: null, ignored_roles: null },
];
let stored = null;       // the stored copy of a message (message_logs)
let personas = [];
async function answer(q, params = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    const guildId = String(params?.[0] ?? '');
    sql.push(flat);
    if (/FROM invite_filter_config/.test(flat)) return [[{ enabled: 1, use_whitelist: 0, action: guildId === QUIET ? 'log_only' : 'delete', log_channel_id: null }]];
    if (/FROM commission_spam_config/.test(flat)) return [[{ guild_id: guildId, ...CFG.commission }]];
    if (/FROM link_policy_config/.test(flat)) return [[{ guild_id: guildId, ...CFG.link }]];
    if (/FROM link_policy_domains/.test(flat)) return [[{ domain: 'blocked-shop.com', kind: 'deny' }]];
    if (/FROM automod_rules WHERE guild_id = \? AND is_enabled = 1/.test(flat)) return [RULES];
    if (/FROM automod_spam_config/.test(flat)) return [[{ guild_id: guildId, ...CFG.spam }]];
    if (/FROM automod_patterns/.test(flat)) return [[{ id: 7, guild_id: guildId, pattern_type: 'contains', pattern: 'secret sale', action: 'delete', reason: null }]];
    if (/FROM phishing_config/.test(flat)) return [[{ guild_id: guildId, ...CFG.phishing }]];
    if (/FROM phishing_domains/.test(flat)) return [[{ domain: LISTED }]];
    if (/FROM tickets WHERE channel_id/.test(flat)) return [params[0] === TICKET ? [{ x: 1 }] : []];
    if (/FROM message_logs/.test(flat)) return [stored ? [stored] : []];
    if (/FROM proxy_members/.test(flat)) return [personas];
    if (/FROM guild_feature_config/.test(flat)) return [[{ config: '{"enabled":true}', settings: '{"enabled":true}', value: '{"enabled":true}' }]];
    if (/moderation_case_counters/.test(flat)) return [{ affectedRows: 1 }];
    if (/LAST_INSERT_ID\(\) AS last/.test(flat)) return [[{ last: 41 }]];
    if (/^INSERT INTO infractions/.test(flat)) { cases.push({ type: params[3], reason: params[4], minutes: params[5] }); return [{ affectedRows: 1, insertId: 1 }]; }
    if (/^SELECT/i.test(flat)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = answer;
pool.query = answer;
pool.getConnection = async () => ({ execute: answer, query: answer, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { checkEditedMessage } = await import('../core/edited-message-checks.js');
const { isUserFiltered } = await import('../core/automod.js');
const { default: PhishingDetectionManager } = await import('../core/phishing-detection-manager.js');
const { default: messageUpdate, textBeforeEdit } = await import('../events/messageUpdate.js');
const { default: inviteFilter } = await import('../events/inviteLinkFilter.js');
const { default: messageCreate } = await import('../events/messageCreate.js');
const phishing = new PhishingDetectionManager(null);
await phishing.loadDomains({ force: true });

let counted = 0;
const client = {
    phishingDetectionManager: phishing,
    adaptiveSpamManager: { getConfig: async () => ({ exempt_channels: JSON.stringify([EXEMPT]) }), analyzeMessage: async () => { counted++; return false; } },
    selfbotDetectionManager: { analyzeMessage: async () => { counted++; return false; } },
};
/** What events/messageUpdate.js runs on an edit. */
const checkEdit = async (m, before) => await inviteFilter.execute(m, { before }) || checkEditedMessage(m, before);
let member = 0;
const nextUser = () => `2000000000000005${String(++member).padStart(2, '0')}`;
const post = (content, options = {}) => fakePost(options.guildId || G, { content, userId: nextUser(), client, ...options });
beforeEach(() => { counted = 0; stored = null; personas = []; cases.length = 0; sql.length = 0; });

const BROUGHT_IN = {
    'an invite': 'come join https://discord.com/invite/abcdef1',
    'a site this server blocks': 'see https://blocked-shop.com/x',
    'a scam link': `claim it at https://login.${LISTED}/now`,
    'a disguised link': 'Your account was flagged. Open a ticket with our support team: https://discord.com@login.example.com/x',
    'a banned word': 'you badword',
    'shouting': 'THIS IS ALL IN CAPITAL LETTERS',
    'a custom pattern': 'my secret sale starts now',
    'a paid-work advert': 'Commissions open! DM me for my rates, slots are limited',
};

for (const [what, text] of Object.entries(BROUGHT_IN)) {
    test(`an edit that brings in ${what} is removed`, async () => {
        const m = post(text);
        assert.equal(await checkEdit(m, 'hello there'), true);
        assert.equal(m.deleted, true);
    });

    test(`${what} that was there before the edit is not judged a second time`, async () => {
        const m = post(`${text} (typo fixed)`);
        assert.equal(await checkEdit(m, text), false);
        assert.equal(m.deleted, false);
        assert.equal(m.channel.sent.length + m.author.dms.length + cases.length, 0, 'nobody is warned again');
    });
}

test('a second blocked site next to one that was there already is still new', async () => {
    const m = post('https://fine-but-unknown.com and https://blocked-shop.com/x');
    assert.equal(await checkEditedMessage(m, 'https://fine-but-unknown.com'), true);
});

test('an unknown site is queued once: not again when its message is edited', async () => {
    const queued = () => sql.filter((q) => /^INSERT INTO link_policy_decisions/.test(q)).length;
    await checkEditedMessage(post('look https://new-shop.com/a'), 'look');
    assert.equal(queued(), 1);
    await checkEditedMessage(post('look at this https://new-shop.com/b'), 'look https://new-shop.com/a');
    assert.equal(queued(), 1);
});

test('edits never count towards spam', async () => {
    const userId = nextUser();
    for (let i = 0; i < 8; i++) {
        const m = post('the same friendly text', { userId });
        assert.equal(await checkEditedMessage(m, `the same friendly tex${i}`), false);
        assert.equal(m.deleted, false);
    }
    assert.equal(isUserFiltered(G, userId), false);
    assert.equal(counted, 0, 'adaptive spam and self-bot detection never saw them');
    assert.equal(cases.length, 0);
});

test('admins, bots, webhooks and channels without message checks are left alone, as for new messages', async () => {
    const text = `you badword https://${LISTED}`;
    for (const m of [
        post(text, { permissions: [PermissionFlagsBits.Administrator] }),
        post(text, { channelId: EXEMPT }),
        Object.assign(post(text), { webhookId: '1' }),
    ]) {
        assert.equal(await checkEditedMessage(m, 'hello'), false);
        assert.equal(m.deleted, false);
    }
    const bot = post(text);
    bot.author.bot = true;
    assert.equal(await checkEditedMessage(bot, 'hello'), false);
});

test('which updates are an edit somebody just made', () => {
    const now = Date.now();
    const old = (content, editedTimestamp = null) => ({ partial: false, content, editedTimestamp });
    const next = (content, at = now - 1000) => ({ content, editedTimestamp: at });
    assert.equal(textBeforeEdit(old('hi'), next('hello'), null, now), 'hi');
    assert.equal(textBeforeEdit(old(''), next('hello'), null, now), '', 'a picture without text got a text');
    assert.equal(textBeforeEdit(old('hi'), next('hi'), null, now), null, 'the same text');
    assert.equal(textBeforeEdit(old('hi', 5), next('hello', 5), null, now), null, 'a link preview or a pin');
    assert.equal(textBeforeEdit({ partial: true, content: null }, next('hello', now - 86_400_000), { content: 'hi' }, now), null, 'an old edit sent again');
    assert.equal(textBeforeEdit({ partial: true, content: null }, next('hello'), { content: 'hi' }, now), 'hi', 'not in memory, but stored');
    assert.equal(textBeforeEdit({ partial: true, content: null }, next('hello'), null, now), null, 'nobody knows what it said');
});

test('the update event runs the checks, and only on a real edit', async () => {
    const edit = async (before, text, editedTimestamp = Date.now()) => {
        const m = post(text);
        m.editedTimestamp = editedTimestamp;
        await messageUpdate.execute({ ...m, content: before, editedTimestamp: null }, m);
        return m.deleted;
    };
    assert.equal(await edit('hello', BROUGHT_IN['an invite']), true);
    assert.equal(await edit('hello', BROUGHT_IN['a site this server blocks']), true);
    assert.equal(await edit('hello', 'hello again'), false);
    assert.equal(await edit('hello', BROUGHT_IN['an invite'], Date.now() - 3_600_000), false);
});

test('a server that only logs invites gets one log line for an invite, not one for every edit', async () => {
    const lines = [];
    const info = logger.info;
    logger.info = (text) => { if (/InviteFilter/.test(text)) lines.push(text); };
    try {
        const text = BROUGHT_IN['an invite'];
        for (const [before, now] of [['hello', text], [text, `${text} tonight`]]) {
            const m = post(now, { guildId: QUIET });
            assert.equal(await checkEdit(m, before), false);
            assert.equal(m.deleted, false);
        }
    } finally { logger.info = info; }
    assert.equal(lines.length, 1);
});

test('a message AutoMod removed goes no further: not reposted under a member persona, no XP', async () => {
    personas = [{ id: 3, user_id: '1', name: 'Alex', display_name: 'Alex', prefix: 'A:', suffix: null, avatar_file: null }];
    let xp = 0;
    const levelingManager = { isEnabledForGuild: async () => true, handleMessageXP: async () => { xp++; } };
    const kept = post('A: hello everyone', { client: { ...client, levelingManager }, channelId: '300000000000000601' });
    await messageCreate.execute(kept);
    assert.equal(kept.channel.reposted.length, 1, 'a normal message is posted under the persona');
    assert.equal(xp, 1);
    const removed = post('A: you badword', { client: { ...client, levelingManager }, channelId: '300000000000000602' });
    counted = 0;
    await messageCreate.execute(removed);
    assert.equal(removed.deleted, true);
    assert.equal(removed.channel.reposted.length, 0, 'the removed one is not');
    assert.equal(xp, 1);
    assert.ok(counted > 0, 'it still counts for the spam detectors');
});

test('spam limits: a case for what was done to the member, and support tickets are left alone', async () => {
    const { default: AdvancedAutomodManager } = await import('../core/advanced-automod-manager.js');
    const limits = new AdvancedAutomodManager(null);
    const burst = async (channelId) => {
        const userId = nextUser();
        let acted = 0;
        for (let i = 0; i < 4; i++) if (await limits.checkMessage(post(`line ${i} of my log`, { userId, channelId }))) acted++;
        return acted;
    };
    assert.equal(await burst(TICKET), 0);
    assert.equal(cases.length, 0);
    assert.equal(await burst('300000000000000603'), 1);
    // AntiSpam cases set the length of the spam rule's own timeouts: these must not add to them.
    assert.deepEqual(cases, [{ type: 'AdaptiveSpam', reason: 'Spam limits, warned: message spam', minutes: null }]);
});
