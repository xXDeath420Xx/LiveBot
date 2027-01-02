/**
 * "Is this feature set up in this server?" has one table and one reader (core/feature-setup.js).
 *
 * Before it, the form, the list of what the owner said yes to, the plan, the removal checks and the overview
 * checklist each had a table of their own, and for tickets they did not agree: a server with a ticket panel had
 * tickets on the form and in the plan, a server with only the first ticket settings had them in the list and on
 * the checklist. Here each of them is asked about the same server and has to give the same answer, and the old
 * tables may not come back.
 *
 * No database: pool.execute is a fake that answers by the table a query reads.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { FEATURE_SETUP, PLAN_FEATURES, readSetUp, isSetUp, setUpCheck, readsOf, rowIsOn, tableOf, switchOf, setUpWays } from '../core/feature-setup.js';
import { CATALOGUE_SETUP } from '../core/takeover-catalogue.js';
import { setUpHere, SET_UP_FEATURES } from '../core/takeover-manager.js';
import { detectHave } from '../core/takeover-questionnaire.js';
import { getSetupChecklist, BASIC_SETUP } from '../core/setup-checklist.js';
import { BASICS } from '../core/basics.js';

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const G = '100000000000000001';
const guild = { id: G, channels: { cache: new Map([['200000000000000001', { name: 'help' }]]) } };

/**
 * The server, as the tables that have a row matching what is asked of them: { table: rows } or { table: Error }.
 * Every query is kept in `asked`.
 */
let asked = [];
function server(tables) {
    asked = [];
    pool.execute = async (sql, params = []) => {
        const text = String(sql);
        asked.push(text);
        const table = /FROM `?([a-z_]+)`?/i.exec(text)?.[1];
        const hit = tables[table];
        if (hit instanceof Error) throw hit;
        if (table === 'guild_feature_flags') return [(hit ?? []).filter((r) => r.feature_key === params[1])];
        return [hit ?? []];
    };
}

/** Everybody who says whether tickets are set up, asked about the server as it is now. */
async function everybody() {
    const list = await getSetupChecklist(G);
    return {
        reader: await isSetUp('tickets', G),
        list: await CATALOGUE_SETUP.feat_tickets.done(guild),
        form: (await detectHave(G)).has('feat_tickets'),
        plan: (await setUpHere('tickets', guild)) !== null,
        checklist: list.items.find((i) => i.key === 'tickets')?.done ?? null,
    };
}

test('tickets: the form, the list, the plan and the checklist give one answer for the same server', async () => {
    // A ticket panel in use, and no first settings. Before: on the form and in the plan, not in the list or on the checklist.
    server({ ticket_panels: [{ n: 1 }] });
    assert.deepEqual(await everybody(), { reader: true, list: true, form: true, plan: true, checklist: true });

    // The first settings (a category and a staff role), and no panel. Before: the other way round.
    server({ ticket_config: [{ n: 1 }] });
    assert.deepEqual(await everybody(), { reader: true, list: true, form: true, plan: true, checklist: true });
    const ticketReads = asked.filter((q) => /ticket_config/.test(q));
    assert.ok(ticketReads.length && ticketReads.every((q) => /ticket_category_id/.test(q) && /support_role_id/.test(q)),
        'a settings row counts only with a category and a staff role: a row with neither is no ticket system');
    assert.ok(asked.filter((q) => /ticket_panels/.test(q)).every((q) => /is_active = 1/.test(q)), 'and a panel only while it is in use');

    // Neither.
    server({});
    assert.deepEqual(await everybody(), { reader: false, list: false, form: false, plan: false, checklist: false });
});

test('tickets that cannot be read are nobody\'s "set up" and nobody\'s "missing"', async () => {
    server({ ticket_panels: new Error('connection lost'), ticket_config: new Error('connection lost') });
    const all = await everybody();
    assert.equal(all.reader, null, 'the reader says it does not know');
    assert.equal(all.list, false, 'the list offers it, and does not claim it');
    assert.equal(all.form, false, 'the form does not mark it as here');
    assert.equal(all.plan, false, 'the plan asks a person');
    assert.equal(all.checklist, null, 'the checklist leaves the step out');
    assert.equal((await getSetupChecklist(G)).partial, true, 'and says its list is not whole');

    // One way read as yes is enough; a no needs every way read.
    server({ ticket_panels: new Error('connection lost'), ticket_config: [{ n: 1 }] });
    assert.equal(await isSetUp('tickets', G), true);
    server({ ticket_panels: [], ticket_config: new Error('connection lost') });
    assert.equal(await isSetUp('tickets', G), null);
});

test('the reader: channels, switches that start out on, and the one that starts out off', async () => {
    server({ welcome_settings: [{ channel_id: '200000000000000001' }, { channel_id: '200000000000000001' }] });
    assert.deepEqual(await readSetUp('welcome', G), { on: true, channels: ['200000000000000001'] });
    assert.equal(await setUpHere('welcome', guild), 'Set up here already, in #help.');

    // A feature of the Feature catalog is on until somebody switches it off.
    server({});
    assert.equal(await isSetUp('polls', G), true, 'no row: on');
    server({ guild_feature_flags: [{ feature_key: 'polls', v: 0 }, { feature_key: 'giveaways', v: 1 }] });
    assert.equal(await isSetUp('polls', G), false);
    assert.equal(await isSetUp('giveaways', G), true);
    // Music is refused until its switch is on.
    server({});
    assert.equal(await isSetUp('music', G), false, 'no row: off');
    server({ music_config: [{ v: 1 }] });
    assert.equal(await isSetUp('music', G), true);
    // Unreadable: the list entry says how the feature starts out, and claims nothing more.
    server({ guild_feature_flags: new Error('down'), music_config: new Error('down') });
    assert.equal(await isSetUp('polls', G), null);
    assert.equal(await setUpCheck('polls')(guild), true);
    assert.equal(await setUpCheck('music')(guild), false);

    assert.deepEqual(await readSetUp('no_such_feature', G), { on: null, channels: [] });
    assert.throws(() => setUpCheck('no_such_feature'), /no entry/);
});

test('a row in hand is read by the same condition', () => {
    assert.equal(rowIsOn('raid', { enabled: 1 }), true);
    assert.equal(rowIsOn('raid', { enabled: 0 }), false);
    assert.equal(rowIsOn('raid', null), false);
    assert.equal(tableOf('anti_nuke'), 'anti_nuke_config');
    assert.throws(() => rowIsOn('tickets', {}), /not one switch of one table/, 'two ways are not one switch');
    // The basics switch on by the entry they read by.
    for (const b of BASICS) {
        assert.ok(FEATURE_SETUP[b.setup], `${b.key} reads an entry of the one table`);
        assert.equal(b.table, tableOf(b.setup), `${b.key} writes the table it reads`);
    }
});

test('the old tables are gone, or are the one table under another name', () => {
    const form = read('core/takeover-questionnaire.js');
    assert.doesNotMatch(form, /HAVE_TABLES/, 'the form had HAVE_TABLES');
    assert.match(form, /CATALOGUE_SETUP\[c\.key\]\?\.done/, 'it asks the list\'s own entry now');

    const manager = read('core/takeover-manager.js');
    assert.doesNotMatch(manager, /^const SET_UP = /m, 'the plan had SET_UP');
    assert.doesNotMatch(manager, /^const STANDING_SWITCH = /m, 'and STANDING_SWITCH');
    assert.equal(SET_UP_FEATURES, PLAN_FEATURES, 'what the plan takes as set up is the table\'s own list');

    // The list: every `done` is a check of the one table, and none reads a table of its own.
    const list = read('core/takeover-catalogue.js');
    const rules = list.slice(list.indexOf('export const CATALOGUE_SETUP'), list.indexOf('export const NO_RULE_NOTE'));
    const written = [...rules.matchAll(/\bdone:\s*(.{0,40})/g)].map((m) => m[1]);
    assert.ok(written.length > 20, 'the rules were found');
    assert.deepEqual(written.filter((v) => !/^done\('[a-z_]+'\)/.test(v)), [], 'a `done` written by hand');
    assert.match(list, /const done = .*setUpCheck/, '`done` is setUpCheck');
    for (const [key, rule] of Object.entries(CATALOGUE_SETUP)) {
        if (!rule.done) continue;
        assert.ok(FEATURE_SETUP[rule.done.feature], `${key}: its check names an entry of the one table`);
        assert.deepEqual(rule.done.reads, readsOf(rule.done.feature), `${key}: and reads what that entry reads`);
    }

    // The checklist and the basics hold no condition of their own.
    const checklist = read('core/setup-checklist.js');
    assert.doesNotMatch(checklist, /pool\.execute|SELECT /, 'the checklist reads no table itself');
    for (const feature of Object.values(BASIC_SETUP)) assert.ok(FEATURE_SETUP[feature], `${feature} is an entry`);
    assert.doesNotMatch(read('core/basics.js'), /row\??\.enabled\b/, 'the basics ask rowIsOn, not the column');
});

test('what the one table reads is in the schema', () => {
    const migrations = fs.readdirSync(path.join(root, 'migrations')).filter((f) => /\.(js|sql)$/.test(f)).map((f) => read(`migrations/${f}`));
    const sources = [read('tests/db/baseline-schema.sql'), ...migrations];
    const tableMade = (table) => sources.some((s) => new RegExp(`CREATE TABLE (IF NOT EXISTS )?\`?${table}\`?\\s*\\(`, 'i').test(s));
    const columnOf = (table, column) => {
        const col = new RegExp(`(^|[^\\w])${column}([^\\w]|$)`);
        return sources.some((s) => {
            const made = new RegExp(`CREATE TABLE (IF NOT EXISTS )?\`?${table}\`?\\s*\\(([\\s\\S]*?)\\n\\s*\\)[^,]`, 'i').exec(s);
            if (made && col.test(made[2])) return true;
            const lines = s.split('\n');
            return lines.some((line, i) => new RegExp(`(^|[^\\w])${table}([^\\w]|$)`).test(line) && col.test(lines.slice(Math.max(0, i - 3), i + 25).join('\n')));
        });
    };
    const wrong = [];
    for (const feature of Object.keys(FEATURE_SETUP)) {
        const reads = readsOf(feature);
        assert.ok(reads.length, `${feature} reads something`);
        for (const { table, columns } of reads) {
            if (!tableMade(table)) { wrong.push(`${feature}: no table ${table}`); continue; }
            for (const c of columns) if (!columnOf(table, c)) wrong.push(`${feature}: ${table}.${c}`);
        }
    }
    assert.deepEqual(wrong, []);
    // Each entry is exactly one kind.
    for (const [k, e] of Object.entries(FEATURE_SETUP)) {
        assert.equal([e.ways, e.switch, e.flag, e.managed].filter(Boolean).length, 1, `${k} is one kind of entry`);
        if (e.ways) assert.ok(setUpWays(k).every(([t, w]) => t && w), `${k}: every way has a table and a condition`);
    }
    assert.equal(switchOf('welcome'), null);
});
