import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

/*
 * /arcade servers: listed game servers were never asked how they are, could not be removed, and anybody could add one.
 * No network or database: one small table and the answers of the status service are stand-ins.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const pool = (await import('../utils/db.js')).default;
const servers = await import('../commands/games/arcade-servers-handler.js');
const { default: arcade } = await import('../commands/games/arcade.js');
const real = { execute: pool.execute, get: axios.get };
test.after(() => { pool.execute = real.execute; axios.get = real.get; });

let rows, asked;
pool.execute = async (sql, p) => {
    if (/^\s*INSERT/.test(sql)) { rows.push({ guild_id: p[0], server_name: p[1], game_type: p[2], server_ip: p[3], server_port: p[4] }); return [{}]; }
    if (/^\s*DELETE/.test(sql)) { const n = rows.length; rows = rows.filter((r) => !(r.guild_id === p[0] && r.server_name.toLowerCase() === p[1].toLowerCase())); return [{ affectedRows: n - rows.length }]; }
    return [rows.filter((r) => r.guild_id === p[0])];
};
axios.get = async (url) => {
    asked.push(url.split('/3/')[1]);
    if (url.includes('broken')) throw new Error('timeout');
    return { data: url.includes('up.') ? { online: true, players: { online: 3, max: 20 } } : { online: false } };
};
test.beforeEach(() => { rows = []; asked = []; });

async function run(sub, options = {}, staff = true) {
    let said;
    const say = async (p) => {
        said = p.embeds ? p.embeds[0].toJSON().description : p.content;
        if (options.name && p.content?.includes(options.name)) assert.deepEqual(p.allowedMentions, { parse: [] }, 'an answer that repeats what was typed pings nobody');
    };
    await arcade.execute({ guild: { id: '1' }, guildId: '1', user: { id: '2' }, member: { permissions: { has: () => staff } }, client: {},
        options: { getSubcommandGroup: () => 'servers', getSubcommand: () => sub, getString: (k) => options[k] ?? null }, deferReply: async () => {}, reply: say, editReply: say });
    return said;
}

test('the list asks the Minecraft servers how they are, and says what it does not know', async () => {
    await run('add', { name: 'Up', type: 'minecraft', ip: 'up.example.com' });
    await run('add', { name: 'Down', type: 'minecraft', ip: 'down.example.com:25566' });
    await run('add', { name: 'Silent', type: 'minecraft', ip: 'broken.example.com' });
    await run('add', { name: 'Ours', type: 'valheim', ip: '192.0.2.1:2456' });
    const list = await run('list');
    assert.match(list, /🟢 \*\*Up\*\* \(minecraft\) · online, 3\/20 players\n└ up\.example\.com\n/);
    assert.match(list, /🔴 \*\*Down\*\* \(minecraft\) · offline/);
    assert.match(list, /⚪ \*\*Silent\*\* \(minecraft\) · the status service did not answer/);
    assert.match(list, /⚪ \*\*Ours\*\* \(valheim\) · status not checked for this game/);
    assert.deepEqual(asked.sort(), ['broken.example.com', 'down.example.com:25566', 'up.example.com'], 'without a port none is made up');
});

test('only staff change the list, and an entry can be removed', async () => {
    assert.match(await run('add', { name: 'X', type: 'other', ip: 'x.example.com' }, false), /Manage Server/);
    assert.equal(rows.length, 0);
    await run('add', { name: 'X', type: 'other', ip: 'x.example.com' });
    assert.match(await run('remove', { name: 'x' }, false), /Manage Server/);
    assert.match(await run('remove', { name: 'nothing' }), /no game server called/);
    assert.match(await run('remove', { name: 'x' }), /Removed/);
    assert.equal(rows.length, 0);
    assert.ok(servers.handleRemove);
});

test('something that is no address is not stored or asked for', async () => {
    for (const ip of ['../status', 'a b', 'http://x.example.com', 'x.example.com/path', '']) {
        assert.match(await run('add', { name: 'X', type: 'minecraft', ip }), /not a server address/, ip);
        assert.match(await run('minecraft', { ip }), /not a server address/, ip);
    }
    assert.deepEqual([rows.length, asked.length], [0, 0]);
});
