import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { isPrivateTextPath } from '../core/command-registration.js';
import { featureForCommand } from '../core/feature-config-spec.js';

const { default: cmd, _setDeps } = await import('../commands/community/redeems.js');

const REWARDS = [
    { reward_id: 'r-song', title: 'Song Request', kind: 'custom', total: 40, last_at: new Date('2026-12-01T00:00:00Z') },
    { reward_id: 'r-hydrate', title: 'Hydrate!', kind: 'custom', total: 12, last_at: new Date('2026-12-02T00:00:00Z') },
];

function makeCounts() {
    const c = {
        calls: [],
        async rewards(...a) { c.calls.push(['rewards', ...a]); return REWARDS; },
        async byViewer(...a) { c.calls.push(['byViewer', ...a]); return { total: 7, viewers: [
            { user_id: '1', login: 'maple', display_name: '**Maple**', count: 4, last_at: new Date('2026-12-05T10:00:00Z') },
            { user_id: '2', login: 'oak', display_name: 'Oak', count: 1, last_at: new Date('2026-12-04T10:00:00Z') },
        ] }; },
        async forViewer(...a) { c.calls.push(['forViewer', ...a]); return a[2]?.rewardId
            ? [{ reward_id: a[2].rewardId, title: 'Song Request', count: 3, last_at: new Date('2026-12-05T10:00:00Z') }]
            : [{ reward_id: 'r-song', title: 'Song Request', count: 3, last_at: new Date('2026-12-05T10:00:00Z') }]; },
        async idForLogin(...a) { c.calls.push(['idForLogin', ...a]); return '222'; },
    };
    return c;
}
const dataCalls = (c) => c.calls.filter(([n]) => n === 'byViewer' || n === 'forViewer' || n === 'idForLogin');

function fakeInteraction({ staff = false, strings = {}, ints = {}, users = {}, userId = '900000000000000001', focused = '' } = {}) {
    const i = {
        guildId: '800000000000000001', guild: { ownerId: '900000000000000009' }, user: { id: userId, username: 'me' },
        memberPermissions: { has: (p) => staff && p === PermissionFlagsBits.ManageGuild },
        options: { getString: (k) => strings[k] ?? null, getInteger: (k) => ints[k] ?? null, getUser: (k) => users[k] ?? null, getFocused: () => focused },
        replied: null, deferred: null, responded: null, inGuild: () => true,
        async deferReply(r) { i.deferred = r; },
        async reply(r) { i.replied = r; },
        async editReply(r) { if (!i.deferred) throw new Error('editReply before deferReply'); i.replied = r; },
        async respond(r) { i.responded = r; },
    };
    return i;
}
const setup = (over = {}) => {
    const counts = makeCounts();
    _setDeps({ broadcasterForGuild: async () => ({ id: 'B', login: 'maple' }), linkedTwitch: async () => ({ id: '111', login: 'me' }), counts, ...over });
    return counts;
};

test('/redeems: a member who is not staff cannot look up someone else', async () => {
    const counts = setup();
    const i = fakeInteraction({ staff: false, strings: { reward: 'song', twitch: 'someoneelse' } });
    await cmd.execute(i);
    assert.match(i.replied.content, /Only server staff/);
    assert.equal(i.deferred.flags, MessageFlags.Ephemeral);
    assert.equal(dataCalls(counts).length, 0);
    const j = fakeInteraction({ staff: false, users: { member: { id: '900000000000000002', username: 'x' } } });
    await cmd.execute(j);
    assert.match(j.replied.content, /Only server staff/);
    assert.equal(dataCalls(counts).length, 0);
});

test('staff + reward -> top viewers embed, escaped, private, no mentions', async () => {
    const counts = setup();
    const i = fakeInteraction({ staff: true, strings: { reward: 'song' }, ints: { period: 90 } });
    await cmd.execute(i);
    const e = i.replied.embeds[0].toJSON();
    assert.equal(i.deferred.flags, MessageFlags.Ephemeral);
    assert.deepEqual(i.replied.allowedMentions, { parse: [] });
    assert.equal(e.title, 'Song Request');
    assert.match(e.description, /1\. \*\*\\\*\\\*Maple\\\*\\\*\*\*: 4 times \(last <t:\d+:R>\)/);
    assert.match(e.description, /2\. \*\*Oak\*\*: 1 time \(last/);
    assert.equal(e.footer.text, 'Last 90 days · Counting started when the channel was connected · Refunded ones are not counted');
    const by = counts.calls.find(([n]) => n === 'byViewer');
    assert.deepEqual([by[1], by[2], by[3].days, by[3].limit], ['B', 'r-song', 90, 15]);
});

test('the Twitch channel owner counts as staff', async () => {
    setup({ linkedTwitch: async () => ({ id: 'B', login: 'maple' }) });
    const i = fakeInteraction({ staff: false, strings: { reward: 'r-song' } });
    await cmd.execute(i);
    assert.ok(i.replied.embeds, 'top list');
});

test('member + reward -> own count; no reward -> own top 5', async () => {
    const counts = setup();
    const i = fakeInteraction({ strings: { reward: 'Song Request' } });
    await cmd.execute(i);
    assert.match(i.replied.content, /You redeemed \*\*Song Request\*\* 3 times in the last 365 days \(last <t:\d+:R>\)/);
    assert.equal(i.deferred.flags, MessageFlags.Ephemeral);
    const fv = counts.calls.find(([n]) => n === 'forViewer');
    assert.deepEqual(fv[2], { userId: '111', login: 'me' });
    const j = fakeInteraction({});
    await cmd.execute(j);
    const e = j.replied.embeds[0].toJSON();
    assert.equal(e.title, 'Your top rewards');
    assert.match(e.description, /1\. \*\*Song Request\*\*: 3 times/);
    assert.equal(counts.calls.filter(([n]) => n === 'forViewer').at(-1)[3].limit, 5);
});

test('staff can look up another viewer by Twitch name or by member', async () => {
    const counts = setup();
    const i = fakeInteraction({ staff: true, strings: { twitch: '@SomeOne' } });
    await cmd.execute(i);
    assert.equal(counts.calls.find(([n]) => n === 'idForLogin')[2], 'someone');
    assert.deepEqual(counts.calls.find(([n]) => n === 'forViewer')[2], { userId: '222', login: 'someone' });
    assert.match(i.replied.embeds[0].toJSON().title, /someone/);
    const c2 = setup({ linkedTwitch: async (id) => (id === '900000000000000002' ? { id: '555', login: 'pal' } : { id: '111', login: 'me' }) });
    const j = fakeInteraction({ staff: true, strings: { reward: 'hydrate' }, users: { member: { id: '900000000000000002', username: 'pal_d' } } });
    await cmd.execute(j);
    assert.deepEqual(c2.calls.find(([n]) => n === 'forViewer')[2], { userId: '555', login: 'pal' });
    assert.equal(c2.calls.find(([n]) => n === 'forViewer')[3].rewardId, 'r-hydrate');
    assert.match(j.replied.content, /\*\*pal\*\* redeemed \*\*Hydrate!\*\*/);
});

test('no channel connected; not linked; unknown reward', async () => {
    setup({ broadcasterForGuild: async () => null });
    const a = fakeInteraction({ staff: true });
    await cmd.execute(a);
    assert.equal(a.replied.content, 'This server has no Twitch channel connected.');
    assert.equal(a.deferred.flags, MessageFlags.Ephemeral);
    const prevUrl = process.env.DASHBOARD_URL;
    process.env.DASHBOARD_URL = 'https://dash.example/';
    setup({ linkedTwitch: async () => null });
    const b = fakeInteraction({});
    await cmd.execute(b);
    assert.equal(b.replied.content, 'Link your Twitch account first: https://dash.example/auth/twitch/link?guildId=800000000000000001');
    if (prevUrl === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = prevUrl;
    const c = fakeInteraction({ staff: true, strings: { reward: 'zzzz nothing' } });
    await cmd.execute(c);
    assert.match(c.replied.content, /No reward matches/);
    assert.equal(c.deferred.flags, MessageFlags.Ephemeral);
});

test('a member with no linked Twitch who names a Twitch login (maybe their own) is told to link first; another member is still refused', async () => {
    const prevUrl = process.env.DASHBOARD_URL;
    process.env.DASHBOARD_URL = 'https://dash.example';
    try {
        const counts = setup({ linkedTwitch: async () => null });
        const i = fakeInteraction({ strings: { reward: 'song', twitch: 'MyOwnName' } });
        await cmd.execute(i);
        assert.equal(i.replied.content, 'Link your Twitch account first: https://dash.example/auth/twitch/link?guildId=800000000000000001');
        assert.equal(i.deferred.flags, MessageFlags.Ephemeral);
        assert.equal(dataCalls(counts).length, 0, 'nothing is looked up');
        const j = fakeInteraction({ users: { member: { id: '900000000000000002', username: 'x' } } });
        await cmd.execute(j);
        assert.match(j.replied.content, /Only server staff/, 'naming another member is still staff only');
        // Linked, naming someone else: still refused for non-staff.
        setup();
        const k = fakeInteraction({ strings: { twitch: 'someoneelse' } });
        await cmd.execute(k);
        assert.match(k.replied.content, /Only server staff/);
    } finally { if (prevUrl === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = prevUrl; }
});

test('a member can look up their own linked login, or themselves as member; a foreign reward id is not a match', async () => {
    const counts = setup();
    const i = fakeInteraction({ strings: { twitch: '@Me' } });
    await cmd.execute(i);
    assert.deepEqual(counts.calls.find(([n]) => n === 'forViewer')[2], { userId: '111', login: 'me' });
    assert.ok(!counts.calls.some(([n]) => n === 'idForLogin'));
    assert.ok(i.replied.embeds, 'own top rewards');
    const j = fakeInteraction({ users: { member: { id: '900000000000000001', username: 'me' } } });
    await cmd.execute(j);
    assert.deepEqual(counts.calls.filter(([n]) => n === 'forViewer').at(-1)[2], { userId: '111', login: 'me' });
    const k = fakeInteraction({ strings: { reward: 'id-from-another-channel' } });
    await cmd.execute(k);
    assert.match(k.replied.content, /No reward matches/);
});

test('the server owner id is handed to broadcasterForGuild', async () => {
    let seen;
    setup({ broadcasterForGuild: async (g, o) => { seen = [g, o]; return null; } });
    await cmd.execute(fakeInteraction({}));
    assert.deepEqual(seen, ['800000000000000001', { ownerDiscordId: '900000000000000009' }]);
});

test('autocomplete: <=25 choices, names <=100, value is the reward id', async () => {
    const many = Array.from({ length: 40 }, (_, n) => ({ reward_id: `id${n}`, title: `Reward ${n} ${'x'.repeat(120)}`, total: n }));
    setup({ counts: { rewards: async () => many } });
    const i = fakeInteraction({ focused: 'reward' });
    await cmd.autocomplete(i);
    assert.equal(i.responded.length, 25);
    assert.ok(i.responded.every((c) => c.name.length <= 100 && /^id\d+$/.test(c.value)));
    setup({ counts: { rewards: async () => REWARDS } });
    const j = fakeInteraction({ focused: 'hydr' });
    await cmd.autocomplete(j);
    assert.deepEqual(j.responded, [{ name: 'Hydrate! (12)', value: 'r-hydrate' }]);
    setup({ broadcasterForGuild: async () => { throw new Error('db down'); } });
    const k = fakeInteraction({ focused: '' });
    await cmd.autocomplete(k);
    assert.deepEqual(k.responded, []);
});

test('registered as slash, private as text, not feature-gated', () => {
    const j = cmd.data.toJSON();
    assert.equal(j.dm_permission, false);
    assert.ok(!j.default_member_permissions);
    assert.deepEqual(j.options.map((o) => [o.name, o.required ?? false]), [['reward', false], ['member', false], ['twitch', false], ['period', false]]);
    assert.equal(j.options[0].autocomplete, true);
    assert.equal(j.options[2].max_length, 25);
    assert.deepEqual(j.options[3].choices.map((c) => c.value), [30, 90, 365]);
    assert.equal(cmd.category, 'community');
    assert.ok(isPrivateTextPath('redeems'));
    assert.equal(featureForCommand('redeems'), null);
});
