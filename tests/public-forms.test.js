// Buttons and forms that are open to everybody, and the cards staff decide on: a form belongs to the button it was opened from, the last
// seat goes to one person, and what is pressed twice in the same moment happens once.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
/** Tables in memory; what a test does not name answers with no rows. */
function database(tables, answers = []) {
    const db = miniSql(tables);
    for (const [re, rows] of answers) db.on(re, typeof rows === 'function' ? rows : () => rows);
    const known = new RegExp(`\\b(${Object.keys(tables).join('|') || 'nothing'})\\b`);
    const execute = async (sql, params) => (known.test(sql) || answers.some(([re]) => re.test(sql.replace(/\s+/g, ' '))) ? db.execute(sql, params) : [/^\s*select/i.test(sql) ? [] : { affectedRows: 1, insertId: 1 }]);
    pool.execute = pool.query = execute;
    pool.getConnection = db.getConnection;
    return db;
}

const { getButtonHandler, getModalHandler, getSelectMenuHandler } = await import('../interactions/handlerRegistry.js');
const { lfgPanelId } = await import('../commands/games/arcade-lfg-handler.js');
const { signUpAccess } = await import('../core/stream-signup.js');
const { panelAccess } = await import('../core/self-promo-join.js');
const { runCahAction } = await import('../core/cah-actions.js');
const { handleView: showJournal } = await import('../commands/community/grow-journal-handler.js');
const { onlyOnce } = await import('../core/only-once.js');

const [G, OTHER_G] = ['100000000000000001', '100000000000000002'];
const [HOST, ANN, BEN, MOD] = ['300000000000000011', '300000000000000012', '300000000000000013', '300000000000000014'];
const [HERE, STAFF_ONLY, ELSEWHERE] = ['400000000000000001', '400000000000000002', '400000000000000009'];
const perms = (...flags) => new PermissionsBitField(flags);
const withButtons = (...ids) => ({ id: '700000000000000001', url: 'https://example.com', components: [{ components: ids.map((customId) => ({ customId })) }], embeds: [{ fields: [{ name: 'Players', value: '1/2' }, { name: 'Status', value: 'Open' }] }], edit: async () => {} });

/** One press or one sent form. `did` collects what happened in Discord, the answer is what the person read. */
async function sends(by, customId, { kind = 'button', message = withButtons(customId), guild = server(), rights = perms(), fields = {}, values, client = {} } = {}) {
    const said = [];
    const say = async (m) => { said.push(typeof m === 'string' ? m : m.content ?? ''); };
    const interaction = {
        customId, message, guild, guildId: guild?.id ?? null, channel: guild?.channels.cache.get(HERE), channelId: HERE, values, memberPermissions: rights,
        user: { id: by, username: `u${by.slice(-2)}`, tag: 'x', createdTimestamp: 1, displayAvatarURL: () => 'https://example.com/a.png', toString: () => `<@${by}>` },
        member: { id: by, permissions: rights, roles: { cache: new Collection(), highest: { position: 5 } } },
        client: { user: { id: '9' }, users: { fetch: async () => null }, ...client }, fields: { getTextInputValue: (name) => fields[name] ?? 'x' },
        deferReply: async () => { interaction.deferred = true; }, deferUpdate: async () => { said.push('(nothing)'); }, reply: say, editReply: say, followUp: say, update: say, showModal: async (m) => { interaction.form = m; },
    };
    await { button: getButtonHandler, modal: getModalHandler, select: getSelectMenuHandler }[kind](customId)(interaction);
    return said.join(' | ');
}
let did = [];
test.beforeEach(() => { did = []; });
function server(id = G) {
    const channel = (cid, writers) => [cid, {
        id: cid, name: cid === HERE ? 'general' : 'staff', type: ChannelType.GuildText, isTextBased: () => true, isThread: () => false, toString: () => `<#${cid}>`,
        permissionsFor: (who) => (writers === 'all' || who.id === '9' ? perms(P.ViewChannel, P.SendMessages, P.EmbedLinks) : perms()),
        send: async (m) => { did.push(m.messageReference ? `forwarded from ${m.messageReference.channelId}` : `posted in ${cid}`); return { id: '1', url: 'https://example.com' }; },
        messages: { delete: async () => { did.push('deleted'); }, fetch: async () => null }, createMessageComponentCollector: () => ({ on() {} }),
    }];
    const channels = new Collection([channel(HERE, 'all'), channel(STAFF_ONLY, 'staff')]);
    const guild = { id, name: 'Test', ownerId: '1', roles: { cache: new Collection(), everyone: { id } }, invites: { create: async () => { did.push('invite'); return { code: 'x' }; } },
        channels: { cache: channels, fetch: async (cid) => channels.get(cid) ?? null, create: async () => { did.push('ticket channel'); await new Promise((r) => setTimeout(r, 5)); return { id: '450', send: async () => {} }; } } };
    guild.members = { me: { id: '9' }, cache: new Collection(), fetch: async () => null };
    return guild;
}

test('looking for a group: the last seat goes to one person, and a double click takes or frees one seat', async () => {
    const post = { id: 1, guild_id: G, message_id: '700000000000000001', creator_id: HOST, status: 'open', max_players: 3, current_players: 1 };
    const db = database({ lfg_posts: { rows: [post] }, lfg_participants: { auto: 'id', unique: [['lfg_id', 'user_id']], rows: [{ id: 1, lfg_id: 1, user_id: HOST }] } });
    const players = () => [db.rows('lfg_posts')[0].current_players, db.rows('lfg_participants').length, db.rows('lfg_posts')[0].status];
    await Promise.all([sends(ANN, 'lfg_join'), sends(ANN, 'lfg_join')]);
    assert.deepEqual(players(), [2, 2, 'open']);
    const answers = await Promise.all([sends(BEN, 'lfg_join'), sends(MOD, 'lfg_join')]);
    assert.deepEqual(players(), [3, 3, 'full']);
    assert.equal(answers.filter((a) => /full/.test(a)).length, 1);
    await Promise.all([sends(ANN, 'lfg_leave'), sends(ANN, 'lfg_leave')]);
    assert.deepEqual(players(), [2, 2, 'open']);
});

test('looking for a group: the form of a panel pings only what its button says', async () => {
    database({});
    const form = (role) => lfgPanelId('lfgpm', 'raid', role, 'Game');
    const panel = withButtons(lfgPanelId('lfgp', 'raid', '500000000000000001', 'Game'));
    const fields = { players: '5', time: '', details: '' };
    assert.match(await sends(ANN, form('500000000000000002'), { kind: 'modal', message: panel, fields }), /panel has changed/);
    assert.deepEqual(did, []);
    await sends(ANN, form('500000000000000001'), { kind: 'modal', message: panel, fields });
    assert.deepEqual(did, [`posted in ${HERE}`]);
});

test('stream sign-up: the button and the form ask the level the server has set', async () => {
    const level = (gate, own) => database({ stream_signup_config: { rows: [{ guild_id: G, stream_announcement_channel_id: HERE, level_gate: gate }] }, user_levels: { rows: [{ guild_id: G, user_id: ANN, level: own }] } });
    const submit = () => sends(ANN, 'stream_signup_submit', { kind: 'modal', fields: { platform: 'nowhere', username: 'someone' } });
    level(5, 4);
    assert.deepEqual(await signUpAccess(G, ANN), { channelId: HERE, need: 5, level: 4, ok: false });
    level(0, 0);
    assert.equal((await signUpAccess(G, ANN)).ok, true, 'a server that asks for no level');
    assert.equal(await signUpAccess(OTHER_G, ANN), null);
    level(5, 4);
    assert.match(await sends(ANN, 'stream_signup_submit', { kind: 'modal', fields: { platform: 'twitch', username: 'someone' } }), /no longer meet the level/);
    assert.match(await submit(), /Unsupported platform/);
});

test('self-promotion: a form for the channel of one panel counts only when it was opened there, and asks the level again', async () => {
    database({}, [[/FROM guild_streamer_auto_track/, [{ min_level: 10, role_id: null, announcement_channel_id: HERE }]]]);
    const levels = (level) => ({ levelingManager: { getUserRank: async () => ({ level }) } });
    const submit = (channel, message, client) => sends(ANN, `selfpromo_join_modal:${channel}`, { kind: 'modal', message, client, fields: { links: 'none' } });
    assert.match(await submit(STAFF_ONLY, withButtons(`selfpromo_join:${HERE}`), levels(50)), /panel has changed/);
    assert.match(await submit(HERE, withButtons(`selfpromo_join:${HERE}`), levels(3)), /Level 10/);
    assert.doesNotMatch(await submit(HERE, withButtons(`selfpromo_join:${HERE}`), levels(10)), /Level|changed/);
    assert.match(await sends(ANN, `selfpromo_friend_modal:${STAFF_ONLY}`, { kind: 'modal', message: withButtons(`selfpromo_friend:${HERE}`), client: levels(50) }), /panel has changed/);
    const button = { customId: `selfpromo_join:${HERE}`, guildId: G, user: { id: ANN }, client: levels(10) };
    assert.equal((await panelAccess({ ...button, message: withButtons(button.customId) }, 'selfpromo_join', 'x')).cfg.channelId, HERE);
});

test('join gate: only somebody with its message applies, once; one of two moderators decides', async () => {
    const db = database({ join_gate_applications: { auto: 'id', rows: [] }, join_gate_config: { rows: [{ guild_id: G, review_channel_id: HERE, invite_channel_id: HERE }] } });
    const client = { guilds: { cache: new Map([[G, server()]]) } };
    const apply = (message) => sends(ANN, `jgate_form:${G}`, { kind: 'modal', guild: null, message, client });
    assert.match(await apply(withButtons('something')), /Press the button/);
    assert.equal(db.rows('join_gate_applications').length, 0);
    await Promise.all([apply(withButtons(`jgate_apply:${G}`)), apply(withButtons(`jgate_apply:${G}`))]);
    assert.equal(db.rows('join_gate_applications').length, 1);
    assert.deepEqual(did, [`posted in ${HERE}`]);

    did = [];
    const answers = await Promise.all([sends(MOD, 'jgate_ok:1', { rights: perms(P.ModerateMembers) }), sends(HOST, 'jgate_ok:1', { rights: perms(P.ModerateMembers) })]);
    assert.deepEqual(did, ['invite']);
    assert.equal(answers.filter((a) => /decided by somebody else/.test(a)).length, 1);
});

test('a message is forwarded only from a channel somebody can read to one they can write in, both of this server', async () => {
    const forward = (from, to) => sends(MOD, `forward-msg:dst:${from}:1`, { kind: 'select', values: [to], rights: perms(P.ManageMessages) });
    assert.match(await forward(HERE, STAFF_ONLY), /cannot write in #staff/);
    assert.match(await forward(STAFF_ONLY, HERE), /cannot read/);
    assert.match(await sends(MOD, `forward-msg:dst:${ELSEWHERE}:1`, { kind: 'select', values: [HERE], rights: perms(P.Administrator) }), /cannot read/, 'a channel of another server, for its administrator too');
    assert.deepEqual(did, []);
    await forward(HERE, HERE);
    assert.deepEqual(did, [`forwarded from ${HERE}`]);
});

test('a ticket button pressed twice opens one ticket, and only with a form of this server', async () => {
    const db = database({ tickets: { auto: 'id', rows: [] }, ticket_forms: { rows: [{ form_id: 3, guild_id: OTHER_G }] }, ticket_form_questions: { rows: [{ form_id: 3, question_id: 1, question_order: 1, question_text: 'Secret?' }] } },
        [[/FROM ticket_config/, [{ guild_id: G, ticket_category_id: null }]], [/ticket_number|LAST_INSERT_ID/, [{ n: 1, next_number: 2, id: 1 }]]]);
    const open = () => sends(ANN, 'ticket_create');
    const answers = await Promise.all([open(), open()]);
    assert.deepEqual(did, ['ticket channel']);
    assert.ok(answers.some((a) => /being opened already/.test(a)), answers.join(' / '));
    assert.ok(db);
    assert.match(await sends(BEN, 'ticket_form_submit_3_', { kind: 'modal' }), /no longer exists/);
});

test('cards for staff: one of two people decides, the message is put back or taken away once', async () => {
    const both = (id, rights = perms(P.ManageMessages)) => Promise.all([sends(MOD, id, { rights }), sends(HOST, id, { rights })]);
    const decision = { id: 1, guild_id: G, channel_id: HERE, message_id: '1', user_id: ANN, content: 'x', deleted: 0, decided_by: null, restored_by: null, log_message_id: null, attachments: '[]', signals: '', via: 'x' };
    const list = (key) => ({ unique: [['guild_id', key]], rows: [] });
    let db = database({ commission_spam_decisions: { rows: [{ ...decision, verdict: 'pending' }] } });
    let answers = await both('commrev_del:1');
    assert.deepEqual(did, ['deleted']);
    assert.equal(answers.filter((a) => /ruled on this a moment ago/.test(a)).length, 1);
    assert.equal(db.rows('commission_spam_decisions')[0].verdict, 'confirmed');

    did = [];
    const content = 'I draw logos and emotes for streamers, message me for prices';
    db = database({ commission_spam_decisions: { rows: [{ ...decision, content, deleted: 1, verdict: 'confirmed' }] }, commission_spam_exemptions: list('value') });
    answers = await both('commfp:1');
    assert.deepEqual(did, [`posted in ${HERE}`]);
    assert.equal(answers.filter((a) => /Somebody else restored it/.test(a)).length, 1);
    assert.equal(db.rows('commission_spam_exemptions').length, 1);

    did = [];
    db = database({ link_policy_decisions: { rows: [{ ...decision, domain: 'example.com', deleted: 1, decision: 'removed' }] }, link_policy_domains: list('domain') });
    answers = await both('linkfp:1');
    assert.deepEqual(did, [`posted in ${HERE}`]);
    assert.equal(answers.filter((a) => /ruled on this a moment ago/.test(a)).length, 1);
    assert.deepEqual([db.rows('link_policy_decisions')[0].decision, db.rows('link_policy_domains')[0].kind], ['false_positive', 'allow']);

    // The database gives up between the ruling and the list: the card is still open, and the next press does all of it.
    did = [];
    db = database({ link_policy_decisions: { rows: [{ ...decision, domain: 'example.com', deleted: 1, decision: 'removed' }] }, link_policy_domains: list('domain') });
    let down = true;
    pool.getConnection = async () => {
        const c = await db.getConnection();
        return { ...c, execute: async (sql, p) => { if (down && /INTO link_policy_domains/.test(sql)) throw new Error('Lost connection'); return c.execute(sql, p); } };
    };
    const press = () => sends(MOD, 'linkfp:1', { rights: perms(P.ManageMessages) });
    await press().catch(() => {});
    assert.deepEqual([db.rows('link_policy_decisions')[0].decision, did], ['removed', []]);
    down = false;
    await press();
    assert.deepEqual([db.rows('link_policy_decisions')[0].decision, db.rows('link_policy_domains').length, did], ['false_positive', 1, [`posted in ${HERE}`]]);
});

test('a private grow journal is answered privately; a public one in the channel', async () => {
    const view = async (is_public) => {
        database({}, [[/FROM grow_journals/, [{ id: 1, user_id: ANN, is_public, title: 'x', strain_name: 'x', start_date: '2026-01-01', current_stage: 'seedling' }]], [/COUNT\(\*\) AS total/, [{ total: 0 }]]]);
        let how;
        await showJournal({ options: { getInteger: () => 1 }, user: { id: ANN }, guildId: G, channel: null, deferReply: async (o) => { how = o; }, editReply: async () => {} });
        return !!how?.ephemeral;
    };
    assert.deepEqual([await view(0), await view(1)], [true, false]);
});

test('card games: Manage Server counts in the server the game is in', async () => {
    const game = { id: 'g', guildId: G, hostUserId: HOST, startGame: async () => { did.push('start'); return { ok: true }; }, endGame: () => { did.push('end'); return {}; } };
    const ask = (action, guildId, userId = MOD) => runCahAction(action, { gameId: 'g', userId, isAdmin: true, guildId }, { deps: { getGame: () => game } });
    assert.equal((await ask('start', OTHER_G)).reason, 'not_host');
    assert.equal((await ask('end', undefined)).reason, 'not_host');
    assert.equal((await ask('start', G)).ok, true);
    assert.equal((await runCahAction('end', { gameId: 'g', userId: HOST }, { deps: { getGame: () => game } })).ok, true);
    assert.deepEqual(did, ['start', 'end']);
});

test('a trade between members: neither side can call off one that is with staff, or one that is done', async () => {
    const { handleCancel } = await import('../commands/community/engage-trade-handler.js');
    const cancel = async (status) => {
        const db = database({ trade_escrow: { rows: [{ id: 1, guild_id: G, seller_id: ANN, buyer_id: BEN, status }] } });
        let said;
        await handleCancel({ guild: { id: G }, guildId: G, user: { id: ANN }, options: { getInteger: () => 1 }, reply: async (m) => { said = m.content; } });
        return [db.rows('trade_escrow')[0].status, said];
    };
    assert.match((await cancel('disputed')).join(' '), /^disputed .*Staff decide/);
    assert.match((await cancel('completed')).join(' '), /^completed .*cannot be cancelled/);
    assert.equal((await cancel('pending'))[0], 'cancelled');
});

test('one at a time: the second hears about it, and the next one after that goes through', async () => {
    let n = 0;
    const work = () => onlyOnce('key', async () => { await null; return ++n; }, () => 'busy');
    assert.deepEqual(await Promise.all([work(), work(), onlyOnce('other', async () => 'free')]), [1, 'busy', 'free']);
    assert.equal(await work(), 2);
    await assert.rejects(onlyOnce('key', async () => { throw new Error('x'); }));
    assert.equal(await work(), 3, 'free again after an error');
});
