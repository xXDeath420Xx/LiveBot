import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-36: a campaign can be ended by its creator and by staff, in Discord and on the RPG page, and ends by itself when nobody is in it.
 * GAME-38: a ready-made adventure can be chosen, and the story master is told about it.
 * GAME-40: deleting a character and chopping the server tree ask first. The tables are in memory; the story master's model is not called.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const GUILD = '900000000000000001', ELSEWHERE = '900000000000000002';
const ANN = '100000000000000001', BO = '100000000000000002', MOD = '100000000000000003';
const MODULES = [
    { module_id: 'lmop', module_name: 'Lost Mine of Phandelver', description: 'Explore Phandalin.', min_level: 1, max_level: 5, setting: 'Sword Coast', is_active: 1, content: '{"chapters":["Goblin Arrows"],"starting_location":"Neverwinter","villain":"The Black Spider"}' },
    { module_id: 'cos', module_name: 'Curse of Strahd', description: 'Gothic horror.', min_level: 1, max_level: 10, setting: 'Barovia', is_active: 1, content: null },
];
let db;
beforeEach(() => {
    const player = (character_id, user_id, name, extra) => ({ character_id, user_id, guild_id: GUILD, character_name: name, class: 'fighter', level: 4, gold: 50, active_campaign_id: null, ...extra });
    db = miniSql({
        dnd_characters: { auto: 'character_id', rows: [player(1, ANN, 'Ayla', { active_campaign_id: 3 }), player(2, BO, 'Bram', { active_campaign_id: 3 }), player(4, MOD, 'Mo')] },
        dnd_campaigns: { auto: 'campaign_id', defaults: { session_count: 0, last_session_at: null, max_players: 4, module_id: null }, rows: [{ campaign_id: 3, guild_id: GUILD, campaign_name: 'The Mill', status: 'active', session_count: 2 }, { campaign_id: 4, guild_id: ELSEWHERE, campaign_name: 'Far away', status: 'active' }] },
        dnd_campaign_players: { auto: 'id', rows: [{ campaign_id: 3, character_id: 1, user_id: ANN }, { campaign_id: 3, character_id: 2, user_id: BO }] },
        dnd_sessions: { auto: 'session_id', rows: [{ session_id: 5, campaign_id: 3, status: 'active', ended_at: null }] },
        dnd_campaign_modules: { rows: MODULES },
        gat_trees: { rows: [{ guild_id: GUILD, name: 'Oakley', size: 120, pieces: '[]' }] },
        gat_contributors: { rows: [{ guild_id: GUILD, user_id: ANN }] },
    });
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: Campaigns } = await import('../core/rpg-campaign-manager.js');
const { default: RPGAiDungeonMaster } = await import('../core/rpg-ai-dm.js');
const { default: RPGCharacterManager } = await import('../core/rpg-character-manager.js');
const { handleCampaign } = await import('../commands/games/rpg/handlers/index.js');
const { handleCharacter } = await import('../commands/games/rpg/handlers/character.js');
const { default: tree } = await import('../commands/games/tree.js');
const { handleAreYouSure } = await import('../interactions/buttons/are_you_sure.js');
const { runList } = await import('../core/page-lists/index.js');
const manager = new RPGCharacterManager({});
const perms = (staff) => new PermissionsBitField(staff ? PermissionFlagsBits.ManageGuild : 0n);

/** A command by `user`, and everything it answers. */
function command(user, options = {}, { staff = false, sub = null } = {}) {
    const said = [];
    const say = async (p) => { said.push(p); return { id: 'M1' }; };
    return { said, user: { id: user }, guild: { id: GUILD }, guildId: GUILD, memberPermissions: perms(staff), member: { permissions: perms(staff) }, client: { rpgCharacterManager: manager }, options: { getString: (k) => options[k] ?? null, getSubcommand: () => sub }, deferReply: async () => {}, reply: say, editReply: say };
}
/** Press a button of the question that `ask` posted. */
async function press(ask, label, user, { staff = false } = {}) {
    const button = ask.components[0].components.find((b) => b.data.label === label);
    const got = [];
    await handleAreYouSure({ customId: button.data.custom_id, user: { id: user }, guild: { id: GUILD }, guildId: GUILD, memberPermissions: perms(staff), client: { rpgCharacterManager: manager }, update: async (p) => got.push(p.content), reply: async (p) => got.push(p.content) });
    return got[0];
}
const status = (id) => db.rows('dnd_campaigns').find((c) => c.campaign_id === id).status;

test('the creator ends a campaign after being asked: the session ends and everybody is free again', async () => {
    const c = command(ANN);
    await handleCampaign(c, 'end', manager);
    assert.equal(status(3), 'active', 'asked first');
    assert.match(await press(c.said[0], 'End campaign', ANN), /The Mill\*\* has ended/);
    assert.equal(status(3), 'completed');
    assert.equal(db.rows('dnd_sessions')[0].status, 'ended');
    assert.deepEqual(db.rows('dnd_characters').map((x) => x.active_campaign_id), [null, null, null]);
    assert.match(await press(c.said[0], 'End campaign', ANN), /has ended already/);
    await Campaigns.createCampaign(GUILD, ANN, { name: 'Next' });
});

test('another player cannot end it, staff can by its number, and never one of another server', async () => {
    const bo = command(BO);
    await handleCampaign(bo, 'end', manager);
    assert.match(bo.said[0].content, /Only the player who has been in \*\*The Mill\*\* longest/);
    const far = command(MOD, { campaign: '4' }, { staff: true });
    await handleCampaign(far, 'end', manager);
    assert.match(far.said[0].content, /no open campaign with that number here/);
    await assert.rejects(Campaigns.joinCampaign(4, MOD, 4), /Campaign not found/);
    const mod = command(MOD, { campaign: '#3' }, { staff: true });
    await handleCampaign(mod, 'end', manager);
    assert.match(await press(mod.said[0], 'End campaign', MOD, { staff: false }), /can no longer end/, 'the right is checked again');
    await press(mod.said[0], 'End campaign', MOD, { staff: true });
    assert.equal(status(3), 'completed');
    assert.equal(status(4), 'active');
});

test('when the creator leaves the next player can end it; when the last one leaves it ends by itself', async () => {
    const ann = command(ANN);
    await handleCampaign(ann, 'leave', manager);
    assert.equal(ann.said[0].content, 'You have left **The Mill**.');
    assert.equal(await Campaigns.getOwner(3), BO);
    const bo = command(BO);
    await handleCampaign(bo, 'leave', manager);
    assert.match(bo.said[0].content, /Nobody else was in it, so the campaign has ended/);
    assert.equal(status(3), 'abandoned');
    assert.equal(await Campaigns.getOpenCampaign(3, GUILD), null);
});

test('the RPG page ends a campaign of its own server only', async () => {
    const end = (id) => runList(GUILD, 'campaigns', 'stop', { id, user: { id: MOD } }, { botManager: null });
    assert.deepEqual(await end('4'), { ok: false, error: 'That campaign has ended already.' });
    assert.match((await end('3')).say, /The Mill has ended/);
    assert.equal(status(3), 'completed');
    assert.equal(status(4), 'active');
});

test('an adventure is chosen by id or name; "official" without one asks which', async (t) => {
    const asked = command(MOD, { name: 'Spiders', type: 'official' });
    await handleCampaign(asked, 'create', manager);
    assert.match(asked.said[0].content, /Which adventure.*`adventure:lmop`:\n`lmop` Lost Mine of Phandelver, levels 1 to 5/s);
    const wrong = command(MOD, { name: 'Spiders', type: 'official', adventure: 'narnia' });
    await handleCampaign(wrong, 'create', manager);
    assert.match(wrong.said[0].content, /don't know the adventure "narnia"/);
    assert.equal(db.rows('dnd_campaigns').length, 2);

    const c = command(MOD, { name: 'Spiders', type: 'official', adventure: 'strahd' });
    await handleCampaign(c, 'create', manager);
    const made = db.rows('dnd_campaigns').at(-1);
    assert.deepEqual([made.module_id, made.setting, made.status], ['cos', 'Barovia', 'setup']);
    assert.ok(c.said[0].embeds[0].data.fields.some((f) => f.name === 'Adventure' && f.value === 'Curse of Strahd'));

    const prompt = RPGAiDungeonMaster.buildSystemPrompt({ ...made, module_id: 'lmop' }, null, [], null, MODULES[0]);
    assert.match(prompt, /plays the adventure "Lost Mine of Phandelver", for levels 1 to 5, set in Sword Coast/);
    assert.match(prompt, /Chapters: Goblin Arrows\nStarts in: Neverwinter\nMain villain: The Black Spider/);
    assert.doesNotMatch(RPGAiDungeonMaster.buildSystemPrompt(made, null, [], null), /## Adventure/);
    const told = t.mock.method(RPGAiDungeonMaster, 'buildSystemPrompt', () => { throw new Error('far enough'); });
    await RPGAiDungeonMaster.generateResponse(made, null, [], 'Look around');
    assert.equal(told.mock.calls[0].arguments[4].module_id, 'cos', 'the story master gets the adventure of the campaign');
});

test('a campaign its creator could not join does not stay behind empty', async () => {
    await pool.execute('UPDATE dnd_characters SET active_campaign_id = 99 WHERE character_id = ?', [4]);
    const c = command(MOD, { name: 'Spiders', type: 'homebrew' });
    await handleCampaign(c, 'create', manager);
    assert.match(c.said[0].content, /Could not create campaign: This character is already in another campaign/);
    assert.equal(db.rows('dnd_campaigns').at(-1).status, 'abandoned');
});

test('deleting a character asks first, and takes it out of its campaign', async () => {
    const c = command(ANN);
    await handleCharacter(c, 'delete', manager);
    assert.match(c.said[0].content, /Delete \*\*Ayla\*\*, level 4 fighter\?/);
    assert.match(await press(c.said[0], 'Cancel', ANN), /Nothing was changed/);
    assert.equal(db.rows('dnd_characters').length, 3);
    assert.match(await press(c.said[0], 'Delete', BO), /for somebody else/);
    assert.match(await press(c.said[0], 'Delete', ANN), /Ayla\*\* has been deleted/);
    assert.deepEqual(db.rows('dnd_characters').map((x) => x.character_name), ['Bram', 'Mo']);
    assert.deepEqual(db.rows('dnd_campaign_players').map((p) => p.user_id), [BO]);
    assert.match(await press(c.said[0], 'Delete', ANN), /gone already/);
});

test('chopping the tree asks first and needs Manage Server both times', async () => {
    const member = command(ANN, {}, { sub: 'chop' });
    await tree.execute(member);
    assert.match(member.said[0].content, /Manage Server/);
    const c = command(MOD, {}, { sub: 'chop', staff: true });
    await tree.execute(c);
    assert.match(c.said[0].content, /Chop down \*\*Oakley\*\* \(120 ft\)\?/);
    assert.equal(db.rows('gat_trees').length, 1);
    assert.match(await press(c.said[0], 'Chop it down', MOD), /Nothing was changed/);
    assert.match(await press(c.said[0], 'Chop it down', MOD, { staff: true }), /The tree is gone/);
    assert.equal(db.rows('gat_trees').length + db.rows('gat_contributors').length, 0);
});
