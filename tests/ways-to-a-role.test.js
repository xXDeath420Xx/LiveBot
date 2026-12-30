/* Ways to a role with staff permissions that do not look like choosing one: by its name, through Twitch, through a corrected name. */
import { wholeDashboard } from './fixtures/whole-dashboard.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { HERE, OURS, STAFF } from './fixtures/two-servers.js';

const site = await wholeDashboard();
const { default: pool } = await import('../utils/db.js');
const { twitchMemberLinks } = await import('../core/streamer-links.js');
after(() => site.close());

const HELPER = '300000000000000021', MOD = '300000000000000022';   // Manage Server only; Manage Server and Manage Roles
const [PLAIN, KICKS] = ['500000000000000011', '500000000000000015'];
const { guild, client } = site.w;
const flags = (...list) => new PermissionsBitField(list);
for (const [id, name, position, ...powers] of [[PLAIN, 'Regular', 5], [KICKS, 'Kicks', 8, P.KickMembers]]) {
    guild.roles.cache.set(id, { id, name, position, managed: false, editable: true, permissions: flags(...powers), members: new Collection(), guild });
}
const member = guild.members.fetch;
const rights = { [HELPER]: flags(P.ManageGuild), [MOD]: flags(P.ManageGuild, P.ManageRoles) };
guild.members.fetch = async (id) => { const m = await member(id); return rights[m.id] ? { ...m, permissions: rights[m.id] } : m; };
const person = (id) => ({ id, username: 'kestrel', guilds: [{ id: HERE, name: 'Test server', permissions: String(P.ManageGuild), owner: false }] });

let tables = {}, onWrite = null;
beforeEach(() => { tables = {}; onWrite = null; site.statements.length = 0; });
const empty = pool.execute;
pool.execute = pool.query = async (sql, args = []) => {
    const q = String(sql?.sql || sql).replace(/\s+/g, ' ').trim();
    const nothing = await empty(sql, args);
    if (/^(INSERT|UPDATE)/i.test(q)) onWrite?.(q, [].concat(args));
    const found = /^SELECT/i.test(q) && !/ JOIN /.test(q) ? tables[/ FROM (\w+)/.exec(q)?.[1]] : null;
    return found ? [typeof found === 'function' ? found([].concat(args), q) : found, []] : nothing;
};
async function said(method, path, by, body) {
    const r = await site.ask(method, path, { user: person(by), body });
    return `${r.status} ${decodeURIComponent(r.to || '')} ${r.text}`.replace(/\\"/g, '"');
}
const REFUSED = /Manage Roles permission|do not have yourself/;
const wrote = (re) => site.statements.filter((q) => re.test(q));

test('a time zone with the name of a staff role puts that role on the panel, and whoever opened the page takes it', async () => {
    // core/timezone-roles.js ensureZoneRoles: a role with the zone's name is taken; the page lets everybody write the name.
    tables = { reaction_role_panels: [{ id: 3, guild_id: HERE, channel_id: OURS, message_id: null, panel_name: 'Time zones', interaction_type: 'select_menu', panel_mode: 'unique' }] };
    for (const by of [HELPER, MOD]) {
        const given = [];
        onWrite = (q, args) => { if (/INTO (reaction_role_mappings|timezone_role_preset_zones)/.test(q)) given.push(...args.map(String)); };
        const answer = await said('POST', `/api/guilds/${HERE}/reaction-roles/timezone-preset`, by, { channel_id: OURS, zones: [{ label: 'Kicks', zone: 'Europe/London' }] });
        assert.equal(given.includes(KICKS), false, `"Kicks" went on the panel: ${answer.slice(0, 160)}`);
        assert.match(answer, REFUSED);
    }
});

test('making somebody a moderator on Twitch gives them the moderator role here, so it asks what the other two ways ask', async () => {
    // dashboard/routes/twitch-roles-manage.js; role sync gives the role at its next run to whoever signed in with that account.
    tables = { twitch_role_sync_config: [{ guild_id: HERE, broadcaster_twitch_id: '1', broadcaster_twitch_username: 'b', mod_role_id: KICKS, vip_role_id: null, sync_roles: 1, enabled: 1 }] };
    const add = (by) => said('POST', `/manage/${HERE}/twitch-roles/mod/add`, by, { user_id: '777', user_login: 'helper_on_twitch' });
    assert.match(await add(HELPER), REFUSED);
    assert.match(await add(MOD), REFUSED);
    assert.doesNotMatch(await add(STAFF), REFUSED, 'the owner may');
});

test('correcting a name on the supporters page does not turn a member into the moderator\'s Twitch account', async () => {
    // dashboard/routes/community-support.js rename-streamer: twitch_user_id comes from the request, link_source stays "oauth".
    const link = { guild_id: HERE, discord_user_id: HELPER, twitch_username: 'helper_on_twitch', twitch_user_id: '111', link_source: 'oauth' };
    tables = { community_twitch_links: [link], twitch_role_sync_config: [{ mod_role_id: KICKS, vip_role_id: null, sync_roles: 1, enabled: 1 }] };
    onWrite = (q, args) => {   // as the database would do it
        const set = /^UPDATE community_twitch_links SET (.+?) WHERE/.exec(q)?.[1];
        if (!set || /link_source/.test(q)) return;
        set.split(',').forEach((one, i) => { const column = one.split('=')[0].trim(); if (column in link && args[i] !== undefined) link[column] = String(args[i]); });
    };
    await said('POST', `/supporters/${HERE}/rename-streamer`, HELPER, { old_username: 'helper_on_twitch', new_username: 'their_moderator', new_twitch_id: '777' });
    const trusted = (await twitchMemberLinks(HERE)).filter((l) => l.trusted && l.discord_user_id === HELPER).map((l) => l.twitch_user_id);
    assert.deepEqual(trusted, ['111'], 'role sync gives the moderator role to whoever has a trusted link to a moderator\'s account');
});

test('a level set by hand gives the reward role of that level, so one with staff permissions takes somebody who could give it', async () => {
    // dashboard/routes/api/features/leveling-admin.js POST /members/:userId, and /level set-xp and add-xp, which take Manage Server.
    tables = { level_role_rewards: [{ level: 50, role_id: KICKS }], level_config: [{ enabled: 1, xp_curve: null }] };
    const done = [];
    client.levelingManager = {
        adjustMemberXP: async (...args) => { done.push(args); return { before: { level: 0, xp: 0, totalXP: 0 }, after: { level: 50, xp: 0, totalXP: 1 }, roles: { added: [{ id: KICKS }], removed: [], skipped: [] }, inServer: true }; },
    };
    try {
        const level = (by, amount) => said('POST', `/api/guilds/${HERE}/leveling-admin/members/${HELPER}`, by, { action: 'set-level', amount });
        for (const by of [HELPER, MOD]) assert.match(await level(by, 50), REFUSED, 'they set their own level to 50');
        assert.deepEqual(done, [], 'nothing was changed');
        assert.doesNotMatch(await level(HELPER, 49), REFUSED, 'below the reward it is only a level');
        assert.doesNotMatch(await level(STAFF, 50), REFUSED);
    } finally { delete client.levelingManager; }
});

test('a role item in the shop that is saved as it is stops nobody', async () => {
    // dashboard/routes/economy-pages.js roleProblem asks about every save, for an ordinary role too.
    tables = { shop_items: [{ id: 4, guild_id: HERE, item_name: 'Regular', item_type: 'role', role_id: PLAIN, price: 100, stock: null, is_active: 1 }] };
    const shop = (by, more = {}) => said('POST', `/manage/${HERE}/economy/shop/edit`, by, { item_id: '4', item_name: 'Regular', item_type: 'role', role_id: PLAIN, price: '100', stock: '', ...more });
    assert.doesNotMatch(await shop(HELPER), REFUSED, 'the item as it is');
    assert.doesNotMatch(await shop(HELPER, { item_description: 'For regulars' }), REFUSED, 'only the description');
    assert.match(await shop(HELPER, { role_id: KICKS }), REFUSED, 'another role still asks');
});

test('nor does a role command', async () => {
    // core/custom-commands.js save asks about every save, for an ordinary role too.
    const row = { id: 6, guild_id: HERE, command_name: 'regular', response: '', action_type: 'add_role', action_content: PLAIN, required_roles: '[]', allowed_channels: '[]' };
    tables = { custom_commands: (args) => (args.includes('regular') || args.map(String).includes('6') ? [row] : []) };
    const command = (more = {}) => said('PUT', `/api/guilds/${HERE}/custom-commands/6`, HELPER, { command_name: 'regular', action_type: 'add_role', action_content: PLAIN, required_roles: [], allowed_channels: [], ...more });
    assert.doesNotMatch(await command(), REFUSED, 'the command as it is');
});

test('saving the join roles without a change stops nobody after a role in their limits was deleted in Discord', async () => {
    // core/given-roles.js `who`: the form drops the deleted role, so the limits look changed and the role is asked about again.
    tables = { autoroles_config: [{ is_enabled: 1, roles_to_assign: JSON.stringify([KICKS]), bot_roles: null, require_roles: JSON.stringify([PLAIN, '500000000000000099']), ignore_roles: null }] };
    const save = (more) => said('POST', `/manage/${HERE}/update-autoroles`, HELPER, { is_enabled: '1', roles_to_assign: KICKS, require_roles: PLAIN, ...more });
    assert.doesNotMatch(await save(), REFUSED);
    assert.match(await save({ require_roles: undefined }), REFUSED, 'without the limit more people get it');
});

test('a Twitch VIP can be added when only the moderator role has staff permissions', async () => {
    // jobs/twitch-role-sync-scheduler.js refuseSyncedRoles looks at both roles; role sync gives a VIP only the VIP role.
    tables = { twitch_role_sync_config: [{ guild_id: HERE, broadcaster_twitch_id: '1', broadcaster_twitch_username: 'b', mod_role_id: KICKS, vip_role_id: PLAIN, sync_roles: 1, enabled: 1 }] };
    const add = (role) => said('POST', `/manage/${HERE}/twitch-roles/${role}/add`, HELPER, { user_id: '777', user_login: 'a_viewer' });
    assert.match(await add('mod'), REFUSED);
    assert.doesNotMatch(await add('vip'), REFUSED);
});

test('coins from the Economy page do not buy the giver a staff role', async () => {
    tables = { shop_items: [{ role_id: KICKS }], user_economy: [{ wallet: 5, bank: 0 }] };
    const give = (by, action = 'give') => said('POST', `/manage/${HERE}/economy/coins/edit`, by, { member: HELPER, action, amount: '100' });
    for (const by of [HELPER, MOD]) assert.match(await give(by), REFUSED);
    for (const [by, action] of [[STAFF, 'give'], [HELPER, 'take']]) assert.doesNotMatch(await give(by, action), REFUSED);
    tables.shop_items = [{ role_id: PLAIN }];
    assert.doesNotMatch(await give(HELPER), REFUSED, 'an ordinary role is the server\'s own business');
});

test('a list of levels from another bot asks when it raises somebody past a staff role', async () => {
    const { refuseLevelList } = await import('../core/given-roles.js');
    tables = { level_role_rewards: [{ level: 50, role_id: KICKS }] };
    const list = (by, before, after) => refuseLevelList({ guild, guildId: HERE, userId: by }, [{ before: { level: before }, after: { level: after } }]);
    assert.match(await list(HELPER, 3, 50), REFUSED);
    assert.deepEqual([await list(HELPER, 3, 49), await list(HELPER, 50, 60), await list(STAFF, 3, 50)], [null, null, null]);
});
