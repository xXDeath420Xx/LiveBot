import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import BirthdayManager from '../core/birthday-manager.js';
import { up } from '../migrations/615_longer_birthday_event_texts.js';

/*
 * Birthday settings: an announcement and the "sign the card" post in the same pass each go to their own channel (they
 * share one cached row), and migration 615 makes room for the 2,000 characters the pages accept. Fakes only.
 */
const G = '200000000000000001';
const TODAY = '300000000000000001';     // birthday today
const SOON = '300000000000000002';      // birthday in three days
const PUBLIC = '400000000000000001', CARDS = '400000000000000002';
const now = new Date(Date.UTC(2026, 5, 10, 16, 0));   // 10 June 2026, noon in New York
const config = { guild_id: G, enabled: 1, announcement_channel_id: PUBLIC, message_template: null, birthday_role_id: null, card_channel_id: CARDS, cards_enabled: 1, default_card_type: 'greeting_card' };

const real = { execute: pool.execute, query: pool.query };
const inserted = [];
pool.query = async (sql) => (/FROM birthday_config/.test(sql) ? [[{ guild_id: G }]] : [[]]);
pool.execute = async (sql, p = []) => {
    if (/FROM birthday_config/.test(sql)) {
        const cols = /SELECT (.+?) FROM/s.exec(sql)[1];
        return [[cols === '*' ? { ...config } : Object.fromEntries(cols.split(',').map(c => [c.trim(), config[c.trim()]]))]];
    }
    if (/FROM user_birthdays ub/.test(sql)) {
        const rows = [{ user_id: TODAY, guild_id: G, month: 6, day: 10, year: null, last_announced: null }, { user_id: SOON, guild_id: G, month: 6, day: 13, year: null, last_announced: null }];
        return [rows.filter(r => { for (let i = 0; i + 1 < p.length; i += 2) if (p[i] === r.month && p[i + 1] === r.day) return true; return false; })];
    }
    if (/INSERT INTO birthday_cards/.test(sql)) { inserted.push(p); return [{ insertId: 1 }]; }
    return [[]];
};
test.after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

function fakeClient() {
    const sent = [];
    const channel = (id) => ({
        id, isTextBased: () => true, permissionOverwrites: { edit: async () => {} },
        send: async (m) => { sent.push([id, m.embeds[0].toJSON().title]); return { id: '900000000000000001' }; },
    });
    const member = (id) => ({ id, displayName: `Member ${id.slice(-1)}`, user: { id, tag: 'm', username: 'm', displayAvatarURL: () => 'https://example.com/a.png' }, roles: { add: async () => {} } });
    const guild = { id: G, name: 'Test server', members: { fetch: async (id) => member(id) }, channels: { fetch: async (id) => channel(id) }, roles: { cache: new Map() } };
    return { sent, isDefaultBot: true, guilds: { cache: new Map([[G, guild]]), fetch: async () => guild } };
}

test('a birthday today and a card opening in the same pass: the sign-up post goes to the card channel', async () => {
    configCache.invalidateInProcess('birthday_config', G);
    const client = fakeClient();
    const manager = new BirthdayManager(client);
    await manager.checkBirthdays(client, now);
    await manager.createUpcomingCards(client, now);
    assert.deepEqual(client.sent.map(([id]) => id), [PUBLIC, CARDS], 'the announcement in public, the surprise in the card channel');
    assert.match(client.sent[1][1], /Birthday is Coming Up/);
    assert.equal(inserted[0][6], 'greeting_card', 'and the card is the type the server chose');
});

test('migration 615 widens both texts to 2,000 characters, once', async () => {
    const widths = { 'birthday_config.message_template': 500, 'event_schedule_config.custom_message': 500 };
    const ran = [];
    const db = {
        query: async (sql, p) => {
            if (/information_schema/.test(sql)) return [widths[p.join('.')] ? [{ n: widths[p.join('.')] }] : []];
            ran.push(sql);
            const m = /ALTER TABLE `(\w+)` MODIFY `(\w+)` VARCHAR\((\d+)\) DEFAULT NULL/.exec(sql);
            widths[`${m[1]}.${m[2]}`] = Number(m[3]);
            return [{}];
        },
    };
    await up(db);
    assert.deepEqual(widths, { 'birthday_config.message_template': 2000, 'event_schedule_config.custom_message': 2000 });
    await up(db);
    assert.equal(ran.length, 2, 'running it again changes nothing');
    await up({ query: async () => [[]] });   // a database without the tables is left alone
});
