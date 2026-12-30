import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createActivityLog, detailOf, withActor, currentActor, actorFromRequest, activityActorMiddleware } from '../core/stream-bot/activity/log.js';
import { wrapStoreForActivity } from '../core/stream-bot/wave-h/index.js';

/* Wave H, gap #54: activity log entries, secret masking, the actor context and the store wrapper. No database. */

function fakeDb() {
    const rows = [];
    return {
        rows,
        async query(sql, p = []) {
            if (/^SELECT 1/.test(sql)) return [[{ 1: 1 }]];
            if (/^INSERT INTO/.test(sql)) { rows.push({ id: rows.length + 1, profile_id: p[0], actor_kind: p[1], actor_id: p[2], actor_name: p[3], area: p[4], action: p[5], target: p[6], detail: p[7], created_at: new Date() }); return [{}]; }
            if (/^SELECT id, actor_kind/.test(sql)) return [rows.filter((r) => r.profile_id === p[0] && (!/area = \?/.test(sql) || r.area === p[1])).slice().reverse()];
            throw new Error(sql);
        },
    };
}

test('entries need an actor, a known area and action; secrets are masked; only changed fields are kept', async () => {
    const db = fakeDb();
    const log = createActivityLog({ db });
    assert.equal(await log.record({ profileId: 7, area: 'commands', action: 'add', target: '!hug' }), false, 'no actor: not logged');
    assert.equal(await log.record({ profileId: 7, actor: { kind: 'owner', id: '1', name: 'Ann' }, area: 'nowhere', action: 'add' }), false);
    assert.equal(await log.record({ profileId: 7, actor: { kind: 'owner', id: '1', name: 'Ann' }, area: 'settings', action: 'set', target: 'relay',
        before: { enabled: false, webhookSecret: 'sh-1', keep: 1 }, after: { enabled: true, webhookSecret: 'sh-2', keep: 1, apiKey: 'cfk_x' } }), true);
    const d = JSON.parse(db.rows[0].detail);
    assert.deepEqual(d, { before: { enabled: false, webhookSecret: '(hidden)' }, after: { enabled: true, webhookSecret: '(hidden)', apiKey: '(hidden)' } });
    assert.ok(!db.rows[0].detail.includes('sh-1') && !db.rows[0].detail.includes('cfk_x'));
    const big = detailOf(undefined, { text: 'x'.repeat(10_000) });
    assert.ok(big.length < 1000);
    const list = await log.list(7, { area: 'settings' });
    assert.deepEqual([list[0].kind, list[0].actor, list[0].area, list[0].action, list[0].target], ['owner', 'Ann', 'settings', 'set', 'relay']);
});

test('the actor follows the request through awaits; editors are named as editors', async () => {
    assert.equal(currentActor(), null);
    await withActor({ kind: 'chat', id: 'twitch:1', name: 'mod' }, async () => {
        await new Promise((r) => setTimeout(r, 1));
        assert.deepEqual(currentActor(), { kind: 'chat', id: 'twitch:1', name: 'mod' });
    });
    assert.equal(currentActor(), null);
    assert.deepEqual(actorFromRequest({ user: { id: '5', username: 'ann' } }), { kind: 'owner', id: '5', name: 'ann' });
    assert.deepEqual(actorFromRequest({ user: { id: '5' }, cfEditor: { by: { id: '9', name: 'rowan' } } }), { kind: 'editor', id: '9', name: 'rowan' });
    assert.equal(actorFromRequest({}), null);
    let seen = null;
    activityActorMiddleware({ user: { id: '5', username: 'ann' } }, {}, () => { seen = currentActor(); });
    assert.equal(seen.kind, 'owner');
});

test('the store wrapper logs automation and settings changes with an actor, and nothing without one', async () => {
    const autos = new Map([[3, { id: 3, name: 'Hype', enabled: true }]]);
    const settings = { relayState: { n: 1 } };
    const store = {
        createAutomation: async (pid, a) => { autos.set(9, { id: 9, ...a }); return 9; },
        updateAutomation: async (pid, id, a) => { autos.set(id, { ...autos.get(id), ...a }); },
        setAutomationEnabled: async (pid, id, e) => { autos.get(id).enabled = e; },
        deleteAutomation: async (pid, id) => { autos.delete(id); },
        getAutomation: async (pid, id) => autos.get(id) || null,
        setSettingsKey: async (pid, k, v) => { settings[k] = v; },
        getSettingsKey: async (pid, k) => settings[k] ?? null,
    };
    const rec = [];
    wrapStoreForActivity(store, async (e) => { rec.push(e); return true; });
    wrapStoreForActivity(store, async () => { throw new Error('wrapped twice'); });
    await store.createAutomation(7, { name: 'Quiet' });
    assert.equal(rec.length, 0, 'no actor (a timer, a restart): nothing logged');
    await withActor({ kind: 'owner', id: '1', name: 'Ann' }, async () => {
        await store.createAutomation(7, { name: 'Raid thanks', actions: [{}, {}] });
        await store.updateAutomation(7, 3, { name: 'Hype 2' });
        await store.setAutomationEnabled(7, 3, false);
        await store.deleteAutomation(7, 3);
        await store.setSettingsKey(7, 'moderation', { caps: 50 });
        await store.setSettingsKey(7, 'moderation', { caps: 50 });
        await store.setSettingsKey(7, 'relayState', { n: 2 });
    });
    assert.deepEqual(rec.map((e) => [e.area, e.action, e.target]), [['automations', 'add', 'Raid thanks'], ['automations', 'edit', 'Hype 2'], ['automations', 'off', 'Hype 2'],
        ['automations', 'delete', 'Hype 2'], ['moderation', 'set', 'moderation']]);
});
