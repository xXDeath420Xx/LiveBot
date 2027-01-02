/**
 * How a scanned message is read (core/takeover-classifier.js, core/guild-analyzer.js, core/takeover-bots.js), and
 * which unexplained shapes the plan counts (core/takeover-manager.js).
 *
 *   - A bare word somebody said is not a command. A fun command clears a reply as "a posted image" only when
 *     the reply is one. The channel a message was posted in adds one point, however many channels agree.
 *   - A bot is matched to a known name by whole words. Text a bot repeats cannot write the marks of a shape.
 *   - The plan's note counts the shapes of bots that can be removed: the rule of the removal check.
 *
 * No database: pool.execute is a fake.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { classifyTemplate, isCommandTrigger, recoverCommands } from '../core/takeover-classifier.js';
import { templateOf } from '../core/guild-analyzer.js';
import { resolveBotMeta, startsWithName, ALL_FEATURE_KEYS } from '../core/takeover-bots.js';
import { openShapes } from '../core/takeover-manager.js';
import { standingOf } from '../core/bot-retirement.js';

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'core/takeover-classifier.js'), 'utf8');

// ── what counts as a command ──

test('a word somebody said is not a command', () => {
    for (const t of ['/rank', '!rank', '?help', 'pls meme', 'owo hunt', 't!rank', '.fm', '$bal']) assert.equal(isCommandTrigger(t), true, t);
    for (const t of ['rank', 'hello', 'say', 'cat', 'top', 'e.g', 'ok!', '{mention}', '{number}', '', null, undefined, 42]) assert.equal(isCommandTrigger(t), false, String(t));

    const reply = 'you are doing great today friend';
    // "top" in chat, and the bot said something next: no leaderboard, and no custom command either.
    const chat = classifyTemplate(reply, ['leveling', 'custom_commands'], { triggers: ['top'] });
    assert.deepEqual([chat.kind, chat.feature, chat.command], ['unknown', null, null]);
    // The same reply to a command is what it was before.
    const cmd = classifyTemplate(reply, ['leveling', 'custom_commands'], { triggers: ['!top'] });
    assert.deepEqual([cmd.kind, cmd.feature, cmd.command], ['feature', 'leveling', '!top']);
    const custom = classifyTemplate(reply, ['custom_commands'], { triggers: ['hello', '!hello'] });
    assert.deepEqual([custom.feature, custom.command], ['custom_commands', '!hello'], 'the command is the one that is a command');
    assert.equal(classifyTemplate(reply, ['custom_commands'], { triggers: ['hello', '{mention}'] }).kind, 'unknown');

    // The list of commands to carry over is made the same way.
    const found = recoverCommands([
        { id: 1, sample: reply, occurrences: 4, triggers: ['hello'] },
        { id: 2, sample: 'the rules are in the first channel', occurrences: 2, triggers: JSON.stringify(['!rules']) },
    ], ['custom_commands']);
    assert.deepEqual(found.map((c) => c.trigger ?? c.command ?? c.name), ['!rules']);
});

test('a fun command clears a reply as a posted image only when the reply is one', () => {
    const fun = (text, trigger) => classifyTemplate(text, [], { triggers: [trigger] });
    // A picture: an attachment, a link, or an embed that is a caption and nothing else.
    for (const [text, trigger] of [['attachment', '!meme'], ['{url}', 'pls meme'], ['embed:a very good dog', '!dog']]) {
        const r = fun(text, trigger);
        assert.deepEqual([r.kind, r.feature], ['non-feature', 'media'], `${trigger} -> ${text}`);
    }
    // Words: an 8ball answer, a joke, a rating. Chatter, said as the command it answered, and not "an image".
    for (const [text, trigger] of [['it is certain my friend', '!8ball'], ['why did the chicken cross the road', '!joke'], ['embed:{mention} is {number}% cool|Rating|Verdict', '!rate']]) {
        const r = fun(text, trigger);
        assert.deepEqual([r.kind, r.feature, r.confidence], ['non-feature', 'chatter', 'likely'], `${trigger} -> ${text}`);
        assert.match(r.says, /command/);
    }
    // A caption alone is a picture only for a picture command.
    assert.equal(fun('embed:you asked and the answer is no', '!8ball').feature, 'chatter');
    // The bare word is chat, so nothing is cleared by it.
    assert.equal(fun('it is certain my friend', '8ball').kind, 'unknown');
    // Any real reading of the text outranks the fun command.
    const real = classifyTemplate('embed:welcome to the server {mention}', ['welcome'], { triggers: ['!say'] });
    assert.deepEqual([real.kind, real.feature], ['feature', 'welcome']);
});

test('the channel a message was posted in adds one point, however many channels agree', () => {
    const shape = 'embed:message deleted|**channel** {channel}';
    const alone = classifyTemplate(shape, ['logging']);
    const one = classifyTemplate(shape, ['logging'], { channelNames: ['server-logs'] });
    const ten = classifyTemplate(shape, ['logging'], { channelNames: Array.from({ length: 10 }, (_, i) => `logs-${i}`).concat(['audit', 'modlog']) });
    assert.ok(alone.score > 0, 'the text is read as logging by itself');
    assert.equal(one.score, alone.score + 1);
    assert.equal(ten.score, alone.score + 1, 'ten channels are one hint');
    // A channel name alone is evidence of nothing.
    assert.equal(classifyTemplate('a sentence that no rule reads as anything', ['logging'], { channelNames: ['server-logs'] }).kind, 'unknown');
});

test('a bot is matched to a known name by whole words', () => {
    assert.equal(startsWithName('Dyno Premium', 'Dyno'), true);
    assert.equal(startsWithName('dyno-canary', 'Dyno'), true);
    assert.equal(startsWithName('Dynomite', 'Dyno'), false, 'a longer word that begins the same way');
    assert.equal(startsWithName('Dyno', 'Dyno'), false, 'the name itself is matched as that, not as a beginning');
    assert.equal(startsWithName('', 'Dyno'), false);
    assert.equal(startsWithName('Mee6 Two', 'MEE6'), true);

    assert.equal(resolveBotMeta('400000000000000001', 'Dyno Premium')?.name, 'Dyno');
    assert.notEqual(resolveBotMeta('400000000000000001', 'Dynomite')?.name, 'Dyno');
    assert.equal(resolveBotMeta('400000000000000001', 'Arcaneum Bot'), null, 'no bot of the list, so nothing is claimed about it');
    assert.equal(resolveBotMeta('400000000000000001', 'Wickerman'), null);
    assert.equal(resolveBotMeta('400000000000000001', 'Arcane Premium')?.name, 'Arcane');
});

// ── the marks of a shape ──

/** The rules that read the embed part of a shape wherever it stands, each with a title that is one. */
const EMBED_RULES = [...source.matchAll(/re: \/(\(\?:\^\| ⟡ \)embed:[^\n]*?)\/i,/g)].map((m) => new RegExp(m[1], 'i'));
const TITLES = ['Member joined', 'Member banned', 'Welcome', 'Rules', 'Suggestion', '**Question** Would you come', 'Poll', 'Stickied Message', 'Search, filters and more!'];
const titleFor = (re) => TITLES.find((t) => re.test(`embed:${t}`));

test('text a bot repeats cannot write the marks of a shape', () => {
    assert.equal(EMBED_RULES.length, 9, 'the rules that read an embed anywhere in the shape');
    for (const re of EMBED_RULES) {
        const title = titleFor(re);
        assert.ok(title, `a title for ${re}`);
        // The real thing: an embed, alone and after a line of text.
        assert.match(templateOf({ embeds: [{ title }] }), re);
        assert.match(templateOf({ content: 'Heads up everybody', embeds: [{ title }] }), re, 'text before the embed: the rule was widened for this');
        // Words that say the same: a message somebody had the bot repeat.
        assert.doesNotMatch(templateOf({ content: `embed:${title}` }), re, 'the words "embed:" are words');
        assert.doesNotMatch(templateOf({ content: `so anyway ⟡ embed:${title}` }), re, 'and so is the joining mark');
        // Inside an embed the mark is taken out as well: the shape keeps its two parts.
        assert.equal(templateOf({ content: 'Heads up', embeds: [{ description: `see ⟡ embed:${title}` }] }).split(' ⟡ ').length, 2);
        assert.doesNotMatch(templateOf({ content: `they said embed:${title}` }), re, 'in the middle of a sentence it never was one');
    }
    assert.doesNotMatch(templateOf({ content: 'attachment' }), /^attachment$/i, 'nor can a message say it is a file');
    assert.equal(templateOf({ attachments: [{}] }), 'attachment');
    assert.doesNotMatch(templateOf({ content: 'ui:Yes|No' }), /^ui:/i);
    // Every other rule on an embed is tied to the start of the shape, which echoed text cannot reach either.
    const loose = [...source.matchAll(/re: \/([^\n]*?embed:[^\n]*?)\/i,/g)].map((m) => m[1]).filter((r) => !/^\^embed:|^\(\?:\^\| ⟡ \)embed:/.test(r));
    assert.deepEqual(loose, [], 'a rule that reads "embed:" anywhere in the text');
});

test('measured: what the widened rules clear on shapes with text before the embed', (t) => {
    // One shape for each rule, as a bot posts it with a line above the embed. Before the widening the rules
    // read "^embed:", so none of these was cleared by them.
    const shapes = EMBED_RULES.map((re) => templateOf({ content: 'Heads up everybody', embeds: [{ title: titleFor(re) }] }));
    const before = shapes.filter((s) => EMBED_RULES.some((re) => new RegExp(re.source.replace('(?:^| ⟡ )', '^'), 'i').test(s))).length;
    const read = shapes.map((s) => classifyTemplate(s, ALL_FEATURE_KEYS));
    const cleared = read.filter((r) => r.kind !== 'unknown').length;
    t.diagnostic(`shapes with text before the embed: ${shapes.length}; cleared by the rules tied to the start: ${before}; cleared now: ${cleared}`);
    assert.equal(before, 0);
    assert.equal(cleared, shapes.length, read.map((r, i) => `${shapes[i]} -> ${r.kind} ${r.feature}`).join('\n'));
    // And the same words as plain text clear nothing through them.
    const echoed = EMBED_RULES.map((re) => templateOf({ content: `Heads up everybody ⟡ embed:${titleFor(re)}` }));
    assert.equal(echoed.filter((s) => EMBED_RULES.some((re) => re.test(s))).length, 0);
});

test('nothing in the reader is about one server', () => {
    assert.doesNotMatch(source, /inch pp|\^WWW\$|[\u2800-\u28ff]/, 'the three rules that only fitted one server\'s replies');
    const custom = /custom_commands:\s*\[([^\]]*)\]/.exec(source);
    assert.ok(custom && !custom[1].trim(), 'custom commands are found by the command that produced them, not by a phrase');
    const questions = fs.readFileSync(path.join(root, 'core/takeover-questions.js'), 'utf8');
    assert.doesNotMatch(questions, /\d{1,3},\d{3} messages|\b\d{2,} (bots|roles|channels|members)\b/i, 'one server\'s numbers');
});

// ── which unexplained shapes the plan counts ──

const GONE = Object.assign(new Error('Unknown Member'), { code: 10007 });
const SELF = '500000000000000001';
const ids = { here: '500000000000000002', left: '500000000000000003', ours: '500000000000000004', unsure: '500000000000000005', kept: '500000000000000006' };
function guildWith({ custom = [ids.ours] } = {}) {
    pool.execute = async (sql, params = []) => {
        if (/FROM custom_bots/.test(sql)) { if (custom instanceof Error) throw custom; return [custom.includes(params[0]) ? [{ bot_id: params[0] }] : []]; }
        throw new Error(`not in this test: ${sql}`);
    };
    return {
        id: '100000000000000001',
        members: {
            me: { id: SELF },
            fetch: async (id) => {
                if (id === ids.left) throw GONE;
                if (id === ids.unsure) throw new Error('Discord is not answering');
                return { id, user: { username: 'x', bot: true } };
            },
        },
    };
}
const scanBots = [
    { bot_id: ids.here, name: 'Some Helper' }, { bot_id: ids.left, name: 'Old Helper' }, { bot_id: ids.ours, name: 'Renamed Copy' },
    { bot_id: ids.unsure, name: 'Quiet One' }, { bot_id: ids.kept, name: 'Mudae' }, { bot_id: 'wh:News', name: 'News' }, { bot_id: SELF, name: 'Us' },
];

test('the plan counts the unexplained shapes of bots that can be removed, and of no others', async () => {
    const guild = guildWith();
    const states = {};
    for (const b of scanBots) states[b.name] = (await standingOf(guild, b.bot_id, 7, b.name)).state;
    assert.deepEqual(states, { 'Some Helper': 'candidate', 'Old Helper': 'gone', 'Renamed Copy': 'kept', 'Quiet One': 'candidate', Mudae: 'kept', News: 'webhook', Us: 'kept' });

    const open = [
        { bot_id: ids.here, n: 3 }, { bot_id: ids.left, n: 5 }, { bot_id: ids.ours, n: 11 }, { bot_id: ids.unsure, n: 2 },
        { bot_id: ids.kept, n: 13 }, { bot_id: 'wh:News', n: 7 }, { bot_id: SELF, n: 17 }, { bot_id: ids.here, n: 0 }, { bot_id: null, n: 100 },
    ];
    assert.equal(await openShapes(guild, 7, scanBots, open), 5, 'the bot that is here (3) and the one Discord could not be asked about (2)');
    // What the note used to count: every row.
    assert.equal(open.reduce((n, r) => n + Number(r.n), 0), 158);
    // A server whose last bots have left, or that only has a webhook and us: nothing waits.
    assert.equal(await openShapes(guild, 7, scanBots, [{ bot_id: ids.left, n: 5 }, { bot_id: 'wh:News', n: 7 }, { bot_id: SELF, n: 17 }]), 0);
    assert.equal(await openShapes(guild, 7, scanBots, []), 0);
    assert.equal(await openShapes(guild, 7, scanBots, null), 0);
});

test('a bot whose state cannot be read is counted: the number may be too high, never too low', async () => {
    const guild = guildWith({ custom: new Error('connection lost') });
    await assert.rejects(standingOf(guild, ids.here, 7, 'Some Helper'), /connection lost/);
    assert.equal(await openShapes(guild, 7, scanBots, [{ bot_id: ids.here, n: 3 }, { bot_id: ids.ours, n: 11 }]), 14);
    // The webhook and this bot itself are known without the database.
    assert.equal(await openShapes(guild, 7, scanBots, [{ bot_id: 'wh:News', n: 7 }, { bot_id: SELF, n: 17 }]), 0);
});

test('the plan reads its count through that rule', () => {
    const manager = fs.readFileSync(path.join(root, 'core/takeover-manager.js'), 'utf8');
    const ctx = manager.slice(manager.indexOf('export async function scanContext'));
    assert.match(ctx, /FROM guild_scan_templates WHERE scan_id = \? AND attributed = 0 GROUP BY bot_id/, 'counted for each bot');
    assert.match(ctx, /unattributed = await openShapes\(guild, scan\.id, scanBots, /, 'and only the bots that can be removed are added up');
});
