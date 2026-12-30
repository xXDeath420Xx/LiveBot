import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { LOG_ACTIONS, isOptInCategory } from '../core/log-actions.js';
import { logsSetupPlan } from '../core/logs-setup-plan.js';
import { logged, ANA, ME } from './fixtures/audit-entry.js';

/*
 * MKT-24: since October 2026 Discord keeps one audit entry when somebody reorders the roles or the channels. It is a log
 * line of its own now, with who did it, and off until a server switches it on.
 */

const [CHANNELS, ROLES] = [16, 33];
/** What the server's log channel gets when `by` reorders something. No target and no changes come with it, only how many moved. */
const move = (action, { by = ANA, reason = null, events = ['roleReorder', 'channelReorder'], ...o } = {}) =>
    logged({ action_type: action, user_id: by, options: { count: '3' }, ...(reason ? { reason } : {}) }, { events, ...o });

test('reordered roles and channels are one line each, with who did it', async () => {
    const [roles] = await move(ROLES, { reason: 'New team' });
    assert.equal(roles.title, 'Roles reordered');
    assert.deepEqual(roles.fields.map(f => [f.name, f.value]), [['Reordered By', `ana (${ANA})`], ['Reason', 'New team']]);
    const [channels] = await move(CHANNELS, { cached: false });
    assert.equal(channels.title, 'Channels reordered');
    assert.equal(channels.fields[0].value, `ana (${ANA})`, 'looked up when the bot does not have the person in memory');
});

test('it is off until a server switches it on, also where every event is logged', async () => {
    assert.ok(isOptInCategory('roleReorder') && isOptInCategory('channelReorder'));
    assert.deepEqual([...await move(ROLES, { events: ['roleUpdate', 'channelUpdate'] })], []);
    assert.deepEqual([...await move(ROLES, { events: null, savedAt: null })], []);
    assert.equal((await move(CHANNELS, { events: ['channelReorder'] })).length, 1);
    assert.deepEqual([...await move(ROLES, { events: ['channelReorder'] })], [], 'each has its own switch');
});

test('what the bot reorders itself is not logged', async () => {
    assert.deepEqual([...await move(CHANNELS, { by: ME })], []);
});

test('the setup of all logs puts them with the other role and channel logs', () => {
    assert.ok('roleReorder' in LOG_ACTIONS && 'channelReorder' in LOG_ACTIONS);
    const where = Object.fromEntries(logsSetupPlan().flatMap(g => g.categories.map(c => [c, g.name])));
    assert.deepEqual([where.roleReorder, where.channelReorder], ['cf-role-log', 'cf-channel-log']);
});
