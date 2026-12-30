import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pool from '../utils/db.js';

/*
 * The "settings changed" cards of message threats, AI moderation, the AI second opinion and NSFW avatars printed the names of
 * database columns ("esc enabled, esc action, everyone strict"). They say it in the words of the settings page now, and from what
 * to what (core/setting-changes.js). The database is a small stand-in that also holds the logging settings, so the test sees the
 * cards that would be posted.
 */
const G = '100000000000000001';
const LOG = '100000000000000400';
const STAFF = '100000000000000021';
const state = { phishing_config: null, join_gate_config: null, posts: [] };

const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    const table = q.match(/(?:FROM|INTO) (phishing_config|join_gate_config)/)?.[1];
    if (table && /^SELECT \*/.test(q)) return [state[table] ? [{ ...state[table] }] : [], []];
    if (table && /^INSERT INTO/.test(q)) {
        const cols = q.match(/\(([^)]*)\) VALUES/)[1].split(', ');
        const marks = q.match(/VALUES \(([^)]*)\)/)[1].split(', ');
        const given = [...p];
        const next = { enabled: 1, ...state[table] };
        cols.forEach((c, i) => { const v = marks[i] === '?' ? given.shift() : 0; if (c !== 'enabled' || !state[table]) next[c] = v; });
        state[table] = next;
        return [{ affectedRows: 1 }, []];
    }
    if (/information_schema\.columns/.test(q)) return [[{ 1: 1 }], []];
    if (/FROM logging_config/.test(q)) return [[{ guild_id: G, enabled: 1, log_channel_id: LOG, enabled_events: '["automod","join-gate"]', events_saved_at: new Date('2026-12-01') }], []];
    return [[], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { PHISHING_SETTINGS, NSFW_AVATAR_SETTINGS, NOT_A_SETTING, changeText, settingName } = await import('../core/setting-changes.js');
const { SETTING_COLUMNS, cleanSettingsPatch, settingsFrom } = await import('../core/message-threat-logic.js');
const { cleanAiPatch, aiSettingsFrom } = await import('../core/ai-judge-logic.js');
const { cleanNsfwPatch, avatarSettingsFrom } = await import('../core/nsfw-logic.js');
const { configFrom, ACTIONS, ACTION_LABEL, CATEGORIES } = await import('../core/ai-moderation-logic.js');
const { AUTO_ACTION_LABEL, WAVE_GUARD_LABEL } = await import('../core/auto-escalation-logic.js');
const threats = await import('../core/message-threats.js');
const judge = await import('../core/ai-judge.js');
const moderation = await import('../core/ai-moderation.js');
const nsfw = await import('../core/nsfw-protection.js');

const log = { id: LOG, guildId: G, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), send: async (m) => { state.posts.push(m.embeds[0].data); return { id: '1' }; } };
const guild = { id: G, name: 'Test', channels: { cache: new Map([[LOG, log]]), fetch: async () => log }, members: { me: { permissions: { has: () => true } } } };
global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };

/** The cards one save posts, as text. */
async function cards(save) {
    state.posts.length = 0;
    const out = await save();
    assert.equal(out.ok, true, out.error);
    await new Promise((r) => setTimeout(r, 40));
    return state.posts.map((e) => `${e.title}\n${e.description}\n${(e.fields || []).map((f) => `${f.name}: ${f.value}`).join('\n')}`);
}

const ALL = [...PHISHING_SETTINGS, ...NSFW_AVATAR_SETTINGS];
const rowsOf = (sections) => Object.assign({}, ...sections.map((s) => (s.json ? { [s.json]: true } : s.rows)));

test('every column the four features save has a label', () => {
    const named = rowsOf(ALL);
    // The names of columns in the text of the functions that check or save them: a new setting has to be written there.
    const inCode = (fn, re, prefix = '') => [...String(fn).matchAll(re)].map((m) => prefix + m[1]);
    const saved = [
        ...Object.keys(SETTING_COLUMNS),
        ...inCode(cleanAiPatch, /'(ai_\w+)'/g),
        ...inCode(moderation.saveConfig, /\b(ai_mod_\w+)/g),
        ...['nsfw_avatar_', 'nsfw_img_'].flatMap((prefix) => inCode(cleanNsfwPatch, /\$\{prefix\}(\w+)/g, prefix)),
        ...inCode(cleanNsfwPatch, /\b(nsfw_\w+)\s*=/g),
    ];
    assert.ok(new Set(saved).size > 60, `${new Set(saved).size} columns`);
    assert.deepEqual([...new Set(saved)].filter((c) => !named[c] && !NOT_A_SETTING[c]), []);
    assert.deepEqual(Object.keys(named).filter((c) => !saved.includes(c)), [], 'labels for something nobody can save');
});

test('headings, labels and choices are those of the settings page', () => {
    const page = Object.fromEntries([...new Set(ALL.map((s) => s.page))].map((p) => [p, fs.readFileSync(path.join(import.meta.dirname, `../dashboard/views/partials/manage/${p}.ejs`), 'utf8')]));
    const missing = [];
    for (const { page: p, title, rows, json } of ALL) {
        if (!new RegExp(`cf-section-title"[^>]*>${title.replace(/[()?]/g, '\\$&')}<`).test(page[p])) missing.push(`${p}: ${title}`);
        for (const [label] of json ? [] : Object.values(rows)) if (!page[p].includes(`>${label}<`)) missing.push(`${p}: ${label}`);
    }
    assert.deepEqual(missing, []);
    // Words of a choice are on the page, or the page has them from the same list.
    const lists = [ACTION_LABEL, AUTO_ACTION_LABEL, WAVE_GUARD_LABEL].flatMap((l) => Object.values(l));
    const rows = rowsOf(ALL);
    for (const [column, kind] of Object.entries(SETTING_COLUMNS)) {
        if (!Array.isArray(kind)) continue;
        for (const v of kind) {
            const word = rows[column][1](v, {});
            assert.ok(word !== v && (lists.includes(word) || Object.values(page).some((s) => s.includes(`'${word}'`))), `${column} ${v}: ${word}`);
        }
    }
    for (const c of CATEGORIES) assert.ok(PHISHING_SETTINGS.find((s) => s.json).rows[c], c);
    for (const a of ACTIONS) assert.ok(ACTION_LABEL[a], a);
});

test('what counts while nothing is saved is what the code works with', () => {
    const unsaved = (sections) => Object.fromEntries(Object.entries(rowsOf(sections)).filter(([, r]) => r[2] != null).map(([c, r]) => [c, r[2]]));
    const [mine, avatars] = [unsaved(PHISHING_SETTINGS), unsaved(NSFW_AVATAR_SETTINGS)];
    assert.deepEqual(settingsFrom(mine), settingsFrom({ esc_multichannel_enabled: 0, esc_wave_enabled: 0 }), 'a row with the newest columns');
    assert.deepEqual(aiSettingsFrom(mine), aiSettingsFrom({}));
    assert.deepEqual(configFrom(mine), configFrom({}));
    assert.deepEqual(avatarSettingsFrom(avatars), avatarSettingsFrom({}));
});

test('the text: under the heading of the page, from what to what, and only what is different', () => {
    const text = (before, values) => changeText(PHISHING_SETTINGS, before, values);
    assert.equal(text(null, { esc_enabled: 1, esc_action: 'flag', everyone_strict: 0, obf_timeout_minutes: 1 }),
        '**Obfuscated-URL "fake support" scam**\nTimeout length: 1440 minutes, now 1 minute\n'
        + '**AutoMod escalation**\nEscalate AutoMod hits: off, now on\nAction: Ban (delete last hour), now Flag (Ban / Dismiss card)');
    assert.equal(text({ esc_enabled: 1, threat_channel_id: LOG }, { esc_enabled: 1, threat_channel_id: LOG }), '');
    assert.equal(text({ threat_channel_id: LOG, everyone_timeout_minutes: 60 }, { threat_channel_id: null, everyone_timeout_minutes: 0, everyone_allowed_roles: '["100000000000000031"]', review_ping_users: '["100000000000000021"]' }),
        `**Where evidence is posted**\nEvidence channel: <#${LOG}>, now none\nPing on review alerts: members: none, now <@100000000000000021>\n`
        + '**Anti-everyone**\nThen time out for: 60 minutes, now no timeout\nAllowed roles: none, now <@&100000000000000031>');
    // AI moderation follows phishing detection until it is chosen; its categories are one column.
    assert.equal(text({ enabled: 1 }, { ai_mod_enabled: 0, ai_mod_min_confidence: 0.8 }), '**General**\nCheck messages with AI moderation: on, now off\nConfidence bar: 70%, now 80%');
    assert.equal(text({ ai_mod_actions: '{"scam":"timeout","raid":"ban"}' }, { ai_mod_actions: '{"scam":"ban"}' }),
        '**What happens for each category**\nScam / phishing: Delete + timeout, now Ban\nRaid coordination: Ban, now Log + mod card');
    assert.equal(settingName(PHISHING_SETTINGS, 'qr_timeout_minutes'), '"Timeout length" (QR codes in images)');
    assert.equal(cleanSettingsPatch({ qr_timeout_minutes: 0 }).error, '"Timeout length" (QR codes in images) must be from 1 to 40320 minutes.');
});

test('the four cards, as they are posted', async () => {
    const by = `By: <@${STAFF}>`;
    assert.deepEqual(await cards(() => threats.saveSettings(guild, { esc_enabled: true, everyone_strict: true }, STAFF)),
        [`⚙️ Message Threat Settings Changed\n**Anti-everyone**\nStrict mode: off, now on\n**AutoMod escalation**\nEscalate AutoMod hits: off, now on\n${by}`]);
    assert.deepEqual(await cards(() => threats.saveSettings(guild, { esc_enabled: true }, STAFF)), [], 'the same again: no card');
    assert.deepEqual(await cards(() => judge.saveSettings(guild, { ai_text_mode: 'act', ai_text_confidence: 0.9 }, STAFF)),
        [`⚙️ AI Second Opinion Settings Changed\n**AI second opinion**\nScam text: Off, now Act\nScam text: act at confidence (%): 85%, now 90%\n${by}`]);
    assert.deepEqual(await cards(() => moderation.saveConfig(guild, { scanImages: false, shareNetwork: true, actions: { scam: 'timeout' } }, STAFF)),
        [`⚙️ AI Moderation Settings Changed\n**General**\nRead text in images: on, now off\n**What happens for each category**\nScam / phishing: Log + mod card, now Delete + timeout\n${by}`]);
    assert.deepEqual(await cards(() => nsfw.saveSettings(guild, 'avatar', { enabled: true, action: 'flag', act: 0.95 }, STAFF)),
        [`⚙️ NSFW Avatar Settings Changed\n**Avatars**\nCheck avatars: off, now on\nWhen both models agree: Log only and review, now Flag with role\nAct threshold: 0.90, now 0.95\n${by}`]);
    const image = await cards(() => nsfw.saveSettings(guild, 'image', { enabled: true }, STAFF));
    assert.match(image[0], /^⚙️ Message Threat Settings Changed\n\*\*Chat images\*\*\nCheck images posted in chat: off, now on\n/);
});

test('/link-filter threats answers in the same words', async () => {
    const { execute } = await import('../commands/tools/link-filter-threats-handler.js');
    const answers = [];
    const run = async (sub, opts) => {
        const get = (n) => opts[n] ?? null;
        await execute({
            guild: { ...guild, ownerId: STAFF, members: { ...guild.members, cache: new Map(), fetch: async () => ({ id: STAFF, permissions: { has: () => true }, roles: { cache: new Map() } }) } },
            user: { id: STAFF }, reply: async (m) => { answers.push(m); }, editReply: async (m) => { answers.push(m); },
            options: { getSubcommand: () => sub, getBoolean: get, getInteger: get, getNumber: get, getString: get, getChannel: get, getRole: get },
        });
        return answers.at(-1).content;
    };
    assert.equal(await run('qr', { strict: true, action: 'flag' }), '**QR codes in images**\nRemove every QR code: off, now on\nAction: Delete message, now Flag (Ban / Dismiss card)\nEverything else is on the dashboard: Message threats.');
    assert.equal(await run('qr', { strict: true }), 'QR codes: nothing is different from before.\nEverything else is on the dashboard: Message threats.');
    assert.equal(await run('nsfw-images', { 'timeout-minutes': 30 }), '**Chat images**\nTimeout length: 60 minutes, now 30 minutes\nEverything else is on the dashboard: NSFW protection.');
    assert.deepEqual(answers.at(-1).allowedMentions, { parse: [] });
});
