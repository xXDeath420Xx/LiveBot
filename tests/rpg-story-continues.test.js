import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';
import { receiveForTest } from '../core/cache-bus.js';

/*
 * GAME-44: the open story is in the database, so it goes on after a restart: by mention, by a plain reply, and with /rpg session start.
 * GAME-37: only staff choose the RPG channel, the answer says what the setting does, and a channel chosen on the dashboard counts at once.
 * This file is the "after a restart": nothing has been played in this process.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const GUILD = '900000000000000001', PLAYER = '100000000000000001', STRANGER = '100000000000000002', BOT = '100000000000000009';
const PLAY = '800000000000000001', OTHER = '800000000000000002';
let db;
beforeEach(() => {
    db = miniSql({
        guild_settings: { unique: [['guild_id']], defaults: { rpg_channel_id: null }, rows: [{ guild_id: GUILD, rpg_channel_id: PLAY }] },
        dnd_characters: { rows: [{ character_id: 7, user_id: PLAYER, guild_id: GUILD, character_name: 'Ayla', active_campaign_id: 3 }] },
        dnd_campaigns: { auto: 'campaign_id', rows: [{ campaign_id: 3, guild_id: GUILD, campaign_name: 'The Mill', status: 'active', channel_id: PLAY, session_count: 1, max_players: 4, last_session_at: null, created_at: new Date() }] },
        dnd_campaign_players: { auto: 'id', rows: [{ campaign_id: 3, character_id: 7, user_id: PLAYER }] },
        dnd_sessions: { auto: 'session_id', defaults: { status: 'active', current_location: null, current_scene: null, message_count: 0 }, rows: [{ session_id: 5, campaign_id: 3, session_number: 1, current_location: 'Old Mill', current_scene: 'The door cre' }] },
        dnd_session_messages: { auto: 'message_id', rows: [{ session_id: 5, message_type: 'dm_narration', content: 'You arrive.' }, { session_id: 5, message_type: 'dm_narration', content: 'The door creaks open.' }, { session_id: 5, message_type: 'player_action', content: 'Ayla: enters' }] },
    });
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
    receiveForTest(JSON.stringify({ o: 'website', n: 'core/rpg-reply-handler.js#setRPGChannel', a: [GUILD] }));
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { handleRPGReply, handleRPGMentionOrChannel, getRPGChannel, setRPGChannel } = await import('../core/rpg-reply-handler.js');
const { handleSession, handleSettings } = await import('../commands/games/rpg/handlers/index.js');
const { default: RPGAiDungeonMaster } = await import('../core/rpg-ai-dm.js');

/** A message in a channel, as a reply to one of the bot's when `footer` is given. */
function message(content, { author = PLAYER, channel = PLAY, footer = null, title = null } = {}) {
    const said = [];
    return {
        said, content, author: { id: author }, guild: { id: GUILD }, client: { user: { id: BOT } },
        reference: footer || title ? { messageId: 'M1' } : null,
        channel: { id: channel, sendTyping: async () => {}, messages: { fetch: async () => ({ author: { id: BOT }, embeds: [{ title, description: 'Some text', footer: footer ? { text: footer } : null, fields: [] }] }) } },
        reply: async (p) => { said.push(p); return { id: 'M2' }; },
    };
}
const story = (t) => t.mock.method(RPGAiDungeonMaster, 'processPlayerAction', async () => ({ narration: 'You go on.' }));

test('after a restart a mention goes on with the open story', async (t) => {
    const acted = story(t);
    const m = message(`<@${BOT}> search the room`);
    assert.equal(await handleRPGMentionOrChannel(m, true), true);
    assert.deepEqual(acted.mock.calls[0].arguments, [5, 7, 'search the room', 'action']);
    assert.equal(m.said[0].embeds[0].data.description, 'You go on.');
});

test('a plain reply without a ping is an action, whichever of our story messages it answers', async (t) => {
    const acted = story(t);
    for (const footer of ['Ayla | @mention or reply to continue', 'Ayla | reply or @mention to continue', 'Use /rpg play action to interact | reply or @mention to continue']) {
        assert.equal(await handleRPGReply(message('open the door', { footer })), true, footer);
    }
    assert.equal(acted.mock.callCount(), 3);
    assert.equal(await handleRPGReply(message('thanks', { footer: 'Requested by somebody' })), false, 'another message of the bot is none of our business');
    assert.equal(await handleRPGReply(message('open', { footer: 'Ayla | reply or @mention to continue', channel: OTHER })), false, 'only in the RPG channel');
});

test('a plain message without a reply is only read after the player has acted here', async (t) => {
    const acted = story(t);
    assert.equal(await handleRPGMentionOrChannel(message('hello all', { author: STRANGER }), false), false);
    await handleRPGMentionOrChannel(message(`<@${BOT}> look around`), true);
    assert.equal(await handleRPGMentionOrChannel(message('I open the chest'), false), true);
    assert.equal(acted.mock.callCount(), 2);
});

const command = ({ channel = PLAY, staff = false, pick = null, raw = null } = {}) => {
    const said = [];
    return { said, user: { id: PLAYER }, guild: { id: GUILD }, guildId: GUILD, channel: { id: channel }, memberPermissions: new PermissionsBitField(staff ? PermissionFlagsBits.ManageGuild : 0n), options: { getChannel: () => pick, getRaw: () => raw }, deferReply: async () => {}, reply: async (p) => { said.push(p); return { id: 'M3' }; }, editReply: async (p) => { said.push(p); return { id: 'M3' }; } };
};

test('"session start" goes on with the open story instead of starting a second one', async (t) => {
    const invented = t.mock.method(RPGAiDungeonMaster, 'generateResponse', async () => ({ narration: 'A new tale.' }));
    const c = command();
    await handleSession(c, 'start', {});
    assert.equal(db.rows('dnd_sessions').length, 1);
    assert.equal(invented.mock.callCount(), 0);
    const embed = c.said[0].embeds[0].data;
    assert.equal(embed.title, 'Session 1 goes on: The Mill');
    assert.equal(embed.description, 'The door creaks open.', 'the last thing the story master said, in full');

    await pool.execute("UPDATE dnd_sessions SET status = 'ended' WHERE session_id = ?", [5]);
    await handleSession(c, 'start', {});
    assert.equal(c.said[1].embeds[0].data.title, 'Session 2: The Mill');
    assert.equal(invented.mock.callCount(), 1);
});

test('starting a story does not move the RPG channel somebody chose; without one, the first story sets it', async () => {
    const c = command({ channel: OTHER });
    await handleSession(c, 'start', {});
    assert.equal(await getRPGChannel(GUILD), PLAY);
    assert.match(c.said[0].embeds[0].data.fields[0].value, new RegExp(`works in <#${PLAY}>\\. Here, use .*play action`));
    await setRPGChannel(GUILD, null);
    await handleSession(command({ channel: OTHER }), 'start', {});
    assert.equal(await getRPGChannel(GUILD), OTHER);
});

test('only staff choose the RPG channel, a typo changes nothing, and the view shows it', async () => {
    const member = command({ pick: { id: OTHER, toString: () => `<#${OTHER}>` } });
    await handleSettings(member, 'channel');
    assert.match(member.said[0].content, /Manage Server/);
    const typo = command({ staff: true, raw: '#advnture' });
    await handleSettings(typo, 'channel');
    assert.match(typo.said[0].content, /can't find a channel called "#advnture"/);
    assert.equal(await getRPGChannel(GUILD), PLAY);
    const view = command();
    await handleSettings(view, 'view');
    assert.match(view.said[0].embeds[0].data.fields[0].value, new RegExp(`^<#${PLAY}>`));
    const staff = command({ staff: true, pick: { id: OTHER, toString: () => `<#${OTHER}>` } });
    await handleSettings(staff, 'channel');
    assert.match(staff.said[0].content, /commands keep working in every channel/);
    assert.equal(await getRPGChannel(GUILD), OTHER);
});

test('a channel chosen on the dashboard counts for the running bot at once', async () => {
    assert.equal(await getRPGChannel(GUILD), PLAY);
    await pool.execute('UPDATE guild_settings SET rpg_channel_id = ? WHERE guild_id = ?', [OTHER, GUILD]);   // the website's process wrote it
    receiveForTest(JSON.stringify({ o: 'website', n: 'core/rpg-reply-handler.js#setRPGChannel', a: [GUILD] }));
    assert.equal(await getRPGChannel(GUILD), OTHER);
});
