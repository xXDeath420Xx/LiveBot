// A press counts only when the bot offered it: the button, the menu and the choice have to be on the message that came with them. The custom
// id is what the client sent, and `rr_<role>` with another role in it would have given that role.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, Events } from 'discord.js';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { countPress, isOnItsMessage, openedFrom } = await import('../core/pressed-component.js');
const { default: handler } = await import('../events/interactionCreate.js');
const { default: ReactionRoleManager } = await import('../core/reaction-role-manager.js');

const G = '100000000000000001', USER = '300000000000000011', BOT = '900000000000000009', DM = '400000000000000001';
const [PLAIN, OTHER, BOSS] = ['500000000000000001', '500000000000000002', '500000000000000003'];
const button = (custom_id) => ({ type: 2, style: 1, label: 'x', custom_id });
const row = (...components) => ({ type: 1, components });

// The real library reads what Discord sends: no login, no network.
const client = new Client({ intents: [], partials: [] });
Object.assign(client, { managersReady: true, isReady: () => true, commands: new Map() });
const real = { execute: pool.execute };
after(async () => { pool.execute = real.execute; await client.destroy(); await pool.end().catch(() => {}); });

/** An interaction as Discord sends it, with the parts of its message. */
function arrives(data, components, type = 3, message = {}) {
    const person = { id: USER, username: 'x', discriminator: '0', avatar: null };
    let got;
    client.once(Events.InteractionCreate, (interaction) => { got = interaction; });
    client.actions.InteractionCreate.handle({
        id: '800000000000000001', application_id: BOT, type, token: 't', version: 1, channel_id: DM, channel: { id: DM, type: 1 }, user: person, entitlements: [], authorizing_integration_owners: {}, data,
        ...(components && { message: {
            id: '700000000000000001', channel_id: DM, author: { ...person, id: BOT, bot: true }, content: '', timestamp: '2026-01-01T00:00:00.000Z', edited_timestamp: null, tts: false,
            mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], pinned: false, type: 0, components, ...message,
        } }),
    });
    return got;
}
const press = (custom_id, components, message) => arrives({ custom_id, component_type: 2 }, components, 3, message);
const choose = (custom_id, values, components, component_type = 3) => arrives({ custom_id, component_type, values }, components);

test('buttons and choices count only when they are on the message', () => {
    const plain = [row(button('rr_1'), button('rr_2'))];
    assert.equal(isOnItsMessage(press('rr_2', plain)), true);
    assert.equal(isOnItsMessage(press('rr_3', plain)), false);
    assert.equal(isOnItsMessage(press('rr_1', [])), null, 'nothing to compare with');
    // posted by one of our webhooks, private (ephemeral), or a forwarded copy, which carries its content as a snapshot
    assert.equal(isOnItsMessage(press('rr_1', plain, { webhook_id: '600000000000000001', application_id: BOT })), true);
    assert.equal(isOnItsMessage(press('rr_1', plain, { flags: 64 })), true);
    assert.equal(isOnItsMessage(press('rr_1', [], { message_reference: { type: 1, channel_id: DM, message_id: '700000000000000002' }, message_snapshots: [{ message: { content: 'x', components: plain, embeds: [], attachments: [], timestamp: '2026-01-01T00:00:00.000Z', type: 0 } }] })), null);
    // containers and sections of the newer messages
    const nested = [{ type: 17, components: [{ type: 10, content: 'x' }, { type: 9, components: [{ type: 10, content: 'x' }], accessory: button('side') }, row(button('inner'))] }];
    assert.equal(isOnItsMessage(press('side', nested)), true);
    assert.equal(isOnItsMessage(press('inner', nested)), true);
    assert.equal(isOnItsMessage(press('elsewhere', nested)), false);

    const menu = [row({ type: 3, custom_id: 'pick', options: [{ label: 'a', value: 'a' }, { label: 'b', value: 'b' }] })];
    assert.equal(isOnItsMessage(choose('pick', ['a', 'b'], menu)), true);
    assert.equal(isOnItsMessage(choose('pick', [], menu)), true);
    assert.equal(isOnItsMessage(choose('pick', ['a', 'c'], menu)), false);
    const preset = [row({ type: 3, custom_id: 'pick', options: [{ label: 'a', value: 'a', default: true }, { label: 'b', value: 'b' }] })];
    assert.equal(isOnItsMessage(choose('pick', ['a'], preset)), true);
    // pickers for members, roles, both and channels offer whatever Discord has
    for (const type of [5, 6, 7, 8]) {
        assert.equal(isOnItsMessage(choose('who', [USER], [row({ type, custom_id: 'who', default_values: [{ id: '1', type: 'user' }] })], type)), true, `type ${type}`);
    }
});

test('a private message counts as it is now, after the bot has edited it', () => {
    const pages = (n) => [row(button(`page:${n - 1}`), button(`page:${n + 1}`))];
    assert.equal(isOnItsMessage(press('page:2', pages(1), { flags: 64 })), true);
    assert.equal(isOnItsMessage(press('page:3', pages(2), { flags: 64 })), true);
    assert.equal(isOnItsMessage(press('page:2', pages(2), { flags: 64 })), false, 'the button of the page before');
});

test('a form knows whether it was opened from the button it belongs to', () => {
    const form = (components) => arrives({ custom_id: 'form', components: [] }, components, 5);
    assert.equal(openedFrom(form([row(button('ask:1'))]), 'ask:1'), true);
    assert.equal(openedFrom(form([row(button('ask:1'))]), 'ask:2'), false);
    assert.equal(openedFrom(form(null), 'ask:1'), false);
});

test('a button that is not on the message any more never reaches its handler; one that nothing can be said about does', async () => {
    const ran = [];
    client.reactionRoleManager = { handleButtonInteraction: async (i) => ran.push(i.customId), handleSelectMenuInteraction: async (i) => ran.push(...i.values) };
    const run = async (interaction) => { const said = []; interaction.reply = async (m) => said.push(m); await handler.execute(interaction); return said; };
    const [answer] = await run(press(`rr_${BOSS}`, [row(button(`rr_${PLAIN}`))]));
    assert.match(answer.content, /has changed in the meantime.*press again/);
    assert.equal(answer.flags, 64);
    const menu = [row({ type: 3, custom_id: 'rr_select', options: [{ label: 'x', value: PLAIN }] })];
    assert.equal((await run(choose('rr_select', [BOSS], menu))).length, 1);
    assert.deepEqual(ran, []);
    assert.deepEqual(await run(press(`rr_${PLAIN}`, [row(button(`rr_${PLAIN}`))])), []);
    await run(choose('rr_select', [PLAIN], menu));
    assert.deepEqual(ran, [`rr_${PLAIN}`, PLAIN]);
    assert.deepEqual(await run(press(`rr_${OTHER}`, [])), []);
    assert.equal(ran.at(-1), `rr_${OTHER}`);
});

test('the log counts per kind of button, not per role or member', () => {
    assert.equal(countPress('refused', `vote_${OTHER}_1`), 'vote_#_#, 1 since the start');
    assert.equal(countPress('refused', `vote_${PLAIN}_2`), 'vote_#_#, 2 since the start');
    assert.equal(countPress('through', `vote_${PLAIN}_2`), 'vote_#_#, 1 since the start');
    assert.equal(countPress('refused', 'build_do:k3x9'), 'build_do, 1 since the start');
});

test('a role button gives only what is on its panel now, and a refusal takes nothing away', async () => {
    let panel, did;
    pool.execute = async (sql) => [/FROM reaction_role_panels/.test(sql) ? (panel ? [panel] : []) : [{ role_id: PLAIN, min_level: null }, { role_id: OTHER, min_level: 5 }]];
    const roles = new Map([PLAIN, OTHER, BOSS].map((id) => [id, { id, name: id.slice(-1) }]));
    const pressAs = async (roleId, holds = [], shown = roleId) => {
        did = [];
        const member = { user: { id: USER, tag: 'x' }, roles: { cache: new Map(holds.map((id) => [id, {}])), add: async (r) => did.push(`+${r.id}`), remove: async (r) => did.push(`-${r.id ?? r}`) } };
        let said;
        await new ReactionRoleManager({}).handleButtonInteraction({
            customId: `rr_${roleId}`, guildId: G, guild: { id: G, roles: { cache: roles }, channels: { cache: new Map() } }, user: { id: USER, tag: 'x' }, member, message: { id: '1', components: shown ? [row(button(`rr_${shown}`))] : [] }, client: {},
            deferReply: async () => {}, editReply: async (m) => { said = m.content ?? m; },
        });
        return said;
    };
    panel = { id: 1, panel_mode: 'normal' };
    assert.match(await pressAs(BOSS), /not on this panel any more/);
    assert.deepEqual(did, []);
    await pressAs(PLAIN);
    assert.deepEqual(did, [`+${PLAIN}`]);
    await pressAs(BOSS, [BOSS]);
    assert.deepEqual(did, [`-${BOSS}`], 'giving a role back is allowed as long as its button is there');
    // A message that came without its buttons, and a press with some other role in it: a mute role stays where it is.
    assert.match(await pressAs(BOSS, [BOSS], null), /not on this panel any more/);
    assert.deepEqual(did, []);
    await pressAs(PLAIN, [PLAIN], null);
    assert.deepEqual(did, [`-${PLAIN}`], 'one that is on the panel can always be given back');
    panel = { id: 1, panel_mode: 'unique' };
    assert.match(await pressAs(OTHER, [PLAIN]), /level 5/);
    assert.deepEqual(did, [], 'the role they have stays');
    await pressAs(PLAIN, [OTHER]);
    assert.deepEqual(did, [`-${OTHER}`, `+${PLAIN}`]);
    panel = null; // a button posted without a panel in the dashboard: the message is all that says which role it gives
    await pressAs(PLAIN);
    assert.deepEqual(did, [`+${PLAIN}`]);
    assert.match(await pressAs(BOSS, [], PLAIN), /not on this panel any more/);
    assert.deepEqual(did, []);
});
