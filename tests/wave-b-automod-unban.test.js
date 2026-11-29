import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutomodQueue, normaliseAutomodUpdate, HELD_TTL_MS } from '../core/stream-bot/moderation/automod-queue.js';
import { createTwitchMod, words, MOD_SCOPES } from '../core/stream-bot/moderation/twitch-mod.js';

/*
 * Wave B AutoMod queue (gap #7) and unban requests (gap #35): the held-message queue with Allow / Deny and auto-deny, the EventSub
 * update converter, and the Helix calls (against a fake helix.call; nothing reaches Twitch).
 */
let clock = 1_000_000;
const now = () => clock;
const held = (id, text, user = { id: '5', login: 'viewer5', name: 'Viewer5', roles: [] }) => ({ platform: 'twitch', type: 'automod.held', channelId: '900', user, message: text, metadata: { messageId: id, category: 'swearing', level: 2 } });

test('held messages wait with their details, oldest first, and drop after 10 minutes', async () => {
    clock = 1_000_000;
    const q = createAutomodQueue({ decide: async () => {}, now });
    await q.onHeld({ id: 1 }, held('a', 'first'));
    clock += 1000;
    await q.onHeld({ id: 1 }, held('b', 'second'));
    assert.deepEqual(q.list(1).map((h) => h.messageId), ['a', 'b']);
    assert.equal(q.list(1)[0].category, 'swearing');
    assert.equal(q.count(2), 0, 'per profile');
    clock += HELD_TTL_MS + 1;
    assert.equal(q.count(1), 0);
    assert.equal((await q.onHeld({ id: 1 }, { ...held('k', 'x'), platform: 'kick' })), null, 'Twitch only');
});

test('Allow and Deny call Twitch once and log it; a message no longer waiting says so', async () => {
    const calls = [];
    const logged = [];
    const q = createAutomodQueue({ decide: async (pid, id, allow) => calls.push([pid, id, allow]), log: { add: async (pid, r) => logged.push(r) }, now });
    await q.onHeld({ id: 1 }, held('a', 'hello'));
    assert.deepEqual(await q.resolve({ id: 1 }, 'a', true, { actor: 'me' }), { ok: true });
    assert.deepEqual(calls, [[1, 'a', true]]);
    assert.equal(logged[0].action, 'allow');
    assert.equal((await q.resolve({ id: 1 }, 'a', false)).ok, false);
    const failing = createAutomodQueue({ decide: async () => { throw Object.assign(new Error('Twitch says no'), { status: 400 }); }, now });
    await failing.onHeld({ id: 1 }, held('z', 'x'));
    assert.equal((await failing.resolve({ id: 1 }, 'z', true)).ok, false);
    assert.equal(failing.count(1), 0, 'Twitch no longer knows it: dropped');
});

test('auto-deny: only when switched on and when the channel\'s own filters would remove it', async () => {
    const calls = [];
    const q = createAutomodQueue({ decide: async (pid, id, allow) => calls.push([id, allow]), filtersFor: async () => ({ settings: { words: 'badword' }, channel: 'maple' }), now });
    assert.deepEqual(await q.onHeld({ id: 1 }, held('a', 'a badword here'), { autoDeny: true }), { autoDenied: true, rule: 'words' });
    assert.deepEqual(calls, [['a', false]]);
    assert.deepEqual(await q.onHeld({ id: 1 }, held('b', 'harmless'), { autoDeny: true }), { queued: true });
    assert.deepEqual(await q.onHeld({ id: 1 }, held('c', 'a badword'), { autoDeny: false }), { queued: true }, 'off: it waits');
    assert.deepEqual(calls, [['a', false]]);
});

test('resolved elsewhere (EventSub automod.message.update): the converter and the queue drop it', async () => {
    const ev = normaliseAutomodUpdate('automod.message.update', { broadcaster_user_id: '900', message_id: 'abc', status: 'Approved', user_id: '5', user_login: 'v' });
    assert.equal(ev.type, 'automod.resolved');
    assert.equal(ev.metadata.status, 'approved');
    assert.equal(normaliseAutomodUpdate('channel.follow', {}), null);
    const q = createAutomodQueue({ decide: async () => {}, now });
    await q.onHeld({ id: 1 }, held('abc', 'x'));
    q.onResolved(1, 'abc');
    assert.equal(q.count(1), 0);
});

function fakeHelix(reply = {}) {
    const calls = [];
    return {
        calls,
        call: async (pid, method, path, o = {}) => {
            const me = { userId: '900' };
            calls.push({ method, path, query: typeof o.query === 'function' ? o.query(me) : o.query || null, body: typeof o.body === 'function' ? o.body(me) : o.body || null, need: o.need || [] });
            return { data: reply[`${method} ${path.split('?')[0]}`] || null, me };
        },
    };
}

test('Helix: AutoMod allow / deny, unban requests list and resolve, chat settings, Shield Mode, AutoMod level, blocked terms', async () => {
    const h = fakeHelix({
        'GET /moderation/unban_requests': { data: [{ id: 'r1', user_id: '5', user_login: 'viewer5', user_name: 'Viewer5', text: 'sorry', status: 'pending', created_at: '2026-11-22T10:00:00Z' }] },
        'GET /moderation/automod/settings': { data: [{ overall_level: 2 }] },
        'POST /moderation/blocked_terms': { data: [{ id: 'term-9' }] },
        'GET /clips': { data: [{ id: 'Slug-1', broadcaster_name: 'MapleHollow_TV' }] },
    });
    const t = createTwitchMod({ helix: h });
    await t.automodMessage(7, 'msg-1', false);
    assert.deepEqual(h.calls[0], { method: 'POST', path: '/moderation/automod/message', query: null, body: { user_id: '900', msg_id: 'msg-1', action: 'DENY' }, need: [MOD_SCOPES.automod] });
    const list = await t.unbanRequests(7, { status: 'pending' });
    assert.equal(list[0].user.login, 'viewer5');
    assert.deepEqual(h.calls[1].need, ['moderator:read:unban_requests']);
    await t.resolveUnbanRequest(7, 'r1', true, 'welcome back');
    assert.deepEqual(h.calls[2].query, { broadcaster_id: '900', moderator_id: '900', unban_request_id: 'r1', status: 'approved', resolution_text: 'welcome back' });
    assert.deepEqual(h.calls[2].need, ['moderator:manage:unban_requests']);
    await t.chatSettings(7, { slow_mode: true });
    await t.shield(7, true);
    assert.equal(await t.automodLevelNow(7), 2);
    await t.setAutomodLevel(7, 9);
    assert.deepEqual(h.calls.at(-1).body, { overall_level: 4 });
    assert.equal(await t.addBlockedTerm(7, 'free followers'), 'term-9');
    await t.removeBlockedTerm(7, 'term-9');
    assert.deepEqual(h.calls.at(-1).query.id, 'term-9');
    assert.deepEqual(await t.clipOwners(7, ['Slug-1']), { 'Slug-1': 'maplehollow_tv' });
    await assert.rejects(t.automodMessage(7, 'bad id!', true));
    await assert.rejects(t.unban(7, 'abc'));
});

test('a missing scope becomes "Reconnect Twitch to enable …"', () => {
    assert.equal(words({ code: 'missing_scope', missing: ['moderator:manage:unban_requests'] }), 'Reconnect Twitch to enable unban requests.');
    assert.equal(words({ code: 'missing_scope', missing: ['moderator:manage:automod_settings'] }), 'Reconnect Twitch to enable AutoMod level changes in a lockdown.');
    assert.match(words({ code: 'no_grant' }), /Connect Twitch/);
    assert.equal(words(new Error('Twitch answered HTTP 500')), 'Twitch answered HTTP 500');
});
