// An auto-track mapping's ping role (migration 553, core/auto-track-ping.js): automatic subscriptions with no ping of
// their own ping their mapping's role; hand-added and team subscriptions keep exactly what staff set.
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizePingRole, autoTrackOptionUpdates } from '../core/auto-track-rules.js';
import { loadAutoTrackPings, autoTrackPingFor, applyAutoTrackPings } from '../core/auto-track-ping.js';

const G = '910000000000000101', G2 = '910000000000000102';
const CH = '940000000000000101', CH2 = '940000000000000102';
const ROLE = '950000000000000101', ROLE2 = '950000000000000102', OWN = '950000000000000103';
const pings = new Map([[G, [{ channelId: CH2, roleId: ROLE2 }, { channelId: CH, roleId: ROLE }]]]);
const sub = (o = {}) => ({ guild_id: G, sub_channel_id: CH, explicit_channel_id: CH, ping_role_id: null, team_subscription_id: null, tracking_origin: 'member', ...o });

test('normalizePingRole: a role id or everyone; anything else is no ping', () => {
    assert.equal(normalizePingRole(ROLE), ROLE);
    assert.equal(normalizePingRole(` ${ROLE} `), ROLE);
    assert.equal(normalizePingRole('everyone'), 'everyone');
    for (const v of [null, undefined, '', 'here', '@everyone', '<@&1>', '12', 'abc']) assert.equal(normalizePingRole(v), null, String(v));
});

test('the dashboard\'s ping role is written only when sent, and cleaned', () => {
    assert.deepEqual(autoTrackOptionUpdates({}), { columns: [], values: [] });
    assert.deepEqual(autoTrackOptionUpdates({ ping_role_id: ROLE }), { columns: ['ping_role_id = ?'], values: [ROLE] });
    assert.deepEqual(autoTrackOptionUpdates({ ping_role_id: null }), { columns: ['ping_role_id = ?'], values: [null] });
    assert.deepEqual(autoTrackOptionUpdates({ ping_role_id: '<script>' }), { columns: ['ping_role_id = ?'], values: [null] });
});

test('an automatic subscription pings the mapping of its channel, else the server\'s first that pings', () => {
    assert.equal(autoTrackPingFor(sub(), pings), ROLE);
    assert.equal(autoTrackPingFor(sub({ explicit_channel_id: null, sub_channel_id: CH2 }), pings), ROLE2, 'server default channel');
    assert.equal(autoTrackPingFor(sub({ explicit_channel_id: '940000000000000199', sub_channel_id: '940000000000000199' }), pings), ROLE2);
    assert.equal(autoTrackPingFor(sub({ guild_id: G2 }), pings), null, 'no mapping pings there');
    assert.equal(autoTrackPingFor(sub(), new Map()), null);
});

test('its own ping, a hand-added or a team subscription is left alone', () => {
    assert.equal(autoTrackPingFor(sub({ ping_role_id: OWN }), pings), null);
    for (const origin of ['external', 'unknown', undefined, null]) assert.equal(autoTrackPingFor(sub({ tracking_origin: origin }), pings), null, String(origin));
    assert.equal(autoTrackPingFor(sub({ team_subscription_id: 7 }), pings), null);
    const subs = [sub(), sub({ ping_role_id: OWN }), sub({ tracking_origin: 'external' })];
    assert.equal(applyAutoTrackPings(subs, pings), 1);
    assert.deepEqual(subs.map(s => s.ping_role_id), [ROLE, OWN, null]);
});

test('loadAutoTrackPings: grouped by server in mapping order, bad values dropped, a missing column or error changes nothing', async () => {
    const seen = [];
    const conn = (rows) => ({ query: async (q, p) => { seen.push({ q, p }); return [rows]; } });
    const map = await loadAutoTrackPings(conn([
        { guild_id: G, announcement_channel_id: CH, ping_role_id: ROLE },
        { guild_id: G, announcement_channel_id: CH2, ping_role_id: 'nonsense' },
        { guild_id: G2, announcement_channel_id: CH2, ping_role_id: 'everyone' },
    ]), [G, G2]);
    assert.deepEqual([...map], [[G, [{ channelId: CH, roleId: ROLE }]], [G2, [{ channelId: CH2, roleId: 'everyone' }]]]);
    assert.match(seen[0].q, /enabled = 1 AND ping_role_id IS NOT NULL AND guild_id IN \(\?\) ORDER BY auto_id/);
    assert.deepEqual(seen[0].p, [[G, G2]]);

    seen.length = 0;
    assert.equal((await loadAutoTrackPings(conn([]), [])).size, 0);
    assert.equal(seen.length, 0, 'a targeted read with no servers asks nothing');
    await loadAutoTrackPings(conn([]), null);
    assert.deepEqual(seen[0].p, [], 'every server');

    for (const code of ['ER_BAD_FIELD_ERROR', 'PROTOCOL_CONNECTION_LOST']) {
        const failing = { query: async () => { const e = new Error(code); e.code = code; throw e; } };
        assert.equal((await loadAutoTrackPings(failing, [G])).size, 0, code);
    }
});

test('wiring: the announcer reads tracking_origin and applies the mapping pings; migration 553 adds the column', () => {
    const sm = fs.readFileSync(new URL('../core/stream-manager.js', import.meta.url), 'utf8');
    assert.match(sm, /sub\.ping_role_id, sub\.tracking_origin,/);
    const apply = sm.indexOf('applyAutoTrackPings(subscriptions, await loadAutoTrackPings(connection, subGuildIds))');
    assert.ok(apply > 0 && apply < sm.indexOf('return { subscriptions, teamsMap, guildsMap }'));
    const mig = fs.readFileSync(new URL('../migrations/553_auto_track_ping_role.js', import.meta.url), 'utf8');
    assert.match(mig, /ALTER TABLE guild_streamer_auto_track ADD COLUMN ping_role_id VARCHAR\(20\) NULL DEFAULT NULL/);
});
