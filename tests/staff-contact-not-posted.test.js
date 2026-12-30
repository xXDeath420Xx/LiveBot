import './fixtures/test-log-dir.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

/*
 * A channel chosen for the contact panel before the bot could post it: the Staff contact page says "Not posted yet" and
 * the overview's setup check lists it, until a save posts the panel. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: featureConfig } = await import('../dashboard/routes/api/features/feature-config.js');
const { agreementNeeds, loadAgreementState } = await import('../core/settings-agreement.js');

const G = '200000000000000001', CH = '400000000000000001';
let row;
const real = { execute: pool.execute, query: pool.query };
pool.query = pool.execute = async (sql, p = []) => {
    if (/^SELECT .* FROM `?staff_contact_config/s.test(sql)) return [row ? [{ ...row }] : []];
    if (/^UPDATE staff_contact_config SET contact_message_id/.test(sql)) { row.contact_message_id = p[0]; return [{}]; }
    if (/INTO `?staff_contact_config/.test(sql)) { row = { ...row, contact_channel_id: p.includes(CH) ? CH : null }; return [{ affectedRows: 1 }]; }
    return [[]];
};
const posted = [];
const channel = {
    id: CH, type: 0, name: 'help', isTextBased: () => true, permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => new Map() },
    send: async (m) => { posted.push(m); return { id: '900000000000000001', pin: async () => {} }; },
};
const guild = { id: G, channels: { cache: new Map([[CH, channel]]) }, members: { me: {} }, client: { user: { id: '1' } } };

let server, url;
before(async () => {
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/feature-config', (req, res, next) => { req.user = { id: '7', username: 'admin' }; next(); }, featureConfig);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    url = `http://127.0.0.1:${server.address().port}/api/guilds/${G}/feature-config/staff-contact`;
});
after(async () => { server.close(); delete global.botManager; Object.assign(pool, real); await pool.end().catch(() => {}); });

const open = async () => (await (await fetch(url)).json()).spec.notices ?? [];
const save = async (body) => (await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const overview = async () => agreementNeeds({ ...(await loadAgreementState(G, async (sql, p) => (await pool.execute(sql, p))[0])), levelingOn: true }).map(n => [n.page, n.fix]);

test('a chosen channel without a panel says so, and saving the page posts it', async () => {
    row = { guild_id: G, contact_channel_id: CH, reports_channel_id: null, contact_message_id: null };
    const [notice] = await open();
    assert.equal(notice.title, 'Not posted yet.');
    assert.match(notice.text, /Press Save to post it/);
    assert.deepEqual(await overview(), [['staff-contact', 'Open the Staff contact page and press Save to post it.']]);
    assert.equal(posted.length, 0, 'opening the page posts nothing');

    const saved = await save({ contact_channel_id: CH });
    assert.equal(posted.length, 1);
    assert.match(saved.message, /was posted and pinned/);
    assert.deepEqual(saved.notices, [], 'so the page can take the notice away');
    assert.deepEqual(await open(), []);
    assert.deepEqual(await overview(), []);
});

test('nothing is said when no channel is chosen or the page was never saved', async () => {
    for (const nothing of [null, { guild_id: G, contact_channel_id: null, reports_channel_id: CH, contact_message_id: null }]) {
        row = nothing;
        assert.deepEqual(await open(), []);
        assert.deepEqual(await overview(), []);
    }
});
