import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * The light welcome cards, and designs that take turns, can be chosen on the Welcome page; until now they could only be
 * set in the database by hand. A page that is opened and saved again must keep what the server has.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { PALETTES, designsInUse, cardDesignColumns } = await import('../utils/welcome-card-palettes.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { default: pool } = await import('../utils/db.js');
test.after(() => pool.end().catch(() => {}));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const guild = { id: '200000000000000001', name: 'Test server', memberCount: 12 };

/** The page as a server with this welcome_settings row sees it, and what its form would post untouched. */
async function open(row) {
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/welcome.ejs'),
        { guild, channels: [], settings: row, ...(await loadManageSection('welcome', guild.id, guild)) });
    const inputs = [...html.matchAll(/<input[^>]*\sname="(card_style|card_designs)" value="([^"]+)"( checked)?>/g)];
    const picked = (name) => inputs.filter(m => m[1] === name && m[3]).map(m => m[2]);
    return { html, offered: inputs.filter(m => m[1] === 'card_designs').map(m => m[2]), body: { card_style: picked('card_style')[0], card_designs: picked('card_designs') } };
}
const saved = (body) => Object.fromEntries(cardDesignColumns(body));

test('the page offers every design, and saving it untouched changes nothing', async () => {
    const rows = [
        { card_style: 'light', card_pool: JSON.stringify(PALETTES.slice(8, 14).map(p => p.key)), card_rotation: 'shuffle' },
        { card_style: 'light', card_pool: '["ember"]', card_rotation: 'fixed' },
    ];
    for (const row of rows) {
        const page = await open(row);
        assert.deepEqual(page.offered, PALETTES.map(p => p.key));
        assert.deepEqual(saved(page.body), row);
    }
});

test('a server that never chose stays on the dark card', async () => {
    const page = await open({ card_style: 'dark', card_pool: null, card_rotation: 'fixed' });
    assert.equal(page.body.card_style, 'dark');
    assert.equal(saved(page.body).card_style, 'dark');
    assert.match(page.html, /id="cfk-wl-designs" hidden/, 'the designs show once Light is chosen');
});

test('one design stays the same, several take turns, and only real designs are kept', () => {
    assert.deepEqual(saved({ card_style: 'light', card_designs: 'ember' }), { card_style: 'light', card_pool: '["ember"]', card_rotation: 'fixed' });
    const two = saved({ card_style: 'light', card_designs: ['seafoam', 'nope', 'ember'] });
    assert.deepEqual(two, { card_style: 'light', card_pool: '["ember","seafoam"]', card_rotation: 'shuffle' });
    assert.deepEqual(designsInUse(two), ['ember', 'seafoam']);
    assert.deepEqual(designsInUse({ card_pool: '["ember","seafoam"]', card_rotation: 'fixed' }), ['ember'], 'not taking turns: the first one');
    assert.deepEqual(designsInUse(saved({ card_style: 'light' })), [PALETTES[0].key]);
    assert.equal(saved({ card_style: 'purple' }).card_style, 'dark');
});

test('a page opened before this existed does not reset the card', () => {
    assert.deepEqual(cardDesignColumns({ channel_id: '1' }), []);
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const route = server.slice(server.indexOf("app.post('/manage/:guildId/update-welcome'"), server.indexOf('// Create Poll'));
    assert.match(route, /const fields = \[[\s\S]*?\.\.\.cardDesignColumns\(req\.body\),[\s\S]*?\];/);
});
