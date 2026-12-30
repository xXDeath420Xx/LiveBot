/*
 * core/guild-shortcuts.js registers /confess, /birthday … per server. A shortcut must reach the handler exactly as
 * the nested command does, carry the same options and permissions, and never take a real command's name.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SHORTCUTS, buildShortcutJson, applyShortcut, namesFor, shortcutNamesByGuild, menuPathFor } from '../core/guild-shortcuts.js';
import { catalogFor, setFeatureState } from '../core/feature-flags.js';
import pool from '../utils/db.js';
import { applyMount, MOUNTS } from '../core/command-mounts.js';

const engage = { name: 'engage', description: 'Engage', options: [
    { type: 2, name: 'birthday', description: 'Birthdays', description_localizations: { fr: 'Anniversaires' },
      options: [{ type: 1, name: 'set', description: 'Set', options: [{ type: 3, name: 'date', description: 'd' }] }] },
    { type: 1, name: 'other', description: 'o' },
] };
const fun = { name: 'fun', description: 'Fun', options: [
    { type: 1, name: 'confess', description: 'Submit an anonymous confession' },
    { type: 1, name: 'owoify', description: 'UwU', options: [{ type: 3, name: 'text', description: 't', required: true }] },
] };
const manage = { name: 'manage', description: 'Manage', default_member_permissions: '32', options: [
    { type: 2, name: 'giveaway', description: 'Giveaways', options: [{ type: 1, name: 'start', description: 's' }] },
] };

test('a group shortcut carries the group\'s subcommands; a plain one carries its options', () => {
    const [birthday, confess, owoify] = buildShortcutJson([engage, fun], ['birthday', 'confess', 'owoify']);
    assert.equal(birthday.name, 'birthday');
    assert.deepEqual(birthday.options.map(o => [o.type, o.name]), [[1, 'set']]);
    assert.deepEqual(birthday.description_localizations, { fr: 'Anniversaires' });
    assert.deepEqual(confess.options, []);
    assert.equal(owoify.options[0].name, 'text');
    assert.equal(birthday.default_member_permissions, null);
});

test('staff shortcuts keep the parent\'s permission', () => {
    const [giveaway] = buildShortcutJson([manage], ['giveaway']);
    assert.equal(giveaway.default_member_permissions, '32');
});

test('a name that is already a real top-level command, or whose target is missing, is skipped', () => {
    assert.deepEqual(buildShortcutJson([fun, { name: 'confess', description: 'real' }], ['confess']), []);
    assert.deepEqual(buildShortcutJson([fun], ['birthday', 'nope']), []);
});

function interaction(commandName, group, sub, extra = {}) {
    const options = {
        _group: group, _subcommand: sub,
        getSubcommandGroup: () => group,
        getSubcommand: (required = true) => { if (!sub && required) throw new TypeError('no sub'); return sub; },
        getString: k => (k === 'date' ? '03-14' : null),
    };
    return { commandName, options, commandGuildId: '1', ...extra };
}

test('/birthday set arrives as /engage birthday set', () => {
    const i = interaction('birthday', null, 'set');
    assert.equal(applyShortcut(i), 'engage');
    assert.equal(i.commandName, 'engage');
    assert.equal(i.shortcutFrom, 'birthday');
    assert.equal(i.options.getSubcommandGroup(false), 'birthday');
    assert.equal(i.options.getSubcommand(), 'set');
    assert.equal(i.options.getString('date'), '03-14', 'option lookups still work');
});

test('/confess arrives as /fun confess', () => {
    const i = interaction('confess', null, null);
    assert.equal(applyShortcut(i), 'fun');
    assert.equal(i.options.getSubcommandGroup(false), null);
    assert.equal(i.options.getSubcommand(), 'confess');
    assert.equal(i.options._subcommand, 'confess');
});

test('a shortcut to a moved command continues on to the child (/ping → /tools ping → /ping)', () => {
    const i = interaction('ping', null, null);
    applyShortcut(i);
    assert.equal(applyMount(i), 'ping');
    assert.equal(i.commandName, 'ping');
    assert.equal(i.options.getSubcommand(false), null);
    const charts = interaction('charts', null, 'export');
    applyShortcut(charts);
    assert.equal(applyMount(charts), 'stats');
    assert.equal(charts.options.getSubcommand(), 'export');
    assert.equal(charts.options.getSubcommandGroup(false), null);
});

test('global commands and unknown names are left alone', () => {
    const global = interaction('confess', null, null, { commandGuildId: null });
    assert.equal(applyShortcut(global), null);
    assert.equal(global.commandName, 'confess');
    assert.equal(applyShortcut(interaction('fun', null, 'joke')), null);
});

test('every shortcut points at a real parent and never reuses a command file\'s name', () => {
    const names = new Set();
    for (const dir of fs.readdirSync('commands')) {
        if (!fs.statSync(`commands/${dir}`).isDirectory()) continue;
        for (const f of fs.readdirSync(`commands/${dir}`).filter(f => f.endsWith('.js'))) {
            const src = fs.readFileSync(`commands/${dir}/${f}`, 'utf8');
            const m = src.slice(src.indexOf('SlashCommandBuilder()')).match(/\.setName\(\s*['"]([a-z0-9-]+)['"]/);
            if (m) names.add(m[1]);
        }
    }
    for (const [name, s] of Object.entries(SHORTCUTS)) {
        assert.ok(names.has(s.parent), `no command file for parent /${s.parent}`);
        // A command moved under a parent keeps its file, and an entry without `sub` is the command itself; only those may share a name.
        if (!s.sub) assert.equal(s.parent, name);
        else if (names.has(name)) assert.ok(MOUNTS[name], `/${name} is a real command name`);
        assert.ok(!['jellyfin', 'spotify'].includes(name));
    }
});

// ── games in the menu where a server has them on (GAME-51) ──────────────────

const cat = { data: { toJSON: () => ({ name: 'cat', description: 'Cat Bot', options: [{ type: 1, name: 'inventory', description: 'Your cats' }, { type: 2, name: 'catnip', description: 'Catnip', options: [{ type: 1, name: 'shop', description: 's' }] }] }) } };
const arcade = { data: { toJSON: () => ({ name: 'arcade', description: 'Games', options: [{ type: 2, name: 'trivia', description: 'Trivia', options: [{ type: 1, name: 'start', description: 's' }] }] }) } };
const modules = new Map([['cat', cat], ['arcade', arcade]]);

test('a game that is a whole typed command is registered as it is and arrives under its own name', () => {
    const [json, trivia] = buildShortcutJson([], ['cat', 'trivia'], { modules });
    assert.equal(json.name, 'cat');
    assert.equal(json.type, 1);
    assert.deepEqual(json.options.map((o) => o.name), ['inventory', 'catnip']);
    assert.deepEqual(trivia.options.map((o) => o.name), ['start']);
    const i = interaction('cat', 'catnip', 'shop');
    assert.equal(applyShortcut(i), null);
    assert.deepEqual([i.commandName, i.options.getSubcommandGroup(), i.options.getSubcommand()], ['cat', 'catnip', 'shop']);
    assert.deepEqual(buildShortcutJson([{ name: 'cat', description: 'already there' }], ['cat'], { modules }), [], 'never a second /cat');
    const big = { data: { toJSON: () => ({ name: 'cat', description: 'x', options: Array.from({ length: 25 }, (_, n) => ({ type: 1, name: `s${n}`, description: 'd'.repeat(100), options: Array.from({ length: 4 }, (_x, k) => ({ type: 3, name: `o${k}`, description: 'd'.repeat(100) })) })) }) } };
    assert.deepEqual(buildShortcutJson([], ['cat', 'trivia'], { modules: new Map([['cat', big], ['arcade', arcade]]) }).map((c) => c.name), ['trivia'], 'too big for Discord: only that one is left out');
});

// A small stand-in for the tables the rule reads: which servers have rows (a row that is switched off: [server, 0]),
// and what they saved.
const ON = '100000000000000001', PLAYED = '100000000000000002', OFF = '100000000000000003', FLAGGED = '100000000000000004', NOTHING = '100000000000000005';
const TABLES = {
    fishing_guild_stats: [PLAYED, OFF], word_game_channels: [PLAYED, [OFF, 0]], catbot_channels: [PLAYED, [OFF, 0]], counting_channels: [PLAYED, [OFF, 0]], game_stats: [PLAYED, OFF], pokemon_settings: [PLAYED], cah_guild_config: [], dnd_campaigns: [], tournaments: [], board_game_stats: [],
};
const SAVED = { fishing: [[ON, 1], [OFF, 0]], tournaments: [[ON, true]], boardgames: [[ON, '1']] };
let flags = [[FLAGGED, 'rpg', 1], [FLAGGED, 'cah', 1], [OFF, 'trivia', 0]];
let commandRules = [];   // the Commands page: [server, command, allowed]
const real = { query: pool.query, execute: pool.execute };
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
pool.query = pool.execute = async (sql, p = []) => {
    if (/FROM guild_command_restrictions/.test(sql)) return [commandRules.filter((r) => p[0].includes(r[1])).map(([guild_id, command_name, allowed]) => ({ guild_id, command_name, allowed }))];
    if (/FROM guild_feature_flags WHERE feature_key IN/.test(sql)) return [flags.filter((f) => p[0].includes(f[1])).map(([guild_id, feature_key, enabled]) => ({ guild_id, feature_key, enabled }))];
    if (/FROM guild_feature_flags WHERE guild_id/.test(sql)) return [flags.filter((f) => f[0] === p[0]).map(([, feature_key, enabled]) => ({ feature_key, enabled }))];
    if (/SELECT guild_id, config FROM guild_feature_config WHERE feature_key/.test(sql)) return [(SAVED[p[0]] || []).map(([guild_id, enabled]) => ({ guild_id, config: JSON.stringify({ enabled }) }))];
    if (/SELECT feature_key, config FROM guild_feature_config WHERE guild_id/.test(sql)) return [Object.entries(SAVED).flatMap(([feature_key, list]) => list.filter(([g]) => g === p[0]).map(([, enabled]) => ({ feature_key, config: { enabled } })))];
    const table = /(?:FROM|DISTINCT guild_id FROM) `([a-z_]+)`/.exec(sql)?.[1];
    if (/^\s*SELECT/.test(sql) && table) {
        if (table === 'fishing_players') throw new Error("Unknown column 'guild_id'");
        const onlyActive = /\b(enabled|is_active) = 1\b/.test(sql);
        const list = (TABLES[table] || []).filter((r) => !Array.isArray(r) || r[1] || !onlyActive).map((r) => (Array.isArray(r) ? r[0] : r));
        return [/WHERE guild_id = \?/.test(sql) ? list.filter((g) => g === p[0]).map(() => ({ 1: 1, v: 1 })) : list.map((guild_id) => ({ guild_id }))];
    }
    if (/INTO guild_feature_flags/.test(sql)) { flags = flags.filter((f) => !(f[0] === p[0] && f[1] === p[1])); flags.push([p[0], p[1], p[2]]); return [{ affectedRows: 1 }]; }
    if (/DELETE FROM guild_feature_flags/.test(sql)) { const n = flags.length; flags = flags.filter((f) => !(f[0] === p[0] && f[1] === p[1])); return [{ affectedRows: n - flags.length }]; }
    return [[]];
};
/** What the server has in its menu beyond the shortcuts every server gets. */
const menu = async (guildId) => { const everywhere = namesFor(NOTHING, new Map()); return (await shortcutNamesByGuild([guildId])).get(guildId).filter((n) => !everywhere.includes(n)); };

test('switching a game on brings it into the menu, also before the first game; so does playing one that was never switched off', async () => {
    assert.deepEqual(await menu(ON), ['fish', 'tournament', 'fourinarow', 'tictactoe', 'memory', 'gofish']);
    assert.deepEqual(await menu(PLAYED), ['cat', 'fish', 'pokemon', 'wordgame', 'trivia', 'hangman', 'counting']);
    assert.deepEqual(await menu(FLAGGED), ['rpg', 'cah']);
    assert.deepEqual(await menu(OFF), [], 'switched off: gone, although there are games on record');
    assert.deepEqual(await menu(NOTHING), []);
});

test('a command the server switched off on its Commands page is not offered in the menu', async () => {
    commandRules = [[PLAYED, 'cat', 0], [PLAYED, 'arcade', 0], [PLAYED, 'arcade:trivia', 1], [PLAYED, 'fish:admin', 0], [ON, 'pokemon', 0], [ON, 'kofi', 0]];
    assert.deepEqual(await menu(PLAYED), ['fish', 'pokemon', 'wordgame', 'trivia'], '/arcade is off, only its trivia is allowed');
    const all = (await shortcutNamesByGuild([ON])).get(ON);
    assert.deepEqual([all.includes('kofi'), all.includes('throne'), all.includes('fish')], [false, true, true], 'a moved command has its rule under its own name');
    commandRules = [];
    assert.ok((await menu(PLAYED)).includes('cat'), 'allowed again: back');
});

// Not knowing is not "off": a command that leaves Discord's menu has to be created again, and a server may only get 200 a day.
const failing = (code) => { const answer = pool.query; pool.query = async (sql, p) => { if (/`fishing_guild_stats`/.test(sql)) throw Object.assign(new Error('no answer'), { code }); return answer(sql, p); }; return () => { pool.query = answer; }; };

test('a lookup that fails for a moment takes nothing out of the menu; a table that is not there yet only means off', async () => {
    let works = failing('ER_LOCK_WAIT_TIMEOUT');
    await assert.rejects(shortcutNamesByGuild([PLAYED]), /no answer/);
    works(); works = failing('ER_NO_SUCH_TABLE');
    assert.deepEqual(await menu(PLAYED), ['cat', 'pokemon', 'wordgame', 'trivia', 'hangman', 'counting']);
    works();
});

test('a custom bot that cannot look it up leaves its servers the commands they have, and gives a new server the rest', async () => {
    process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
    const { REST } = await import('discord.js');
    const { default: botManager } = await import('../core/bot-manager.js');
    const BOT = '600000000000000001', puts = {}, { put } = REST.prototype, { execute } = pool;
    REST.prototype.put = async (route, { body }) => { puts[/guilds\/(\d+)/.exec(route)[1]] = body.map((c) => c.name); return body; };
    pool.execute = async (sql, p) => (/FROM command_deploy_hashes/.test(sql) ? [p[1] === PLAYED ? [{ hash: 'what it has now', blocked_until: null }] : []] : execute(sql, p));
    const client = { isDefaultBot: false, assignedGuilds: [PLAYED, NOTHING], token: 'made-up', isReady: () => false, guilds: { cache: new Map() }, commands: new Map([['fun', { data: { toJSON: () => structuredClone(fun) } }]]) };
    const works = failing('ER_LOCK_WAIT_TIMEOUT');
    botManager.guildOnlyCommands = () => [];   // that part has a database file of its own
    try {
        await botManager.deployCommandsForBot(client, BOT);
        assert.deepEqual(puts, { [NOTHING]: ['fun'] });
        assert.equal(botManager.shortcutSigs.has(`${BOT}:${PLAYED}`), false, 'so the check every five minutes tries again');
        works();
        await botManager.deployCommandsForBot(client, BOT);
        assert.deepEqual(puts[PLAYED], ['fun', 'owoify']);
        assert.equal(botManager.shortcutSigs.has(`${BOT}:${PLAYED}`), true);
    } finally { works(); delete botManager.guildOnlyCommands; REST.prototype.put = put; pool.execute = execute; }
});

test('the catalog says the same, and trivia and hangman can be switched there', async () => {
    const state = async (guildId, key) => (await catalogFor(guildId)).find((f) => f.key === key);
    assert.equal((await state(ON, 'fishing')).active, true);
    assert.equal((await state(ON, 'tournaments')).active, true);
    assert.equal((await state(OFF, 'fishing')).active, false);
    assert.deepEqual([(await state(NOTHING, 'trivia')).active, (await state(NOTHING, 'trivia')).control, (await state(NOTHING, 'trivia')).canEnableFromNothing], [false, 'flag', true]);
    assert.deepEqual(await setFeatureState(NOTHING, 'trivia', true), { ok: true });
    assert.deepEqual(await menu(NOTHING), ['trivia', 'hangman']);
    await setFeatureState(NOTHING, 'trivia', false);
    assert.deepEqual(await menu(NOTHING), []);
});

test('what a typed game command is called in the menu', () => {
    for (const [path, menuPath] of [['cat', 'cat'], ['cat catnip shop', 'cat catnip shop'], ['arcade trivia start', 'trivia start'], ['arcade goals list', 'goals list'], ['tree water', 'tree water'], ['arcade musicquiz start', null], ['category', null], ['owo hunt', null]]) assert.equal(menuPathFor(path), menuPath, path);
});
