import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { MessageContextAdapter } from '../core/message-context-adapter.js';

/*
 * GAME-16: /rpg is a typed command, and typed it can show buttons. So "create" asks how to set the ability scores and "rollstats" works,
 * and every button of the quick menu is answered. Nothing reaches Discord or the database.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);   // the button registry loads the encryption helper
after(() => pool.end().catch(() => {}));
const { handleCharacter } = await import('../commands/games/rpg/handlers/character.js');
const { handleStatsComponent, _sessions } = await import('../commands/games/rpg/handlers/stat-setup.js');
const { parseCreateText } = await import('../commands/games/rpg/create-args.js');
const { getButtonHandler } = await import('../interactions/handlerRegistry.js');
const { default: quick, buildQuickMenu } = await import('../interactions/buttons/rpg_quick_actions.js');
const { default: RPGAiDungeonMaster } = await import('../core/rpg-ai-dm.js');
const { default: RPGCampaignManager } = await import('../core/rpg-campaign-manager.js');

const PLAYER = '100000000000000001', OTHER = '100000000000000002', GUILD = '900000000000000001';
/** A message in a channel and everything the bot answers to it. */
function typed(args) {
    const said = [];
    const channel = { id: 'C1', sendTyping: async () => {}, send: async (p) => { said.push(p); return { id: 'M9' }; } };
    const message = { id: 'M1', author: { id: PLAYER }, guild: { id: GUILD }, guildId: GUILD, channel, channelId: 'C1', client: {}, mentions: { users: new Map() }, reply: async (p) => { said.push(p); return { id: 'M2', edit: async () => {} }; } };
    return { ctx: new MessageContextAdapter(message, 'rpg', args), said };
}
function manager(existing = null) {
    const made = [];
    return {
        made, classStats: { fighter: { hitDie: 'd10' } }, racialBonuses: { human: {} },
        getCharacter: async () => existing,
        getStatRoll: async () => ({ scores: [14, 9, 16, 11, 13, 8], details: [14, 9, 16, 11, 13, 8].map((total) => ({ rolls: [6, 4, 3, 1], dropped: 1, total })), reused: false }),
        applyRacialBonuses: (stats) => ({ stats, bonusesApplied: {}, hpBonus: 0 }),
        createCharacter: async (user, guild, name, cls, opts) => {
            made.push({ user, guild, name, cls, ...opts });
            const b = opts.baseStats || { str: 15, dex: 13, con: 14, int: 8, wis: 12, cha: 10 };
            return { health: 12, max_health: 12, mana: 5, speed: 30, strength: b.str, dexterity: b.dex, constitution: b.con, intelligence: b.int, wisdom: b.wis, charisma: b.cha };
        },
        applyChosenStats: async (user, guild, base, method) => { made.push({ user, base, method }); return { ok: true, before: { str: 1, dex: 1, con: 1, int: 1, wis: 1, cha: 1, max_health: 8 }, after: { str: 2, dex: 2, con: 2, int: 2, wis: 2, cha: 2, max_health: 9, armor_class: 11 } }; },
    };
}
const ids = (payload) => payload.components.flatMap((row) => row.components.map((c) => c.data.custom_id));
async function press(customId, { user = PLAYER, values } = {}) {
    const got = [];
    const i = { customId, values, user: { id: user }, guild: { id: GUILD }, guildId: GUILD, reply: async (p) => got.push(p), update: async (p) => got.push(p), followUp: async (p) => got.push(p) };
    await handleStatsComponent(i);
    return got;
}

test('typed "character create" asks how to set the scores, and the chosen scores make the character', async () => {
    const m = manager();
    const { ctx, said } = typed(parseCreateText('Thorin fighter').args);
    await handleCharacter(ctx, 'create', m);
    assert.equal(m.made.length, 0, 'nothing is made before the player has chosen');
    const [roll] = ids(said[0]).filter((id) => id.endsWith(':m:roll'));
    assert.ok(roll, 'the message has the buttons');

    assert.match((await press(roll, { user: OTHER }))[0].content, /belongs to someone else/, 'the message is public, the buttons are not');
    await press(roll);
    const menu = roll.replace(':m:roll', ':a');
    for (const slot of ['2', '0', '4', '3', '1', '5']) await press(menu, { values: [slot] });
    const done = await press(roll.replace(':m:roll', ':ok'));
    assert.deepEqual(m.made.map((x) => [x.name, x.cls, x.statsMethod, x.baseStats]), [['Thorin', 'fighter', 'roll', { str: 16, dex: 14, con: 13, int: 11, wis: 9, cha: 8 }]]);
    assert.match(done.at(-1).embeds[0].data.footer.text, /Rolled scores/);
});

test('whoever wants the class scores still gets them with one button', async () => {
    const m = manager();
    const { ctx, said } = typed(parseCreateText('Thorin fighter').args);
    await handleCharacter(ctx, 'create', m);
    await press(ids(said[0]).find((id) => id.endsWith(':m:class')));
    assert.equal(m.made[0].statsMethod, 'class');
    assert.equal(_sessions.size, 0);
});

test('typed "character rollstats" works for an older character, and says no in words otherwise', async () => {
    const old = { character_name: 'Ayla', level: 1, health: 8, max_health: 8, strength: 10, dexterity: 10, constitution: 10, intelligence: 10, wisdom: 10, charisma: 10, stats_method: null };
    const m = manager(old);
    const { ctx, said } = typed({});
    await handleCharacter(ctx, 'rollstats', m);
    const pb = ids(said[0]).find((id) => id.endsWith(':m:pointbuy'));
    await press(pb); await press(pb.replace(':m:pointbuy', ':review')); await press(pb.replace(':m:pointbuy', ':ok'));
    assert.equal(m.made[0].method, 'pointbuy');

    const set = typed({});
    await handleCharacter(set.ctx, 'rollstats', manager({ ...old, stats_method: 'roll' }));
    assert.match(set.said[0].content, /already set/);
});

test('every button of the quick menu is answered by the story master', async (t) => {
    const shown = ids({ components: buildQuickMenu() });
    assert.equal(new Set(shown).size, 6);
    for (const id of shown) assert.equal(typeof getButtonHandler(id), 'function', id);

    t.mock.method(RPGCampaignManager, 'getUserActiveCampaign', async () => ({ campaign_id: 3 }));
    t.mock.method(RPGCampaignManager, 'getPlayerCharacter', async () => ({ character_id: 7, character_name: 'Ayla' }));
    t.mock.method(RPGAiDungeonMaster, 'getActiveSession', async () => ({ session_id: 5 }));
    const acted = t.mock.method(RPGAiDungeonMaster, 'processPlayerAction', async () => ({ narration: 'It works.' }));
    for (const handler of [quick.handleQuickDefend, quick.handleQuickStealth]) {
        const replies = [];
        await handler({ user: { id: PLAYER }, guild: { id: GUILD }, channel: { id: 'C1' }, deferReply: async () => {}, editReply: async (p) => { replies.push(p); return { id: 'M5' }; } });
        assert.equal(replies[0].embeds[0].data.description, 'It works.');
    }
    assert.match(acted.mock.calls[0].arguments[2], /defensive stance/);
    assert.match(acted.mock.calls[1].arguments[2], /quietly/);
});
