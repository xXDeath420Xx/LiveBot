/*
 * A forwarded message has empty content; its text and embeds hang on message.messageSnapshots. The phishing check, the link filter and the
 * commission filter read only the content, so a scam link went through as soon as it was forwarded (found on 29 December 2026).
 * utils/message-effective-content.js puts it together for every filter. The first table runs each of them; the second names the places that
 * remove messages and leave forwards alone, with the reason. A new place that removes a message by its text has to go into one of the two.
 */
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Collection, Embed } from 'discord.js';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';
import { effectiveContent } from '../utils/message-effective-content.js';

const G = '100000000000000961', ALERTS = '300000000000000961';
const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const KEY = ['AK', 'IA', 'QWERTY23QWERTY23'].join('');   // made up, and put together here so that no scanner takes this file for a leak
const DISGUISED = 'Support ticket here https://discord.com@evil.example.com/login';
let phishing = {};
const on = { enabled: 1, config: '{}' };
async function answer(sql) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT domain FROM phishing_domains$/.test(q)) return [[{ domain: 'scam.example' }]];
    if (/FROM phishing_config/.test(q)) return [[{ guild_id: G, enabled: 1, scan_images: 0, action: 'ban', alert_channel_id: ALERTS, scam_words_alert: 1, ...phishing }]];
    if (/FROM link_policy_config/.test(q)) return [[{ guild_id: G, enabled: 1, blocked_action: 'delete', unknown_action: 'review', rickroll_enabled: 1 }]];
    if (/FROM link_policy_domains/.test(q)) return [[{ domain: 'a-shop.gg', kind: 'deny' }]];
    if (/FROM commission_spam_config/.test(q)) return [[{ guild_id: G, enabled: 1 }]];
    if (/FROM channel_post_rules/.test(q)) return [[{ guild_id: G, enabled: 1, delete_violations: 1, blocked_link_domains: '["a-shop.gg"]' }]];
    if (/filter_type = 'word_filter'/.test(q)) return [[{ id: 2, is_enabled: 1, config: '{"words":["florble"]}' }]];
    if (/FROM automod_rules/.test(q)) return [[{ id: 1, filter_type: 'banned_words', is_enabled: 1, action: 'delete', config: '{"words":["florble"]}' }]];
    if (/FROM automod_patterns/.test(q)) return [[{ id: 3, guild_id: G, pattern_type: 'contains', pattern: 'florble', action: 'delete', enabled: 1, target: 'message' }]];
    if (/FROM invite_filter_config/.test(q)) return [[{ ...on, use_whitelist: 0, action: 'delete_warn' }]];
    if (/^SELECT/i.test(q)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query };
pool.execute = answer; pool.query = answer;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: Phishing } = await import('../core/phishing-detection-manager.js');
const { invalidate } = await import('../core/message-threats.js');
const { default: configCache } = await import('../utils/configCache.js');
const links = await import('../core/link-filter.js');
const commission = await import('../core/commission-spam-filter.js');
const { enforceChannelPostRules } = await import('../core/channel-post-rules.js');
const words = await import('../core/word-filter.js');
const { scanMessage: scanSecrets, _setDepsForTest } = await import('../core/secret-scanner.js');
const real_ = { getGuardSettings: (await import('../core/security-guard-settings.js')).getGuardSettings, logFeatureEvent: async () => {}, logger: (await import('../utils/logger.js')).default };
const automod = await import('../core/automod.js');
const { default: AdvancedAutomod } = await import('../core/advanced-automod-manager.js');
const { default: invites } = await import('../events/inviteLinkFilter.js');
const { default: rickroll } = await import('../events/rickrollFilter.js');
const { default: scamWords } = await import('../events/antiScamDetection.js');
const manager = new Phishing(null);
await manager.loadDomains({ force: true });
const advanced = new AdvancedAutomod({ user: { id: '1' }, on() {} });

beforeEach(() => { phishing = {}; invalidate(G); configCache.invalidate('phishing_config', G); });
const client = { fetchInvite: async () => ({ guild: { id: '100000000000000999', name: 'Another server' } }) };
/** A post in a server with an alert channel; `alerts` holds what the moderators got. */
function post(content) {
    const m = fakePost(G, { content, client });
    m.alerts = { ...m.channel, id: ALERTS, name: 'alerts', sent: [] };
    m.guild.channels.cache.set(ALERTS, m.alerts);
    return m;
}
const forward = (snapshot) => Object.assign(post(''), { messageSnapshots: new Collection([['1', snapshot]]) });
const embed = (data) => new Embed({ type: 'rich', ...data });

// file -> [a text it acts on, how to run it, is the message gone afterwards]
const READS = {
    'core/phishing-detection-manager.js': ['free nitro https://login.scam.example/x', (m) => manager.checkMessage(m)],
    'core/message-threats.js': [DISGUISED, (m) => { phishing = { obf_enabled: 1, obf_action: 'delete' }; invalidate(G); return manager.checkMessage(m); }],
    'core/link-filter.js': ['look https://a-shop.gg/a', (m) => links.checkMessage(m)],
    'core/commission-spam-filter.js': ['commissions open! dm me for prices', (m) => commission.checkMessage(m)],
    'core/channel-post-rules.js': ['new https://a-shop.gg/a', (m) => enforceChannelPostRules(m)],
    'core/secret-scanner.js': [`the key is ${KEY} ok`, (m) => scanSecrets(m)],
    'core/word-filter.js': ['what a florble', (m) => words.checkMessage(m)],
    'core/automod.js': ['what a florble', (m) => automod.processMessage(m)],
    'core/advanced-automod-manager.js': ['what a florble', (m) => advanced.checkMessage(m)],
    'events/inviteLinkFilter.js': ['join discord.gg/abc', (m) => invites.execute(m)],
    'events/rickrollFilter.js': [VIDEO, (m) => rickroll.execute(m)],
};

/* These act on a message by its text or beside it, and leave a forward alone. */
const LEAVES = {
    'core/adaptive-spam-manager.js': 'counts how often and in how many channels somebody posts, not what the text says',
    'core/auto-escalation.js': 'acts on copies of a message that a filter of the first table has flagged',
    'core/ai-moderation.js': 'judges what a member says to others; forwarded words are somebody else\'s',
    'core/auto-response-manager.js': 'answers what somebody writes',
    'core/counting-manager.js': 'a move in a game is typed',
    'core/prefix-command-manager.js': 'a command is typed',
    'core/proxy/proxy.js': 'posts the member\'s own words again under another name',
    'core/self-promo-handler.js': 'follows the streamer somebody signs up, for links they post themselves',
    'core/showcase-manager.js': 'takes over the member\'s own upload',
    'core/staff-live-forward.js': 'moves a link that staff post',
    'core/starboard-manager.js': 'removes its own posts',
    'events/marketplaceFilter.js': 'goes by the age of the account, not by the text',
    'events/messageCreate.js': '"I am live" from members: a forward is usually the server\'s own go-live post',
    'events/streamSignupTracker.js': 'a sign-up is a link the member posts',
};

for (const [file, [text, run]] of Object.entries(READS)) {
    test(`${file}: the same text is acted on typed, forwarded, and in the embed of a forwarded message`, async () => {
        for (const [how, make] of [['typed', () => post(text)], ['forwarded', () => forward({ content: text, embeds: [] })], ['in an embed', () => forward({ content: '', embeds: [embed({ description: text })] })]]) {
            const m = make();
            await run(m);
            assert.equal(m.deleted, true, how);
        }
        const fine = forward({ content: 'good morning everybody', embeds: [embed({ title: 'Quiz night', url: 'https://youtube.com/@quiz' })] });
        await run(fine);
        assert.equal(fine.deleted, false, 'an ordinary forward stays');
    });
}

test('the scam wording alert reads a forward too; it removes nothing', async () => {
    const m = forward({ content: 'please send payment to me first, then I ship' });
    await scamWords.execute(m);
    assert.equal(m.alerts.sent.length, 1);
    assert.equal(m.deleted, false);
});

test('forwarded scam links are removed and staff are told, but nobody is banned: it may be a warning', async () => {
    const typed = post('free nitro https://scam.example/x');
    await manager.checkMessage(typed);
    assert.equal(typed.member.removed, 'ban', 'control: this server chose Ban');
    const passedOn = forward({ content: 'free nitro https://scam.example/x' });
    assert.equal(await manager.checkMessage(passedOn), true);
    assert.deepEqual([passedOn.deleted, passedOn.member.removed, passedOn.alerts.sent.length], [true, null, 1]);
    assert.match(JSON.stringify(passedOn.alerts.sent[0].embeds[0].data), /forwarded from somewhere else.*No action taken against the user/);

    phishing = { obf_enabled: 1, obf_action: 'ban' }; invalidate(G);
    const own = post(DISGUISED), other = forward({ content: DISGUISED });
    let banned = [];
    for (const m of [own, other]) m.guild.members.ban = async () => { banned.push(m === own ? 'own' : 'forwarded'); m.deleted = true; };
    await manager.checkMessage(own); await manager.checkMessage(other);
    assert.deepEqual(banned, ['own']);
    assert.equal(other.deleted, true);
});

test('what the moderators and the lists get to see is the forwarded text', async () => {
    const kept = [];
    const before = pool.execute;
    pool.execute = async (sql, p) => { if (/INSERT INTO (link_policy|commission_spam)_decisions/.test(sql)) kept.push(p.find((x) => /forwarded words/.test(String(x)))); return before(sql); };
    await links.checkMessage(forward({ content: 'forwarded words https://a-shop.gg/a' }));
    await commission.checkMessage(forward({ content: 'forwarded words: commissions open! dm me for prices' }));
    pool.execute = before;
    assert.equal(kept.filter(Boolean).length, 2);
});

test('a forwarded picture satisfies "pictures only"', async () => {
    const picture = { attachments: new Collection([['1', { name: 'a.png', contentType: 'image/png', url: 'https://cdn.example/a.png' }]]) };
    const rule = async (sql) => (/FROM channel_post_rules/.test(sql) ? [[{ guild_id: G, enabled: 1, delete_violations: 1, require_image: 1 }]] : answer(sql));
    pool.execute = rule;
    try {
        for (const [m, gone] of [[forward(picture), false], [forward({ content: 'only words' }), true]]) {
            configCache.invalidate('channel_post_rules', `${G}:${m.channel.id}`);
            await enforceChannelPostRules(m);
            assert.equal(m.deleted, gone);
        }
    } finally { pool.execute = answer; configCache.invalidate('channel_post_rules', `${G}:300000000000000009`); }
});

test('a secret in a forward: removed, nobody is told to reset what may not be theirs, and it stands nowhere', async () => {
    const seen = [];
    _setDepsForTest({
        getGuardSettings: async () => ({ secret_scan: guard }), logFeatureEvent: async (_g, _k, build) => { seen.push(build()); },
        logger: { warn: (...a) => seen.push(a), debug: (...a) => seen.push(a) },
    });
    let guard = true;
    const m = forward({ content: `the key is ${KEY} ok` });
    assert.equal(await scanSecrets(m), true);
    assert.equal(m.deleted, true);
    assert.match(m.author.dms[0].content, /^I removed the message you forwarded to .* because it contained an AWS/);
    assert.match(m.author.dms[0].content, /It may not be yours\..*If it is yours, reset it/);
    assert.match(seen.find((x) => x.title).description, /^A forwarded message contained .*may belong to somebody else\.$/);

    const shut = forward({ content: '', embeds: [embed({ description: KEY })] });
    shut.author.send = async () => { throw Object.assign(new Error('closed'), { code: 50007 }); };
    await scanSecrets(shut);
    assert.match(shut.channel.sent[0].content, /the message you forwarded because.*If you know whose it is/);
    assert.doesNotMatch(shut.channel.sent[0].content, /[Rr]eset/);
    assert.doesNotMatch(JSON.stringify([seen, m.author.dms, shut.channel.sent]), new RegExp(KEY));

    const typed = post(KEY);
    await scanSecrets(typed);
    assert.match(typed.author.dms[0].content, /^I removed your message/, 'control: a typed one as before');

    guard = false;
    const off = forward({ content: KEY });
    assert.equal(await scanSecrets(off), true, 'switched off: like a typed one, it stays up and nothing else reads it');
    assert.deepEqual([off.deleted, off.author.dms.length], [false, 0]);
    _setDepsForTest(real_);
});

test('of an embed the written ones count, not the preview of a link', () => {
    const text = effectiveContent(forward({ content: 'https://news.example/1', embeds: [
        new Embed({ type: 'article', title: 'Commissions open', description: 'words of the linked site' }),
        embed({ author: { name: 'Shop bot', url: 'https://a.example' }, title: 'T', url: 'https://b.example', description: 'D', fields: [{ name: 'N', value: 'V' }], footer: { text: 'F' } }),
    ] }));
    for (const part of ['https://news.example/1', 'Shop bot', 'https://a.example', 'https://b.example', 'D', 'N', 'V', 'F']) assert.ok(text.includes(part), part);
    assert.doesNotMatch(text, /linked site|Commissions/);
    assert.equal(effectiveContent(post('hello')), 'hello');
    assert.equal(effectiveContent(null), '');
});

test('every place that removes a message by its text is in one of the two tables', () => {
    const root = path.join(import.meta.dirname, '..');
    const found = [];
    for (const dir of ['core', 'events', 'handlers']) for (const f of fs.readdirSync(path.join(root, dir), { recursive: true })) {
        if (!f.endsWith('.js')) continue;
        const file = `${dir}/${f.replaceAll('\\', '/')}`, code = fs.readFileSync(path.join(root, file), 'utf8');
        if (/[mM]essage\.delete\(|\benforce\(\{/.test(code) && /[mM]essage\??\.content\b|effectiveContent/.test(code)) found.push(file);
    }
    assert.deepEqual(found.filter((f) => !(f in READS) && !(f in LEAVES)), [], 'read the text with effectiveContent(message) and add it to READS, or say in LEAVES why a forward does not matter');
    for (const f of Object.keys(READS)) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /effectiveContent\(message\)/, f);
    for (const f of [...Object.keys(READS), ...Object.keys(LEAVES)]) assert.ok(fs.existsSync(path.join(root, f)), `${f} is gone: take it out of the table`);
});
