/*
 * Stream bot Wave B: moderation depth (2026-11-23, competitor-gap-analysis.md wave B, wave-b-report.md). Module map:
 *
 *   settings.js      the `moderation` profile settings, cleaned            store.js        all SQL (migration 505)
 *   sweep.js         the look-back buffer and Sweep (preview, run, keep sweeping, undo)
 *   lockdown.js      the raid / bot detector and Lockdown (start, end, quiet check)
 *   automod-queue.js held AutoMod messages with Allow / Deny and auto-deny  twitch-mod.js   the Helix calls these need
 *   viewer-rules.js  participation gate, trusted viewers, feature bans     commands.js     !lockdown !sweep !ping !timeout
 *   shared-bans.js   the opt-in shared ban list                            privacy.js      /privacy export and delete
 *   chat-hooks.js    what the channel bot (services/certifried-bot) asks: trusted !permit / !title / !game, the gate for commands
 *
 *   attachModeration(box) → service (box.moderation), called once from core/stream-bot/index.js build(), after wave A.
 *     Wraps feed.publish (every published event feeds the buffer, chat history, lockdown detector, AutoMod queue, shared bans,
 *     sweeps that keep going, and the chat commands), registers the new triggers, and puts the per-viewer rules in front of the
 *     engine's run gate (engine.js passes the event since Wave B). start(): the 15-second lockdown tick and the minute tick that
 *     removes a sweep's temporary blocked term.
 * New triggers (raised by CertiFried itself): "Lockdown started or ended" (mod.lockdown), "Chat was swept" (mod.sweep),
 * "A moderator pinged you" (mod.ping); automod.resolved (not stored) keeps the AutoMod queue in step with Twitch.
 * Nothing here posts to chat except a lockdown notice the streamer switched on and short command answers to the person who typed.
 */
import { settingsOf, cleanModeration, CHAT_LOG_DAYS } from './settings.js';
import { createModStore } from './store.js';
import { createRecentChat, createSweeper } from './sweep.js';
import { createLockdown } from './lockdown.js';
import { createAutomodQueue, normaliseAutomodUpdate } from './automod-queue.js';
import { createTwitchMod, words as twitchWords } from './twitch-mod.js';
import { createViewerRules, isTrusted } from './viewer-rules.js';
import { createSharedBans, cleanMembership, SHARED_PLATFORMS } from './shared-bans.js';
import { parseModCommand, mayRun } from './commands.js';
import { moderateAction } from '../../twitch-moderate.js';

/** EventSub channel.moderate v2 as a stream bot event ('mod.action'): every Twitch moderator action, for the moderation log. */
export function normaliseModerate(subType, e) {
    if (subType !== 'channel.moderate') return null;
    const a = moderateAction(e);
    if (!a) return null;
    return {
        platform: 'twitch', type: 'mod.action', channelId: a.broadcasterId,
        user: a.target ? { id: a.target.id, login: a.target.login, name: a.target.name, roles: [] } : null,
        amount: a.seconds, currency: a.seconds ? 'seconds' : null, message: a.reason || a.detail.message || null,
        metadata: { action: a.action, moderator: a.moderator.name || a.moderator.login, moderatorId: a.moderator.id, sharedFrom: a.sharedFrom, ...a.detail },
        raw: null, occurredAt: new Date(), dedupeKey: e?.moderator_user_id ? `tw:moderate:${a.broadcasterId}:${a.action}:${a.target?.id || ''}:${a.detail.messageId || ''}:${Math.floor(Date.now() / 2000)}` : null,
    };
}

export const MOD_EVENT_TYPES = Object.freeze([
    { type: 'mod.lockdown', label: 'Lockdown started or ended', group: 'Moderation', platforms: ['bot'], fields: ['message'],
        sample: { platform: 'bot', type: 'mod.lockdown', message: 'started', metadata: { active: true, reason: 'firstChatters', applied: ['followers-only', 'slow mode'] } } },
    { type: 'mod.sweep', label: 'Chat was swept', group: 'Moderation', platforms: ['bot'], fields: ['message'],
        sample: { platform: 'bot', type: 'mod.sweep', message: 'free followers', amount: 6, metadata: { action: 'timeout', matched: 6 } } },
    { type: 'mod.action', label: 'A Twitch moderator acted (any action)', group: 'Moderation', platforms: ['twitch'], fields: ['user', 'message'],
        sample: { message: 'spam', amount: 600, user: { id: '1', login: 'spammer', name: 'Spammer', roles: [] }, metadata: { action: 'timeout', moderator: 'QuietMod' } } },
    { type: 'mod.ping', label: 'A moderator pinged you', group: 'Moderation', platforms: ['twitch', 'kick', 'youtube', 'bot'], fields: ['user', 'message'],
        sample: { platform: 'twitch', type: 'mod.ping', message: 'raid incoming, check the shield', user: { id: '1', login: 'quietmod', name: 'QuietMod', roles: ['moderator'] }, metadata: {} } },
]);
const INTERNAL = ['mod.lockdown', 'mod.sweep', 'mod.ping'];
const PING_KEEP = 30;

function internalEvent(type, { platform = 'bot', user = null, message = null, amount = null, metadata = {} }) {
    return { platform, type, channelId: null, user, amount, currency: null, message, metadata, raw: null, occurredAt: new Date(), dedupeKey: null, internal: true };
}

/** box: the stream bot (index.js). o.modStore: a store with createModStore's methods (tests pass an in-memory one). */
export async function attachModeration(box, o = {}) {
    const { store, feed, logger, pool } = box;
    const [eventsMod] = await Promise.all([import('../events.js')]);
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotModeration] ${msg}`, meta); } catch { /* ignore */ } };
    const mstore = o.modStore || createModStore({ db: pool, prefix: store.prefix || 'stream_bot_' });
    let tablesReady = await mstore.available().catch(() => false);
    const modLog = {
        add: async (pid, row) => (tablesReady ? mstore.addLog(pid, row) : null),
        get: (pid, id) => mstore.getLog(pid, id),
        markUndone: (pid, id, r) => mstore.markUndone(pid, id, r),
        addUndo: (pid, id, u) => mstore.addUndo(pid, id, u),
    };
    const twitchMod = createTwitchMod({ helix: box.helix });
    const recent = createRecentChat();
    const raise = (pid, ev) => { try { box.ingest.internal(pid, ev); } catch { /* best effort */ } };

    for (const def of MOD_EVENT_TYPES) eventsMod.registerEventType(def);
    for (const t of INTERNAL) box.ingest.allowInternal?.(t, { store: true });
    box.ingest.allowInternal?.('automod.resolved', { store: false });
    eventsMod.registerNormaliser?.('twitch', normaliseAutomodUpdate);
    eventsMod.registerNormaliser?.('twitch', normaliseModerate);
    eventsMod.registerDescriber?.((ev) => {
        if (ev.type === 'mod.lockdown') return ev.metadata?.active ? `Lockdown started (${(ev.metadata.applied || []).join(', ') || 'notice only'})` : 'Lockdown ended';
        if (ev.type === 'mod.sweep') return `Swept "${ev.message || ''}" (${ev.amount ?? 0} lines)`;
        if (ev.type === 'mod.ping') return `${ev.user?.name || 'A moderator'} pinged you: ${ev.message || ''}`;
        if (ev.type === 'automod.resolved') return 'A held message was resolved';
        if (ev.type === 'mod.action') return `${ev.metadata?.moderator || 'A moderator'}: ${String(ev.metadata?.action || 'action').replace(/_/g, ' ')}${ev.user ? ` ${ev.user.name || ev.user.login}` : ''}`;
        return null;
    });

    // ── profiles and live state, cached briefly ──
    const profiles = new Map();
    async function profileOf(pid) {
        const hit = profiles.get(pid);
        if (hit && Date.now() - hit.at < 20_000) return hit.p;
        const p = await store.getProfile(pid).catch(() => null);
        if (profiles.size > 5000) profiles.clear();
        profiles.set(pid, { at: Date.now(), p });
        return p;
    }
    const forget = (pid) => profiles.delete(Number(pid));
    const channelsOf = (pid) => box.io.channelsFor(pid);
    async function isLive(pid, ev = null) {
        try { const i = await box.io.streamInfo?.(pid, ev || { platform: 'twitch' }); return i ? !!i.live : true; } catch { return true; }
    }
    /** Lockdown's live check: true only when a linked channel (other than platform `except`) says live; unknown counts as offline. */
    async function liveNow(profile, { except = null } = {}) {
        const chans = await channelsOf(profile.id).catch(() => []);
        for (const c of chans) {
            if (except && c.platform === except) continue;
            try { if ((await box.io.streamInfo?.(profile.id, { platform: c.platform, channelId: c.platform_user_id }))?.live) return true; } catch { /* unknown */ }
        }
        return false;
    }
    const members = new Map();
    async function memberOf(pid, platform) {
        const hit = members.get(pid);
        let list = hit && Date.now() - hit.at < 60_000 ? hit.list : null;
        if (!list) { list = tablesReady ? await mstore.members(pid).catch(() => []) : []; members.set(pid, { at: Date.now(), list }); }
        return list.find((m) => m.platform === platform) || null;
    }

    // ── what CertiFried does on each platform, with the streamer's own sign-ins ──
    /** protection: CertiFried acts by itself, not for a moderator (what YouTube allows a day is shared out by that: youtube/quota.js). */
    function modFor(profile, { protection = false } = {}) {
        const ytEv = (channelId, line, extra = {}) => ({ platform: 'youtube', type: 'chat', channelId, user: line?.user || null, metadata: { messageId: line?.messageId }, ...extra });
        return {
            async delete(platform, channelId, messageId, line) {
                try {
                    if (platform === 'twitch') { await box.helix.deleteChat(profile.id, String(messageId)); return { ok: true }; }
                    if (platform === 'kick') { await box.kick.deleteMessage(String(channelId), String(messageId)); return { ok: true }; }
                    if (platform === 'youtube') { const r = await box.youtube?.service?.deleteMessage(profile.id, ytEv(channelId, { ...line, messageId }), { protection }); return { ok: r?.status === 'ok', error: r?.detail }; }
                } catch (err) { return { ok: false, error: twitchWords(err) }; }
                return { ok: false, error: 'not supported' };
            },
            async timeout(platform, channelId, user, seconds, line) {
                try {
                    if (platform === 'twitch') { await box.helix.banUser(profile.id, { userId: String(user.id), seconds, reason: 'CertiFried sweep' }); return { ok: true }; }
                    if (platform === 'kick') { await box.kick.ban(String(channelId), String(user.id), { seconds: Math.max(60, seconds) }); return { ok: true }; }
                    if (platform === 'youtube') { const r = await box.youtube?.service?.moderate(profile.id, ytEv(channelId, line || { user }), { seconds: Math.min(86_400, seconds), protection }); return { ok: r?.status === 'ok', error: r?.detail }; }
                } catch (err) { return { ok: false, error: twitchWords(err) }; }
                return { ok: false, error: 'not supported' };
            },
            async ban(platform, channelId, userId, reason) {
                try {
                    if (platform === 'twitch') { await box.helix.banUser(profile.id, { userId: String(userId), reason }); return { ok: true }; }
                    if (platform === 'kick') { await box.kick.ban(String(channelId), String(userId), {}); return { ok: true }; }
                } catch (err) { return { ok: false, error: twitchWords(err) }; }
                return { ok: false, error: 'not supported' };
            },
            async unban(platform, channelId, userId) {
                try {
                    if (platform === 'twitch') { await twitchMod.unban(profile.id, userId); return { ok: true }; }
                    if (platform === 'kick') { await box.control?.kick?.unban(String(channelId), String(userId)); return { ok: true }; }
                } catch (err) { return { ok: false, error: twitchWords(err) }; }
                return { ok: false, error: 'YouTube timeouts end on their own' };
            },
            async blockTerm(p, text) { try { return { ok: true, id: await twitchMod.addBlockedTerm(p.id, text) }; } catch (err) { return { ok: false, error: twitchWords(err) }; } },
            async unblockTerm(p, id) { try { await twitchMod.removeBlockedTerm(p.id, id); return { ok: true }; } catch (err) { return { ok: false, error: twitchWords(err) }; } },
        };
    }

    const watchMinutesOf = async (profile, platform, userId) => {
        const v = box.viewers?.vstore ? await box.viewers.vstore.byAccount(profile.id, platform, String(userId)) : null;
        return v ? v.watchMinutes : 0;
    };
    const rules = createViewerRules({
        accountCreated: async (profile, userId) => (await box.control?.twitch?.userInfo(profile.id, userId))?.createdAt || null,
        watchMinutesOf,
    });
    // One sweeper and one shared-ban runner; the per-profile moderation calls come from modFor(profile).
    const sweepers = new Map();
    const sweeperFor = (profile) => {
        if (!sweepers.has(profile.id)) {
            sweepers.set(profile.id, createSweeper({
                recent, log: modLog, mod: modFor(profile),
                isTrusted: (p, platform, user) => isTrusted(settingsOf(p), platform, user),
                watchMinutes: (p, platform, id) => watchMinutesOf(p, platform, id),
            }));
        }
        const s = sweepers.get(profile.id);
        return s;
    };
    const lockdown = createLockdown({
        store, control: twitchMod, channelsOf, settingsOf, liveNow, words: twitchWords, log: modLog,
        sendChat: (m) => box.io.sendChat(m),
        raise: (pid, e) => raise(pid, internalEvent('mod.lockdown', { message: e.active ? 'started' : 'ended', metadata: { active: e.active, reason: e.reason, mode: e.mode || 'wave', applied: e.applied || [] } })),
    });
    const filtersFor = async (channelId) => {
        const [[row]] = await pool.execute("SELECT channel_name, features_enabled FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ? LIMIT 1", [String(channelId)]);
        if (!row) return null;
        const f = typeof row.features_enabled === 'string' ? JSON.parse(row.features_enabled || '{}') : (row.features_enabled || {});
        return f?.automod ? { settings: f.automod, channel: String(row.channel_name || '').toLowerCase() } : null;
    };
    const automod = createAutomodQueue({ decide: (pid, id, allow) => twitchMod.automodMessage(pid, id, allow), filtersFor, log: modLog });
    const sharedFor = (profile) => createSharedBans({ store: mstore, mod: modFor(profile), log: modLog });
    const pings = new Map();   // profileId -> [{ at, from, text, platform }]
    const pingAt = new Map();

    async function ping(profile, { from, platform = 'bot', text }) {
        const s = settingsOf(profile).ping;
        const t = Date.now();
        if (t - (pingAt.get(profile.id) || 0) < s.cooldownSeconds * 1000) return { ok: false, error: `Pings are limited to one every ${s.cooldownSeconds} seconds.` };
        pingAt.set(profile.id, t);
        const item = { at: new Date(t).toISOString(), from: from?.name || from?.login || 'A moderator', platform, text: String(text || 'needs your attention').slice(0, 300) };
        const list = [item, ...(pings.get(profile.id) || [])].slice(0, PING_KEEP);
        pings.set(profile.id, list);
        raise(profile.id, internalEvent('mod.ping', { platform: ['twitch', 'kick', 'youtube'].includes(platform) ? platform : 'bot', user: from || null, message: item.text, metadata: { from: item.from } }));
        await modLog.add(profile.id, { kind: 'ping', action: 'ping', platform: platform === 'bot' ? null : platform, actor: item.from, detail: { text: item.text } }).catch(() => null);
        if (s.push && profile.ownerDiscordId) {
            try { (await import('../../web-push/index.js')).pushModPing?.(String(profile.ownerDiscordId), { from: item.from, text: item.text }); } catch { /* push is best effort */ }
        }
        return { ok: true, ping: item };
    }

    async function reply(profile, pub, text) {
        try {
            const chans = await channelsOf(profile.id);
            const c = chans.find((x) => x.platform === pub.platform && String(x.platform_user_id) === String(pub.channelId)) || chans.find((x) => x.platform === pub.platform);
            if (c && pub.platform !== 'youtube') await box.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text: String(text).slice(0, 400) });
        } catch { /* a reply is best effort */ }
    }

    async function runCommand(profile, settings, pub, cmd) {
        const who = pub.user;
        const live = await isLive(profile.id, pub);
        if (!mayRun(settings, pub.platform, who, cmd.permission, { live })) return;
        const by = `${who?.name || who?.login || 'someone'} (chat)`;
        if (cmd.cmd === 'lockdown') {
            const r = await lockdown.start(profile, { reason: 'manual', by });
            if (r.already) await reply(profile, pub, `@${who.name} a lockdown is already on.`);
        } else if (cmd.cmd === 'unlock') {
            await lockdown.end(profile, { by, reason: 'manual' });
        } else if (cmd.cmd === 'sweep') {
            const s = settings.sweep;
            const r = await sweeperFor(profile).run(profile, { pattern: cmd.args.phrase, lookbackSeconds: s.lookbackSeconds, action: s.action, seconds: s.seconds, keepSeconds: s.keepSeconds,
                exclude: s.exclude, blockTerm: s.blockTerm, blockMinutes: s.blockMinutes, actor: by });
            if (r.ok) {
                raise(profile.id, internalEvent('mod.sweep', { message: r.pattern, amount: r.matched, metadata: { action: r.action, matched: r.matched, deleted: r.deleted, timedOut: r.timedOut } }));
                await reply(profile, pub, `@${who.name} swept ${r.matched} line${r.matched === 1 ? '' : 's'}${r.keepSeconds ? ` and will keep sweeping for ${r.keepSeconds} s` : ''}. "!sweep undo" lifts the timeouts.`);
            } else await reply(profile, pub, `@${who.name} ${r.error}`);
        } else if (cmd.cmd === 'sweep_undo') {
            const [last] = tablesReady ? await mstore.listLog(profile.id, { kind: 'sweep', limit: 1 }) : [];
            const r = last ? await sweeperFor(profile).undo(profile, last.id, { actor: by }) : { ok: false, error: 'There is no sweep to undo.' };
            await reply(profile, pub, r.ok ? `@${who.name} undone: ${r.lifted} timeout${r.lifted === 1 ? '' : 's'} lifted.` : `@${who.name} ${r.error}`);
        } else if (cmd.cmd === 'ping') {
            const r = await ping(profile, { from: who, platform: pub.platform, text: cmd.args.text });
            await reply(profile, pub, r.ok ? `@${who.name} the streamer has been alerted.` : `@${who.name} ${r.error}`);
        } else if (cmd.cmd === 'timeout') {
            const target = [...recent.since(profile.id, 10 * 60_000)].reverse().find((l) => l.platform === pub.platform && String(l.user?.login || '').toLowerCase() === cmd.args.login)?.user;
            let user = target || null;
            if (!user && pub.platform === 'twitch') { try { user = await box.helix.userByLogin(profile.id, cmd.args.login); } catch { user = null; } }
            if (!user?.id) return reply(profile, pub, `@${who.name} I could not find ${cmd.args.login} in recent chat.`);
            if ((user.roles || []).some((r) => r === 'moderator' || r === 'broadcaster')) return reply(profile, pub, `@${who.name} moderators cannot be timed out this way.`);
            const r = await modFor(profile).timeout(pub.platform, pub.channelId, user, cmd.args.seconds, null);
            await modLog.add(profile.id, { kind: 'trusted', action: r.ok ? 'timeout' : 'timeout_failed', platform: pub.platform, actor: by, target: { id: user.id, login: user.login || cmd.args.login }, detail: { seconds: cmd.args.seconds, error: r.error || null } }).catch(() => null);
            await reply(profile, pub, r.ok ? `@${who.name} ${cmd.args.login} is timed out for ${cmd.args.seconds} s.` : `@${who.name} that did not work: ${r.error}`);
        }
        return undefined;
    }

    async function onPublish(profileId, pub) {
        const profile = await profileOf(Number(profileId));
        if (!profile?.enabled || !pub || pub.test) return;
        const settings = settingsOf(profile);
        if (pub.type === 'chat' && pub.platform && pub.message) {
            const line = { platform: pub.platform, channelId: pub.channelId, messageId: pub.metadata?.messageId || null, user: pub.user, text: pub.message, at: Date.now() };
            recent.add(profile.id, line);
            if (settings.history.on && tablesReady && !pub.metadata?.privacy) mstore.addChat(profile.id, line).catch((err) => log('debug', 'chat history write failed', { error: err?.message }));
            const cmd = parseModCommand(pub.message);
            if (cmd) await runCommand(profile, settings, pub, cmd);
            else await sweeperFor(profile).onChat(profile, line);
            // A lockdown on Kick / YouTube: lines from first-time chatters are removed while it lasts.
            if (lockdown.holdNew(profile.id, pub.platform) && line.messageId && !(pub.user?.roles || []).some((r) => ['broadcaster', 'moderator', 'vip', 'subscriber'].includes(r))) {
                const v = box.viewers?.vstore ? await box.viewers.vstore.byAccount(profile.id, pub.platform, String(pub.user?.id || '')).catch(() => null) : null;
                const since = Date.parse(lockdown.state(profile.id).since || 0);
                if (!v || (v.firstSeenAt && Date.parse(v.firstSeenAt) >= since)) await modFor(profile, { protection: true }).delete(pub.platform, pub.channelId, line.messageId, line);
            }
            // The participation gate can also remove the lines of viewers it stops.
            if (settings.gate.on && settings.gate.deleteMessages && line.messageId && !cmd) {
                const g = await rules.gate(profile, settings, { platform: pub.platform, user: pub.user, live: true });
                if (g.blocked) {
                    const r = await modFor(profile, { protection: true }).delete(pub.platform, pub.channelId, line.messageId, line);
                    if (r.ok && tablesReady) mstore.markChatRemoved(profile.id, [line.messageId], 'gate').catch(() => {});
                }
            }
            if (SHARED_PLATFORMS.includes(pub.platform) && tablesReady) {
                const m = await memberOf(profile.id, pub.platform);
                if (m && m.apply !== 'off') await sharedFor(profile).onChat(profile, pub, m).catch((err) => log('debug', 'shared ban check failed', { error: err?.message }));
            }
        }
        if (pub.type === 'automod.held') await automod.onHeld(profile, pub, { autoDeny: settings.automod.autoDeny });
        if (pub.type === 'automod.resolved' && pub.metadata?.messageId) automod.onResolved(profile.id, pub.metadata.messageId);
        if ((pub.type === 'mod.ban' || pub.type === 'mod.unban') && tablesReady) {
            const m = await memberOf(profile.id, pub.platform);
            if (m?.share) await sharedFor(profile).onEvent(profile, pub, m).catch((err) => log('debug', 'shared ban update failed', { error: err?.message }));
        }
        // EventSub channel.moderate v2: every Twitch moderator action goes into the moderation log (kind 'twitch').
        if (pub.type === 'mod.action' && tablesReady) {
            const m = pub.metadata || {};
            await mstore.addLog(profile.id, { kind: 'twitch', action: String(m.action || 'action').slice(0, 20), platform: 'twitch', actor: m.moderator || null,
                target: pub.user ? { id: pub.user.id, login: pub.user.login } : null,
                detail: { seconds: pub.amount ?? null, reason: pub.message || null, message: m.message || null, terms: m.terms || null, approved: m.approved ?? null, note: m.note || null, sharedFrom: m.sharedFrom || null } }).catch(() => null);
            if (m.action === 'delete' && m.messageId && settings.history.on) mstore.markChatRemoved(profile.id, [m.messageId], 'mod').catch(() => {});
        }
        if (pub.type === 'mod.delete' && pub.metadata?.messageId && settings.history.on && tablesReady) mstore.markChatRemoved(profile.id, [pub.metadata.messageId], 'mod').catch(() => {});
        await lockdown.onEvent(profile, pub);
    }

    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        onPublish(profileId, ev).catch((err) => log('debug', 'publish hook failed', { error: err?.message }));
    };

    // The per-viewer rules go in front of the queues' run gate (engine.js passes the event as the 4th argument).
    const queueGate = box.control?.queues ? (profile, a, start) => box.control.queues.gate(profile, a, start) : (profile, a, start) => start();
    box.engine.setRunGate?.(async (profile, automation, start, ev) => {
        try {
            const why = await rules.runGate(profile, settingsOf(profile), automation, ev, { live: true });
            if (why) { log('debug', 'run held back', { profileId: profile.id, automationId: automation.id, why }); return { status: 'skipped', skipReason: why }; }
        } catch { /* the rules never stop a run on their own error */ }
        return queueGate(profile, automation, start);
    });

    let lockTimer = null;
    let minuteTimer = null;
    async function lockTick() {
        for (const pid of lockdown.tickProfiles()) {
            const p = await profileOf(pid);
            if (p) await lockdown.tick(p).catch((err) => log('warn', 'lockdown tick failed', { error: err?.message }));
        }
    }
    async function minuteTick() {
        if (!tablesReady) { tablesReady = await mstore.available().catch(() => false); return; }
        for (const row of await mstore.dueExpiries().catch(() => [])) {
            const p = await profileOf(row.profileId);
            if (p && row.undo?.termId) await modFor(p).unblockTerm(p, row.undo.termId).catch(() => null);
            await mstore.markExpired(row.id).catch(() => {});
        }
    }
    async function restoreLockdowns() {
        try {
            const [rows] = await pool.query(`SELECT id FROM \`${store.prefix || 'stream_bot_'}profiles\` WHERE JSON_UNQUOTE(JSON_EXTRACT(settings, '$.lockdownState.on')) = 'true' OR JSON_EXTRACT(settings, '$.lockdownPending.at') IS NOT NULL`);
            for (const r of rows) { const p = await profileOf(Number(r.id)); if (p) lockdown.restore(p); }
        } catch { /* nothing to restore */ }
    }

    const service = {
        store: mstore, recent, lockdown, automod, twitchMod, rules, modFor, sweeperFor, sharedFor, ping, forget,
        get tablesReady() { return tablesReady; },
        settings: (profile) => settingsOf(profile),
        async saveSettings(profile, input) {
            const v = cleanModeration(input, profile.settings?.moderation || {});
            if (!v.ok) return v;
            await store.setSettingsKey(profile.id, 'moderation', v.value);
            forget(profile.id);
            return v;
        },
        pings: (pid) => pings.get(Number(pid)) || [],
        members: (pid) => (tablesReady ? mstore.members(pid) : []),
        async setMembership(profile, platform, input) {
            if (!SHARED_PLATFORMS.includes(platform)) return { ok: false, errors: ['The shared ban list covers Twitch and Kick only.'] };
            const chans = await channelsOf(profile.id);
            const c = chans.find((x) => x.platform === platform);
            if (!c) return { ok: false, errors: [`Link a ${platform === 'kick' ? 'Kick' : 'Twitch'} channel first.`] };
            const prev = (await mstore.members(profile.id)).find((m) => m.platform === platform) || {};
            const v = cleanMembership(input, prev);
            if (!v.ok) return v;
            await mstore.setMember(profile.id, { platform, channelId: c.platform_user_id, login: c.login, ...v.value });
            members.delete(profile.id);
            return v;
        },
        historyDays: CHAT_LOG_DAYS,
        start() {
            if (lockTimer) return;
            restoreLockdowns().catch(() => {});
            lockTimer = setInterval(() => { lockTick().catch(() => {}); }, 15_000);
            lockTimer.unref?.();
            minuteTimer = setInterval(() => { minuteTick().catch(() => {}); }, 60_000);
            minuteTimer.unref?.();
        },
        stop() { if (lockTimer) clearInterval(lockTimer); if (minuteTimer) clearInterval(minuteTimer); lockTimer = null; minuteTimer = null; },
    };
    // ingest.js: the chat line of a viewer who opted out of everything gets the filters and mod commands, nothing else.
    service.checkPrivateChat = (profileId, ev) => onPublish(profileId, ev);
    return service;
}

export default { attachModeration, MOD_EVENT_TYPES };
