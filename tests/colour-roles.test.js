// /tools colorrole set: everybody may use it, so what it makes and gives has to hold when several arrive at once. No database, no Discord.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

const real = { execute: pool.execute, query: pool.query };
let settings;
beforeEach(() => {
    settings = {};
    pool.execute = pool.query = async (sql) => (/FROM guild_feature_config/.test(sql) ? [[{ config: JSON.stringify(settings) }]] : /^\s*SELECT/i.test(sql) ? [[]] : [{ affectedRows: 1 }]);
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const { handleColorRoleSet } = await import('../commands/tools/tools-color-handler.js');

let servers = 0;
function server() {
    const cache = new Collection();
    let n = 0;
    const roles = {
        cache,
        // Discord takes a moment, and the new role is in the list only after that.
        create: async ({ name, permissions }) => { await new Promise((r) => setTimeout(r, 5)); const role = { id: `r${++n}`, name, permissions: new PermissionsBitField(permissions) }; cache.set(role.id, role); return role; },
    };
    return { id: `10000000000000${String(1000 + ++servers)}`, roles };
}
async function pick(guild, person, hex) {
    let said;
    await handleColorRoleSet({
        guild, guildId: guild.id, user: { id: person.id }, member: person, options: { getString: () => hex },
        deferReply: async () => {}, reply: async (m) => { said = m.content; }, editReply: async (m) => { said = m.content; },
    });
    return said;
}
const person = (id) => { const cache = new Collection(); return { id, roles: { cache, add: async (r) => cache.set(r.id, r), remove: async (rs) => rs.forEach((r) => cache.delete(r.id)) } }; };

test('two people who pick the same colour in the same moment share one role', async () => {
    const guild = server(), [ana, ben] = [person('1'), person('2')];
    await Promise.all([pick(guild, ana, '#FF0000'), pick(guild, ben, 'ff0000')]);
    assert.equal(guild.roles.cache.size, 1);
    assert.deepEqual([ana, ben].map((p) => [...p.roles.cache.keys()]), [['r1'], ['r1']]);
});

test('the most colour roles a server allows holds, also when many come at once, and nobody ends up with two', async () => {
    const guild = server(), ana = person('1');
    settings = { colorrole_enabled: 1, colorrole_max_per_guild: 3 };
    const said = await Promise.all(['#000001', '#000002', '#000003', '#000004', '#000005'].map((hex) => pick(guild, ana, hex)));
    assert.equal(guild.roles.cache.size, 3);
    assert.equal(said.filter((s) => /already has 3 colour roles/.test(s)).length, 2);
    assert.equal(ana.roles.cache.size, 1);
});

test('a role that is only named like a colour and has staff rights is not given out', async () => {
    const guild = server(), ana = person('1');
    guild.roles.cache.set('staff', { id: 'staff', name: 'Color: #00FF00', permissions: new PermissionsBitField([P.ManageMessages]) });
    assert.match(await pick(guild, ana, '#00ff00'), /comes with staff permissions here/);
    assert.equal(ana.roles.cache.size, 0);
});
