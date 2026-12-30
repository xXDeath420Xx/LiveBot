import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import pool from '../utils/db.js';
import esc from '../core/auto-escalation.js';
import { _guard } from '../core/auto-escalation.js';
import {
    decideWave, waveFrom, isNewcomer, sameContent, PostTracker, decide, autoEscFrom, WAVE_DEFAULTS, WAVE_LIMITS, waveReasons,
} from '../core/auto-escalation-logic.js';
import { decideAction, configFrom, categoryAction, cleanActions, ACTIONS, ACTION_LABEL, BAN_MIN_CONFIDENCE, BAN_MIN_SCORE } from '../core/ai-moderation-logic.js';
import { fingerprint, imageKey, fromImageKey, sameImage, anySameImage, hamming, DHASH_MATCH, COLOUR_MATCH, IMAGE_KEY_RE } from '../core/image-fingerprint.js';
import { cleanSettingsPatch, settingsFrom } from '../core/message-threat-logic.js';
import { supersedeCards } from '../core/message-threats.js';
import GlobalBanManager from '../core/global-ban-manager.js';
import M492, { COLUMNS as WAVE_COLUMNS } from '../migrations/492_moderation_enhancements.js';

/*
 * Moderation enhancements (migration 492), DB-free: the database pool and Discord are replaced.
 *   1. "Ban when certain, otherwise alert"
 *   2. picture matching (dHash + colour, Hamming <= 10)
 *   3. cards from before a restart are rewritten (references on the detection rows)
 *   4. Undo takes back the global ban network signal
 *   5. sharing confirmed scam fingerprints on by default, explicit choices kept
 *   6. raid waves (several new members, the same flagged or link-bearing content)
 */

const G = '1000000000000200010';
const BOT = '1565114540771770418';
const CH = ['1260454518928179323', '1261513681133371402', '1261513245890445403', '1260439638493888604'];
const T0 = Date.parse('2026-11-22T05:04:40Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

// ── 1. Ban when certain, otherwise alert ─────────────────────────────────────

const cls = (confidence, category = 'scam') => ({ flagged: true, labels: [{ category, confidence }], top: category, confidence, reason: 'r' });
const cfgWith = (actions) => configFrom({ enabled: 1, ai_mod_actions: JSON.stringify(actions), ai_mod_min_confidence: 0.7 });

test('ban when certain: bans exactly when the existing ban gate is met (confidence >= 0.9 and score >= 8)', () => {
    const config = cfgWith({ scam: 'ban_or_alert' });
    assert.equal(BAN_MIN_CONFIDENCE, 0.9);
    assert.equal(BAN_MIN_SCORE, 8);
    assert.equal(decideAction({ classification: cls(0.95), score: 8, signals: [], config }).action, 'ban');
    assert.equal(decideAction({ classification: cls(0.90), score: 8, signals: [], config }).action, 'ban', 'on the bar');
    assert.equal(decideAction({ classification: cls(0.99), score: 0, signals: [], config, known: true, knownCategory: 'scam' }).action, 'ban', 'a confirmed signature');
});

test('ban when certain: below the gate it is a card with the message left up, never a timeout or a delete', () => {
    const config = cfgWith({ scam: 'ban_or_alert' });
    const ban = cfgWith({ scam: 'ban' });
    for (const [conf, score] of [[0.85, 5], [0.95, 7], [0.89, 12], [0.95, 2], [0.75, 9]]) {
        const d = decideAction({ classification: cls(conf), score, signals: [], config });
        assert.equal(d.action, 'log', `${conf}/${score}`);
        assert.equal(d.catch, true);
        assert.equal(d.belowBanGate, true);
        assert.match(d.why, /below the ban bar/);
        assert.notEqual(decideAction({ classification: cls(conf), score, signals: [], config: ban }).action, 'log', 'plain Ban still falls to timeout / delete');
    }
    // the small model alone: a card either way
    assert.equal(decideAction({ classification: { ...cls(0.97), weak: true }, score: 9, signals: [], config }).action, 'log');
});

test('ban when certain: offered only where Ban is allowed, labelled in plain words', () => {
    assert.ok(ACTIONS.indexOf('ban_or_alert') > ACTIONS.indexOf('timeout') && ACTIONS.indexOf('ban_or_alert') < ACTIONS.indexOf('ban'));
    assert.equal(ACTION_LABEL.ban_or_alert, 'Ban when certain, otherwise alert');
    assert.equal(cleanActions({ scam: 'ban_or_alert' }).ok, true);
    assert.equal(cleanActions({ harassment: 'ban_or_alert' }).ok, false, 'harassment can be a timeout at most');
    assert.equal(categoryAction({ harassment: 'ban_or_alert' }, 'harassment'), 'timeout', 'a stored value above the maximum is clamped');
});

test('ban when certain: the multi-channel trigger still acts on a card-level verdict', async () => {
    const w = world();
    const text = 'Win big today with our verified casino bonus, deposit now and claim your reward at the link in my bio';
    const m1 = w.message({ id: '9001', channel: CH[0], at: T0, text });
    const m2 = w.message({ id: '9002', channel: CH[1], at: T0 + 10_000, text });
    await esc.onMessage(m1);
    const below = decideAction({ classification: cls(0.85), score: 5, signals: [], config: cfgWith({ scam: 'ban_or_alert' }) });
    assert.equal(below.action, 'log');
    const flag = { detector: 'ai_moderation', strength: 'flag', category: 'scam', confidence: 0.85 };
    assert.equal((await esc.onFlag(m1, flag)).acted, false, 'one channel: the card');
    w.setClock(T0 + 10_000);
    await esc.onMessage(m2);
    assert.equal(w.calls.enforce.length, 1, 'the copy in a second channel acts automatically');
    assert.equal(w.calls.enforce[0].action, 'ban');
});

// ── 2. pictures ──────────────────────────────────────────────────────────────

/** A detailed synthetic picture: blocks of seeded random greys and colours (no files needed). */
async function picture(seed, size = 256) {
    let x = seed >>> 0;
    const rnd = () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32; };
    const buf = Buffer.alloc(size * size * 3);
    const cell = 16;
    for (let by = 0; by < size; by += cell) {
        for (let bx = 0; bx < size; bx += cell) {
            const r = Math.floor(rnd() * 255), g = Math.floor(rnd() * 255), b = Math.floor(rnd() * 255);
            for (let y = by; y < by + cell; y++) for (let xx = bx; xx < bx + cell; xx++) {
                const i = (y * size + xx) * 3;
                buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
            }
        }
    }
    return sharp(buf, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
}

test('pictures: the same picture re-encoded, resized or renamed matches; another picture does not (Hamming <= 10, colour <= 14)', async () => {
    const src = await picture(7);
    const meta = await sharp(src).metadata();
    const base = await fingerprint(src);
    assert.ok(base.usable, 'informative');
    const variants = {
        webp: await sharp(src).webp().toBuffer(),
        'jpeg q60': await sharp(src).jpeg({ quality: 60 }).toBuffer(),
        'resize 50%': await sharp(src).resize({ width: Math.round(meta.width * 0.5) }).toBuffer(),
        'resize 37% + webp': await sharp(src).resize({ width: Math.round(meta.width * 0.37) }).webp({ quality: 70 }).toBuffer(),
        'upscale 150%': await sharp(src).resize({ width: Math.round(meta.width * 1.5) }).png().toBuffer(),
    };
    for (const [name, buf] of Object.entries(variants)) {
        const fp = await fingerprint(buf);
        const m = sameImage(base, fp);
        assert.ok(m, `${name} matches`);
        assert.ok(m.distance <= DHASH_MATCH && m.colour <= COLOUR_MATCH, `${name}: ${m.distance} bits, colour ${m.colour}`);
    }
    for (const seed of [8, 99, 1234, 55555]) {
        const other = await fingerprint(await picture(seed));
        assert.equal(sameImage(base, other), null, `an unrelated picture (seed ${seed}, ${hamming(base.dhash, other.dhash)} bits apart) is not the same`);
    }
});

test('pictures: keys round-trip, a flat picture is never fingerprinted (it would match everything)', async () => {
    const fp = await fingerprint(await picture(21));
    const key = imageKey(fp);
    assert.match(key, IMAGE_KEY_RE);
    assert.equal(key.length, 112);
    const back = fromImageKey(key);
    assert.equal(back.dhash, fp.dhash);
    assert.ok(sameImage(key, fp), 'a key and a fingerprint compare');
    const flat = await fingerprint(await sharp({ create: { width: 200, height: 200, channels: 3, background: { r: 240, g: 240, b: 240 } } }).png().toBuffer());
    assert.equal(flat.usable, false);
    assert.equal(imageKey(flat), null);
    assert.equal(sameImage(flat, flat), null, 'flat never matches, not even itself');
    assert.equal(fromImageKey('zz'), null);
    assert.equal(anySameImage([fp], [flat]), null);
});

test('pictures: the near-same check matches the same picture under another file name and size', async () => {
    const a = await fingerprint(await picture(3));
    const b = await fingerprint(await sharp(await picture(3)).resize({ width: 140 }).webp().toBuffer());
    const p1 = PostTracker.postOf({ messageId: '1', channelId: CH[0], content: '', attKey: 'win.png:51234:256x256', at: T0, imgs: [a] });
    const p2 = PostTracker.postOf({ messageId: '2', channelId: CH[1], content: '', attKey: 'image0.webp:8123:140x140', at: T0 + 5000, imgs: [b] });
    assert.ok(sameContent(p1, p2), 'different name and size, same picture');
    const c = await fingerprint(await picture(4));
    const p3 = PostTracker.postOf({ messageId: '3', channelId: CH[2], content: '', attKey: 'other.png:1:1x1', at: T0, imgs: [c] });
    assert.equal(sameContent(p1, p3), false);
    // and the multi-channel trigger follows it
    p1.flags.push({ detector: 'ai_moderation', strength: 'flag', detectionId: 40 });
    const plan = decide([p1, p2], p2, autoEscFrom({ esc_multichannel_enabled: 1 }), T0 + 6000);
    assert.equal(plan?.trigger, 'multichannel');
    assert.deepEqual(plan.detections, [40]);
});

test('pictures, live: a flagged picture re-uploaded under another name in another channel is acted on; a confirmed scam picture acts at first sight', async () => {
    const a = { ...(await fingerprint(await picture(11))) }; a.key = imageKey(a);
    const b = { ...(await fingerprint(await sharp(await picture(11)).resize({ width: 180 }).webp().toBuffer())) }; b.key = imageKey(b);
    const byName = { 'casino.png': [a], 'IMG_2231.webp': [b] };
    const fpCalls = [];
    const w = world({ imageFingerprints: async (m) => { fpCalls.push(m.id); return byName[[...m.attachments.values()][0].name] || []; } });
    const m1 = w.message({ id: '9101', channel: CH[0], at: T0, text: '', files: [{ name: 'casino.png', size: 51234 }] });
    const m2 = w.message({ id: '9102', channel: CH[1], at: T0 + 20_000, text: '', files: [{ name: 'IMG_2231.webp', size: 8123 }] });
    assert.equal(await esc.onMessage(m1), false);
    assert.deepEqual(fpCalls, [], 'an ordinary picture is not fingerprinted');
    assert.equal((await esc.onFlag(m1, { detector: 'scam_text', strength: 'flag', category: 'scam', detectionId: 77 })).acted, false);
    assert.deepEqual(fpCalls, ['9101'], 'the flagged message is');
    w.setClock(T0 + 20_000);
    assert.equal(await esc.onMessage(m2), true, 'the copy is removed');
    assert.deepEqual(fpCalls, ['9101', '9102'], 'a possible copy of a flagged picture is compared');
    assert.equal(w.calls.enforce.length, 1);
    assert.deepEqual(w.calls.enforce[0].imageHashes, [b.key], 'only fingerprint keys go on the detection');
    assert.deepEqual(w.channels.get(CH[0]).deleted, ['9101']);

    // known: a scam picture staff confirmed, re-uploaded smaller
    const w2 = world({
        imageFingerprints: async () => [b], hasImageSigs: async () => true,
        knownImage: async (g, fps) => (fps.some(f => sameImage(f, a.key)) ? { id: 5, category: 'scam', scope: G, distance: sameImage(fps[0], a.key).distance } : null),
    });
    const m3 = w2.message({ id: '9103', channel: CH[2], at: T0, text: '', files: [{ name: 'promo.webp', size: 9000 }] });
    assert.equal(await esc.onMessage(m3), true);
    assert.equal(w2.calls.enforce[0].evidence.auto_escalation.trigger, 'signature');
    assert.match(w2.calls.enforce[0].reasons[0], /scam picture staff confirmed \(image signature #5/);
});

// ── 3. cards from before a restart ───────────────────────────────────────────

function fakePool(handler) {
    const calls = [];
    const fn = async (sql, args = []) => { calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), args }); return handler(String(sql), args); };
    mock.method(pool, 'execute', fn);
    mock.method(pool, 'query', fn);
    return calls;
}

function cardGuild() {
    const edits = [];
    const msgs = new Map();
    const mk = (id, title) => msgs.set(id, { id, embeds: [{ title, color: 1, fields: [] }], edit: async (p) => { edits.push({ id, ...p }); } });
    mk('m30', '🚩 AI moderation: Review alert (message left up)');
    mk('m31', '🚩 AI moderation: Review alert (message left up)');
    const ch = { id: '1565161260654264370', messages: { fetch: async (id) => msgs.get(id) ?? null } };
    return { guild: { id: G, channels: { cache: new Map([[ch.id, ch]]), fetch: async () => ch } }, edits };
}

test('cards: an automatic action rewrites the member\'s cards from before a restart, found through the review queue and the detection rows', async (t) => {
    t.after(() => mock.restoreAll());
    const { guild, edits } = cardGuild();
    const calls = fakePool((sql, args) => {
        if (/FROM name_filter_reviews/.test(sql)) return [[{ filter_id: 31 }]];
        if (/SELECT id FROM phishing_detections/.test(sql)) return [[{ id: 30 }, { id: 31 }, { id: 101 }]];
        if (/JSON_EXTRACT\(evidence, '\$\.card\.channel'\)/.test(sql)) return [[{ ch: '1565161260654264370', msg: args[0] === 30 ? 'm30' : args[0] === 31 ? 'm31' : 'gone' }]];
        return [{ affectedRows: 1 }];
    });
    const rewritten = await supersedeCards(guild, [], { text: 'Ban automatically: banned, see detection #101.', userId: '1569720297215492266', outcome: 'banned', byId: BOT, detectionId: 101 });
    assert.deepEqual(rewritten.sort(), [30, 31]);
    assert.equal(edits.length, 2);
    for (const e of edits) {
        assert.match(e.embeds[0].data.title, /^🛡️ AI moderation: acted on automatically$/);
        assert.deepEqual(e.components, [], 'Ban / Dismiss removed');
        assert.equal(e.embeds[0].data.fields.at(-1).name, 'Then');
    }
    assert.ok(calls.some(c => /superseded_at/.test(c.sql) && c.args.includes(30)), 'marked so it is not rewritten twice');
    assert.ok(calls.some(c => /UPDATE name_filter_reviews SET status = \?/.test(c.sql) && c.args[0] === 'banned'), 'queue row closed');
    assert.ok(!edits.some(e => e.id === 'gone'));
});

test('cards: a review alert alone (no action) never rewrites anything from the database', async (t) => {
    t.after(() => mock.restoreAll());
    const { guild, edits } = cardGuild();
    const calls = fakePool(() => [[]]);
    await supersedeCards(guild, [], { text: 'x', userId: '1', outcome: 'flagged' });
    assert.equal(edits.length, 0);
    assert.ok(!calls.some(c => /name_filter_reviews/.test(c.sql)));
});

// ── 4. Undo and the global ban network ───────────────────────────────────────

function manager() {
    const m = new GlobalBanManager(null);
    return m;
}

test('network: withdrawing the signal of a reversed ban switches off the automatic entry it was needed for', async (t) => {
    t.after(() => mock.restoreAll());
    const mgr = manager();
    mgr.banCache.set('555', { severity: 'medium', category: 'scam', entryId: 9, source: 'auto_aggregate', confidence: 60 });
    const calls = fakePool((sql) => {
        if (/^\s*DELETE FROM global_ban_auto_aggregate/.test(sql)) return [{ affectedRows: 1 }];
        if (/SELECT guild_id, action_type/.test(sql)) return [[{ guild_id: '2', action_type: 'ban', source_kind: 'moderator', guild_owner_id: 'o2' }]];
        return [{ affectedRows: 1 }];
    });
    const out = await mgr.withdrawBanSignal({ id: G }, '555', { since: new Date(T0), by: '42', why: 'undo of automatic ban #101' });
    assert.equal(out.entry, 'withdrawn');
    assert.equal(out.removed, 1);
    assert.equal(mgr.banCache.has('555'), false);
    const del = calls.find(c => c.sql.startsWith('DELETE FROM global_ban_auto_aggregate'));
    assert.deepEqual(del.args.slice(0, 2), ['555', G], 'only this server\'s ban signal');
    assert.ok(del.args[2] instanceof Date && del.args[2].getTime() === T0 - 60_000, 'only signals since the ban');
    assert.ok(calls.some(c => /UPDATE global_ban_entries SET active = 0 WHERE id = \? AND source = 'auto_aggregate'/.test(c.sql) && c.args[0] === 9));
    assert.ok(calls.some(c => /INSERT INTO global_ban_action_log/.test(c.sql) && c.args[3] === 'entry_removed'));
});

test('network: an entry other servers still support stays, with lower confidence; a curated one is never touched; no signal, nothing done', async (t) => {
    t.after(() => mock.restoreAll());
    const mgr = manager();
    mgr.banCache.set('555', { severity: 'high', category: 'scam', entryId: 9, source: 'auto_aggregate', confidence: 90 });
    const strong = [
        { guild_id: '2', action_type: 'ban', source_kind: 'moderator', guild_owner_id: 'o2', guild_trust: 1 },
        { guild_id: '3', action_type: 'ban', source_kind: 'moderator', guild_owner_id: 'o3', guild_trust: 1 },
        { guild_id: '4', action_type: 'ban', source_kind: 'protection', guild_owner_id: 'o4', guild_trust: 1 },
    ];
    let calls = fakePool((sql) => (/^\s*DELETE/.test(sql) ? [{ affectedRows: 1 }] : /SELECT guild_id, action_type/.test(sql) ? [strong] : [{ affectedRows: 1 }]));
    const out = await mgr.withdrawBanSignal({ id: G }, '555', { since: new Date(T0) });
    assert.equal(out.entry, 'lowered');
    assert.ok(!calls.some(c => /active = 0/.test(c.sql)));
    mock.restoreAll();

    mgr.banCache.set('556', { severity: 'critical', category: 'scam', entryId: 10, source: 'manual_report' });
    calls = fakePool((sql) => (/^\s*DELETE/.test(sql) ? [{ affectedRows: 1 }] : [[]]));
    assert.equal((await mgr.withdrawBanSignal({ id: G }, '556', { since: new Date(T0) })).entry, 'kept');
    assert.ok(!calls.some(c => /UPDATE global_ban_entries/.test(c.sql)));
    mock.restoreAll();

    calls = fakePool(() => [{ affectedRows: 0 }]);
    assert.deepEqual(await mgr.withdrawBanSignal({ id: G }, '557', { since: new Date(T0) }), { removed: 0, entry: 'none' });
    assert.equal(calls.length, 1, 'nothing else done');
});

test('undo: unbans, withdraws the network signal through the global ban manager, and says so', async (t) => {
    t.after(() => mock.restoreAll());
    const withdrawn = [];
    const unbanned = [];
    const guild = {
        id: G,
        members: { unban: async (id) => { unbanned.push(id); }, fetch: async () => null },
        client: { user: { id: BOT }, globalBanManager: { withdrawBanSignal: async (g, uid, o) => { withdrawn.push({ uid, ...o }); return { removed: 1, entry: 'withdrawn', entryId: 9 }; } } },
    };
    const created = new Date(T0);
    const calls = fakePool((sql) => {
        if (/SELECT id, user_id, action_taken, evidence, created_at FROM phishing_detections/.test(sql)) {
            return [[{ id: 101, user_id: '555', action_taken: 'banned', created_at: created, evidence: JSON.stringify({ auto_escalation: { trigger: 'multichannel', related: [31] } }) }]];
        }
        return [[]];
    });
    assert.match((await esc.undoAutoAction(guild, 101, '42')).error, /Ban Members/, 'for somebody without Ban Members the ban stays');
    assert.deepEqual([unbanned, withdrawn], [[], []]);
    const out = await esc.undoAutoAction(guild, 101, '42', { mayUnban: true });
    assert.equal(out.ok, true);
    assert.equal(out.done, 'unbanned');
    assert.deepEqual(unbanned, ['555']);
    assert.equal(withdrawn.length, 1);
    assert.equal(withdrawn[0].since, created, 'since the ban');
    assert.match(out.network, /signal from this ban was withdrawn and the automatic network entry it created was switched off/);
    assert.ok(calls.some(c => /undo_network/.test(c.sql)), 'recorded on the detection');
});

// ── 5. sharing on by default ─────────────────────────────────────────────────

test('sharing: on by default, a server that chose keeps its choice, using the network list is unchanged', () => {
    assert.equal(configFrom(null).shareNetwork, true);
    assert.equal(configFrom({}).shareNetwork, true);
    assert.equal(configFrom({ ai_mod_share_network: 1, ai_mod_share_chosen: 0 }).shareNetwork, true);
    assert.equal(configFrom({ ai_mod_share_network: 0, ai_mod_share_chosen: 1 }).shareNetwork, false, 'turned off: stays off');
    assert.equal(configFrom({ ai_mod_share_network: 0, ai_mod_share_chosen: 1 }).shareChosen, true);
    assert.equal(configFrom({ ai_mod_use_network: 0 }).useNetwork, false);
    assert.equal(configFrom({}).useNetwork, true);
});

test('sharing: migration 492 marks real choices first and only switches on servers that never chose', async () => {
    const sqls = [];
    const fake = {
        query: async (sql) => {
            sqls.push(String(sql).replace(/\s+/g, ' ').trim());
            if (/information_schema\.columns/.test(sql) && /column_type/.test(sql)) return [[{ column_type: "enum('text','domain','invite_guild','embedding')" }]];
            if (/information_schema\.columns/.test(sql)) return [[]];
            return [{ affectedRows: 0 }];
        },
    };
    await M492.up(fake);
    const i = (re) => sqls.findIndex(s => re.test(s));
    const addChosen = i(/ADD COLUMN ai_mod_share_chosen/);
    const markChosen = i(/SET ai_mod_share_chosen = 1 WHERE ai_mod_share_network = 1/);
    const flip = i(/SET ai_mod_share_network = 1 WHERE ai_mod_share_chosen = 0 AND ai_mod_share_network = 0/);
    const def = i(/MODIFY ai_mod_share_network TINYINT\(1\) NOT NULL DEFAULT 1/);
    assert.ok(addChosen >= 0 && addChosen < markChosen && markChosen < flip && flip < def, sqls.join('\n'));
    assert.ok(i(/MODIFY kind ENUM\('text','domain','invite_guild','embedding','image'\)/) >= 0);
    assert.ok(i(/CREATE TABLE IF NOT EXISTS raid_waves/) >= 0);
    assert.ok(i(/INSERT INTO data_retention_policy/) >= 0);
    for (const [c] of WAVE_COLUMNS) assert.ok(i(new RegExp(`ADD COLUMN ${c} `)) >= 0, c);
});

// ── 6. raid waves ────────────────────────────────────────────────────────────

const WAVE_ON = {
    esc_multichannel_enabled: 1, esc_signature_enabled: 1, esc_auto_action: 'ban', esc_auto_window_seconds: 120, esc_auto_min_channels: 2,
    esc_auto_timeout_minutes: 1440, esc_auto_daily_cap: 50, ai_mod_use_network: 1,
    esc_wave_enabled: 1, esc_wave_min_accounts: 3, esc_wave_window_seconds: 300, esc_wave_join_hours: 24, esc_wave_guard: 'slowmode',
    esc_wave_guard_minutes: 10, esc_wave_slowmode_seconds: 30,
};

function world({ row = WAVE_ON, staff = [], enforceOutcome = 'banned', countToday = 0, ...more } = {}) {
    let clock = T0;
    const channels = new Map();
    const guild = {
        id: G, client: { user: { id: BOT } }, channels: { cache: channels, fetch: async (id) => channels.get(id) ?? null },
        members: { cache: new Map(), fetch: async () => null },
    };
    for (const id of CH) channels.set(id, { id, deleted: [], messages: { delete: async function (mid) { this.owner.deleted.push(mid); } } });
    for (const ch of channels.values()) ch.messages.owner = ch;
    const calls = { enforce: [], label: [], supersede: [], waveCard: [], waveEdit: [], waveUpdate: [], guard: [] };
    let nextId = 100;
    esc._setDeps({
        now: () => clock,
        row: async () => row,
        isStaff: async (m) => staff.includes(m.id),
        isExempt: async () => false,
        isIgnoredChannel: async () => false,
        isWhitelisted: async () => false,
        optedOut: async () => false,
        enforce: async (d) => { calls.enforce.push(d); return { outcome: typeof enforceOutcome === 'function' ? enforceOutcome(d) : enforceOutcome, removed: true, detectionId: ++nextId }; },
        label: async (g, id, label, opts) => { calls.label.push({ id, label, source: opts.source }); return { ok: true }; },
        supersede: async (g, ids, opts) => { calls.supersede.push({ ids, ...opts }); return []; },
        knownText: async () => null,
        knownImage: async () => null,
        hasImageSigs: async () => false,
        imageFingerprints: async () => [],
        priorSamples: async () => [],
        countToday: async () => countToday,
        fetchMember: async (g, id) => guild.members.cache.get(id) ?? null,
        waveCreate: async () => 7,
        waveUpdate: async (id, w) => { calls.waveUpdate.push({ id, ...w }); },
        waveCard: async (g, p) => { calls.waveCard.push(p); return { channelId: '1565161260654264370', messageId: 'card1' }; },
        waveCardEdit: async (g, ref, o) => { calls.waveEdit.push({ ref, ...o }); return true; },
        scheduleRelease: () => {},
        guardApply: async (g, ids, wcfg, waveId) => { calls.guard.push({ ids, wcfg, waveId }); return { mode: wcfg.guard, until: clock + wcfg.guardMinutes * MIN, minutes: wcfg.guardMinutes, slowmodeSeconds: wcfg.slowmodeSeconds, channels: ids.map(id => ({ id, mode: 'slowmode', prev: 0, set: 30 })), problems: [] }; },
        ...more,
    });
    const message = ({ id, channel, at, text, author = '1569720297215492266', joinedAgo = null, files = [] }) => {
        const member = { id: author, guild, joinedTimestamp: joinedAgo == null ? null : at - joinedAgo, user: { id: author, username: `u${author}` } };
        guild.members.cache.set(author, member);
        return {
            id, guild, channel: channels.get(channel), channelId: channel, author: { id: author, bot: false }, member,
            content: text, createdTimestamp: at,
            attachments: new Map(files.map((f, i) => [String(i), { name: f.name, size: f.size, width: 256, height: 256, contentType: 'image/png', url: `https://cdn.example/${id}/${f.name}` }])),
            webhookId: null, system: false,
        };
    };
    return { guild, channels, calls, message, setClock: (t) => { clock = t; } };
}

const RAIDERS = ['1570000000000000001', '1570000000000000002', '1570000000000000003', '1570000000000000004'];
const LINK_SPAM = 'free nitro for everyone who joins today, claim it here https://dlscordgift-claim.com/claim before it runs out';

test('wave, rules: three newcomers with the same link-bearing content is a wave; two is not; old members never count', () => {
    const wcfg = waveFrom(WAVE_ON);
    const post = (u, i, { joinedAgo = HOUR, text = LINK_SPAM, links = true, flags = [] } = {}) => Object.assign(
        PostTracker.postOf({ messageId: `p${u}${i}`, channelId: CH[i % 3], content: text, at: T0 + i * 20_000 }),
        { userId: u, joinedAt: T0 + i * 20_000 - joinedAgo, links, flags });
    const three = RAIDERS.slice(0, 3).map((u, i) => post(u, i));
    const plan = decideWave(three, three[2], wcfg, T0 + 40_000);
    assert.equal(plan?.trigger, 'wave');
    assert.equal(plan.users.length, 3);
    assert.equal(plan.linked, true);
    assert.equal(plan.channels.length, 3);
    assert.equal(decideWave(three.slice(0, 2), three[1], wcfg, T0 + 20_000), null, 'two members');
    const old = RAIDERS.slice(0, 3).map((u, i) => post(u, i, { joinedAgo: 3 * 24 * HOUR }));
    assert.equal(decideWave(old, old[2], wcfg, T0 + 40_000), null, 'joined three days ago');
    assert.equal(decideWave(three, three[2], { ...wcfg, enabled: false }, T0 + 40_000), null, 'off');
    assert.equal(decideWave(three, three[2], wcfg, T0 + 40_000 + 6 * MIN), null, 'outside the window');
    assert.ok(isNewcomer(T0 - 23 * HOUR, T0, 24));
    assert.ok(!isNewcomer(null, T0, 24), 'unknown join time never counts');
    assert.match(waveReasons(plan, wcfg)[0], /3 members who joined in the last 24 h/);
});

test('wave, rules: several newcomers saying hi (no flag, no link) is never a wave', () => {
    const wcfg = waveFrom(WAVE_ON);
    for (const text of ['hi', 'hi everyone!', 'hello everyone, glad to be here', 'hey all, just joined from the stream']) {
        const posts = RAIDERS.map((u, i) => Object.assign(
            PostTracker.postOf({ messageId: `h${i}`, channelId: CH[0], content: text, at: T0 + i * 5000 }),
            { userId: u, joinedAt: T0 - 10 * MIN, links: false, flags: [] }));
        assert.equal(decideWave(posts, posts.at(-1), wcfg, T0 + 20_000), null, text);
    }
});

test('wave, rules: a flagged message counts without a link; pictures under other names count as the same', async () => {
    const wcfg = waveFrom(WAVE_ON);
    const a = await fingerprint(await picture(31));
    const b = await fingerprint(await sharp(await picture(31)).resize({ width: 100 }).webp().toBuffer());
    const posts = RAIDERS.slice(0, 3).map((u, i) => Object.assign(
        PostTracker.postOf({ messageId: `i${i}`, channelId: CH[i], content: '', attKey: `img${i}.png:${i}:1x1`, at: T0 + i * 1000, imgs: [i % 2 ? b : a] }),
        { userId: u, joinedAt: T0 - MIN, links: false, flags: i === 0 ? [{ detector: 'scam_text', strength: 'flag', detectionId: 50 }] : [] }));
    const plan = decideWave(posts, posts[2], wcfg, T0 + 3000);
    assert.equal(plan?.flagged, true);
    assert.deepEqual(plan.detections, [50]);
});

test('wave, live: three new accounts posting the same scam link in three channels are all acted on at once, with one card, slow mode and Undo', async () => {
    const w = world();
    const ms = RAIDERS.slice(0, 3).map((u, i) => w.message({ id: `95${i}`, channel: CH[i], at: T0 + i * 30_000, text: LINK_SPAM, author: u, joinedAgo: 20 * MIN }));
    w.setClock(ms[0].createdTimestamp); assert.equal(await esc.onMessage(ms[0]), false);
    w.setClock(ms[1].createdTimestamp); assert.equal(await esc.onMessage(ms[1]), false);
    w.setClock(ms[2].createdTimestamp);
    assert.equal(await esc.onMessage(ms[2]), true, 'the third copy completes the wave and is removed');
    assert.equal(w.calls.enforce.length, 3, 'all three members');
    for (const d of w.calls.enforce) {
        assert.equal(d.action, 'ban', 'the server\'s escalation action');
        assert.equal(d.quiet, true, 'no card each: one summary card');
        assert.equal(d.fallback, true);
        assert.equal(d.alreadyRemoved, true);
        assert.equal(d.evidence.auto_escalation.trigger, 'wave');
        assert.equal(d.evidence.auto_escalation.wave_id, 7);
    }
    assert.deepEqual(w.calls.enforce.map(d => d.user.id), RAIDERS.slice(0, 3));
    assert.deepEqual(CH.slice(0, 3).map(c => w.channels.get(c).deleted), [['950'], ['951'], ['952']], 'every copy deleted');
    assert.equal(w.calls.waveCard.length, 1, 'one card');
    const card = w.calls.waveCard[0];
    assert.equal(card.undo, true);
    assert.match(card.title, /Raid wave: 3 new members acted on automatically \(3 banned\)/);
    assert.match(card.fields.find(f => f.name === 'Channels').value, /Slow mode 30 s for 10 min/);
    assert.equal(w.calls.guard.length, 1);
    assert.deepEqual(w.calls.guard[0].ids.sort(), CH.slice(0, 3).sort());
    assert.equal(w.calls.label.filter(l => l.label === 'confirmed').length, 3, 'learns from each');
    assert.equal(w.calls.waveUpdate.at(-1).members.length, 3);

    // a fourth account joins the wave a minute later: only it is acted on, the same card is updated
    const m4 = w.message({ id: '953', channel: CH[3], at: T0 + 120_000, text: LINK_SPAM, author: RAIDERS[3], joinedAgo: 5 * MIN });
    w.setClock(m4.createdTimestamp);
    assert.equal(await esc.onMessage(m4), true);
    assert.equal(w.calls.enforce.length, 4);
    assert.equal(w.calls.enforce[3].user.id, RAIDERS[3]);
    assert.equal(w.calls.waveCard.length, 1, 'still one card');
    assert.match(w.calls.waveEdit.at(-1).title, /4 new members/);
    assert.deepEqual(w.calls.guard[1].ids, [CH[3]], 'the new channel is slowed too');
});

test('wave, live: newcomers saying hi, staff, and old members are left alone; the breaker and the cap are honoured', async () => {
    // hi
    let w = world();
    for (const [i, u] of RAIDERS.entries()) {
        const m = w.message({ id: `96${i}`, channel: CH[i], at: T0 + i * 10_000, text: 'hi everyone, glad to be here!', author: u, joinedAgo: 2 * MIN });
        w.setClock(m.createdTimestamp);
        assert.equal(await esc.onMessage(m), false);
    }
    assert.equal(w.calls.enforce.length, 0);
    assert.equal(w.calls.waveCard.length, 0);

    // staff newcomers are never recorded
    w = world({ staff: RAIDERS.slice(0, 2) });
    for (const [i, u] of RAIDERS.slice(0, 3).entries()) {
        const m = w.message({ id: `97${i}`, channel: CH[i], at: T0 + i * 10_000, text: LINK_SPAM, author: u, joinedAgo: 2 * MIN });
        w.setClock(m.createdTimestamp);
        await esc.onMessage(m);
    }
    assert.equal(w.calls.enforce.length, 0, 'only one non-staff newcomer');

    // old members posting a link
    w = world();
    for (const [i, u] of RAIDERS.slice(0, 3).entries()) {
        const m = w.message({ id: `98${i}`, channel: CH[i], at: T0 + i * 10_000, text: LINK_SPAM, author: u, joinedAgo: 30 * 24 * HOUR });
        w.setClock(m.createdTimestamp);
        await esc.onMessage(m);
    }
    assert.equal(w.calls.waveCard.length, 0);

    // breaker
    w = world({ row: { ...WAVE_ON, breaker_tripped_at: new Date() } });
    for (const [i, u] of RAIDERS.slice(0, 3).entries()) {
        const m = w.message({ id: `99${i}`, channel: CH[i], at: T0 + i * 10_000, text: LINK_SPAM, author: u, joinedAgo: MIN });
        w.setClock(m.createdTimestamp);
        assert.equal(await esc.onMessage(m), false);
    }
    assert.equal(w.calls.enforce.length, 0, 'the breaker stops waves');

    // cap: 49 used today, the limit is 50: one member acted on, the others listed as left alone
    w = world({ countToday: 49 });
    for (const [i, u] of RAIDERS.slice(0, 3).entries()) {
        const m = w.message({ id: `90${i}`, channel: CH[i], at: T0 + i * 10_000, text: LINK_SPAM, author: u, joinedAgo: MIN });
        w.setClock(m.createdTimestamp);
        await esc.onMessage(m);
    }
    assert.equal(w.calls.enforce.length, 1);
    assert.match(w.calls.waveCard[0].fields.find(f => f.name === 'Daily limit').value, /2 members were not acted on/);

    // the guard is off by default
    assert.equal(waveFrom({}).guard, 'off');
    assert.equal(waveFrom({}).enabled, false);
    w = world({ row: { ...WAVE_ON, esc_wave_guard: 'off' } });
    for (const [i, u] of RAIDERS.slice(0, 3).entries()) {
        const m = w.message({ id: `91${i}`, channel: CH[i], at: T0 + i * 10_000, text: LINK_SPAM, author: u, joinedAgo: MIN });
        w.setClock(m.createdTimestamp);
        await esc.onMessage(m);
    }
    assert.equal(w.calls.enforce.length, 3);
    assert.equal(w.calls.guard.length, 0);
});

test('wave, live: without a wave record (no card, no Undo) nobody is acted on; copies arriving together join one wave', async () => {
    let w = world({ waveCreate: async () => { throw new Error('no table'); } });
    for (const [i, u] of RAIDERS.slice(0, 3).entries()) {
        const m = w.message({ id: `92${i}`, channel: CH[i], at: T0 + i * 10_000, text: LINK_SPAM, author: u, joinedAgo: MIN });
        w.setClock(m.createdTimestamp);
        await esc.onMessage(m);
    }
    assert.equal(w.calls.enforce.length, 0);

    w = world();
    const ms = RAIDERS.map((u, i) => w.message({ id: `93${i}`, channel: CH[i], at: T0 + i * 1000, text: LINK_SPAM, author: u, joinedAgo: MIN }));
    w.setClock(T0 + 5000);
    await esc.onMessage(ms[0]); await esc.onMessage(ms[1]);
    await Promise.all([esc.onMessage(ms[2]), esc.onMessage(ms[3])]);   // the third and fourth at the same moment
    assert.equal(w.calls.waveCard.length, 1, 'one wave, one card');
    assert.deepEqual(w.calls.enforce.map(d => d.user.id).sort(), [...RAIDERS].sort(), 'each member once');
});

test('wave guard: slow mode is set, kept if already slower, and put back only if nobody changed it since', async (t) => {
    t.after(() => mock.restoreAll());
    const mk = (id, rate) => ({ id, rateLimitPerUser: rate, sets: [], async setRateLimitPerUser(n) { this.sets.push(n); this.rateLimitPerUser = n; } });
    const chans = new Map([['a', mk('a', 0)], ['b', mk('b', 60)], ['c', mk('c', 5)]]);
    const guild = { id: G, client: { user: { id: BOT, tag: 'bot' } }, channels: { cache: chans, fetch: async (id) => chans.get(id) ?? null } };
    const state = await _guard.applyGuard(guild, ['a', 'b', 'c', 'missing'], waveFrom(WAVE_ON), 7);
    assert.deepEqual(chans.get('a').sets, [30]);
    assert.deepEqual(chans.get('b').sets, [], 'already slower: untouched');
    assert.deepEqual(state.channels.map(c => [c.id, c.prev, c.set]), [['a', 0, 30], ['b', 60, null], ['c', 5, 30]]);
    assert.equal(state.problems.length, 1);
    chans.get('c').rateLimitPerUser = 120;   // a moderator changed it meanwhile
    fakePool((sql) => (/UPDATE raid_waves SET guard_released_at/.test(sql) ? [{ affectedRows: 1 }] : [[{ guard_state: JSON.stringify(state) }]]));
    const out = await _guard.releaseGuard(guild, 7, 'expired');
    assert.equal(out.released, true);
    assert.deepEqual(chans.get('a').sets, [30, 0], 'put back');
    assert.equal(chans.get('c').rateLimitPerUser, 120, 'left as the moderator set it');
    mock.restoreAll();
    fakePool(() => [{ affectedRows: 0 }]);
    assert.equal((await _guard.releaseGuard(guild, 7)).released, false, 'released once only');
});

test('wave settings: validation matches the migration columns and limits', () => {
    const ok = cleanSettingsPatch({ esc_wave_enabled: true, esc_wave_min_accounts: 3, esc_wave_window_seconds: 300, esc_wave_join_hours: 24, esc_wave_guard: 'slowmode', esc_wave_guard_minutes: 10, esc_wave_slowmode_seconds: 30 });
    assert.equal(ok.ok, true);
    assert.deepEqual(Object.keys(ok.values).sort(), WAVE_COLUMNS.map(([c]) => c).sort());
    assert.equal(cleanSettingsPatch({ esc_wave_min_accounts: 1 }).ok, false);
    assert.equal(cleanSettingsPatch({ esc_wave_window_seconds: 5000 }).ok, false);
    assert.equal(cleanSettingsPatch({ esc_wave_guard: 'nuke' }).ok, false);
    const s = settingsFrom({ ...WAVE_ON });
    assert.deepEqual({ ...s.autoEsc.wave, migrated: undefined }, { enabled: true, minAccounts: 3, windowSeconds: 300, joinHours: 24, guard: 'slowmode', guardMinutes: 10, slowmodeSeconds: 30, migrated: undefined });
    assert.equal(waveFrom({ esc_wave_min_accounts: 99 }).minAccounts, WAVE_LIMITS.minAccounts[1]);
    assert.equal(waveFrom(null).minAccounts, WAVE_DEFAULTS.minAccounts);
});

test('links: only links off the big platforms, or invites, make content link-bearing', () => {
    assert.equal(esc.carriesLink('join us https://discord.gg/abcdef'), true);
    assert.equal(esc.carriesLink('claim at https://dlscordgift-claim.com/x'), true);
    assert.equal(esc.carriesLink('look https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
    assert.equal(esc.carriesLink('hi everyone'), false);
});
