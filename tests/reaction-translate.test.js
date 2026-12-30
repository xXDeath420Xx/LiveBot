import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleTranslateReaction, removePendingTranslations, _resetDedupe } from '../core/translate/reaction-translate.js';

beforeEach(() => _resetDedupe());

const CFG = { enabled: 1, reactions: 1, languages: ['en', 'de', 'es'], reaction_delete_after_min: 10 };

function setup({ emoji = '🇬🇧', cfg = CFG, content = 'hallo wie geht es dir', author = { id: 'a1', bot: false }, msgId = 'm1', result = { text: 'hello how are you', from: 'de', to: 'en' }, prefs = {}, voiceOut = false, webhookId = null } = {}) {
    const replies = [];
    const sent = { deleted: false, delete: async () => { sent.deleted = true; } };
    const timers = [];
    const calls = [];
    const message = {
        id: msgId, guildId: 'g1', content, author, webhookId, partial: false,
        reply: async (p) => { replies.push(p); return sent; },
    };
    const reaction = { emoji: { name: emoji }, message, partial: false };
    const deps = {
        getConfig: async () => cfg,
        prefsOf: async () => prefs,
        isVoiceOptedOut: async () => voiceOut,
        translate: async (t, o) => { calls.push({ t, o }); return result; },
        now: () => 1000,
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
        logWarn: async () => {},
    };
    return { reaction, deps, replies, timers, calls, sent, message };
}
const user = { id: 'u1', bot: false, displayName: 'Ann' };

test('ignores non-flag', async () => {
    const s = setup({ emoji: '👍' });
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), false);
    assert.equal(s.calls.length, 0);
});

test("ignores flag of a language the server didn't enable", async () => {
    const s = setup({ cfg: { ...CFG, languages: ['en', 'es'] }, emoji: '🇩🇪' });
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), false);
    assert.equal(s.calls.length, 0);
});

test('ignores when disabled or reactions off', async () => {
    for (const cfg of [{ ...CFG, enabled: 0 }, { ...CFG, reactions: 0 }]) {
        const s = setup({ cfg });
        assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), false);
        assert.equal(s.calls.length, 0);
    }
});

test('dedupes per message and language', async () => {
    const s = setup();
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(await handleTranslateReaction(s.reaction, { ...user, id: 'u2', displayName: 'Bob' }, s.deps), true);
    assert.equal(s.calls.length, 1);
    assert.equal(s.replies.length, 1);
    // a different language on the same message is a new translation
    const other = { ...s.reaction, emoji: { name: '🇪🇸' } };
    await handleTranslateReaction(other, user, s.deps);
    assert.equal(s.calls.length, 2);
});

test('reply is quiet and deletes itself', async () => {
    const s = setup();
    await handleTranslateReaction(s.reaction, user, s.deps);
    assert.deepEqual(s.replies[0].allowedMentions, { parse: [] });
    assert.ok(s.replies[0].content.startsWith('🇬🇧 hello how are you'));
    assert.ok(s.replies[0].content.endsWith('\n-# asked by Ann'));
    assert.equal(s.calls[0].o.priority, 'background');
    assert.equal(s.calls[0].o.to, 'en');
    assert.equal(s.timers.length, 1);
    assert.equal(s.timers[0].ms, 10 * 60000);
    await s.timers[0].fn();
    assert.equal(s.sent.deleted, true);
});

test('0 minutes means no delete timer', async () => {
    const s = setup({ cfg: { ...CFG, reaction_delete_after_min: 0 } });
    await handleTranslateReaction(s.reaction, user, s.deps);
    assert.equal(s.replies.length, 1);
    assert.equal(s.timers.length, 0);
});

test('skips opted-out author (translation or voice)', async () => {
    for (const o of [{ prefs: { opted_out: 1 } }, { voiceOut: true }]) {
        const s = setup(o);
        assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
        assert.equal(s.calls.length, 0);
        assert.equal(s.replies.length, 0);
    }
});

test('fails closed when the opt-out lookup throws', async () => {
    const s = setup();
    s.deps.prefsOf = async () => { throw new Error('db down'); };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.calls.length, 0);
});

test('skips bot and webhook authors, and untranslatable text', async () => {
    for (const o of [{ author: { id: 'b', bot: true } }, { webhookId: 'w1' }, { content: '<@123> 😀' }]) {
        const s = setup(o);
        assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
        assert.equal(s.calls.length, 0);
        assert.equal(s.replies.length, 0);
    }
});

test('null translation (rate limit / engines down): silent, true, retry allowed', async () => {
    const s = setup({ result: null });
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.replies.length, 0);
    s.deps.translate = async () => ({ text: 'hi there friend' });
    await handleTranslateReaction(s.reaction, user, s.deps);
    assert.equal(s.replies.length, 1);
});

test('fetches partial reaction and message before reading content', async () => {
    const s = setup();
    let fetched = [];
    s.reaction.partial = true;
    s.reaction.fetch = async () => { fetched.push('reaction'); s.reaction.partial = false; };
    s.message.partial = true;
    s.message.fetch = async () => { fetched.push('message'); s.message.partial = false; };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.deepEqual(fetched, ['reaction', 'message']);
    assert.equal(s.replies.length, 1);
});

test('failed partial fetch is a silent no-op', async () => {
    const s = setup();
    s.reaction.partial = true;
    s.reaction.fetch = async () => { throw new Error('Unknown Message'); };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.replies.length, 0);
});

test("failed reply releases the dedupe key so a later reaction translates again", async () => {
    const s = setup();
    const okReply = s.message.reply;
    s.message.reply = async () => { throw new Error("Missing Permissions"); };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.replies.length, 0);
    s.message.reply = okReply;
    await handleTranslateReaction(s.reaction, user, s.deps);
    assert.equal(s.calls.length, 2);
    assert.equal(s.replies.length, 1);
});

test("a synchronous throwing logger cannot break the handler", async () => {
    const s = setup();
    s.deps.logWarn = () => { throw new Error("logger broke"); };
    s.message.reply = async () => { throw new Error("nope"); };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
});

test("default bot in a custom-bot guild does not translate", async () => {
    const s = setup();
    s.reaction.client = { isDefaultBot: true };
    s.deps.ignoreGuild = async () => true;
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), false);
    assert.equal(s.calls.length, 0);
    assert.equal(s.replies.length, 0);
});

test("default bot in a normal guild translates", async () => {
    const s = setup();
    s.reaction.client = { isDefaultBot: true };
    s.deps.ignoreGuild = async () => false;
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.calls.length, 1);
});

test("a custom bot translates without asking", async () => {
    const s = setup();
    s.reaction.client = { isDefaultBot: false };
    s.deps.ignoreGuild = async () => { throw new Error("must not be called"); };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.calls.length, 1);
});

test("ignoreGuild throwing fails closed", async () => {
    const s = setup();
    s.reaction.client = { isDefaultBot: true };
    s.deps.ignoreGuild = async () => { throw new Error("db down"); };
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), false);
    assert.equal(s.calls.length, 0);
});

// ---- fix wave: a flag in the message's own language posts nothing and releases the dedupe key ----

test('flag in the message own language (engine says from === flag): no reply, key released', async () => {
    const s = setup({ emoji: '🇩🇪', content: 'hallo wie geht es dir', result: { text: 'hallo wie geht es dir', from: 'de', to: 'de' } });
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.replies.length, 0);
    assert.equal(s.timers.length, 0);
    // the key was released, so a second ask runs again instead of being silently deduped
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.calls.length, 2);
});

test('translation that equals the source (case and punctuation aside): no reply', async () => {
    const s = setup({ result: { text: 'HALLO, wie geht es dir!', from: 'xx', to: 'en' } });
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.replies.length, 0);
});

test('a real translation is still posted', async () => {
    const s = setup();
    await handleTranslateReaction(s.reaction, user, s.deps);
    assert.equal(s.replies.length, 1);
});

test('flag for pb on a message libre calls pt: nothing is posted (already that language)', async () => {
    const s = setup({ emoji: '🇧🇷', cfg: { ...CFG, languages: ['en', 'pb'] }, result: { text: 'ola, como vai voce', from: 'pt', to: 'pb' } });
    assert.equal(await handleTranslateReaction(s.reaction, user, s.deps), true);
    assert.equal(s.replies.length, 0);
});

test('the bot stops before the time is up: the translation is removed then, and nothing is left for a timer', async () => {
    await removePendingTranslations();   // what the tests before left waiting
    const waits = setup(), over = setup({ msgId: 'm2' }), forever = setup({ msgId: 'm3', cfg: { ...CFG, reaction_delete_after_min: 0 } });
    for (const s of [waits, over, forever]) await handleTranslateReaction(s.reaction, user, s.deps);
    over.timers[0].fn();   // its time came as usual
    over.sent.delete = async () => { throw new Error('not twice'); };
    assert.equal(await removePendingTranslations(), 1);
    assert.deepEqual([waits.sent.deleted, over.sent.deleted, forever.sent.deleted], [true, true, false], 'one a server keeps for good stays');
    assert.equal(await removePendingTranslations(), 0);
});

test('stopping does not wait for a Discord that does not answer', async () => {
    const s = setup();
    s.sent.delete = () => new Promise(() => {});
    await handleTranslateReaction(s.reaction, user, s.deps);
    const started = Date.now();
    assert.equal(await removePendingTranslations(30), 1);
    assert.ok(Date.now() - started < 1000);
});
