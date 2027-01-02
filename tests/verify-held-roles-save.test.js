// Roles that cannot verify: what the settings route of the real dashboard saves and what it refuses (core/verification-logic.js
// checkHeldRoles, dashboard/routes/api/features/verification.js). The page refuses some of it too; the route is what counts.
// How the bot treats a member with such a role is in tests/verify-held-roles.test.js.
import { wholeDashboard } from './fixtures/whole-dashboard.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { HERE, STAFF } from './fixtures/two-servers.js';

const site = await wholeDashboard();
const { default: pool } = await import('../utils/db.js');
const { invalidateVerifyConfig } = await import('../core/verification.js');
after(() => site.close());

const [VERIFIED, UNVERIFIED, HOLD, OTHER, GONE, APP] = ['500000000000000021', '500000000000000022', '500000000000000023', '500000000000000024', '500000000000000025', '500000000000000026'];
const { guild } = site.w;
for (const [id, name, position, managed] of [[VERIFIED, 'Verified', 5], [UNVERIFIED, 'Unverified', 4], [HOLD, 'Checking', 6], [OTHER, 'Regular', 3], [APP, 'Helper app', 7, true]]) {
    guild.roles.cache.set(id, { id, name, position, managed: !!managed, editable: true, hexColor: '#000000', permissions: new PermissionsBitField(), members: new Collection(), guild });
}
const owner = { id: STAFF, username: 'kestrel', guilds: [{ id: HERE, name: 'Test server', permissions: String(P.ManageGuild), owner: true }] };

const START = { guild_id: HERE, enabled: 1, verified_role_id: VERIFIED, unverified_role_id: UNVERIFIED, mode: 'button', gate_message_id: '900000000000000001', held_role_ids: null };
let row, saves, noColumn;
beforeEach(() => { row = { ...START }; saves = []; noColumn = false; invalidateVerifyConfig(HERE); });
const empty = pool.execute;
pool.execute = pool.query = async (sql, args = []) => {
    const q = String(sql?.sql || sql).replace(/\s+/g, ' ').trim();
    const nothing = await empty(sql, args);
    if (/^SELECT .* FROM verify_config/.test(q)) {
        const { held_role_ids: _list, ...old } = row;
        return [[noColumn ? old : { ...row }], []];
    }
    if (/^UPDATE verify_config SET/.test(q)) {
        if (noColumn && /held_role_ids/.test(q)) throw Object.assign(new Error("Unknown column 'held_role_ids' in 'SET'"), { code: 'ER_BAD_FIELD_ERROR' });
        const columns = /SET (.*) WHERE/.exec(q)[1].split(', ').map((c) => c.split(' = ')[0]);
        columns.forEach((c, i) => { row[c] = args[i]; });
        saves.push(Object.fromEntries(columns.map((c, i) => [c, args[i]])));
        return [{ affectedRows: 1, insertId: 0 }, []];
    }
    return nothing;
};

/** Save `body` as the owner; what came back, and as JSON when it is. */
async function save(body) {
    invalidateVerifyConfig(HERE);
    const r = await site.ask('POST', `/api/guilds/${HERE}/verification/settings`, { user: owner, body });
    let json = null;
    try { json = JSON.parse(r.text); } catch { /* not JSON */ }
    return { status: r.status, json, text: r.text };
}

test('a list of ordinary roles is saved as a JSON list, and the page gets it back', async () => {
    const r = await save({ heldRoleIds: [HOLD, OTHER] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(saves, [{ held_role_ids: JSON.stringify([HOLD, OTHER]) }]);
    assert.deepEqual(r.json.config.heldRoleIds, [HOLD, OTHER]);
    assert.equal(r.json.describe, 'I agree button · 2 roles cannot verify');
    assert.equal(r.json.heldNotSaved, undefined);

    invalidateVerifyConfig(HERE);
    const page = await site.ask('GET', `/api/guilds/${HERE}/verification`, { user: owner });
    assert.equal(page.status, 200, page.text);
    const state = JSON.parse(page.text);
    assert.deepEqual([state.config.heldRoleIds, state.limits.maxHeld], [[HOLD, OTHER], 25]);

    const cleared = await save({ heldRoleIds: [] });
    assert.equal(cleared.status, 200, cleared.text);
    assert.deepEqual([saves.at(-1), cleared.json.config.heldRoleIds], [{ held_role_ids: null }, []]);
});

test('@everyone, a role a bot owns, the verified role and the unverified role are refused, and nothing is saved', async () => {
    for (const [ids, says] of [
        [[HOLD, HERE], /@everyone cannot be on the list of roles that cannot verify/],
        [[APP], /@Helper app belongs to a bot or an integration/],
        [[HOLD, VERIFIED], /The verified role cannot be on the list/],
        [[UNVERIFIED], /The unverified role cannot be on the list/],
        ['500000000000000023', /must be a list/],
        [Array.from({ length: 26 }, (_, i) => `6000000000000000${String(i).padStart(2, '0')}`), /Up to 25 roles/],
    ]) {
        const r = await save({ enabled: true, heldRoleIds: ids });
        assert.equal(r.status, 400, JSON.stringify(ids));
        assert.match(r.json.error, says);
        assert.deepEqual(saves, [], 'not the list, and not the rest of that save either');
    }
});

test('the two roles as they will be after the save count, not only as they were', async () => {
    // The unverified role is taken off in the same save: that role is an ordinary one now.
    const freed = await save({ unverifiedRoleId: null, heldRoleIds: [UNVERIFIED] });
    assert.equal(freed.status, 200, freed.text);
    assert.deepEqual(saves, [{ unverified_role_id: null, held_role_ids: JSON.stringify([UNVERIFIED]) }]);
    // And a role on the list cannot be made the verified or the unverified role, also by a save that does not send the list.
    saves = [];
    row = { ...START, held_role_ids: JSON.stringify([HOLD]) };
    for (const [body, says] of [[{ verifiedRoleId: HOLD }, /The verified role cannot be on the list/], [{ unverifiedRoleId: HOLD }, /The unverified role cannot be on the list/],
        [{ verifiedRoleId: HOLD, heldRoleIds: [HOLD] }, /The verified role cannot be on the list/]]) {
        const r = await save(body);
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.match(r.json.error, says);
    }
    assert.deepEqual(saves, []);
    // Another setting is saved as always, and the list is left alone.
    const other = await save({ unverifiedKickDays: 0 });
    assert.equal(other.status, 200, other.text);
    assert.deepEqual([saves, other.json.config.heldRoleIds], [[{ unverified_kick_days: 0 }], [HOLD]]);
});

test('a role that was deleted is dropped without a word', async () => {
    const r = await save({ heldRoleIds: [GONE, HOLD] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(saves, [{ held_role_ids: JSON.stringify([HOLD]) }]);
    // A saved list that names one does not stand in the way of another save.
    saves = [];
    row = { ...START, held_role_ids: JSON.stringify([GONE, HOLD]) };
    assert.equal((await save({ enabled: true })).status, 200);
    assert.deepEqual(saves, [{ enabled: 1 }]);
});

test('a database without the column: the rest is saved and the page is told the list was not', async () => {
    noColumn = true;
    const r = await save({ unverifiedKickDays: 0, heldRoleIds: [HOLD] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(saves, [{ unverified_kick_days: 0 }]);
    assert.deepEqual([r.json.heldNotSaved, r.json.config.heldRoleIds], [true, []]);
    const page = await site.ask('GET', `/api/guilds/${HERE}/verification`, { user: owner });
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(JSON.parse(page.text).config.heldRoleIds, []);
});
