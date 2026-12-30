import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './fixtures/page-script.js';
import { registerConditionType, CONDITION_TYPES } from '../core/stream-bot/conditions.js';
import { controlConditions } from '../core/stream-bot/control/conditions.js';
import { ifChecks, validateActions } from '../core/stream-bot/actions.js';
import { createEngine } from '../core/stream-bot/engine.js';
import { catalog } from '../dashboard/services/stream-bot-view.js';

/*
 * "If ... then ... otherwise" and "Repeat while" can check everything a condition can (SBOT-42): live, category, a stored value, a follow
 * and so on, not only role, amount, text and event details. No database, no network.
 */
const now = { live: true, category: 'Celeste' };
const values = new Map([['channel:deaths', '3']]);
for (const def of controlConditions({ streamInfo: async (pid) => (pid === 7 ? { ...now, viewers: 12 } : null), variable: async (pid, ev, scope, key) => values.get(`${scope}:${key}`) ?? null,
    followedAt: async (pid, ev) => ({ known: true, at: ev.user?.id === '1' ? '2026-01-01T00:00:00Z' : null }) })) registerConditionType(def);

function engine() {
    const said = [];
    const store = { createRun: async () => 1, finishRun: async () => {}, touchAutomation: async () => {}, variableStore: { set: async (pid, owner, key, value) => { values.set(`channel:${key}`, String(value)); return { ok: true }; } } };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '9', login: 'maple' }], sendChat: async (m) => { said.push(m.text); return { ok: true }; } };
    const e = createEngine({ store, io, render: async (t) => t, sleep: async () => {} });
    const chat = (text) => ({ type: 'chat.send', platform: 'event', text });
    const run = async (check, ev = {}) => {
        said.length = 0;
        const v = validateActions([{ type: 'if', check, then: [chat('yes')], else: [chat('no')] }], {});
        assert.deepEqual(v.errors, []);
        const r = await e.runAutomation({ id: 7 }, { id: 1, name: 'x', trigger_type: 'chat', actions: v.value }, { platform: 'twitch', type: 'chat', channelId: '9', user: { id: '1', name: 'Wren', roles: [] }, message: 'hi', metadata: {}, ...ev }, { skipTrigger: true });
        return [said[0], r.steps[0].detail];
    };
    return { run, e, said, chat };
}

test('an If checks live, category, a stored value and a follow, as they are at that moment', async () => {
    const { run } = engine();
    assert.deepEqual(await run({ type: 'stream.live', state: 'live' }), ['yes', 'you are live: then']);
    now.live = false;
    assert.deepEqual(await run({ type: 'stream.live', state: 'live' }), ['no', 'you are offline: otherwise']);
    assert.equal((await run({ type: 'stream.category', op: 'eq', value: 'Hades|Celeste' }))[0], 'yes');
    assert.equal((await run({ type: 'variable.value', scope: 'channel', key: 'deaths', op: 'gt', value: '5' }))[0], 'no');
    assert.equal((await run({ type: 'follow.check', state: 'follows', days: 30 }))[0], 'yes');
    assert.equal((await run({ type: 'follow.check', state: 'follows', days: 0 }, { user: { id: '2', name: 'Pip', roles: [] } }))[0], 'no');
    assert.equal((await run({ type: 'role', roles: ['moderator'], mode: 'any' }))[0], 'no', 'the four it always had still work');
    assert.equal((await run({ type: 'metadata', path: 'args.none', op: 'eq', value: '' }))[0], 'yes');
});

test('a Repeat while looks again every round', async () => {
    const { e, said, chat } = engine();
    values.set('channel:left', '3');
    const v = validateActions([{ type: 'loop', mode: 'while', check: { type: 'variable.value', scope: 'channel', key: 'left', op: 'gt', value: '0' }, do: [chat('tick')] }], {});
    assert.equal(v.ok, true, v.errors.join());
    const count = async () => { said.length = 0; await e.runAutomation({ id: 7 }, { id: 1, name: 'x', trigger_type: 'chat', actions: v.value }, { platform: 'twitch', type: 'chat', user: null, metadata: {} }, { skipTrigger: true }); return said.length; };
    assert.equal(await count(), 50, 'true all the way: the most rounds there are');
    values.set('channel:left', '0');
    assert.equal(await count(), 0);
});

test('what an If may not check: the automation\'s own cooldown and rate limit, and anything unknown', () => {
    assert.deepEqual(CONDITION_TYPES.map((c) => c.type).filter((t) => !ifChecks().includes(t)), ['cooldown', 'rate_limit']);
    const errors = (check) => validateActions([{ type: 'if', check, then: [{ type: 'delay', seconds: 1 }], else: [] }], {}).errors;
    assert.match(errors({ type: 'cooldown', seconds: 5 })[0], /pick what to check/);
    assert.match(errors({ type: 'nope' })[0], /pick what to check/);
    assert.match(errors({ type: 'stream.category', op: 'eq', value: '' })[0], /enter the category/, 'its own rules are checked');
});

test('the editor offers them, with their fields and their defaults', async () => {
    const automation = { id: 5, name: 'Test', enabled: true, trigger_type: 'follow', trigger_config: {}, conditions: [], actions: [{ type: 'if', check: { type: 'role', roles: ['vip'], mode: 'any' }, then: [], else: [] }] };
    const p = await openPage({ view: 'stream-bot/automation-edit', scripts: ['stream-bot.js'], routes: { 'PUT /stream/bot/api/automations/5': { ok: true, warnings: [] } }, locals: { active: 'automations', pageTitle: 'Test', profile: { id: 7 }, automation,
        editorData: { automation, catalog: catalog({}), automations: [], guilds: [], guildChannels: {}, linkedPlatforms: [], atLimit: false, max: 2000, studio: null } } });
    const check = p.$$('#sb-actions label').find((l) => l.textContent === 'Check');
    const sel = p.$(`#${check.getAttribute('for')}`);
    const labels = [...sel.querySelectorAll('option')].map((o) => o.textContent);
    for (const l of ["The viewer's role", 'Only while live', 'Stored value', 'Follows the channel']) assert.ok(labels.includes(l), l);
    assert.equal(labels.some((l) => /Cooldown|Rate limit/.test(l)), false);
    await p.change(sel, 'stream.live');
    assert.ok(p.$$('#sb-actions label').some((l) => l.textContent === 'Run only while'));
    await p.submit(p.$('#sb-editor'));
    assert.deepEqual(p.fetched.at(-1).body.actions[0].check, { type: 'stream.live', state: 'live' });
});
