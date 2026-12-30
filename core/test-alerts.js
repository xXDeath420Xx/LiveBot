/*
 * "Send a test alert" on the protection pages, and /server test-alert.
 *
 * The sample cannot look different from a real alert or go somewhere else, because it is posted by the function that posts the
 * real one, with the server's saved settings and made-up data. Only the server that function gets is wrapped (testView):
 * whatever it posts has "This is a test" above it, its buttons are switched off, nobody is pinged, and where it arrived (or
 * why not) is remembered. No detection is recorded, nobody is acted on and no DM is sent.
 *
 *   sendTest(guild, 'raid', { by, channel })   -> { ok, warn, text }: what to tell whoever pressed the button
 *
 * A new protection with an alert channel gets an entry in TESTS and a row on its page (partials/kit/_test-alert.ejs).
 */
import { MessageFlags } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { postProblem, standInChannelIds } from './protection-alert.js';

const LINK = 'https://example.com/free-nitro';
const row = async (table, guildId) => (await pool.execute(`SELECT * FROM ${table} WHERE guild_id = ?`, [guildId]))[0][0] ?? null;

/**
 * name      as on its page
 * load      its settings, null when nobody ever saved any
 * field     the setting the page's channel select saves; also: other channels its alerts use after that one
 * standIn   without a channel (or when the bot cannot post there) the mod log or server log is told (core/protection-alert.js)
 * log       it also goes to the server log, under this event of the Logging page
 * on        is it switched on
 * post      post the sample; `v` is { guild, who, channel, line, by }, `cfg` the settings (never null). With `log` it returns
 *           the log's post
 */
export const TESTS = Object.freeze({
    raid: {
        name: 'Raid detection', load: (id) => row('raid_detection_config', id), field: 'alert_channel_id', standIn: true,
        post: async (v, cfg) => {
            const { default: Raid } = await import('./raid-detection-manager.js');
            const joins = [2, 5, 9].map((accountAgeHours) => ({ userId: v.who.id, accountAgeHours }));
            await Raid.prototype.sendRaidAlert(v.guild, { action: 'alert', join_timeframe_seconds: 10, ...cfg }, joins, joins.length, 0,
                { muted: 3, kicked: 3, banned: 3, purged: 0, failed: 0, held: 0 });
        },
    },
    lockdown: {
        name: 'Raid lockdown', load: (id) => row('raid_detection_config', id), field: 'alert_channel_id', log: 'Moderation actions', on: () => true,   // can be started at any time
        post: async (v, cfg) => {
            const { announceStart } = await import('./raid-lockdown.js');
            const { lockdownSettings } = await import('./raid-lockdown-logic.js');
            const s = lockdownSettings(cfg);
            return announceStart(v.guild, cfg, {
                id: 0, action: s.lockdownAction, trigger_kind: 'manual', started_by: v.by, reason: 'A test of the alert', ends_at: new Date(Date.now() + s.lockdownDurationMinutes * 60_000),
            }, { incidentNote: 'Not changed', locked: [], lockProblems: [] }, v.line);
        },
    },
    selfbot: {
        name: 'Self-bot detection', load: (id) => row('selfbot_detection_config', id), field: 'alert_channel_id', standIn: true,
        post: async (v, cfg) => {
            const { default: Selfbot } = await import('./selfbot-detection-manager.js');
            await Selfbot.prototype.sendAlert(v.guild, cfg, v.who, [{ type: 'message_burst', confidence: 90, evidence: { messageCount: 12, windowMs: 2000 } }], 90, 0, { purged: 0 });
        },
    },
    spam: {
        name: 'Adaptive spam detection', load: (id) => row('adaptive_spam_config', id), field: 'alert_channel_id', standIn: true,
        post: async (v, cfg) => {
            const { default: Spam } = await import('./adaptive-spam-manager.js');
            await Spam.prototype.sendSpamAlert.call({ getOrCreateProfile: async () => ({ total_violations: 2 }) }, v.guild, cfg, v.who, 85);
        },
    },
    invites: {
        name: 'Invite filter', load: (id) => row('invite_filter_config', id), field: 'log_channel_id', on: (cfg) => !!Number(cfg.enabled ?? 1),   // on unless switched off
        post: async (v, cfg) => {
            const { postInviteCard } = await import('../events/inviteLinkFilter.js');
            await postInviteCard(v.guild, { action: 'delete_warn', ...cfg }, { user: v.who, channel: v.channel, text: 'Join my server: discord.gg/example' });
        },
    },
    phishing: {
        name: 'Phishing detection', load: (id) => row('phishing_config', id), field: 'alert_channel_id', also: ['threat_channel_id'], standIn: true,
        post: async (v, cfg) => {
            const { sendPhishingAlert } = await import('./phishing-detection-manager.js');
            await sendPhishingAlert(v.guild, cfg, { user: v.who, channel: v.channel, action: cfg.action || 'delete', domain: 'example.com', url: LINK });
        },
    },
    threats: {
        name: 'Message threats', load: (id) => row('phishing_config', id), field: 'threat_channel_id', also: ['alert_channel_id'], standIn: true,
        on: (cfg) => !!(cfg.obf_enabled || cfg.everyone_enabled || cfg.qr_enabled || cfg.ocr_rules_enabled || cfg.esc_enabled || cfg.nsfw_img_enabled || Number(cfg.ai_mod_enabled ?? cfg.enabled)),
        post: async (v, cfg) => {
            const { postCard } = await import('./message-threats.js');
            const { settingsFrom } = await import('./message-threat-logic.js');
            await postCard(v.guild, settingsFrom(cfg), {
                source: 'obfuscated_url', outcome: 'review', user: v.who, member: v.guild.members.me, channel: v.channel, content: `Need help? Open a ticket: ${LINK}`,
                reasons: ['a link written so that filters cannot read it', 'support wording'], score: 60, links: ['example.com'], buttons: true,
            });
        },
    },
    globalban: {
        name: 'Global ban protection', load: (id) => row('global_ban_config', id), field: 'alert_channel_id', standIn: true,
        post: async (v, cfg) => {
            const { default: GlobalBan } = await import('./global-ban-manager.js');
            await GlobalBan.prototype.sendAlert(v.guild, v.who, { severity: 'high', category: 'scam', entryId: 0 }, 'alert', cfg, { decision: { confidence: 85, why: 'confirmed by several servers' } });
        },
    },
    antinuke: {
        name: 'Anti-nuke', load: (id) => row('anti_nuke_config', id), field: 'alert_channel_id', log: 'Bot AutoMod actions', dmsOwner: (cfg) => !!Number(cfg.notify_owner ?? 1),
        post: async (v, cfg) => {
            const { default: AntiNuke } = await import('./anti-nuke-manager.js');
            const { normaliseNukeAction } = await import('./anti-nuke-action.js');
            const setup = { ...cfg, action_on_trigger: normaliseNukeAction(cfg.action_on_trigger ?? 'strip'), notify_owner: 0 };
            return AntiNuke.prototype._sendAlert(v.guild, v.who, 'channel deletion', 3, setup, { done: ['Nothing, this is a test'], problems: [], lockdown: null }, v.line);
        },
    },
    links: {
        name: 'Link filter', load: (id) => row('link_policy_config', id), field: 'review_channel_id', also: ['log_channel_id'],
        post: async (v, cfg) => {
            const { postCard } = await import('./link-filter.js');
            await postCard({ guild: v.guild, author: v.who, channel: v.channel, content: `Have a look: ${LINK}` }, { domain: 'example.com', category: 'unknown' }, cfg, { decisionId: 0, deleted: false });
        },
    },
    commission: {
        name: 'Commission filter', load: (id) => row('commission_spam_config', id), field: 'log_channel_id', also: ['review_channel_id'],
        post: async (v, cfg) => {
            const { postRemovalCard } = await import('./commission-spam-filter.js');
            const content = 'Commissions open, DM me for prices';
            await postRemovalCard({ guild: v.guild, author: v.who, channel: v.channel }, { via: 'phrase' }, 'commissions open', cfg, { content }, 0);
        },
    },
    words: {
        name: 'Filtered words', load: async (id) => (await import('./word-filter.js')).loadRule(id), field: 'flagChannelId', on: (rule) => !!rule.enabled,
        post: async (v, rule) => {
            const { sendCard } = await import('./word-filter.js');
            await sendCard(v.guild, { pingRoleIds: [], ...rule }, {
                user: v.who, member: v.guild.members.me, channel: v.channel, entry: 'example', hits: 1, samples: ['An example message'], removed: true, record: 'No previous infractions', detectionId: 0,
            });
        },
    },
    joingate: {
        name: 'Account age gate', load: (id) => row('join_gate_config', id), field: 'log_channel_id', also: ['review_channel_id'], on: (cfg) => !!Number(cfg.age_gate_enabled),
        post: async (v, cfg) => {
            const { announce } = await import('./join-gate.js');
            await announce(v.guild, cfg, v.who, 'kicked', 3 * 3_600_000, true);
        },
    },
    dmreports: {
        name: 'Scam DM reports', load: (id) => row('join_gate_config', id), field: 'dm_report_channel_id', also: ['log_channel_id'], on: (cfg) => !!Number(cfg.dm_report_enabled),
        post: async (v) => {
            const { deliverReport } = await import('./dm-spam-reports.js');
            await deliverReport({
                reportId: 0, reporter: v.who, reported: v.who, guildId: v.guild.id, preview: `Free nitro, claim it here: ${LINK}`, joinDelta: 90,
                client: { guilds: { cache: new Map([[v.guild.id, v.guild]]) } },
            });
        },
    },
});

/** A row of buttons, switched off. */
const switchedOff = (component) => {
    const json = component?.toJSON?.() ?? component;
    return { ...json, components: (json.components || []).map((c) => ({ ...c, disabled: true })) };
};

/**
 * The server as the alert code sees it. `posts` fills with { channelId, ok, error } for everything it posts.
 * @param {import('discord.js').Guild} guild
 * @param {string} line  goes above every post
 */
export function testView(guild, line) {
    const posts = [];
    const read = (target, key) => { const v = Reflect.get(target, key, target); return typeof v === 'function' ? v.bind(target) : v; };
    const send = async (channel, payload) => {
        const v2 = !!(Number(payload.flags ?? 0) & MessageFlags.IsComponentsV2);
        const marked = JSON.stringify(payload.embeds?.map((e) => e.toJSON?.() ?? e) ?? payload.components ?? '').includes(JSON.stringify(line).slice(1, -1));
        const out = { ...payload, allowedMentions: { parse: [] } };
        if (!v2) out.components = (payload.components || []).map(switchedOff);
        if (!marked) {
            if (v2) out.components = [{ type: 10, content: line }, ...(payload.components || [])];
            else out.content = [line, payload.content].filter(Boolean).join('\n').slice(0, 2000);
        }
        try {
            const sent = await channel.send(out);
            posts.push({ channelId: channel.id, ok: true });
            return sent;
        } catch (err) {
            posts.push({ channelId: channel.id, ok: false, error: err.message });
            throw err;
        }
    };
    const wrap = (channel) => channel && new Proxy(channel, { get: (t, key) => (key === 'send' ? (payload) => send(t, payload) : read(t, key)) });
    const { cache } = guild.channels;
    const channels = {
        cache: { get: (id) => wrap(cache.get(id)), has: (id) => cache.has(id), find: (fn) => wrap(cache.find(fn)) },
        fetch: async (id) => wrap(await guild.channels.fetch(id)),
    };
    return { view: new Proxy(guild, { get: (t, key) => (key === 'channels' ? channels : read(t, key)) }), posts };
}

/**
 * Post a sample alert and say what became of it.
 * @param {import('discord.js').Guild} guild
 * @param {keyof typeof TESTS} key
 * @param {{ by:string, channel?:string|null }} p  by: who asked (user id); channel: what the page's select shows, when it was pressed there
 * @returns {Promise<{ ok:boolean, warn?:boolean, text:string }>} ok: it arrived; warn: but something needs their attention
 */
export async function sendTest(guild, key, { by, channel } = {}) {
    const test = TESTS[key];
    if (!test) return { ok: false, text: 'There is no test for that.' };
    const cfg = (await test.load(guild.id)) ?? {};
    if (channel !== undefined && String(channel || '') !== String(cfg[test.field] || '')) {
        return { ok: false, text: 'You picked another channel and have not saved it yet. Save first, then send the test.' };
    }
    const chosen = [...new Set([test.field, ...(test.also || [])].map((f) => cfg[f]).filter(Boolean).map(String))];
    const nameOf = (id) => `#${guild.channels.cache.get(id)?.name ?? 'deleted-channel'}`;
    const wrong = chosen.map((id) => ({ id, why: postProblem(guild, guild.channels.cache.get(id)) })).filter((c) => c.why);

    const line = `**This is a test** sent by <@${by}>. Nothing happened, and any buttons are switched off.`;
    const { view, posts } = testView(guild, line);
    const somewhere = chosen.find((id) => !wrong.some((w) => w.id === id)) ?? guild.channels.cache.find((c) => c.isTextBased?.())?.id;
    let logged;
    try {
        logged = await test.post({ guild: view, who: guild.client.user, channel: guild.channels.cache.get(somewhere) ?? 'a channel', line, by }, cfg);
    } catch (err) {
        if (!posts.some((p) => !p.ok)) { logger.warn(`[TestAlerts] ${key} in ${guild.id}: ${err.message}`); posts.push({ channelId: null, ok: false, error: err.message }); }
    }

    const arrived = [...new Set([...posts.filter((p) => p.ok).map((p) => p.channelId), logged?.channelId].filter(Boolean))];
    const refused = posts.find((p) => !p.ok);
    const first = chosen[0];
    const broken = wrong.find((w) => w.id === first);
    const off = !(test.on ? test.on(cfg) : Number(cfg.enabled));
    const said = [arrived.length ? `Sent to ${arrived.map(nameOf).join(' and ')}.` : 'It could not be sent.'];
    if (refused) said.push(`Discord refused it${refused.channelId ? ` in ${nameOf(refused.channelId)}` : ''}: ${refused.error}.`);
    if (broken) said.push(guild.channels.cache.has(first) ? `You chose ${nameOf(first)}, but ${broken.why}.` : 'The channel you chose no longer exists.');
    if (test.log && !logged && !arrived.includes(first)) {
        said.push(`The server log does not take it either: it is off, has no channel, or "${test.log}" is not ticked on the Logging page.`);
    }
    if (!first && arrived.length && test.standIn) said.push('No alert channel is chosen, so alerts go to your mod log or server log.');
    if (!first && !arrived.length) said.push('No channel is chosen for it.');
    if (!arrived.length && !refused && test.standIn && !(await standInChannelIds(guild.id)).length) said.push('The server has no mod log or server log to use instead.');
    if (test.dmsOwner?.(cfg)) said.push('The server owner gets a real one by DM too.');
    if (off) said.push(`${test.name} is switched off, so real alerts will not come.`);
    return { ok: arrived.length > 0, warn: !!(broken || refused || off), text: said.join(' ') };
}

export default { TESTS, testView, sendTest };
