/*
 * "Change selected streamers" on the Streamers page (LIVE-4, 29 December 2026): the role chosen to be mentioned was saved as the live
 * role, so nobody was pinged and the streamers got the role instead. The window's own script and the real route run here.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ejs from 'ejs';
import { parseHTML } from 'linkedom';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
const { default: pool } = await import('../utils/db.js');
const { default: router } = await import('../dashboard/routes/features/streaming.js');

const G = '100000000000000001', CHANNEL = '100000000000000011', LIVE = '100000000000000021', PING = '100000000000000022';
const route = router.stack.find((l) => l.route?.path === '/:guildId/streaming/subscriptions/bulk-update').route.stack.at(-1).handle;
const template = fs.readFileSync(new URL('../dashboard/views/partials/manage/bulk-actions-modal.ejs', import.meta.url), 'utf8');

// The server's owner, and a server where the bot can give the role "Live now".
const user = { id: '100000000000000031' };
const guildObject = {
    id: G, ownerId: user.id, members: { me: { roles: { highest: { position: 9 } } }, fetch: async () => { throw new Error('not cached'); } },
    roles: { cache: new Map([[LIVE, { id: LIVE, name: 'Live now', position: 1, managed: false, editable: true, permissions: { has: () => false, bitfield: 0n } }]]) },
};

/** Send a body to the route; → { status, body, saved } with saved = the columns written. */
async function save(body) {
    let saved = null;
    pool.execute = async (sql, p) => {
        if (/^SELECT subscription_id/.test(sql)) return [[{ subscription_id: 1 }, { subscription_id: 2 }].filter((r) => p.includes(r.subscription_id))];
        const cols = sql.match(/SET (.*) WHERE/)[1].split(', ').map((c) => c.split(' ')[0]);
        saved = Object.fromEntries(cols.map((c, i) => [c, p[i]]));
        return [{ affectedRows: 2 }];
    };
    const out = { status: 200, body: null };
    await route({ body, guildId: G, params: { guildId: G }, user, guildObject }, { status(s) { out.status = s; return this; }, json(b) { out.body = b; } });
    return { ...out, saved };
}

/** Open the window, let `fill` tick and choose, press Apply; → the body the page sends. */
async function apply(fill) {
    const roles = [[LIVE, 'Live now'], [PING, 'Stream pings']];
    const roleOptions = (_sel, { empty = null } = {}) => (empty !== null ? `<option value="">${empty}</option>` : '') + roles.map(([id, name]) => `<option value="${id}">${name}</option>`).join('');
    const { document } = parseHTML(`<html><body>${ejs.render(template, { channels: [{ id: CHANNEL, name: 'streams' }], roleOptions })}</body></html>`);
    let sent = null;
    const window = { _bulkSelectedSubscriptionIds: [1, 2], location: { pathname: `/manage/${G}` } };
    vm.runInNewContext(document.querySelector('script').textContent, { document, window, location: { reload() {} }, setTimeout() {}, fetch: async (_url, o) => { sent = JSON.parse(o.body); return { ok: true, json: async () => ({ success: true, updatedCount: 2 }) }; } });
    fill((id, value) => {
        const box = document.getElementById(`bulk-apply-${id}`);
        const field = document.getElementById(`bulk-${id}-select`);
        assert.ok(field.hasAttribute('disabled'), 'off until ticked');
        box.checked = true;
        box.dispatchEvent(new (document.defaultView.Event)('change'));
        assert.ok([...field.querySelectorAll('option')].some((o) => o.getAttribute('value') === value), `${id} offers ${value || 'nothing'}`);
        Object.defineProperty(field, 'value', { value });
    });
    document.getElementById('execute-bulk-update').dispatchEvent(new (document.defaultView.Event)('click'));
    await new Promise((r) => setImmediate(r));
    return sent;
}

test('the ping role chosen in the window is saved as the ping role, the live role as the live role', async () => {
    const ping = await apply((tick) => tick('role', PING));
    assert.deepEqual((await save(ping)).saved, { ping_role_id: PING });

    const both = await apply((tick) => { tick('role', 'everyone'); tick('live-role', LIVE); });
    assert.deepEqual((await save(both)).saved, { ping_role_id: 'everyone', live_role_id: LIVE });

    const none = await apply((tick) => { tick('role', ''); tick('live-role', ''); });
    assert.deepEqual((await save(none)).saved, { ping_role_id: null, live_role_id: null });
});

test('a page that was open before this change pings too, and never hands the role out', async () => {
    assert.deepEqual((await save({ subscriptionIds: [1], role_to_mention: PING })).saved, { ping_role_id: PING });
});

test('only a role, and what was not ticked stays as it is', async () => {
    for (const bad of [{ ping_role_id: '<@&1>' }, { live_role_id: 'everyone' }, { live_role_id: G }, { ping_role_id: G }]) {
        const r = await save({ subscriptionIds: [1], ...bad });
        assert.deepEqual([r.status, r.saved], [400, null], JSON.stringify(bad));
    }
    assert.deepEqual((await save({ subscriptionIds: [1, 2], announcement_channel_id: CHANNEL })).saved, { announcement_channel_id: CHANNEL });
    assert.equal((await save({ subscriptionIds: [1, 3], ping_role_id: PING })).status, 403);
});
