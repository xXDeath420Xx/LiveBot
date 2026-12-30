/*
 * Removing a message the Twitch chat filters caught (services/certifried-bot/automod.js, filter-punish.js twitchFilterDelete): with
 * the streamer's own sign-in like the timeouts, never the whole chat, and nobody is told off for a message that is still there.
 * The Chat filters page says when a message could not be removed. In-memory tables: no database, no Twitch.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import pool from '../utils/db.js';
import { checkAutomod, clearChannelFeaturesCache } from '../services/certifried-bot/automod.js';
import { twitchFilterDelete, createOffenceLog } from '../services/certifried-bot/filter-punish.js';
import { createStudioToolsRouter } from '../dashboard/routes/studio-web-tools.js';
import { studioPage } from './fixtures/studio-page.js';

const BID = '900000001';
const real = { query: pool.query, execute: pool.execute };
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

/** A stream bot whose Twitch sign-in may do `scopes`; deletes: what Twitch was asked to remove. */
function streamBot({ scopes = ['moderator:manage:chat_messages'], refuses = null, linked = true } = {}) {
    const deletes = [];
    const store = { profilesForChannel: async () => (linked ? [{ profileId: 7 }] : []), getTwitchGrant: async () => ({ twitch_user_id: BID, twitch_login: 'maplehollow_tv', status: 'active', scopes }) };
    return { deletes, sb: { store, helix: { deleteChat: async (pid, id) => { if (refuses) throw new Error(refuses); deletes.push([pid, id]); return { cleared: !id }; } } } };
}

test('a caught message goes with the streamer\'s own sign-in; without a message id nothing is sent, which would clear the chat', async () => {
    const s = streamBot();
    let bot = 0;
    const del = (o) => twitchFilterDelete({ broadcasterId: BID, messageId: 'aaaa-1111', getSb: async () => s.sb, asBot: async () => { bot++; }, ...o });
    assert.deepEqual(await del(), { ok: true, error: null });
    assert.deepEqual([s.deletes, bot], [[[7, 'aaaa-1111']], 0]);
    for (const messageId of [undefined, null, '', 'bad id']) assert.equal((await del({ messageId })).ok, false);
    assert.deepEqual([s.deletes.length, bot], [1, 0]);
});

test('without that permission the bot tries itself; when it is no moderator either, the reason is one the streamer can fix', async () => {
    const no = async () => { throw new Error('403'); };
    const old = streamBot({ scopes: ['moderator:manage:banned_users'] });
    assert.equal((await twitchFilterDelete({ broadcasterId: BID, messageId: 'a', getSb: async () => old.sb, asBot: async () => {} })).ok, true);
    const r = await twitchFilterDelete({ broadcasterId: BID, messageId: 'a', getSb: async () => old.sb, asBot: no });
    assert.equal(r.ok, false); assert.match(r.error, /remove chat messages.*Reconnect Twitch on Connections/);
    assert.match((await twitchFilterDelete({ broadcasterId: BID, messageId: 'a', getSb: async () => streamBot({ linked: false }).sb, asBot: no })).error, /Link this Twitch channel/);
    assert.match((await twitchFilterDelete({ broadcasterId: BID, messageId: 'a', getSb: async () => streamBot({ refuses: 'You cannot delete a moderator\'s message' }).sb, asBot: no })).error, /moderator's message/);
    assert.equal((await twitchFilterDelete({ broadcasterId: BID, messageId: 'a', getSb: async () => { throw new Error('starting'); }, asBot: no })).ok, false);
});

/** One channel row; what the filters write to it lands in `row`. */
function channel(features) {
    const row = { channel_name: 'maplehollow_tv', features_enabled: JSON.stringify(features) };
    const db = async (sql, p = []) => {
        if (/^\s*SELECT features_enabled FROM tokes_channels/.test(sql)) return [p[0] === 'maplehollow_tv' ? [row] : []];
        if (/JSON_REMOVE/.test(sql)) { const f = JSON.parse(row.features_enabled); delete f.filter_trouble; row.features_enabled = JSON.stringify(f); return [{ affectedRows: 1 }]; }
        if (/filter_trouble/.test(sql)) { assert.equal(p.at(-1), BID); row.features_enabled = JSON.stringify({ ...JSON.parse(row.features_enabled), filter_trouble: JSON.parse(p[0]) }); return [{ affectedRows: 1 }]; }
        throw new Error(`unexpected SQL: ${sql}`);
    };
    Object.assign(pool, { query: db, execute: db });
    clearChannelFeaturesCache('maplehollow_tv'); clearChannelFeaturesCache('elsewhere');
    return { row, trouble: () => JSON.parse(row.features_enabled).filter_trouble };
}
async function chat(message, { remove, timeout = async () => ({ ok: false }), to = '#maplehollow_tv' } = {}) {
    const said = []; const asked = [];
    const caught = await checkAutomod({ channel: to, message, tags: { id: 'm1', 'room-id': BID, 'user-id': '501', username: 'pip', 'display-name': 'Pip', badges: {}, emotes: null },
        reply: async (t) => said.push(t), remove: async (o) => { asked.push(o); return remove; }, timeout, offenceLog: createOffenceLog() });
    return { caught, said, asked };
}
const YES = { ok: true, error: null }; const NO = { ok: false, error: 'Reconnect Twitch on Connections and approve it.' };

test('the viewer is told only when the message is gone; one that stands is remembered until a removal works again', async () => {
    const c = channel({ emote_filter: false, automod: { words: 'badword', warn: true } });
    assert.equal((await chat('hello')).caught, false);
    const gone = await chat('a badword here', { remove: YES });
    assert.deepEqual([gone.caught, gone.said.length, gone.asked[0].messageId, c.trouble()], [true, 1, 'm1', undefined]);
    const stands = await chat('a badword here', { remove: NO });
    assert.deepEqual([stands.caught, stands.said], [true, []], 'still not a command or a keyword, and nobody is told off');
    assert.equal(c.trouble().why, NO.error); assert.ok(Date.now() - Date.parse(c.trouble().at) < 5000);
    const at = c.trouble().at; await chat('a badword here', { remove: NO }); assert.equal(c.trouble().at, at, 'not written for every line');
    await chat('a badword here', { remove: YES });
    assert.equal(c.trouble(), undefined);
});

test('a timeout clears the viewer\'s lines, so it counts as removed', async () => {
    const c = channel({ emote_filter: false, automod: { words: 'badword', warn: true, punish: { words: { action: 'timeout', seconds: 30, windowMin: 10 } } } });
    const r = await chat('badword', { remove: NO, timeout: async () => ({ ok: true }) });
    assert.match(r.said[0], /timed out for 30 seconds/); assert.equal(c.trouble(), undefined);
    assert.deepEqual((await chat('badword', { remove: NO, timeout: async () => ({ ok: false, error: 'no' }) })).said, []);
});

test('a channel the chat bot does not serve has no filters, not even the old emote-only one', async () => {
    channel({});
    const only = { id: 'm1', 'room-id': BID, 'user-id': '501', username: 'pip', badges: {}, emotes: { 25: ['0-4'] } };
    const run = (to) => checkAutomod({ channel: to, message: 'Kappa', tags: only, remove: async () => YES, offenceLog: createOffenceLog() });
    assert.equal(await run('#elsewhere'), false);
    assert.equal(await run('#maplehollow_tv'), true, 'a served channel that never chose keeps it, as its page says');
});

test('the Chat filters page says when a message could not be removed, and when the sign-in may not remove any', async () => {
    const trouble = { at: '2026-12-29T14:05:00.000Z', why: NO.error };
    const api = async (features, scopes) => {
        const row = { id: 31, channel_id: BID, channel_name: 'maplehollow_tv', features_enabled: JSON.stringify(features) };
        const { sb } = streamBot({ scopes });
        Object.assign(sb.store, { ensureProfile: async () => ({ id: 7 }), getProfileByOwner: async () => ({ id: 7 }), listChannels: async () => [{ platform: 'twitch', platform_user_id: BID }] });
        const a = express();
        a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '1' }; next(); }, createStudioToolsRouter({ getSb: async () => sb, db: { execute: async () => [[row]] }, gw: {} }));
        const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
        try { return await (await fetch(`http://127.0.0.1:${s.address().port}/stream/bot/api/chat-filters`)).json(); } finally { s.closeAllConnections?.(); s.close(); }
    };
    const note = async (answer) => {
        const p = await studioPage('studio-web-filters', { scripts: ['studio-web/common.js', 'studio-web/filters.js'], api: { 'GET /stream/bot/api/chat-filters': answer } });
        return p.$('swf-rm-note').hidden ? null : p.text('swf-rm-text');
    };
    const all = ['moderator:manage:chat_messages', 'moderator:manage:banned_users'];
    assert.equal(await note(await api({}, all)), null, 'nothing wrong, nothing said');
    assert.match(await note(await api({ filter_trouble: trouble }, all)), /^A message a filter caught could not be removed \(.+\)\. Reconnect Twitch on Connections and approve it\.$/);
    assert.match(await note(await api({}, ['moderator:manage:banned_users'])), /remove chat messages.*only where CertiFried's bot is a moderator in your channel\.$/);
});
