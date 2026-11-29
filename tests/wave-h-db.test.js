import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import { up, down } from '../migrations/511_wave_h_ecosystem.js';
import { createStore } from '../core/stream-bot/store.js';
import { fakeEncryption } from './fixtures/stream-bot-tables.js';
import { commandChannelsForProfile, listCustomCommands, addCustomCommand, editCustomCommand, runChatEdit, sweepExpired } from '../services/certifried-bot/command-edit.js';
import { getCommand, invalidateChannelCache } from '../services/certifried-bot/command-registry.js';
import { createPrizeStore, createScheduleStore, cleanSchedule } from '../services/certifried-bot/giveaway-prizes.js';
import { createEditorStore } from '../core/stream-bot/activity/editors.js';
import { createActivityLog, setActivityLog } from '../core/stream-bot/activity/log.js';
import { platformExport, platformDelete } from '../core/platform-account-privacy.js';

/*
 * Wave H (migration 511) on the throwaway CI MariaDB: the migration runs twice, down and up again; the command store, the registry's
 * options, chat edits, prize keys (one-time reveal, return, wipe), schedules, editors and the activity log against real SQL; and the
 * privacy export never shows a prize key. Fixture rows are made and removed here. Never production or staging data.
 */
const tag = crypto.randomBytes(3).toString('hex');
let profile; let store; let channelRow; let tokesUser; let conn;
const activity = createActivityLog({ db: pool });

test.before(async () => {
    await up(pool); await up(pool);
    await down(pool); await up(pool);
    setActivityLog(activity);
    store = createStore({ db: pool, encryption: fakeEncryption });
    profile = await store.ensureProfile(`whtest-${tag}`, 'Wave H test');
    await store.linkChannel(profile.id, { platform: 'twitch', platformUserId: `91${tag.replace(/\D/g, '1')}`.slice(0, 12), login: `wh_${tag}`, displayName: 'WH', verifiedVia: 'stream_bot_grant' });
    const ch = (await store.listChannels(profile.id))[0];
    const [u] = await pool.query('INSERT INTO tokes_users (primary_name) VALUES (?)', [`wh-${tag}`]);
    tokesUser = u.insertId;
    const [c] = await pool.query("INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token) VALUES (?, 'twitch', ?, ?, 'x')", [tokesUser, ch.platform_user_id, ch.login]);
    conn = c.insertId;
    const [t] = await pool.query("INSERT INTO tokes_channels (owner_id, connection_id, platform, channel_id, channel_name, features_enabled) VALUES (?, ?, 'twitch', ?, ?, ?)",
        [tokesUser, conn, ch.platform_user_id, ch.login, JSON.stringify({ commands: true, chat_cmd_edit: 'mods' })]);
    channelRow = t.insertId;
});
test.after(async () => {
    await pool.query('DELETE FROM tokes_channels WHERE id = ?', [channelRow]).catch(() => {});
    await pool.query('DELETE FROM tokes_platform_connections WHERE id = ?', [conn]).catch(() => {});
    await pool.query('DELETE FROM tokes_users WHERE id = ?', [tokesUser]).catch(() => {});
    await pool.query('DELETE FROM stream_bot_profiles WHERE id = ?', [profile.id]).catch(() => {});
    await pool.end().catch(() => {});
});

test('the command store, the registry options and chat edits on real tables, logged', async () => {
    const chans = await commandChannelsForProfile(pool, profile.id);
    assert.deepEqual(chans.map((c) => c.id), [channelRow]);
    assert.equal((await addCustomCommand(pool, channelRow, { name: 'hug', response: 'hugs {{args}}', options: { reply: 'reply', when: 'live', crowd: { count: 3, seconds: 30 } } }, { profileId: profile.id, actor: { kind: 'owner', name: 'WH' } })).ok, true);
    invalidateChannelCache(channelRow);
    const cmd = await getCommand(channelRow, 'hug');
    assert.deepEqual([cmd.isCustom, cmd.options.reply, cmd.options.when, cmd.options.crowd.count], [true, 'reply', 'live', 3]);
    const line = await runChatEdit('editcmd', ['!hug', 'reply=mention', 'new', 'text'], { db: pool, channelRowId: channelRow, features: { chat_cmd_edit: 'mods' }, platform: 'twitch', userId: '5', username: 'modjo', isMod: true, isBroadcaster: false });
    assert.match(line, /!hug changed/);
    const [row] = await listCustomCommands(pool, channelRow);
    assert.deepEqual([row.response, row.options.reply, row.options.when], ['new text', 'mention', 'live']);
    const log = await activity.list(profile.id, { area: 'commands' });
    assert.deepEqual(log.map((e) => [e.kind, e.action, e.target]), [['chat', 'edit', '!hug'], ['owner', 'add', '!hug']], 'the chat edit found its profile from the channel');
    assert.equal(log[0].actor, 'modjo');
    await editCustomCommand(pool, channelRow, 'hug', { options: { expiresAt: new Date(Date.now() + 86_400_000).toISOString(), onExpiry: 'delete' } }, { profileId: profile.id, actor: { kind: 'owner' } });
    assert.deepEqual(await sweepExpired(pool, Date.now() + 2 * 86_400_000), { off: 0, deleted: 1 });
    assert.equal((await listCustomCommands(pool, channelRow)).length, 0);
});

test('prize keys: encrypted at rest, one-time reveal to the winner, back to the list, wiped, never exported', async () => {
    let t = Date.now();
    const enc = { encrypt: (s) => ({ v: Buffer.from(s).toString('base64') }), decrypt: (o) => Buffer.from(o.v, 'base64').toString() };
    const p = createPrizeStore({ db: pool, encryption: enc, now: () => t });
    assert.equal((await p.addKeys(channelRow, 'steam', 'Game | FAKE-AAAA-0001\nFAKE-AAAA-0002')).added, 2);
    const [raw] = await pool.query('SELECT key_enc FROM tokes_giveaway_prize_keys WHERE channel_id = ?', [channelRow]);
    assert.ok(raw.every((r) => !String(r.key_enc).includes('FAKE-AAAA')));
    const a = await p.assign(channelRow, 'steam', { giveawayId: 1, platform: 'twitch', userId: '424242', name: 'ann' });
    const b = await p.assign(channelRow, 'steam', { giveawayId: 2, platform: 'twitch', userId: '535353', name: 'bo' });
    assert.equal((await p.assign(channelRow, 'steam', { giveawayId: 3, platform: 'twitch', userId: '1', name: 'cy' })).error, 'no_keys');
    assert.equal((await p.reveal(a.token, [{ platform: 'twitch', id: '535353' }])).error, 'not_winner');
    assert.equal((await p.reveal(a.token, [{ platform: 'twitch', id: '424242' }])).key, 'FAKE-AAAA-0001');
    assert.equal((await p.reveal(a.token, [{ platform: 'twitch', id: '424242' }])).error, 'already');
    const ex = await platformExport(pool, [{ platform: 'twitch', id: '424242' }]);
    const rows = ex.tables.tokes_giveaway_prize_keys?.rows || [];
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes('FAKE-AAAA') && !JSON.stringify(rows).includes(Buffer.from('FAKE-AAAA-0001').toString('base64')), 'the export never carries the key');
    t += 31 * 86_400_000;
    assert.deepEqual(await p.sweep(), { returned: 1, wiped: 1 });
    assert.equal(await p.readyCount(channelRow, 'steam'), 1, 'bo never opened theirs: it went back');
    assert.equal((await p.reveal(b.token, [{ platform: 'twitch', id: '535353' }])).error, 'not_found');
    const del = await platformDelete(pool, [{ platform: 'twitch', id: '424242' }]);
    assert.equal(del.deleted.tokes_giveaway_prize_keys, 1);
});

test('schedules save, list, come due and are marked', async () => {
    const s = createScheduleStore({ db: pool, now: () => Date.now() - 120_000 });
    const v = cleanSchedule({ title: 'Nightly', keyword: 'join', pool: 'steam', enabled: true });
    const r = await s.save(channelRow, null, v.value);
    assert.equal(r.ok, true);
    const due = await createScheduleStore({ db: pool }).due();
    assert.ok(due.some((x) => x.id === r.id));
    await s.mark(r.id, { lastResult: 'Waiting: the channel is not live.', nextRunAt: new Date(Date.now() + 3600_000) });
    assert.equal((await s.list(channelRow))[0].lastResult, 'Waiting: the channel is not live.');
    assert.equal((await s.remove(channelRow, r.id)).ok, true);
});

test('editors: invite once, accept, grant, change areas, revoke; the owner cannot accept their own', async () => {
    const e = createEditorStore({ db: pool });
    assert.equal(await e.available(), true);
    const inv = await e.invite(profile.id, { label: 'Rowan', areas: ['commands', 'timers', 'nope'] });
    assert.deepEqual(inv.editor.areas, ['commands', 'timers']);
    const [hashRows] = await pool.query('SELECT invite_hash FROM stream_bot_editors WHERE id = ?', [inv.editor.id]);
    assert.notEqual(hashRows[0].invite_hash, inv.code, 'only the hash is stored');
    assert.match((await e.accept(inv.code, { userId: `whtest-${tag}` })).error, /your own channel/);
    const ok = await e.accept(inv.code, { userId: `ed-${tag}`, userName: 'rowan' });
    assert.equal(ok.ok, true);
    assert.equal((await e.accept(inv.code, { userId: `ed2-${tag}` })).ok, false, 'an invite works once');
    assert.deepEqual((await e.grantFor(profile.id, `ed-${tag}`)).areas, ['commands', 'timers']);
    assert.equal((await e.editableBy(`ed-${tag}`))[0].profileId, profile.id);
    await e.update(profile.id, inv.editor.id, { areas: ['giveaways'] });
    assert.deepEqual((await e.grantFor(profile.id, `ed-${tag}`)).areas, ['giveaways']);
    await e.revoke(profile.id, inv.editor.id);
    assert.equal(await e.grantFor(profile.id, `ed-${tag}`), null);
});
