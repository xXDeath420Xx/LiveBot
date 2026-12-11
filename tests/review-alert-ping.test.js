/*
 * Review-alert pings (migration 535, 2026-12-11): a server can name roles and members to mention when a message-threat
 * card waits for a decision (Ban / Dismiss), e.g. "AI moderation: Review alert". Before this every card was posted
 * with all mentions suppressed. DB-free: the logic is pure, the migration runs against a fake connection, and the
 * route, card and page are checked for the wiring.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { settingsFrom, cleanSettingsPatch, reviewPingMessage, MAX_REVIEW_PINGS } from '../core/message-threat-logic.js';
import { up, down } from '../migrations/535_review_alert_pings.js';

const ROLE = '123456789012345678';
const USER = '761284628661141547';

test('settings: no columns / NULL ping nobody; stored JSON lists read back, bad ids dropped', () => {
    assert.deepEqual(settingsFrom(null).reviewPing, { roles: [], users: [] });
    assert.deepEqual(settingsFrom({ review_ping_roles: null, review_ping_users: null }).reviewPing, { roles: [], users: [] });
    const s = settingsFrom({ review_ping_roles: `["${ROLE}","nope"]`, review_ping_users: `["${USER}"]` });
    assert.deepEqual(s.reviewPing, { roles: [ROLE], users: [USER] });
    assert.deepEqual(settingsFrom({ review_ping_users: 'not json' }).reviewPing.users, []);
});

test('saving: lists are cleaned and de-duplicated; more than the limit is refused with a plain message', () => {
    const ok = cleanSettingsPatch({ review_ping_roles: [ROLE, ROLE, 'x'], review_ping_users: [USER] });
    assert.equal(ok.ok, true);
    assert.equal(ok.values.review_ping_roles, JSON.stringify([ROLE]));
    assert.equal(ok.values.review_ping_users, JSON.stringify([USER]));
    assert.equal(cleanSettingsPatch({ review_ping_users: [] }).values.review_ping_users, '[]', 'an empty list clears it');
    const many = Array.from({ length: MAX_REVIEW_PINGS + 1 }, (_, i) => String(100000000000000000n + BigInt(i)));
    const r = cleanSettingsPatch({ review_ping_users: many });
    assert.equal(r.ok, false);
    assert.match(r.error, /at most 10/);
    assert.equal(cleanSettingsPatch({ review_ping_users: many.slice(0, MAX_REVIEW_PINGS) }).ok, true);
});

test('the ping: roles then members; allowedMentions names exactly them and parses nothing else', () => {
    assert.equal(reviewPingMessage(settingsFrom(null)), null, 'nobody chosen: no content, the card stays silent');
    assert.equal(reviewPingMessage({}), null);
    const p = reviewPingMessage({ reviewPing: { roles: [ROLE], users: [USER, USER, 'bad'] } });
    assert.equal(p.content, `<@&${ROLE}> <@${USER}>`);
    assert.deepEqual(p.allowedMentions, { parse: [], roles: [ROLE], users: [USER] });
    const capped = reviewPingMessage({ reviewPing: { users: Array.from({ length: 30 }, (_, i) => String(200000000000000000n + BigInt(i))) } });
    assert.equal(capped.allowedMentions.users.length, MAX_REVIEW_PINGS);
});

test('migration 535: adds both columns once, leaves a missing table alone, down() drops them', async () => {
    const cols = new Set();
    let table = true;
    const sql = [];
    const db = {
        async query(q, args = []) {
            sql.push(q);
            if (q.includes('information_schema.TABLES')) return [table ? [{ 1: 1 }] : []];
            if (q.includes('information_schema.COLUMNS')) return [cols.has(args[1]) ? [{ 1: 1 }] : []];   // args: [table, column]
            const add = q.match(/ADD COLUMN `(\w+)` TEXT NULL/); if (add) { cols.add(add[1]); return [[]]; }
            const drop = q.match(/DROP COLUMN `(\w+)`/); if (drop) { cols.delete(drop[1]); return [[]]; }
            throw new Error(`unexpected SQL: ${q}`);
        },
    };
    await up(db);
    assert.deepEqual([...cols].sort(), ['review_ping_roles', 'review_ping_users']);
    const alters = sql.filter(q => q.startsWith('ALTER')).length;
    await up(db);
    assert.equal(sql.filter(q => q.startsWith('ALTER')).length, alters, 'running it again changes nothing');
    await down(db);
    assert.equal(cols.size, 0);
    table = false;
    const before = sql.length;
    await up(db);
    assert.ok(sql.slice(before).every(q => !q.startsWith('ALTER')), 'no phishing_config: nothing altered');
    await assert.rejects(up(db, 'bad name; DROP'), /bad table name/);
});

test('wiring: only a card that waits for a decision pings; the route accepts the lists and checks the roles; the page saves them', () => {
    const core = fs.readFileSync(new URL('../core/message-threats.js', import.meta.url), 'utf8');
    assert.match(core, /const ping = buttons && user \? reviewPingMessage\(settings\) : null;/);
    assert.match(core, /allowedMentions: ping\?\.allowedMentions \?\? \{ parse: \[\] \}/);

    const route = fs.readFileSync(new URL('../dashboard/routes/api/features/message-threats.js', import.meta.url), 'utf8');
    assert.match(route, /'review_ping_roles', 'review_ping_users'\]/);
    assert.match(route, /id !== req\.guildObject\.id && req\.guildObject\.roles\.cache\.has\(id\)/, '@everyone and foreign roles are dropped');
    assert.match(route, /router\.get\('\/members'/);
    assert.match(route, /reviewPingMembers:/);

    const view = fs.readFileSync(new URL('../dashboard/views/partials/manage/message-threats.ejs', import.meta.url), 'utf8');
    for (const id of ['mtPingRolePick', 'mtPingRoleAdd', 'mtPingRoles', 'mtPingMemberQuery', 'mtPingMemberFind', 'mtPingMemberResults', 'mtPingMembers']) {
        assert.ok(view.includes(`id="${id}"`), `${id} is on the page`);
    }
    assert.match(view, /review_ping_roles: pingRoles, review_ping_users: pingMembers\.map\(m => m\.id\)/);
    assert.ok(!/innerHTML/.test(view.split('function renderPings')[1].split('function renderEveryoneRoles')[0]), 'member names go in as text');
});
