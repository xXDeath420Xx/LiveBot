// Every step of a staff form asks who sends it. A form and its confirm button come back later than the button that opened them, and can be
// sent by somebody who never saw that button: the build panel would have made channels, roles and new names for any member.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query };
let writes;
const run = async (sql) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE|REPLACE)/i.test(q)) { writes.push(q.slice(0, 60)); return [{ affectedRows: 1, insertId: 7 }]; }
    return [/FROM twitch_schedule_sync_config/.test(q) ? [{ guild_id: G, layout: 'rows', background_mode: 'default' }] : []];
};
beforeEach(() => { writes = []; pool.execute = pool.query = run; });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { getButtonHandler, getModalHandler, getSelectMenuHandler } = await import('../interactions/handlerRegistry.js');
const { default: admin } = await import('../commands/admin/admin.js');
const { default: support } = await import('../commands/admin/support.js');
const embeds = await import('../commands/admin/admin-embed-handler.js');

const [G, OTHER_G] = ['100000000000000001', '100000000000000002'];
const [MEMBER, MANAGER, BUILDER, ADMIN] = ['300000000000000011', '300000000000000012', '300000000000000013', '300000000000000014'];
const [CATEGORY, CHANNEL, STAFF_ONLY] = ['400000000000000001', '400000000000000002', '400000000000000003'];
const perms = (...flags) => new PermissionsBitField(flags);
const MAY = { [MEMBER]: perms(), [MANAGER]: perms(P.ManageGuild), [BUILDER]: perms(P.ManageGuild, P.ManageChannels, P.ManageRoles), [ADMIN]: perms(P.Administrator) };
const FIELDS = { button_emoji: '🎫', colour: '', band: 'tag', kind: 'text', from: 'general', to: 'new name', alphabet: 'bold', value: 'roses', embed_color: '#112233', embed_image: '', embed_footer: '' };

let did;
beforeEach(() => { did = []; });
function server(id = G) {
    const channel = (cid, name, type, writers) => [cid, {
        id: cid, name, type, position: 1, toString: () => `<#${cid}>`, isTextBased: () => type === ChannelType.GuildText, isThread: () => false,
        permissionsFor: (member) => (writers.includes(member.id) || writers === 'all' ? perms(P.ViewChannel, P.SendMessages) : perms()),
        send: async () => { did.push(`post in ${name}`); return { url: 'https://example.com' }; }, setName: async () => did.push('rename'), delete: async () => {},
        messages: { fetch: async () => ({ url: 'https://example.com', embeds: [{ title: 'x' }], author: { id: '9' }, edit: async () => did.push(`edit in ${name}`) }) },
    }];
    const channels = new Collection([channel(CATEGORY, 'Rooms', ChannelType.GuildCategory, 'all'), channel(CHANNEL, 'general', ChannelType.GuildText, 'all'), channel(STAFF_ONLY, 'rules', ChannelType.GuildText, [ADMIN])]);
    const roles = new Collection([['501', { id: '501', name: 'Member', position: 5, managed: false }], ['502', { id: '502', name: 'Mod', position: 30, managed: false }]]);
    const guild = {
        id, name: 'Test', ownerId: '1', client: { user: { id: '9' } },
        channels: { cache: channels, fetch: async (cid) => channels.get(cid) ?? null, create: async (c) => { did.push(`channel ${c.type}`); return 'made'; } },
        roles: { cache: roles, create: async (r) => { did.push(`role ${r.name}`); return { name: r.name, setPosition: async (n) => did.push(`at ${n}`) }; } },
    };
    guild.members = { me: { id: '9', roles: { highest: { position: 50 } }, permissions: perms(P.Administrator) }, fetch: async () => null };
    return guild;
}
/** Somebody sends a form, presses a button or chooses in a menu; returns what they read. */
async function sends(by, customId, { kind = 'modal', guild = server(), values = [CATEGORY], message = null } = {}) {
    const said = [];
    const say = async (m) => { said.push(typeof m === 'string' ? m : `${m.content ?? ''} ${(m.embeds ?? []).map((e) => JSON.stringify(e)).join(' ')}`); return { createMessageComponentCollector: () => ({ on() {} }) }; };
    const interaction = {
        customId, values, message, guild, guildId: guild.id, channel: guild.channels.cache.get(CHANNEL), channelId: CHANNEL, components: [], tokens: [],
        user: { id: by, tag: 'x', username: 'x', displayName: 'x', displayAvatarURL: () => 'https://example.com/a.png' }, memberPermissions: MAY[by],
        member: { id: by, permissions: MAY[by], roles: { cache: new Collection(), highest: { position: 20, name: 'r', color: 0 } } },
        client: { user: { id: '9' }, commands: new Map([['admin', { ...admin, category: 'admin' }], ['support', { ...support, category: 'admin' }]]), users: { fetch: async () => ({ send: async () => did.push('message to the bot owner') }) } },
        fields: { getTextInputValue: (name) => FIELDS[name] ?? 'x' }, inGuild: () => true,
        reply: async (m) => { interaction.tokens.push(...JSON.stringify(m.components ?? []).match(/build_do:\w+/g) ?? []); return say(m); },
        deferReply: async () => {}, deferUpdate: async () => {}, editReply: say, followUp: say, update: say, showModal: async () => did.push('form'),
    };
    const find = { modal: getModalHandler, button: getButtonHandler, select: getSelectMenuHandler }[kind];
    await find(customId)(interaction);
    return { said: said.join(' '), confirm: interaction.tokens[0] };
}

test('a member who sends a staff form, its button or its menu by hand gets a no, and nothing happens', async () => {
    const forms = [`build_add_channel_modal:${CATEGORY}`, 'build_add_role_modal', 'build_rename_modal', 'build_restyle_modal', 'build_request_modal', 'schedstyle_modal:prompt',
        `embed_create_${CHANNEL}`, `embed_edit_${CHANNEL}_1`, 'panel_create_modal', 'staff_intro_submit'];
    for (const id of forms) assert.match((await sends(MEMBER, id)).said, /[Ss]taff|permission/, id);
    for (const id of ['schedstyle_layout:rows', 'schedstyle_bg:default', 'schedstyle_bg:prompt', 'panel_create_basic']) assert.match((await sends(MEMBER, id, { kind: 'button' })).said, /Staff|permission/, id);
    for (const id of ['build_add_channel_cat', 'panel_select_category', 'panel_select_channel', 'panel_select_role']) assert.match((await sends(MEMBER, id, { kind: 'select' })).said, /Staff|permission/, id);
    assert.deepEqual([did, writes], [[], []]);
});

test('the build panel does what somebody could do in Discord, for the person who asked, once', async () => {
    const id = `build_add_channel_modal:${CATEGORY}`;
    assert.match((await sends(MANAGER, id)).said, /Manage Channels/);
    assert.match((await sends(MANAGER, 'build_add_role_modal')).said, /Manage Roles/);
    assert.match((await sends(BUILDER, 'build_add_channel_modal:1')).said, /section is gone/);

    const { confirm } = await sends(BUILDER, id);
    await sends(ADMIN, confirm, { kind: 'button' });
    await sends(BUILDER, confirm, { kind: 'button', guild: server(OTHER_G) });
    assert.deepEqual(did, [], 'a preview belongs to one person in one server');
    await Promise.all([sends(BUILDER, confirm, { kind: 'button' }), sends(BUILDER, confirm, { kind: 'button' })]);
    assert.deepEqual(did, ['channel 0']);

    FIELDS.band = 'staff';
    assert.match((await sends(BUILDER, 'build_add_role_modal')).said, /not below your own highest role/);
    assert.ok((await sends(ADMIN, 'build_add_role_modal')).confirm);
    FIELDS.band = 'tag';
    assert.ok((await sends(BUILDER, 'build_add_role_modal')).confirm);
});

test('an embed goes only where the person could write themselves, by form and by command', async () => {
    assert.match((await sends(MANAGER, `embed_create_${STAFF_ONLY}`)).said, /cannot write in #rules/);
    assert.match((await sends(MANAGER, `embed_edit_${STAFF_ONLY}_1`)).said, /cannot write in #rules/);
    const command = async (by, handler, channel, options = {}) => {
        const guild = server(), said = [];
        const value = (name) => ({ data: '{"title":"x"}', message_id: '1', title: 'x', ...options })[name] ?? null;
        await handler({ guild, guildId: G, user: { id: by }, member: { id: by, permissions: MAY[by], roles: { highest: { position: 20 } } }, channel: guild.channels.cache.get(CHANNEL), channelId: CHANNEL, client: { user: { id: '9' } },
            options: { getString: value, getChannel: (name) => guild.channels.cache.get(options[name] ?? (name === 'source_channel' ? CHANNEL : channel)) }, reply: async (m) => said.push(m.content), showModal: async () => did.push('form') });
        return said.join(' ');
    };
    for (const name of ['handleCreate', 'handleQuick', 'handleEdit', 'handleJson', 'handleCopy']) assert.match(await command(MANAGER, embeds[name], STAFF_ONLY), /cannot write in #rules/, name);
    assert.match(await command(MANAGER, embeds.handleCopy, CHANNEL, { source_channel: STAFF_ONLY }), /cannot read/);
    assert.deepEqual(did, []);
    await sends(MANAGER, `embed_create_${CHANNEL}`);
    await sends(ADMIN, `embed_edit_${STAFF_ONLY}_1`);
    await command(MANAGER, embeds.handleJson, CHANNEL);
    assert.deepEqual(did, ['post in general', 'edit in rules', 'post in general']);
});

test('the ticket panel form makes one panel, also when the last two choices arrive together', async () => {
    await sends(ADMIN, 'panel_create_modal');
    const pick = (what, value) => sends(ADMIN, `panel_select_${what}`, { kind: 'select', values: [value], message: { components: [] } });
    await Promise.all([pick('category', CATEGORY), pick('role', '501')]);
    assert.deepEqual(writes, ['INSERT INTO ticket_panels ( guild_id, panel_name, panel_chan']);
});
