import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { followIds, readSettings, remapValue, restoreSettings } from '../core/backup-settings.js';
import { setRunDir, startRestore } from '../core/backup-restore.js';
import { referencedIds } from '../core/tune-up/tune-up-model.js';
import { createSnapshot } from '../utils/backup-utils.js';
import { fakeGuild } from './fixtures/fake-discord-guild.js';
import { fakeJobs } from './fixtures/fake-long-jobs.js';
import { fakeSettingsDb } from './fixtures/fake-settings-db.js';

/*
 * COM-7: a backup holds the roles on role panels, the questions of ticket forms and the newer settings pages, and after a
 * restore every setting names the roles and channels that were made again. What the bot counts itself is never set back.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-settings-'));
setRunDir(dir);
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });

const G = '100000000000000001', OTHER = '100000000000000002';
const MOD = '200000000000000001', FAN = '200000000000000002', PLAY = '300000000000000001', RULES = '300000000000000002';
const none = (async function* () { /* no earlier backups */ })();

const settings = () => fakeSettingsDb({
    reaction_role_panels: { key: ['id'], rows: [
        { id: 5, guild_id: G, channel_id: RULES, message_id: '900000000000000005', panel_name: 'Pick a role' },
        { id: 6, guild_id: OTHER, channel_id: '300000000000000099', message_id: '900000000000000006', panel_name: 'Elsewhere' }] },
    reaction_role_mappings: { key: ['id'], rows: [
        { id: 11, panel_id: 5, role_id: FAN, label: 'Fan' }, { id: 12, panel_id: 5, role_id: MOD, label: 'Helper' }, { id: 13, panel_id: 6, role_id: '200000000000000099', label: 'Not ours' }] },
    ticket_forms: { key: ['form_id'], unique: [['guild_id', 'form_name']], cascade: [['form_submissions', 'form_id']], rows: [{ form_id: 3, guild_id: G, form_name: 'Apply', submit_channel_id: PLAY }] },
    ticket_form_questions: { key: ['question_id'], rows: [{ question_id: 31, form_id: 3, question_text: 'Why?' }] },
    form_submissions: { key: ['submission_id'], rows: [{ submission_id: 1, form_id: 3, guild_id: G, answers: 'long text' }] },
    guild_feature_config: { key: ['guild_id', 'feature_key'], rows: [
        { guild_id: G, feature_key: 'arcade', config: JSON.stringify({ lfg_ping_role_id: FAN, lfg_channel_id: PLAY }) },
        { guild_id: G, feature_key: 'security_drift', config: '{"problems":[]}' }] },
    counting_channels: { key: ['id'], unique: [['channel_id']], rows: [{ id: 7, guild_id: G, channel_id: PLAY, current_count: 1200, highest_count: 1300, last_user_id: '400000000000000001', fail_mode: 'reset' }] },
    youtube_feeds: { key: ['id'], columns: ['seen_video_ids', 'last_video_id'], rows: [{ id: 2, guild_id: G, youtube_channel_id: 'UCx', discord_channel_id: PLAY, last_video_id: 'new', seen_video_ids: '["new"]', custom_message: 'New video' }] },
    twitch_role_sync_config: { key: ['guild_id'], columns: ['broadcaster_token'], rows: [{ guild_id: G, broadcaster_token: 'sealed', vip_role_id: FAN, enabled: 1 }] },
    giveaway_host_roles: { key: ['guild_id', 'role_id'], rows: [{ guild_id: G, role_id: MOD, added_by: '400000000000000001' }] },
});
const server = (extra = {}) => fakeGuild({ id: G, roles: [{ id: MOD, name: 'Mod', position: 5 }, { id: FAN, name: 'Fan', position: 4 }], channels: [{ id: PLAY, name: 'play' }, { id: RULES, name: 'rules' }], ...extra });
const row = (db, table, id) => db.rows(table).find(r => Object.values(r).includes(id));

test('role buttons, form questions and feature settings are in a backup; sign-ins and marks are not', async () => {
    const snap = await createSnapshot(server(), { earlier: none, db: settings() });
    assert.deepEqual(snap.botConfig.reaction_role_mappings.map(r => r.id), [11, 12], 'and no other server\'s');
    assert.equal(snap.botConfig.ticket_form_questions[0].question_text, 'Why?');
    assert.deepEqual(snap.botConfig.guild_feature_config.map(r => r.feature_key), ['arcade'], 'the result of the permission check is no setting');
    assert.ok(!('broadcaster_token' in snap.botConfig.twitch_role_sync_config[0]));
    assert.ok(!('seen_video_ids' in snap.botConfig.youtube_feeds[0]));
    assert.equal(snap.botConfig.form_submissions, undefined);
});

test('after a raid: roles and channels come back with new ids, and every setting names them', async () => {
    const db = settings();
    const snapshot = await createSnapshot(server(), { earlier: none, db });
    // The raid deleted a role and a channel. The counting went on, and a panel was made after the backup.
    db.rows('counting_channels')[0].current_count = 1250;
    db.rows('reaction_role_panels').push({ id: 8, guild_id: G, channel_id: RULES, message_id: '900000000000000008', panel_name: 'Newer' }, { id: 9, guild_id: G, channel_id: PLAY, message_id: '900000000000000009', panel_name: 'In the deleted channel' });
    db.rows('reaction_role_mappings').push({ id: 18, panel_id: 8, role_id: FAN, label: 'Fan too' }, { id: 19, panel_id: 9, role_id: MOD, label: 'Mod' });
    const guild = fakeGuild({ id: G, roles: [{ id: MOD, name: 'Mod', position: 5 }], channels: [{ id: RULES, name: 'rules' }] });
    const refreshed = [];
    const deps = { pool: db, jobs: fakeJobs(), pace: 0, sleep: async () => {}, refreshPanel: async ({ panelId }) => { refreshed.push(panelId); return panelId === 9 ? 'message_gone' : 'updated'; } };
    const r = await startRestore({ guild, backupRow: { id: 1, snapshot_name: 'Before', snapshot_json: JSON.stringify(snapshot) }, source: 'test', deps });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.summary.update.some(l => /settings at the roles and channels that are made again/.test(l)), r.summary.update.join('\n'));
    assert.equal(r.summary.update.filter(l => /reaction_role_mappings/.test(l)).length, 0, 'the preview names no database tables');
    const run = await r.done;
    assert.equal(run.status, 'done', JSON.stringify(run.failed));
    const fan = [...guild.roles.cache.values()].find(x => x.name === 'Fan').id;
    const play = [...guild.channels.cache.values()].find(x => x.name === 'play').id;
    assert.notEqual(fan, FAN); assert.notEqual(play, PLAY);

    assert.equal(row(db, 'reaction_role_mappings', 11).role_id, fan);
    assert.equal(row(db, 'reaction_role_mappings', 12).role_id, MOD, 'a role that is still there keeps its id');
    assert.equal(row(db, 'reaction_role_mappings', 18).role_id, fan, 'also on the panel that is newer than the backup');
    assert.deepEqual(JSON.parse(db.rows('guild_feature_config')[0].config), { lfg_ping_role_id: fan, lfg_channel_id: play });
    assert.equal(db.rows('ticket_forms')[0].submit_channel_id, play);
    assert.equal(db.rows('twitch_role_sync_config')[0].vip_role_id, fan);
    assert.equal(db.rows('twitch_role_sync_config')[0].broadcaster_token, 'sealed');
    assert.deepEqual([db.rows('counting_channels')[0].channel_id, db.rows('counting_channels')[0].current_count], [play, 1250], 'the count is not set back');
    assert.equal(db.rows('youtube_feeds')[0].seen_video_ids, '["new"]', 'the feed does not post old videos again');
    assert.equal(row(db, 'reaction_role_mappings', 13).role_id, '200000000000000099', 'another server\'s panel is left alone');

    // The buttons on Discord carry the role ids, so the posted panels are updated.
    assert.deepEqual(refreshed, [5, 8, 9]);
    assert.ok(run.log.some(l => /"In the deleted channel" is not in its channel any more/.test(l)), run.log.join('\n'));
    assert.ok(r.summary.notes.some(n => /Post those again/.test(n)));
});

test('the settings follow the new ids also when they are not restored themselves', async () => {
    const db = settings();
    const snapshot = await createSnapshot(server(), { earlier: none, db });
    db.rows('ticket_forms')[0].form_name = 'Changed since';
    const guild = fakeGuild({ id: G, roles: [{ id: MOD, name: 'Mod', position: 5 }], channels: [{ id: PLAY, name: 'play' }, { id: RULES, name: 'rules' }] });
    const r = await startRestore({ guild, options: { restoreBotConfig: false }, backupRow: { id: 1, snapshot_name: 'x', snapshot_json: JSON.stringify(snapshot) }, source: 'test',
        deps: { pool: db, jobs: fakeJobs(), pace: 0, sleep: async () => {}, refreshPanel: async () => 'updated' } });
    assert.equal((await r.done).status, 'done');
    const fan = [...guild.roles.cache.values()].find(x => x.name === 'Fan').id;
    assert.equal(row(db, 'reaction_role_mappings', 11).role_id, fan);
    assert.equal(db.rows('ticket_forms')[0].form_name, 'Changed since');
});

test('a role that could only be made after "Resume" is named in the settings too', async () => {
    const db = settings();
    const snapshot = await createSnapshot(server(), { earlier: none, db });
    const guild = fakeGuild({ id: G, roles: [{ id: MOD, name: 'Mod', position: 5 }], channels: [{ id: PLAY, name: 'play' }, { id: RULES, name: 'rules' }] });
    const create = guild.roles.create;
    guild.roles.create = async () => { throw Object.assign(new Error('Missing Permissions'), { status: 403 }); };
    const deps = { pool: db, jobs: fakeJobs(), pace: 0, sleep: async () => {}, refreshPanel: async () => 'updated' };
    const backupRow = { id: 1, snapshot_name: 'x', snapshot_json: JSON.stringify(snapshot) };
    const first = await startRestore({ guild, backupRow, source: 'test', deps });
    assert.equal((await first.done).status, 'done_with_errors');
    assert.equal(row(db, 'reaction_role_mappings', 11).role_id, FAN);
    guild.roles.create = create;
    const again = await startRestore({ guild, backupRow, resume: true, source: 'test', deps });
    const run = await again.done;
    assert.equal(run.status, 'done', JSON.stringify(run.failed));
    assert.equal(row(db, 'reaction_role_mappings', 11).role_id, [...guild.roles.cache.values()].find(x => x.name === 'Fan').id);
    assert.equal(run.completed.length, new Set(run.completed).size);
});

test('a row that is gone comes back with the backup\'s count; a row that is still there keeps its own', async () => {
    const db = settings();
    const rows = structuredClone(await readSettings(db, G, 'counting_channels'));
    Object.assign(db.rows('counting_channels')[0], { current_count: 5000, fail_mode: 'keep', last_user_id: '400000000000000002' });
    await restoreSettings(db, G, 'counting_channels', rows);
    assert.deepEqual([db.rows('counting_channels')[0].current_count, db.rows('counting_channels')[0].fail_mode, db.rows('counting_channels')[0].last_user_id], [5000, 'reset', '400000000000000002']);
    db.rows('counting_channels').length = 0;
    await restoreSettings(db, G, 'counting_channels', rows);
    assert.deepEqual([db.rows('counting_channels')[0].current_count, db.rows('counting_channels')[0].highest_count], [1200, 1300]);
});

test('"also remove" takes away what is newer, never what people sent in to something that stays', async () => {
    const db = settings();
    const forms = structuredClone(await readSettings(db, G, 'ticket_forms'));
    db.rows('ticket_forms').push({ form_id: 4, guild_id: G, form_name: 'Made since' }, { form_id: 9, guild_id: OTHER, form_name: 'Not ours' });
    db.rows('form_submissions').push({ submission_id: 2, form_id: 4, guild_id: G }, { submission_id: 3, form_id: 9, guild_id: OTHER });
    await restoreSettings(db, G, 'ticket_forms', forms, { replace: true });
    assert.deepEqual(db.rows('ticket_forms').map(r => r.form_id).sort(), [3, 9]);
    assert.deepEqual(db.rows('form_submissions').map(r => r.submission_id).sort(), [1, 3], 'the answers to the form that stays are kept');
});

test('what a clock acts on does nothing late: past reminders stay away, an announcement comes back switched off, a clip feed starts now', async () => {
    const now = new Date('2026-12-29T12:00:00Z');
    const db = fakeSettingsDb({
        // Everything kept for the server was deleted after the backup was made, or the reminders would stay as they are.
        server_backups: { key: ['id'], rows: [{ id: 1, guild_id: G, created_at: '2026-10-01T04:00:00Z' }] },
        guilds: { key: ['guild_id'], rows: [{ guild_id: G, data_purged_at: '2026-12-20T03:00:00Z' }] },
        reminders: { key: ['id'], columns: ['guild_id', 'user_id', 'remind_at', 'message'], rows: [] },
        scheduled_announcements: { key: ['id'], columns: ['guild_id', 'enabled', 'next_run', 'message_content'], rows: [] },
        twitch_clip_feeds: { key: ['id'], columns: ['guild_id', 'posted_from', 'enabled'], rows: [] },
    });
    await restoreSettings(db, G, 'reminders', [{ id: 1, guild_id: G, remind_at: '2026-12-25T10:00:00.000Z', message: 'late' }, { id: 2, guild_id: G, remind_at: '2027-01-02T10:00:00.000Z', message: 'soon' }], { now, backupId: 1 });
    assert.deepEqual(db.rows('reminders').map(r => r.id), [2]);
    const post = { id: 4, guild_id: G, enabled: 1, next_run: '2026-12-24T18:00:00.000Z', message_content: 'Tonight' };
    await restoreSettings(db, G, 'scheduled_announcements', [post], { now });
    assert.equal(db.rows('scheduled_announcements')[0].enabled, 0);
    Object.assign(db.rows('scheduled_announcements')[0], { enabled: 1, next_run: '2026-12-31 18:00:00', message_content: 'Edited' });
    await restoreSettings(db, G, 'scheduled_announcements', [post], { now });
    assert.deepEqual([db.rows('scheduled_announcements')[0].enabled, db.rows('scheduled_announcements')[0].next_run, db.rows('scheduled_announcements')[0].message_content], [1, '2026-12-31 18:00:00', 'Tonight'], 'one that is still there keeps its switch and its time');
    await restoreSettings(db, G, 'twitch_clip_feeds', [{ id: 6, guild_id: G, posted_from: '2026-06-01T00:00:00.000Z', enabled: 1 }], { now });
    assert.equal(db.rows('twitch_clip_feeds')[0].posted_from, '2026-12-29 12:00:00');
});

test('a row that needs a sign-in is changed while it is there, and not made without one', async () => {
    const db = settings();
    const rows = structuredClone(await readSettings(db, G, 'twitch_role_sync_config'));
    db.rows('twitch_role_sync_config')[0].vip_role_id = MOD;
    // An old backup still has the token it should not have.
    await restoreSettings(db, G, 'twitch_role_sync_config', [{ ...rows[0], broadcaster_token: 'old' }], { replace: true });
    assert.deepEqual(db.rows('twitch_role_sync_config'), [{ guild_id: G, broadcaster_token: 'sealed', vip_role_id: FAN, enabled: 1 }]);
    db.rows('twitch_role_sync_config').length = 0;
    await restoreSettings(db, G, 'twitch_role_sync_config', rows);
    assert.equal(db.rows('twitch_role_sync_config').length, 0);
});

test('rows of another server are out of reach, also through a panel id', async () => {
    const db = settings();
    // Row ids 6 and 13 belong to the other server now.
    await restoreSettings(db, G, 'reaction_role_panels', [{ id: 6, guild_id: G, panel_name: 'Taken' }]);
    assert.equal(row(db, 'reaction_role_panels', 6).panel_name, 'Elsewhere');
    const r = await restoreSettings(db, G, 'reaction_role_mappings', [{ id: 13, panel_id: 6, role_id: FAN }, { id: 13, panel_id: 5, role_id: FAN }]);
    assert.equal(r.orphans, 1);
    assert.equal(row(db, 'reaction_role_mappings', 13).role_id, '200000000000000099');
    assert.deepEqual(await restoreSettings(db, G, 'users', []), { skipped: 'unknown table users' });
    assert.match((await restoreSettings(db, G, 'tags', [])).skipped, /not in this database/);
});

test('following ids: a key that changes moves the row; where the new id has a row already, the old one stays and is counted', async () => {
    const db = settings();
    const remap = new Map([[MOD, '299999999999999991']]);
    assert.deepEqual(await followIds(db, G, 'giveaway_host_roles', remap), { changed: 1, stuck: 0 });
    assert.deepEqual(db.rows('giveaway_host_roles').map(r => r.role_id), ['299999999999999991']);
    db.rows('giveaway_host_roles').push({ guild_id: G, role_id: MOD });
    assert.deepEqual(await followIds(db, G, 'giveaway_host_roles', remap), { changed: 0, stuck: 1 });
    assert.deepEqual(await followIds(db, G, 'tags', remap), { changed: 0, stuck: 0 }, 'a table that is not there');
    assert.equal(remapValue(`{"a":"${MOD}","b":"1${MOD}1"}`, remap), `{"a":"299999999999999991","b":"1${MOD}1"}`, 'exact ids only');
});

test('the server tune-up knows that a role on a role panel is in use', async () => {
    const ids = await referencedIds(settings(), G);
    assert.ok(ids.has(FAN) && ids.has(MOD));
    assert.ok(!ids.has('200000000000000099'), 'not another server\'s');
});
