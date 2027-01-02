/**
 * Replace other bots, from end to end, on servers that are made up here: scan result -> questions -> plan ->
 * "What was asked for" -> the removal checks -> the preview of the full run. No database and no Discord: the
 * database is a table of rows, the server an object.
 *
 * Each test holds one rule that a real mistake once broke:
 *   - nothing says "needs", "missing" or "not set up" about what the server has
 *   - a number beside a list is the length of that list
 *   - the preview, the run and the bot's own card come to the same answer
 *   - an instruction names a section or a button that is on the page
 *   - no text shows a gap: "undefined", an empty name, one name on both sides
 *   - asking twice gives the same answer, and a new scan is believed
 *   - a bot is removed only on what was checked or confirmed for this bot, this time: the second half of the
 *     file runs real removals on a server that writes down every kick
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import vm from 'node:vm';
import { plan, executeAll, removalDecision, enableOutlook, setUpWhere, BOT_CARD, carryOut, confirmedByHand, selectRemovals, KNOWN_BOTS } from '../core/takeover-manager.js';
import { evaluate, retire, usableScanId, sameName, parityStepsFor, isAutoVerifiable, ackState, soakWaiverTyped, SOAK_PHRASE } from '../core/bot-retirement.js';
import { markPresence } from '../core/guild-analyzer.js';
import router from '../dashboard/routes/api/features/takeover.js';
import command from '../commands/admin/takeover.js';
import { catalogueWork } from '../core/takeover-catalogue.js';
import { getQuestionnaire } from '../core/takeover-questionnaire.js';
import { loadDecisions } from '../core/takeover-decisions.js';
import { panelsField, derivePanels, coverageNote, history, HISTORY_CAP } from '../core/takeover-profile.js';
import { FEATURES } from '../core/takeover-bots.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const view = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/takeover.ejs'), 'utf8');

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

// ── a made-up server ──
const G = '100000000000000001', ME = '100000000000000099', OWNER = '100000000000000002';
const QOTD = '200000000000000001', TTS = '200000000000000002', COUNT = '200000000000000003', OURS = '200000000000000004';
const SCAN = 7;

const role = (id, name, position) => ({ id, name, position, managed: false, comparePositionTo: (o) => position - o.position });
const BOTS_ROLE = role('300000000000000001', 'Bots', 5);
const TOP_ROLE = role('300000000000000002', 'Helper', 9);

function member(id, username, highest, bot = true, joinedTimestamp = null) {
    return { id, displayName: username, kickable: true, joinedTimestamp, user: { id, username, tag: `${username}#0000`, bot }, roles: { highest, cache: new Map() }, kick: async () => { throw new Error('a test never removes anybody'); } };
}

/**
 * members: [[id, name, highestRole, joinedTimestamp]]. `ourRole` is the highest role of the bot that does the takeover.
 * `removals`: a list the server writes every removal into (['kick', id] or ['integration', id]); without one
 * a kick throws. `integrations`: [{ id, fail }], the applications Discord lists for the server.
 */
function server({ members = [], ourRole = TOP_ROLE, unknownMember = false, removals = null, integrations = [] } = {}) {
    const list = new Map(members.map(([id, name, r, joined]) => [id, member(id, name, r ?? BOTS_ROLE, true, joined ?? null)]));
    if (removals) for (const m of list.values()) m.kick = async () => { removals.push(['kick', m.id]); list.delete(m.id); };
    list.set(OWNER, member(OWNER, 'Robin', TOP_ROLE, false));
    const me = { id: ME, user: { id: ME, username: 'Helper Bot' }, roles: { highest: ourRole }, permissions: { has: () => true } };
    const channels = new Map([['5', { id: '5', name: 'hello', isTextBased: () => true, viewable: true, type: 0, permissionsFor: () => ({ has: () => true }) }]]);
    channels.find = (f) => [...channels.values()].find(f);
    channels.filter = (f) => ({ size: [...channels.values()].filter(f).length });
    const cache = list;
    return {
        id: G, name: 'Test Server', ownerId: OWNER, memberCount: list.size,
        client: { user: { id: ME } },
        channels: { cache: channels, fetch: async (id) => channels.get(id) ?? null },
        roles: { cache: Object.assign(new Map([[BOTS_ROLE.id, BOTS_ROLE], [TOP_ROLE.id, TOP_ROLE]]), { find: () => null, filter: () => [] }) },
        members: {
            cache, me,
            fetch: async (id) => {
                if (id === undefined || typeof id === 'object') return cache;
                if (unknownMember) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
                if (!cache.has(id)) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
                return cache.get(id);
            },
        },
        fetchIntegrations: async () => integrations.map(({ id, fail }) => ({
            application: { id },
            delete: async () => { if (fail) throw new Error('Missing Access'); removals?.push(['integration', id]); list.delete(id); },
        })),
    };
}

/**
 * The database as rows. scan: the newest scan's row or null; bots: rows of guild_scan_bots; unexplained: bot id ->
 * how many of its message shapes nobody explained; rows: table -> rows, for what the server has set up;
 * answers: the form; state: bot id -> its guild_retire_state row; templates: what the scan saw each bot post.
 */
function db({ scan = { id: SCAN, status: 'complete', depth: 'deep' }, bots = [], templates = [], unexplained = {}, rows = {}, answers = [], state = {} } = {}) {
    const writes = Object.assign([], { log: [] });
    const stored = { profile: null };
    pool.execute = async (sql, params = []) => {
        const q = String(sql);
        if (!/^\s*SELECT/i.test(q)) {
            writes.push(q);
            writes.log.push({ q, params });
            if (/INSERT INTO takeover_profiles/.test(q)) stored.profile = { questionnaire_json: params[1], reread: 0, rescanned: 0 };
            return [{ affectedRows: 1, insertId: 1 }];
        }
        if (/FROM takeover_profiles p/.test(q)) return [stored.profile ? [stored.profile] : []];
        if (/FROM guild_scans/.test(q)) return [scan && (!/status = 'complete'/.test(q) || scan.status === 'complete') ? [scan] : []];
        if (/SELECT name FROM guild_scan_bots/.test(q)) return [bots.filter((b) => b.bot_id === params[1])];
        if (/FROM guild_scan_bots/.test(q)) return [/present = 1/.test(q) ? bots.filter((b) => b.present !== 0) : bots];
        if (/COUNT\(\*\) AS n FROM guild_scan_templates/.test(q)) return [[{ n: params[1] ? unexplained[params[1]] ?? 0 : 0 }]];
        if (/FROM guild_scan_templates/.test(q)) return [templates];
        if (/FROM takeover_questionnaire\b/.test(q)) return [answers];
        if (/FROM guild_retire_state/.test(q)) {
            if (/bot_id = \?/.test(q)) return [state[params[1]] ? [state[params[1]]] : []];
            return [Object.entries(state).map(([bot_id, r]) => ({ bot_id, ...r }))];
        }
        if (/FROM custom_bots/.test(q)) return [[{ bot_id: OURS }]];
        // A backup from a minute ago: the run takes one before it changes anything, and a fresh one is enough.
        if (/FROM server_backups/.test(q)) return [[{ id: 1 }]];
        const table = /FROM `?(\w+)`?/.exec(q)?.[1];
        const found = rows[table];
        return [typeof found === 'function' ? found(q, params) : found ?? []];
    };
    return writes;
}

const scanRow = (bot_id, name, extra = {}) => ({ bot_id, name, kind: 'bot', present: 1, messages: 10, channels: '["5"]', ...extra });
const THREE = [[QOTD, 'QOTD Bot'], [TTS, 'TTS Bot'], [COUNT, 'Counting Bot']];
const THREE_ROWS = THREE.map(([id, name]) => scanRow(id, name));
/** What the scan saw each of the three post: enough for each to be read as doing its job here. */
const shape = (id, bot_id, sample) => ({ id, bot_id, sample, occurrences: 9, attributed: 1, triggers: null, channels: '["5"]' });
const SEEN = [shape(1, QOTD, 'Question of the day: which season do you like best'), shape(2, TTS, 'tts is now on in this channel'),
    shape(3, COUNT, 'counting set up successfully')];

/** Every text of a plan, a list of work, a set of checks and a preview that a person reads. */
function texts({ planned, work, verdicts = [], preview }) {
    const out = [];
    for (const s of planned?.steps ?? []) out.push(s.label, s.note, s.declined, s.blocked, s.sequenced, s.deliberate, s.needsInput, s.noop);
    for (const w of work ?? []) out.push(w.label, w.note);
    for (const v of verdicts) { out.push(v.note); for (const g of v.gates) out.push(g.label, g.detail); }
    for (const a of preview?.order ?? []) out.push(a.label, a.outcome);
    out.push(...(preview?.kept ?? []), ...(preview?.followUps ?? []));
    return out.filter((t) => typeof t === 'string' && t);
}

/** The words a person can find on the page: section titles, button labels, and the labels the script draws. */
const onPage = new Set([
    ...[...view.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1].trim()),
    ...[...view.matchAll(/<button[^>]*>([^<$]+)<\/button>/g)].map((m) => m[1].trim()),
    ...[...view.matchAll(/'((?:[A-Z][a-z]+)(?: [a-z]+){0,6})'/g)].map((m) => m[1]),
]);
/** Quoted words in a text that are meant as a place on this page: "…" straight after under/press/then/or. */
const placesNamed = (t) => [...t.matchAll(/\b(?:under|press|pressing|then|or) "([A-Z][^"]{2,60})"/g)].map((m) => m[1]);

const GAPS = [/\bundefined\b/, /\bnull\b/, /\[object /, /\bNaN\b/, /""/, /\$\{/, /the owner (said|approved|filled in)/i,
    /ask and we will wire it up/i, /on the dashboard(?! (under|page|menu))/i];
function assertNoGaps(list, where) {
    for (const t of list) for (const re of GAPS) assert.doesNotMatch(t, re, `${where}: "${t}"`);
}

async function whole(guild) {
    const planned = await plan(guild);
    const decisions = await loadDecisions(G);
    const work = await catalogueWork(guild, decisions);
    const verdicts = [];
    for (const id of [QOTD, TTS, COUNT]) verdicts.push(await evaluate(guild, id, SCAN));
    const preview = await executeAll(guild, { scanId: SCAN, dryRun: true });
    return { planned, work, verdicts, preview };
}

// ── the tests ──

test('the page has the sections and buttons that the texts send people to', () => {
    for (const label of ['Scan the server', 'What we found', 'Apply feature parity', 'Take over', 'Start scan', 'Resume', 'Preview plan',
        'Apply selected', 'Preview the full takeover', 'I set these up myself', 'Remove this bot', 'Read its messages and classify them']) {
        assert.ok(onPage.has(label) || view.includes(`>${label}<`), `the page has no "${label}"`);
    }
    for (const label of placesNamed(BOT_CARD)) assert.ok(onPage.has(label), `BOT_CARD names "${label}", which is not on the page`);
    assert.match(view, /id="cfk-to-scanfirst"/);
});

test('a server that was never scanned: one plain answer, no counts of nothing, nothing to remove', async () => {
    db({ scan: null });
    const guild = server({});
    const set = await getQuestionnaire(G);
    assert.deepEqual([set.scanned, set.decisions, set.catalogue], [false, [], []]);
    const planned = await plan(guild);
    assert.equal(planned.summary.counts.blocked ?? 0, 0);
    const preview = await executeAll(guild, { scanId: usableScanId(null), dryRun: true });
    assert.deepEqual([preview.order.length, preview.willRunCount], [0, 0]);
    assertNoGaps(texts({ planned, preview }), 'never scanned');
    // The page says why there are no questions from the scan's own state, and offers no live run of nothing.
    assert.match(view, /d\.scanState === 'running'/);
    assert.match(view, /\$\('toExecGo'\)\.hidden = !r\.dryRun \|\| !r\.willRunCount/);
});

test('a scan that did not finish is not a scan to remove on, on the card, in the preview or in the run', () => {
    for (const status of ['running', 'cancelled', 'failed']) assert.equal(usableScanId({ id: 3, status }), null, status);
    assert.equal(usableScanId({ id: 3, status: 'complete' }), 3);
    assert.equal(usableScanId(null), null);
    const route = fs.readFileSync(path.join(root, 'dashboard/routes/api/features/takeover.js'), 'utf8');
    assert.equal((route.match(/usableScanId\(scan\)/g) ?? []).length >= 4, true, 'the card, the confirmation, the preview and the removal all ask usableScanId');
    assert.doesNotMatch(route, /scanId: scan\?\.id/);
    assert.doesNotMatch(route, /!== guild\.name/, 'the typed name is compared by sameName wherever it is asked for');
    assert.equal(sameName('Robin\u2019s Place ', "Robin's Place"), true);
    assert.equal(sameName('', ''), false);
});

test('three other bots, nothing set up: every number is the length of its list, and every place named is on the page', async () => {
  for (const templates of [[], SEEN]) {
    db({ bots: THREE_ROWS, templates });
    const guild = server({ members: THREE });
    const r = await whole(guild);

    const counted = Object.values(r.planned.summary.counts).reduce((a, b) => a + b, 0);
    assert.equal(counted, r.planned.steps.length, 'the chips above the plan add up to its steps');
    assert.equal(r.planned.actionable.length, r.planned.steps.filter((s) => s.status === 'ready').length);
    assert.equal(r.preview.willRunCount, r.preview.order.filter((a) => a.willRun).length);
    assert.equal(r.preview.removableCount, r.preview.order.filter((a) => a.phase === 'retire').length);

    const set = await getQuestionnaire(G);
    assert.equal(set.scanned, true);
    assert.equal(new Set(set.decisions.map((d) => d.key)).size, set.decisions.length, 'no question twice');

    const all = texts(r);
    assertNoGaps(all, 'three bots');
    for (const t of all) for (const place of placesNamed(t)) assert.ok(onPage.has(place), `"${place}" is named in "${t}" and is not on the page`);
    // Text that says something is open says where it is closed.
    for (const v of r.verdicts) for (const g of v.gates.filter((x) => x.pass !== true && x.id !== 'soak')) {
        assert.match(g.detail, /"[A-Z][^"]+"|under Server Settings|confirm/, `${v.name} / ${g.id}: "${g.detail}" names no place`);
    }
    // What the plan leaves out, the check does not ask a machine for: the two read one fact the same way.
    for (const v of r.verdicts) {
        const parity = v.gates.find((g) => g.id === 'parity');
        const stepless = v.inUse.filter((f) => isAutoVerifiable(f) && !r.planned.steps.some((st) => parityStepsFor(f).includes(st.key)));
        for (const f of stepless) assert.ok(v.unverifiable.includes(f), `${v.name}: "${f}" has no step, and a person is not asked about it either`);
        if (parity.pass !== true) assert.doesNotMatch(parity.detail, /nothing proves we replaced it/);
    }
  }
});

const DAY = 86_400_000;
const ago = (ms) => new Date(Date.now() - ms);
const ackJson = (features, at = new Date().toISOString(), more = {}) => JSON.stringify({ parity_ack: { by: OWNER, at, ...(features ? { features } : {}) }, ...more });
/** A row of guild_retire_state whose 24 hours were met two days ago. */
const soaked = (more = {}) => ({ snapshot: null, retired_at: null, parity_ready_at: ago(2 * DAY), ...more });
const QOTD_ON = { qotd_channels: [{ channel_id: '5', n: 1, v: 1 }] };
const TTS_ON = { voice_reader_config: [{ n: 1, v: 1 }] };

test('the preview, the run and the card agree on every bot, and the run removes exactly what the preview promised', async () => {
    const cases = {
        'nothing set up': { db: {}, removed: [] },
        'set up, the 24 hours not met': { db: { rows: { ...QOTD_ON, ...TTS_ON } }, removed: [] },
        'set up, the 24 hours met': { db: { rows: { ...QOTD_ON, ...TTS_ON }, state: { [QOTD]: soaked(), [TTS]: soaked() } }, removed: [QOTD] },
        'set up, the 24 hours waived': { db: { rows: { ...QOTD_ON, ...TTS_ON } }, waive: true, removed: [QOTD] },
        'confirmed by hand, the 24 hours met': { db: { state: { [TTS]: soaked({ snapshot: ackJson(['tts']) }) } }, removed: [TTS] },
        'confirmed by hand, the 24 hours not met': { db: { state: { [TTS]: { snapshot: ackJson(['tts']), retired_at: null } } }, removed: [] },
        'set up, shapes not explained': { db: { rows: QOTD_ON, state: { [QOTD]: soaked() }, unexplained: { [QOTD]: 4 } }, removed: [] },
    };
    for (const [name, c] of Object.entries(cases)) {
        const opts = { scanId: SCAN, userId: OWNER, overrideSoak: !!c.waive };
        db({ bots: THREE_ROWS, templates: SEEN, ...c.db });
        const preview = await executeAll(server({ members: THREE }), { ...opts, dryRun: true });
        const cards = new Map();
        for (const [id] of THREE) cards.set(id, await evaluate(server({ members: THREE }), id, SCAN, { overrideSoak: !!c.waive }));

        // The run, on the same server, which writes down every removal.
        const removals = [];
        const ran = await executeAll(server({ members: THREE, removals }), { ...opts, dryRun: false });
        const removed = removals.map(([, id]) => id);
        assert.deepEqual(removed, c.removed, `${name}: removed ${JSON.stringify(removals)}: ${ran.order.map((a) => `${a.label}: ${a.outcome}`).join(' | ')}`);
        assert.equal(ran.willRunCount, preview.willRunCount, `${name}: the run did ${ran.willRunCount}, the preview promised ${preview.willRunCount}`);

        for (const [id, botName] of THREE) {
            const line = preview.order.find((a) => a.label === `Remove ${botName}`);
            const did = ran.order.find((a) => a.label === `Remove ${botName}`);
            assert.ok(line && did, `${name}: ${botName} is in the preview and in the run`);
            assert.match(line.outcome, line.willRun ? /^WILL RUN — / : /^WILL SKIP — /);
            assert.equal(removed.includes(id), line.willRun, `${name}: ${botName}: preview "${line.outcome}", run "${did.outcome}"`);
            assert.equal(did.willRun, line.willRun, `${name}: ${botName}: preview "${line.outcome}", run "${did.outcome}"`);
            if (line.willRun) assert.match(did.outcome, c.waive ? /^removed via kick, soak waived/ : /^removed via kick/, `${name}: ${botName}`);
            else assert.equal(did.outcome, `SKIPPED (nothing enabled) — ${line.outcome.replace(/^WILL SKIP — /, '')}`, `${name}: the run gives the reason the preview gave`);
            // The card: "ready" there is "removed" here, and a bot the card holds back is not removed.
            const card = cards.get(id);
            if (card.ready) assert.equal(removed.includes(id), true, `${name}: ${botName} is ready on its card and was not removed: ${did.outcome}`);
            if (removed.includes(id) && !line.outcome.includes('then remove')) assert.equal(card.ready, true, `${name}: ${botName} was removed with ${card.blockers.join(', ')} open on its card`);
        }
    }
});

test('a removal goes through the integration where there is one, and falls back to a kick', async () => {
    const state = { [QOTD]: soaked() };
    let removals = [];
    let writes = db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON, state });
    let r = await retire(server({ members: THREE, removals, integrations: [{ id: QOTD }] }), QOTD, { scanId: SCAN, userId: OWNER });
    assert.deepEqual([r.ok, r.method, removals], [true, 'integration', [['integration', QOTD]]]);
    const kept = writes.log.find((w) => /INSERT INTO guild_retire_state \(guild_id, bot_id, retired_at/.test(w.q));
    assert.deepEqual(kept.params, [G, QOTD, OWNER, 'integration'], 'who removed it and how is kept');
    assert.match(kept.q, /parity_ready_at = NULL/, 'and its 24 hours end with it');

    removals = [];
    db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON, state });
    r = await retire(server({ members: THREE, removals, integrations: [{ id: QOTD, fail: true }] }), QOTD, { scanId: SCAN, userId: OWNER });
    assert.deepEqual([r.ok, r.method, removals], [true, 'kick', [['kick', QOTD]]]);

    // Not past its 24 hours: refused, and nothing is touched.
    removals = [];
    writes = db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON });
    r = await retire(server({ members: THREE, removals }), QOTD, { scanId: SCAN, userId: OWNER });
    assert.deepEqual([r.ok, removals], [false, []]);
    assert.match(r.error, /^blocked: Replacement running for 24h$/);
    // Waived: removed, and the waiver is written down with who gave it.
    writes = db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON });
    r = await retire(server({ members: THREE, removals }), QOTD, { scanId: SCAN, userId: OWNER, overrideSoak: true });
    assert.deepEqual([r.ok, r.verdict.soakWaived, removals], [true, true, [['kick', QOTD]]]);
    const waiver = writes.log.find((w) => /soak_waiver/.test(String(w.params[2])));
    assert.equal(JSON.parse(waiver.params[2]).soak_waiver.by, OWNER);
});

test('what the server has set up is never asked for, in the plan, in the list or in the checks', async () => {
    db({ bots: THREE_ROWS, templates: SEEN, rows: { qotd_channels: [{ channel_id: '5', n: 1, v: 1 }], voice_reader_config: [{ n: 1, v: 1 }] },
        answers: [{ item_key: 'feat_qotd', value: 'yes', note: null }] });
    const guild = server({ members: THREE });
    const r = await whole(guild);

    const qotd = r.planned.steps.find((s) => s.key === 'setup_qotd');
    assert.deepEqual([qotd?.done, qotd?.status], [true, 'done']);
    assert.match(qotd.note, /^Set up here already, in #hello\./);
    const tts = r.planned.steps.find((s) => s.key === 'setup_tts');
    assert.equal(tts?.done, true);
    for (const s of [qotd, tts]) assert.equal(s.needsInput ?? null, null, `${s.key} still asks for input`);

    const item = r.work.find((w) => w.key === 'feat_qotd');
    assert.deepEqual([item?.kind, item?.done], ['needs-input', true], 'the list reads the same table as the plan');

    const parity = r.verdicts.find((v) => v.botId === QOTD).gates.find((g) => g.id === 'parity');
    assert.equal(parity.pass, true, parity.detail);
    const byHand = r.verdicts.find((v) => v.botId === TTS).gates.find((g) => g.id === 'parity');
    assert.equal(byHand.pass, false, 'a person still confirms what no machine can check');
    assert.match(byHand.detail, /our own settings show them set up here already/);
    assert.doesNotMatch(byHand.detail, /set them up yourself/);
});

test('a confirmation by hand counts everywhere, names what it was for, and does not outlive the bot it was given for', async () => {
    const ack = (features, at = new Date().toISOString()) => JSON.stringify({ parity_ack: { by: OWNER, at, features } });
    const guild = server({ members: THREE });

    db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: { snapshot: ack(['tts']), retired_at: null } } });
    let v = await evaluate(guild, TTS, SCAN);
    assert.equal(v.gates.find((g) => g.id === 'parity').pass, true);
    assert.match(v.gates.find((g) => g.id === 'parity').detail, /confirmed by hand \(Robin\)/);
    assert.deepEqual(v.unverifiable, ['tts']);
    const planned = await plan(guild);
    assert.equal(planned.steps.find((s) => s.key === 'setup_tts').done, true, 'the plan takes the same confirmation');

    // Given for another job: the new one is asked for by name.
    db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: { snapshot: ack(['welcome']), retired_at: null } } });
    v = await evaluate(guild, TTS, SCAN);
    assert.equal(v.gates.find((g) => g.id === 'parity').pass, false);
    assert.match(v.gates.find((g) => g.id === 'parity').detail, /"tts" cannot be checked automatically, and it was found after the last confirmation/);

    // The bot was removed after the confirmation and has joined again: it is asked for again, and the clock starts again.
    const before = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const writes = db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: { snapshot: ack(['tts'], before), retired_at: new Date(Date.now() - 86_400_000), parity_ready_at: new Date(Date.now() - 2 * 86_400_000) } } });
    v = await evaluate(guild, TTS, SCAN);
    assert.equal(v.gates.find((g) => g.id === 'parity').pass, false, 'an old confirmation is not this bot\'s');
    assert.equal(v.ready, false);
    assert.equal(writes.some((w) => /SET parity_ready_at = NULL/.test(w)), true, 'the 24 hours do not carry over either');
});

test('a bot that has left, our own bots, a system notice and a webhook name are not removal candidates', async () => {
    db({ bots: [...THREE_ROWS, scanRow('wh:News #updates', 'News #updates', { kind: 'webhook' }), scanRow('wh:Town Crier', 'Town Crier', { kind: 'webhook' })] });
    const guild = server({ members: [[QOTD, 'QOTD Bot'], [OURS, 'Second Helper']] });

    const gone = await evaluate(guild, TTS, SCAN);
    assert.deepEqual([gone.state, gone.gates, gone.ready, gone.blockers], ['gone', [], false, []]);
    assert.match(gone.note, /left the server/);

    const hook = await evaluate(guild, 'wh:Town Crier', SCAN);
    assert.deepEqual([hook.state, hook.gates.length, hook.ready], ['webhook', 0, false]);
    assert.match(hook.note, /under Server Settings, Integrations/);
    // The name Discord gives a followed announcement channel: "<server> #<channel>". Kept, with that reason.
    const followed = await evaluate(guild, 'wh:News #updates', SCAN);
    assert.deepEqual([followed.state, followed.gates.length, followed.ready], ['kept', 0, false]);
    assert.match(followed.note, /followed announcement channel/);

    const self = await evaluate(guild, ME, SCAN);
    assert.deepEqual([self.state, self.gates.length], ['kept', 0]);

    const preview = await executeAll(guild, { scanId: SCAN, dryRun: true });
    const removed = preview.order.filter((a) => a.phase === 'retire').map((a) => a.label);
    assert.deepEqual(removed, ['Remove QOTD Bot'], 'only what is here and replaceable is in the preview');
    assert.equal(preview.kept.some((k) => /Second Helper/.test(k)), true, 'our own second bot is kept, and said to be');

    // Gone between the preview and the run: the run says gone, it does not "remove" it.
    const d = removalDecision(gone, { spec: { label: 'x', keys: [], allowed: new Set() }, steps: [], proofKeys: [], verifiable: true });
    assert.deepEqual([d.ok, d.why], [false, gone.note]);

    // The page asks for checks only for what could be removed, and a name with "#" in it is sent whole.
    assert.match(view, /!\['self', 'system', 'none'\]\.includes\(bot\.coverage\)/);
    assert.doesNotMatch(view, /api\(`\/bots\/\$\{(botId|auto\.dataset\.auto|ack\.dataset\.ack)\}/, 'a bot id goes into an address through inUrl()');
});

test('Discord not answering is not "already gone"', async () => {
    db({ bots: THREE_ROWS });
    const v = await evaluate(server({ members: THREE, unknownMember: true }), QOTD, SCAN);
    const present = v.gates.find((g) => g.id === 'present');
    assert.equal(present.pass, null);
    assert.match(present.detail, /could not ask Discord/);
    assert.equal(v.state, 'candidate');
    assert.equal(v.ready, false);
});

test('the role check says whose role is whose, and what to do when both bots share one', async () => {
    db({ bots: THREE_ROWS });
    const shared = (await evaluate(server({ members: THREE, ourRole: BOTS_ROLE }), QOTD, SCAN)).gates.find((g) => g.id === 'hierarchy');
    assert.equal(shared.pass, false, 'sharing a role is not being above');
    assert.match(shared.detail, /^both bots have "Bots" as their highest role/);
    assert.match(shared.detail, /give our bot a role that sits above "Bots"/);

    const below = role('300000000000000003', 'Low', 2);
    const under = (await evaluate(server({ members: THREE, ourRole: below }), QOTD, SCAN)).gates.find((g) => g.id === 'hierarchy');
    assert.match(under.detail, /this bot's highest role "Bots" is at or above our bot's highest role "Low"/);
    assert.match(under.detail, /drag "Low" above "Bots"/);

    const above = (await evaluate(server({ members: THREE }), QOTD, SCAN)).gates.find((g) => g.id === 'hierarchy');
    assert.equal(above.pass, true);
    for (const g of [shared, under, above]) assert.doesNotMatch(g.detail, /"(\w+)" [^"]*sits at or above "\1"/);
});

test('a job the plan has no step for is a question for a person: which job, where it is set up, how to confirm', async () => {
    const guild = server({ members: THREE });
    db({ bots: THREE_ROWS });
    let v = await evaluate(guild, COUNT, SCAN);
    let parity = v.gates.find((g) => g.id === 'parity');
    assert.deepEqual([parity.pass, parity.byHand, v.unverifiable], [false, true, ['counting']]);
    assert.match(parity.detail, /The plan has no step for "Counting"/);
    assert.match(parity.detail, /set it up on the "Counting" page/);
    assert.match(parity.detail, /confirm by hand on this bot's card/);
    assert.doesNotMatch(parity.detail, /nothing proves we replaced it/);
    const preview = await executeAll(guild, { scanId: SCAN, dryRun: true });
    assert.match(preview.order.find((a) => a.label === 'Remove Counting Bot').outcome, /"I set these up myself"/, 'and the preview says where');

    db({ bots: THREE_ROWS, state: { [COUNT]: { snapshot: JSON.stringify({ parity_ack: { by: OWNER, at: new Date().toISOString(), features: ['counting'] } }), retired_at: null } } });
    v = await evaluate(guild, COUNT, SCAN);
    parity = v.gates.find((g) => g.id === 'parity');
    assert.deepEqual([parity.pass, parity.byHand], [true, false]);
    assert.match(parity.detail, /"counting" confirmed by hand \(Robin\)/);
});

// A bot from the list that does many jobs, under an id made up here: it is known by its name.
const ALL = '200000000000000005';
const ALL_ROW = [scanRow(ALL, 'Dyno')];
const ALL_SEEN = [shape(11, ALL, 'Welcome to the server {user}'), shape(12, ALL, 'starboard: 5 stars in #hello')];

test('a confirmation for one job does not pass the jobs the plan can read', async () => {
    const guild = () => server({ members: [[ALL, 'Dyno']] });
    // Seen doing starboard and welcome. Starboard is not set up. Only "welcome" was confirmed.
    db({ bots: ALL_ROW, templates: ALL_SEEN, state: { [ALL]: soaked({ snapshot: ackJson(['welcome']) }) } });
    let v = await evaluate(guild(), ALL, SCAN);
    assert.deepEqual(v.inUse.slice().sort(), ['starboard', 'welcome']);
    let parity = v.gates.find((g) => g.id === 'parity');
    assert.equal(parity.pass, false, parity.detail);
    assert.doesNotMatch(parity.detail, /verified: .*Starboard/i);
    const planned = await plan(guild());
    const star = planned.steps.find((s) => s.key === 'setup_starboard');
    assert.equal(star.done ?? false, false, `the plan: ${star.note}`);
    assert.doesNotMatch(star.note ?? '', /confirmed by/);
    assert.equal(v.ready, false);
    const removals = [];
    const ran = await executeAll(server({ members: [[ALL, 'Dyno']], removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.deepEqual(removals, [], ran.order.map((a) => a.outcome).join(' | '));

    // With starboard really set up, the same confirmation is enough, and the plan reads the table for it.
    db({ bots: ALL_ROW, templates: ALL_SEEN, rows: { starboard_config: [{ channel_id: '5', n: 1, v: 1 }] }, state: { [ALL]: soaked({ snapshot: ackJson(['welcome']) }) } });
    v = await evaluate(guild(), ALL, SCAN);
    parity = v.gates.find((g) => g.id === 'parity');
    assert.equal(parity.pass, true, parity.detail);
    assert.match(parity.detail, /"welcome" confirmed by hand \(Robin\)/);

    // The rule itself: a step the check reads is never done on a person's word, and a confirmation is for the jobs it names.
    const confirmed = new Map([[ALL, { by: 'Robin', features: ['welcome'] }], [TTS, { by: 'Robin', features: [] }]]);
    assert.equal(confirmedByHand(confirmed, ALL, 'starboard', isAutoVerifiable('starboard')), null);
    assert.equal(confirmedByHand(confirmed, ALL, 'welcome', isAutoVerifiable('welcome')), 'Robin');
    assert.equal(confirmedByHand(confirmed, ALL, 'autorole', isAutoVerifiable('autorole')), null, 'not a job it names');
    assert.equal(confirmedByHand(confirmed, TTS, 'qotd', isAutoVerifiable('qotd')), null, 'one that names nothing is not proof for a machine-checked job either');
    assert.equal(confirmedByHand(confirmed, TTS, 'tts', isAutoVerifiable('tts')), 'Robin');
    assert.equal(confirmedByHand(confirmed, QOTD, 'tts', false), null);
});

test('a confirmation given before the bot left does not count for the bot that came back', async () => {
    const old = ago(3 * DAY).toISOString();
    // Each way of knowing it left: we removed it, we saw it gone, or the member that is here joined later.
    // (A function each: the check clears the clock on the row it reads, as the database would.)
    const ways = {
        'we removed it': { state: () => ({ snapshot: ackJson(['qotd', 'tts'], old), retired_at: ago(DAY), parity_ready_at: ago(2 * DAY) }) },
        'we saw it gone': { state: () => ({ snapshot: ackJson(['qotd', 'tts'], old, { left_at: ago(DAY).toISOString() }), retired_at: null, parity_ready_at: ago(2 * DAY) }) },
        'it joined after': { state: () => ({ snapshot: ackJson(['qotd', 'tts'], old), retired_at: null, parity_ready_at: ago(2 * DAY) }), joined: Date.now() - 3_600_000 },
    };
    for (const [name, w] of Object.entries(ways)) {
        const members = THREE.map(([id, n]) => [id, n, null, w.joined ?? null]);
        // The bot whose job a machine can read: the plan does not take the old confirmation for it.
        db({ bots: THREE_ROWS, templates: SEEN, state: { [QOTD]: w.state() } });
        const planned = await plan(server({ members }));
        assert.equal(planned.steps.find((s) => s.key === 'setup_qotd').done ?? false, false, `${name}: the plan`);
        const q = await evaluate(server({ members }), QOTD, SCAN);
        assert.equal(q.gates.find((g) => g.id === 'parity').pass, false, `${name}: ${q.gates.find((g) => g.id === 'parity').detail}`);

        // The bot only a person can confirm: asked again, its 24 hours start again, and the run removes nobody.
        const writes = db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: w.state() } });
        const t = await evaluate(server({ members }), TTS, SCAN);
        assert.equal(t.gates.find((g) => g.id === 'parity').pass, false, `${name}: an old confirmation is not this bot's`);
        assert.equal(t.ready, false, name);
        assert.equal(writes.some((x) => /SET parity_ready_at = NULL/.test(x)), true, `${name}: the 24 hours do not carry over`);
        assert.equal((await plan(server({ members }))).steps.find((s) => s.key === 'setup_tts').done ?? false, false, `${name}: the plan`);
        const removals = [];
        db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: w.state() } });
        await executeAll(server({ members, removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
        assert.deepEqual(removals, [], name);
    }
    // One given after it came back counts.
    db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: { snapshot: ackJson(['tts'], new Date().toISOString(), { left_at: ago(DAY).toISOString() }), retired_at: ago(2 * DAY) } } });
    assert.equal((await evaluate(server({ members: THREE }), TTS, SCAN)).gates.find((g) => g.id === 'parity').pass, true);

    // The rule itself.
    const row = { snapshot: ackJson(['tts'], old, { left_at: ago(DAY).toISOString() }), retired_at: null };
    assert.equal(ackState(row).parityAck, null);
    assert.equal(ackState({ snapshot: ackJson(['tts'], old), retired_at: null }).parityAck.by, OWNER);
    assert.equal(ackState({ snapshot: ackJson(['tts'], old), retired_at: null }, Date.now()).parityAck, null);
    assert.equal(ackState(null).parityAck, null);
});

test('a bot that is gone by Discord\'s word loses its 24 hours; a failed request wipes nothing', async () => {
    const state = { [TTS]: soaked({ snapshot: ackJson(['tts']) }) };
    // Unknown member: the clock is cleared and the time it left is kept.
    let writes = db({ bots: THREE_ROWS, templates: SEEN, state });
    const gone = await evaluate(server({ members: [[QOTD, 'QOTD Bot']] }), TTS, SCAN);
    assert.equal(gone.state, 'gone');
    const note = writes.log.find((w) => /UPDATE guild_retire_state/.test(w.q) && /parity_ready_at = NULL/.test(w.q) && /JSON_MERGE_PATCH/.test(w.q));
    assert.ok(note, 'the clock is cleared and the leaving is written down');
    assert.deepEqual(note.params.slice(1), [G, TTS]);
    const left = JSON.parse(note.params[0]).left_at;
    assert.ok(Math.abs(Date.now() - new Date(left).getTime()) < 60_000);
    assert.doesNotMatch(note.q, /INSERT/, 'a bot with nothing on record gets no row for leaving');

    // Discord not answering: nothing is written about leaving, and the bot stays a candidate.
    writes = db({ bots: THREE_ROWS, templates: SEEN, state });
    const unknown = await evaluate(server({ members: THREE, unknownMember: true }), TTS, SCAN);
    assert.equal(unknown.state, 'candidate');
    assert.equal(writes.log.some((w) => /left_at/.test(JSON.stringify(w.params)) || (/parity_ready_at = NULL/.test(w.q) && /JSON_MERGE_PATCH/.test(w.q))), false);

    // The scan's own look at who is still here reads the two the same way.
    writes = db({ bots: [scanRow(QOTD, 'QOTD Bot'), scanRow(TTS, 'TTS Bot')], state });
    await markPresence(SCAN, server({ members: [[QOTD, 'QOTD Bot']] }));
    const present = Object.fromEntries(writes.log.filter((w) => /UPDATE guild_scan_bots SET present/.test(w.q)).map((w) => [w.params[2], w.params[0]]));
    assert.deepEqual(present, { [QOTD]: 1, [TTS]: 0 });
    assert.equal(writes.log.filter((w) => /left_at/.test(String(w.params[0]))).map((w) => w.params[2]).join(), TTS, 'only the one that is gone');

    writes = db({ bots: [scanRow(QOTD, 'QOTD Bot'), scanRow(TTS, 'TTS Bot')], state });
    await markPresence(SCAN, server({ members: [[QOTD, 'QOTD Bot']], unknownMember: true }));
    const kept = writes.log.filter((w) => /UPDATE guild_scan_bots SET present/.test(w.q)).map((w) => w.params[0]);
    assert.deepEqual(kept, [1, 1], 'a failed request leaves both as present');
    assert.equal(writes.log.some((w) => /left_at/.test(String(w.params[0]))), false);
});

test('a confirmation that names no jobs covers what could be confirmed then, never a job the plan has no step for', async () => {
    // Counting has a machine check, and the plan has no step for it on this server: asked for by name.
    db({ bots: THREE_ROWS, state: { [COUNT]: soaked({ snapshot: ackJson(null) }), [TTS]: soaked({ snapshot: ackJson(null) }) } });
    const c = await evaluate(server({ members: THREE }), COUNT, SCAN);
    const parity = c.gates.find((g) => g.id === 'parity');
    assert.deepEqual([parity.pass, parity.byHand, c.ready], [false, true, false], parity.detail);
    assert.match(parity.detail, /The plan has no step for "Counting"/);
    assert.match(parity.detail, /The confirmation on record was not given for it\./);
    assert.match(parity.detail, /confirm by hand on this bot's card/);
    const removals = [];
    const ran = await executeAll(server({ members: THREE, removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.equal(removals.some(([, id]) => id === COUNT), false, ran.order.map((a) => a.outcome).join(' | '));

    // The job no machine can check is what such a confirmation was given for, and it still stands.
    const t = await evaluate(server({ members: THREE }), TTS, SCAN);
    assert.equal(t.gates.find((g) => g.id === 'parity').pass, true, t.gates.find((g) => g.id === 'parity').detail);

    // Named, it passes.
    db({ bots: THREE_ROWS, state: { [COUNT]: soaked({ snapshot: ackJson(['counting']) }) } });
    assert.equal((await evaluate(server({ members: THREE }), COUNT, SCAN)).gates.find((g) => g.id === 'parity').pass, true);
});

test('the run does what the decision lists and nothing else', async () => {
    const calls = [];
    const spec = { run: async (steps) => { calls.push(['run', steps.map((s) => s.key)]); return steps.map((s) => s.key); }, after: async () => { calls.push(['after']); } };
    const remove = async () => { calls.push(['remove']); return { ok: true, method: 'kick', verdict: {} }; };

    // The replacement is in place already: nothing is switched on again, what must be on record is, then the removal.
    assert.equal(await carryOut({ ok: true, why: 'x', enable: [] }, spec, remove), 'removed via kick');
    assert.deepEqual(calls, [['after'], ['remove']]);
    calls.length = 0;
    assert.equal(await carryOut({ ok: true, why: 'x', enable: [{ key: 'a' }] }, spec, remove), 'removed via kick → a');
    assert.deepEqual(calls, [['run', ['a']], ['after'], ['remove']]);
    calls.length = 0;
    assert.match(await carryOut({ ok: false, why: 'no', enable: [] }, spec, remove), /^SKIPPED \(nothing enabled\) — no$/);
    assert.deepEqual(calls, []);
    assert.equal(await carryOut({ ok: true, why: 'x', enable: [], byHand: true }, spec, remove), 'removed via kick (confirmed by hand)');
    assert.deepEqual(calls, [['remove']]);
    calls.length = 0;
    const failing = { run: async () => { throw new Error('boom'); }, after: spec.after };
    assert.match(await carryOut({ ok: true, why: 'x', enable: [{ key: 'a' }] }, failing, remove), /^SKIPPED — could not enable replacement: boom$/);
    assert.deepEqual(calls, [], 'a replacement that could not be switched on leaves the old bot where it is');
    const refused = async () => ({ ok: false, error: 'blocked: data' });
    assert.equal(await carryOut({ ok: true, why: 'x', enable: [] }, spec, refused), 'enabled —; removal SKIPPED — blocked: data');

    // What the enable needs is asked by the decision, so the preview and the run hear the same answer.
    const verdict = { state: 'candidate', gates: [{ id: 'parity', label: 'Feature parity verified', pass: false, detail: 'd' }] };
    const open = { key: 'kofi', label: 'Ko-fi', status: 'ready' };
    const base = { label: 'connect Ko-fi', keys: ['kofi'], allowed: new Set(['ready']) };
    const without = removalDecision(verdict, { spec: { ...base, precondition: () => 'the form has no Ko-fi token' }, steps: [open], proofKeys: ['kofi'], verifiable: true });
    assert.deepEqual([without.ok, without.enable, without.why], [false, [], 'the form has no Ko-fi token']);
    const withToken = removalDecision(verdict, { spec: { ...base, precondition: () => null }, steps: [open], proofKeys: ['kofi'], verifiable: true });
    assert.deepEqual([withToken.ok, withToken.enable.map((x) => x.key)], [true, ['kofi']]);
    // Nothing to connect: the token is not asked for.
    const done = removalDecision({ state: 'candidate', gates: [] }, { spec: { ...base, precondition: () => 'the form has no Ko-fi token' }, steps: [{ ...open, status: 'done' }], proofKeys: ['kofi'], verifiable: true });
    assert.deepEqual([done.ok, done.enable], [true, []]);
});

test('Ko-fi: connected already and no token on the form, the preview and the run say the same', async () => {
    const KOFI = '200000000000000006';
    const members = [[KOFI, 'Ko-fi Bot']];
    const rows = [scanRow(KOFI, 'Ko-fi Bot')];
    // Connected, no token: nothing to connect, so it goes.
    db({ bots: rows, rows: { kofi_config: [{ enabled: 1, n: 1, v: 1 }] }, state: { [KOFI]: soaked() } });
    let preview = await executeAll(server({ members }), { scanId: SCAN, userId: OWNER, dryRun: true });
    let removals = [];
    let ran = await executeAll(server({ members, removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
    let line = preview.order.find((a) => a.label === 'Remove Ko-fi Bot');
    let did = ran.order.find((a) => a.label === 'Remove Ko-fi Bot');
    assert.equal(removals.some(([, id]) => id === KOFI), line.willRun, `preview "${line.outcome}", run "${did.outcome}"`);
    assert.doesNotMatch(did.outcome, /could not enable/);
    assert.equal(line.willRun, true, line.outcome);

    // Not connected, no token: both refuse, with one reason, and nobody is removed.
    db({ bots: rows, state: { [KOFI]: soaked() } });
    preview = await executeAll(server({ members }), { scanId: SCAN, userId: OWNER, dryRun: true });
    removals = [];
    ran = await executeAll(server({ members, removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
    line = preview.order.find((a) => a.label === 'Remove Ko-fi Bot');
    did = ran.order.find((a) => a.label === 'Remove Ko-fi Bot');
    assert.deepEqual([line.willRun, removals], [false, []]);
    assert.equal(did.outcome, `SKIPPED (nothing enabled) — ${line.outcome.replace(/^WILL SKIP — /, '')}`);
});

// ── the routes and the command, called as the site and Discord call them ──
async function call(method, routePath, { user = OWNER, guild, params = {}, body = {} }) {
    const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods[method]);
    const out = { status: 200, json: null };
    const res = { status: (c) => { out.status = c; return res; }, json: (j) => { out.json = j; return res; } };
    const req = { params: { guildId: G, ...params }, body, user: { id: user, username: 'robin' }, botClient: { guilds: { cache: new Map([[G, guild]]) } } };
    for (const h of layer.route.stack) {
        let next = false;
        await h.handle(req, res, () => { next = true; });
        if (!next) break;
    }
    return out;
}
const STAFF = '100000000000000003';

test('skipping the 24 hours for the whole run takes the typed phrase, on the site and in the command', async () => {
    assert.equal(SOAK_PHRASE, 'SKIP SOAK');
    for (const typed of [true, 'true', 'yes', 'skip soak', '', null, undefined, 'SKIP  SOAK']) assert.equal(soakWaiverTyped(typed), false, String(typed));
    assert.equal(soakWaiverTyped(' SKIP SOAK '), true);

    const fresh = (removals) => { db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON }); return server({ members: THREE, removals }); };
    const body = { dryRun: false, confirm: 'Test Server', overrideSoak: true };

    // The site. A ticked box alone is refused, and nothing is removed.
    let removals = [];
    let r = await call('post', '/execute', { guild: fresh(removals), body });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /type exactly: SKIP SOAK/);
    r = await call('post', '/execute', { guild: fresh(removals), body: { ...body, acknowledgeSoakWaiver: 'skip soak' } });
    assert.deepEqual([r.status, removals], [400, []]);
    // Without the waiver the run goes ahead and the 24 hours hold.
    r = await call('post', '/execute', { guild: fresh(removals), body: { dryRun: false, confirm: 'Test Server' } });
    assert.deepEqual([r.status, removals], [200, []]);
    // The preview may show what a waiver would do; it removes nothing.
    r = await call('post', '/execute', { guild: fresh(removals), body: { dryRun: true, overrideSoak: true } });
    assert.deepEqual([r.status, r.json.dryRun, removals], [200, true, []]);
    assert.equal(r.json.order.find((a) => a.label === 'Remove QOTD Bot').willRun, true);
    // With the phrase: removed.
    r = await call('post', '/execute', { guild: fresh(removals), body: { ...body, acknowledgeSoakWaiver: 'SKIP SOAK' } });
    assert.deepEqual([r.status, removals], [200, [['kick', QOTD]]]);
    assert.match(r.json.order.find((a) => a.label === 'Remove QOTD Bot').outcome, /soak waived/);
    // Only the owner runs it at all.
    removals = [];
    r = await call('post', '/execute', { user: STAFF, guild: fresh(removals), body: { ...body, acknowledgeSoakWaiver: 'SKIP SOAK' } });
    assert.deepEqual([r.status, removals], [403, []]);

    // One bot: the same phrase.
    r = await call('post', '/bots/:botId/retire', { guild: fresh(removals), params: { botId: QOTD }, body: { confirm: 'Test Server', overrideSoak: true } });
    assert.deepEqual([r.status, removals], [400, []]);
    r = await call('post', '/bots/:botId/retire', { guild: fresh(removals), params: { botId: QOTD }, body: { confirm: 'Test Server', overrideSoak: true, acknowledgeSoakWaiver: 'SKIP SOAK' } });
    assert.deepEqual([r.status, r.json.ok, removals], [200, true, [['kick', QOTD]]]);

    // The command: an option that is text, and must be the phrase.
    const option = command.data.toJSON().options.find((o) => o.name === 'execute').options.find((o) => o.name === 'waive-soak');
    assert.equal(option.type, 3, 'a text option: a switch could be left on');
    const run = async (options, removed) => {
        const replies = [];
        const guild = fresh(removed);
        await command.execute({
            guild, user: { id: OWNER, username: 'robin' },
            options: { getSubcommand: () => 'execute', getString: (k) => options[k] ?? null, getBoolean: () => null, getChannel: () => null },
            deferReply: async () => {}, editReply: async (m) => { replies.push(m); },
        });
        return replies.at(-1);
    };
    removals = [];
    let reply = await run({ confirm: 'Test Server', 'waive-soak': 'true' }, removals);
    assert.match(String(reply), /must be exactly: SKIP SOAK\. Nothing was changed/);
    assert.deepEqual(removals, []);
    reply = await run({ confirm: 'Test Server' }, removals);
    assert.deepEqual(removals, [], 'no waiver, and the 24 hours hold');
    assert.equal(reply.embeds[0].toJSON().footer.text, 'soak enforced');
    reply = await run({ confirm: 'Test Server', 'waive-soak': 'SKIP SOAK' }, removals);
    assert.deepEqual(removals, [['kick', QOTD]]);
    assert.equal(reply.embeds[0].toJSON().footer.text, 'soak waived');
});

test('the confirmation by hand: the owner only, only when something waits for it, and what it writes down', async () => {
    const guild = () => server({ members: THREE });
    let writes = db({ bots: THREE_ROWS, templates: SEEN });
    let r = await call('post', '/bots/:botId/parity-ack', { user: STAFF, guild: guild(), params: { botId: TTS } });
    assert.equal(r.status, 403);
    assert.equal(writes.length, 0);

    // A bot whose one job the plan reads: nothing to confirm by hand.
    writes = db({ bots: THREE_ROWS, templates: SEEN });
    r = await call('post', '/bots/:botId/parity-ack', { guild: guild(), params: { botId: QOTD } });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /Nothing about this bot is waiting for a confirmation by hand/);
    assert.equal(writes.log.some((w) => /parity_ack/.test(String(w.params[2]))), false);
    // A bot that has left, and our own bots: nothing to confirm either.
    for (const id of ['200000000000000008', OURS, ME]) {
        writes = db({ bots: THREE_ROWS, templates: SEEN });
        r = await call('post', '/bots/:botId/parity-ack', { guild: server({ members: [...THREE, [OURS, 'Second Helper']] }), params: { botId: id } });
        assert.equal(r.status, 409, id);
        assert.equal(writes.log.some((w) => /parity_ack/.test(String(w.params[2]))), false, id);
    }

    // The job only a person can confirm: written down with who, when and for which job. The page does not send the list.
    writes = db({ bots: THREE_ROWS, templates: SEEN });
    r = await call('post', '/bots/:botId/parity-ack', { guild: guild(), params: { botId: TTS }, body: { features: ['qotd', 'counting'] } });
    assert.deepEqual([r.status, r.json], [200, { success: true }]);
    const kept = writes.log.find((w) => /INSERT INTO guild_retire_state/.test(w.q) && /parity_ack/.test(String(w.params[2])));
    assert.deepEqual(kept.params.slice(0, 2), [G, TTS]);
    const ack = JSON.parse(kept.params[2]).parity_ack;
    assert.deepEqual([ack.by, ack.features], [OWNER, ['tts']]);
    assert.ok(Math.abs(Date.now() - new Date(ack.at).getTime()) < 60_000);
    // And that record is what the check then reads.
    db({ bots: THREE_ROWS, templates: SEEN, state: { [TTS]: { snapshot: kept.params[2], retired_at: null } } });
    assert.equal((await evaluate(guild(), TTS, SCAN)).gates.find((g) => g.id === 'parity').pass, true);
});

test('removing one bot refuses our own bots, the bot doing the takeover, Discord\'s notices and a webhook name', async () => {
    const rowsOf = [...THREE_ROWS, scanRow(OURS, 'Second Helper'), scanRow(ME, 'Helper Bot'), scanRow('wh:Town Crier', 'Town Crier', { kind: 'webhook' }),
        scanRow('wh:News #updates', 'News #updates', { kind: 'webhook' })];
    // Everything else would let them go: past the 24 hours, and the waiver typed.
    const state = Object.fromEntries([OURS, ME, 'wh:Town Crier', 'wh:News #updates'].map((id) => [id, soaked({ snapshot: ackJson(['tts', 'qotd']) })]));
    const why = { [OURS]: /one of our own bots/, [ME]: /the bot doing the takeover/, 'wh:Town Crier': /webhook/, 'wh:News #updates': /followed announcement channel/ };
    for (const [id, reason] of Object.entries(why)) {
        const removals = [];
        const guild = () => server({ members: [...THREE, [OURS, 'Second Helper'], [ME, 'Helper Bot']], removals });
        db({ bots: rowsOf, templates: SEEN, state });
        const direct = await retire(guild(), id, { scanId: SCAN, userId: OWNER, overrideSoak: true });
        assert.deepEqual([direct.ok, removals], [false, []], id);
        assert.match(direct.error, reason, id);
        const r = await call('post', '/bots/:botId/retire', { guild: guild(), params: { botId: id }, body: { confirm: 'Test Server', overrideSoak: true, acknowledgeSoakWaiver: 'SKIP SOAK' } });
        assert.deepEqual([r.status, r.json.ok, removals], [409, false, []], id);
        assert.match(r.json.error, reason, id);
    }
    // The name does not decide it: a bot of ours under another name is still ours.
    const removals = [];
    db({ bots: [scanRow(OURS, 'QOTD Bot')], templates: [shape(1, OURS, 'Question of the day: which season do you like best')], rows: QOTD_ON, state: { [OURS]: soaked() } });
    const renamed = await retire(server({ members: [[OURS, 'QOTD Bot']], removals }), OURS, { scanId: SCAN, userId: OWNER, overrideSoak: true });
    assert.deepEqual([renamed.ok, renamed.error, removals], [false, 'one of our own bots', []]);
    // The other guards of that route: the server name, the owner, and a scan that ended.
    db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON, state: { [QOTD]: soaked() } });
    let r = await call('post', '/bots/:botId/retire', { guild: server({ members: THREE, removals }), params: { botId: QOTD }, body: { confirm: 'Another Server' } });
    assert.deepEqual([r.status, removals], [400, []]);
    r = await call('post', '/bots/:botId/retire', { user: STAFF, guild: server({ members: THREE, removals }), params: { botId: QOTD }, body: { confirm: 'Test Server' } });
    assert.deepEqual([r.status, removals], [403, []]);
    db({ bots: THREE_ROWS, templates: SEEN, rows: QOTD_ON, state: { [QOTD]: soaked() }, scan: { id: SCAN, status: 'running', depth: 'deep' } });
    r = await call('post', '/bots/:botId/retire', { guild: server({ members: THREE, removals }), params: { botId: QOTD }, body: { confirm: 'Test Server' } });
    assert.deepEqual([r.status, removals], [409, []]);
});

test('the listing bot goes only when the form says so, and only when Discord can be asked', async () => {
    // Known by its entry in the list, so no id is written here.
    const [LISTING, meta] = Object.entries(KNOWN_BOTS).find(([, m]) => /^disboard$/i.test(m.name));
    const members = [[LISTING, meta.name]];
    const rows = [scanRow(LISTING, meta.name)];
    const drop = [{ item_key: 'disboard', value: 'remove', note: null }];
    const label = `Remove ${meta.name}`;

    // Not asked for on the form: it is not in the run at all.
    db({ bots: rows });
    let removals = [];
    let ran = await executeAll(server({ members, removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.deepEqual([ran.order.some((a) => a.label === label), removals], [false, []]);
    assert.equal(selectRemovals([{ id: LISTING, feature: null }], { ours: new Set(), decisions: { value: () => null } }).length, 0);
    assert.equal(selectRemovals([{ id: LISTING, feature: null }], { ours: new Set(), decisions: { value: (k) => (k === 'disboard' ? 'remove' : null) } }).length, 1);
    assert.equal(selectRemovals([{ id: LISTING, feature: null }], { ours: new Set([LISTING]), decisions: { value: () => 'remove' } }).length, 0);

    // Asked for: the preview says so and the run does it, with no 24 hours to wait (there is nothing to replace).
    db({ bots: rows, answers: drop });
    const preview = await executeAll(server({ members }), { scanId: SCAN, userId: OWNER, dryRun: true });
    assert.match(preview.order.find((a) => a.label === label).outcome, /^WILL RUN — the form says to drop the listing/);
    ran = await executeAll(server({ members, removals }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.deepEqual(removals, [['kick', LISTING]]);
    assert.equal(ran.order.find((a) => a.label === label).outcome, 'removed via kick');

    // Its integration refuses ("Missing Access"): it is removed as a member.
    removals = [];
    db({ bots: rows, answers: drop });
    ran = await executeAll(server({ members, removals, integrations: [{ id: LISTING, fail: true }] }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.deepEqual(removals, [['kick', LISTING]]);
    removals = [];
    db({ bots: rows, answers: drop });
    ran = await executeAll(server({ members, removals, integrations: [{ id: LISTING }] }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.deepEqual([removals, ran.order.find((a) => a.label === label).outcome], [[['integration', LISTING]], 'removed via integration']);

    // Discord cannot be asked: the preview and the run both hold back, with the reason.
    removals = [];
    db({ bots: rows, answers: drop });
    const blind = await executeAll(server({ members, unknownMember: true }), { scanId: SCAN, userId: OWNER, dryRun: true });
    assert.match(blind.order.find((a) => a.label === label).outcome, /^WILL SKIP — could not ask Discord/);
    ran = await executeAll(server({ members, removals, unknownMember: true }), { scanId: SCAN, userId: OWNER, dryRun: false });
    assert.deepEqual(removals, []);
    assert.match(ran.order.find((a) => a.label === label).outcome, /^SKIPPED — could not ask Discord/);
    // Excluded by the person who read the preview: left alone.
    db({ bots: rows, answers: drop });
    ran = await executeAll(server({ members, removals }), { scanId: SCAN, userId: OWNER, dryRun: false, exclude: [LISTING] });
    assert.deepEqual(removals, []);
});

// The form page itself, run in a made-up browser. linkedom comes with another package: without it this is skipped.
// The page is not in the public copy either (.publishignore keeps dashboard/private out): skipped there too.
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below */ }
const formPage = path.join(root, 'dashboard', 'private', 'takeover.html');
(parseHTML && fs.existsSync(formPage) ? test : test.skip)('the form says so when a finished scan left nothing to decide', async () => {
    const html = fs.readFileSync(formPage, 'utf8');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const open = async (answer) => {
        const { window, document } = parseHTML(html.replace(/<script>[\s\S]*?<\/script>/, ''));
        const sandbox = {
            window: Object.assign(window, { location: { pathname: '/owner/abc' }, matchMedia: () => ({ matches: false }) }), document,
            localStorage: { getItem: () => null, setItem: () => {} }, setTimeout, clearTimeout,
            fetch: async () => ({ ok: true, status: 200, json: async () => answer }),
        };
        vm.runInNewContext(script, sandbox);
        await new Promise((r) => setTimeout(r, 20));
        return document;
    };
    const catalogue = [{ key: 'feat_x', title: 'Something more', blurb: 'What it does', group: 'More' }];
    const none = await open({ scanned: true, questions: [], catalogue, answers: {} });
    const said = none.getElementById('form').textContent.trim();
    assert.equal(said, 'The scan of this server found nothing that needs a decision. The list below is what this bot can do besides.');
    assert.doesNotMatch(said, /!|Loading/);
    assert.doesNotMatch(none.getElementById('menu').textContent, /Loading/, 'the list below it is drawn');

    const never = await open({ scanned: false, questions: [], catalogue: [], answers: {} });
    assert.match(never.getElementById('form').textContent, /Nothing to ask yet\./);
    const some = await open({ scanned: true, questions: [{ key: 'q1', q: 'Keep the listing', why: 'It is your call', options: [{ value: 'a', label: 'Yes' }] }], catalogue, answers: {} });
    assert.doesNotMatch(some.getElementById('form').textContent, /found nothing that needs a decision/);
    assert.match(some.getElementById('form').textContent, /Keep the listing/);
});

test('the run switches on only what "Apply selected" would, and the preview knows which', () => {
    const step = (key, status, extra = {}) => ({ key, label: key, status, ...extra });
    const ok = enableOutlook(['a', 'b'], ['a', 'b'], [step('a', 'ready'), step('b', 'done')]);
    assert.deepEqual([ok.ok, ok.run.map((s) => s.key)], [true, ['a']], 'a done step is not run again');

    for (const status of ['blocked', 'needs-input', 'declined', 'deliberate', 'no-op']) {
        const r = enableOutlook(['a'], ['a'], [step('a', status, { blocked: 'no channel' })]);
        assert.deepEqual([r.ok, r.run], [false, []], status);
        assert.match(r.why, /a is not set up/);
        assert.match(r.why, /"Preview plan" under "Apply feature parity"/);
    }
    assert.equal(enableOutlook(['a'], ['a'], [step('a', 'sequenced')]).ok, true, 'a step that waits only for the old bot is run here');
    assert.equal(enableOutlook(['a'], ['a'], []).ok, false, 'no step is no proof');
    assert.equal(enableOutlook(['a'], ['a', 'c'], [step('a', 'ready'), step('c', 'ready')]).ok, false, 'a step the run cannot run stays open');
});

test('asking twice gives the same answer, and a new scan is believed', async () => {
    const guild = server({ members: THREE });
    db({ bots: THREE_ROWS });
    const shape = (p) => p.steps.map((s) => [s.key, s.status, s.note ?? null, s.needsInput ?? null]);
    assert.deepEqual(shape(await plan(guild)), shape(await plan(guild)));
    const a = await getQuestionnaire(G);
    const b = await getQuestionnaire(G);
    assert.deepEqual(b.decisions.map((d) => d.key), a.decisions.map((d) => d.key));

    // A scan that has not ended has not looked everywhere: "never did that here" is not said from it.
    db({ bots: THREE_ROWS, scan: { id: SCAN, status: 'running', depth: 'deep' } });
    const running = await plan(guild);
    assert.equal(running.steps.some((s) => s.key === 'unused_features'), false);
});

test('a role panel that cannot be read is said to be there', async () => {
    const guild = server({});
    const author = { id: '200000000000000009', username: 'Carl-bot', bot: true };
    const menu = { author, channelId: '5', embeds: [{ description: 'Pick your colour' }], content: '', components: [{ type: 1, components: [{ type: 3, custom_id: 'x' }] }] };
    const untitled = { author, channelId: '5', embeds: [{ description: 'Pick a colour\n\ud83d\udd34 Red' }], content: '', components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: 'role_300000000000000001', label: 'Red' }] }] };

    const onlyMenu = await derivePanels([menu], guild, new Map());
    assert.equal(onlyMenu.panels.value.length, 0);
    assert.match(onlyMenu.panels.evidence, /1 dropdown panel\(s\) were found and cannot be read/);
    assert.match(onlyMenu.panels.evidence, /on the "Reaction roles" page/);

    const found = await derivePanels([untitled], guild, new Map());
    assert.equal(found.panels.value.length, 1, 'a panel without a title is still a panel');
    assert.equal(found.panels.value[0].name, 'Pick a colour');
    assert.doesNotMatch(panelsField([], 0, 0).evidence, /dropdown/);
});

test('"nothing found" says how much was read', async () => {
    assert.equal(coverageNote({ channelsCapped: 0, channelsFailed: 0, channelsSkipped: 0 }), '');
    const note = coverageNote({ channelsCapped: 2, channelsFailed: 1, channelsSkipped: 3 });
    assert.match(note, /2 channel\(s\) hold more than the newest 2,000 messages/);
    assert.match(note, /1 channel\(s\) could not be read/);

    const page = (n, from) => { const m = new Map(Array.from({ length: n }, (_, i) => [String(from - i), { id: String(from - i) }])); m.last = () => ({ id: String(from - n + 1) }); return m; };
    let left = HISTORY_CAP + 500;
    const long = await history({ messages: { fetch: async () => { const n = Math.min(100, left); left -= n; return page(n, left + n); } } });
    assert.deepEqual([long.messages.length, long.capped, long.failed], [HISTORY_CAP, true, false]);
    const broken = await history({ messages: { fetch: async () => { throw new Error('Missing Access'); } } });
    assert.deepEqual([broken.messages.length, broken.failed], [0, true]);
});

test('a generic step names the page it is set up on', () => {
    for (const [key, spec] of Object.entries(FEATURES)) {
        if (!spec.replacement) continue;
        const where = setUpWhere(spec);
        assert.doesNotMatch(where, /on the dashboard|undefined/, key);
        if (spec.page) assert.match(where, /^set it up on the "[^"]+" page/, key);
    }
});

(parseHTML ? test : test.skip)('the page asks for the phrase beside the box, and sends it with the run', async () => {
    const script = view.slice(view.lastIndexOf('<script>') + 8, view.lastIndexOf('</script>'));
    const html = view.slice(view.indexOf('</style>') + 8, view.lastIndexOf('<script>')).replace(/<%[\s\S]*?%>/g, 'x');
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    // linkedom has no live `checked`: the attribute is the start value, as in a browser.
    Object.defineProperty(Object.getPrototypeOf(document.createElement('input')), 'checked', {
        configurable: true, get() { return this._checked ?? this.hasAttribute('checked'); }, set(v) { this._checked = !!v; },
    });
    const sent = [];
    const result = (dryRun) => ({ success: true, dryRun, order: [{ phase: 'retire', label: 'Remove QOTD Bot', outcome: dryRun ? 'WILL RUN — x' : 'removed via kick', willRun: true }], kept: [], followUps: [], willRunCount: 1, removableCount: 1 });
    const fetch = async (url, opt = {}) => {
        const p = url.split('/takeover')[1];
        if (p === '/execute') { const body = JSON.parse(opt.body); sent.push(body); return { ok: true, json: async () => result(body.dryRun) }; }
        if (p === '/') return { ok: true, json: async () => ({ isOwner: true, scanning: false, scan: { status: 'complete', pct: 100, channels_done: 1, channels_total: 1, messages_scanned: 3 }, bots: [] }) };
        return { ok: false, status: 500, json: async () => ({ error: 'not in this test' }) };
    };
    vm.runInNewContext(script, { window, document, fetch, console, navigator: {}, CFDialog: { ask: async () => true }, setInterval: () => 1, clearInterval: () => {}, setTimeout });
    const settle = () => new Promise((r) => setTimeout(r, 20));
    await settle();
    const $ = (id) => document.getElementById(id);
    const fire = async (id, type) => { $(id).dispatchEvent(new window.Event(type, { bubbles: true })); await settle(); };

    const field = $('cfk-to-exec-waive-ack');
    assert.ok(field, 'the field is on the page');
    assert.equal(field.parentNode, $('toExecConfirm').parentNode, 'beside the server name');
    assert.equal(field.hidden, true, 'not asked for while the box is empty');

    $('toSoak').checked = true;
    await fire('toSoak', 'change');
    assert.equal(field.hidden, false, 'asked for once the box is ticked');
    assert.deepEqual(sent.at(-1), { dryRun: true, overrideSoak: true }, 'the preview shows what the waiver would do');

    $('toExecConfirm').value = 'Test Server';
    field.value = 'SKIP SOAK';
    await fire('toExecRun', 'click');
    assert.deepEqual(sent.at(-1), { dryRun: false, confirm: 'Test Server', overrideSoak: true, acknowledgeSoakWaiver: 'SKIP SOAK' });

    $('toSoak').checked = false;
    await fire('toSoak', 'change');
    assert.equal(field.hidden, true);
});
