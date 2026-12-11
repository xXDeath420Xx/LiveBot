/*
 * Automation packs (Wave H, gap #23): the reads and writes the pack service uses, over the real stores. Every call carries the
 * signed-in streamer's profile id, so a pack can only read from, and write into, that profile.
 *
 *   createPackSources({ sb, db, prefix? }) → sources for createPackService (service.js)
 *     automations   sb.store (stream_bot_automations)
 *     overlays      the overlay store (box.overlays.ostore; a new overlay gets a new key, kept encrypted as usual)
 *     timers        the profile's own stream bot timers (tokes_timers with profile_id; core/stream-bot/timers.js)
 *     commands      channel bot custom commands (tokes_custom_commands) on the profile's linked Twitch and Kick channels
 *     rewards       read: the live list (box.effects.rewards.list, Wave C); write: a saved definition in import_items, as an import
 *                   saves one (source 'pack'), so "Recreate under CertiFried" on the Import page can make it on Twitch later
 */
import { createTimerStore } from '../timers.js';
import { createImportStore } from '../import/apply.js';
import { isOverlayType, validateConfig } from '../overlays/config.js';
import crypto from 'node:crypto';

export function createPackSources({ sb, db, prefix = 'stream_bot_' } = {}) {
    const timers = createTimerStore({ db });
    const importStore = createImportStore({ db, prefix });
    const ostore = () => sb.overlays?.ostore || null;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];

    async function channelBots(profileId) {
        const channels = (await sb.store.listChannels(profileId)).filter((c) => ['twitch', 'kick'].includes(c.platform))
            .map((c) => ({ platform: c.platform, platformUserId: c.platform_user_id }));
        return importStore.channelBotsFor(channels);
    }

    return {
        isOverlayType,
        channelBots,
        listAutomations: (pid) => sb.store.listAutomations(pid),
        createAutomation: (pid, a) => sb.store.createAutomation(pid, { ...a, enabled: false }),
        updateAutomation: (pid, id, a) => sb.store.updateAutomation(pid, id, { ...a, enabled: false }),

        async listOverlays(pid) { const s = ostore(); return s ? s.list(pid) : []; },
        async createOverlay(pid, { type, name, config }) {
            const s = ostore();
            if (!s) return { ok: false, message: 'Overlays are not loaded on this server right now' };
            if ((await s.count(pid)) >= 30) return { ok: false, message: 'You already have the most overlays allowed (30)' };
            const v = validateConfig(type, config || {});
            const r = await s.create(pid, { type, name, config: v.value });
            return { ok: true, id: r.overlay?.id };
        },
        async updateOverlay(pid, id, { config }) {
            const s = ostore();
            const cur = s ? await s.get(pid, id) : null;
            if (!cur) return false;
            return s.update(pid, id, { config: validateConfig(cur.type, config || {}).value });
        },

        async listTimers(pid) {
            const { own } = await timers.listForProfile(pid, []);
            return own.map((r) => ({ id: Number(r.id), name: r.name || `Timer ${r.id}`, message: r.message || '', extraMessages: (() => { try { return JSON.parse(r.extra_messages || '[]'); } catch { return []; } })(),
                rotation: r.rotation, intervalMin: Number(r.interval_min), onlyLive: !!Number(r.only_live), minChatLines: Number(r.min_chat_lines) || 0,
                platforms: r.platforms || 'all', automationId: r.automation_id == null ? null : Number(r.automation_id),
                onlyCategory: r.only_category || null, onlyCategoryOp: r.only_category_op === 'contains' ? 'contains' : 'eq' }));
        },
        createTimer: (pid, v) => timers.create(pid, { ...v, enabled: false }, 'Pack'),
        async updateTimer(pid, id, v) {
            const own = await timers.getForProfile(pid, id, []);
            if (!own || own.profile_id == null) return false;
            await timers.update(id, { ...v, enabled: false });
            return true;
        },

        async listCommands(pid) {
            const bots = await channelBots(pid);
            if (!bots.length) return [];
            const rows = await q(`SELECT id, channel_id, command_name, response, cooldown, mod_only, broadcaster_only FROM tokes_custom_commands WHERE channel_id IN (?) ORDER BY command_name`, [bots.map((b) => b.id)]);
            return rows.map((r) => ({ id: Number(r.id), channelBotId: Number(r.channel_id), platform: bots.find((b) => b.id === Number(r.channel_id))?.platform || null,
                name: String(r.command_name).toLowerCase(), response: r.response, cooldown: Number(r.cooldown) || 0, modOnly: !!r.mod_only, broadcasterOnly: !!r.broadcaster_only }));
        },
        createCommand: (channelBotId, v) => importStore.insertChannelCommand({ channelId: channelBotId, name: v.name, response: v.response, cooldown: v.cooldown, modOnly: v.modOnly, broadcasterOnly: v.broadcasterOnly, createdBy: 'Pack' }),
        async updateCommand(id, v) {
            await q('UPDATE tokes_custom_commands SET response = ?, cooldown = ?, mod_only = ?, broadcaster_only = ?, is_enabled = 0 WHERE id = ?', [v.response, v.cooldown, v.modOnly ? 1 : 0, v.broadcasterOnly ? 1 : 0, id]);
        },

        async listRewards(profile) {
            const fx = sb.effects;
            if (!fx?.rewards?.list) return [];
            const lists = await fx.rewards.list(profile);
            const out = [];
            for (const p of ['twitch', 'kick']) for (const r of lists?.[p]?.ok ? lists[p].rewards || [] : []) out.push({ ...r, id: `${p}:${r.id}`, platform: p });
            return out;
        },
        async savedRewards(pid) {
            return (await importStore.listItems(pid, { kind: 'reward' })).map((it) => ({ id: it.id, title: it.data?.definition?.title || it.name }));
        },
        async saveReward(pid, r, { replace = false } = {}) {
            const saved = await importStore.listItems(pid, { kind: 'reward' });
            const old = replace ? saved.find((it) => String(it.data?.definition?.title || it.name).toLowerCase() === String(r.title).toLowerCase()) : null;
            const definition = { kind: 'channel_points', twitchId: null, title: r.title, prompt: r.prompt || '', cost: r.cost, costUnit: 'points', enabled: false, userInput: !!r.userInput,
                color: r.color || null, cooldownSeconds: r.cooldownSeconds || 0, maxPerStream: r.maxPerStream || 0, maxPerUserPerStream: r.maxPerUserPerStream || 0, skipQueue: !!r.skipQueue, createdBy: 'a CertiFried pack' };
            const sourceId = old ? old.source_id : `pack:${crypto.randomBytes(6).toString('hex')}`;
            await importStore.upsertItem(pid, { importId: null, source: old ? old.source : 'pack', kind: 'reward', sourceId, name: r.title, status: 'changed', targetKind: 'reward_definition',
                targetRef: old?.target_ref || null, data: { ...(old?.data || {}), definition } });
        },
    };
}

export default { createPackSources };
