import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import ServerStatsManager from '../core/server-stats-manager.js';
import server from '../commands/info/server.js';

/* /server stats peakhours: the busiest hours are counted in UTC and shown on the server's own clock, which the reply names. */
let zone = null;
const real = pool.execute;
pool.execute = async (sql) => (/FROM guild_settings/.test(sql) ? [zone ? [{ timezone: zone }] : []]
    : /FROM peak_activity_hours/.test(sql) ? [[{ day_of_week: 1, hour_of_day: 2, message_count: 1200, active_users: 1 }]] : [[]]);
test.after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const manager = new ServerStatsManager({});
const january = new Date('2027-01-06T10:00:00Z');

test('an hour is shown where it falls on the server\'s clock, day included', () => {
    const at = (tz, peak = { day_of_week: 1, hour_of_day: 2 }) => manager.peakTime(peak, tz, january);
    assert.equal(at('UTC'), 'Mondays at 2:00 AM');
    assert.equal(at('America/New_York'), 'Sundays at 9:00 PM', 'five hours behind: still Sunday there');
    assert.equal(at('Asia/Kolkata'), 'Mondays at 7:30 AM', 'half-hour zones too');
    assert.equal(at('UTC-7'), 'Sundays at 7:00 PM', 'an old fixed offset');
    assert.equal(at('Australia/Sydney', { day_of_week: 6, hour_of_day: 20 }), 'Sundays at 7:00 AM');
    assert.equal(manager.peakTime({ day_of_week: 1, hour_of_day: 2 }, 'America/New_York', new Date('2027-07-07T10:00:00Z')), 'Sundays at 10:00 PM', 'summer time');
});

test('the reply says which clock it uses', async () => {
    const ask = async () => {
        let said;
        await server.handleStatsPeakHours({ guild: { id: '200000000000000001' }, guildId: '200000000000000001', editReply: async (m) => { said = m; } }, manager);
        return said.embeds[0].toJSON().description;
    };
    assert.match(await ask(), /Mondays at 2:00 AM[\s\S]*1,200 messages[\s\S]*Times are in UTC\./);
    zone = 'America/New_York';
    assert.match(await ask(), /Sundays at (9|10):00 PM[\s\S]*Times are in this server's time zone \(America\/New_York\)\./);
});
