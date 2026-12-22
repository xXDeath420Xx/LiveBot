import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { panelPrompts, assemble, toApiPrompt, whyNotAnswer, questionTitle, syncGuildOnboarding, emojiFields, MAX_OPTIONS } from '../core/onboarding-sync.js';

/*
 * Role panels as Discord Onboarding questions (core/onboarding-sync.js, migration 552): which roles may be answers,
 * Discord's limits, the server's own questions kept as they are, ids reused so picks survive, and a sync end to end
 * against a fake Discord.
 */
const G = '100000000000000552';
const BOT = '100000000000000999';
const role = (id, name, extra = {}) => ({ id, name, position: 5, permissions: '0', managed: false, ...extra });
const ctx = (extraRoles = []) => ({
    roles: new Map([role('201', 'Fortnite'), role('202', 'Minecraft'), role('203', 'Member'), role('204', 'Mods', { permissions: String(1n << 2n) }),
        role('205', 'Booster', { managed: true }), role('206', 'Top', { position: 50 }), role('207', 'Verified Gamer'), ...extraRoles].map((r) => [r.id, r])),
    botTop: 20, gate: new Set(['207']),
});
const m = (role_id, extra = {}) => ({ role_id, emoji_id: null, label: null, min_level: 0, ...extra });

test('only roles anyone may pick become answers', () => {
    const c = ctx();
    assert.deepEqual(['201', '203', '204', '205', '206', '207', '999'].map((id) => whyNotAnswer(m(id), c)),
        [null, 'gate-like name', 'moderator permissions', 'managed role', 'above the bot', 'gate role', 'deleted role']);
    assert.equal(whyNotAnswer(m('201', { min_level: 5 }), c), 'needs a level');
    assert.equal(questionTitle('notification-roles'), 'Notification roles');
});

test('a panel: gate panels never, 12 answers a question, single choice for one-at-a-time panels, emojis', () => {
    const c = ctx();
    assert.deepEqual(panelPrompts({ panel_name: 'Rules Agreement' }, [m('201')], c), []);
    const many = Array.from({ length: 15 }, (_, i) => role(String(300 + i), `Game ${i}`));
    const c2 = ctx(many);
    const qs = panelPrompts({ panel_name: 'games', panel_mode: 'unique' }, many.map((r) => m(r.id)), c2);
    assert.deepEqual(qs.map((q) => [q.prompt.title, q.prompt.options.length, q.prompt.single_select]), [['Games (1/2)', MAX_OPTIONS, false], ['Games (2/2)', 3, false]]);
    const one = panelPrompts({ panel_name: 'Colours', panel_mode: 'unique' }, [m('201', { emoji_id: '🪂' }), m('202', { emoji_id: '<:mc:123456789012345678>' })], c);
    assert.equal(one[0].prompt.single_select, true);
    assert.equal(one[0].prompt.options[0].emoji_name, '🪂');
    assert.equal(one[0].prompt.options[1].emoji_id, '123456789012345678');
});

test('emojis: only real ones; a dropdown panel\'s menu value (rr_select_...) is not an emoji', () => {
    const mine = new Set(['123456789012345678']);
    assert.deepEqual(emojiFields('rr_select_stream_notif', mine), {});
    assert.deepEqual(emojiFields('streams', mine), {});
    assert.deepEqual(emojiFields('🔔', mine), { emoji_name: '🔔' });
    assert.deepEqual(emojiFields('🏜️', mine), { emoji_name: '🏜️' });
    assert.deepEqual(emojiFields('🇬🇧', mine), { emoji_name: '🇬🇧' });
    assert.deepEqual(emojiFields('♈', mine), { emoji_name: '♈' });
    assert.deepEqual(emojiFields('1️⃣', mine), { emoji_name: '1️⃣' });
    assert.deepEqual(emojiFields('👍🏽', mine), { emoji_name: '👍🏽' });
    assert.deepEqual(emojiFields('<:mc:123456789012345678>', mine), { emoji_id: '123456789012345678' });
    assert.deepEqual(emojiFields('<a:x:999999999999999999>', mine), {}, 'another server\'s emoji');
});

test('ids are reused, answers matched by role, so members keep their picks', () => {
    const c = ctx();
    const prev = [{ part: 0, prompt: { id: 'P1', options: [{ id: 'O2', role_ids: ['202'] }] } }];
    const [q] = panelPrompts({ panel_name: 'Games' }, [m('201'), m('202')], c, prev);
    assert.equal(q.prompt.id, 'P1');
    assert.equal(q.prompt.options[1].id, 'O2');
    assert.notEqual(q.prompt.options[0].id, 'O2');
});

test('the server\'s own questions stay, in place; ours show while joining up to 4, then Channels & Roles only', () => {
    const theirs = { id: 'T1', title: 'Theirs', in_onboarding: true, options: [{ id: 'x', title: 'X', emoji: { id: null, name: '🎮' }, role_ids: ['1'], channel_ids: [] }] };
    const oldOurs = { id: 'OLD', title: 'Old', in_onboarding: true, options: [] };
    const ours = ['A', 'B', 'C', 'D'].map((id) => ({ id, title: id, in_onboarding: true, options: [] }));
    const out = assemble([theirs, oldOurs], new Set(['OLD']), ours);
    assert.deepEqual(out.map((p) => [p.id, p.in_onboarding]), [['T1', true], ['A', true], ['B', true], ['C', true], ['D', false]]);
    assert.equal(out[0].options[0].emoji_name, '🎮');
    assert.equal(toApiPrompt({ id: 'q', options: [{ id: 'o', emoji: { id: '55', name: 'x', animated: true } }] }).options[0].emoji_name, null);
});

function fakeDb({ panels, maps, owned = [] }) {
    const state = { owned: [...owned], saved: null };
    return {
        state,
        query: async (sql, args) => {
            if (/FROM reaction_role_panels/.test(sql)) return [panels];
            if (/FROM onboarding_panel_prompts/.test(sql)) return [state.owned];
            if (/FROM reaction_role_mappings/.test(sql)) return [maps.filter((x) => args.includes(x.panel_id))];
            return [[]];
        },
        execute: async (sql, args) => {
            if (/^DELETE FROM onboarding_panel_prompts/.test(sql)) state.owned = [];
            if (/^INSERT INTO onboarding_panel_prompts/.test(sql)) state.owned.push({ prompt_id: args[1], panel_id: args[2], part: args[3] });
            if (/onboarding_sync_state/.test(sql)) state.saved = { ok: args[1], message: args[2] };
            return [{ affectedRows: 1 }];
        },
    };
}

test('a sync end to end: keeps theirs, writes ours, records them; a second run changes nothing', async (t) => {
    const remote = {
        enabled: true, mode: 1, default_channel_ids: ['900'],
        prompts: [{ id: 'T1', type: 0, title: 'Their question', single_select: false, required: false, in_onboarding: true, options: [{ id: 'TO', title: 'Them', description: null, emoji: null, role_ids: ['1'], channel_ids: [] }] }],
    };
    const puts = [];
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const ok = (b) => ({ status: 200, text: async () => JSON.stringify(b) });
        if (/\/onboarding$/.test(url) && init.method === 'PUT') { const b = JSON.parse(init.body); puts.push(b); remote.prompts = b.prompts.map((p) => ({ ...p, options: p.options.map((o) => ({ ...o, emoji: o.emoji_id || o.emoji_name ? { id: o.emoji_id, name: o.emoji_name, animated: o.emoji_animated } : null })) })); return ok(remote); }
        if (/\/onboarding$/.test(url)) return ok(remote);
        if (/\/members\//.test(url)) return ok({ roles: ['500'] });
        return ok({ roles: [role(G, '@everyone', { position: 0 }), role('500', 'Bot', { position: 20 }), role('201', 'Fortnite'), role('202', 'Minecraft')] });
    });
    const db = fakeDb({ panels: [{ id: 7, panel_name: 'Games', panel_mode: 'normal', onboarding_sync: 1 }, { id: 8, panel_name: 'Off', onboarding_sync: 0 }], maps: [{ panel_id: 7, role_id: '201', emoji_id: '🪂', label: null, min_level: 0 }, { panel_id: 7, role_id: '202', emoji_id: null, label: 'MC', min_level: 0 }] });
    const quiet = { info() {}, warn() {}, error() {} };
    const r1 = await syncGuildOnboarding(G, { db, bot: { token: 't', botId: BOT }, log: quiet, gate: new Set() });
    assert.equal(r1.ok, true); assert.equal(r1.changed, true);
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].prompts.map((p) => p.title), ['Their question', 'Games']);
    assert.deepEqual(puts[0].default_channel_ids, ['900'], 'default channels untouched');
    assert.equal(puts[0].enabled, true, 'enabled untouched');
    assert.equal(db.state.owned.length, 1);
    const r2 = await syncGuildOnboarding(G, { db, bot: { token: 't', botId: BOT }, log: quiet, gate: new Set() });
    assert.equal(r2.changed, false); assert.equal(puts.length, 1, 'no second PUT');
    // switched off: our question goes, theirs stays
    db.state.owned = db.state.owned.map((o) => ({ ...o }));
    const db2 = fakeDb({ panels: [{ id: 7, panel_name: 'Games', onboarding_sync: 0 }], maps: [], owned: db.state.owned });
    await syncGuildOnboarding(G, { db: db2, bot: { token: 't', botId: BOT }, log: quiet, gate: new Set() });
    assert.deepEqual(puts[1].prompts.map((p) => p.title), ['Their question']);
    assert.equal(db2.state.owned.length, 0);
});

test('a refusal whose retry comes back to what Discord holds writes nothing and says up to date', async (t) => {
    const remote = { enabled: true, mode: 1, default_channel_ids: [], prompts: [{ id: 'Q1', type: 0, title: 'Games', single_select: false, required: false, in_onboarding: true, options: [{ id: 'O1', title: 'Fortnite', description: null, emoji: null, role_ids: ['201'], channel_ids: [] }] }] };
    let puts = 0;
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const ok = (b, status = 200) => ({ status, text: async () => JSON.stringify(b) });
        if (/\/onboarding$/.test(url) && init.method === 'PUT') { puts++; return ok({ code: 50035, errors: { prompts: { 0: { options: { 0: { emoji: { _errors: [{ code: 'INVALID_EMOJI' }] } } } } } } }, 400); }
        if (/\/onboarding$/.test(url)) return ok(remote);
        if (/\/members\//.test(url)) return ok({ roles: ['500'] });
        return ok({ roles: [role('500', 'Bot', { position: 20 }), role('201', 'Fortnite')], emojis: [] });
    });
    const db = fakeDb({ panels: [{ id: 7, panel_name: 'Games', panel_mode: 'normal', onboarding_sync: 1 }], maps: [{ panel_id: 7, role_id: '201', emoji_id: '🎮', label: null, min_level: 0 }], owned: [{ prompt_id: 'Q1', panel_id: 7, part: 0 }] });
    const r = await syncGuildOnboarding(G, { db, bot: { token: 't', botId: BOT }, log: { info() {}, warn() {}, error() {} }, gate: new Set() });
    assert.equal(puts, 1, 'one try with the emoji, none without it');
    assert.equal(r.changed, false);
    assert.match(r.message, /up to date/);
});

test('wiring: switch on the panel card, API route, re-sync after panel changes, reconcile in the bot', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(read('dashboard/views/partials/manage/reaction-roles.ejs'), /data-onb-panel="<%= panel\.id %>"/);
    assert.match(read('dashboard/routes/api/features/reactionRoles.js'), /router\.post\('\/panels\/:panelId\/onboarding'/);
    assert.match(read('dashboard/routes/features/reaction-roles.js'), /scheduleOnboardingSync\(guildId\)/);
    assert.match(read('index.js'), /startOnboardingReconcile\(\);/);
});
