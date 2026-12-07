import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    handleAutoTranslate, handleAutoTranslateEdit, handleAutoTranslateDelete,
    formatLines, _resetAutoTranslate, _trackedSize,
} from '../core/translate/auto-translate.js';

beforeEach(() => _resetAutoTranslate());

const CFG = { enabled: 1, languages: ['en', 'de', 'es'], auto_channels: ['c1'] };
const TR = { en: 'hello how are you', es: 'hola como estas', de: 'hallo wie geht es dir' };

function setup(o = {}) {
    const { cfg = CFG, content = 'hallo wie geht es dir heute', author = { id: 'a1', bot: false }, msgId = 'm1',
        channelId = 'c1', detected = { lang: 'de', confidence: 0.9 }, prefs = {}, voiceOut = false, webhookId = null,
        system = false, translate } = o;
    const state = { replies: [], edits: [], deletes: [], translateCalls: [], clock: 1000 };
    const message = {
        id: msgId, guildId: 'g1', channelId, content, author, webhookId, system, partial: false,
        reply: async (p) => { state.replies.push(p); return { id: 'r1' }; },
    };
    const deps = {
        getConfig: async () => cfg,
        prefsOf: async () => prefs,
        isVoiceOptedOut: async () => voiceOut,
        detect: async () => detected,
        canTranslate: async () => true,
        translate: translate ?? (async (t, opts) => { state.translateCalls.push(opts); return { text: TR[opts.to], from: opts.from, to: opts.to }; }),
        now: () => state.clock,
        logWarn: async () => {},
        editReply: async (m, id, p) => { state.edits.push({ id, p }); },
        deleteReply: async (m, e) => { state.deletes.push(e.replyId); },
    };
    return { message, deps, state };
}

test('formatLines: one line per language with its flag', () => {
    assert.equal(formatLines([{ lang: 'en', text: 'hi' }, { lang: 'es', text: 'hola' }]), '🇬🇧 hi\n🇪🇸 hola');
});

test('skips non-text', async () => {
    for (const content of ['<@123456789>', '🎉🎉🎉', 'https://tenor.com/view/abc-123', '/ban someone now', '   ', '<:a:123456>']) {
        const s = setup({ content });
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0, content);
        assert.equal(s.state.translateCalls.length, 0, content);
    }
});

test('skips bots, webhooks, system messages, disabled guilds', async () => {
    for (const o of [{ author: { id: 'b', bot: true } }, { webhookId: 'w1' }, { system: true }, { cfg: { ...CFG, enabled: 0 } }]) {
        const s = setup(o);
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0);
    }
});

test('skips channels not listed', async () => {
    const s = setup({ channelId: 'other' });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 0);
});

test('skips when detect confidence < 0.5 or detected language not in server languages', async () => {
    for (const detected of [{ lang: 'de', confidence: 0.4 }, { lang: 'fr', confidence: 0.99 }, null]) {
        const s = setup({ detected });
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0);
    }
    const s = setup({ cfg: { ...CFG, languages: ['en', 'es'] } });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 0);
});

test('skips when there is no other target language', async () => {
    const s = setup({ cfg: { ...CFG, languages: ['de'] } });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 0);
});

test('translates into every other server language', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 1);
    const { content, allowedMentions } = s.state.replies[0];
    assert.equal(content, '🇬🇧 hello how are you\n🇪🇸 hola como estas');
    assert.ok(!content.includes('🇩🇪'));
    assert.deepEqual(allowedMentions, { parse: [], repliedUser: false });
    assert.deepEqual(s.state.translateCalls.map((c) => c.to).sort(), ['en', 'es']);
    assert.ok(s.state.translateCalls.every((c) => c.priority === 'background' && c.from === 'de'));
});

test('one reply even if the same message is handled twice', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 1);
});

test('long translations are cut to fit one 2000-character reply', async () => {
    const s = setup({ translate: async (t, o) => ({ text: 'x'.repeat(1900), from: 'de', to: o.to }) });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 1);
    assert.ok(s.state.replies[0].content.length <= 2000);
    assert.ok(s.state.replies[0].content.startsWith('🇬🇧 x'));
    assert.ok(s.state.replies[0].content.includes('🇪🇸 x'));
});

test('skips opted-out author and privacy-opted-out author', async () => {
    for (const o of [{ prefs: { opted_out: 1 } }, { voiceOut: true }]) {
        const s = setup(o);
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0);
        assert.equal(s.state.translateCalls.length, 0);
    }
    const s = setup();
    s.deps.prefsOf = async () => { throw new Error('db down'); };
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 0);
});

test('rate-limited -> nothing sent', async () => {
    const s = setup({ translate: async () => null });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 0);
    assert.equal(_trackedSize(), 0);
});

test('edit within 10 min edits the reply; after 10 min does nothing', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    s.state.clock += 5 * 60000;
    const edited = { ...s.message, content: 'hallo wie geht es euch allen' };
    await handleAutoTranslateEdit(s.message, edited, s.deps);
    assert.equal(s.state.edits.length, 1);
    assert.equal(s.state.edits[0].id, 'r1');
    assert.deepEqual(s.state.edits[0].p.allowedMentions, { parse: [], repliedUser: false });

    s.state.clock += 6 * 60000;
    await handleAutoTranslateEdit(s.message, edited, s.deps);
    assert.equal(s.state.edits.length, 1);
    assert.equal(s.state.deletes.length, 0);
});

test('edit fetches a partial new message', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    const full = { ...s.message, content: 'hallo wie geht es euch' };
    const partial = { id: 'm1', partial: true, fetch: async () => full };
    await handleAutoTranslateEdit(null, partial, s.deps);
    assert.equal(s.state.edits.length, 1);
});

test('edit to untranslatable or non-server-language text deletes the reply', async () => {
    let s = setup();
    await handleAutoTranslate(s.message, s.deps);
    await handleAutoTranslateEdit(s.message, { ...s.message, content: '🎉🎉🎉' }, s.deps);
    assert.deepEqual(s.state.deletes, ['r1']);
    assert.equal(_trackedSize(), 0);

    _resetAutoTranslate();
    s = setup();
    await handleAutoTranslate(s.message, s.deps);
    s.deps.detect = async () => ({ lang: 'fr', confidence: 0.99 });
    await handleAutoTranslateEdit(s.message, { ...s.message, content: 'bonjour tout le monde' }, s.deps);
    assert.deepEqual(s.state.deletes, ['r1']);
});

test('edit while rate-limited leaves the reply alone', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    s.deps.translate = async () => null;
    await handleAutoTranslateEdit(s.message, { ...s.message, content: 'hallo wie geht es euch' }, s.deps);
    assert.equal(s.state.edits.length, 0);
    assert.equal(s.state.deletes.length, 0);
});

test('edit of an untracked message does nothing', async () => {
    const s = setup();
    await handleAutoTranslateEdit(s.message, s.message, s.deps);
    assert.equal(s.state.edits.length + s.state.deletes.length + s.state.replies.length, 0);
});

test('delete removes reply', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    await handleAutoTranslateDelete(s.message, s.deps);
    assert.deepEqual(s.state.deletes, ['r1']);
    assert.equal(_trackedSize(), 0);
    await handleAutoTranslateDelete(s.message, s.deps);
    assert.deepEqual(s.state.deletes, ['r1']);
});

test('tracking is pruned after 10 minutes and bounded', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    s.state.clock += 11 * 60000;
    const s2 = setup({ msgId: 'm2' });
    s2.state.clock = s.state.clock;
    await handleAutoTranslate(s2.message, s2.deps);
    assert.equal(_trackedSize(), 1);

    _resetAutoTranslate();
    for (let i = 0; i < 5100; i++) {
        const t = setup({ msgId: `b${i}` });
        await handleAutoTranslate(t.message, t.deps);
    }
    assert.ok(_trackedSize() <= 5000);
});

test('embed-only update (same content) does nothing: no detect, no translate, no edit', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    let detects = 0;
    s.deps.detect = async () => { detects++; return { lang: 'de', confidence: 0.9 }; };
    const callsBefore = s.state.translateCalls.length;
    await handleAutoTranslateEdit(s.message, { ...s.message }, s.deps);
    assert.equal(detects, 0);
    assert.equal(s.state.translateCalls.length, callsBefore);
    assert.equal(s.state.edits.length + s.state.deletes.length, 0);
});

test('partial old message with the same content as the tracked entry does nothing', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    let detects = 0;
    s.deps.detect = async () => { detects++; return { lang: 'de', confidence: 0.9 }; };
    const callsBefore = s.state.translateCalls.length;
    await handleAutoTranslateEdit({ id: 'm1', partial: true }, { ...s.message }, s.deps);
    const partialNew = { id: 'm1', partial: true, fetch: async () => ({ ...s.message }) };
    await handleAutoTranslateEdit({ id: 'm1', partial: true }, partialNew, s.deps);
    assert.equal(detects, 0);
    assert.equal(s.state.translateCalls.length, callsBefore);
    assert.equal(s.state.edits.length, 0);
});

test('a real content change still edits, and a following same-content update is ignored', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    const edited = { ...s.message, content: 'hallo wie geht es euch allen' };
    await handleAutoTranslateEdit({ id: 'm1', partial: true }, edited, s.deps);
    assert.equal(s.state.edits.length, 1);
    await handleAutoTranslateEdit({ id: 'm1', partial: true }, { ...edited }, s.deps);
    assert.equal(s.state.edits.length, 1);
});

// ---- fix wave: one-word replies, echoes, other bots' commands, throttling, bulk delete, warning rate limit ----

test('one-word and very short messages get no reply and cost no detect or translate call', async () => {
    for (const content of ['lol', 'nice', 'yes', 'nice one', 'Ja', 'ok cool', 'hahaha', 'wow!!!']) {
        const s = setup({ content });
        let detects = 0;
        s.deps.detect = async () => { detects++; return { lang: 'de', confidence: 0.9 }; };
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0, content);
        assert.equal(s.state.translateCalls.length, 0, content);
        assert.equal(detects, 0, content);
    }
});

test('a real short sentence is translated', async () => {
    const s = setup({ content: 'Guten Morgen zusammen' });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 1);
});

test('mentions, URLs and spoilers do not count as words or letters', async () => {
    for (const content of ['<@123456789> hello', 'lol https://example.com/some/long/path', '||the butler did it|| ok']) {
        const s = setup({ content });
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0, content);
    }
});

test('lines whose translation is the source again (case and punctuation aside) are dropped', async () => {
    const s = setup({ translate: async (t, o) => ({ text: o.to === 'en' ? 'Hallo, wie geht es dir heute!' : TR[o.to], from: 'de', to: o.to }) });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 1);
    assert.equal(s.state.replies[0].content, '🇪🇸 hola como estas');
});

test('every line identical to the source: nothing is sent and nothing is tracked', async () => {
    const s = setup({ translate: async (t, o) => ({ text: t.toUpperCase(), from: 'de', to: o.to }) });
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 0);
    assert.equal(_trackedSize(), 0);
});

test('an edit whose translations all echo the source deletes the existing reply', async () => {
    const s = setup();
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(s.state.replies.length, 1);
    s.deps.translate = async (t, o) => ({ text: t, from: 'de', to: o.to });
    await handleAutoTranslateEdit(s.message, { ...s.message, content: 'hallo wie geht es euch allen' }, s.deps);
    assert.deepEqual(s.state.deletes, ['r1']);
    assert.equal(s.state.edits.length, 0);
});

test("another bot's prefix command is skipped; ordinary text with punctuation is not", async () => {
    for (const content of ['!play some good music', '?help me with this', '$balance of my account', '.rank for all members', ';ban that user now', '>info about this server', '+rep for the helper', '-ping the server please']) {
        const s = setup({ content });
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 0, content);
    }
    for (const content of ['!!! hallo wie geht es dir', '+1 hallo wie geht es dir', 'hallo wie geht es dir!', '¿hallo wie geht es dir?']) {
        _resetAutoTranslate();
        const s = setup({ content });
        await handleAutoTranslate(s.message, s.deps);
        assert.equal(s.state.replies.length, 1, content);
    }
});

test('a throttled guild skips detect and translate entirely, and the reply stays alone on edit', async () => {
    const s = setup();
    let detects = 0;
    s.deps.detect = async () => { detects++; return { lang: 'de', confidence: 0.9 }; };
    s.deps.canTranslate = async () => false;
    await handleAutoTranslate(s.message, s.deps);
    assert.equal(detects, 0);
    assert.equal(s.state.translateCalls.length, 0);
    assert.equal(s.state.replies.length, 0);
});

test('canTranslate is asked for the message guild before detect', async () => {
    const s = setup();
    const order = [];
    s.deps.canTranslate = async (g) => { order.push(`can:${g}`); return true; };
    s.deps.detect = async () => { order.push('detect'); return { lang: 'de', confidence: 0.9 }; };
    await handleAutoTranslate(s.message, s.deps);
    assert.deepEqual(order, ['can:g1', 'detect']);
});

test('bulk deletes: every tracked source takes its reply with it', async () => {
    const sent = [];
    const mk = (id) => {
        const s = setup({ msgId: id });
        s.message.reply = async () => ({ id: `r-${id}` });
        return s;
    };
    const a = mk('b1'); const b = mk('b2'); const c = mk('b3');
    for (const s of [a, b, c]) await handleAutoTranslate(s.message, s.deps);
    const deps = { deleteReply: async (m, e) => { sent.push(e.replyId); }, logWarn: async () => {} };
    for (const message of [a.message, b.message, { id: 'untracked' }, c.message]) await handleAutoTranslateDelete(message, deps);
    assert.deepEqual(sent, ['r-b1', 'r-b2', 'r-b3']);
    assert.equal(_trackedSize(), 0);
});

test('"could not send" is warned at most once a minute per channel', async () => {
    const warns = [];
    let clock = 5000;
    const mk = (id, channelId = 'c1') => {
        const s = setup({ msgId: id, channelId, cfg: { ...CFG, auto_channels: ['c1', 'c2'] } });
        s.message.reply = async () => { throw new Error('Missing Permissions'); };
        s.deps.logWarn = async (m) => { warns.push(m); };
        s.deps.now = () => clock;
        return s;
    };
    for (const id of ['x1', 'x2', 'x3']) { const s = mk(id); await handleAutoTranslate(s.message, s.deps); }
    assert.equal(warns.length, 1);
    const other = mk('x4', 'c2'); await handleAutoTranslate(other.message, other.deps);
    assert.equal(warns.length, 2, 'another channel has its own allowance');
    clock += 61000;
    const later = mk('x5'); await handleAutoTranslate(later.message, later.deps);
    assert.equal(warns.length, 3, 'allowed again after a minute');
});

test('detected pt on a server with pb is treated as pb; zh on a server with zt as zt', async () => {
    for (const [spoken, offered, want] of [['pt', 'pb', 'pb'], ['zh', 'zt', 'zt']]) {
        const s = setup({ msgId: "m-" + spoken, cfg: { ...CFG, languages: ["en", offered] }, detected: { lang: spoken, confidence: 0.9 } });
        s.deps.translate = async (t, o) => { s.state.translateCalls.push(o); return { text: 'hello how are you', from: o.from, to: o.to }; };
        await handleAutoTranslate(s.message, s.deps);
        assert.deepEqual(s.state.translateCalls.map(c => [c.from, c.to]), [[want, 'en']], spoken);
    }
});

test('short text: the first candidate that is a server language wins over a wrong top guess', async () => {
    const detected = { lang: 'fr', confidence: 0.9, candidates: [{ lang: 'fr', confidence: 0.9 }, { lang: 'de', confidence: 0.7 }, { lang: 'en', confidence: 0.2 }] };
    const s = setup({ detected });
    await handleAutoTranslate(s.message, s.deps);
    assert.ok(s.state.translateCalls.length > 0);
    assert.ok(s.state.translateCalls.every(c => c.from === 'de'));
    // no candidate qualifies: left alone
    const s2 = setup({ detected: { ...detected, candidates: [{ lang: 'fr', confidence: 0.9 }, { lang: 'de', confidence: 0.3 }] } });
    await handleAutoTranslate(s2.message, s2.deps);
    assert.equal(s2.state.translateCalls.length, 0);
});
