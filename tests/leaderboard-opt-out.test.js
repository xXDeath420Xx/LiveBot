import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * "Hide me from leaderboards" (/privacy opt-out, /privacy/me) covers every list /privacy names: messages, voice time,
 * achievements, loyalty points and the weekly recap showed members who had hidden themselves. The fake database knows
 * two members, one of them hidden, and leaves the hidden one out only when the query asks it to.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
process.env.WEEKLY_RECAP_OLLAMA = ',';   // no language model in a test
const { default: pool } = await import('../utils/db.js');
const { default: ServerStatsManager } = await import('../core/server-stats-manager.js');
const { default: VoiceActivityManager } = await import('../core/voice-activity-manager.js');
const { default: AchievementManager } = await import('../core/achievement-manager.js');
const { leaderboard: loyaltyBoard } = await import('../core/loyalty-manager.js');
const { buildRecap } = await import('../core/weekly-recap-manager.js');

const G = '200000000000000001', SHOWN = '300000000000000001', HIDDEN = '300000000000000002';
const HIDES = /user_id NOT IN \(SELECT user_id FROM user_privacy_settings WHERE opt_out_leaderboards = 1\)/;
const real = pool.execute;
pool.execute = async (sql) => {
    if (!/GROUP BY (ua\.)?user_id|FROM loyalty_points/.test(sql)) return [[{ messages: 10, active_members: 2 }]];
    return [[SHOWN, HIDDEN].filter(id => id !== HIDDEN || !HIDES.test(sql)).map(user_id => ({ user_id, c: 5, total_messages: 5, total_words: 9, total_time: 60, sessions: 1, achievement_count: 1, total_points: 10, points: 5, lifetime_points: 5, best_streak: 1 }))];
};
test.after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const lists = {
    'most messages': () => new ServerStatsManager({}).getTopMessageUsers(G),
    'voice time, all time': () => new VoiceActivityManager({}).getTopVoiceUsers(G),
    'voice time, this week': () => new VoiceActivityManager({}).getTopVoiceUsers(G, 10, 'weekly'),
    achievements: () => new AchievementManager({}).getAchievementLeaderboard(G),
    'loyalty points': () => loyaltyBoard(G),
};
for (const [name, read] of Object.entries(lists)) {
    test(`${name}: a member who hid themselves is left out`, async () => {
        assert.deepEqual((await read()).map(r => r.user_id), [SHOWN]);
    });
}

test('weekly recap: a member who hid themselves is not among the most active', async () => {
    const embed = await buildRecap(G, new Date('2026-12-21T17:00:00Z'), new Date('2026-12-28T17:00:00Z'));
    const text = embed.data.fields.find(f => f.name === 'Top members').value;
    assert.match(text, new RegExp(SHOWN));
    assert.doesNotMatch(text, new RegExp(HIDDEN));
});
