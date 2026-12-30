import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { miniDb } from './fixtures/mini-sql.js';
import { checkBirthdayReminders } from '../jobs/throne-scheduler.js';

/* Birthday reminders looked at everybody who linked a Throne account anywhere, not at the creators a server tracks. */
const A = '100000000000000001', B = '100000000000000002';

test('a server is reminded of its own tracked creators, on the chosen day, once', async () => {
    const db = miniDb({
        throne_guild_settings: [{ guild_id: A, birthday_channel_id: '1', birthday_reminder_days: 3, birthday_reminder: 1 }, { guild_id: B, birthday_channel_id: '2', birthday_reminder_days: 7, birthday_reminder: 1 }],
        throne_notifications: [{ guild_id: A, throne_username: 'ann' }, { guild_id: B, throne_username: 'bob' }, { guild_id: A, throne_username: 'no_birthday' }],
        throne_user_links: [{ throne_username: 'stranger' }],
        throne_notification_log: [],
    }).on(/DATE_SUB/, (sql, [g, name]) => db.tables.throne_notification_log.filter((r) => r.guild_id === g && r.throne_username === name));
    const people = { ann: '1/2', bob: '1/2', stranger: '1/2' };
    const sent = [];
    const run = (now) => checkBirthdayReminders({ db, now: new Date(now), wishlistOf: async () => [],
        profileOf: async (name) => ({ displayName: name, birthday: people[name] || null, profileUrl: `https://throne.com/${name}` }),
        channelOf: (g, c) => ({ send: async (m) => sent.push([g, c, m.embeds[0].data.url]) }) });
    await run(new Date(2026, 11, 30, 9));
    assert.deepEqual(sent, [[A, '1', 'https://throne.com/ann']], 'three days before; not the stranger, not the other server\'s creator');
    await run(new Date(2026, 11, 30, 10));
    assert.equal(sent.length, 1);
    await run(new Date(2026, 11, 26, 9));
    assert.deepEqual(sent[1], [B, '2', 'https://throne.com/bob']);
});
