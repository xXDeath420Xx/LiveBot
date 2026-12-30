// Second reading of new-press: who is turned away although they should pass, and decisions that are written down before the work is done.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { AuditLogEvent, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';

const TEAM = '300000000000000099';
process.env.SUPER_ADMIN_IDS = TEAM;
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { miniSql } = await import('./fixtures/mini-mysql.js');
const { evaluate } = await import('../core/command-restrictions.js');
const { stepRefusal } = await import('../core/command-access.js');
const { default: admin } = await import('../commands/admin/admin.js');
const { refuseAnnouncementPing } = await import('../core/announcement-manager.js');
const { actorIn, refusePing } = await import('../core/staff-rights.js');
const { handleLinkReview } = await import('../interactions/buttons/link_review.js');
const { handleJoinGateDecision } = await import('../interactions/buttons/join_gate.js');
const { handleCommissionReview } = await import('../interactions/buttons/commission_review.js');
const { handleCommissionFalsePositive } = await import('../interactions/buttons/commission_false_positive.js');
const { createReport, handleReviewButton } = await import('../core/dm-spam-reports.js');
const { staffRolesHeldBack } = await import('../core/back-after-removal.js').catch(() => ({}));
const { handleColorRoleSet } = await import('../commands/tools/tools-color-handler.js');
const { updateChallengeProgress } = await import('../core/daily-challenges-manager.js');
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const G = '100000000000000001';
const [ANN, BEN, OWNER, BAD] = ['300000000000000011', '300000000000000012', '300000000000000001', '300000000000000050'];
const MOD_ROLE = '500000000000000001', GAMES = '500000000000000002', CHANNEL = '400000000000000001';
const perms = (...flags) => new PermissionsBitField(flags);

let refuse = null;
function tables(spec, answers = []) {
    const db = miniSql(spec);
    for (const [re, rows] of answers) db.on(re, typeof rows === 'function' ? rows : () => rows);
    const known = new RegExp(`\\b(${Object.keys(spec).join('|') || 'nothing'})\\b`);
    const wrap = (run) => async (sql, params) => {
        const q = String(sql).replace(/\s+/g, ' ');
        if (refuse?.test(q)) { refuse = null; throw Object.assign(new Error('Lost connection to server during query'), { code: 'ER_SERVER_LOST' }); }
        return known.test(q) || answers.some(([re]) => re.test(q)) ? run(sql, params) : [/^\s*select/i.test(q) ? [] : { affectedRows: 1, insertId: 1 }];
    };
    pool.execute = pool.query = wrap(db.execute);
    pool.getConnection = async () => { const c = await db.getConnection(); return { ...c, execute: wrap(c.execute), query: wrap(c.query) }; };
    refuse = null;
    return db;
}

// ── rights ──────────────────────────────────────────────────────────────────

test('D a moderator whom the server let use a command can also send the form it opens', async () => {
    // As the guide says it: the role is picked on the Commands page, and the command is opened for it in Discord under Integrations.
    const rule = { command_name: 'admin', allowed: 1, allowed_roles: JSON.stringify([MOD_ROLE]), denied_roles: null, admin_only: 0, channel_id: null, allowed_channels: null, denied_channels: null, cooldown_seconds: 0, denial_message: null };
    tables({}, [[/FROM guild_command_restrictions/, (params) => (params[1] === 'admin' ? [rule] : [])]]);
    const member = { id: ANN, permissions: perms(P.ManageMessages), roles: { cache: new Collection([[MOD_ROLE, {}]]) } };
    assert.deepEqual(evaluate(rule, { member, channelId: CHANNEL, userId: ANN, guildId: G, commandKey: 'admin:embed' }), { ok: true }, 'the command itself lets them in');
    const form = { guild: { id: G }, guildId: G, channelId: CHANNEL, user: { id: ANN }, member, client: { commands: new Map([['admin', admin]]) } };
    assert.equal(await stepRefusal(form, 'admin', 'embed', 'create'), null);
    // A rule that names no role (only a wait, say) opens nothing, and a member without the picked role stays out.
    member.roles.cache.clear();
    assert.match(await stepRefusal(form, 'admin', 'embed', 'create'), /permission/);
    rule.allowed_roles = null; rule.cooldown_seconds = 5;
    assert.match(await stepRefusal(form, 'admin', 'embed', 'create'), /permission/);
});

test('K our team is limited only by the bot, for the ping of an announcement too', async () => {
    const role = { id: GAMES, name: 'Games', mentionable: false };
    const guild = { id: G, ownerId: OWNER, roles: { cache: new Map([[GAMES, role]]) }, members: { me: { permissions: perms(P.MentionEveryone) }, fetch: async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); } } };
    assert.equal(refusePing(await actorIn(guild, TEAM), role), null, 'every other ping');
    assert.equal(await refuseAnnouncementPing({ guild, permissionsFor: () => perms() }, GAMES, TEAM), null);
});

// ── decisions that are written down first ───────────────────────────────────
const late = () => Object.assign(new Error('Unknown interaction'), { code: 10062 });
function server() {
    const did = [];
    const text = { id: CHANNEL, isTextBased: () => true, permissionsFor: () => perms(P.CreateInstantInvite, P.SendMessages), send: async () => { did.push('put back'); return {}; }, messages: { delete: async () => { did.push('deleted'); }, fetch: async () => null } };
    return { did, id: G, name: 'Test', ownerId: OWNER, channels: { cache: new Collection([[CHANNEL, text]]), fetch: async () => text }, invites: { create: async () => ({ code: 'abc' }) }, members: { me: { id: '9' }, fetch: async () => null } };
}
/** A moderator presses a button of a card. `card` keeps what the card shows. */
async function press(by, customId, { guild, card, slow = false, client = {} }) {
    const said = [], say = async (m) => said.push(m.content ?? m);
    const rights = perms(P.ModerateMembers, P.ManageMessages);
    const interaction = {
        customId, guild, guildId: G, channelId: CHANNEL, channel: { id: CHANNEL, messages: { fetch: async () => null } }, user: { id: by, tag: by === ANN ? 'ann' : 'ben' }, memberPermissions: rights, member: { id: by, permissions: rights },
        client: { user: { id: '9' }, users: { fetch: async () => null }, ...client },
        message: { url: 'https://example.com', embeds: [{ title: 'Review' }], edit: async (m) => { card.push(m.embeds[0].data.title); } },
        reply: say, editReply: async (m) => { if (m.embeds) card.push(m.embeds[0].data.title); else await say(m); },
        deferReply: async () => { if (slow) throw late(); }, deferUpdate: async () => { if (slow) throw late(); },
    };
    const run = customId.startsWith('link') ? handleLinkReview : customId.startsWith('jgate') ? handleJoinGateDecision : customId.startsWith('commfp') ? handleCommissionFalsePositive : handleCommissionReview;
    await run(interaction).catch((e) => said.push(`(${e.message})`));
    return said.join(' | ');
}
const link = () => tables({
    link_policy_decisions: { rows: [{ id: 3, guild_id: G, domain: 'example.com', decision: 'pending', decided_by: null, decided_at: null, deleted: 0, channel_id: CHANNEL, message_id: '7', user_id: '8', content: 'x', attachments: null }] },
    link_policy_domains: { unique: [['guild_id', 'domain']], rows: [] },
});

test('H1 link review: the card says what was decided, not what somebody pressed after that', async () => {
    const db = link(), guild = server(), card = [];
    await press(ANN, 'linkok:3', { guild, card });
    const said = await press(BEN, 'linkdeny:3', { guild, card });
    assert.deepEqual([db.rows('link_policy_decisions')[0].decision, db.rows('link_policy_domains')[0].kind], ['approved', 'allow']);
    assert.match(card.at(-1), /allowed/, `Ben read "${said}"`);
});

test('H2 link review: the database refuses the list of domains: pressed again, it works', async () => {
    const db = link(), guild = server(), card = [];
    refuse = /INTO link_policy_domains/;
    await press(ANN, 'linkok:3', { guild, card });
    const said = await press(ANN, 'linkok:3', { guild, card });
    assert.equal(db.rows('link_policy_domains').length, 1, said);
});

const gate = () => tables({ join_gate_applications: { rows: [{ id: 4, guild_id: G, user_id: BAD, username: 'new', status: 'pending', decided_by: null, invite_code: null, who_they_are: 'x', how_found: 'x', why_join: 'x', account_created_at: null }] } });
const applicant = (heard) => ({ users: { fetch: async () => ({ id: BAD, tag: 'new', username: 'new', displayAvatarURL: () => null, send: async (m) => { heard.push(m.embeds[0].data.title); } }) } });

test('L1 join gate: the database refuses the invite code: the applicant hears the answer all the same', async () => {
    gate();
    const guild = server(), heard = [], card = [];
    refuse = /SET invite_code/;
    await press(ANN, 'jgate_ok:4', { guild, card, client: applicant(heard) });
    const said = await press(ANN, 'jgate_ok:4', { guild, card, client: applicant(heard) });
    assert.equal(heard.length, 1, said);
});

test('L2 join gate: Discord does not take the answer to the press: pressed again, the applicant hears it', async () => {
    gate();
    const guild = server(), heard = [], card = [];
    await press(ANN, 'jgate_ok:4', { guild, card, slow: true, client: applicant(heard) });
    const said = await press(BEN, 'jgate_ok:4', { guild, card, client: applicant(heard) });
    assert.equal(heard.length, 1, said);
});

test('M advert review: Discord does not take the answer to the press: pressed again, the advert goes', async () => {
    tables({ commission_spam_decisions: { rows: [{ id: 6, guild_id: G, verdict: 'pending', decided_by: null, decided_at: null, channel_id: CHANNEL, message_id: '7' }] } });
    const guild = server(), card = [];
    await press(ANN, 'commrev_del:6', { guild, card, slow: true });
    const said = await press(BEN, 'commrev_del:6', { guild, card });
    assert.deepEqual(guild.did, ['deleted'], said);
});

test('S taken back: Discord refuses to put the message back: pressed again once the bot may post there, it is back', async () => {
    const row = { guild_id: G, channel_id: CHANNEL, message_id: '7', user_id: '8', content: 'I sell my old bike', attachments: null, deleted: 1, decided_by: null, decided_at: null, restored_by: null, restored_at: null, log_message_id: null, log_channel_id_resolved: null, via: 'x', matched: 'x', rule: null, signals: '' };
    for (const [button, table, state] of [['commfp:6', 'commission_spam_decisions', { verdict: 'confirmed' }], ['linkok:6', 'link_policy_decisions', { decision: 'removed', domain: 'example.com' }]]) {
        tables({ [table]: { rows: [{ id: 6, ...row, ...state }] } });
        const guild = server(), card = [], channel = guild.channels.cache.get(CHANNEL), send = channel.send;
        channel.send = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
        const first = await press(ANN, button, { guild, card });
        channel.send = send;
        const second = await press(ANN, button, { guild, card });
        assert.deepEqual(guild.did, ['put back'], `first "${first.slice(0, 60)}", then "${second.slice(0, 60)}"`);
    }
});

// ── the three newest commits ────────────────────────────────────────────────
const [HERE, THERE] = ['100000000000000031', '100000000000000032'];   // settings are cached per server
function reports() {
    const sent = [], rows = [];
    tables({}, [
        [/FROM join_gate_config/, ([guild_id]) => [{ guild_id, dm_report_enabled: 1, dm_report_channel_id: CHANNEL }]],
        [/^\s*SELECT id, verdict, created_at FROM dm_spam_reports WHERE reported_user_id/, ([reported, reporter, hash, guild]) => rows.filter((r) => r.reported === reported && r.reporter === reporter && r.hash === hash && r.guild === guild)],
        [/^\s*SELECT id FROM dm_spam_reports WHERE id = \? AND guild_id/, ([id, guild]) => rows.filter((r) => r.id === id && r.guild === guild)],
        // uniq_dedupe (reported_user_id, reporter_user_id, content_hash) in the live table: the server is not part of it
        [/INSERT INTO dm_spam_reports/, ([reported, reporter, guild, hash]) => {
            const same = rows.find((r) => r.reported === reported && r.reporter === reporter && r.hash === hash);
            if (!same) rows.push({ id: rows.length + 1, reported, reporter, guild, hash, verdict: 'pending' });
            return { affectedRows: 1, insertId: same?.id ?? rows.length };
        }],
    ]);
    const channel = { id: CHANNEL, send: async (m) => { sent.push(m); } };
    const client = { guilds: { cache: new Map([HERE, THERE].map((id) => [id, { channels: { cache: new Map([[CHANNEL, channel]]) } }])) } };
    const report = async (guildId) => { const r = await createReport({ reporter: { id: ANN }, reported: { id: BAD }, guildId, content: 'hi, I draw commissions', client }); await new Promise((d) => setTimeout(d, 20)); return r; };
    return { sent, rows, report };
}

test('N the same scam message again weeks later: staff hear of it', async () => {
    const r = reports();
    await r.report(HERE);
    r.rows[0].verdict = 'rejected'; r.rows[0].created_at = new Date(Date.now() - 21 * 86_400_000);
    const answer = await r.report(HERE);
    assert.equal(answer.ok, true, 'the member reads that staff will look at it');
    assert.equal(r.sent.length, 2);
});

test('O the same scam message reported in a second server: its staff can decide on their card', async () => {
    const r = reports();
    await r.report(HERE);
    await r.report(THERE);
    const id = r.sent[1].components[0].toJSON().components[0].custom_id, said = [], guild = { id: THERE, ownerId: OWNER };
    await handleReviewButton({ customId: id, guildId: THERE, guild, user: { id: BEN }, message: { components: [], edit: async () => {} }, member: { id: BEN, guild, permissions: perms(P.BanMembers), roles: { cache: new Map() } }, reply: async (m) => { said.push(m.content); } });
    assert.match(said[0], /confirmed/i);
});

test('P a moderator kicked before the audit log begins does not get the staff role back', async () => {
    // Discord keeps the audit log for 45 days; sticky roles remember for up to 365, a restored backup for up to 90.
    const DAY = 86_400_000, entries = [40, 20, 1].map((d, i) => ({ id: String(i), targetId: '1', executorId: OWNER, createdTimestamp: Date.now() - d * DAY })).reverse();
    const guild = { id: G, ownerId: OWNER, members: { fetch: async () => null }, fetchAuditLogs: async ({ type }) => ({ entries: new Collection(type === AuditLogEvent.MemberKick ? entries.map((e) => [e.id, e]) : []) }) };
    const { held } = await staffRolesHeldBack(guild, ANN, [{ id: MOD_ROLE, permissions: perms(P.KickMembers) }], Date.now() - 60 * DAY);
    assert.deepEqual(held, [MOD_ROLE], 'nobody can know any more whether they were kicked');
});

test('Q colour roles: a role that Discord is slow to make does not stop those who pick one that is there', async (t) => {
    tables({}, [[/FROM guild_feature_config/, [{ config: '{}' }]]]);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const cache = new Collection([['r1', { id: 'r1', name: 'Color: #FF0000', permissions: perms() }]]);
    const guild = { id: '100000000000000077', roles: { cache, create: () => new Promise(() => {}) } };   // Discord lets a bot make 250 roles in 48 hours; then discord.js waits
    const pick = (id, hex) => {
        const mine = new Collection(), said = [];
        const done = handleColorRoleSet({ guild, guildId: guild.id, user: { id }, member: { id, roles: { cache: mine, add: async (r) => mine.set(r.id, r), remove: async () => {} } }, options: { getString: () => hex }, deferReply: async () => {}, reply: async (m) => said.push(m.content), editReply: async (m) => said.push(m.content) })
            .catch((e) => { said.push(`(${e.message})`); });
        return { mine, said, done };
    };
    void pick('1', '#123456');
    for (let i = 0; i < 10; i++) await new Promise((r) => { setImmediate(r); });
    const ben = pick('2', '#FF0000');
    for (let i = 0; i < 30; i++) { await new Promise((r) => { setImmediate(r); }); t.mock.timers.tick(500); }
    assert.deepEqual([...ben.mine.keys()], ['r1'], ben.said.join());
});

test('R daily challenges: two things done in the same moment both count, and what is finished stays finished', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const db = tables({
        user_daily_challenges: { auto: 'id', rows: [{ id: 1, guild_id: G, user_id: ANN, challenge_id: 2, assigned_date: day, progress: 990, completed: 0, completed_at: null, claimed: 0 }] },
        daily_challenges: { rows: [{ id: 2, challenge_type: 'economy', requirement_count: 1000 }] },
    }, [[/SELECT DISTINCT dc.challenge_type/, [{ challenge_type: 'economy' }]], [/'streak'/, { affectedRows: 0 }]]);
    await Promise.all([updateChallengeProgress(G, ANN, 'economy', 20), updateChallengeProgress(G, ANN, 'economy', 5)]);
    const [row] = db.rows('user_daily_challenges');
    assert.deepEqual([row.progress, row.completed], [1000, 1]);
});

// ── a confirmed report ──
const ONE = '100000000000000001', TWO = '100000000000000002', STAFF = '300000000000000013';

/** The table with its unique key, and who came on the shared list. */
function sharedList() {
    const rows = [], listed = [];
    pool.execute = pool.query = async (sql, p = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (/^SELECT id.* FROM dm_spam_reports WHERE reported_user_id = \? AND reporter_user_id/.test(q)) return [rows.filter((r) => r.reported_user_id === p[0] && r.reporter_user_id === p[1] && r.hash === p[2] && r.guild_id === p[3])];
        if (/^INSERT INTO dm_spam_reports/.test(q)) {
            const same = rows.find((r) => r.reported_user_id === p[0] && r.reporter_user_id === p[1] && r.hash === p[3]);
            if (!same) rows.push({ id: rows.length + 1, reported_user_id: p[0], reporter_user_id: p[1], guild_id: p[2], hash: p[3], verdict: 'pending', created_at: new Date() });
            else if (/ON DUPLICATE KEY UPDATE.*verdict = 'pending'/.test(q)) Object.assign(same, { verdict: 'pending', created_at: new Date() });
            return [{ affectedRows: 1, insertId: same?.id ?? rows.length }];
        }
        if (/^UPDATE dm_spam_reports SET verdict/.test(q)) { rows.find((r) => r.id === p[2]).verdict = p[0]; return [{ affectedRows: 1 }]; }
        if (/^SELECT reported_user_id FROM dm_spam_reports/.test(q)) return [rows.filter((r) => r.id === p[0])];
        if (/network_report_threshold/.test(q)) return [[{ network_report_threshold: 2, network_report_window_hours: 72 }]];
        if (/verdict = 'confirmed'/.test(q)) return [rows.filter((r) => r.verdict === 'confirmed')];
        if (/^INSERT INTO blacklisted_users/.test(q)) { listed.push(p[0]); return [{ affectedRows: 1 }]; }
        return [/^SELECT/i.test(q) ? [] : { affectedRows: 1, insertId: 1 }];
    };
    return { rows, listed, send: (by, guildId) => createReport({ reporter: { id: by }, reported: { id: BAD }, guildId, content: 'hi, I draw commissions', client: null }) };
}

test('N2 a confirmed report still counts for the shared list when the member reports the same message again', async () => {
    const r = sharedList();
    const first = await r.send(ANN, ONE);
    await (await import('../core/dm-spam-reports.js')).setVerdict(first.reportId, 'confirmed', STAFF);
    r.rows[0].created_at = new Date(Date.now() - 60 * 60_000);
    await r.send(ANN, ONE);                                   // the scammer wrote again an hour later
    const second = await r.send(BEN, TWO);
    await (await import('../core/dm-spam-reports.js')).setVerdict(second.reportId, 'confirmed', STAFF);    // the second server confirms: two servers, two members
    assert.deepEqual(r.listed, [BAD]);
});
