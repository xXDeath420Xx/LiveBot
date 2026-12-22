import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hasPickedRoles, reminderDaysOf, runRoleReminders, scheduleRoleReminder, DEFAULT_ROLE_REMINDER } from '../core/role-reminder.js';

/*
 * "Pick your roles" reminder (core/role-reminder.js, migration 551): who counts as having picked roles, the days a server
 * can choose, scheduling on join, and the reminder pass with a fake database and bot (claimed before sending, sent once,
 * skipped when they left, have roles, have not accepted the rules or have DMs closed).
 */
const GUILD = '100000000000000551';
const role = (id, extra = {}) => ({ id, ...extra });
function member({ id = '200000000000000551', roles = [], pending = false, dmsClosed = false } = {}) {
    const sent = [];
    const m = {
        id, pending, sent, displayName: 'Bramble', user: { id, username: 'bramble', globalName: 'Bramble', tag: 'bramble', bot: false },
        guild: { id: GUILD, name: 'Maple Hollow' },
        roles: { cache: new Map([[GUILD, role(GUILD)], ...roles.map((r) => [r.id, r])]) },
        send: async (msg) => { if (dmsClosed) { const e = new Error('closed'); e.code = 50007; throw e; } sent.push(msg.content); },
        toString() { return `<@${id}>`; },
    };
    return m;
}

test('only roles a member picked count: not @everyone, managed roles or autoroles', () => {
    assert.equal(hasPickedRoles(member()), false);
    assert.equal(hasPickedRoles(member({ roles: [role('300', { managed: true })] })), false);
    assert.equal(hasPickedRoles(member({ roles: [role('400')] }), new Set(['400'])), false, 'the Member autorole');
    assert.equal(hasPickedRoles(member({ roles: [role('400'), role('500')] }), new Set(['400'])), true);
});

test('days: the dashboard choices only, anything else is off', () => {
    assert.deepEqual([0, 1, 3, 7, 14, 4, -1, 'x', null].map(reminderDaysOf), [0, 1, 3, 7, 14, 0, 0, 0, 0]);
});

function fakeDb(rows) {
    const table = new Map(rows.map((r) => [`${r.guild_id}:${r.user_id}`, { status: 'pending', ...r }]));
    const log = [];
    return {
        table, log,
        query: async () => [[...table.values()].filter((r) => r.status === 'pending')],
        execute: async (sql, p) => {
            log.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
            if (/^INSERT INTO welcome_role_reminders/.test(sql.trim())) { table.set(`${p[0]}:${p[1]}`, { guild_id: p[0], user_id: p[1], days: p[2], status: 'pending' }); return [{ affectedRows: 1 }]; }
            if (/SET status = 'sending'/.test(sql)) {
                const r = table.get(`${p[0]}:${p[1]}`);
                if (!r || r.status !== 'pending') return [{ affectedRows: 0 }];
                r.status = 'sending'; return [{ affectedRows: 1 }];
            }
            if (/SET status = \?, outcome = \?/.test(sql)) { const r = table.get(`${p[2]}:${p[3]}`); r.status = p[0]; r.outcome = p[1]; return [{ affectedRows: 1 }]; }
            return [{ affectedRows: 0 }];
        },
    };
}

test('scheduling: only when the server turned it on, never for bots', async () => {
    const db = fakeDb([]);
    assert.equal(await scheduleRoleReminder(member(), { role_reminder_days: 0 }, { db }), false);
    const bot = member(); bot.user.bot = true;
    assert.equal(await scheduleRoleReminder(bot, { role_reminder_days: 3 }, { db }), false);
    assert.equal(await scheduleRoleReminder(member(), { role_reminder_days: 3 }, { db }), true);
    assert.equal(db.table.get(`${GUILD}:200000000000000551`).days, 3);
});

test('the pass: DMs the one still without roles, once, and records why the others were skipped', async () => {
    const members = {
        '201': member({ id: '201' }),
        '202': member({ id: '202', roles: [role('500')] }),
        '203': member({ id: '203', pending: true }),
        '205': member({ id: '205', dmsClosed: true }),
        '206': member({ id: '206', roles: [role('400')] }),
    };
    const rows = ['201', '202', '203', '204', '205', '206'].map((u) => ({ guild_id: GUILD, user_id: u, role_reminder_days: 3, role_reminder_message: null }));
    const db = fakeDb(rows);
    const guild = { id: GUILD, name: 'Maple Hollow', members: { fetch: async (id) => { if (!members[id]) throw new Error('Unknown Member'); return members[id]; } } };
    const botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[GUILD, guild]]) } }) };
    const autoroles = async () => ({ roles: ['400'], legacyRoleId: null });
    const quiet = { info() {}, warn() {}, error() {} };
    const r = await runRoleReminders({ db, botManager, autoroles, log: quiet });
    assert.deepEqual(r, { sent: 2, skipped: 4 });
    assert.equal(members['201'].sent.length, 1);
    assert.match(members['201'].sent[0], /Bramble/);
    assert.equal(members['206'].sent.length, 1, 'only the autorole: still reminded');
    const outcome = (u) => db.table.get(`${GUILD}:${u}`).outcome;
    assert.deepEqual(['202', '203', '204', '205'].map(outcome), ['has_roles', 'rules_not_accepted', 'left', 'dms_closed']);
    const again = await runRoleReminders({ db, botManager, autoroles, log: quiet });
    assert.deepEqual(again, { sent: 0, skipped: 0 });
    assert.equal(members['201'].sent.length, 1, 'never twice');
    assert.ok(DEFAULT_ROLE_REMINDER.includes('{server}'));
});

test('wiring: scheduled on join, saved from the Welcome page, started with the bot, classified for privacy', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(read('core/greeting-manager.js'), /await scheduleRoleReminder\(member, config\);/);
    assert.match(read('dashboard/server.js'), /\['role_reminder_days', \[0, 1, 2, 3, 5, 7, 14\]\.includes/);
    assert.match(read('dashboard/views/partials/manage/welcome.ejs'), /name="role_reminder_days"/);
    assert.match(read('index.js'), /startRoleReminderScheduler\(\);/);
    assert.match(read('core/privacy-map.js'), /welcome_role_reminders: D\(\['user_id'\]/);
});
