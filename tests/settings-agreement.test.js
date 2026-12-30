import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { agreementNeeds, loadAgreementState } from '../core/settings-agreement.js';
import { findProblems } from '../core/perm-drift-logic.js';

const keys = (s) => agreementNeeds(s).map(n => n.key);

test('nothing set up: no findings', () => {
    assert.deepEqual(agreementNeeds({}), []);
});

test('level gates are flagged only while leveling is off', () => {
    const s = { signupLevelGate: 5, selfPromo: { enabled: 1, announce_gate_enabled: 1, announce_min_level: 3 }, postRuleLevelChannels: 2, reactionRoleLevelRoles: 1 };
    assert.deepEqual(keys({ ...s, levelingOn: false }), [
        'setup:level-gate:stream-signup', 'setup:level-gate:self-promo', 'setup:level-gate:channel-post-rules', 'setup:level-gate:reaction-roles']);
    assert.deepEqual(keys({ ...s, levelingOn: true }), []);
    assert.deepEqual(keys({ levelingOn: false, signupLevelGate: 0, selfPromo: { enabled: 0, announce_gate_enabled: 1, announce_min_level: 3 } }), []);
});

test('switched on with nowhere to post', () => {
    assert.deepEqual(keys({ levelingOn: true, emojiHunt: { enabled: true, auto_enabled: true }, emojiHuntChannels: 0 }), ['setup:emojihunt:no-channel']);
    assert.deepEqual(keys({ levelingOn: true, emojiHunt: { enabled: true, auto_enabled: true }, emojiHuntChannels: 1 }), []);
});

test('verification that is on but was never posted', async () => {
    assert.deepEqual(keys({ levelingOn: true, verify: { enabled: 1, gate_message_id: null } }), ['setup:verification:not-posted']);
    assert.deepEqual(keys({ levelingOn: true, verify: { enabled: 1, gate_message_id: '1' } }), []);
    assert.deepEqual(keys({ levelingOn: true, verify: { enabled: 0, gate_message_id: null } }), [], 'switched off: nothing to say');
    const s = await loadAgreementState('1', async (sql) => (/FROM verify_config/.test(sql) ? [{ enabled: 1, gate_message_id: null }] : []));
    assert.ok(keys(s).includes('setup:verification:not-posted'), 'read from the database');
});

test('stream requests: only staff can approve now, said on the dashboard and never in the server', () => {
    assert.deepEqual(keys({ levelingOn: true, requestApproversUnseen: true }), ['setup:stream-requests:approvers']);
    assert.deepEqual(keys({ levelingOn: true, requestApproversUnseen: false }), []);
    assert.ok(findProblems(agreementNeeds({ levelingOn: true, requestApproversUnseen: true }), {}).every((p) => p.quiet));
});

test('Ko-fi switched on without its token: every payment would be refused', () => {
    assert.deepEqual(keys({ levelingOn: true, kofi: { enabled: 1, has_token: 0 } }), ['setup:kofi:no-token']);
    assert.deepEqual(keys({ levelingOn: true, kofi: { enabled: 1, has_token: 1 } }), []);
    assert.deepEqual(keys({ levelingOn: true, kofi: { enabled: 0, has_token: 0 } }), []);
    const page = readFileSync(new URL('../dashboard/views/partials/manage/kofi.ejs', import.meta.url), 'utf8');
    assert.match(page, /id="cfk-kofi-not-connected"[^>]*hidden/);
    assert.match(page, /\$\('cfk-kofi-not-connected'\)\.hidden = !data\.configured \|\| !!c\?\.has_verification_token;/);
});

test('a part saved while its switch is off', () => {
    assert.deepEqual(keys({ levelingOn: true, qotdChannels: 2, qotdOn: false }), ['setup:qotd:switch-off']);
    assert.deepEqual(keys({ levelingOn: true, qotdChannels: 2, qotdOn: true }), []);
    assert.deepEqual(keys({ levelingOn: true, pokemon: { pokemon_channel_id: '1', spawn_enabled: 0 } }), ['setup:pokemon:spawns-off']);
    assert.deepEqual(keys({ levelingOn: true, welcome: { auto_role_id: '1' }, autorolesOn: true }), ['setup:welcome:legacy-autorole']);
    assert.deepEqual(keys({ levelingOn: true, welcome: { auto_role_id: '1' }, autorolesOn: false }), []);
});

test('protections that act without telling anyone, and escalation without a rule', () => {
    const one = agreementNeeds({ levelingOn: true, silentProtections: ['raid detection'], alertStandIn: false });
    assert.deepEqual(one.map(n => [n.key, n.page]), [['setup:alerts:nowhere', 'moderation']]);
    assert.match(one[0].text, /^Raid detection is on, but nobody is told when it acts:/);
    assert.match(agreementNeeds({ levelingOn: true, silentProtections: ['raid detection', 'phishing detection', 'adaptive spam'] })[0].text,
        /^Raid detection, phishing detection and adaptive spam are on, but nobody is told when they act:/);
    assert.deepEqual(keys({ levelingOn: true, silentProtections: ['raid detection'], alertStandIn: true }), [], 'the mod log or server log is used');
    assert.deepEqual(keys({ levelingOn: true, silentProtections: [] }), []);
    assert.deepEqual(keys({ levelingOn: true, escalationWithoutRule: true }), ['setup:automod-escalation:no-rule']);
});

test('which protections are silent is read from their own settings', async () => {
    const row = { raid_detection_config: { enabled: 1, alert_channel_id: null }, global_ban_config: { enabled: 1, alert_channel_id: '5' }, selfbot_detection_config: { enabled: 0, alert_channel_id: null },
        phishing_config: { enabled: 1, alert_channel_id: null, threat_channel_id: '6', esc_enabled: 1, esc_rule_ids: '[]' } };
    const pool = (await import('../utils/db.js')).default;
    const real = pool.execute;
    let modLog = null;
    pool.execute = async (sql) => [/moderation_config/.test(sql) ? [{ mod_log_channel_id: modLog }] : []];
    try {
        const read = () => loadAgreementState('100000000000000001', async (sql) => { const t = Object.keys(row).find((k) => sql.includes(k)); return t ? [row[t]] : []; });
        const s = await read();
        assert.deepEqual(s.silentProtections, ['raid detection'], 'the evidence channel stands in for the phishing alert channel');
        assert.equal(s.alertStandIn, false);
        assert.equal(s.escalationWithoutRule, true);
        modLog = '7';
        assert.equal((await read()).alertStandIn, true);
    } finally { pool.execute = real; await pool.end().catch(() => {}); }
});

test('every finding names a real page, plain text, and reaches the banner with its link', () => {
    const all = agreementNeeds({
        levelingOn: false, signupLevelGate: 1, selfPromo: { enabled: 1, announce_gate_enabled: 1, announce_min_level: 1 }, postRuleLevelChannels: 1,
        reactionRoleLevelRoles: 1, welcome: { auto_role_id: '1' }, autorolesOn: true,
        qotdChannels: 1, qotdOn: false, pokemon: { pokemon_channel_id: '1', spawn_enabled: 0 },
        emojiHunt: { enabled: 1, auto_enabled: 1 }, emojiHuntChannels: 0, verify: { enabled: 1 }, kofi: { enabled: 1, has_token: 0 },
        silentProtections: ['raid detection', 'the shared ban list'], escalationWithoutRule: true,
    });
    assert.equal(all.length, 12);
    for (const n of all) {
        assert.match(n.page, /^[a-z0-9-]+$/);
        assert.ok(!/[!]|\p{Extended_Pictographic}/u.test(n.text + n.fix), n.key);
    }
    const problems = findProblems(all, { has: () => true, channel: () => null, role: () => null, botTop: 1 });
    assert.equal(problems.length, 12);
    assert.ok(problems.every(p => p.page && p.quiet));
});

test('loadAgreementState tolerates missing tables', async () => {
    const s = await loadAgreementState('1', async () => []);
    assert.equal(s.levelingOn, false);
    assert.deepEqual(agreementNeeds(s), []);
});

test('every page a finding links to is in the menu', async () => {
    const { buildManageNav } = await import('../core/manage-nav.js');
    const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
    const pages = new Set(buildManageNav(FEATURE_SPECS).flatMap(s => (s.items || []).map(i => i.page)));
    for (const p of ['stream-signup', 'self-promo', 'channel-post-rules', 'reaction-roles', 'welcome', 'utilities', 'event-schedule', 'qotd', 'pokemon', 'emojihunt', 'verification', 'logging', 'streamers', 'moderation', 'message-threats']) {
        assert.ok(pages.has(p), p);
    }
});
