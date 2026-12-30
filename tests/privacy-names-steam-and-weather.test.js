import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CATEGORIES } from '../dashboard/content/legal/data-inventory.js';
import { DELETE_PLAN } from '../core/privacy-tables.js';

/*
 * Members can link their Steam account (its number and the list of owned games are kept) and save their area for storm
 * warnings. The policy named Steam and weather only as services we ask, not as things we keep.
 */
const rows = CATEGORIES.find((c) => c.id === 'discord-bot').rows;
const policy = fs.readFileSync(new URL('../dashboard/views/privacy-tailwind.ejs', import.meta.url), 'utf8');

test('the Steam link and the saved area are in the data list and the policy, with how to remove them', () => {
    const steam = rows.find((r) => /^Your Steam link/.test(r.data));
    assert.match(steam.data, /games you own/);
    assert.match(steam.remove, /\/steam unlink/);
    const area = rows.find((r) => /^Your area for storm warnings/.test(r.data));
    assert.match(area.data, /city, state, county/);
    assert.match(area.remove, /\/weather check removelocation/);
    for (const re of [/\/steam link<\/code>: your Steam account number and the list of games you own/, /\/weather check setlocation<\/code>: the city, state, county/]) assert.match(policy, re);
});

test('/privacy delete removes every row the pages say it removes', () => {
    const plan = new Set(DELETE_PLAN.map((p) => `${p.table}.${p.column}`));
    for (const step of ['steam_links.discord_user_id', 'steam_owned_games.discord_user_id', 'steam_library_members.discord_user_id', 'user_alert_zones.user_id']) assert.ok(plan.has(step), step);
});

test('saving an area does not write the town into the log', () => {
    const src = fs.readFileSync(new URL('../core/weather-manager.js', import.meta.url), 'utf8');
    for (const line of src.split('\n').filter((l) => /logger\.\w+\(/.test(l))) assert.doesNotMatch(line, /\$\{(city|state|zipCode|zoneId)\}/, line.trim());
});
