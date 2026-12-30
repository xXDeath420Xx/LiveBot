import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

/*
 * The scan of a server's old bots lost whole channels when a webhook had a long name (its id column held 32 characters),
 * did not say so, and wrote one log line for every message shape over the limit: 1,594 in a minute (audit of 29 December
 * 2026, MOD-52). The real scan runs here on a made-up server; the stub keeps the tables and refuses a value that is too
 * long, as the database does.
 */
const G = '100000000000000991';
const size = { bot_id: 100 };
let scan = null;
const channels = new Map();
const bots = new Map();
const templates = new Set();
async function answer(q, p = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO guild_scans/.test(flat)) { scan = { id: 1, guild_id: p[0], status: 'running', depth: p[2] }; return [{ insertId: 1 }]; }
    if (/^SELECT \* FROM guild_scans WHERE id/.test(flat)) return [[scan]];
    if (/^UPDATE guild_scans SET status = '(\w+)'/.test(flat)) { scan.status = flat.match(/status = '(\w+)'/)[1]; return [{}]; }
    if (/^INSERT INTO guild_scan_channels/.test(flat)) { channels.set(p[1], { channel_id: p[1], channel_name: p[2], error: null, oldest_id: null, messages_scanned: 0 }); return [{}]; }
    if (/^SELECT \* FROM guild_scan_channels/.test(flat)) return [[...channels.values()]];
    if (/^SELECT channel_id AS id, channel_name AS name FROM guild_scan_channels/.test(flat)) return [[...channels.values()].filter((c) => c.error && c.error !== 'channel gone').map((c) => ({ id: c.channel_id, name: c.channel_name }))];
    if (/^UPDATE guild_scan_channels SET complete = 1, error = 'channel gone'/.test(flat)) { channels.get(p[1]).error = 'channel gone'; return [{}]; }
    if (/^UPDATE guild_scan_channels SET complete = 1, error = \?/.test(flat)) { channels.get(p[2]).error = p[0]; return [{}]; }
    if (/^INSERT INTO guild_scan_bots/.test(flat)) {
        if (p[1].length > size.bot_id) throw new Error("Data too long for column 'bot_id' at row 1");
        bots.set(p[1], p[2]);
        return [{}];
    }
    if (/^SELECT COUNT\(\*\) AS n FROM guild_scan_templates/.test(flat)) return [[{ n: [...templates].filter((t) => t.startsWith(`${p[1]}|`)).length }]];
    if (/^INSERT INTO guild_scan_templates/.test(flat)) { templates.add(`${p[1]}|${p[2]}`); return [{}]; }
    if (/^SELECT/i.test(flat)) return [[]];
    return [{ affectedRows: 1 }];   // a scan that finds its row gone or cancelled stops
}
const real = pool.execute;
pool.execute = answer;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const { startScan, isScanning, getFailedChannels } = await import('../core/guild-analyzer.js');
const { up } = await import('../migrations/578_scan_bot_id_length.js');

let seq = 1000;
const said = (name, content, webhook = false) => ({
    id: String(seq--), createdTimestamp: Date.now() - (1000 - seq) * 1000, webhookId: webhook ? '5' : null, interaction: null,
    author: { id: webhook ? '5' : '700000000000000001', bot: true, username: name }, content, embeds: [], components: [], attachments: new Collection(),
});
function channel(id, name, messages) {
    return { id, name, type: ChannelType.GuildText, permissionsFor: () => ({ has: () => true }), messages: { fetch: async ({ before }) => {
        if (messages instanceof Error) throw messages;
        const page = messages.filter((m) => !before || Number(m.id) < Number(before)).slice(0, 100);
        return new Collection(page.map((m) => [m.id, m]));
    } } };
}

test('long webhook names are kept whole, lost channels are named, and the limit is logged once per bot', async () => {
    const LONG = 'Updates from the friendly server next door #all-the-news-there-is';
    assert.ok(LONG.length > 32 && LONG.length <= 80);
    const letters = (n) => [...String(n)].map((d) => 'abcdefghij'[d]).join('');
    const shapes = Array.from({ length: 430 }, (_, i) => said('Chatty', `shape ${letters(i)}`));
    const list = [
        channel('1', 'news', [said(LONG, 'patch notes are out', true)]),
        channel('2', 'logs', shapes),
        channel('3', 'more-logs', Array.from({ length: 20 }, (_, i) => said('Chatty', `other shape ${letters(i)}`))),
        channel('4', 'broken', new Error('Discord said no')),
    ];
    const guild = { id: G, name: 'Test server', channels: { cache: new Collection(list.map((c) => [c.id, c])) }, members: { me: { id: '9' }, fetch: async () => null } };
    const lines = [];
    const warn = logger.warn;
    logger.warn = (text) => { lines.push(String(text)); };
    try {
        await startScan(guild, { depth: 'deep' });
        while (isScanning(G)) await new Promise((r) => setTimeout(r, 5));
    } finally { logger.warn = warn; }
    assert.equal(scan.status, 'complete');
    assert.equal(bots.get(`wh:${LONG}`), LONG);
    assert.deepEqual(await getFailedChannels(1), [{ id: '4', name: 'broken' }]);
    assert.equal(lines.filter((l) => /template cap hit/.test(l)).length, 1);
});

test('the migration widens the three columns once', async () => {
    const width = { guild_scan_bots: 32, guild_scan_templates: 32, guild_retire_state: 32 };
    const ran = [];
    const db = { query: async (q, p) => {
        if (/information_schema/.test(q)) return [[{ size: width[p[0]] }]];
        const [, table, to] = q.match(/^ALTER TABLE (\w+) MODIFY bot_id VARCHAR\((\d+)\) NOT NULL$/);
        width[table] = Number(to);
        ran.push(table);
        return [{}];
    } };
    await up(db);
    await up(db);
    assert.deepEqual(ran, ['guild_scan_bots', 'guild_scan_templates', 'guild_retire_state']);
    assert.ok(width.guild_scan_bots >= 'wh:'.length + 80, 'a webhook name is 80 characters at most');
});
