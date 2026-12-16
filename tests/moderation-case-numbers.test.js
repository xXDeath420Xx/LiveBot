import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Per-server case numbers and the public action line (TMC takeover, Task 4; migration 518). DB-free: the counter SQL
 * runs against a fake connection, the line against a fake channel. The real-database side (backfill order, concurrent
 * actions) is tests/moderation-case-numbers-db.test.js.
 *   - case numbers come from the server's counter row, bumped with LAST_INSERT_ID(last_case + n) in the INSERT's
 *     transaction; a missing counter starts after the highest number already recorded
 *   - every INSERT INTO infractions in the bot goes through core/infraction-cases.js
 *   - the mod-log title is "Case 12 | Ban | name"
 *   - the public line is "**name** was banned. Reason", only when the Moderation page switched it on, never for a
 *     chat command whose answer is already public, never pinging anyone
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'case-'));
process.env.LOG_DIR ||= tmp;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const { reserveCaseNumbers, insertInfraction, caseTitle, caseRef, CASE_TYPE_LABEL, isCaseNumberClash, runCaseNumberBackfill } = await import('../core/infraction-cases.js');
const mm = await import('../core/moderation-manager.js');
const { publicActionLine, plainReason, postPublicAction, answersInPublic, normaliseModerationSettings, INFRACTION_TYPES, PUBLIC_ACTION_VERB } = mm;
const { MessageContextAdapter } = await import('../core/message-context-adapter.js');
const configCache = (await import('../utils/configCache.js')).default;
const migration = await import('../migrations/518_moderation_case_numbers.js');
// Removed at exit, not in test.after: the logger's file transport can still write here after the last test.
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

/** A fake single connection holding counters and infractions in memory, speaking just the SQL the module sends. */
function fakeConn({ counters = {}, maxCase = {}, failInsert = false, noAdvance = false } = {}) {
    const log = [];
    let lastInsertId = 999;   // whatever the pooled connection did before: must never be returned
    const conn = {
        log, counters, inserted: [],
        async execute(sql, params) {
            log.push(sql.replace(/\s+/g, ' ').trim());
            if (/^SELECT last_case FROM moderation_case_counters/.test(sql)) {
                return [counters[params[0]] === undefined ? [] : [{ last_case: counters[params[0]] }]];
            }
            if (/MAX\(case_number\)/.test(sql)) return [[{ n: maxCase[params[0]] ?? 0 }]];
            if (/^INSERT IGNORE INTO moderation_case_counters/.test(sql)) {
                if (counters[params[0]] === undefined) counters[params[0]] = params[1];
                return [{ affectedRows: 1 }];
            }
            if (/^UPDATE moderation_case_counters SET last_case = LAST_INSERT_ID\(last_case \+ \?\)/.test(sql)) {
                const [n, g] = params;
                if (noAdvance || counters[g] === undefined) return [{ affectedRows: 0 }];
                counters[g] += n; lastInsertId = counters[g];
                return [{ affectedRows: 1 }];
            }
            if (/^\s*INSERT INTO infractions/.test(sql)) {
                if (failInsert) throw Object.assign(new Error('Data truncated'), { code: 'WARN_DATA_TRUNCATED' });
                conn.inserted.push(params);
                return [{ insertId: 5000 + conn.inserted.length }];
            }
            throw new Error(`unexpected SQL: ${sql}`);
        },
        async query(sql) {
            log.push(sql.trim());
            if (sql.trim() === 'SELECT LAST_INSERT_ID() AS last') return [[{ last: lastInsertId }]];
            throw new Error(`unexpected SQL: ${sql}`);
        },
        began: 0, committed: 0, rolledBack: 0, released: 0,
        async beginTransaction() { conn.began++; },
        async commit() { conn.committed++; },
        async rollback() { conn.rolledBack++; },
        release() { conn.released++; },
    };
    return conn;
}

// ── counter ──────────────────────────────────────────────────────────────────────────────────────

test('a new server starts at 1, then counts up; each server has its own numbers', async () => {
    const conn = fakeConn();
    assert.equal(await reserveCaseNumbers(conn, '111111111111111111'), 1);
    assert.equal(await reserveCaseNumbers(conn, '111111111111111111'), 2);
    assert.equal(await reserveCaseNumbers(conn, '222222222222222222'), 1);
    assert.equal(await reserveCaseNumbers(conn, '111111111111111111'), 3);
    assert.ok(conn.log.some((s) => s.includes('SET last_case = LAST_INSERT_ID(last_case + ?)')), 'atomic bump');
});

test('a server with numbered records but no counter continues after the highest number', async () => {
    const conn = fakeConn({ maxCase: { '111111111111111111': 97 } });
    assert.equal(await reserveCaseNumbers(conn, '111111111111111111'), 98);
    assert.equal(conn.counters['111111111111111111'], 98);
});

test('a block of numbers comes back as its first number', async () => {
    const conn = fakeConn({ counters: { g: 10 } });
    assert.equal(await reserveCaseNumbers(conn, 'g', 5), 11);
    assert.equal(conn.counters.g, 15);
    await assert.rejects(reserveCaseNumbers(conn, 'g', 0), /whole number above 0/);
});

test('a counter that did not move is an error, never the connection\'s old LAST_INSERT_ID', async () => {
    const conn = fakeConn({ counters: { g: 4 }, noAdvance: true });
    await assert.rejects(reserveCaseNumbers(conn, 'g'), /could not be advanced/);
});

test('insertInfraction numbers and saves in one transaction, and gives the connection back', async () => {
    const conn = fakeConn({ counters: { '111111111111111111': 41 } });
    const db = { async getConnection() { return conn; } };
    const out = await insertInfraction({
        guildId: '111111111111111111', userId: '2', moderatorId: '3', type: 'Ban', reason: 'spam', durationMinutes: null, expiresAt: null,
    }, db);
    assert.deepEqual(out, { id: 5001, caseNumber: 42 });
    assert.deepEqual(conn.inserted[0], ['111111111111111111', '2', '3', 'Ban', 'spam', null, null, 42]);
    assert.deepEqual([conn.began, conn.committed, conn.rolledBack, conn.released], [1, 1, 0, 1]);
});

test('the counter is bumped first, before anything reads it (MariaDB snapshot isolation)', async () => {
    const conn = fakeConn({ counters: { g: 1 } });
    await insertInfraction({ guildId: 'g', userId: '2', moderatorId: '3', type: 'Warn' }, { async getConnection() { return conn; } });
    assert.match(conn.log[0], /^UPDATE moderation_case_counters/);
    assert.ok(!conn.log.some((s) => /^SELECT last_case/.test(s)));
});

test('a server\'s first record: the counter is made outside the transaction, then the record is saved', async () => {
    const conn = fakeConn({ maxCase: { g: 12 } });
    const out = await insertInfraction({ guildId: 'g', userId: '2', moderatorId: '3', type: 'Kick' }, { async getConnection() { return conn; } });
    assert.equal(out.caseNumber, 13);
    assert.deepEqual([conn.began, conn.rolledBack, conn.committed, conn.released], [2, 1, 1, 1]);
});

test('a snapshot conflict or deadlock runs the transaction again', async () => {
    const conn = fakeConn({ counters: { g: 3 } });
    const execute = conn.execute;
    let failed = 0;
    conn.execute = async (sql, params) => {
        if (/^\s*INSERT INTO infractions/.test(sql) && !failed++) {
            throw Object.assign(new Error('Record has changed since last read'), { errno: 1020 });
        }
        return execute(sql, params);
    };
    const out = await insertInfraction({ guildId: 'g', userId: '2', moderatorId: '3', type: 'Ban' }, { async getConnection() { return conn; } });
    assert.equal(out.caseNumber, 5, 'the first attempt\'s number went back with its rollback in MariaDB; the fake only counts up');
    assert.deepEqual([conn.began, conn.rolledBack, conn.committed], [2, 1, 1]);
});

test('a number already on a record: the counter is moved past the highest and the record saved with the next', async () => {
    const conn = fakeConn({ counters: { g: 2 }, maxCase: { g: 9 } });
    const execute = conn.execute;
    let clashed = 0;
    conn.execute = async (sql, params) => {
        if (/^UPDATE moderation_case_counters SET last_case = GREATEST\(last_case, \?\)/.test(sql)) {
            conn.counters[params[1]] = Math.max(conn.counters[params[1]], params[0]);
            conn.log.push('resync');
            return [{ affectedRows: 1 }];
        }
        if (/^\s*INSERT INTO infractions/.test(sql) && params[7] <= 9) {
            clashed++;
            throw Object.assign(new Error(`Duplicate entry 'g-${params[7]}' for key 'uniq_infractions_guild_case'`), { errno: 1062 });
        }
        return execute(sql, params);
    };
    const out = await insertInfraction({ guildId: 'g', userId: '2', moderatorId: '3', type: 'Warn' }, { async getConnection() { return conn; } });
    assert.equal(clashed, 1);
    assert.ok(conn.log.includes('resync'));
    assert.equal(out.caseNumber, 10);
    assert.equal(isCaseNumberClash(Object.assign(new Error("Duplicate entry '5' for key 'PRIMARY'"), { errno: 1062 })), false, 'only the case key');
});

test('a record that fails to save is rolled back (its number is not used up) and the error reaches the caller', async () => {
    const conn = fakeConn({ counters: { g: 7 }, failInsert: true });
    const db = { async getConnection() { return conn; } };
    await assert.rejects(insertInfraction({ guildId: 'g', userId: '2', moderatorId: '3', type: 'Warn' }, db), /Data truncated/);
    assert.deepEqual([conn.committed, conn.rolledBack, conn.released], [0, 1, 1]);
});

// ── every writer goes through it ───────────────────────────────────────────────────────────────

test('nothing but core/infraction-cases.js inserts into infractions', () => {
    const skip = new Set(['node_modules', '.git', 'tests', 'migrations', 'coverage']);
    const found = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (skip.has(e.name) || e.name.startsWith('.')) continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { if (!fs.lstatSync(p).isSymbolicLink()) walk(p); continue; }
            if (!/\.(m?js|cjs)$/.test(e.name)) continue;
            const src = fs.readFileSync(p, 'utf8');
            if (/INSERT\s+(IGNORE\s+)?INTO\s+`?infractions`?[\s(]/i.test(src)) found.push(path.relative(root, p).split(path.sep).join('/'));
        }
    };
    walk(root);
    assert.deepEqual(found, ['core/infraction-cases.js']);
});

test('the detectors, escalation and logInfraction all record through insertInfraction', () => {
    for (const f of ['core/moderation-manager.js', 'core/escalation-manager.js', 'core/automod.js', 'core/selfbot-detection-manager.js',
        'core/raid-detection-manager.js', 'core/adaptive-spam-manager.js']) {
        assert.match(read(f), /import \{[^}]*\binsertInfraction\b[^}]*\} from '\.\/infraction-cases\.js'/, f);
        assert.match(read(f), /await insertInfraction\(\{/, f);
    }
});

// ── what people see ──────────────────────────────────────────────────────────────────────────────

test('mod-log title: "Case 12 | Ban | name", the old title for an unnumbered row', () => {
    assert.equal(caseTitle(12, 'Ban', 'fennel'), 'Case 12 | Ban | fennel');
    assert.equal(caseTitle(3, 'Mute', 'x'), 'Case 3 | Mute | x');
    assert.equal(caseTitle(9, 'ClearInfractions', 'x'), 'Case 9 | Clear infractions | x');
    assert.equal(caseTitle(null, 'Kick', 'x'), 'Kick Issued');
    assert.equal(caseTitle(5, 'Warn', ''), 'Case 5 | Warn | unknown member');
    assert.ok(caseTitle(1, 'Ban', 'y'.repeat(400)).length <= 256);
    for (const t of INFRACTION_TYPES) assert.ok(CASE_TYPE_LABEL[t], `${t} has a label`);
});

test('caseRef: the case number, or #id for a row never numbered', () => {
    assert.equal(caseRef({ id: 400, case_number: 7 }), 'Case 7');
    assert.equal(caseRef({ id: 400, case_number: null }), '#400');
});

test('the mod-log card and escalation card use the case title; the server log names the case', () => {
    const src = read('core/moderation-manager.js');
    assert.match(src, /\.setTitle\(caseTitle\(caseNumber, type, /);
    assert.match(src, /\['Case', caseNumber \? String\(caseNumber\) : null\]/);
    assert.ok(!/Issued`\)/.test(src), 'the old "Ban Issued" title is gone');
    assert.match(read('core/escalation-manager.js'), /\.setTitle\(caseTitle\(caseNumber, infractionType, /);
    assert.match(read('commands/admin/admin-mod-handler.js'), /case_number/);
});

test('public line: "**name** was banned. Reason"', () => {
    const u = { username: 'fennel', tag: 'fennel' };
    assert.equal(publicActionLine('ban', u, 'Spamming'), '**fennel** was banned. Spamming');
    assert.equal(publicActionLine('kick', u, ''), '**fennel** was kicked.');
    assert.equal(publicActionLine('unban', u, 'Appeal accepted'), '**fennel** was unbanned. Appeal accepted');
    assert.equal(publicActionLine('mute', u, 'Calm down', { durationText: '30 minutes' }), '**fennel** was timed out for 30 minutes. Calm down');
    assert.equal(publicActionLine('warn', u, 'Spoilers'), '**fennel** was warned. Spoilers');
    assert.equal(publicActionLine('ban', { username: 'a_b*c' }, 'x'), '**a\\_b\\*c** was banned. x', 'markdown in a name is escaped');
    assert.ok(publicActionLine('ban', u, 'r'.repeat(3000)).length <= 2000);
    // The reason is shown, not rendered: no masked links, headings, bold or line breaks; plain addresses still work.
    assert.equal(publicActionLine('ban', u, '[free nitro](https://evil.example/a_b) **now**'),
        '**fennel** was banned. \\[free nitro](https://evil.example/a_b) \\*\\*now\\*\\*');
    assert.equal(plainReason('line one\n# Heading\n- item'), 'line one # Heading - item');
    assert.equal(plainReason('see https://example.com/rules_page for why'), 'see https://example.com/rules_page for why');
    assert.equal(plainReason("don't spam"), "don't spam", 'ordinary text stays readable');
    assert.deepEqual(Object.keys(PUBLIC_ACTION_VERB).sort(), ['ban', 'kick', 'mute', 'unban', 'warn']);
});

test('the switch is off unless the server turned it on', () => {
    assert.equal(normaliseModerationSettings(null).publicActionReply, false);
    assert.equal(normaliseModerationSettings({ public_action_reply: 0 }).publicActionReply, false);
    assert.equal(normaliseModerationSettings({ public_action_reply: 1 }).publicActionReply, true);
    assert.equal(normaliseModerationSettings({ public_action_reply: '1' }).publicActionReply, true);
});

function fakeInteraction(guildId, { sendFails = false } = {}) {
    const sent = [];
    return {
        sent,
        guild: { id: guildId },
        channelId: '300000000000000001',
        channel: { async send(p) { if (sendFails) throw new Error('Missing Permissions'); sent.push(p); return { id: '1' }; } },
    };
}

test('postPublicAction posts only when switched on, without pinging, and never throws', async () => {
    const on = '100000000000518001';
    const off = '100000000000518002';
    configCache.set('moderation_messages', on, normaliseModerationSettings({ public_action_reply: 1 }));
    configCache.set('moderation_messages', off, normaliseModerationSettings({ public_action_reply: 0 }));
    const user = { id: '2', username: 'fennel' };

    const a = fakeInteraction(on);
    assert.equal(await postPublicAction(a, 'ban', user, 'Spamming @everyone'), true);
    assert.deepEqual(a.sent, [{ content: '**fennel** was banned. Spamming @everyone', allowedMentions: { parse: [] } }]);

    const b = fakeInteraction(off);
    assert.equal(await postPublicAction(b, 'ban', user, 'x'), false);
    assert.equal(b.sent.length, 0);

    assert.equal(await postPublicAction(fakeInteraction(on), 'purge', user, 'x'), false, 'only the five actions');
    assert.equal(await postPublicAction(fakeInteraction(on, { sendFails: true }), 'kick', user, 'x'), false, 'a failed post is not an error');
});

test('a chat command already answers in public, so it gets no second line; a DM-answered one does', async () => {
    const g = '100000000000518001';
    configCache.set('moderation_messages', g, normaliseModerationSettings({ public_action_reply: 1 }));
    const sent = [];
    const message = { guild: { id: g }, channel: { async send(p) { sent.push(p); } }, channelId: '3', guildId: g, author: { id: '9' }, member: null, client: {} };
    const chat = new MessageContextAdapter(message, 'admin', {}, {});
    assert.equal(answersInPublic(chat), true);
    assert.equal(await postPublicAction(chat, 'ban', { username: 'x' }, 'r'), false);
    const dmAnswered = new MessageContextAdapter(message, 'admin', {}, { privateDm: true });
    assert.equal(answersInPublic(dmAnswered), false);
    assert.equal(await postPublicAction(dmAnswered, 'ban', { username: 'x' }, 'r'), true);
    assert.equal(sent.length, 1);
    assert.equal(answersInPublic({ guild: { id: g } }), false, 'a slash command answers privately');
});

test('ban, kick, unban, timeout and warn commands post the line after their private confirmation', () => {
    const h = read('commands/admin/admin-mod-handler.js');
    for (const action of ['ban', 'unban', 'kick', 'mute', 'warn']) {
        assert.match(h, new RegExp(`await interaction\\.editReply\\(\\{ embeds: \\[replyEmbed\\] \\}\\);\\s+(//[^\\n]*\\s+)?await postPublicAction\\(interaction, '${action}', targetUser, reason`), action);
    }
    const ban = read('commands/admin/ban.js');
    assert.match(ban, /await postPublicAction\(interaction, 'ban', target, reason\)/);
    assert.match(ban, /if \(kicked\) await postPublicAction\(interaction, 'kick', target, reason\)/);
});

// ── migration and dashboard ──────────────────────────────────────────────────────────────────────

test('migration 518 is additive, idempotent and numbers only unnumbered rows, oldest first', () => {
    assert.equal(typeof migration.up, 'function');
    assert.equal(typeof migration.down, 'function');
    assert.equal(migration.default.up, migration.up);
    assert.equal(typeof migration.backfillCaseNumbers, 'function');
    const src = read('migrations/518_moderation_case_numbers.js');
    assert.match(src, /CREATE TABLE IF NOT EXISTS moderation_case_counters/);
    assert.match(src, /ADD COLUMN IF NOT EXISTS case_number INT UNSIGNED NULL/);
    assert.match(src, /ADD UNIQUE KEY uniq_infractions_guild_case \(guild_id, case_number\)/);
    assert.match(src, /ADD COLUMN IF NOT EXISTS public_action_reply TINYINT\(1\) NOT NULL DEFAULT 0/);
    assert.match(src, /COLLATE=utf8mb4_unicode_ci/);
    assert.match(src, /import \{ backfillCaseNumbers, BACKFILL_BATCH \} from '\.\.\/core\/infraction-cases\.js'/);
    assert.match(src, /await backfillCaseNumbers\(db\)/);
});

test('the backfill: one transaction per batch, counter locked first, oldest unnumbered rows, only NULL rows', () => {
    const src = read('core/infraction-cases.js');
    const body = src.slice(src.indexOf('export async function backfillCaseNumbers'), src.indexOf('export async function caseNumbersReady'));
    const at = (re) => { const m = body.match(re); assert.ok(m, String(re)); return m.index; };
    const begin = at(/await conn\.beginTransaction\(\)/);
    const counter = at(/SELECT last_case FROM moderation_case_counters WHERE guild_id = \? FOR UPDATE/);
    const rows = at(/WHERE guild_id = \? AND case_number IS NULL ORDER BY created_at, id LIMIT \? FOR UPDATE/);
    const bumpAt = at(/await bump\(conn, gid, rows\.length\)/);
    const update = at(/WHERE id IN \(\?\) AND case_number IS NULL/);
    const commit = at(/await conn\.commit\(\)/);
    assert.ok(begin < counter && counter < rows && rows < bumpAt && bumpAt < update && update < commit, 'order');
    assert.match(body, /await conn\.rollback\(\)/);
});

test('every bot start numbers what is left, once, never throwing, quietly before migration 518', async () => {
    const ready = read('events/ready.js');
    assert.match(ready, /import \{ runCaseNumberBackfill \} from '\.\.\/core\/infraction-cases\.js'/);
    assert.match(ready, /setTimeout\(\(\) => \{ void runCaseNumberBackfill\(\{ logger \}\); \}, 30_000\)/);
    const logs = [];
    const logger = { debug: (m) => logs.push(['debug', m]), info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) };
    const notReady = { async query() { return [[{ col: 0, tbl: 0 }]]; } };
    assert.equal(await runCaseNumberBackfill({ db: notReady, logger, force: true }), null);
    assert.deepEqual(logs.map(([l]) => l), ['debug']);
    const broken = { async query() { throw new Error('connection lost'); } };
    assert.equal(await runCaseNumberBackfill({ db: broken, logger, force: true }), null);
    assert.match(logs.at(-1)[1], /backfill failed.*connection lost/);
    let calls = 0;
    const done = { async query(sql) { calls++; return /information_schema/.test(sql) ? [[{ col: 1, tbl: 1 }]] : [[]]; } };
    assert.equal(await runCaseNumberBackfill({ db: done, logger, force: true }), 0);
    assert.equal(await runCaseNumberBackfill({ db: done, logger }), null, 'once per process unless forced');
    assert.equal(calls, 2);
});

test('utils/db.js honours DB_PORT, 3306 when unset', () => {
    assert.match(read('utils/db.js'), /port: Number\(process\.env\.DB_PORT\) \|\| 3306,/);
});

test('the Moderation page has the switch, saves it, and lists case numbers', () => {
    const ejs = read('dashboard/views/partials/manage/moderation.ejs');
    assert.match(ejs, /<input class="cf-switch" type="checkbox" role="switch" id="f-moderation-public_action_reply" name="public_action_reply"/);
    assert.match(ejs, /<th scope="col">Case<\/th>/);
    const server = read('dashboard/server.js');
    assert.match(server, /INSERT INTO moderation_config \(guild_id, mod_log_channel_id, muted_role_id, public_action_reply\)/);
    assert.match(server, /public_action_reply = VALUES\(public_action_reply\)/);
});
