import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * A birthday removed or moved closes the card the bot opened for it: the "sign the card" post goes, the
 * member gets the card channel back, the card row goes. Cards imported on the dashboard (no signing
 * post) are never touched, and changing only the year keeps the card.
 */
const { default: BirthdayManager } = await import('../core/birthday-manager.js');
const { default: pool } = await import('../utils/db.js');

const G = '100000000000001130', U = '300000000000001130', CARD_CH = '400000000000001130', OTHER_CH = '400000000000001131';

function fakeGuild(log) {
    const channel = (id) => ({
        id,
        messages: { fetch: async (mid) => ({ delete: async () => log.push(`delete ${id}/${mid}`) }) },
        permissionOverwrites: { delete: async (uid) => log.push(`restore ${id}/${uid}`) },
    });
    return { channels: { fetch: async (id) => channel(id) } };
}

async function seed() {
    await pool.execute('INSERT INTO user_birthdays (user_id, guild_id, month, day) VALUES (?, ?, 12, 3)', [U, G]);
    await pool.execute('INSERT INTO birthday_config (guild_id, announcement_channel_id, card_channel_id, enabled, cards_enabled) VALUES (?, ?, ?, 1, 1)', [G, OTHER_CH, CARD_CH]);
    // The bot's card (signing post in the card channel) and a dashboard import (no post).
    await pool.execute(`INSERT INTO birthday_cards (guild_id, user_id, card_name, birthday_month, birthday_day, share_token, signing_channel_id, signing_message_id, is_posted)
                        VALUES (?, ?, 'Happy Birthday', 12, 3, ?, ?, '500000000000001130', 0)`, [G, U, 'tok-bot-1130', CARD_CH]);
    await pool.execute(`INSERT INTO birthday_cards (guild_id, user_id, card_name, birthday_month, birthday_day, share_token, is_posted)
                        VALUES (?, ?, 'Imported', 12, 3, ?, 0)`, [G, U, 'tok-imp-1130']);
}
async function cleanup() {
    await pool.execute('DELETE FROM birthday_cards WHERE guild_id = ?', [G]);
    await pool.execute('DELETE FROM birthday_config WHERE guild_id = ?', [G]);
    await pool.execute('DELETE FROM user_birthdays WHERE guild_id = ?', [G]);
}
const tokens = async () => (await pool.execute('SELECT share_token FROM birthday_cards WHERE guild_id = ? ORDER BY share_token', [G]))[0].map(r => r.share_token);

test.after(async () => { await cleanup(); await pool.end().catch(() => {}); });

test('removing the birthday closes the bot\'s open card and gives the channel back', async () => {
    await cleanup(); await seed();
    const log = [];
    const manager = new BirthdayManager({ guilds: { cache: new Map([[G, fakeGuild(log)]]) } });
    assert.equal(await manager.removeBirthday(U, G), true);
    assert.deepEqual(log, [`delete ${CARD_CH}/500000000000001130`, `restore ${CARD_CH}/${U}`]);
    assert.deepEqual(await tokens(), ['tok-imp-1130']);
});

test('moving the birthday closes the old card; changing only the year keeps it', async () => {
    await cleanup(); await seed();
    const log = [];
    const manager = new BirthdayManager({ guilds: { cache: new Map([[G, fakeGuild(log)]]) } });
    await manager.setBirthday(U, G, 12, 3, 1998);       // same date, a year added
    assert.deepEqual(log, []);
    assert.deepEqual(await tokens(), ['tok-bot-1130', 'tok-imp-1130']);
    await manager.setBirthday(U, G, 12, 20, 1998);      // a new date
    assert.deepEqual(log, [`delete ${CARD_CH}/500000000000001130`, `restore ${CARD_CH}/${U}`]);
    assert.deepEqual(await tokens(), ['tok-imp-1130']);
});

test('a card posted in a channel that is not the card channel is closed without touching its permissions', async () => {
    await cleanup(); await seed();
    await pool.execute('UPDATE birthday_cards SET signing_channel_id = ? WHERE share_token = ?', [OTHER_CH, 'tok-bot-1130']);
    const log = [];
    const manager = new BirthdayManager({ guilds: { cache: new Map([[G, fakeGuild(log)]]) } });
    await manager.removeBirthday(U, G);
    assert.deepEqual(log, [`delete ${OTHER_CH}/500000000000001130`]);
});
