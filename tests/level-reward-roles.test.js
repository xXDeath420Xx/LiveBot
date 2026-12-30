// Level rewards: nobody makes the bot hand out a role they could not give by hand (core/reward-roles.js), neither with
// /level role-reward add nor on the Leveling page, which shows the reason next to its button.
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: level } = await import('../commands/community/level.js');
const { levelRewardGuard } = await import('../dashboard/middleware/level-reward.js');

const OWNER = '300000000000000009', MOD = '300000000000000001', HELPER = '300000000000000002';
const role = (name, position, permissions = 0n) => ({ id: `2000000000000000${position}`, name, position, managed: false, editable: position < 50, permissions: new PermissionsBitField(permissions), toString: () => `<@&2000000000000000${position}>` });
const [REGULAR, ADMIN, TOP] = [role('Regular', 10), role('Admin', 30, 8n), role('Top', 60)];
const member = (id, position, permissions) => ({ id, permissions: new PermissionsBitField(permissions), roles: { highest: { position } } });
const people = new Map([[OWNER, member(OWNER, 1, 0n)], [MOD, member(MOD, 20, 'ManageRoles')], [HELPER, member(HELPER, 20, 'ManageGuild')]]);
const guild = {
    id: '100000000000000001', ownerId: OWNER, roles: { cache: new Map([REGULAR, ADMIN, TOP].map((r) => [r.id, r])) },
    members: { me: { roles: { highest: { position: 50 } } }, fetch: async (id) => people.get(id) ?? Promise.reject(new Error('Unknown Member')) },
};

async function add(chosen, userId) {
    const saved = [], replies = [];
    await level.handleRoleReward({
        guild, guildId: guild.id, user: { id: userId }, member: { permissions: { has: () => true } }, options: { getInteger: () => 1, getRole: () => chosen },
        deferReply: async () => {}, editReply: async (r) => replies.push(r.content),
    }, { addRoleReward: async (...a) => { saved.push(a); return true; } }, 'add');
    return { saved, reply: replies[0] };
}
async function page(chosen, userId, { level: lvl = '1', xhr = true } = {}) {
    const out = {};
    const res = { status: (s) => { out.status = s; return res; }, json: (b) => { out.body = b; }, redirect: (u) => { out.url = u; } };
    await levelRewardGuard({ guildObject: guild, user: { id: userId }, params: { guildId: guild.id }, body: { level: lvl, role_id: chosen?.id }, xhr }, res, () => { out.passed = true; });
    return out;
}

test('/level role-reward add: a role above their own is refused and nothing is saved; one below is saved', async () => {
    const no = await add(ADMIN, MOD);
    assert.deepEqual(no.saved, []);
    assert.match(no.reply, /"Admin" cannot be given\. At or above your own highest role/);
    assert.deepEqual((await add(REGULAR, MOD)).saved, [[guild.id, 1, REGULAR.id]]);
    assert.equal((await add(ADMIN, OWNER)).saved.length, 1, 'the owner may choose any role the bot can give');
    assert.match((await add(TOP, OWNER)).reply, /bot's highest role/);
});

test('the page: the same answer, in a form it can show, and only an allowed role gets through', async () => {
    const no = await page(ADMIN, MOD);
    assert.deepEqual([no.passed, no.status], [undefined, 400]);
    assert.match(no.body.error, /your own highest role/);
    assert.match(decodeURIComponent((await page(ADMIN, MOD, { xhr: false })).url), /page=leveling&error="Admin" cannot be given/);
    assert.match((await page(REGULAR, HELPER)).body.error, /Manage Roles permission/, 'opening the dashboard is not enough');
    assert.match((await page(null, MOD)).body.error, /no longer exists/);
    assert.match((await page(REGULAR, MOD, { level: '0' })).body.error, /from 1 to 1000/);
    assert.deepEqual(await page(REGULAR, MOD), { passed: true });
});

test('the save on the page goes through that check', () => {
    const src = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    assert.ok(src.includes("app.post('/manage/:guildId/add-role-reward', checkAuth, checkGuildAdmin, levelRewardGuard, "));
});
