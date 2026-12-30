import test from 'node:test';
import assert from 'node:assert/strict';

// Auto purge "Daily at HH:MM" is in the server's time zone (Core settings stores an IANA name).
const { guildLocalTime, minutesToCheck, dailyPurgeDue } = await import('../jobs/purge-scheduler.js');

const at = new Date('2026-11-19T13:30:00Z');

test('IANA zones give the local time, daylight saving included', () => {
    assert.equal(guildLocalTime('Australia/Adelaide', at), '00:00');          // UTC+10:30 in November
    assert.equal(guildLocalTime('America/Los_Angeles', at), '05:30');         // PST
    assert.equal(guildLocalTime('America/New_York', new Date('2026-07-01T04:00:00Z')), '00:00'); // EDT
    assert.equal(guildLocalTime('Etc/GMT+12', at), '01:30');
});

test('UTC offsets, UTC, empty and unknown zones', () => {
    assert.equal(guildLocalTime('UTC+5:30', at), '19:00');
    assert.equal(guildLocalTime('UTC-7', at), '06:30');
    assert.equal(guildLocalTime('UTC', at), '13:30');
    assert.equal(guildLocalTime(null, at), '13:30');
    assert.equal(guildLocalTime('Not/AZone', at), '13:30');
});

test('a daily purge also happens on the day summer time begins, and only once on the day it ends', () => {
    // New York: 14 March 2027 has 23 hours, 7 November 25.
    const purge = { timezone: 'America/New_York', created_at: '2026-11-01T00:00:00Z' };
    const due = (config, minute) => dailyPurgeDue({ ...purge, ...config }, [new Date(minute)]);
    assert.equal(due({ purge_time: '04:00', last_purge_at: '2027-03-13T09:00:07Z' }, '2027-03-14T08:00:00Z'), true);
    assert.equal(due({ purge_time: '01:30', last_purge_at: '2027-11-06T05:30:07Z' }, '2027-11-07T05:30:00Z'), true);
    assert.equal(due({ purge_time: '01:30', last_purge_at: '2027-11-07T05:30:07Z' }, '2027-11-07T06:30:00Z'), false, 'half past one comes twice that night');
});

test('a daily purge is not lost when its minute got no check: a long purge before it, a busy process, a restart', () => {
    const t = (time) => new Date(`2026-12-29T${time}:00Z`);
    const times = (list) => list.map((d) => d.toISOString().slice(11, 16));
    assert.deepEqual(times(minutesToCheck(t('04:00'), t('03:59'))), ['04:00']);
    assert.deepEqual(times(minutesToCheck(t('04:03'), t('04:00'))), ['04:01', '04:02', '04:03'], 'the check at 04:00 took three minutes');
    assert.equal(minutesToCheck(t('04:03'), null).length, 15, 'after a start');
    assert.equal(minutesToCheck(t('09:00'), t('04:00')).length, 15, 'not hours later');

    const purge = { purge_time: '04:00', timezone: 'UTC', created_at: '2026-11-01T00:00:00Z', last_purge_at: '2026-12-28T04:00:07Z' };
    const afterRestart = minutesToCheck(t('04:06'), null);
    assert.equal(dailyPurgeDue(purge, afterRestart), true);
    assert.equal(dailyPurgeDue({ ...purge, last_purge_at: '2026-12-29T04:00:07Z' }, afterRestart), false, 'it ran before the restart');
    assert.equal(dailyPurgeDue(purge, minutesToCheck(t('04:20'), t('04:19'))), false);
    assert.equal(dailyPurgeDue({ ...purge, last_purge_at: null }, afterRestart), true);
    assert.equal(dailyPurgeDue({ ...purge, last_purge_at: null, created_at: '2026-12-29T04:04:00Z' }, afterRestart), false, 'set up at 04:04 for 04:00: tomorrow');
});
