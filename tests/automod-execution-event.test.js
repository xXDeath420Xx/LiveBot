import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AutoModerationActionExecution, Collection } from 'discord.js';
import pool from '../utils/db.js';
import { invalidateGuildMappingCache } from '../utils/custom-bot-check.js';

/*
 * Discord's own AutoMod blocked a message: events/autoModerationActionExecution.js gets the hit. The object
 * discord.js hands over has no `client`, and reading one threw on every hit, so the moderators' card, the automatic
 * warning, the log line and "act on AutoMod hits" never happened. These go through the event with the real
 * discord.js class, against a stubbed database.
 */
const G = '100000000000000301';
const G_CUSTOM = '100000000000000302';     // served by a custom bot
const RULE = '100000000000000390';         // the "Filtered words" rule in Discord
const ESC_RULE = '100000000000000391';     // a rule the server told us to act on
const FLAGS = '100000000000000311';
const LOGS = '100000000000000312';
const CHAT = '100000000000000313';
const THREATS = '100000000000000314';
const USER = '100000000000000321';

const writes = [];
let threatRow = null;
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM guild_bot_mapping/.test(q)) return [args[0] === G_CUSTOM ? [{ bot_id: '1' }] : []];
    if (/FROM automod_rules .*word_filter/.test(q)) {
        return [[{ id: 5, is_enabled: 1, config: JSON.stringify({ words: ['badword'], allow: [], flag_channel_id: FLAGS, ping_role_ids: [], native_rule_id: RULE }) }]];
    }
    if (/FROM phishing_config WHERE guild_id = \?$/.test(q)) return [threatRow ? [threatRow] : []];
    if (/FROM logging_config/.test(q)) return [[{ log_channel_id: LOGS, enabled_events: JSON.stringify(['automodAction']), enabled: 1, events_saved_at: new Date() }]];
    if (/^SELECT/i.test(q)) return [[]];
    writes.push({ q, args });
    return [{ affectedRows: 1, insertId: 77 }];
}
pool.execute = answer;
pool.query = answer;
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { writes.length = 0; threatRow = null; invalidateGuildMappingCache(); });

function makeGuild(id, { isDefaultBot = true, ageDays = 900 } = {}) {
    const channel = (cid, name) => ({
        id: cid, name, guild: { id }, parentId: null, sent: [], isTextBased: () => true, toString: () => `<#${cid}>`,
        permissionsFor: () => ({ has: () => true }), messages: { fetch: async () => null },
        send: async function (p) { this.sent.push(p); return { id: '100000000000000399', channelId: cid, edit: async () => {} }; },
    });
    const channels = new Collection([[FLAGS, channel(FLAGS, 'flags')], [LOGS, channel(LOGS, 'server-log')], [CHAT, channel(CHAT, 'chat')], [THREATS, channel(THREATS, 'threats')]]);
    const user = { id: USER, bot: false, tag: 'someone', username: 'someone', createdTimestamp: Date.now() - ageDays * 86400000 };
    const guild = {
        id, name: 'Test server', ownerId: '1', bans: [],
        client: { isDefaultBot, user: { id: '2', tag: 'Bot' }, users: { cache: new Collection([[USER, user]]), fetch: async () => user } },
        channels: { cache: channels, fetch: async (cid) => channels.get(cid) ?? null },
        roles: { cache: new Collection() },
        autoModerationRules: { cache: new Collection() },
        members: { cache: new Collection(), fetch: async () => { throw new Error('gone'); }, ban: async (uid) => { guild.bans.push(uid); },
            me: { permissions: { has: () => true }, roles: { highest: { position: 50, name: 'Bot' } } } },
    };
    return guild;
}

/** What discord.js builds from the gateway payload (client/actions/AutoModerationActionExecution.js). */
function hit(guild, { ruleId = RULE, content = 'you badword', type = 1 } = {}) {
    return new AutoModerationActionExecution({
        guild_id: guild.id, action: { type, metadata: {} }, rule_id: ruleId, rule_trigger_type: 1, user_id: USER,
        channel_id: CHAT, content, matched_keyword: 'badword', matched_content: 'badword',
    }, guild);
}

const { default: event } = await import('../events/autoModerationActionExecution.js');

test('a filtered word Discord blocked: the moderators get the card with its buttons, and the server log a line', async () => {
    const guild = makeGuild(G);
    const action = hit(guild);
    assert.equal(action.client, undefined, 'discord.js: the object carries no client');
    await event.execute(action);

    const [card] = guild.channels.cache.get(FLAGS).sent;
    assert.ok(card, 'the card is posted');
    assert.match(card.embeds[0].data.title, /Blocked by Discord AutoMod/);
    assert.deepEqual(card.components[0].components.map((b) => b.data.label), ['Warn', 'Mute', 'Kick', 'Ban', 'Dismiss']);
    const [log] = guild.channels.cache.get(LOGS).sent;
    assert.ok(log, 'the hit is in the server log');
    assert.ok(writes.some((w) => /INSERT INTO phishing_detections/.test(w.q)), 'and on record');
    assert.ok(writes.some((w) => /INSERT INTO audit_logs/.test(w.q)));
});

test('a server a custom bot serves is left to that bot', async () => {
    const guild = makeGuild(G_CUSTOM);
    await event.execute(hit(guild));
    assert.equal(guild.channels.cache.get(FLAGS).sent.length, 0);
    assert.equal(writes.length, 0);
    const own = makeGuild(G_CUSTOM, { isDefaultBot: false });
    await event.execute(hit(own));
    assert.equal(own.channels.cache.get(FLAGS).sent.length, 1, 'the custom bot itself does handle it');
});

test('"act on AutoMod hits" now acts, and only on the rules the server chose', async () => {
    threatRow = { guild_id: G, enabled: 1, esc_enabled: 1, esc_action: 'ban', esc_review_alerts: 1, esc_rule_ids: JSON.stringify([ESC_RULE]), threat_channel_id: THREATS };
    const { invalidate } = await import('../core/message-threats.js');
    invalidate(G);
    const scam = 'Need help? Open a support ticket here: discord․gg/abcdef to verify and claim';
    const guild = makeGuild(G, { ageDays: 2 });
    await event.execute(hit(guild, { ruleId: '100000000000000395', content: scam }));
    assert.equal(guild.bans.length, 0, 'a rule nobody chose is not acted on');
    await event.execute(hit(guild, { ruleId: ESC_RULE, content: scam }));
    const out = writes.filter((w) => /INSERT INTO phishing_detections/.test(w.q) && w.args.includes('automod_escalation'));
    assert.equal(out.length, 1, 'the hit is scored, acted on and recorded');
    assert.equal(guild.channels.cache.get(THREATS).sent.length, 1);
    invalidate(G);
});
