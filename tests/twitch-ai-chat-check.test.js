/*
 * The AI check of Twitch chat (LIVE-16, 29 December 2026). It asked one AI only; when that went silent nothing was checked for six days,
 * and nobody was told.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { cfTime } from '../dashboard/services/time-tag.js';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
const { default: pool } = await import('../utils/db.js');
const { default: axios } = await import('axios');
const { default: logger } = await import('../utils/logger.js');
const { moderateChat, scoreSentimentBatch, chatCheckStatus, moodCheckStatus, MOOD_BATCH } = await import('../core/twitch-ai.js');

const MAIN = 'http://127.0.0.1:1#main:35b', SMALL = 'http://127.0.0.1:2#small:7b!chat_moderate';
const HOUR = 3600_000;
const warned = [];
logger.warn = (m) => { warned.push(m); };

let bids = 700;
/** A channel that lets the AI check its chat; up: which of the two answer. */
function channel({ up = ['main:35b', 'small:7b'], cap = 200 } = {}) {
    const bid = String(++bids);
    const x = { bid, up: new Set(up), asked: [], log: [], queue: [], at: Date.now() };
    pool.execute = async (sql, p) => {
        const q = sql.replace(/\s+/g, ' ').trim();
        if (/^SELECT guild_id, ai_enabled/.test(q)) return [[{ guild_id: '1', ai_enabled: 1, ai_provider_preference: 'fallback_chain', ai_ollama_url: `${MAIN},${SMALL}`, ai_ollama_model: null, ai_daily_call_cap: cap, ai_cloud_consent: 0 }]];
        if (/^SELECT ai_chat_mod_enabled/.test(q)) return [[{ ai_chat_mod_enabled: 1 }]];
        if (/FROM twitch_chat_message_samples/.test(q)) return [[{ id: 1, chatter_user_id: '5', chatter_user_login: 'rude', message_text: 'something nasty' }, { id: 2, chatter_user_id: '6', chatter_user_login: 'nice', message_text: 'hello' }]];
        if (/^SELECT COUNT\(\*\) AS n FROM twitch_ai_provider_log/.test(q)) return [[{ n: x.log.filter((l) => !/ok = 1/.test(q) || l.ok).length }]];
        if (/^INSERT INTO twitch_ai_provider_log/.test(q)) x.log.push({ model: p[3], feature: p[4], ok: p[8], created_at: new Date(x.at) });
        if (/^INSERT INTO twitch_ai_mod_queue/.test(q)) x.queue.push(p[2]);
        const mine = x.log.filter((l) => l.feature === p?.[0]);
        if (/^SELECT model, created_at FROM twitch_ai_provider_log/.test(q)) return [mine.filter((l) => l.ok).slice(-1)];
        if (/^SELECT MIN\(created_at\) AS since/.test(q)) return [[{ since: mine.filter((l) => !l.ok && l.created_at > p.at(-1))[0]?.created_at || null }]];
        return [/^SELECT/.test(q) ? [] : { affectedRows: 1 }];
    };
    pool.query = pool.execute;
    axios.post = async (_url, body) => {
        x.asked.push(body.model);
        if (!x.up.has(body.model)) throw new Error('connect ECONNREFUSED');
        return { data: { response: /"flags"/.test(body.prompt) ? '{"flags":[{"i":0,"quote":"something nasty","severity":"high"}]}' : '{"scores":[{"i":0,"s":0}]}' } };
    };
    return x;
}

test('the better AI is asked alone as long as it answers; when it does not, the smaller one checks', async () => {
    const x = channel();
    assert.equal((await moderateChat(x.bid)).flagged, 1);
    assert.deepEqual(x.asked, ['main:35b']);
    assert.deepEqual(await chatCheckStatus(x.bid), { state: 'ok' });

    const y = channel({ up: ['small:7b'] });
    assert.equal((await moderateChat(y.bid)).flagged, 1);
    assert.deepEqual([y.asked, y.queue], [['main:35b', 'small:7b'], ['rude']]);
    y.at += HOUR;
    assert.deepEqual(await chatCheckStatus(y.bid, y.at), { state: 'small' });
});

test('when nobody has answered for a day the page can say so, since when, and the log says it once', async () => {
    const x = channel({ up: [] });
    const start = x.at;
    assert.equal((await moderateChat(x.bid)).ok, false);
    assert.deepEqual(await chatCheckStatus(x.bid, start + 23 * HOUR), { state: 'ok' }, 'not after a hiccup');
    assert.deepEqual(await chatCheckStatus(x.bid, start + 25 * HOUR), { state: 'silent', since: new Date(start) });

    // it goes silent while the clock runs on; the log gets one line a day
    x.log[0].created_at = new Date(start - 26 * HOUR); x.log[1].created_at = new Date(start - 26 * HOUR);
    warned.length = 0;
    await moderateChat(x.bid); await moderateChat(x.bid);
    assert.equal(warned.filter((m) => /no AI has answered the chat check/.test(m)).length, 1);

    x.up.add('small:7b');
    await moderateChat(x.bid);
    assert.equal((await chatCheckStatus(x.bid, start + 48 * HOUR)).state, 'small', 'it works again, also when nobody streams for two days');
});

test('tries that nobody answered do not use up the day\'s number of calls', async () => {
    const x = channel({ up: ['small:7b'], cap: 4 });
    for (let i = 0; i < 4; i++) assert.equal((await scoreSentimentBatch(x.bid, [{ id: i, message_text: 'hi' }])).ok, true, `call ${i + 1}`);
    assert.match((await scoreSentimentBatch(x.bid, [{ id: 9, message_text: 'hi' }])).error, /daily cap/);
});

test('the review page shows it in plain words', async () => {
    const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
    const page = (check) => ejs.renderFile(path.join(views, 'twitch-analytics-mod-queue.ejs'), { cfTime, user: { id: '1', username: 'staff' }, guildId: '1', guildName: 'A server', broadcasterLogin: 'alice', queue: [], isSuperAdmin: false, result: null, check }, { views: [views] });
    assert.match(await page({ state: 'silent', since: new Date('2026-12-23T08:00:00Z') }), /No AI has answered since <time [^>]*>23 Dec 2026<\/time>, so chat messages are not being checked\./);
    assert.match(await page({ state: 'small' }), /A smaller one checks the chat and finds much less/);
    for (const quiet of [{ state: 'ok' }, null]) assert.doesNotMatch(await page(quiet), /No AI has answered|A smaller one checks/);
});

test('the mood is asked in small questions, one after the other, and what was scored is kept when one fails', async () => {
    const x = channel({ up: ['small:7b'] });
    const answer = axios.post, sizes = [];
    let running = 0, failAt = 99;
    axios.post = async (url, body) => {
        if (body.model !== 'small:7b') return answer(url, body);
        assert.equal(++running, 1, 'never two at once');
        await new Promise((r) => setImmediate(r));
        running--;
        const n = Number(body.prompt.match(/exactly (\d+) entries/)[1]);
        if (sizes.length === failAt) throw new Error('timeout of 60000ms exceeded');
        sizes.push(n);
        return { data: { response: JSON.stringify({ scores: Array.from({ length: n }, (_, i) => ({ i, s: 1 })) }) } };
    };
    const lines = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, message_text: `line ${i}` }));
    const written = [], execute = pool.execute;
    pool.execute = async (sql, p) => { if (/INSERT INTO twitch_ai_message_sentiments/.test(sql)) written.push(p[0]); return execute(sql, p); };
    const r = await scoreSentimentBatch(x.bid, lines(60));
    assert.deepEqual([r.ok, r.scored, sizes], [true, 50, [MOOD_BATCH, MOOD_BATCH, 10]], 'fifty an hour, as before');
    assert.deepEqual(written, lines(50).map((l) => l.id), 'every line once, with its own score');
    sizes.length = 0; written.length = 0; failAt = 1;
    const half = await scoreSentimentBatch(x.bid, lines(50));
    assert.deepEqual([half.ok, half.scored, written.length], [false, MOOD_BATCH, MOOD_BATCH]);
    pool.execute = execute;
});

test('the page says since when nobody has answered about the mood; the check of the chat is counted on its own', async () => {
    const x = channel({ up: [] });
    await scoreSentimentBatch(x.bid, [{ id: 1, message_text: 'hi' }]);
    assert.deepEqual(await moodCheckStatus(x.bid, x.at + 23 * HOUR), { state: 'ok' });
    assert.equal((await moodCheckStatus(x.bid, x.at + 25 * HOUR)).state, 'silent');
    assert.deepEqual(await chatCheckStatus(x.bid, x.at + 25 * HOUR), { state: 'ok' });
    const src = (await import('node:fs')).readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views/twitch-analytics.ejs'), 'utf8');
    const from = src.indexOf("<% if (alertCfg.ai_enabled && alertCfg.ai_auto_sentiment && d.moodCheck"), part = src.slice(from, src.indexOf('<% } %>', from) + 7);
    const page = (moodCheck, more = {}) => ejs.render(part, { cfTime, TZO: {}, d: { moodCheck }, alertCfg: { ai_enabled: 1, ai_auto_sentiment: 1, ...more } });
    assert.match(page({ state: 'silent', since: new Date('2026-12-23T08:00:00Z') }), /No AI has answered since <time [^>]*>[^<]*23 Dec[^<]*<\/time>, so the mood is not being scored\./);
    for (const quiet of [page({ state: 'ok' }), page({ state: 'small' }), page(null), page({ state: 'silent', since: new Date() }, { ai_auto_sentiment: 0 })]) assert.doesNotMatch(quiet, /No AI/);
});
