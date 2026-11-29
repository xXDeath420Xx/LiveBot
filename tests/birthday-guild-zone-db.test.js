import test from 'node:test';
import assert from 'node:assert/strict';

// ── Against the database: the real checkBirthdays query, for a custom bot's Pacific server ──────
test('checkBirthdays announces a Pacific server at Pacific midnight, once, and skips servers with birthdays off', async (t) => {
    const { default: BirthdayManager } = await import('../core/birthday-manager.js');
    const { default: pool } = await import('../utils/db.js');
    const BOT = '900000000000001128', PAC = '100000000000001128', OFF = '100000000000001129';
    const cleanup = async () => {
        await pool.execute('DELETE FROM user_birthdays WHERE guild_id IN (?, ?)', [PAC, OFF]);
        await pool.execute('DELETE FROM birthday_config WHERE guild_id IN (?, ?)', [PAC, OFF]);
        await pool.execute('DELETE FROM guild_settings WHERE guild_id IN (?, ?)', [PAC, OFF]);
        await pool.execute('DELETE FROM guild_bot_mapping WHERE bot_id = ?', [BOT]);
    };
    t.after(async () => { await cleanup(); await pool.end().catch(() => {}); });
    await cleanup();
    for (const g of [PAC, OFF]) {
        await pool.execute('INSERT INTO guild_bot_mapping (guild_id, bot_id) VALUES (?, ?)', [g, BOT]);
        await pool.execute('INSERT INTO guild_settings (guild_id, timezone) VALUES (?, ?)', [g, 'America/Los_Angeles']);
        await pool.execute('INSERT INTO user_birthdays (user_id, guild_id, month, day, year) VALUES (?, ?, 11, 29, 2004)', ['300000000000001128', g]);
    }
    await pool.execute('INSERT INTO birthday_config (guild_id, announcement_channel_id, enabled) VALUES (?, ?, 1)', [PAC, '1']);
    await pool.execute('INSERT INTO birthday_config (guild_id, announcement_channel_id, enabled) VALUES (?, ?, 0)', [OFF, '1']);

    const manager = new BirthdayManager(null);
    const calls = [];
    manager.announceBirthday = async (userId, guildId, client, dayIso, today, year) => {
        calls.push({ userId, guildId, dayIso, year: today.year, birthYear: year });
        await pool.execute('UPDATE user_birthdays SET last_announced = ? WHERE user_id = ? AND guild_id = ?', [dayIso, userId, guildId]);
        return true;
    };
    const client = { botId: BOT, isDefaultBot: false };

    await manager.checkBirthdays(client, new Date('2026-11-29T05:00:00Z'));  // midnight in New York, 21:00 in Pacific
    assert.deepEqual(calls, []);
    await manager.checkBirthdays(client, new Date('2026-11-29T08:00:00Z'));  // midnight in Pacific
    assert.deepEqual(calls, [{ userId: '300000000000001128', guildId: PAC, dayIso: '2026-11-29', year: 2026, birthYear: 2004 }]);
    await manager.checkBirthdays(client, new Date('2026-11-29T08:15:00Z'));  // the next tick: already announced
    assert.equal(calls.length, 1);
});
