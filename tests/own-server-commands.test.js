import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { twoServers, HERE, THERE, OURS, THEIRS, MSG, STAFF, MEMBER, EMOJI } from './fixtures/two-servers.js';

/*
 * What a command, a button or a pop-up can have the bot do with an id: a message link, the number of a duel, a post that was made
 * earlier. Only what is in the server it is used in; in each test the bot is in a second server too. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: proxy } = await import('../commands/community/proxy.js');
const { editProxied } = await import('../core/proxy/proxy.js');
const { default: Duels } = await import('../core/rpg-pvp-manager.js');
const { handlePvP } = await import('../commands/games/rpg/handlers/index.js');
const { handlePvpAct } = await import('../interactions/buttons/pvp_act.js');
const { markLfgMessageClosed } = await import('../commands/games/arcade-lfg-handler.js');
const { TheaterPanel } = await import('../core/theater-panel.js');
const { handleTheaterPanelDelete } = await import('../handlers/cinema/theater-panel.js');
const { MusicPanel, removePanel } = await import('../core/music-panel.js').then((m) => ({ MusicPanel: m.default, ...m }));
const { purgeAfterBan } = await import('../core/ban-purge.js');
const { clearHuntReactions } = await import('../core/emoji-hunt-manager.js');
const real = { execute: pool.execute, query: pool.query, getMatch: Duels.getMatch, getLiveState: Duels.getLiveState, resolveMatch: Duels.resolveMatch, forfeit: Duels.forfeit };
test.afterEach(() => { Object.assign(Duels, { getMatch: real.getMatch, getLiveState: real.getLiveState, resolveMatch: real.resolveMatch, forfeit: real.forfeit }); delete globalThis.botManager; });
test.after(async () => { Object.assign(pool, { execute: real.execute, query: real.query }); await pool.end().catch(() => {}); });

/** `rows` answers a SELECT by the table's name; what is written is kept. */
function database(rows = {}) {
    const wrote = [];
    pool.execute = pool.query = async (sql, p = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (/^(SELECT|SHOW)/i.test(q)) return [rows[q.match(/FROM (\w+)/i)?.[1]] ?? []];
        wrote.push([q, p]);
        return [{ affectedRows: 1, insertId: 7 }];
    };
    return wrote;
}
const nobody = async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); };
const SOMEBODY = '300000000000000003';
const plain = async (id) => ({ id, permissions: { has: () => false }, roles: { highest: { position: 1 }, cache: new Map() } });   // no owner, no administrator

/** One use of a command; what the person is told. */
async function use(command, { guild = null, client, user = SOMEBODY, sub, options = {} }) {
    const said = [];
    const say = async (m) => { said.push(m.content ?? m); return m; };
    await command.execute({ guild, guildId: guild?.id ?? null, client, user: { id: user }, channelId: OURS, channel: guild?.channels.cache.get(OURS) ?? null,
        options: { getSubcommandGroup: () => null, getSubcommand: () => sub, getString: (k) => options[k] ?? null }, reply: say, editReply: say, deferred: false, replied: false });
    return said.at(-1);
}

test('/proxy whois: who sent a message is told only to people who can read the channel it is in', async () => {
    const w = twoServers().install();
    w.guild.members.fetch = w.other.members.fetch = plain;
    const link = { message: `https://discord.com/channels/${THERE}/${THEIRS}/${MSG}` };
    database({ proxy_messages: [{ message_id: MSG, guild_id: THERE, channel_id: THEIRS, thread_id: null, user_id: MEMBER, member_name: 'Ash' }] });
    const ask = (guild) => use(proxy, { guild, client: w.client, sub: 'whois', options: link });

    assert.match(await ask(null), new RegExp(`<@${MEMBER}>`), 'a member of that server can ask, also in a direct message');
    assert.match(await ask(w.other), new RegExp(`<@${MEMBER}>`));
    assert.match(await ask(w.guild), /not a proxied message/, 'not from another server');
    w.otherChannel.permissionsFor = () => ({ has: () => false });
    for (const guild of [null, w.other]) assert.match(await ask(guild), /not a proxied message/, 'nor about a channel they cannot see');
    w.otherChannel.permissionsFor = () => ({ has: () => true });
    w.other.members.fetch = nobody;
    assert.match(await ask(null), /not a proxied message/, 'nor from outside the server');
});

test('/proxy edit: not in a server the person has left, and only where the message is', async () => {
    const w = twoServers().install();
    const row = { message_id: MSG, guild_id: THERE, channel_id: THEIRS, thread_id: null, webhook_id: 'x', user_id: SOMEBODY, member_name: 'Ash' };
    database({ proxy_messages: [row] });
    w.other.members.fetch = nobody;
    assert.match(await use(proxy, { guild: w.guild, client: w.client, sub: 'edit', options: { message: MSG, text: 'Something else' } }), /a channel you can still read/);
    assert.deepEqual(w.theirs, []);
    await assert.rejects(editProxied(w.client, { ...row, guild_id: HERE }, 'Something else'), /That channel is gone/);
    assert.deepEqual([w.theirs, w.ours], [[], []]);
});

const hero = { character_id: 1, character_name: 'Ayla' };
const state = (match) => ({ matchId: 5, match, whoseTurn: 1, round: 2, log: [], challenger: { characterId: 1, name: 'Ayla', hp: 5, maxHp: 30 }, defender: { characterId: 2, name: 'Bram', hp: 0, maxHp: 30 } });
const result = { winnerName: 'Ayla', winner_character_id: 1, elo_changes: { winner: 10, loser: -10 }, duel: { rounds: [], totalRounds: 0, aHp: 5, bHp: 0 }, challenger: { maxHp: 30 }, defender: { maxHp: 30 } };

test('duels: a number from another server is not a duel here, and the board is only changed in its own server', async () => {
    const manager = { getActiveCharacter: async () => hero, getCharacter: async () => hero };
    const run = async (match, how) => {
        const w = twoServers().install(), said = [];
        const say = async (m) => { said.push(m.content ?? m); };
        let played = 0;
        Object.assign(Duels, { getMatch: async () => match, getLiveState: async () => state(match), resolveMatch: async () => { played++; return result; }, forfeit: async () => { played++; return result; } });
        const base = { client: Object.assign(w.client, { rpgCharacterManager: manager }), guild: w.guild, guildId: HERE, user: { id: STAFF }, reply: say, followUp: async () => {}, deferReply: async () => {}, deferUpdate: async () => {} };
        if (how === 'command') await handlePvP({ ...base, options: { getInteger: () => 5 }, editReply: say }, 'resolve', manager);
        // A button of a message that is not the board: the board is found by its saved channel.
        else await handlePvpAct({ ...base, isButton: () => true, customId: 'pvp_act:5:forfeit', editReply: async () => { throw new Error('not this message'); } });
        assert.deepEqual(w.theirs, [], how);
        return [played, w.did(), String(said[0]?.content ?? said[0])];
    };
    const match = { match_id: 5, guild_id: HERE, status: 'active', challenger_id: 1, defender_id: 2, challenger_user_id: STAFF, defender_user_id: MEMBER, challenger_name: 'Ayla', defender_name: 'Bram', board_channel_id: OURS, board_message_id: MSG };
    for (const [how, no] of [['command', /No active match/], ['button', /no longer active/]]) {
        assert.deepEqual((await run(match, how)).slice(0, 2), [1, ['read', 'edit']]);
        assert.deepEqual((await run({ ...match, board_channel_id: THEIRS }, how)).slice(0, 2), [1, []], 'played, without a board to change');
        const other = await run({ ...match, guild_id: THERE, board_channel_id: THEIRS }, how);
        assert.deepEqual(other.slice(0, 2), [0, []]);
        assert.match(other[2], no);
    }
});

test('posts looked up again later: group finders, panels, hunts and a banned member\'s messages', async () => {
    const audio = { read: async () => [], db: { execute: async () => [[{ channel_id: null, message_id: MSG }]] } };
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        const here = channel === OURS;
        const row = { id: 1, guild_id: HERE, channel_id: channel, message_id: MSG };
        const only = (what, want) => { assert.deepEqual(w.theirs, [], `${what}: the other server`); assert.deepEqual(w.did(), here ? want : [], what); w.ours.length = 0; };

        assert.equal(await markLfgMessageClosed(w.client, row), here);
        only('a group finder that closes', ['read', 'edit']);

        const theater = new TheaterPanel(w.client, HERE, { ...audio, db: { execute: async () => [[row]] } });
        await theater.refresh();
        assert.equal(theater.gone, !here, 'the cinema panel');
        only('the cinema panel', ['read', 'edit']);
        database({ theater_panels: [row] });
        await handleTheaterPanelDelete({ client: w.client, guildId: HERE, deferReply: async () => {}, editReply: async () => {} });
        only('/watch panel delete', ['read', 'delete']);

        database({ music_panels: [row] });
        const music = new MusicPanel(w.client, HERE);
        await music.updatePanel(null);
        only('the music panel', ['read', 'edit']);
        assert.equal(await removePanel(w.client, HERE), true);
        only('/music panel remove', ['read', 'delete']);

        await clearHuntReactions(w.guild, w.client, { id: 1, hunt_count: 1, target_emoji: EMOJI, emojis_json: JSON.stringify([{ i: 0, ch: channel, msg: MSG, placed: 1, claims: [] }]) }, { execute: async (sql) => (/^SELECT/.test(sql) ? [[]] : [{}]) });
        only('clearing up a hunt', ['read', 'unreact']);

        const now = Date.now(), old = String((BigInt(now - 9 * 86400_000) - 1420070400000n) << 22n);
        await purgeAfterBan(w.guild, MEMBER, { now, db: { execute: async (sql) => (/FROM message_logs/.test(sql) ? [[{ channel_id: channel, message_id: old }]] : [[]]) } });
        only('a banned member\'s messages', ['delete']);
    }
});
