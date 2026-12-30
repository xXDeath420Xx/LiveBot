import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';

/*
 * Every change of anti-nuke is posted in the server log and the anti-nuke alert channel (core/anti-nuke-settings.js): switched off,
 * limits raised, somebody trusted, from a command or from the feature catalog. The database is a small stand-in that also holds the
 * logging settings, so the test sees the embeds that would be posted. Nobody gets a DM.
 */
const G = '100000000000000001';
const LOG = '100000000000000400';
const ALERTS = '100000000000000401';
const STAFF = { id: '100000000000000021', tag: 'staff' };
const FRIEND = { id: '100000000000000022', tag: 'friend' };
const state = { row: null, trusted: new Set(), posts: [], dms: 0 };

const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT (\*|1) FROM `?anti_nuke_config`? WHERE/.test(q)) return [state.row ? [{ ...state.row }] : [], []];
    if (/^INSERT (IGNORE )?INTO anti_nuke_config/.test(q)) {
        state.row = state.row || { guild_id: G, enabled: 0, max_channel_deletes: 3, max_role_deletes: 3, max_kick_bans: 3, max_webhook_creates: 5, max_message_deletes: 100, action_on_trigger: 'strip', alert_channel_id: null, lockdown_on_trigger: 0, notify_owner: 1 };
        if (!/IGNORE/.test(q)) state.row.enabled = 1;
        return [{ affectedRows: 1 }, []];
    }
    if (/^UPDATE `?anti_nuke_config`? SET/.test(q)) {
        q.match(/SET (.*) WHERE/)[1].split(', ').forEach((s, i) => { const [col, v] = s.replace(/`/g, '').split(' = '); state.row[col] = v === '?' ? p[i] : /^(FALSE|0)$/.test(v) ? 0 : 1; });
        return [{ affectedRows: 1 }, []];
    }
    if (/^INSERT IGNORE INTO anti_nuke_whitelist/.test(q)) { const had = state.trusted.has(p[1]); state.trusted.add(p[1]); return [{ affectedRows: had ? 0 : 1 }, []]; }
    if (/^DELETE FROM anti_nuke_whitelist/.test(q)) return [{ affectedRows: state.trusted.delete(p[1]) ? 1 : 0 }, []];
    if (/FROM logging_config/.test(q)) return [[{ guild_id: G, enabled: 1, log_channel_id: LOG }], []];
    return [[], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { antiNukeChanges } = await import('../core/anti-nuke-settings.js');
const { execute } = await import('../commands/admin/protection/antinuke.js');
const { setFeatureState } = await import('../core/feature-flags.js');

const channelOf = (id) => ({ id, guildId: G, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), send: async (m) => { state.posts.push({ ...m.embeds[0].data, at: id }); return { id: '1' }; } });
const channels = new Map([[LOG, channelOf(LOG)], [ALERTS, channelOf(ALERTS)]]);
const guild = {
    id: G, name: 'Test', ownerId: '100000000000000010',
    channels: { cache: channels, fetch: async (id) => channels.get(id) },
    members: { me: { permissions: { has: () => true } } },
    fetchOwner: async () => ({ send: async () => { state.dms++; } }),
};
global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) }, antiNukeManager: null }) };

async function run(sub, opts = {}) {
    state.posts.length = 0;
    await execute({
        guild, guildId: G, user: STAFF, client: {}, reply: async () => {}, editReply: async () => {},
        options: { getSubcommand: () => sub, getInteger: (n) => opts[n] ?? null, getString: (n) => opts[n] ?? null, getChannel: (n) => opts[n] ?? null, getUser: (n) => opts[n] ?? null },
    });
    await new Promise((r) => setTimeout(r, 40));
    return state.posts.filter((e) => e.at === LOG).map((e) => `${e.title}\n${e.description}\n${(e.fields || []).map((f) => `${f.name}=${f.value}`).join('|')}`);
}

test('what changed, in the words of the Security page', () => {
    const row = { enabled: 1, max_channel_deletes: 3, action_on_trigger: 'strip', notify_owner: 1 };
    assert.deepEqual(antiNukeChanges(row, { ...row }), []);
    assert.deepEqual(antiNukeChanges(row, { ...row, enabled: 0, max_channel_deletes: 100, action_on_trigger: 'alert', notify_owner: 0, alert_channel_id: LOG }), [
        'Anti-nuke: on, now off', 'Channel deletions: 3 or more, now 100 or more', 'Response: remove their dangerous roles, now only alert',
        `Alert channel: none, now <#${LOG}>`, 'DM the server owner: on, now off',
    ]);
    assert.deepEqual(antiNukeChanges({ ...row, action_on_trigger: 'strip_roles' }, row), [], 'the old name of the same response');
});

test('the commands: on, off, weaker limits and the trusted list are each logged with who did it', async () => {
    const on = await run('enable');
    assert.match(on[0], /^Anti-nuke switched on\n/);
    const weaker = await run('config', { max_channel_deletes: 20, action: 'alert' });
    assert.match(weaker[0], /^Anti-nuke settings changed\nChannel deletions: 3 or more, now 20 or more\nResponse: remove their dangerous roles, now only alert\n/);
    assert.match(weaker[0], /By=<@100000000000000021> \(staff\)\|Where=Command/);
    const trust = await run('whitelist', { action: 'add', user: FRIEND });
    assert.match(trust[0], /^Added to the anti-nuke trusted list\n[\s\S]*Who=<@100000000000000022> \(friend\)/);
    assert.deepEqual(await run('whitelist', { action: 'add', user: FRIEND }), [], 'already on the list: nothing changed');
    assert.match((await run('whitelist', { action: 'remove', user: FRIEND }))[0], /^Taken off the anti-nuke trusted list\n/);
    assert.match((await run('disable'))[0], /^Anti-nuke switched off\nAnti-nuke: on, now off\n/);
    assert.equal(state.dms, 0, 'nobody gets a DM');
});

test('the alert channel hears it as well: the one from before, also when the alerts are pointed somewhere else', async () => {
    await run('enable');
    state.row.alert_channel_id = ALERTS;
    await run('config', { alert_channel: { id: LOG } });
    assert.deepEqual(state.posts.map((e) => [e.at, e.title]), [[LOG, 'Anti-nuke settings changed'], [ALERTS, 'Anti-nuke settings changed']]);
    state.row.alert_channel_id = LOG;
    await run('disable');
    assert.deepEqual(state.posts.map((e) => e.at), [LOG], 'once, when it is the log channel');
    state.row.alert_channel_id = null;
});

test('the switch in the feature catalog is logged too', async () => {
    await run('enable');
    state.posts.length = 0;
    await setFeatureState(G, 'anti_nuke', false, STAFF.id);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(state.posts[0]?.title, 'Anti-nuke switched off');
    assert.match(JSON.stringify(state.posts[0].fields), /Feature catalog/);
});
