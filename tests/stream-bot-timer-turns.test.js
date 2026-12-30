/*
 * Timers that take turns: one that cannot post (its automation is off or gone, it has no message) passes its turn on instead of
 * holding up the group; the pages say so; "Post now" posts one without waiting for what holds it back.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimerStore, fireTimer, timerProblem, timerView } from '../core/stream-bot/timers.js';
import { postNow } from '../core/stream-bot/timer-job.js';
import { runDueGroups } from '../core/stream-bot/channel-basics/timer-groups.js';
import { studioPage } from './fixtures/studio-page.js';

const timer = (id, o = {}) => ({ id, profile_id: 7, is_enabled: 1, name: `T${id}`, message: `message ${id}`, extra_messages: null, rotation: 'rotate', next_index: 0, interval_min: 30, only_live: 0, min_chat_lines: 0, automation_id: null, platforms: 'twitch', only_category: null, ...o });
const TW = { platform: 'twitch', channelId: '900000001', login: 'maple' };

function group(members, over = {}) {
    const g = { id: 1, profile_id: 7, interval_min: 15, min_chat_lines: 0, only_live: 0, platforms: 'twitch', rotation: 'rotate', next_index: 0, enabled: 1, posted: 0, ...over };
    const pool = { query: async (sql, p) => {
        if (/FROM `stream_bot_timer_groups` WHERE enabled = 1/.test(sql)) return [[{ ...g }]];
        if (/WHERE t.group_id = \?/.test(sql)) return [members];
        if (/^UPDATE `stream_bot_timer_groups` SET (last_sent_at = NOW\(\), )?next_index = \? WHERE id = \?/.test(sql)) { g.next_index = p[0]; if (/last_sent_at/.test(sql)) g.posted++; return [{ affectedRows: 1 }]; }
        throw new Error(sql);
    } };
    const said = [];
    /** One minute of the job. automations: { id: status }; refuse: ids the platform does not take. */
    const minute = async ({ automations = {}, refuse = [], live = true, rng } = {}) => {
        const fired = [];
        await runDueGroups({ pool, rng, fireRow: async (row) => { fired.push(row.id); return fireTimer(row, { targets: [TW], streamInfo: async () => ({ live }), render: async (t) => (t === '{empty}' ? '' : t),
            send: async ({ text }) => { if (refuse.includes(row.id)) return false; said.push(text); return true; }, runAutomation: async () => ({ status: automations[row.automation_id] || 'failed' }) }); } });
        return fired;
    };
    return { g, said, minute };
}

test('a timer whose automation is off or gone, or that has nothing to say, passes its turn to the next in the same minute', async () => {
    const x = group([timer(1, { automation_id: 50, message: '' }), timer(2, { automation_id: 51, message: '' }), timer(3, { message: '' }), timer(4, { message: '{empty}' }), timer(5)]);
    assert.deepEqual(await x.minute({ automations: { 50: 'skipped' } }), [1, 2, 3, 4, 5]);
    assert.deepEqual([x.said, x.g.posted, x.g.next_index], [['message 5'], 1, 0]);
    const on = group([timer(1, { automation_id: 50, message: '' }), timer(5)]);
    assert.deepEqual(await on.minute({ automations: { 50: 'running' } }), [1], 'an automation that runs is a turn');
    assert.deepEqual([on.g.posted, on.g.next_index], [1, 1]);
});

test('a message the platform refuses leaves the next minute to the next timer; waiting for the stream or for chat keeps the turn', async () => {
    const x = group([timer(1), timer(2)]);
    assert.deepEqual(await x.minute({ refuse: [1] }), [1], 'one try a minute: no burst of refused messages');
    assert.deepEqual([x.g.posted, x.g.next_index], [0, 1]);
    assert.deepEqual(await x.minute({ refuse: [1] }), [2]); assert.deepEqual([x.said, x.g.posted], [['message 2'], 1]);
    const held = group([timer(1), timer(2)], { only_live: 1 });
    assert.deepEqual(await held.minute({ live: false }), [1]);
    assert.deepEqual([held.g.posted, held.g.next_index], [0, 0], 'not live: the same timer\'s turn when the stream starts');
});

test('at random, a timer that cannot post is not picked again in the same minute; a group where none can posts nothing', async () => {
    const x = group([timer(1, { automation_id: 50, message: '' }), timer(2)], { rotation: 'random' });
    assert.deepEqual(await x.minute({ rng: () => 0 }), [1, 2]); assert.deepEqual(x.said, ['message 2']);
    const none = group([timer(1, { message: '' }), timer(2, { message: '' })]);
    assert.deepEqual(await none.minute(), [1, 2]); assert.equal(none.g.posted, 0);
});

test('why a timer does nothing, in words', () => {
    const p = (t, a) => timerProblem(timerView(t), a);
    assert.equal(p(timer(1)), null); assert.equal(p(timer(1, { automation_id: 5, message: '' }), [{ id: 5, enabled: true }]), null);
    assert.match(p(timer(1, { automation_id: 5, message: '' }), [{ id: 5, enabled: false }]), /switched off/);
    assert.match(p(timer(1, { automation_id: 5, message: '' }), []), /was deleted/); assert.match(p(timer(1, { message: '' })), /no message/);
});

test('a timer made on the Kick page says that it waits for Kick Defender; a stream bot timer never does', async () => {
    let on = 0;
    // Like a database: a column comes back only when the query asks for it.
    const query = async (sql) => [/FROM `tokes_channels`/.test(sql) ? [{ id: 2 }] : /JOIN `tokes_channels` c/.test(sql) ? [timer(6, { profile_id: null, channel_id: 2, c_platform: 'kick', c_channel_id: '800000001', ...(/c\.defender_enabled/.test(sql) ? { defender_enabled: on } : {}) })] : [timer(1)]];
    const store = createTimerStore({ db: { query } });
    const why = async () => { const { own, kick } = await store.listForProfile(7, ['800000001']); return [...own, ...kick, await store.getForProfile(7, 6, ['800000001'])].map((r) => timerProblem(timerView(r))); };
    const off = await why();
    assert.equal(off[0], null); assert.match(off[1], /only while Kick Defender is on, and it is off/); assert.equal(off[2], off[1]);
    on = 1; assert.deepEqual(await why(), [null, null, null]);
});

test('Post now posts whatever the timer waits for, counts as its post, and says what is wrong when it cannot', async () => {
    const marked = []; const said = []; const ran = [];
    const store = { markSent: async (id, i) => marked.push([id, i]) };
    const sb = (o = {}) => ({ store: { getProfile: async () => ({ id: 7, enabled: true }), getAutomation: async () => o.automation || null, listAutomations: async () => (o.automation ? [o.automation] : []) }, youtube: null,
        io: { channelsFor: async () => o.channels || [{ platform: 'twitch', platform_user_id: '900000001', login: 'maple' }], sendChat: async (m) => { if (o.refuse) return { ok: false, error: 'no' }; said.push([m.platform, m.text]); return { ok: true }; } },
        streamInfo: { get: async () => ({ live: false }) }, render: async (t) => t, engine: { runAutomation: async (p, a, ev, opts) => ran.push([a.id, opts.manual]) } });
    const waiting = timer(3, { only_live: 1, min_chat_lines: 50, only_category: 'Fortnite', extra_messages: '["second"]' });
    assert.deepEqual(await postNow(waiting, { sb: sb(), store }), { ok: true, message: 'Posted.' });
    assert.deepEqual([said, marked], [[['twitch', 'message 3']], [[3, 1]]]);
    assert.equal((await postNow(timer(4, { automation_id: 5, message: '' }), { sb: sb({ automation: { id: 5, enabled: true, trigger_type: 'chat' } }), store })).message, 'Its automation is running.');
    assert.deepEqual(ran, [[5, true]]);
    for (const [t, o, why] of [[timer(4, { automation_id: 5, message: '' }), { automation: { id: 5, enabled: false } }, /switched off/], [timer(4), { refuse: true }, /not accepted/], [timer(4), { channels: [] }, /no linked channel/]]) {
        const r = await postNow(t, { sb: sb(o), store }); assert.equal(r.ok, false); assert.match(r.error, why);
    }
    assert.equal(marked.length, 2);
    const kick = []; await postNow(timer(6, { profile_id: null, channel_id: 2, c_channel_id: '800000001', channel_name: 'maple' }), { sb: null, store, sendKick: async (c, t) => { kick.push([c, t]); return true; } });
    assert.deepEqual(kick, [['800000001', 'message 6']], 'a Kick channel page timer posts on its own channel');
});

test('the Timers page marks a timer that does nothing and has Post now; its groups say which ones are left out and which do not post at all', async () => {
    const off = 'The automation it runs is switched off, so it does nothing.';
    const own = [{ ...timerView(timer(1)), automationName: null, problem: null }, { ...timerView(timer(2, { automation_id: 5, message: '' })), automationName: 'Hydrate', problem: off },
        { ...timerView(timer(3)), automationName: null, problem: null }, { ...timerView(timer(4)), automationName: null, problem: null }];
    const group = (id, name, timerIds, over = {}) => ({ id, name, intervalMin: 15, minChatLines: 0, onlyLive: false, platforms: 'all', rotation: 'rotate', enabled: true, timerIds, ...over });
    const saved = group(1, 'Socials', [1, 4], { intervalMin: 20 });
    const inGroups = own.map((t) => ({ ...t, groupId: { 1: 1, 2: 1, 3: 2 }[t.id] ?? null }));   // as the API gives them
    const p = await studioPage('stream-bot/timers', { scripts: ['stream-bot-timers.js', 'studio-web/common.js', 'studio-web/timers.js'],
        locals: { own, kick: [], linked: [{ platform: 'twitch', login: 'maple' }], schemaReady: true, youtube: null, pageData: { own, kick: [], automations: [], limits: {}, linkedPlatforms: ['twitch'] } },
        api: { 'POST /stream/bot/api/timers/1/post': { message: 'Posted.' }, 'POST /stream/bot/api/timers/2/post': { status: 409, error: off },
            'GET /stream/bot/api/basics/timers': { ready: true, timers: inGroups, where: { all: 'Twitch and Kick' }, groups: [group(1, 'Socials', [1, 2]), group(2, 'Old', [3], { enabled: false })] },
            'PUT /stream/bot/api/basics/timer-groups/1': { groups: [saved], timers: inGroups, message: 'Saved.' } } });
    const row = (id) => p.all(`[data-edit-timer="${id}"]`)[0].closest('.cf-list-item');
    const note = (id) => row(id).querySelector('[data-group-note]')?.textContent ?? null;
    assert.equal(row(2).querySelector('.cf-status-line.is-warn').textContent.trim(), off);
    const buttons = p.all('[data-post-timer]');
    await p.click(buttons[0]); assert.equal(p.text('sb-timers-status'), 'Posted.'); assert.equal(buttons[0].disabled, false);
    await p.click(buttons[1]); assert.equal(p.text('sb-timers-status'), off);
    // the groups, on the same page
    assert.match(p.text('swg-list'), /Left out of the turns: T2\. The automation it runs is switched off/); assert.doesNotMatch(p.text('swg-list'), /Left out of the turns: T1/);
    assert.match(note(1), /^In the group "Socials": it takes its turn there, and the interval and options of the group count\.$/);
    assert.match(note(3), /^In the group "Old", which is switched off, so this timer does not post\.$/);
    assert.ok(row(3).querySelector('[data-group-note]').classList.contains('is-warn'));
    assert.equal(note(4), null, 'a timer on its own has no note');
    await p.click(p.all('#swg-list button').find((n) => n.textContent === 'Edit'));
    assert.deepEqual([p.$('swg-form').hidden, p.$('swg-name').value, p.all('#swg-timers input').map((n) => n.checked)], [false, 'Socials', [true, true, false, false]]);
    await p.submit('swg-form');
    assert.equal(p.calls.at(-1).url, '/stream/bot/api/basics/timer-groups/1');
    assert.deepEqual([p.$('swg-form').hidden, p.text('swg-said')], [true, 'Saved.']);
    assert.deepEqual([1, 2, 3, 4].map((id) => !!note(id)), [true, false, false, true], 'the notes follow what was saved');
});
