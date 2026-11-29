import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAutofixButton } from '../handlers/autofix-buttons.js';

const OWNER = '111';

function fakeDb({ affectedRows = 1, status = 'approved' } = {}) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
            if (/^UPDATE/i.test(sql)) return [{ affectedRows }];
            return [[{ status }]];
        },
    };
}

const row = (id) => ({
    type: 1,
    components: [
        { type: 2, style: 3, label: `Ship #${id}`, custom_id: `autofix:ship:${id}` },
        { type: 2, style: 2, label: `Skip #${id}`, custom_id: `autofix:skip:${id}` },
    ],
});

function fakeInteraction(customId, userId = OWNER) {
    const out = { replies: [], updates: [] };
    return {
        out,
        customId,
        user: { id: userId },
        guild: null,
        message: { components: [row(7), { toJSON: () => row(8) }] },
        reply: async (p) => out.replies.push(p),
        update: async (p) => out.updates.push(p),
    };
}

test('non-owner is refused and nothing is written', async () => {
    const db = fakeDb();
    const i = fakeInteraction('autofix:ship:7', '999');
    await handleAutofixButton(i, { db, ownerId: OWNER });
    assert.equal(db.calls.length, 0);
    assert.equal(i.out.replies[0].content, 'Only the bot owner can do that.');
    assert.equal(i.out.replies[0].flags, 64);
    assert.equal(i.out.updates.length, 0);
});

test('unset owner id refuses everyone', async () => {
    const db = fakeDb();
    const i = fakeInteraction('autofix:ship:7', 'undefined');
    await handleAutofixButton(i, { db, ownerId: undefined });
    assert.equal(db.calls.length, 0);
    assert.equal(i.out.replies.length, 1);
});

test('ship sets approved, guarded by status proposed, and disables only that fix row', async () => {
    const db = fakeDb();
    const i = fakeInteraction('autofix:ship:7');
    await handleAutofixButton(i, { db, ownerId: OWNER });
    assert.deepEqual(db.calls[0].params, ['approved', '7']);
    assert.match(db.calls[0].sql, /WHERE id = \? AND status = 'proposed'/);
    assert.match(db.calls[0].sql, /decided_at = NOW\(\)/);
    const rows = i.out.updates[0].components;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].components.map((c) => [c.label, c.disabled]), [['Shipping #7…', true], ['Skip #7', true]]);
    assert.deepEqual(rows[1], row(8));
});

test('skip sets skipped and relabels', async () => {
    const db = fakeDb();
    const i = fakeInteraction('autofix:skip:7');
    await handleAutofixButton(i, { db, ownerId: OWNER });
    assert.deepEqual(db.calls[0].params, ['skipped', '7']);
    assert.deepEqual(i.out.updates[0].components[0].components.map((c) => [c.label, c.disabled]), [['Ship #7', true], ['Skipped #7', true]]);
});

test('double press: affectedRows 0 says already decided and does not update the message', async () => {
    const db = fakeDb({ affectedRows: 0, status: 'approved' });
    const i = fakeInteraction('autofix:skip:7');
    await handleAutofixButton(i, { db, ownerId: OWNER });
    assert.equal(i.out.replies[0].content, 'Already decided (approved).');
    assert.equal(i.out.replies[0].flags, 64);
    assert.equal(i.out.updates.length, 0);
});

test('malformed ids are ignored', async () => {
    for (const id of ['autofix:ship:', 'autofix:ship:1x', 'autofix:nuke:3', 'autofix:ship:3:4', 'xautofix:ship:3']) {
        const db = fakeDb();
        const i = fakeInteraction(id);
        await handleAutofixButton(i, { db, ownerId: OWNER });
        assert.equal(db.calls.length, 0, id);
        assert.equal(i.out.replies.length + i.out.updates.length, 0, id);
    }
});
