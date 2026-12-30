import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { FEATURE_SPECS, PART_SPECS } from '../core/feature-config-spec.js';
import { buildIndex } from '../core/settings-index.js';
import { restGuild, GUILD, GENERAL, GAMES, STAFF, VOICE, VIP, PINGABLE, MEMBER } from './fixtures/rest-guild.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * GAME-21, the page side: the lists of the game features are drawn with a button for everything that can be done, a form opens in place,
 * and what the API answers is what the list shows next. The page is the real partial, run in a small DOM; the API is played here
 * (tests/page-lists-db.test.js has the real one).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const FOLDED = Object.entries({ ...FEATURE_SPECS, ...PART_SPECS }).filter(([, s]) => s.list?.folded);
const channels = [{ id: GENERAL, name: 'general', type: 0 }, { id: GAMES, name: 'games', type: 0 }, { id: STAFF, name: 'staff', type: 0 }];
const roles = [{ id: VIP, name: 'VIP' }, { id: PINGABLE, name: 'News' }];
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

/** The JSON the API sends for a feature with these rows (publicSpec in dashboard/routes/api/features/feature-config.js). */
function payload(key, rows, more = {}) {
    const s = FEATURE_SPECS[key] || PART_SPECS[key];
    const config = Object.fromEntries(s.fields.map((f) => [f.key, f.default ?? null]));
    return {
        success: true, rows, config: { ...config, ...more.config }, boardRows: [], addOff: more.addOff || null,
        spec: {
            key, label: s.label, fields: s.fields, commands: s.commands || [], hasList: true, listTitle: s.list.title, listEdit: s.list.edit, listAddLabel: s.list.addLabel,
            listNoun: s.list.noun, listSaveLabel: s.list.saveLabel, board: s.board ? { title: s.board.title, labels: s.board.labels } : null,
            listFolded: { desc: s.list.desc || null, actions: s.list.actions || [], remove: s.list.remove || null, addSave: s.list.addSave || null, empty: s.list.empty || null },
        },
    };
}

/** Open the page. `answers`: what the API says to the buttons, in order; `yes`: how the "are you sure" questions are answered. */
async function open(key, rows, { answers = [], yes = true, ...more } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-'));
    const file = path.join(dir, 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/feature-config'))}) %>`);
    const html = engine.renderFile(file, { guild: { id: GUILD, name: 'Test server', memberCount: 40 }, channels, roles, voiceChannels: [{ id: VOICE, name: 'Lounge', type: 2 }], categories: [], featureKey: key, featureConfigSpecs: FEATURE_SPECS, fcPart: !!PART_SPECS[key] });
    fs.rmSync(dir, { recursive: true, force: true });
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    // What a browser has and linkedom does not: the first option is the choice until another is made, and selectedOptions.
    Object.defineProperty(window.HTMLSelectElement.prototype, 'value', { configurable: true, get() { return (this.querySelector('option[selected]') || (this.multiple ? null : this.options[0]))?.value ?? ''; } });
    Object.defineProperty(window.HTMLSelectElement.prototype, 'selectedOptions', { configurable: true, get() { return [...this.options].filter((o) => o.selected); } });
    const sent = [], CFDialog = dialogStandIn({ yes }), asked = CFDialog.asked;
    const script = [...document.querySelectorAll('script')].map((x) => x.textContent).find((x) => x.includes('foldedSection'));
    vm.runInNewContext(script, {
        document, window, CFDialog, Intl, setTimeout, clearTimeout, Event: window.Event,
        fetch: async (url, o = {}) => {
            if (!o.method) return { ok: true, json: async () => payload(key, rows, more) };
            sent.push([o.method, url.split(`feature-config/${key}`)[1], JSON.parse(o.body)]);
            return { ok: true, json: async () => answers.shift() || { success: true, message: 'Done.', rows, addOff: null } };
        },
    });
    await tick();
    const $ = (sel) => document.querySelector(sel);
    const button = (label, inside = document) => [...inside.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent) === label);
    const press = async (b) => { assert.ok(b, 'the button is there'); b.dispatchEvent(new window.Event('click', { bubbles: true })); await tick(); };
    const set = (field, value) => {
        const el = $(`#fc-l-${field}`);
        assert.ok(el, `#fc-l-${field}`);
        if (el.tagName === 'SELECT') [...el.options].find((x) => x.value === value).selected = true;
        else el.value = value;
        el.dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    const items = () => [...document.querySelectorAll('.fc-item')].map((n) => n.querySelector('.cf-list-title').firstChild.textContent);
    return { document, window, $, button, press, set, sent, asked, items, list: () => $('#fc-list'), said: () => [...document.querySelectorAll('.cf-status-line')].map((n) => n.textContent.trim()).filter(Boolean) };
}

const row = (more = {}) => ({ id: 7, name: 'Golden', state: ['Running', 'ok'], facts: ['3 players', null, ['Posted in ', { channel: GAMES }], ['Gives ', { role: VIP }], ['Won by ', { user: MEMBER }], ['Ends ', { at: Date.UTC(2027, 0, 5, 18) }]], can: ['edit', 'remove'], values: {}, ...more });

test('every list: a row with its facts and buttons, both forms with a label for every control, and no "undefined"', async () => {
    assert.equal(FOLDED.length, 12, 'rewards, goals, tournaments, word games, Steam, hunts, contests, the tree, campaigns, the question of the day, repeating events and forums');
    for (const [key, spec] of FOLDED) {
        const can = [...(spec.list.actions || []).map((a) => a.key), 'edit', 'remove'];
        const page = await open(key, [row({ can })]);
        const text = page.list().textContent;
        for (const part of ['Golden', 'Running', '3 players', 'Posted in #games', 'Gives @VIP', spec.list.title]) assert.ok(text.includes(part), `${key}: shows "${part}"`);
        for (const a of spec.list.actions || []) assert.ok(page.button(`${a.label}: Golden`), `${key}: ${a.label}`);
        assert.ok(page.button(`${spec.list.remove?.label || 'Remove'}: Golden`), `${key}: a button to take it off`);
        assert.equal(page.document.querySelector('[data-user-id]')?.getAttribute('data-user-id'), MEMBER, `${key}: a member is shown by name (cf-user.js)`);

        for (const label of [spec.list.addLabel, 'Edit: Golden']) {
            await page.press(page.button(label));
            const form = page.$('.fc-form');
            for (const el of form.querySelectorAll('input, select, textarea')) {
                assert.ok(form.querySelector(`label[for="${el.id}"]`), `${key}: #${el.id} has a label`);
                assert.ok(el.closest('[data-rkey]') && !el.closest('[data-key]'), `${key}: #${el.id} stays out of the Save of the settings`);
            }
            assert.doesNotMatch(form.innerHTML, /undefined|NaN|\[object/, `${key}: its form`);
            await page.press(page.button('Cancel'));
        }
        assert.doesNotMatch(page.list().innerHTML, /undefined|NaN|\[object/, `${key}: nothing is left blank`);
    }
});

test('what a button does is asked first, sent to the API, and the list shows its answer', async () => {
    const later = [row({ state: ['Cancelled', ''], can: ['remove'] })];
    const page = await open('communitygoals', [row({ can: ['stop', 'edit'] })], { answers: [{ success: true, message: 'The goal is cancelled, and its post says so.', rows: later }, { success: false, error: 'That goal cannot be removed right now. Reload the page.' }, { success: true, message: 'Removed.', rows: [] }] });
    await page.press(page.button('Stop: Golden'));
    assert.match(page.asked[0], /^Stop "Golden"\?/);
    assert.deepEqual(page.sent, [['POST', '/rows/7/stop', {}]]);
    assert.ok(page.list().textContent.includes('Cancelled'));
    assert.deepEqual(page.said(), ['Changes apply when you press Save.', 'The goal is cancelled, and its post says so.']);

    await page.press(page.button('Remove: Golden'));
    assert.ok(page.said().includes('That goal cannot be removed right now. Reload the page.'), 'a refusal is shown at the row');
    assert.deepEqual(page.items().length, 1);
    await page.press(page.button('Remove: Golden'));
    assert.deepEqual(page.items(), []);
    assert.ok(page.said().includes('Removed.'), 'what happened is said under the list when the row is gone');
    assert.ok(page.list().textContent.includes('No goals yet'));

    const no = await open('communitygoals', [row({ can: ['stop'] })], { yes: false });
    await no.press(no.button('Stop: Golden'));
    assert.deepEqual([no.asked.length, no.sent], [1, []], '"No" does nothing');
});

test('a form shows what belongs to the choice, sends only that, and starts with the settings of the page', async () => {
    const page = await open('loyalty', [], { answers: [{ success: false, error: 'Fill in "How much" first.' }, { success: true, message: 'Added.', rows: [row({ id: 9, name: 'Purse' })] }] });
    await page.press(page.button('Add a reward'));
    assert.equal(page.document.activeElement?.id ?? 'fc-l-name', 'fc-l-name');
    const shown = () => [...page.document.querySelectorAll('.fc-form .cf-row')].filter((r) => !r.hidden).map((r) => r.querySelector('.cf-row-label').textContent);
    assert.deepEqual(shown(), ['Name', 'Cost (points)', 'What it gives', 'Role', 'How many can be had', 'Details']);
    page.set('name', 'Purse'); page.set('cost', '50'); page.set('reward_type', 'coins');
    assert.deepEqual(shown(), ['Name', 'Cost (points)', 'What it gives', 'How much', 'How many can be had', 'Details']);
    await page.press(page.button('Add reward'));
    assert.deepEqual(page.sent[0], ['POST', '/rows', { name: 'Purse', cost: '50', reward_type: 'coins', amount: '', stock: '', description: '' }], 'the role is not sent');
    assert.ok(page.said().includes('Fill in "How much" first.'));
    assert.equal(page.$('#fc-l-name').value, 'Purse', 'what was typed is still there');
    page.set('amount', '100');
    await page.press(page.button('Add reward'));
    assert.deepEqual([page.items(), page.$('.fc-form')], [['Purse'], null], 'the form closes when it is done');

    const hunt = await open('emojihunt', [], { config: { default_count: 9, hunt_channels: JSON.stringify([GAMES]), announce_channel_id: GENERAL } });
    await hunt.press(hunt.button('Start a hunt'));
    await hunt.press(hunt.button('Start the hunt'));
    assert.deepEqual(hunt.sent[0][2], { channels: [GAMES], announce_channel_id: GENERAL, emoji: '🥚', count: '9', minutes: '30' });
});

test('a moment is typed in the clock of whoever looks, and sent as the moment itself', async () => {
    const at = Date.UTC(2027, 0, 5, 18, 30);
    const page = await open('communitygoals', [row({ values: { goal_type: 'custom', title: 'Golden', ends_at: at, current_value: 3, target_value: 9 } })]);
    await page.press(page.button('Edit: Golden'));
    const local = new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    assert.equal(page.$('#fc-l-ends_at').value, local);
    assert.match(page.$('.fc-form').textContent, /In your own time \(/);
    assert.ok(page.$('#fc-l-current_value'), 'a custom goal is moved here');
    assert.equal(page.$('#fc-l-goal_type'), null, 'what counts cannot change any more');
    await page.press(page.button('Save goal'));
    assert.equal(page.sent[0][2].ends_at, new Date(at).toISOString());
    assert.deepEqual(page.sent[0].slice(0, 2), ['PUT', '/rows/7']);
});

test('several games with one name: pick the one that was meant, or go back to typing', async () => {
    const page = await open('steam-watch', [], { answers: [{ success: false, error: 'Several games have that name. Pick the one you mean.', choices: { game: [{ value: '400', label: 'Portal (400)' }, { value: '620', label: 'Portal 2 (620)' }] } }] });
    await page.press(page.button('Watch a game'));
    page.set('game', 'Portal'); page.set('discord_channel_id', GAMES);
    await page.press(page.button('Start watching'));
    assert.deepEqual([...page.$('#fc-l-game').options].map((x) => x.textContent), ['Portal (400)', 'Portal 2 (620)', 'None of these']);
    page.set('game', '');
    assert.equal(page.$('#fc-l-game').tagName, 'INPUT');
    assert.equal(page.$('#fc-l-game').value, 'Portal');
});

test('a form that is open keeps what was typed while another row is dealt with', async () => {
    const rows = [row({ id: 1, name: 'First' }), row({ id: 2, name: 'Second' })];
    const page = await open('loyalty', rows, { answers: [{ success: true, message: 'Removed.', rows: [rows[0]] }] });
    await page.press(page.button('Edit: First'));
    page.set('name', 'Half typed');
    await page.press(page.button('Remove: Second'));
    assert.deepEqual(page.items(), ['First']);
    assert.equal(page.$('#fc-l-name').value, 'Half typed');
});

test('one at a time: while a hunt runs there is a reason instead of the button to start one', async () => {
    const page = await open('emojihunt', [row({ can: ['stop'] })], { addOff: 'One hunt at a time: stop this one before you start the next.' });
    assert.equal(page.$('#fc-list-add'), null);
    assert.ok(page.list().textContent.includes('One hunt at a time'));
    assert.ok(page.document.body.textContent.includes('All-time hunters'), 'the board is still there');
});

test('the tree and the campaigns sit on their pages without a title or a Save bar of their own', async () => {
    for (const [key, partial, title] of [['growtree', 'minigames', 'Grow a Tree'], ['rpg-campaigns', 'rpg', 'Campaigns']]) {
        const page = await open(key, [row()]);
        assert.equal(page.document.querySelectorAll('h1, #fc-save').length, 0, `${key}: a part, not a page`);
        assert.equal(page.$('#fc-list-title').textContent, title);
        const src = fs.readFileSync(path.join(views, `partials/manage/${partial}.ejs`), 'utf8');
        assert.ok(src.includes(`include('feature-config', { featureKey: '${key}', fcPart: true })`), `${partial}.ejs shows it`);
        const index = buildIndex({ nav: [{ items: [{ page: partial }] }], pageMap: [{ page: partial, partial }], readPartial: (n) => (n === partial ? src : null), specs: FEATURE_SPECS });
        assert.ok(index[partial].some(([label, field]) => label === title && field === `text:${title}`), `the settings search finds "${title}" on ${partial}`);
    }
});
