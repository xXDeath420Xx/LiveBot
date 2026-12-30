/*
 * The self-updating Discord line-up panel (core/stream-bot/community/lineup-panel.js): the embed against Discord's limits,
 * the scheduler (debounce, at most one edit per panel per 5 s, the minute check), the panel statuses and post/remove.
 * DB-free: an in-memory panel store and a fake Discord client; never a real client. tests/ci-list.txt.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

// Imported lazily so a missing module fails the tests instead of the whole file loading silently.
const P = () => import('../core/stream-bot/community/lineup-panel.js');

const emptyClosed = { open: false, playing: [], list: [] };
const E = (i, extra = {}) => ({ key: `twitch:${i}`, platform: 'twitch', id: String(i), login: `v${i}`, name: `Viewer${i}`, note: '', ...extra });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
async function settle(ms, step = 100) {
    for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await flush(); }
}

function memPanels() {
    const rows = new Map();
    return {
        rows,
        async available() { return true; },
        async get(pid) { const r = rows.get(Number(pid)); return r ? { ...r } : null; },
        async upsert(pid, row) { rows.set(Number(pid), { profileId: Number(pid), status: 'ok', error: null, editedAt: null, ...rows.get(Number(pid)), ...row }); },
        async setStatus(pid, status, error = null) {
            const r = rows.get(Number(pid));
            if (r) rows.set(Number(pid), { ...r, status, error, editedAt: status === 'ok' ? new Date() : r.editedAt });
        },
        async remove(pid) { rows.delete(Number(pid)); },
        async listActive() { return [...rows.values()].filter((r) => ['ok', 'no_access', 'no_bot', 'error'].includes(r.status)).map((r) => ({ ...r })); },
    };
}

/** A fake discord.js client: one guild, text channels, messages.edit/delete recorded; failNext({ code }) fails the next call. */
function fakeClient({ id = 'bot1', guildId = '111111111111111111', channels = ['222222222222222222'], otherGuildChannels = ['999999999999999999'] } = {}) {
    const edits = []; const attempts = []; const sent = []; const deleted = [];
    let fail = null; let always = null; let gate = null;
    const takeFail = () => {
        if (always) throw Object.assign(new Error(`Discord error ${always.code ?? always.status}`), always);
        if (!fail) return; const f = fail; fail = null; throw Object.assign(new Error(`Discord error ${f.code}`), f);
    };
    const chan = (cid, gid) => ({
        id: cid, guildId: gid, isTextBased: () => true,
        permissionsFor: (who) => ({ has: () => !who?.cannotPost }),
        async send(payload) { takeFail(); const m = { id: `${id}-m${sent.length + 1}` }; sent.push({ channelId: cid, payload, id: m.id }); return m; },
        messages: {
            async edit(mid, payload) {
                attempts.push({ at: Date.now(), mid });
                const wait = gate; if (wait) await wait.promise;
                takeFail();
                edits.push({ at: Date.now(), mid, payload, channelId: cid });
            },
            async delete(mid) { deleted.push({ channelId: cid, mid }); },
        },
    });
    const map = new Map([...channels.map((c) => [c, chan(c, guildId)]), ...otherGuildChannels.map((c) => [c, chan(c, '888888888888888888')])]);
    const client = {
        user: { id }, isReady: () => true,
        guilds: { cache: new Map([[guildId, { id: guildId, channels: { async fetch(cid) { const c = map.get(String(cid)); if (!c || c.guildId !== guildId) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return c; } } }]]) },
        channels: { async fetch(cid) { const c = map.get(String(cid)); if (!c) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return c; } },
        edits, attempts, sent, deleted,
        failNext(f) { fail = f; },
        failAlways(f) { always = f; },
        stopFailing() { always = null; fail = null; },
        hold() { let resolve; gate = { promise: new Promise((r) => { resolve = r; }), resolve }; },
        release() { const g = gate; gate = null; g?.resolve(); },
    };
    return client;
}

async function harness({ bots, row = { guildId: '111111111111111111', channelId: '222222222222222222', messageId: 'm0', botUserId: 'bot1' }, canManage, live = null } = {}) {
    const { createLineupPanel } = await P();
    const client = fakeClient();
    const allBots = bots || [client];
    const panels = memPanels();
    if (row) await panels.upsert(1, { ...row, status: 'ok' });
    let lineup = { v: 2, open: true, liveSize: 2, playing: [E(1)], list: [E(2), E(3)] };
    let n = 3;
    const state = { live, botGone: false };
    const panel = createLineupPanel({
        panels,
        lineupOf: async () => lineup,
        liveOf: async () => state.live,
        profileOf: async (pid) => ({ id: Number(pid), displayName: 'Maple Hollow', ownerDiscordId: '42' }),
        clients: {
            forGuild: (g) => allBots.find((c) => c.guilds.cache.has(g)) || null,
            byBotUserId: (bid) => (state.botGone ? null : allBots.find((c) => c.user.id === bid) || null),
        },
        canManage: canManage || (async () => ({ ok: true })),
        logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const bump = () => { n += 1; lineup = { ...lineup, list: [...lineup.list, E(n)] }; };
    return { panel, panels, client, bump, state, get lineup() { return lineup; } };
}

test('buildLineupPanel stays inside Discord limits and escapes viewer text', async () => {
    const { buildLineupPanel, lineupPanelView } = await P();
    const big = Array.from({ length: 40 }, (_, i) => ({ key: `t:${i}`, name: `**N${i}**`.padEnd(25, 'x'), note: '`@everyone`'.padEnd(80, 'y') }));
    const p = buildLineupPanel(lineupPanelView({ title: 'Maple Hollow', lineup: { open: true, liveSize: 4, playing: big.slice(0, 4), list: big.slice(4) }, live: { platform: 'twitch', category: 'Fortnite' } }));
    const e = p.embeds[0];
    assert.equal(e.title, 'Line-up: Maple Hollow');
    assert.equal(e.description.split('\n')[0], 'Live now: Fortnite on Twitch');
    for (const f of e.fields) assert.ok(f.value.length <= 1024, f.name);
    for (const f of e.fields) assert.ok(f.value.length <= 1000, `${f.name} keeps the 1000-character margin`);
    assert.ok(JSON.stringify(e).length < 6000);
    assert.equal(e.fields[0].name, 'Playing now (4)');
    assert.equal(e.fields[1].name, 'Up next (36)');
    assert.match(e.fields[1].value, /and 26 more$/);
    assert.equal(e.fields[1].value.split('\n').length, 11, 'the first 10 waiting, then the "and N more" line');
    assert.match(e.fields[1].value, /^1\. /);
    assert.ok(!e.fields[1].value.includes('**N'), 'markdown escaped');
    assert.ok(!/(^|[^\\])`/.test(e.fields[1].value), 'every backtick escaped');
    assert.deepEqual(p.allowedMentions, { parse: [] });
    assert.equal(e.color, 0x3BA55C);
    assert.equal(e.footer.text, 'Open: type !join here or in stream chat');

    const closed = buildLineupPanel(lineupPanelView({ title: 'M', lineup: emptyClosed, live: null })).embeds[0];
    assert.equal(closed.description.split('\n')[0], 'Offline');
    assert.equal(closed.fields[0].name, 'Playing now (0)');
    assert.equal(closed.fields[0].value, 'Nobody yet');
    assert.equal(closed.fields[1].name, 'Up next (0)');
    assert.equal(closed.fields[1].value, 'Nobody is waiting.');
    assert.equal(closed.footer.text, 'Closed');
    assert.equal(closed.color, 0x747F8D);

    // no category, Kick and YouTube; a note-less entry has no colon
    const kick = buildLineupPanel(lineupPanelView({ title: 'M', lineup: { open: true, playing: [{ key: 'k:1', name: 'Pip', note: '' }], list: [] }, live: { platform: 'kick', category: '' } })).embeds[0];
    assert.equal(kick.description.split('\n')[0], 'Live now: no category set on Kick');
    assert.equal(kick.fields[0].value, '1. Pip');
    const yt = buildLineupPanel(lineupPanelView({ title: 'M', lineup: emptyClosed, live: { platform: 'youtube', category: 'Minecraft' } })).embeds[0];
    assert.equal(yt.description.split('\n')[0], 'Live now: Minecraft on YouTube');

    // the worst case: every character of names, notes and the title doubles when escaped; 100 playing, 400 waiting
    const stars = Array.from({ length: 500 }, (_, i) => ({ key: `s:${i}`, name: '*'.repeat(60), note: '_'.repeat(200) }));
    const worst = buildLineupPanel(lineupPanelView({ title: '*'.repeat(300), lineup: { open: true, playing: stars.slice(0, 100), list: stars.slice(100) }, live: { platform: 'twitch', category: '~'.repeat(300) } })).embeds[0];
    assert.ok(worst.title.length <= 256);
    assert.ok(worst.description.length <= 4096);
    assert.ok(worst.fields.length <= 25);
    for (const f of worst.fields) { assert.ok(f.value.length <= 1000, f.name); assert.ok(f.name.length <= 256); }
    const total = worst.title.length + worst.description.length + worst.footer.text.length + worst.fields.reduce((s, f) => s + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000, `total ${total}`);
    assert.match(worst.fields[1].value, /and \d+ more$/);
    const shown = worst.fields[1].value.split('\n').length - 1;
    assert.match(worst.fields[1].value, new RegExp(`and ${400 - shown} more$`), 'the count covers everyone not shown');
    assert.match(worst.fields[0].value, /and \d+ more$/);
});

test('panelSignature ignores the time and follows what the panel shows', async () => {
    const { lineupPanelView, panelSignature } = await P();
    const lineup = { open: true, playing: [E(1)], list: [E(2)] };
    const a = lineupPanelView({ title: 'M', lineup, live: null, now: 1_000 });
    const b = lineupPanelView({ title: 'M', lineup, live: null, now: 9_999_999 });
    assert.equal(panelSignature(a), panelSignature(b));
    assert.notEqual(panelSignature(a), panelSignature(lineupPanelView({ title: 'M', lineup, live: { platform: 'twitch', category: 'X' }, now: 1_000 })));
    assert.notEqual(panelSignature(a), panelSignature(lineupPanelView({ title: 'M', lineup: { ...lineup, open: false }, live: null, now: 1_000 })));
    assert.notEqual(panelSignature(a), panelSignature(lineupPanelView({ title: 'M', lineup: { ...lineup, list: [E(2, { note: 'IGN' })] }, live: null, now: 1_000 })));
    assert.deepEqual(Object.keys(a).filter((k) => k !== 'at').sort(), ['more', 'next', 'open', 'playing', 'status', 'title', 'waiting']);
});

test('scheduler: nothing before start(); 15 changes in 1.5 s give one edit; a change during an edit gives one more, at least 5 s later', async (t) => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(() => mock.timers.reset());
    const h = await harness();
    h.panel.schedule(1);
    await settle(10_000);
    assert.equal(h.client.edits.length, 0, 'schedule() is a no-op until start()');

    h.panel.start();
    h.client.hold();
    for (let i = 0; i < 15; i++) { h.bump(); h.panel.schedule(1); await settle(100); }
    await settle(3_000);
    assert.equal(h.client.attempts.length, 1, 'one edit for the burst, after the debounce');
    h.bump(); h.panel.schedule(1); // a change while the edit is in flight
    await settle(1_000);
    h.client.release();
    await settle(15_000);
    assert.equal(h.client.edits.length, 2);
    assert.ok(h.client.edits[1].at - h.client.edits[0].at >= 5_000, `gap ${h.client.edits[1].at - h.client.edits[0].at}`);
    assert.equal(h.client.edits[0].mid, 'm0');
    assert.deepEqual(h.client.edits[1].payload.allowedMentions, { parse: [] });
    assert.match(h.client.edits[1].payload.embeds[0].fields[1].name, /^Up next \(18\)$/);
    assert.equal((await h.panels.get(1)).status, 'ok');
    assert.ok((await h.panels.get(1)).editedAt, 'edited_at set');

    // nothing changes → the minute check edits nothing
    await settle(130_000, 1_000);
    assert.equal(h.client.attempts.length, 2);

    // a later change gives one more edit after the debounce; stop() cancels a pending one
    h.bump(); h.panel.schedule(1);
    await settle(6_000);
    assert.equal(h.client.edits.length, 3);
    h.bump(); h.panel.schedule(1);
    h.panel.stop();
    await settle(70_000, 1_000);
    assert.equal(h.client.edits.length, 3, 'stopped');
});

test('status: a deleted message is marked gone and never edited or re-posted; missing access is no_access; a missing bot is no_bot', async (t) => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(() => mock.timers.reset());

    // gone
    {
        const h = await harness();
        const { panel, panels, client, bump } = h;
        panel.start();
        client.failNext({ code: 10008 }); bump(); panel.schedule(1); await settle(10_000);
        const row = await panels.get(1);
        assert.equal(row.status, 'gone');
        assert.equal(row.error, 'The panel message was deleted in Discord.');
        const n = client.attempts.length;
        bump(); panel.schedule(1); await settle(70_000, 500);
        assert.equal(client.attempts.length, n, 'never edited again');
        assert.equal(client.sent.length, 0, 'never re-posted');
        assert.equal((await panel.status(1)).status, 'gone');
        panel.stop();
    }
    // unknown channel counts as gone too
    {
        const h = await harness({ row: { guildId: '111111111111111111', channelId: '555555555555555555', messageId: 'm0', botUserId: 'bot1' } });
        h.panel.start(); h.bump(); h.panel.schedule(1); await settle(10_000);
        assert.equal((await h.panels.get(1)).status, 'gone');
        h.panel.stop();
    }
    // no_access: kept, the signature recorded, retried only on the next change
    {
        const h = await harness();
        const { panel, panels, client, bump } = h;
        panel.start();
        client.failNext({ code: 50013 }); bump(); panel.schedule(1); await settle(10_000);
        let row = await panels.get(1);
        assert.equal(row.status, 'no_access');
        assert.equal(row.error, 'CertiFried cannot see or post in that channel.');
        const n = client.attempts.length;
        await settle(130_000, 1_000);
        assert.equal(client.attempts.length, n, 'no retry every minute');
        bump(); panel.schedule(1); await settle(10_000);
        assert.equal(client.attempts.length, n + 1, 'the next change retries');
        row = await panels.get(1);
        assert.equal(row.status, 'ok');
        assert.equal(row.error, null);
        panel.stop();
    }
    {
        const h = await harness();
        h.panel.start(); h.client.failNext({ code: 50001 }); h.bump(); h.panel.schedule(1); await settle(10_000);
        assert.equal((await h.panels.get(1)).status, 'no_access');
        h.panel.stop();
    }
    // no_bot: the bot that posted it is not running; when it is back, the minute check brings the panel up to date
    {
        const h = await harness();
        const { panel, panels, client, bump, state } = h;
        panel.start();
        state.botGone = true; bump(); panel.schedule(1); await settle(10_000);
        let row = await panels.get(1);
        assert.equal(row.status, 'no_bot');
        assert.equal(row.error, 'The bot that posted the panel is not running. If that bot was removed, post the panel again.');
        assert.equal(client.attempts.length, 0);
        state.botGone = false;
        await settle(65_000, 1_000);
        row = await panels.get(1);
        assert.equal(row.status, 'ok');
        assert.equal(client.edits.length, 1);
        panel.stop();
    }
    // error, transient (a 5xx): not recorded; the minute check tries again once the 1-minute back-off is over
    {
        const h = await harness();
        const { panel, panels, client, bump } = h;
        panel.start();
        client.failNext({ status: 500, message: 'Internal Server Error' }); bump(); panel.schedule(1); await settle(10_000);
        const row = await panels.get(1);
        assert.equal(row.status, 'error');
        assert.equal(row.error, 'Discord did not accept the update. CertiFried will try again.', 'a fixed sentence, not Discord\'s message');
        await settle(55_000, 1_000);
        assert.equal(client.attempts.length, 1, 'the tick at 60 s is still inside the back-off');
        await settle(60_000, 1_000);
        assert.equal((await panels.get(1)).status, 'ok');
        assert.equal((await panels.get(1)).error, null);
        assert.equal(client.edits.length, 1);
        panel.stop();
    }
});

test('error back-off: a 4xx (50083) is not retried by the minute check but is on a change; a 5xx is retried at a growing interval', async (t) => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(() => mock.timers.reset());
    {
        const h = await harness();
        const { panel, panels, client, bump } = h;
        panel.start();
        client.failNext({ code: 50083, status: 400, message: 'Thread is archived' }); bump(); panel.schedule(1); await settle(10_000);
        let row = await panels.get(1);
        assert.equal(row.status, 'error');
        assert.equal(row.error, 'Discord did not accept the update. CertiFried will try again when the line-up changes.');
        assert.ok(!row.error.includes('archived'));
        assert.equal(client.attempts.length, 1);
        await settle(5 * 60_000, 5_000);
        assert.equal(client.attempts.length, 1, 'the minute check leaves a refused edit alone');
        bump(); panel.schedule(1); await settle(10_000);
        assert.equal(client.attempts.length, 2, 'a line-up change tries again');
        row = await panels.get(1);
        assert.equal(row.status, 'ok');
        panel.stop();
    }
    {
        const h = await harness();
        const { panel, panels, client, bump } = h;
        panel.start();
        client.failAlways({ status: 500, message: 'Internal Server Error' });
        bump(); panel.schedule(1);
        await settle(100 * 60_000, 5_000);
        const at = client.attempts.map((a) => a.at);
        const gaps = at.slice(1).map((x, i) => (x - at[i]) / 60_000);
        const want = [1, 2, 4, 8, 16, 30, 30];
        assert.ok(gaps.length >= 6 && gaps.length <= want.length, `attempts ${at.length}, gaps ${gaps}`);
        gaps.forEach((g, i) => {
            assert.ok(g >= want[i] - 0.1, `gap ${i} is ${g} min, at least ${want[i]}`);
            assert.ok(g <= want[i] + 1.1, `gap ${i} is ${g} min, about ${want[i]} (the next minute check after the back-off)`);
        });
        assert.equal((await panels.get(1)).status, 'error');
        assert.ok(!(await panels.get(1)).error.includes('Internal'));
        // Discord is back: the next due retry succeeds and the back-off starts again from 1 minute
        client.stopFailing();
        await settle(31 * 60_000, 5_000);
        assert.equal((await panels.get(1)).status, 'ok');
        const ok = client.attempts.length;
        client.failNext({ status: 503 }); bump(); panel.schedule(1); await settle(10_000);
        assert.equal(client.attempts.length, ok + 1);
        await settle(2 * 60_000, 5_000);
        assert.equal(client.attempts.length, ok + 2, 'retried after about a minute again');
        assert.equal((await panels.get(1)).status, 'ok');
        // a network error (no HTTP status) and a 429 count as transient too
        const { failureKind } = await P();
        assert.equal(failureKind(Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })), 'transient');
        assert.equal(failureKind({ status: 429, code: 0 }), 'transient');
        assert.equal(failureKind({ status: 400, code: 50035 }), 'rejected');
        assert.equal(failureKind({ status: 403, code: 50013 }), 'no_access');
        assert.equal(failureKind({ status: 404, code: 10008 }), 'gone');
        panel.stop();
    }
});

test('post: checks the server is managed and the channel is in it; replaces the old message; records the posting bot', async () => {
    const oldBot = fakeClient({ id: 'bot0', guildId: '111111111111111111', channels: ['222222222222222222'] });   // still in the server
    const newBot = fakeClient({ id: 'bot1', guildId: '111111111111111111', channels: ['222222222222222222', '333333333333333333'] });
    let manage = { ok: false };
    const seen = [];
    const h = await harness({ bots: [newBot, oldBot], row: { guildId: '111111111111111111', channelId: '222222222222222222', messageId: 'old1', botUserId: 'bot0' }, canManage: async (guild, owner) => { seen.push([guild.id, owner]); return manage; } });
    const profile = { id: 1, displayName: 'Maple Hollow', ownerDiscordId: '42' };

    let r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '333333333333333333' });
    assert.deepEqual(r, { ok: false, error: 'You no longer manage that server.' });
    assert.deepEqual(seen, [['111111111111111111', '42']]);
    assert.equal(newBot.sent.length, 0);

    manage = { ok: true };
    r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '999999999999999999' }); // a channel of another server
    assert.equal(r.ok, false);
    assert.match(r.error, /channel/i);
    r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '444444444444444444' }); // no such channel
    assert.equal(r.ok, false);
    r = await h.panel.post(profile, { guildId: '666666666666666666', channelId: '333333333333333333' }); // a server CertiFried is not in
    assert.equal(r.ok, false);
    assert.equal(newBot.sent.length, 0);
    assert.equal((await h.panels.get(1)).messageId, 'old1', 'nothing changed by a refused post');

    newBot.failNext({ code: 50013 });
    r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '333333333333333333' });
    assert.deepEqual(r, { ok: false, error: 'CertiFried cannot see or post in that channel.' });

    // the message is sent but cannot be stored: it is deleted again, the old panel stays
    const realUpsert = h.panels.upsert;
    h.panels.upsert = async () => { throw new Error('db down'); };
    r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '333333333333333333' });
    h.panels.upsert = realUpsert;
    assert.deepEqual(r, { ok: false, error: 'The panel could not be saved. Try again in a minute.' });
    assert.equal(newBot.sent.length, 1);
    assert.deepEqual(newBot.deleted, [{ channelId: '333333333333333333', mid: newBot.sent[0].id }], 'no untracked message left');
    assert.deepEqual(oldBot.deleted, [], 'the old panel is not touched');
    assert.equal((await h.panels.get(1)).messageId, 'old1');
    newBot.sent.length = 0; newBot.deleted.length = 0;

    r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '333333333333333333' });
    assert.equal(r.ok, true);
    assert.equal(newBot.sent.length, 1);
    assert.deepEqual(newBot.sent[0].payload.allowedMentions, { parse: [] });
    assert.equal(newBot.sent[0].payload.embeds[0].title, 'Line-up: Maple Hollow');
    assert.deepEqual(oldBot.deleted, [{ channelId: '222222222222222222', mid: 'old1' }], 'the old message deleted by the bot that posted it');
    const row = await h.panels.get(1);
    assert.equal(row.messageId, newBot.sent[0].id);
    assert.equal(row.botUserId, newBot.user.id);
    assert.equal(row.channelId, '333333333333333333');
    assert.equal(row.guildId, '111111111111111111');
    assert.equal(row.status, 'ok');
    const st = await h.panel.status(1);
    assert.equal(st.status, 'ok');
    assert.equal(st.channelId, '333333333333333333');

    // a gone panel can be posted again by hand
    await h.panels.setStatus(1, 'gone', 'The panel message was deleted in Discord.');
    r = await h.panel.post(profile, { guildId: '111111111111111111', channelId: '333333333333333333' });
    assert.equal(r.ok, true);
    assert.equal((await h.panels.get(1)).status, 'ok');

    // remove: deletes the message through the bot that posted it, then the row
    const before = newBot.deleted.length;
    assert.deepEqual(await h.panel.remove(1), { ok: true, removed: true });
    assert.equal(newBot.deleted.length, before + 1);
    assert.equal(await h.panels.get(1), null);
    assert.equal(await h.panel.status(1), null);
    assert.deepEqual(await h.panel.remove(1), { ok: true, removed: false });
});

test('live and category changes reach the panel through the minute check (signature changes, lineup unchanged)', async (t) => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(() => mock.timers.reset());
    const h = await harness();
    h.panel.start();
    await settle(61_000, 1_000);
    assert.equal(h.client.edits.length, 1, 'the first minute check brings an existing panel up to date once');
    assert.equal(h.client.edits[0].payload.embeds[0].description.split('\n')[0], 'Offline');
    await settle(60_000, 1_000);
    assert.equal(h.client.edits.length, 1, 'nothing changed');
    h.state.live = { platform: 'twitch', category: 'Fortnite' };
    await settle(60_000, 1_000);
    assert.equal(h.client.edits.length, 2);
    assert.equal(h.client.edits[1].payload.embeds[0].description.split('\n')[0], 'Live now: Fortnite on Twitch');
    h.state.live = { platform: 'twitch', category: 'Minecraft' };
    await settle(60_000, 1_000);
    assert.equal(h.client.edits.length, 3);
    assert.equal(h.client.edits[2].payload.embeds[0].description.split('\n')[0], 'Live now: Minecraft on Twitch');
    h.panel.stop();
});

test('liveOfChannels: the first live channel in the order Twitch, Kick, YouTube', async () => {
    const { liveOfChannels } = await P();
    const infos = { 'twitch:1': { live: false }, 'kick:2': { live: true, category: 'Just Chatting' }, 'youtube:3': { live: true, category: 'Gaming' } };
    const box = {
        io: { channelsFor: async () => [{ platform: 'youtube', platform_user_id: '3' }, { platform: 'kick', platform_user_id: '2' }, { platform: 'twitch', platform_user_id: '1' }] },
        streamInfo: { get: async ({ platform, channelId }) => infos[`${platform}:${channelId}`] || null },
    };
    assert.deepEqual(await liveOfChannels(box, 5), { platform: 'kick', category: 'Just Chatting' });
    infos['kick:2'].live = false;
    assert.deepEqual(await liveOfChannels(box, 5), { platform: 'youtube', category: 'Gaming' });
    infos['youtube:3'].live = false;
    assert.equal(await liveOfChannels(box, 5), null);
    assert.equal(await liveOfChannels({ io: { channelsFor: async () => { throw new Error('db'); } }, streamInfo: box.streamInfo }, 5), null);
});

test('importing the module starts nothing (timers only in start())', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../core/stream-bot/community/lineup-panel.js', import.meta.url), 'utf8');
    const top = src.split('\n').filter((l) => /^(setInterval|setTimeout|await |[a-zA-Z_$.]+\()/.test(l));
    assert.deepEqual(top, [], 'no top-level calls');
    const { createLineupPanel } = await P();
    assert.equal(typeof createLineupPanel, 'function');
});

test('post: refuses a channel the streamer cannot post in themselves, and sends nothing', async () => {
    const h = await harness({ row: null, canManage: async () => ({ ok: true, member: { cannotPost: true } }) });
    const r = await h.panel.post({ id: 1, displayName: 'Maple Hollow', ownerDiscordId: '42' }, { guildId: '111111111111111111', channelId: '222222222222222222' });
    assert.deepEqual(r, { ok: false, error: 'You cannot post in that channel yourself, so the panel cannot go there.' });
    assert.equal(h.client.sent.length, 0);
    assert.equal(await h.panels.get(1), null);
});

test('a 408 (timeout) backs off like a 5xx; turning gone, no_access or no_bot clears the back-off', async (t) => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(() => mock.timers.reset());
    const { failureKind } = await P();
    assert.equal(failureKind({ status: 408, code: 0 }), 'transient');
    assert.equal(failureKind({ status: 400, code: 50035 }), 'rejected');
    for (const [fail, status] of [[{ code: 10008, status: 404 }, 'gone'], [{ code: 50013, status: 403 }, 'no_access'], [null, 'no_bot']]) {
        const h = await harness();
        const { panel, panels, client, bump, state } = h;
        panel.start();
        client.failNext({ status: 408, message: 'Request Timeout' }); bump(); panel.schedule(1); await settle(10_000);
        assert.equal((await panels.get(1)).status, 'error');
        assert.equal((await panels.get(1)).error, 'Discord did not accept the update. CertiFried will try again.', '408 is retried, not left for the next change');
        assert.ok(panel._state.backoff.has(1), 'a back-off is running');
        if (fail) client.failNext(fail); else state.botGone = true;
        bump(); panel.schedule(1); await settle(10_000);
        assert.equal((await panels.get(1)).status, status);
        assert.equal(panel._state.backoff.has(1), false, `${status} clears the back-off`);
        panel.stop();
    }
});

test('deletePanelMessage: through the posting bot, else the server\'s bot; true only when it went; never throws', async () => {
    const { deletePanelMessage } = await P();
    const bot1 = fakeClient({ id: 'bot1' });
    const row = { guildId: '111111111111111111', channelId: '222222222222222222', messageId: 'm7', botUserId: 'bot1' };
    assert.equal(await deletePanelMessage(row, { byBotUserId: (id) => (id === 'bot1' ? bot1 : null), forGuild: () => null }), true);
    assert.deepEqual(bot1.deleted, [{ channelId: '222222222222222222', mid: 'm7' }]);
    const guildBot = fakeClient({ id: 'bot9' });
    assert.equal(await deletePanelMessage(row, { byBotUserId: () => null, forGuild: () => guildBot }), true, 'the posting bot is gone: the server\'s bot');
    assert.equal(guildBot.deleted.length, 1);
    assert.equal(await deletePanelMessage(row, { byBotUserId: () => null, forGuild: () => null }), false);
    assert.equal(await deletePanelMessage({ ...row, channelId: '555555555555555555' }, { byBotUserId: () => bot1, forGuild: () => null }), false, 'Unknown Channel');
    assert.equal(await deletePanelMessage({ ...row, messageId: null }, { byBotUserId: () => bot1, forGuild: () => null }), false);
    assert.equal(await deletePanelMessage(null), false);
});
