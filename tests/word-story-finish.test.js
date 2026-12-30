import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-43: the story of a One Word Story channel can be finished: it is posted in full, in several messages when it is long, and the next
 * one starts. Switching the game off posts it too. The command and the session manager are the real ones; tables and messages are fakes.
 */
const G = '900000000000000001', CHANNEL = '800000000000000001', RESULTS = '800000000000000002';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const { default: wordgame } = await import('../commands/games/wordgame.js');
const { createSession, getSessionByChannel } = await import('../core/word-game-manager.js');
const { validateMove, initState, renderStory, storyParts } = await import('../core/games/one-word-story.js');

let db;
beforeEach(() => {
    db = miniSql({
        word_game_sessions: { unique: [['id']], defaults: { ended_at: null }, rows: [] },
        word_game_channels: { unique: [['guild_id', 'channel_id']], rows: [{ guild_id: G, channel_id: CHANNEL, game_type: 'one_word_story' }] },
    });
    db.on(/guild_feature_config/, () => [{ config: JSON.stringify({ announce_channel_id: RESULTS }) }]);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const story = (words) => { let s = initState(); words.forEach((w, i) => { s = validateMove(w, s, { authorId: `10000000000000001${i % 2}` }).nextState; }); return s; };
const open = (words, mode = 'persistent') => createSession({ guildId: G, channelId: CHANNEL, gameType: 'one_word_story', mode, hostUserId: '100000000000000010', state: story(words) });
function command(sub, { staff = true } = {}) {
    const said = [], results = [];
    const channel = { id: RESULTS, guildId: G, isTextBased: () => true, send: async (p) => { results.push(p); } };
    const c = {
        said, results, guildId: G, guild: { id: G }, channelId: CHANNEL, user: { id: '100000000000000010' }, replied: false,
        client: { guilds: { cache: new Map([[G, { channels: { fetch: async (id) => (id === RESULTS ? channel : null) } }]]) } },
        memberPermissions: new PermissionsBitField(staff ? PermissionFlagsBits.ManageGuild : 0n),
        options: { getSubcommandGroup: () => 'story', getSubcommand: () => sub, getChannel: () => ({ id: CHANNEL, toString: () => `<#${CHANNEL}>` }) },
        reply: async (p) => { c.replied = true; said.push(p); }, followUp: async (p) => { said.push(p); },
    };
    return c;
}
const texts = (said) => said.flatMap((p) => (p.embeds || []).map((e) => e.data.description));
const LONG = Array.from({ length: 1500 }, (_, i) => (i % 12 === 11 ? 'dragon.' : 'castle'));

test('a long story is cut between words, and nothing of it is lost', () => {
    const state = story(LONG);
    const parts = storyParts(state);
    assert.ok(parts.length >= 3);
    assert.ok(parts.every((p) => p.length <= 3500));
    assert.equal(parts.join(' ').replace(/\s+/g, ' '), renderStory(state).replace(/\s+/g, ' '));
    assert.deepEqual(storyParts(initState()), []);
    assert.equal(storyParts({ entries: [{ word: 'a'.repeat(9000) }] }).join('').length, 9000, 'also without a place to cut');
});

test('"finish" posts the whole story and starts the next one', async () => {
    const old = await open(LONG);
    const c = command('finish');
    await wordgame.execute(c);
    assert.equal(texts(c.said).join(' ').replace(/\s+/g, ' '), renderStory(old.state).replace(/\s+/g, ' '));
    assert.match(c.said.at(-1).content, /new story starts here/);
    assert.ok(texts(c.results).join(' ').includes('dragon.') && c.results.length === storyParts(old.state).length, 'the results channel gets all of it too');
    const next = getSessionByChannel(CHANNEL);
    assert.notEqual(next.id, old.id);
    assert.deepEqual([next.mode, next.state.words], ['persistent', []]);
    assert.deepEqual(db.rows('word_game_sessions').map((s) => s.status).sort(), ['active', 'ended']);
    assert.equal(db.rows('word_game_channels').length, 1, 'the channel stays a story channel');

    const again = command('finish');
    await wordgame.execute(again);
    assert.match(again.said[0].content, /still empty/);
});

test('"finish" is for staff, and "end" in a story channel says it exists', async () => {
    const s = await open(['Once', 'upon']);
    const member = command('finish', { staff: false });
    await wordgame.execute(member);
    assert.match(member.said[0].content, /Manage Server/);
    const end = command('end');
    await wordgame.execute(end);
    assert.match(end.said[0].content, /\/wordgame story finish/);
    assert.equal(getSessionByChannel(CHANNEL).id, s.id);
});

test('switching the game off shows the story it ends', async () => {
    await open(['Once', 'upon', 'a', 'time.']);
    const c = command('disable');
    await wordgame.execute(c);
    assert.match(c.said[0], /unbound/);
    assert.deepEqual(texts(c.said), ['Once upon a time.']);
    assert.equal(getSessionByChannel(CHANNEL), null);
});

test('"show" and a finished round tell all of a long story', async () => {
    await open(LONG, 'round');
    const show = command('show');
    await wordgame.execute(show);
    assert.ok(texts(show.said).join(' ').replace(/\s+/g, ' ').endsWith('dragon.'));
    const end = command('end');
    await wordgame.execute(end);
    assert.equal(texts(end.said).length, texts(show.said).length);
});
