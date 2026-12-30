// Permission drift (core/perm-drift-logic.js), high-risk change alerts (core/high-risk-alerts.js) and the weekly
// dependency audit (jobs/dependency-audit.js + its Loki rule). DB-free.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { findProblems, newProblems, idsIn } from '../core/perm-drift-logic.js';
import { adminGrant, roleGainedAdmin, addedRoleIds, priorityEmbed, ADMINISTRATOR } from '../core/high-risk-alerts.js';
import { summariseAudit, summariseCheckDeps } from '../jobs/dependency-audit.js';
import { isLogAction } from '../core/log-actions.js';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

// ── permission drift ─────────────────────────────────────────────────────────

function bot({ perms = [], channels = {}, roles = {}, botTop = 10 } = {}) {
    return {
        has: (p) => perms.includes(p),
        channel: (id) => (channels[id] ? { tag: `#${channels[id].name}`, has: (p) => channels[id].perms.includes(p) } : null),
        role: (id) => roles[id] || null,
        botTop, botRoleName: 'CertiFried',
    };
}

test('drift: missing server permissions, channel overwrites, deleted channels and roles above the bot', () => {
    const needs = [
        { kind: 'guild', feature: 'Anti-nuke', perms: ['ViewAuditLog', 'BanMembers'] },
        { kind: 'channel', id: '111111111111111111', feature: 'Logging', perms: ['ViewChannel', 'SendMessages', 'EmbedLinks'] },
        { kind: 'channel', id: '222222222222222222', feature: 'YouTube feed', perms: ['ViewChannel', 'SendMessages', 'EmbedLinks'] },
        { kind: 'channel', id: '333333333333333333', feature: 'Raid alerts' },
        { kind: 'role', id: '444444444444444444', feature: 'Verification' },
        { kind: 'role', id: '444444444444444444', feature: 'Autoroles' },
        { kind: 'role', id: '555555555555555555', feature: 'Level rewards' },
        { kind: 'role', id: '666666666666666666', feature: 'Live role' },
        { kind: 'role', id: '777777777777777777', feature: 'Reaction roles' },
    ];
    const problems = findProblems(needs, bot({
        perms: ['ViewAuditLog', 'ManageRoles'],
        channels: {
            '111111111111111111': { name: 'logs', perms: ['ViewChannel'] },
            '222222222222222222': { name: 'videos', perms: ['ViewChannel', 'SendMessages', 'EmbedLinks'] },
        },
        roles: {
            '444444444444444444': { name: 'Verified', position: 12, managed: false },
            '555555555555555555': { name: 'Lvl10', position: 3, managed: false },
            '777777777777777777': { name: 'Booster', position: 2, managed: true },
        },
    }));
    const keys = problems.map((p) => p.key).sort();
    assert.deepEqual(keys, [
        'channel:111111111111111111:SendMessages+EmbedLinks',
        'channel:333333333333333333:missing',
        'guild:BanMembers',
        'role:444444444444444444:above',
        'role:666666666666666666:missing',
        'role:777777777777777777:managed',
    ].sort());
    const above = problems.find((p) => p.key === 'role:444444444444444444:above');
    assert.match(above.text, /@Verified \(used by Verification, Autoroles\) is at or above the bot's highest role @CertiFried/);
    assert.match(above.fix, /Drag the bot's role above it/);
    const ch = problems.find((p) => p.key.startsWith('channel:111'));
    assert.match(ch.text, /cannot Send Messages, Embed Links in <#111111111111111111> \(#logs\), the Logging channel/);
});

test('drift: roles needed without Manage Roles is one server-wide problem', () => {
    const problems = findProblems([{ kind: 'role', id: '444444444444444444', feature: 'Verification' }],
        bot({ perms: [], roles: { '444444444444444444': { name: 'V', position: 1, managed: false } } }));
    assert.deepEqual(problems.map((p) => p.key), ['guild:ManageRoles']);
});

test('drift: everything in order is no problem; only NEW problems are announced', () => {
    assert.deepEqual(findProblems([{ kind: 'guild', feature: 'X', perms: ['BanMembers'] }], bot({ perms: ['BanMembers'] })), []);
    const problems = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
    assert.deepEqual(newProblems(problems, ['a', 'b']).map((p) => p.key), ['c']);
    assert.deepEqual(newProblems(problems, null).map((p) => p.key), ['a', 'b', 'c']);
    assert.deepEqual(newProblems([], ['a']), []);
    assert.deepEqual(idsIn('["111111111111111111","222222222222222222"]'), ['111111111111111111', '222222222222222222']);
    assert.deepEqual(idsIn('111111111111111111, 111111111111111111 333333333333333333'), ['111111111111111111', '333333333333333333']);
    assert.deepEqual(idsIn(null), []);
});

test('drift: notices use an existing log action; the overview shows the banner; no owner DM unless opted in', () => {
    assert.ok(isLogAction('system.permissionProblem'));
    const src = read('core/perm-drift.js');
    assert.match(src, /logFeatureEvent\(\(\) => guild, 'system\.permissionProblem'/);
    assert.match(src, /if \(guard\.drift_dm_owner\) \{/);
    assert.match(read('dashboard/views/manage-tailwind.ejs'), /include\('partials\/manage\/_perm-drift-banner'/);
    assert.match(read('dashboard/services/manage-sections.js'), /feature_key = 'security_drift'/);
});

// ── high-risk change alerts ──────────────────────────────────────────────────

test('high-risk: a role grant that gives Administrator is caught, once', () => {
    const bits = { r1: ADMINISTRATOR, r2: 0n, r3: ADMINISTRATOR | 2048n };
    const roleBits = (id) => bits[id] ?? null;
    assert.deepEqual(adminGrant({ addedIds: ['r1'], roleBits, memberRoleIds: ['r1', 'r2'] }), ['r1']);
    assert.deepEqual(adminGrant({ addedIds: ['r2'], roleBits, memberRoleIds: ['r2'] }), [], 'no admin role added');
    assert.deepEqual(adminGrant({ addedIds: ['r1'], roleBits, memberRoleIds: ['r1', 'r3'] }), [], 'already an admin through r3');
    assert.deepEqual(adminGrant({ addedIds: ['r1'], roleBits, memberRoleIds: ['r1'], isOwner: true }), [], 'the owner');
    assert.deepEqual(addedRoleIds([{ key: '$add', new: [{ id: '111111111111111111', name: 'A' }] }, { key: '$remove', new: [{ id: '222222222222222222' }] }]), ['111111111111111111']);
    assert.deepEqual(addedRoleIds(null), []);
});

test('high-risk: a role edited to include Administrator', () => {
    assert.equal(roleGainedAdmin([{ key: 'permissions', old: '2048', new: String(2048n | ADMINISTRATOR) }]), true);
    assert.equal(roleGainedAdmin([{ key: 'permissions', old: '8', new: '8' }]), false, 'had it already');
    assert.equal(roleGainedAdmin([{ key: 'permissions', old: '8', new: '0' }]), false, 'lost it');
    assert.equal(roleGainedAdmin([{ key: 'name', old: 'a', new: 'b' }]), false);
});

test('high-risk: priority cards, routed through the existing log categories', () => {
    const card = priorityEmbed({ id: '1' }, { title: 'New webhook', description: 'd', fields: [['A', 'x'], ['B', null], ['C', '']] }).toJSON();
    assert.equal(card.title, '⚠️ Priority: New webhook');
    assert.deepEqual(card.fields.map((f) => f.name), ['A'], 'empty fields dropped');
    assert.equal(card.footer.text, 'High-risk change');
    assert.ok(isLogAction('memberUpdate.adminGranted'));
    const hr = read('core/high-risk-alerts.js');
    assert.match(hr, /sendLogEmbed\(guild, 'memberUpdate', embed, 'memberUpdate\.adminGranted'\)/);
    assert.match(hr, /sendLogEmbed\(guild, 'roleUpdate', embed\)/);
    const ev = read('events/guildAuditLogEntryCreate.js');
    assert.match(ev, /title: 'New webhook'/);
    assert.match(ev, /title: trusted \? 'Trusted bot added' : 'New bot added'/);
    assert.match(ev, /await handleAuditEntry\(auditLogEntry, guild\)/);
    // the executor is fetched when the entry's is not cached, then passed to each tracker (anti-purge, migration 555)
    assert.match(ev, /const executor = auditLogEntry\.executor\s*\|\| \(auditLogEntry\.executorId \? await guild\.client\.users\.fetch\(auditLogEntry\.executorId\)/);
    assert.match(ev, /nuke\.trackKick\(guild, auditLogEntry\.target, executor\)/);
    assert.match(ev, /nuke\.trackWebhookCreate\(guild, auditLogEntry\.target, executor\)/);
    assert.match(ev, /AuditLogEvent\.MessageBulkDelete\) \{\s*await nuke\.trackMessageDeletes\(guild, executor, auditLogEntry\.extra\?\.count\)/);
    assert.match(ev, /AuditLogEvent\.MessageDelete\) \{[\s\S]{0,400}?await nuke\.trackMessageDeletes\(guild, executor, 1\)/);
});

// ── weekly dependency audit ──────────────────────────────────────────────────

test('dep audit: npm audit JSON -> counts and the high/critical names (critical first)', () => {
    const report = {
        vulnerabilities: {
            a: { name: 'a', severity: 'moderate' },
            b: { name: 'b', severity: 'high', isDirect: true },
            c: { name: 'c', severity: 'critical' },
            d: { name: 'd', severity: 'high' },
        },
        metadata: { vulnerabilities: { info: 0, low: 1, moderate: 1, high: 2, critical: 1, total: 5 } },
    };
    assert.deepEqual(summariseAudit(report), { critical: 1, high: 2, moderate: 1, low: 1, serious: ['c (critical)', 'b [direct]', 'd'] });
    assert.deepEqual(summariseAudit({ metadata: { vulnerabilities: {} } }), { critical: 0, high: 0, moderate: 0, low: 0, serious: [] });
    assert.equal(summariseAudit({ error: { code: 'ENOLOCK', summary: 'no lockfile' } }).error, 'no lockfile');
});

test('dep audit: check-deps output -> ok / problems', () => {
    const bad = "check-deps: 900 files, 2000 package imports checked\n1 problem(s):\n  core/x.js: 'left-pad' is not declared in package.json\nDeclare the package...";
    assert.deepEqual(summariseCheckDeps(bad, 1), { ok: false, problems: ["core/x.js: 'left-pad' is not declared in package.json"], summary: 'check-deps: 900 files, 2000 package imports checked' });
    assert.equal(summariseCheckDeps('check-deps: 9 files, 9 package imports checked\n', 0).ok, true);
});

test('dep audit: the error lines match the Loki rule; the job is weekly and started by the bot', () => {
    const rules = read('ops/logging/rules/fake/log-alerts.yaml');
    const block = rules.slice(rules.indexOf('- alert: DependencyAuditHigh'));
    const expr = block.match(/\|~ `([^`]+)`/)[1];
    const re = new RegExp(expr);
    assert.ok(re.test('[DepAudit] High or critical vulnerabilities in the main package: 18 high, 0 critical (x)'));
    assert.ok(re.test('[DepAudit] Dependency check failed: 1 problem(s) (core/x.js)'));
    assert.ok(!re.test('[DepAudit] the main package: no high or critical vulnerabilities (3 moderate, 1 low)'));
    const job = read('jobs/dependency-audit.js');
    assert.match(job, /logger\.error\(`\[DepAudit\] High or critical vulnerabilities in \$\{name\}/);
    assert.match(job, /logger\.error\(`\[DepAudit\] Dependency check failed:/);
    assert.match(job, /cron\.schedule\('40 5 \* \* 1'/);
    assert.match(job, /'audit', '--omit=dev', '--json'/);
    assert.match(read('index.js'), /startDependencyAudit\(\);/);
});
