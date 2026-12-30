import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/*
 * The line-up from Discord (core/stream-bot/community/lineup-discord.js): `!join` / `!leave` / `!pos` in the channel of a
 * line-up panel and the panel's Join / Leave / My spot buttons, through games.js's own line-up actions (platform 'discord',
 * lineup.js). Also: the panel's button row (lineup-panel.js), moderators finding Discord entries by name, and a Discord
 * user's /privacy covering their places (lineup-privacy.js withDiscordAccount). DB-free: an in-memory settings store, an
 * in-memory panel store and fake Discord messages and interactions. tests/ci-list.txt.
 */
const L = () => import('../core/stream-bot/community/lineup.js');
const G = () => import('../core/stream-bot/community/games.js');
const D = () => import('../core/stream-bot/community/lineup-discord.js');
const P = () => import('../core/stream-bot/community/lineup-panel.js');
const LP = () => import('../core/stream-bot/community/lineup-privacy.js');

const GUILD = '111111111111111111';
const CH = '222222222222222222';
const OTHER_CH = '333333333333333333';
const MSG = '444444444444444444';
const BOT = '555555555555555555';
const OTHER_BOT = '666666666666666666';
const PID = 7;
// Shaped like a Discord bot token (core/secret-scan-logic.js finds it); made up, never a real one.
const SECRET = `${Buffer.from('900000000000000001').toString('base64')}.GaBcDe.abcdefghijklmnopqrstuvwxyz0123456`;

const tick = () => new Promise(setImmediate);
const clone = (v) => (v === null || v === undefined ? null : JSON.parse(JSON.stringify(v)));
/** In-memory settings with a row-lock-free updateSettingsKey that waits a turn between read and write (lost updates show). */
function fakeStore() {
    const data = new Map();
    return {
        prefix: 'stream_bot_',
        table: (n) => `stream_bot_${n}`,
        async getSettingsKey(pid, key) { await tick(); return clone(data.get(`${pid}:${key}`)); },
        async setSettingsKey(pid, key, value) { await tick(); data.set(`${pid}:${key}`, clone(value)); },
        async updateSettingsKey(pid, key, fn, { withRow = false } = {}) {
            const cur = clone(data.get(`${pid}:${key}`));
            await tick();
            const out = fn(cur);
            await tick();
            if (out && out.value !== undefined) data.set(`${pid}:${key}`, clone(out.value));
            return withRow ? { result: out?.result, found: true, written: out?.value !== undefined } : out?.result;
        },
        peek: (key, pid = PID) => clone(data.get(`${pid}:${key}`)),
    };
}
function fakePanels(rows) {
    const p = {
        rows, reads: 0,
        async available() { return true; },
        async inChannel(channelId) { p.reads++; return p.rows.filter((r) => r.channelId === String(channelId) && r.status !== 'gone').map((r) => ({ ...r })); },
    };
    return p;
}
const panelRow = (extra = {}) => ({ profileId: PID, guildId: GUILD, channelId: CH, messageId: MSG, botUserId: BOT, status: 'ok', error: null, ...extra });

async function harness({ rows = [panelRow()], settings = null, open = true, cooldownMs = 0, now = undefined } = {}) {
    const { createGames } = await G();
    const { createLineupDiscord } = await D();
    const store = fakeStore();
    const changes = [];
    const games = createGames({ store, viewersRef: { current: null }, timers: false, onLineupChange: (pid) => changes.push(pid) });
    if (settings) await games.saveSettings(PID, settings);
    if (open) await games.lineup.setOpen({ id: PID }, true);
    changes.length = 0;
    const panels = fakePanels(rows);
    const ld = createLineupDiscord({ panels, games, cooldownMs, ...(now ? { now } : {}) });
    return { store, games, panels, ld, changes, state: () => games.lineup.state(PID) };
}

/** A fake discord.js Message in a guild channel; replies are recorded. */
function msg(content, { user = { id: '900000000000000001', username: 'maplefan', globalName: 'Maple' }, displayName = 'Maple Fan', channelId = CH, guildId = GUILD, botId = BOT, bot = false, webhookId = null } = {}) {
    const replies = [];
    return {
        content, channelId, webhookId, system: false,
        guild: { id: guildId },
        client: { user: { id: botId } },
        author: { ...user, bot },
        member: displayName === null ? null : { displayName },
        replies,
        async reply(p) { replies.push(p); return { id: 'r' }; },
    };
}
/** A fake button or modal interaction on a message. */
function inter(customId, { messageId = MSG, channelId = CH, guildId = GUILD, botId = BOT, user = { id: '900000000000000001', username: 'maplefan' }, displayName = 'Maple Fan', note = null } = {}) {
    const i = {
        customId, channelId, guildId,
        message: messageId ? { id: messageId } : null,
        client: { user: { id: botId } },
        user, member: { displayName },
        deferred: false, replied: false,
        calls: [],
        async reply(p) { i.replied = true; i.calls.push(['reply', p]); },
        async deferReply(p) { i.deferred = true; i.calls.push(['deferReply', p]); },
        async editReply(p) { i.calls.push(['editReply', p]); },
        async showModal(m) { i.calls.push(['showModal', typeof m?.toJSON === 'function' ? m.toJSON() : m]); },
        fields: { getTextInputValue: (id) => (id === 'note' ? note ?? '' : '') },
    };
    return i;
}
const lastText = (i) => { const c = [...i.calls].reverse().find(([k]) => k === 'editReply' || k === 'reply'); return c?.[1]?.content; };

// ───────────────────────────────────────────── the model

test('model: a discord entry keeps its key, id, username and name, and is never a subscriber', async () => {
    const { lineupOf, join, entryKey } = await L();
    const s = lineupOf({ open: true, list: [{ platform: 'discord', id: '900000000000000001', login: 'maplefan', name: 'Maple Fan', sub: true, at: 'x' }] });
    assert.equal(s.list.length, 1);
    assert.deepEqual({ key: s.list[0].key, platform: s.list[0].platform, id: s.list[0].id, login: s.list[0].login, name: s.list[0].name, sub: s.list[0].sub },
        { key: 'discord:900000000000000001', platform: 'discord', id: '900000000000000001', login: 'maplefan', name: 'Maple Fan', sub: false });
    const r = join(s, { platform: 'discord', id: '900000000000000002', login: 'pip', name: 'Pip', sub: true }, { max: 50, subsFirst: true });
    assert.equal(r.result, 'joined');
    assert.equal(r.spot, 2, 'subscribers first does not move a Discord member ahead');
    assert.equal(r.state.list[1].sub, false);
    assert.equal(r.state.list[1].key, entryKey('discord', '900000000000000002'));
    assert.equal(lineupOf({ list: [{ platform: 'discord', name: 'no id' }] }).list.length, 0, 'a discord entry without an id is nobody');
});

test('model: cleanDisplayName gives one plain line, never a link, the username when the name cannot be shown', async () => {
    const { cleanDisplayName } = await L();
    assert.equal(cleanDisplayName('  Maple​  \n Fanㅤ ', 'maplefan'), 'Maple Fan');
    assert.equal(cleanDisplayName('discord.gg/raid', 'maplefan'), 'maplefan');
    assert.equal(cleanDisplayName('ㅤ⠀', 'pip'), 'pip');
    assert.equal(cleanDisplayName('', ''), 'Discord member');
    assert.equal(cleanDisplayName('x'.repeat(200), 'u').length, 60);
    assert.equal(cleanDisplayName('<@&123> **bold**', 'u'), '@&123 **bold**', 'markup stays text; the panel escapes it and mentions are off');
    assert.equal(cleanDisplayName('/ban streamer', 'u'), 'ban streamer', 'never a chat command on Twitch or Kick');
    assert.equal(cleanDisplayName(' ..//. me', 'u'), 'me');
    assert.equal(cleanDisplayName('///', '.mod'), 'mod');
});

// ───────────────────────────────────────────── !join / !leave / !pos in the panel channel

test('message: !join in the panel channel joins, replies in the channel to the member only, mentions nobody', async () => {
    const h = await harness();
    const m = msg('!join');
    const out = await h.ld.onMessage(m);
    assert.equal(out.handled, true);
    assert.equal(out.result, 'joined');
    assert.equal(m.replies.length, 1);
    assert.equal(m.replies[0].content, 'Maple Fan joined the line-up at #1.');
    assert.deepEqual(m.replies[0].allowedMentions, { parse: [], repliedUser: true });
    const st = await h.state();
    assert.equal(st.list.length, 1);
    assert.equal(st.list[0].key, 'discord:900000000000000001');
    assert.equal(st.list[0].login, 'maplefan');
    assert.equal(st.list[0].name, 'Maple Fan');
    assert.deepEqual(h.changes, [PID], 'the panel hears about the change');
    // A second !join: already in line, no change.
    const again = msg('!join');
    await h.ld.onMessage(again);
    assert.equal(again.replies[0].content, 'Maple Fan, you are #1 in the line-up.');
    assert.equal((await h.state()).list.length, 1);
    assert.deepEqual(h.changes, [PID]);
});

test('message: a note is kept; "Ask for a note when joining" without one says how to add it', async () => {
    const h = await harness({ settings: { lineup: { requireNote: true } } });
    const bare = msg('!join');
    await h.ld.onMessage(bare);
    assert.equal(bare.replies[0].content, 'Maple Fan, add a note to join, like this: !join YourGameName');
    assert.equal((await h.state()).list.length, 0);
    const withNote = msg('!join   MapleIGN#42 ');
    await h.ld.onMessage(withNote);
    assert.equal(withNote.replies[0].content, 'Maple Fan joined the line-up at #1.');
    assert.equal((await h.state()).list[0].note, 'MapleIGN#42');
    const link = msg('!join https://evil.example/x');
    await h.ld.onMessage(link);
    assert.equal(link.replies[0].content, 'Leave links out of your note.');
});

test('message: a closed line-up refuses; !pos and !leave answer', async () => {
    const h = await harness({ open: false });
    const m = msg('!join');
    await h.ld.onMessage(m);
    assert.equal(m.replies[0].content, 'The line-up is closed right now.');
    assert.equal((await h.state()).list.length, 0);
    const p = msg('!pos');
    await h.ld.onMessage(p);
    assert.equal(p.replies[0].content, 'Maple Fan, you are not in the line-up. Type !join or press Join to get in.');
    await h.games.lineup.setOpen({ id: PID }, true);
    await h.ld.onMessage(msg('!join'));
    await h.ld.onMessage(msg('!join', { user: { id: '900000000000000002', username: 'pip' }, displayName: 'Pip' }));
    const p2 = msg('!pos', { user: { id: '900000000000000002', username: 'pip' }, displayName: 'Pip' });
    await h.ld.onMessage(p2);
    assert.equal(p2.replies[0].content, 'Pip, you are #2 of 2.');
    const l = msg('!leave');
    await h.ld.onMessage(l);
    assert.equal(l.replies[0].content, 'Maple Fan left the line-up.');
    const l2 = msg('!leave');
    await h.ld.onMessage(l2);
    assert.equal(l2.replies[0].content, 'Maple Fan, you are not in the line-up.');
    assert.deepEqual((await h.state()).list.map((e) => e.key), ['discord:900000000000000002']);
});

test('message: other channels, other servers, bots, webhooks, gone panels and look-alike commands are not the line-up\'s', async () => {
    const h = await harness({ rows: [panelRow(), panelRow({ profileId: 9, channelId: '121212121212121212', status: 'gone' })] });
    const cases = [
        msg('!join', { channelId: OTHER_CH }),
        msg('!join', { guildId: '888888888888888888' }),
        msg('!join', { bot: true }),
        msg('!join', { webhookId: '123456789012345678' }),
        msg('!joinme'),
        msg('please !join'),
        msg('!join', { channelId: '121212121212121212' }),
    ];
    for (const m of cases) {
        const out = await h.ld.onMessage(m);
        assert.equal(out.handled, false, m.content);
        assert.equal(m.replies.length, 0);
    }
    assert.equal((await h.state()).list.length, 0);
    assert.deepEqual(h.changes, []);
    // Another of our bots in the server: the message is still the line-up's (no prefix command may run it), but only the
    // panel's bot answers.
    const other = msg('!leave', { botId: OTHER_BOT });
    assert.equal((await h.ld.onMessage(other)).handled, true);
    assert.equal(other.replies.length, 0);
    const { isLineupCommand } = await D();
    assert.equal(isLineupCommand('!join MapleIGN'), true);
    assert.equal(isLineupCommand('  !POS'), true);
    assert.equal(isLineupCommand('!leave'), true);
    assert.equal(isLineupCommand('!joined'), false);
    assert.equal(isLineupCommand('hello'), false);
});

test('message: panel rows are cached 30 s per channel, a channel without one 5 s, and a post or remove drops the channel', async () => {
    let t = 1_000_000;
    const h = await harness({ now: () => t });
    await h.ld.onMessage(msg('!pos'));
    await h.ld.onMessage(msg('!pos'));
    await h.ld.onMessage(msg('!pos', { channelId: OTHER_CH }));
    await h.ld.onMessage(msg('!pos', { channelId: OTHER_CH }));
    assert.equal(h.panels.reads, 2);
    t += 6000;
    await h.ld.onMessage(msg('!pos'));
    await h.ld.onMessage(msg('!pos', { channelId: OTHER_CH }));
    assert.equal(h.panels.reads, 3, 'the miss expired after 5 s, the hit did not');
    // A panel posted in OTHER_CH: forgotten at once, so !join there works without waiting.
    h.panels.rows.push(panelRow({ profileId: PID, channelId: OTHER_CH, messageId: '454545454545454545' }));
    h.ld.forget([OTHER_CH]);
    const j = msg('!join', { channelId: OTHER_CH });
    assert.equal((await h.ld.onMessage(j)).handled, true);
    assert.equal(j.replies[0].content, 'Maple Fan joined the line-up at #1.');
    // lineup-panel.js post() and remove() announce the channels (here and through the cache bus).
    const { onPanelChannelsChanged, panelChannelsChanged } = await P();
    const heard = [];
    onPanelChannelsChanged((ids) => heard.push(ids));
    panelChannelsChanged([CH, CH, null, 'junk', OTHER_CH]);
    assert.deepEqual(heard, [[CH, OTHER_CH]]);
    const src = readFileSync(new URL('../core/stream-bot/community/lineup-panel.js', import.meta.url), 'utf8');
    assert.match(src, /panelChannelsChanged\(\[c, old\?\.channelId\]\)/);
    assert.match(src, /panelChannelsChanged\(\[row\.channelId\]\)/);
});

test('message: one command per member and profile every 10 s (a repeat is silent); a secret in the note is refused', async () => {
    let t = 1_000_000;
    const h = await harness({ cooldownMs: 10_000, now: () => t });
    const a = msg('!join');
    await h.ld.onMessage(a);
    assert.equal(a.replies.length, 1);
    const b = msg('!pos');
    const out = await h.ld.onMessage(b);
    assert.equal(out.handled, true);
    assert.equal(out.result, 'cooldown');
    assert.equal(b.replies.length, 0);
    const other = msg('!join', { user: { id: '900000000000000002', username: 'pip' }, displayName: 'Pip' });
    await h.ld.onMessage(other);
    assert.equal(other.replies[0].content, 'Pip joined the line-up at #2.', 'another member is not slowed down');
    t += 10_001;
    const c = msg('!pos');
    await h.ld.onMessage(c);
    assert.equal(c.replies[0].content, 'Maple Fan, you are #1 of 2.');
    t += 10_001;
    const sec = msg(`!join ${SECRET}`);
    await h.ld.onMessage(sec);
    assert.equal(sec.replies[0].content, 'That note looks like a password or a token, so it was not saved. Leave it out.');
    assert.equal((await h.state()).list[0].note, '');
});

test('message: "already in line" and "not in line" are read without the row lock; names are markdown-escaped', async () => {
    const h = await harness();
    let locks = 0;
    const upd = h.store.updateSettingsKey;
    h.store.updateSettingsKey = (...a) => { locks++; return upd(...a); };
    const who = { user: { id: '900000000000000003', username: 'star' }, displayName: '*Star*_Pip' };
    const j = msg('!join', who);
    await h.ld.onMessage(j);
    assert.equal(j.replies[0].content, '\\*Star\\*\\_Pip joined the line-up at #1.');
    assert.equal(locks, 1);
    await h.ld.onMessage(msg('!join', who));
    await h.ld.onMessage(msg('!leave'));
    await h.ld.onMessage(msg('!pos', who));
    assert.equal(locks, 1, 'already in line, not in line and !pos take no lock');
    await h.ld.onMessage(msg('!join new note', who));
    assert.equal(locks, 2, 'a new note is a change');
    const closed = await harness({ open: false });
    let closedLocks = 0;
    const cu = closed.store.updateSettingsKey;
    closed.store.updateSettingsKey = (...a) => { closedLocks++; return cu(...a); };
    await closed.ld.onMessage(msg('!join'));
    assert.equal(closedLocks, 0, 'a closed line-up is answered from the read');
});

test('message: Discord and chat joins at the same moment all land (the same serialised read-modify-write)', async () => {
    const h = await harness({ settings: { lineup: { max: 100 } } });
    const P1 = { id: PID };
    const jobs = [];
    for (let i = 0; i < 10; i++) {
        jobs.push(h.ld.onMessage(msg(`!join d${i}`, { user: { id: `90000000000000010${i}`, username: `disc${i}` }, displayName: `Disc ${i}` })));
        jobs.push(h.games.run(P1, 'join', { ev: { platform: 'twitch', type: 'chat', user: { id: `t${i}`, login: `tw${i}`, name: `Tw${i}`, roles: [] } }, input: `t${i}` }));
    }
    await Promise.all(jobs);
    const st = await h.state();
    assert.equal(st.list.length, 20);
    assert.equal(st.list.filter((e) => e.platform === 'discord').length, 10);
});

// ───────────────────────────────────────────── the panel's buttons

test('buttons: Join without a note setting joins at once (ephemeral); Leave and My spot answer', async () => {
    const { PANEL_BUTTONS } = await P();
    const h = await harness();
    const j = inter(PANEL_BUTTONS.join);
    assert.equal(await h.ld.onButton(j), true);
    assert.deepEqual(j.calls[0], ['deferReply', { flags: 64 }]);
    assert.equal(lastText(j), 'Maple Fan joined the line-up at #1.');
    assert.equal((await h.state()).list[0].key, 'discord:900000000000000001');
    const p = inter(PANEL_BUTTONS.pos);
    await h.ld.onButton(p);
    assert.equal(lastText(p), 'Maple Fan, you are #1 of 1.');
    const l = inter(PANEL_BUTTONS.leave);
    await h.ld.onButton(l);
    assert.equal(lastText(l), 'Maple Fan left the line-up.');
    assert.equal((await h.state()).list.length, 0);
    assert.equal(await h.ld.onButton(inter('something_else')), false, 'not ours');
});

test('buttons: Join opens a note form when notes are asked for; the form joins with the note', async () => {
    const { PANEL_BUTTONS } = await P();
    const h = await harness({ settings: { lineup: { requireNote: true } } });
    await h.ld.panelsIn(CH); // the panel and its note setting are cached (as after any earlier use of the channel)
    await new Promise(setImmediate); await new Promise(setImmediate); await new Promise(setImmediate);
    let reads = 0;
    const so = h.games.settingsOf;
    h.games.settingsOf = (...a) => { reads++; return so(...a); };
    const panelReads = h.panels.reads;
    const j = inter(PANEL_BUTTONS.join);
    await h.ld.onButton(j);
    assert.equal(reads, 0, 'no settings read before the form');
    assert.equal(h.panels.reads, panelReads, 'no panel read before the form');
    assert.equal(j.calls.length, 1);
    const [kind, modal] = j.calls[0];
    assert.equal(kind, 'showModal');
    assert.equal(modal.custom_id, PANEL_BUTTONS.modal);
    const { label, component: input } = modal.components[0];
    assert.equal(input.custom_id, 'note');
    assert.equal(input.required, true);
    assert.equal(input.max_length, 80);
    assert.ok(label.length <= 45 && modal.title.length <= 45);
    assert.equal((await h.state()).list.length, 0, 'nothing happens until the form is sent');
    const f = inter(PANEL_BUTTONS.modal, { note: 'MapleIGN' });
    assert.equal(await h.ld.onModal(f), true);
    assert.equal(lastText(f), 'Maple Fan joined the line-up at #1.');
    assert.equal((await h.state()).list[0].note, 'MapleIGN');
    const f2 = inter(PANEL_BUTTONS.modal, { note: 'NewName' });
    await h.ld.onModal(f2);
    assert.equal(lastText(f2), 'Maple Fan, your note is saved. You are #1.');
    assert.equal(await h.ld.onModal(inter('other_modal')), false);
    // Open or closed is checked when the form is sent.
    await h.games.lineup.setOpen({ id: PID }, false);
    const late = inter(PANEL_BUTTONS.modal, { user: { id: '900000000000000002', username: 'pip' }, displayName: 'Pip', note: 'PipIGN' });
    await h.ld.onModal(late);
    assert.equal(lastText(late), 'The line-up is closed right now.');
    assert.deepEqual(late.calls[0], ['deferReply', { flags: 64 }]);
    const sec = inter(PANEL_BUTTONS.modal, { note: SECRET });
    await h.ld.onModal(sec);
    assert.equal(lastText(sec), 'That note looks like a password or a token, so it was not saved. Leave it out.');
});

test('buttons: a second press within 10 s gets an ephemeral "slow down"', async () => {
    const { PANEL_BUTTONS } = await P();
    let t = 1_000_000;
    const h = await harness({ cooldownMs: 10_000, now: () => t });
    await h.ld.onButton(inter(PANEL_BUTTONS.join));
    const again = inter(PANEL_BUTTONS.pos);
    await h.ld.onButton(again);
    assert.deepEqual(again.calls, [['reply', { content: 'Slow down: try again in a few seconds.', flags: 64, allowedMentions: { parse: [] } }]]);
    t += 10_001;
    const later = inter(PANEL_BUTTONS.pos);
    await h.ld.onButton(later);
    assert.equal(lastText(later), 'Maple Fan, you are #1 of 1.');
});

test('buttons: an interaction on a message that is not the panel (or from another server, channel or bot) is refused', async () => {
    const { PANEL_BUTTONS } = await P();
    const { LINEUP_DISCORD_TEXT } = await D();
    const h = await harness();
    const cases = [
        inter(PANEL_BUTTONS.join, { messageId: '999999999999999999' }),
        inter(PANEL_BUTTONS.join, { guildId: '888888888888888888' }),
        inter(PANEL_BUTTONS.join, { channelId: OTHER_CH }),
        inter(PANEL_BUTTONS.join, { botId: OTHER_BOT }),
        inter(PANEL_BUTTONS.join, { messageId: null }),
        inter(PANEL_BUTTONS.modal, { messageId: '999999999999999999', note: 'x' }),
    ];
    for (const i of cases) {
        assert.equal(i.customId === PANEL_BUTTONS.modal ? await h.ld.onModal(i) : await h.ld.onButton(i), true);
        assert.equal(lastText(i), LINEUP_DISCORD_TEXT.notPanel);
        assert.equal(i.calls.find(([k]) => k === 'reply')?.[1]?.flags, 64);
    }
    assert.equal((await h.state()).list.length, 0);
    assert.deepEqual(h.changes, []);
});

test('buttons: a panel posted after the channel was cached is found by reading again', async () => {
    const { PANEL_BUTTONS } = await P();
    const h = await harness({ rows: [] });
    await h.ld.onMessage(msg('!pos')); // caches "no panel here"
    h.panels.rows.push(panelRow());
    const j = inter(PANEL_BUTTONS.join);
    await h.ld.onButton(j);
    assert.equal(lastText(j), 'Maple Fan joined the line-up at #1.');
});

test('panel: the build has the Join / Leave / My spot row and stays inside Discord limits', async () => {
    const { buildLineupPanel, lineupPanelView, PANEL_BUTTONS } = await P();
    const stars = Array.from({ length: 600 }, (_, i) => ({ key: `discord:${i}`, platform: 'discord', name: '*'.repeat(60), note: '_'.repeat(80) }));
    const p = buildLineupPanel(lineupPanelView({ title: '*'.repeat(300), lineup: { open: true, playing: stars.slice(0, 100), list: stars.slice(100) }, live: { platform: 'twitch', category: '~'.repeat(300) } }));
    assert.equal(p.components.length, 1);
    const row = p.components[0];
    assert.equal(row.type, 1);
    assert.deepEqual(row.components.map((b) => [b.type, b.label, b.custom_id]), [[2, 'Join', PANEL_BUTTONS.join], [2, 'Leave', PANEL_BUTTONS.leave], [2, 'My spot', PANEL_BUTTONS.pos]]);
    for (const b of row.components) { assert.ok(b.custom_id.length <= 100); assert.ok(b.label.length <= 80); assert.ok([1, 2, 3, 4].includes(b.style)); }
    assert.ok(Object.values(PANEL_BUTTONS).every((id) => id.startsWith('sblineup:')));
    const e = p.embeds[0];
    assert.ok(e.title.length <= 256 && e.fields.every((f) => f.value.length <= 1024));
    const total = e.title.length + e.description.length + e.footer.text.length + e.fields.reduce((s, f) => s + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000);
    assert.deepEqual(p.allowedMentions, { parse: [] });
    p.components[0].components[0].label = 'changed';
    assert.equal(buildLineupPanel(lineupPanelView({ title: 'x', lineup: { open: false, playing: [], list: [] } })).components[0].components[0].label, 'Join', 'every build gets its own row');
});

// ───────────────────────────────────────────── moderators and chat

test('chat: moderators find Discord entries by name; the list says (Discord); Twitch !pos is unaffected', async () => {
    const h = await harness();
    const P1 = { id: PID };
    await h.ld.onMessage(msg('!join MapleIGN'));
    await h.ld.onMessage(msg('!join', { user: { id: '900000000000000002', username: 'pipsqueak' }, displayName: 'Pip' }));
    const mod = { id: 'm1', login: 'mod_moss', name: 'Mod_Moss', roles: ['moderator'] };
    const run = (cmd, input, user = mod) => h.games.run(P1, cmd, { ev: { platform: 'twitch', type: 'chat', user }, input });
    assert.match((await run('lineup', '')).reply, /1\. Maple Fan \(MapleIGN\) \(Discord\), 2\. Pip \(Discord\)/);
    assert.equal((await run('move', '@pipsqueak 1')).reply, 'Moved Pip to #1.');
    assert.equal((await run('lineup', 'remove @Maple')).reply, 'Maple is not in the line-up.', 'a first word of a display name is not a name');
    assert.equal((await run('lineup', 'remove @maplefan')).reply, 'Took Maple Fan out of the line-up.');
    // A Twitch viewer whose id happens to be the same digits is someone else.
    const tw = { id: '900000000000000002', login: 'twpip', name: 'TwPip', roles: [] };
    assert.equal((await run('pos', '', tw)).reply, 'TwPip, you are not in the line-up. Type !join to get in.');
    assert.equal((await h.games.run(P1, 'leave', { ev: { platform: 'twitch', type: 'chat', user: tw }, input: '' })).reply, null);
    assert.deepEqual((await h.state()).list.map((e) => e.key), ['discord:900000000000000002']);
    // Chat events never take platform 'discord' through run().
    assert.equal((await h.games.run(P1, 'join', { ev: { platform: 'discord', type: 'chat', user: { id: '1', login: 'x', name: 'X', roles: [] } }, input: '' })).reply, null);
});

// ───────────────────────────────────────────── privacy

function privacyFakes(queues) {
    const store = fakeStore();
    const queries = [];
    const db = {
        async query(sql, params) {
            queries.push({ sql, params });
            const likes = params || [];
            const rows = [...queues.keys()].filter((pid) => likes.some((l) => JSON.stringify(store.peek('viewerQueue', pid) || {}).includes(String(l).replace(/^%|%$/g, ''))))
                .map((pid) => ({ id: pid, display_name: `Streamer ${pid}` }));
            return [rows];
        },
    };
    return { store, db, queries, init: async () => { for (const [pid, q] of queues) await store.setSettingsKey(pid, 'viewerQueue', q); } };
}

test('privacy: a Discord user\'s export and delete cover their Discord places, and nobody else\'s', async () => {
    const { lineupExport, lineupDelete, withDiscordAccount } = await LP();
    const me = '900000000000000001';
    const at = new Date().toISOString();
    const E = (platform, id, name, note = '') => ({ key: `${platform}:${id}`, platform, id, login: name.toLowerCase(), name, note, sub: false, at });
    const f = privacyFakes(new Map([
        [1, { v: 2, open: true, playing: [E('discord', me, 'Maple', 'IGN')], list: [E('twitch', me, 'SameDigits'), E('discord', '900000000000000002', 'Pip')] }],
        [2, { v: 2, open: true, playing: [], list: [E('kick', '5', 'K'), E('discord', me, 'Maple')] }],
    ]));
    await f.init();
    const accounts = withDiscordAccount([{ platform: 'kick', id: '5' }], me);
    assert.deepEqual(accounts, [{ platform: 'kick', id: '5' }, { platform: 'discord', id: me }]);
    assert.deepEqual(withDiscordAccount(accounts, me), accounts, 'not twice');
    assert.deepEqual(withDiscordAccount([], 'not-an-id'), []);

    const out = await lineupExport({ db: f.db, store: f.store, accounts: withDiscordAccount([], me) });
    const rows = out.tables.stream_bot_lineup_places_about_you;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => [r.streamer, r.status, r.platform, r.name]).sort(), [['Streamer 1', 'playing now', 'discord', 'Maple'], ['Streamer 2', 'waiting', 'discord', 'Maple']]);
    assert.ok(!JSON.stringify(rows).includes('SameDigits') && !JSON.stringify(rows).includes('Pip'));

    const changed = [];
    const del = await lineupDelete({ db: f.db, store: f.store, accounts: withDiscordAccount([], me), onLineupChange: (pid) => changed.push(pid) });
    assert.deepEqual(del, { stream_bot_lineup_places: 2 });
    assert.deepEqual(changed.sort(), [1, 2]);
    assert.deepEqual(f.store.peek('viewerQueue', 1).list.map((e) => e.key), [`twitch:${me}`, 'discord:900000000000000002']);
    assert.deepEqual(f.store.peek('viewerQueue', 1).playing, []);
    assert.deepEqual(f.store.peek('viewerQueue', 2).list.map((e) => e.key), ['kick:5']);

    // /privacy (core/stream-bot/privacy.js) passes the Discord account in both the export and the delete.
    const src = readFileSync(new URL('../core/stream-bot/privacy.js', import.meta.url), 'utf8');
    assert.match(src, /lineupExport\(\{ db, store, accounts: withDiscordAccount\(await viewerAccounts\(userId\), userId\)/);
    assert.match(src, /lineupDelete\(\{ db, store, accounts: withDiscordAccount\(accounts, userId\), onLineupChange \}\)/);
});

// ───────────────────────────────────────────── wiring

test('wiring: the panel edit is scheduled here and through the cache bus; the events and the registry route to the module', async () => {
    const { servePanelSchedules, notifyPanel } = await D();
    const got = [];
    servePanelSchedules({ schedule: (pid) => got.push(pid) });
    notifyPanel(PID);
    assert.deepEqual(got, [PID]);
    const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
    // messageCreate: after the secret scanner, before the prefix commands, and the message stops there; the default bot in
    // a server with a custom bot still answers its own panel and stops.
    const mc = read('../events/messageCreate.js');
    const hook = mc.indexOf('if (lineupCommand && await lineupHandled()) return;');
    assert.ok(hook > 0);
    assert.ok(mc.indexOf('if (await scanSecrets(message)) return;') < hook, 'after the secret scanner');
    assert.ok(hook < mc.indexOf('if (await handlePrefixCommand(message)) return;'), 'before the prefix commands');
    assert.match(mc, /handleDiscordLineupMessage\(message\)/);
    assert.match(mc, /if \(lineupCommand\) await lineupHandled\(\);\s*return;/);
    assert.ok(!/onDiscordMessage\?\.\(message\)\)\.catch\(\(\) => \{\}\);\s*\n\s*\}\s*\n/.test(mc.slice(mc.indexOf('lineup'), hook)), 'no fire-and-forget line-up hook');
    const reg = read('../interactions/handlerRegistry.js');
    assert.match(reg, /'sblineup:': handleLineupButton/);
    assert.match(reg, /'sblineup:note': handleLineupModal/);
    assert.match(read('../events/interactionCreate.js'), /startsWith\('sblineup:'\)/);
    assert.match(read('../core/stream-bot/community/index.js'), /servePanelSchedules\(panel\)/);
});
