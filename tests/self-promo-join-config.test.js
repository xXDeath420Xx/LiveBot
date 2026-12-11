import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

/*
 * getJoinConfig's self_promo_config fallback must send sign-ups to the channel the self-promo announcer
 * itself uses (core/self-promo-handler.js): same_channel=1 → channel_id; otherwise announcement_channel_id,
 * or channel_id when that is unset. Stubbed pool: no query reaches MariaDB.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64); // utils/encryption.js (imported by self-promo-join.js) needs one at import
const { default: pool } = await import('../utils/db.js');
const { getJoinConfig } = await import('../core/self-promo-join.js');

let rows = { autoTrack: [], selfPromo: [], roleLevel: [] };
const answer = async (q) => {
    if (/FROM guild_streamer_auto_track/.test(q)) return [rows.autoTrack, []];
    if (/FROM self_promo_config/.test(q)) return [rows.selfPromo, []];
    if (/FROM reaction_role_mappings/.test(q)) return [rows.roleLevel, []];
    throw new Error(`unexpected query: ${q}`);
};
const real = { execute: pool.execute, query: pool.query };
pool.execute = answer;
pool.query = answer;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const sp = (extra) => ({ channel_id: 'list', announce_min_level: 5, announce_gate_enabled: 1, ...extra });

test('self-promo fallback: same_channel=1 uses the list channel', async () => {
    rows = { autoTrack: [], selfPromo: [sp({ same_channel: 1, announcement_channel_id: 'announce' })], roleLevel: [] };
    assert.deepEqual(await getJoinConfig('g'), { channelId: 'list', minLevel: 5 });
});

test('self-promo fallback: same_channel=0 with an announcement channel uses the announcement channel', async () => {
    rows = { autoTrack: [], selfPromo: [sp({ same_channel: 0, announcement_channel_id: 'announce' })], roleLevel: [] };
    assert.deepEqual(await getJoinConfig('g'), { channelId: 'announce', minLevel: 5 });
});

test('self-promo fallback: same_channel=NULL with an announcement channel uses the announcement channel', async () => {
    rows = { autoTrack: [], selfPromo: [sp({ same_channel: null, announcement_channel_id: 'announce' })], roleLevel: [] };
    assert.equal((await getJoinConfig('g')).channelId, 'announce');
});

test('self-promo fallback: same_channel=0 without an announcement channel uses the list channel', async () => {
    rows = { autoTrack: [], selfPromo: [sp({ same_channel: 0, announcement_channel_id: null })], roleLevel: [] };
    assert.deepEqual(await getJoinConfig('g'), { channelId: 'list', minLevel: 5 });
});

test('self-promo fallback: gate off means no level requirement', async () => {
    rows = { autoTrack: [], selfPromo: [sp({ same_channel: 0, announcement_channel_id: 'announce', announce_gate_enabled: 0 })], roleLevel: [] };
    assert.deepEqual(await getJoinConfig('g'), { channelId: 'announce', minLevel: 0 });
});

test('an enabled auto-track row still wins over self_promo_config', async () => {
    rows = {
        autoTrack: [{ announcement_channel_id: 'auto', min_level: 3, role_id: 'r' }],
        selfPromo: [sp({ same_channel: 0, announcement_channel_id: 'announce' })],
        roleLevel: [{ lvl: 7 }],
    };
    assert.deepEqual(await getJoinConfig('g'), { channelId: 'auto', minLevel: 7 });
});

test('no config at all gives null', async () => {
    rows = { autoTrack: [], selfPromo: [], roleLevel: [] };
    assert.equal(await getJoinConfig('g'), null);
});
