// Leaked-secret scanner (core/secret-scan-logic.js, core/secret-scanner.js) and the redaction before storage
// (utils/message-cache.js messageRow). Every fake secret is BUILT at run time from pieces, so this file never holds
// anything a secret scanner (ours or the deploy gate's) would flag.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    findSecrets, containsSecret, redactSecrets, resetAdvice, describeFound, safeSummary, plausibleSnowflake,
} from '../core/secret-scan-logic.js';
import { scanMessage, dmText, noticeText, _setDepsForTest } from '../core/secret-scanner.js';
import { guardFrom, GUARD_DEFAULTS } from '../core/security-guard-settings.js';

// Deterministic pseudo-random strings over an alphabet.
function rand(n, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', seed = 7) {
    let x = seed;
    let out = '';
    for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out += alphabet[(x >>> 16) % alphabet.length]; }
    return out;
}
const b64url = (s) => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const join = (...p) => p.join('');

const FAKE = {
    discord_token: [b64url('123456789012345678'), rand(6, undefined, 3), rand(38, undefined, 4)].join('.'),
    discord_webhook: join('https://discord.com/api/', 'webhooks/', '1234567890123456789', '/', rand(68, undefined, 5)),
    github_token: join('gh', 'p_', rand(36, undefined, 6)),
    github_pat: join('github', '_pat_', rand(22, undefined, 8), '_', rand(59, undefined, 9)),
    openai_key: join('sk', '-proj-', rand(60, undefined, 10)),
    openai_legacy: join('sk', '-', rand(48, undefined, 11)),
    anthropic_key: join('sk', '-ant-', 'api03-', rand(93, undefined, 12)),
    aws_access_key: join('AK', 'IA', rand(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 13)),
    aws_secret_key: join('aws_secret_', 'access_key = ', rand(40, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+', 14)),
    stripe_key: join('sk', '_live_', rand(32, undefined, 15)),
    stripe_restricted: join('rk', '_test_', rand(40, undefined, 16)),
    google_api_key: join('AI', 'za', rand(35, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-', 17)),
    private_key: join('-----BEGIN ', 'RSA PRIVATE', ' KEY-----\n', rand(64, undefined, 18), '\n', rand(40, undefined, 19), '\n-----END RSA PRIVATE', ' KEY-----'),
    jwt: [b64url('{"alg":"HS256","typ":"JWT"}'), b64url('{"sub":"1234567890","name":"x","iat":1516239022}'), rand(43, undefined, 20)].join('.'),
};
const TYPE_OF = { github_pat: 'github_token', openai_legacy: 'openai_key', stripe_restricted: 'stripe_key' };

test('every kind of secret is found, with its type and last 4 characters', () => {
    for (const [name, value] of Object.entries(FAKE)) {
        const text = `here you go: ${value} thanks`;
        const found = findSecrets(text);
        assert.equal(found.length, 1, `${name}: ${JSON.stringify(found)}`);
        assert.equal(found[0].type, TYPE_OF[name] || name, name);
        assert.equal(found[0].last4.length, 4, name);
        assert.ok(containsSecret(text), name);
    }
});

test('the webhook URL is one finding, not also a token inside it; ptb / discordapp / v10 forms match', () => {
    for (const host of ['https://ptb.discord.com/api/v10/', 'https://discordapp.com/api/', 'https://canary.discord.com/api/v9/']) {
        const url = join(host, 'webhooks/', '987654321098765432', '/', rand(68, undefined, 21));
        const f = findSecrets(url);
        assert.equal(f.length, 1, host);
        assert.equal(f[0].type, 'discord_webhook');
        assert.equal(f[0].last4, url.slice(-4));
    }
});

test('ordinary text, links and ids do not trigger it', () => {
    const clean = [
        'hey everyone, the stream starts at 8pm EST, link in bio',
        'https://discord.com/channels/1342779579168981065/1342779579168981068/1442779579168981065',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG',
        'https://twitch.tv/some_streamer_name and https://kick.com/another.name.here',
        'my user id is 365905620060340224 and the role is 1342779579168981066',
        'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        'uuid 123e4567-e89b-12d3-a456-426614174000 is the session',
        'file.name.with.dots.and.more.dots.in.it.txt',
        join('sk', '-this-is-not-a-key-but-some-words-joined-with-dashes-ok'),
        'ghp_ alone, AKIA alone, AIza alone, sk_live_ alone',
        'base64 aGVsbG8gd29ybGQgdGhpcyBpcyBhIHRlc3Q=',
        'Shipping-Label.Batch42.Warehouse-East-Building-Number-Seven',
        'aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbb.cccccccccccccccccccccccccccccc',
        'eyJub3QiOiJhIGp3dCJ9 is only one part',
        'https://discord.com/api/webhooks/123/short',
        join('AK', 'IA', 'A'.repeat(16)),
    ];
    for (const text of clean) assert.deepEqual(findSecrets(text), [], text);
});

test('a token-shaped string whose first part is not a user id is not a Discord token', () => {
    const notId = [b64url('not-a-snowflake-xx'), rand(6, undefined, 30), rand(38, undefined, 31)].join('.');
    assert.equal(findSecrets(notId).length, 0);
    assert.equal(plausibleSnowflake('123456789012345678'), true);
    assert.equal(plausibleSnowflake('1'), false);
    assert.equal(plausibleSnowflake('99999999999999999999'), false, 'far future');
});

test('redaction replaces each secret and keeps the rest of the text', () => {
    const text = `token ${FAKE.discord_token} and hook ${FAKE.discord_webhook} end`;
    const out = redactSecrets(text);
    assert.ok(!out.includes(FAKE.discord_token));
    assert.ok(!out.includes(FAKE.discord_webhook.split('/').pop()));
    assert.match(out, /^token \[removed: Discord bot token ending .{4}\] and hook \[removed: Discord webhook URL ending .{4}\] end$/);
    assert.equal(redactSecrets('nothing here at all, friend'), 'nothing here at all, friend');
    assert.equal(redactSecrets(null), null);
    assert.equal(redactSecrets(''), '');
});

test('advice, descriptions and summaries hold no secret, only type and last 4', () => {
    const found = findSecrets(`${FAKE.github_token} ${FAKE.aws_access_key} ${FAKE.github_pat}`);
    const all = [resetAdvice(found).join('\n'), describeFound(found), safeSummary(found)].join('\n');
    for (const v of [FAKE.github_token, FAKE.aws_access_key, FAKE.github_pat]) assert.ok(!all.includes(v.slice(0, -4)), 'no secret body');
    assert.equal(resetAdvice(found).length, 2, 'one line per kind');
    assert.equal(describeFound(found), 'a GitHub token and an AWS access key');
    assert.match(safeSummary(found), /^github_token:\.\.\..{4}, aws_access_key:\.\.\..{4}, github_token:\.\.\..{4}$/);
});

test('settings: the scanner and change alerts default on, the drift DM off', () => {
    assert.deepEqual(guardFrom(null), { ...GUARD_DEFAULTS });
    assert.deepEqual(GUARD_DEFAULTS, { secret_scan: true, high_risk_alerts: true, drift_dm_owner: false });
    assert.deepEqual(guardFrom({ secret_scan: false, drift_dm_owner: 1, junk: 1 }), { secret_scan: false, high_risk_alerts: true, drift_dm_owner: true });
});

// ── the live side with a fake message ─────────────────────────────────────────

function fakeMessage(content, { dmFails = false, canManage = true, deleteError = null } = {}) {
    const calls = { deleted: 0, dms: [], channel: [] };
    const me = { id: 'bot' };
    const message = {
        id: String(Math.floor(Math.random() * 1e15) + 1e17),
        content,
        url: 'https://discord.com/channels/1/2/3',
        webhookId: null,
        author: {
            id: '200000000000000001', bot: false, tag: 'someone#0001', username: 'someone',
            send: async (payload) => { if (dmFails) { const e = new Error('Cannot send messages to this user'); e.code = 50007; throw e; } calls.dms.push(payload.content); },
        },
        guild: { id: '300000000000000001', name: 'Test Server', members: { me } },
        channel: {
            id: '400000000000000001', name: 'general', toString: () => '<#400000000000000001>',
            permissionsFor: () => ({ has: (p) => (p === 8192n ? canManage : true) }),
            send: async (payload) => { calls.channel.push(payload); return { delete: async () => {} }; },
        },
        client: { botId: 'default' },
        delete: async () => { if (deleteError) throw deleteError; calls.deleted++; },
    };
    return { message, calls };
}

function capture() {
    const lines = [];
    const entries = [];
    _setDepsForTest({
        getGuardSettings: async () => ({ ...GUARD_DEFAULTS }),
        logFeatureEvent: async (g, a, d) => { entries.push({ guild: g(), action: typeof a === 'function' ? a() : a, details: d() }); },
        logger: { warn: (m, meta) => lines.push([m, meta]), debug: () => {}, info: () => {} },
    });
    return { lines, entries };
}

test('a pasted bot token: deleted, author DMed with reset advice, logged with the type only (the mod card shows the last 4)', async () => {
    const { lines, entries } = capture();
    const { message, calls } = fakeMessage(`can someone help, my bot token is ${FAKE.discord_token}`);
    assert.equal(await scanMessage(message), true);
    assert.equal(calls.deleted, 1);
    assert.equal(calls.dms.length, 1);
    assert.match(calls.dms[0], /removed your message in \*\*Test Server\*\* \(#general\) because it contained a Discord bot token/);
    assert.match(calls.dms[0], /Reset Token/);
    assert.equal(calls.channel.length, 0, 'no channel notice when the DM worked');
    const everything = JSON.stringify({ dms: calls.dms, lines, entries });
    assert.ok(!everything.includes(FAKE.discord_token), 'the secret appears nowhere');
    assert.ok(!everything.includes(FAKE.discord_token.slice(0, 30)), 'not even its start');
    assert.ok(everything.includes(FAKE.discord_token.slice(-4)), 'its last 4 are noted');
    assert.equal(entries[0].action, 'automod.secretRemoved');
    assert.match(lines[0][0], /^\[SecretScanner\] Removed a message with discord_token in 300000000000000001 \(author told: dm\)$/);
    assert.ok(!JSON.stringify(lines).includes(FAKE.discord_token.slice(-4)), 'the log file line carries the type only, not even the last 4');
});

test('DMs closed: a short channel notice that mentions the author and names no secret', async () => {
    capture();
    const { message, calls } = fakeMessage(`key: ${FAKE.openai_key}`, { dmFails: true });
    assert.equal(await scanMessage(message), true);
    assert.equal(calls.deleted, 1);
    assert.equal(calls.channel.length, 1);
    const notice = calls.channel[0];
    assert.match(notice.content, /^<@200000000000000001>, I removed your message because it contained an OpenAI API key\./);
    assert.deepEqual(notice.allowedMentions, { users: ['200000000000000001'] });
    assert.ok(!notice.content.includes(FAKE.openai_key.slice(0, -4)));
});

test('no Manage Messages: not deleted, the author is still told, the log says to delete it by hand', async () => {
    const { entries } = capture();
    const { message, calls } = fakeMessage(`aws ${FAKE.aws_access_key}`, { canManage: false });
    assert.equal(await scanMessage(message), true);
    assert.equal(calls.deleted, 0);
    assert.match(calls.dms[0], /I could not remove it, so please delete it yourself/);
    assert.match(entries[0].details.title, /not removed/);
});

test('another bot of ours already deleted it (Unknown Message): stop quietly, no second DM', async () => {
    capture();
    const err = Object.assign(new Error('Unknown Message'), { code: 10008 });
    const { message, calls } = fakeMessage(`hook ${FAKE.discord_webhook}`, { deleteError: err });
    assert.equal(await scanMessage(message), true);
    assert.equal(calls.dms.length, 0);
});

test('scanner switched off: the message is left up but still stops the pipeline (never passed on)', async () => {
    capture();
    _setDepsForTest({ getGuardSettings: async () => ({ ...GUARD_DEFAULTS, secret_scan: false }) });
    const { message, calls } = fakeMessage(`pk ${FAKE.stripe_key}`);
    assert.equal(await scanMessage(message), true);
    assert.equal(calls.deleted, 0);
    assert.equal(calls.dms.length, 0);
});

test('clean messages, bots and webhooks pass through untouched', async () => {
    capture();
    const { message, calls } = fakeMessage('just a normal message with https://example.com/page');
    assert.equal(await scanMessage(message), false);
    const bot = fakeMessage(`t ${FAKE.discord_token}`).message;
    bot.author.bot = true;
    assert.equal(await scanMessage(bot), false);
    assert.equal(calls.deleted, 0);
});

test('dm and notice texts are pure and carry no secret', () => {
    const found = findSecrets(FAKE.jwt);
    const dm = dmText({ guildName: 'G', channelName: 'c', found, edited: true });
    assert.match(dm, /removed your edited message in \*\*G\*\* \(#c\) because it contained a JSON Web Token/);
    assert.ok(!dm.includes(FAKE.jwt.slice(0, 20)));
    assert.match(noticeText({ userId: '1', found, deleted: false }), /^<@1>, your message contains a JSON Web Token\. Delete it/);
});

// ── never stored, never passed on (wiring) ───────────────────────────────────

test('message_logs rows are redacted before they are written (messageRow)', async () => {
    const { messageRow } = await import('../utils/message-cache.js');
    const row = messageRow({
        id: '1', content: `my token ${FAKE.discord_token}`, attachments: new Map(), embeds: [],
        author: { id: '2', tag: 'x', bot: false }, guild: { id: '3' }, channel: { id: '4' }, webhookId: null,
    });
    assert.ok(!row.content.includes(FAKE.discord_token));
    assert.match(row.content, /^my token \[removed: Discord bot token ending .{4}\]$/);
});

test('the scanner runs first in messageCreate and stops the message; edits, the voice reader and logs are covered', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    const mc = read('events/messageCreate.js');
    const scanAt = mc.indexOf('if (await scanSecrets(message)) return;');
    assert.ok(scanAt > 0, 'messageCreate calls the scanner');
    for (const later of ['recordNetworkMessage(message)', 'handlePrefixCommand(message)', 'processMessage(']) {
        const at = mc.indexOf(later);
        assert.ok(at === -1 || at > scanAt, `${later} runs after the scanner`);
    }
    assert.ok(mc.indexOf('if (message.author.bot) return;') < scanAt, 'after the bot check');
    assert.match(read('events/messageUpdate.js'), /if \(await scanSecrets\(newMessage, \{ edited: true \}\)\) return;/);
    assert.match(read('events/voiceReaderMessage.js'), /if \(containsSecret\(message\.content\)\) return;/);
    const lm = read('core/log-manager.js');
    assert.match(lm, /content = redactSecrets\(live\.content\) \|\| null;/);
    assert.match(lm, /const newContent = redactSecrets\(newMessage\.content\);/);
    assert.match(read('events/messageDeleteBulk.js'), /const rawContent = redactSecrets\(/);
    const cache = read('utils/message-cache.js');
    assert.match(cache, /content: redactSecrets\(message\.content\) \|\| null,/);
    assert.match(cache, /embeds_json: redactSecrets\(serializeEmbedSummary\(summarizeEmbeds\(message\)\)\),/);
});
