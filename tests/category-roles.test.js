/* A role for every channel of a category (core/auto-role-categories.js): whoever makes the channel writes its name. */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

const real = { execute: pool.execute, query: pool.query };
const onPanel = [];
let mapped = [];
pool.execute = pool.query = async (sql, args = []) => {
    if (/INTO reaction_role_mappings/.test(sql)) onPanel.push(args.map(String));
    if (/SELECT role_id FROM reaction_role_mappings/.test(sql)) return [mapped, []];
    return [/FROM auto_role_categories/.test(sql) ? [{ guild_id: '100000000000000001', category_id: '7', reaction_panel_id: 3, enabled: 1 }] : [], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const { onChannelCreate, onChannelDelete } = await import('../core/auto-role-categories.js');

test('a channel takes and deletes only the role of its category, whatever other role has that name', async () => {
    // core/auto-role-categories.js findOrCreateRole: Manage Channels is enough to make a channel called "moderator" in the category.
    const role = (id, name, ...powers) => [id, { id, name, permissions: new PermissionsBitField(powers), managed: false, editable: true }];
    const made = [], deleted = [];
    const guild = { id: '100000000000000001', members: { me: null }, channels: { cache: new Collection() }, roles: { everyone: { id: '100000000000000001' }, cache: new Collection([role('500000000000000001', 'Moderator', P.KickMembers), role('500000000000000002', 'Vip'), role('500000000000000003', 'Aniimo')]) } };
    for (const r of guild.roles.cache.values()) r.delete = async () => { deleted.push(r.name); };
    guild.roles.create = async ({ name }) => { const [id, r] = role(String(600000000000000001n + BigInt(made.length)), name); r.delete = async () => { deleted.push(`own ${name}`); }; made.push(name); guild.roles.cache.set(id, r); return r; };
    const channel = (name) => ({ id: '9', type: 0, name, guildId: guild.id, parentId: '7', guild, client: null, viewable: true, permissionsFor: () => new PermissionsBitField(P.Administrator), permissionOverwrites: { cache: new Collection(), edit: async () => {} } });
    mapped = [{ role_id: '500000000000000003' }];

    await onChannelCreate(channel('aniimo-codes'));
    assert.deepEqual([made, onPanel.at(-1)?.[3]], [[], '500000000000000003'], 'the role of this category is used again');
    for (const name of ['moderator', 'vip']) await onChannelCreate(channel(name));   // three letters are written large
    assert.deepEqual(made, ['Moderator', 'VIP'], 'the bot makes its own');
    assert.equal(onPanel.flat().some((id) => ['500000000000000001', '500000000000000002'].includes(id)), false);

    // The last channel of a name goes: only the category's own role goes with it.
    guild.roles.cache.delete('600000000000000001');
    await onChannelDelete(channel('moderator'));
    await onChannelDelete(channel('Vip-codes'));
    assert.deepEqual(deleted, []);
    await onChannelDelete(channel('aniimo'));
    assert.deepEqual(deleted, ['Aniimo']);
});
