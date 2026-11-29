import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchResponder, ruleMatches, cleanRule, cleanPhraseLists, makeLoadResponders } from '../services/certifried-bot/auto-responder.js';
import { responderRule } from '../dashboard/routes/channel-bot-commands.js';

/*
 * Wave B keyword phrase groups (gap #47; services/certifried-bot/auto-responder.js): all-of and any-of groups, "must not contain",
 * named phrase lists (@name) and the "which rule fired" text. Pure; no chat is sent.
 */
const R = (id, o) => ({ id, trigger_text: o.trigger || `group ${id}`, match_type: o.type || 'groups', response: 'hi', cooldown: 10, rule_json: o.rule ? JSON.stringify(o.rule) : null });
const lists = { questions: ['where', 'how do i', 'what is'], spoilers: ['ending', 'final boss'] };

test('all of: every phrase must be there (whole words); any of: at least one', () => {
    const r = { all: ['discord', 'link'], any: [] };
    assert.equal(ruleMatches(r, 'whats the discord link?', lists).ok, true);
    assert.equal(ruleMatches(r, 'discord please', lists).ok, false);
    assert.equal(ruleMatches(r, 'discordlink', lists).ok, false, 'whole words only');
    assert.equal(ruleMatches({ any: ['hi', 'hello'] }, 'hello there', lists).matched, 'any: hello');
    assert.equal(ruleMatches({}, 'anything', lists).ok, false, 'an empty rule never fires');
});

test('@lists: inside "any of" any phrase from the list; inside "all of" one phrase from the list is enough', () => {
    assert.equal(ruleMatches({ all: ['discord'], any: ['@questions'] }, 'how do i join the discord', lists).matched, 'all: discord · any: @questions (how do i)');
    assert.equal(ruleMatches({ all: ['@questions', 'discord'] }, 'where is the discord', lists).ok, true);
    assert.equal(ruleMatches({ all: ['@questions', 'discord'] }, 'the discord', lists).ok, false);
    assert.equal(ruleMatches({ any: ['@missing'] }, 'where', lists).ok, false, 'an unknown list stands for nothing');
});

test('must not contain: blocks a phrase group and a plain trigger alike', () => {
    assert.equal(ruleMatches({ any: ['boss'], none: ['@spoilers'] }, 'the final boss was hard', lists).ok, false);
    const rs = [R(1, { type: 'contains', trigger: 'discord', rule: { none: ['unsubscribe'] } }), R(2, { rule: { any: ['discord'] } })];
    const hit = matchResponder(rs, 'discord unsubscribe', new Map(), 1000, { lists });
    assert.equal(hit?.id, 2, 'the plain responder is skipped, the next one fires');
    assert.equal(hit.matched, 'any: discord');
    assert.equal(matchResponder([R(1, { type: 'contains', trigger: 'discord' })], 'join discord', new Map(), 1000).matched, 'contains: discord', 'old responders say which rule fired too');
});

test('cooldown still applies to phrase groups', () => {
    const rs = [R(1, { rule: { any: ['hello'] } })];
    const fired = new Map([[1, 1000]]);
    assert.equal(matchResponder(rs, 'hello', fired, 5000, { lists }), null);
    assert.equal(matchResponder(rs, 'hello', fired, 12_000, { lists })?.id, 1);
});

test('saves: rules and phrase lists are checked; a phrase group needs all-of or any-of', () => {
    assert.deepEqual(cleanRule({ all: 'Discord, LINK, discord', any: ['@questions'], none: '' }).value, { all: ['discord', 'link'], any: ['@questions'], none: [] });
    assert.equal(cleanRule({ any: ['@bad name'] }).errors.length, 1);
    assert.equal(cleanRule({ all: Array.from({ length: 40 }, (_, i) => `w${i}`) }).errors.length, 1);
    const l = cleanPhraseLists('questions: where, how do i\nGreetings: hi, hello\nbad name: x');
    assert.deepEqual(l.value, { questions: ['where', 'how do i'], greetings: ['hi', 'hello'] });
    assert.equal(l.errors.length, 1);
    assert.equal(responderRule({ rule: { none: ['x'] } }, 'groups').error.length > 0, true);
    assert.equal(responderRule({ rule: {} }, 'contains').value, null);
    assert.equal(JSON.parse(responderRule({ rule: { any: ['hi'] } }, 'groups').value).any[0], 'hi');
});

test('the loader carries the channel\'s phrase lists with the responders', async () => {
    const pool = { execute: async (sql) => (/tokes_channels/.test(sql) ? [[{ features_enabled: JSON.stringify({ phrase_lists: lists }) }]] : [[R(1, { rule: { any: ['@questions'] } })]]) };
    const rows = await makeLoadResponders({ pool })(91_000_001);
    assert.deepEqual(rows.lists, lists);
    assert.equal(matchResponder(rows, 'where do i go', new Map(), 1, { lists: rows.lists })?.matched, 'any: @questions (where)');
});
