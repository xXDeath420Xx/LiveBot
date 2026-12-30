import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuotaGuard, quotaTable, mostPerChannel, pacificDay, nextPacificMidnight } from '../core/stream-bot/youtube/quota.js';
import { createYouTubeApi } from '../core/stream-bot/youtube/api.js';
import { createYouTubeService } from '../core/stream-bot/youtube/service.js';
import { registerYouTubeActions, wireYouTube } from '../core/stream-bot/youtube/register.js';
import { fireRow } from '../core/stream-bot/timer-job.js';
import { up } from '../migrations/713_youtube_action_units.js';

/*
 * One allowance of YouTube a day for all of CertiFried: reading chat comes first, one channel uses at most a quarter of the rest,
 * chat protection goes on, and a refusal says when it starts again and asks YouTube nothing. No database, no YouTube, no network.
 */
const YT = `UC${'m'.repeat(22)}`;
const VIEWER = `UC${'v'.repeat(22)}`;
const NOON = Date.parse('2026-11-20T20:00:00Z');
const LINE = 'liveChatMessages.insert';
const BAN = 'liveChatBans.insert';
const READ = 'liveChatMessages.streamList';
const guard = (o = {}) => createQuotaGuard({ dailyUnits: 10_000, now: () => NOON, ...o });
const times = (n, f) => { let last; for (let i = 0; i < n; i++) last = f(); return last; };
const AGAIN = 'It starts again at midnight Pacific time.';

test('one channel uses a quarter of what reading leaves; the others keep theirs; it is the cost that counts', () => {
    const g = guard();
    assert.equal(mostPerChannel(10_000), 1000);
    assert.equal(times(50, () => g.spend(LINE, 7)).ok, true);
    assert.deepEqual([g.spend(LINE, 7).reason, g.allow(LINE, 7).says], ['share', `Your share of today's YouTube allowance is used up. ${AGAIN}`]);
    assert.equal(g.status(7).used, 1000, 'a refused call is not counted');
    assert.equal(times(5, () => g.spend(BAN, 8)).ok, true, 'five time-outs are a share too');
    assert.equal(g.allow(BAN, 8).ok, false);
    assert.equal(g.spend('liveBroadcasts.list', 7).ok, true, 'reading goes on for the channel whose share is used up');
    // Four shares are all there is for actions, whoever is fifth.
    times(50, () => g.spend(LINE, 9));
    times(50, () => g.spend(LINE, 10));
    assert.deepEqual([g.allow(LINE, 11).reason, g.allow(LINE, 11).says], ['rest', `A line has to wait: what is left of today's YouTube allowance is kept for reading chat. ${AGAIN}`]);
    assert.equal(times(1000, () => g.spend(READ, 11)).ok, true, 'reading still has its 60 %');
});

test('a time-out that no longer fits says what is left, and a line still goes out', () => {
    const g = guard();
    times(46, () => g.spend(LINE, 7));   // 920
    assert.equal(g.allow(BAN, 7).says, `A time-out or ban takes 200 units, and your share of today's YouTube allowance has 80 left. ${AGAIN}`);
    assert.equal(g.allow(LINE, 7).ok, true);
});

test('the more reading uses, the smaller the shares; the last 15 % are never for actions', () => {
    const g = guard();
    times(900, () => g.spend(READ, 7));   // 4,500: reading may use this much without anybody noticing
    times(600, () => g.spend(READ, 7));   // 7,500: 1,000 are left before the last 15 %
    assert.equal(g.status(8).mine.limit, 250);
    assert.equal(g.spend(BAN, 8).ok, true);
    assert.equal(g.allow(BAN, 8).reason, 'share');
    times(200, () => g.spend(READ, 7));   // 8,500 of reading alone
    assert.deepEqual([g.allow(LINE, 9).reason, g.allow(READ, 7).ok], ['rest', true]);
    const h = guard();
    times(900, () => h.spend(READ, 7));
    times(50, () => h.spend(LINE, 9));
    assert.equal(h.status(8).mine.limit, 1000, 'what others did does not make a share smaller');
});

test('chat protection goes on as long as anything is left, counts as use, and stops when Google says no', () => {
    const g = guard();
    times(50, () => g.spend(LINE, 7));
    assert.equal(g.spend(BAN, 7, { protection: true }).ok, true, 'over the share');
    assert.equal(g.status(7).mine.used, 1200);
    while (g.spend(READ, 1).ok);          // reading stops at 97 %
    assert.equal(g.level(), 'exhausted');
    assert.equal(g.allow(BAN, 7).reason, 'exhausted');
    assert.equal(g.spend(BAN, 7, { protection: true }).ok, true, 'the last 300 units');
    assert.equal(g.spend(BAN, 7, { protection: true }).reason, 'exhausted', '100 left do not pay for another');
    assert.equal(g.status().used, 9900);
    assert.equal(g.allow(READ, 7, { protection: true }).ok, false, 'reading does not get past the 97 % that way');
    const h = guard();
    h.markExhausted();
    assert.equal(h.allow(BAN, 7, { protection: true }).ok, false, 'Google has said no: nothing is asked again today');
});

test('the note: nothing up to half of the share, then the numbers, then the refusal', () => {
    const g = guard();
    times(25, () => g.spend(LINE, 7));
    assert.equal(g.status(7).mine.note, '', 'exactly half');
    g.spend(LINE, 7);
    assert.equal(g.status(7).mine.note, 'You have used 520 of the 1,000 units your channel has for YouTube today. A line or a deleted message takes 20, a time-out or ban 200.');
    times(24, () => g.spend(LINE, 7));
    assert.equal(g.status(7).mine.note, `You have used 1,000 of the 1,000 units your channel has for YouTube today. Your share of today's YouTube allowance is used up. ${AGAIN}`);
    assert.equal(g.status(8).mine.note, '', 'the others are not told');
    assert.equal(g.status().mine, null);
});

test('the day of YouTube ends at midnight Pacific, in winter, in summer and on the two days the clocks change', () => {
    const ends = (at) => new Date(nextPacificMidnight(Date.parse(at))).toISOString();
    assert.deepEqual([ends('2026-12-29T20:00:00Z'), ends('2026-07-01T12:00:00Z')], ['2026-12-30T08:00:00.000Z', '2026-07-02T07:00:00.000Z']);
    assert.deepEqual([ends('2026-03-08T08:00:00Z'), ends('2026-11-01T07:00:00Z')], ['2026-03-09T07:00:00.000Z', '2026-11-02T08:00:00.000Z'], '23 and 25 hours after the day began');
    assert.deepEqual([pacificDay(Date.parse('2026-07-02T06:59:59Z')), pacificDay(Date.parse('2026-07-02T07:00:00Z'))], ['2026-07-01', '2026-07-02']);
    let now = Date.parse('2026-07-02T06:59:59Z');
    const g = guard({ now: () => now });
    for (const pid of [7, 8, 9, 10]) times(50, () => g.spend(LINE, pid));
    assert.equal(g.allow(LINE, 11).reason, 'rest');
    now += 1000;
    assert.deepEqual([g.allow(LINE, 7).ok, g.status(7).mine.used, g.status(8).mine.limit], [true, 0, 1000]);
});

/** Enough of the table for quotaTable; `column` false is a database without migration 713. */
function table(column) {
    const rows = new Map();
    const refuse = () => { throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); };
    return { rows, query: async (sql, p) => {
        if (/action_units/.test(sql) && !column) refuse();
        if (/^SELECT/.test(sql)) return [[...rows.values()].filter((r) => r.day === p[0]).map((r) => ({ profileId: r.pid, units: r.units, calls: r.calls, ...(column ? { actions: r.actions } : {}) }))];
        const [day, pid, units, calls, actions = 0] = p;
        const r = rows.get(`${day}:${pid}`) || { day, pid, units: 0, calls: 0, actions: 0 };
        rows.set(`${day}:${pid}`, { day, pid, units: r.units + units, calls: r.calls + calls, actions: r.actions + actions });
        return [{}];
    } };
}

test('a restart does not give a share again; without the column everything still counts as used', async () => {
    const db = table(true);
    const a = guard({ persist: quotaTable(db) });
    times(50, () => a.spend(LINE, 7));
    times(10, () => a.spend(READ, 7));
    await a.flush();
    const b = guard({ persist: quotaTable(db) });
    b.spend(READ, 7);
    await b.load();
    assert.deepEqual([b.status(7).used, b.status(7).profileCalls, b.status(7).mine.used, b.allow(LINE, 7).reason], [1055, 61, 1000, 'share']);
    for (const pid of [8, 9, 10]) times(50, () => a.spend(LINE, pid));
    await a.flush();
    await b.load();
    assert.equal(b.allow(LINE, 11).reason, 'rest', 'what all did together is known again too');
    const old = table(false);
    const c = guard({ persist: quotaTable(old) });
    times(3, () => c.spend(LINE, 7));
    await c.flush();
    const d = guard({ persist: quotaTable(old) });
    await d.load();
    assert.deepEqual([d.status(7).used, d.status(7).mine.used], [60, 0]);
    const ran = [];
    await up({ query: async (sql) => { ran.push(sql); } });
    assert.match(ran.join(), /ADD COLUMN IF NOT EXISTS action_units .* DEFAULT 0/);
});

test('a write that fails is kept for the next one, the actions too', async () => {
    let fail = true;
    const written = [];
    const g = guard({ persist: { load: async () => [], add: async (d, rows) => { if (fail) throw new Error('gone'); written.push(...rows); } } });
    g.spend(LINE, 7);
    await g.flush();
    fail = false;
    g.spend(READ, 7);
    await g.flush();
    assert.deepEqual(written, [{ profileId: 7, units: 25, calls: 2, actions: 20 }]);
});

/** The real service, API client and guard; only YouTube itself is made up. */
function service() {
    const asked = [];
    const quota = guard();
    let signIns = 0;
    const api = createYouTubeApi({ quota, fetchImpl: async (url, init) => { asked.push(`${init.method} ${new URL(url).pathname.replace('/youtube/v3/', '')}`); return new Response('{"id":"x"}', { status: 200 }); } });
    const svc = createYouTubeService({ store: { prefix: 'x_' }, ingest: { noteSent() {} }, auth: { token: async () => { signIns++; return { accessToken: 'a', scopes: [] }; } }, api, quota });
    svc._channels.set(`7:${YT}`, { profileId: 7, ownerId: '100000000000000001', channelId: YT, live: true, chatId: 'c1' });
    return { svc, quota, asked, signIns: () => signIns };
}
const EV = { platform: 'youtube', type: 'chat', channelId: YT, user: { id: VIEWER, name: 'Fern', roles: [] }, metadata: { messageId: 'm1' } };

test('a button whose share is used up says when it starts again and asks YouTube nothing', async () => {
    const { svc, quota, asked, signIns } = service();
    assert.deepEqual(await svc.sendChat({ profileId: 7, channelId: YT, text: 'hi' }), { ok: true });
    times(49, () => quota.spend(LINE, 7));
    asked.length = 0;
    const before = signIns();
    const says = `Your share of today's YouTube allowance is used up. ${AGAIN}`;
    assert.deepEqual(await svc.sendChat({ profileId: 7, channelId: YT, text: 'hi' }), { ok: false, error: says });
    assert.deepEqual(await svc.deleteMessage(7, EV), { status: 'skipped', detail: says });
    assert.deepEqual(await svc.moderate(7, EV, { seconds: 600 }), { status: 'skipped', detail: says });
    assert.deepEqual(await svc.createPoll({ profileId: 7, question: 'Tea?', options: ['Yes', 'No'] }), { ok: false, error: says });
    assert.deepEqual([asked, signIns()], [[], before], 'no call and no sign-in for nothing');
});

test('an automation acting on the chat line that started it is chat protection; what it says is not', async () => {
    const { svc, quota, asked } = service();
    times(50, () => quota.spend(LINE, 7));
    const defs = {};
    const ref = { current: svc };
    registerYouTubeActions({ registerActionType: (d) => { defs[d.type] = d; return true; } }, ref);
    const box = { io: { sendChat: async () => ({ ok: true }) }, feed: { publish() {} } };
    wireYouTube(box, ref);
    const ctx = { profile: { id: 7 }, ev: EV };
    const got = [await defs['chat.timeout'].execute({ seconds: '60' }, ctx), await defs['chat.ban'].execute({}, ctx), await box.io.streamAction({ type: 'chat.delete' }, ctx)];
    assert.deepEqual(got.map((r) => r.status), ['ok', 'ok', 'ok']);
    assert.deepEqual(asked, ['POST liveChat/bans', 'POST liveChat/bans', 'DELETE liveChat/messages']);
    assert.equal((await box.io.sendChat({ platform: 'youtube', profileId: 7, channelId: YT, text: 'gone' })).ok, false);
});

test('a timer leaves YouTube out while the share of its channel is used up', async () => {
    const quota = guard();
    const sent = [];
    const sb = {
        store: { getProfile: async (id) => ({ id, enabled: true }) },
        io: { channelsFor: async () => [{ platform: 'youtube', platform_user_id: YT, login: 'maplehollow' }], sendChat: async (m) => { sent.push(m.profileId); return { ok: true }; } },
        youtube: { service: { streamInfo: () => ({ live: true }) }, quota }, streamInfo: { get: async () => ({ live: true }) }, render: async (t) => t,
    };
    const row = (profile_id) => ({ id: 1, profile_id, platforms: 'youtube', messages: '["Drink some water"]', message: 'Drink some water', next_index: 0, online_only: 0 });
    const env = { ...process.env };
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'made-up'; process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'made-up'; delete process.env.STREAM_BOT_YOUTUBE;
    try {
        times(50, () => quota.spend(LINE, 7));
        await fireRow(row(7), { sb });
        await fireRow(row(8), { sb });
    } finally { process.env.GOOGLE_OAUTH_CLIENT_ID = env.GOOGLE_OAUTH_CLIENT_ID ?? ''; process.env.GOOGLE_OAUTH_CLIENT_SECRET = env.GOOGLE_OAUTH_CLIENT_SECRET ?? ''; }
    assert.deepEqual(sent, [8]);
});
