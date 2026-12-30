/*
 * What a "settings changed" card in the server log says: "Action: Flag (Ban / Dismiss card), now Timeout", in the words of the
 * settings page, under the heading of its section there. Pure.
 *
 *   changeText(PHISHING_SETTINGS, before, values)     before: the server's row (or null), values: { column: value } to be saved
 *
 * A setting that can be saved and has no label here fails tests/setting-changes.test.js, and so does a label that is not on the page:
 * a column name never ends up in Discord.
 */
import { ACTION_LABEL as AI_ACTION, CATEGORY_LABEL } from './ai-moderation-logic.js';
import { AUTO_ACTION_LABEL, WAVE_GUARD_LABEL } from './auto-escalation-logic.js';

// ── how a value is written ───────────────────────────────────────────────────

const onOff = (v) => (Number(v) ? 'on' : 'off');
const words = (labels) => (v) => labels[v] ?? String(v);
const amount = (unit) => (v) => `${Number(v)} ${Number(v) === 1 ? unit.replace(/s$/, '') : unit}`;
const percent = (v) => `${Math.round(Number(v) * 100)}%`;
const score = (v) => Number(v).toFixed(2);
const channel = (v) => (v ? `<#${v}>` : 'none');
const list = (v) => { try { const ids = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(ids) ? ids : []; } catch { return []; } };
/** Roles or people as mentions; in an embed they ping nobody. */
const mentions = (mark) => (v) => list(v).map((id) => `<@${mark}${id}>`).join(' ') || 'none';

const THREAT_ACTION = { ban: 'Ban (delete last hour)', timeout: 'Timeout', delete: 'Delete message', flag: 'Flag (Ban / Dismiss card)', log: 'Log only' };
const MARK_ACTION = { off: 'Do nothing', alert: 'Alert staff', delete: 'Delete', timeout: 'Delete and timeout' };
const AI_MODE = { off: 'Off', advise: 'Advise', act: 'Act' };

// ── the settings: column: [label on the page, how a value is written, what counts while nothing is saved] ────

/** phishing_config, by the page and the section they are on. */
export const PHISHING_SETTINGS = Object.freeze([
    { page: 'message-threats', title: 'Where evidence is posted', rows: {
        threat_channel_id: ['Evidence channel', channel, null],
        review_ping_roles: ['Ping on review alerts: roles', mentions('&'), null],
        review_ping_users: ['Ping on review alerts: members', mentions(''), null],
    } },
    { page: 'message-threats', title: 'Obfuscated-URL "fake support" scam', rows: {
        obf_enabled: ['Check messages for the scam', onOff, 0],
        obf_action: ['Action', words(THREAT_ACTION), 'ban'],
        obf_timeout_minutes: ['Timeout length', amount('minutes'), 1440],
        obf_review_alerts: ['Review alerts', onOff, 0],
    } },
    { page: 'message-threats', title: 'Anti-everyone', rows: {
        everyone_enabled: ['Delete unauthorised @everyone and @here pings', onOff, 0],
        everyone_timeout_minutes: ['Then time out for', (v) => (Number(v) ? amount('minutes')(v) : 'no timeout'), 60],
        everyone_strict: ['Strict mode', onOff, 0],
        everyone_webhooks: ['Webhooks that ping @everyone', words({ log: 'Log them', delete: 'Delete the message', ignore: 'Ignore' }), 'log'],
        everyone_allowed_roles: ['Allowed roles', mentions('&'), null],
    } },
    { page: 'message-threats', title: 'AutoMod escalation', rows: {
        esc_enabled: ['Escalate AutoMod hits', onOff, 0],
        esc_action: ['Action', words(THREAT_ACTION), 'ban'],
        esc_review_alerts: ['Review alerts for weaker hits', onOff, 0],
        esc_rule_ids: ['AutoMod rules in this server', (v) => `${list(v).length} enforced`, null],
    } },
    { page: 'message-threats', title: 'QR codes in images', rows: {
        qr_enabled: ['Decode QR codes in posted images', onOff, 0],
        qr_strict: ['Remove every QR code', onOff, 0],
        qr_action: ['Action', words(THREAT_ACTION), 'delete'],
        qr_timeout_minutes: ['Timeout length', amount('minutes'), 1440],
    } },
    { page: 'message-threats', title: 'Image-text rules', rows: {
        ocr_rules_enabled: ['Run my image-text rules', onOff, 0],
        ocr_timeout_minutes: ['Timeout length', amount('minutes'), 1440],
    } },
    { page: 'message-threats', title: 'Scam wording alert', rows: {
        scam_words_alert: ['Alert on scam wording', onOff, 1],
    } },
    { page: 'nsfw-protection', title: 'Chat images', rows: {
        nsfw_img_enabled: ['Check images posted in chat', onOff, 0],
        nsfw_img_action: ['Action for chat images', words({ alert: 'Alert staff', delete: 'Delete', timeout: 'Delete and timeout' }), 'alert'],
        nsfw_img_timeout_minutes: ['Timeout length', amount('minutes'), 60],
        nsfw_img_act_threshold: ['Image act threshold', score, 0.9],
        nsfw_img_review_threshold: ['Image review threshold', score, 0.6],
        nsfw_img_daily_cap: ['Daily image scan limit', amount('scans'), 2000],
        nsfw_img_review_alerts: ['Alert cards for borderline images', onOff, 0],
    } },
    { page: 'nsfw-protection', title: 'Pictures Discord marks', rows: {
        discord_marks_explicit: ['Sexual content', words(MARK_ACTION), 'off'],
        discord_marks_gore: ['Blood or violence', words(MARK_ACTION), 'off'],
        discord_marks_self_harm: ['Self-harm', words(MARK_ACTION), 'off'],
    } },
    { page: 'ai-moderation', title: 'General', rows: {
        // Until a server chooses, AI moderation follows phishing detection.
        ai_mod_enabled: ['Check messages with AI moderation', (v, row) => onOff(v ?? row.enabled), null],
        ai_mod_min_confidence: ['Confidence bar', percent, 0.7],
        ai_mod_timeout_minutes: ['Timeout length', amount('minutes'), 60],
        ai_mod_images: ['Read text in images', onOff, 1],
        ai_mod_daily_cap: ['Daily limit', amount('checks'), 400],
    } },
    // One column that holds { category: action }.
    { page: 'ai-moderation', title: 'What happens for each category', json: 'ai_mod_actions',
        rows: Object.fromEntries(Object.entries(CATEGORY_LABEL).map(([id, label]) => [id, [label, words(AI_ACTION), 'log']])) },
    { page: 'ai-moderation', title: 'Act on its own', rows: {
        esc_multichannel_enabled: ['When caught content is posted in several channels', onOff, 0],
        esc_signature_enabled: ['When a message matches a known scam', onOff, 0],
        esc_auto_action: ['Action', words(AUTO_ACTION_LABEL), 'ban'],
        esc_auto_window_seconds: ['Time window', amount('seconds'), 120],
        esc_auto_min_channels: ['Channels needed', amount('channels'), 2],
        esc_auto_timeout_minutes: ['Timeout length', amount('minutes'), 1440],
        esc_auto_daily_cap: ['Daily limit', amount('actions'), 50],
        esc_wave_enabled: ['When several new members post the same thing at once', onOff, 0],
        esc_wave_min_accounts: ['New members needed', amount('members'), 3],
        esc_wave_window_seconds: ['Posted within', (v) => amount('minutes')(Math.round(Number(v) / 60)), 300],
        esc_wave_join_hours: ['Counts as new for', amount('hours'), 24],
        esc_wave_guard: ['Also calm the channels', words(WAVE_GUARD_LABEL), 'off'],
        esc_wave_guard_minutes: ['Slow mode or lock lasts', amount('minutes'), 10],
        esc_wave_slowmode_seconds: ['Slow mode', amount('seconds'), 30],
    } },
    { page: 'ai-moderation', title: 'Privacy and models', rows: {
        ai_mod_cloud: ['Cloud fallback (Google Gemini)', words({ inherit: 'Same as the AI second opinion setting', allow: 'Allow', deny: 'Never send messages to the cloud' }), 'inherit'],
        ai_mod_use_network: ['Use the network scam list', onOff, 1],
        ai_mod_share_network: ['Share confirmed scams with our other servers', onOff, 1],
    } },
    { page: 'protection-settings', title: 'AI second opinion', rows: {
        ai_avatar_mode: ['Avatar impersonation (near-matches)', words(AI_MODE), 'off'],
        ai_avatar_confidence: ['Act at confidence (%)', percent, 0.85],
        ai_text_mode: ['Scam text', words(AI_MODE), 'off'],
        ai_text_confidence: ['Scam text: act at confidence (%)', percent, 0.85],
        ai_nsfw_advise: ['NSFW third opinion', (v) => (Number(v) ? 'Advise' : 'Off'), 0],
        ai_daily_cap: ['Daily cap', amount('checks a day'), 100],
    } },
]);

/** The NSFW avatar columns of join_gate_config. */
export const NSFW_AVATAR_SETTINGS = Object.freeze([
    { page: 'nsfw-protection', title: 'Avatars', rows: {
        nsfw_avatar_enabled: ['Check avatars', onOff, 0],
        nsfw_avatar_action: ['When both models agree', words({ log: 'Log only and review', flag: 'Flag with role', kick: 'Kick', ban: 'Ban' }), 'log'],
        nsfw_avatar_act_threshold: ['Act threshold', score, 0.9],
        nsfw_avatar_review_threshold: ['Review threshold', score, 0.6],
        nsfw_avatar_daily_cap: ['Daily avatar scan limit', amount('scans'), 1000],
        nsfw_avatar_dm: ['Tell kicked or banned members why by DM', onOff, 1],
    } },
]);

/** Columns that are written with a setting but are none themselves. */
export const NOT_A_SETTING = Object.freeze({
    ai_mod_share_chosen: 'remembers that "Share confirmed scams" was chosen here, so that a later default does not change it',
});

// ── the text ─────────────────────────────────────────────────────────────────

/** "Anti-nuke: off, now on". */
export const changeLine = (label, from, to) => `${label}: ${from}, now ${to}`;

const object = (v) => { try { const o = typeof v === 'string' ? JSON.parse(v) : v; return o && typeof o === 'object' ? o : {}; } catch { return {}; } };

/**
 * What is different, one line for each setting under the heading of its section; '' when nothing is.
 * @param {ReadonlyArray<{ title: string, rows: object, json?: string }>} sections  one of the lists above
 * @param {object|null} before  the server's row before it was saved
 * @param {object} values       the columns that are saved
 */
export function changeText(sections, before, values) {
    const row = before || {};
    return sections.map(({ title, rows, json }) => {
        if (json && !(json in values)) return '';
        const [old, next] = json ? [object(row[json]), object(values[json])] : [row, values];
        const lines = [];
        for (const [column, [label, show, unsaved]] of Object.entries(rows)) {
            if (!json && !(column in next)) continue;
            const from = show(old[column] ?? unsaved, row), to = show(next[column] ?? unsaved, row);
            if (from !== to) lines.push(changeLine(label, from, to));
        }
        return lines.length ? `**${title}**\n${lines.join('\n')}` : '';
    }).filter(Boolean).join('\n');
}

/** What a setting is called in a sentence: "Timeout length" (QR codes in images). */
export function settingName(sections, column) {
    const section = sections.find((s) => !s.json && column in s.rows);
    return section ? `"${section.rows[column][0]}" (${section.title})` : 'This setting';
}

export default { PHISHING_SETTINGS, NSFW_AVATAR_SETTINGS, NOT_A_SETTING, changeLine, changeText, settingName };
