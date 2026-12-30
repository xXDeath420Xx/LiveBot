/*
 * Stream bot dashboard: the pure view-model helpers behind dashboard/routes/stream-bot.js and its views.
 * No database and no Discord client of its own (the Discord picker helpers read globalThis.botManager only when called): the theme audit, the guide screenshots (scripts/site-shots/stream-bot-demo.mjs)
 * and tests/stream-bot-pages.test.js build demo pages with the same functions the route uses.
 */
import { EVENT_TYPES, ROLES, eventType, publicEvent, describeEvent } from '../../core/stream-bot/events.js';
import { CONDITION_TYPES, MATCH_MODES, BITS_KINDS, METADATA_OPS, LIMITS as CONDITION_LIMITS } from '../../core/stream-bot/conditions.js';
import { ACTION_TYPES, LIMITS, TARGET_LABEL, ifChecks, actionType, isClientAction, childLists } from '../../core/stream-bot/actions.js';
import { listensTo } from '../../core/stream-bot/ready-made.js';
import { testFields } from '../../core/stream-bot/by-hand.js';
import { STREAM_VARS } from '../../core/stream-bot/render.js';
import { STREAM_BOT_SCOPES, TWITCH_FEATURES } from '../../core/stream-bot/scopes.js';
import { PLAN_LABELS } from '../../core/stream-bot/scope-plan.js';
import { DISABLED_TEXT as YOUTUBE_OFF_TEXT } from '../../core/stream-bot/youtube/config.js';
import { IN_REVIEW_TEXT } from '../../core/stream-bot/youtube/gate.js';

const SNOWFLAKE = /^\d{17,20}$/;

export const PLATFORM_LABEL = Object.freeze({
    twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', streamelements: 'StreamElements', streamlabs: 'Streamlabs', kofi: 'Ko-fi',
    bmac: 'Buy Me a Coffee', throne: 'Throne', fourthwall: 'Fourthwall', tipeee: 'Tipeee', patreon: 'Patreon', shopify: 'Shopify', donordrive: 'DonorDrive', studio: 'CertiFried Studio', bot: 'Stream bot', test: 'Test',
});

/** Servers where the user has Manage Server (permission bit 0x20) or is the owner, from the OAuth session. */
export function managedGuilds(user) {
    const out = [];
    for (const g of Array.isArray(user?.guilds) ? user.guilds : []) {
        if (!g || !SNOWFLAKE.test(String(g.id))) continue;
        let manage = g.owner === true;
        if (!manage) {
            try { manage = (BigInt(String(g.permissions ?? '0')) & 0x20n) === 0x20n; } catch { manage = false; }
        }
        if (manage) out.push({ id: String(g.id), name: String(g.name || 'Server').slice(0, 100), icon: g.icon || null });
    }
    return out;
}

/** True when a CertiFried bot (the main one or a custom one) is in the server. Reads the bot manager only when called. */
export const botIn = (guildId) => {
    try { return !!globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.has(guildId); } catch { return false; }
};

/** Servers named by id, for someone whose own sign-in does not list them: the ones CertiFried is in, with their names. */
export const guildsById = (ids) => [...new Set(ids)].map((id) => globalThis.botManager?.getClientForGuild?.(id)?.guilds?.cache?.get(id)).filter(Boolean).map((g) => ({ id: String(g.id), name: String(g.name || 'Server').slice(0, 100) }));

/** Servers the user manages and CertiFried is in (the Discord post action's and the line-up panel's picker). */
export function postableGuilds(user) {
    return managedGuilds(user).filter((g) => botIn(g.id)).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Does this person run the server now, and is a CertiFried bot in it? The list in their session is as old as their sign-in, so the bot is
 * asked (guild-access.js). When Discord does not answer, the list counts, as on the pages of the server.
 */
export async function managesNow(user, guildId, { access = null } = {}) {
    if (!postableGuilds(user).some((g) => g.id === guildId)) return false;
    const guild = globalThis.botManager.getClientForGuild(guildId).guilds.cache.get(guildId);
    const ask = access ?? (await import('./guild-access.js')).liveGuildAccess;
    return (await ask(guild, String(user.id))).ok !== false;
}

/** Text and announcement channels the bot can see and post in. */
export function postableChannels(guildId) {
    const guild = globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
    if (!guild) return [];
    const me = guild.members?.me || null;
    const out = [];
    for (const c of guild.channels.cache.values()) {
        if (c.type !== 0 && c.type !== 5) continue;
        try { if (me && !c.permissionsFor(me)?.has(['ViewChannel', 'SendMessages'])) continue; } catch { continue; }
        out.push({ id: String(c.id), name: String(c.name), position: c.rawPosition ?? 0 });
    }
    return out.sort((a, b) => a.position - b.position).map(({ id, name }) => ({ id, name }));
}

/** An event as the pages show it (no raw payload). */
export function eventView(e) {
    const pub = publicEvent(e, e.id);
    return {
        id: pub.id, platform: pub.platform, platformLabel: PLATFORM_LABEL[pub.platform] || pub.platform,
        type: pub.type, typeLabel: eventType(pub.type)?.label || pub.type, text: describeEvent(pub),
        occurredAt: pub.occurredAt, test: pub.test,
    };
}

export function catalog(online = { studio: false, overlay: false }) {
    return {
        events: EVENT_TYPES.map((t) => ({ type: t.type, label: t.label, group: t.group, platforms: t.platforms, fields: t.fields, test: testFields(t.type), ...(t.config ? { config: t.config } : {}) })),
        conditions: CONDITION_TYPES,
        matchModes: MATCH_MODES,
        actions: ACTION_TYPES,
        roles: ROLES,
        templateVars: STREAM_VARS,
        targetLabels: TARGET_LABEL,
        devicesOnline: { studio: !!online.studio, overlay: !!online.overlay },
        bitsKinds: BITS_KINDS, metadataOps: METADATA_OPS, ifChecks: ifChecks(),
        limits: { steps: LIMITS.steps, nesting: LIMITS.nesting, branches: LIMITS.branches, conditions: CONDITION_LIMITS.conditions },
    };
}

/** The labels an automation's client actions carry when nothing of that kind is connected. */
export function needsLabels(actions, online) {
    const out = new Set();
    (function walk(list) {
        for (const s of list || []) {
            const def = actionType(s?.type);
            if (def && isClientAction(s.type) && !online[def.target]) out.add(TARGET_LABEL[def.target]);
            for (const inner of childLists(s)) walk(inner);
        }
    })(actions);
    return [...out];
}

export function guildIdsIn(actions, out = new Set()) {
    for (const s of actions || []) {
        if (s?.type === 'discord.post' && SNOWFLAKE.test(String(s.guildId || ''))) out.add(String(s.guildId));
        for (const inner of childLists(s)) guildIdsIn(inner, out);
    }
    return out;
}

/** The part of a name before ": " is its group in the list ("Games: !slots" is in Games; the ready-made commands are named like that). */
const groupOf = (name) => /^([^:]{1,40}): \S/.exec(name)?.[1].trim() || '';

export function automationSummary(a, online) {
    const def = eventType(a.trigger_type);
    return {
        id: a.id, name: a.name, enabled: a.enabled, trigger: a.trigger_type, triggerLabel: def?.label || a.trigger_type,
        platforms: (a.trigger_config?.platforms || []).map((p) => PLATFORM_LABEL[p] || p),
        word: listensTo(a), group: groupOf(a.name),
        actionsCount: (a.actions || []).length, conditionsCount: (a.conditions || []).length,
        lastRunAt: a.last_run_at ? new Date(a.last_run_at).toISOString() : null, needs: needsLabels(a.actions, online),
    };
}

/** What started a run, for every `source` the code gives runAutomation: [the list on Run history, the page of one run ("Started by …")]. */
export const RUN_SOURCE = Object.freeze({
    event: ['Event', 'an event'], test: ['Test', 'a test'], dashboard: ['Run now', 'you, with Run now'], automation: ['Another automation', 'another automation'],
    timer: ['Timer', 'a timer'], studio: ['CertiFried Studio', 'CertiFried Studio (a button or hotkey)'], dock: ['OBS dock', 'an OBS dock'], deck: ['Phone deck', 'a button on a phone deck'],
    effect: ['Effect board', 'an effect from the Effect board'], store: ['Store', 'an item from the Store'], goal: ['Goal', 'a goal that reached a step'],
    api: ['API', 'an app or script, through the API'],
});

export function runView(r) {
    const [sourceLabel, sourceText] = RUN_SOURCE[r.source] || [r.source, r.source];
    const ms = r.finishedAt && r.startedAt ? new Date(r.finishedAt) - new Date(r.startedAt) : null;
    return {
        id: r.id, automationId: r.automationId, automationName: r.automationName || 'Deleted automation', source: r.source, sourceLabel, sourceText, status: r.status,
        skipReason: r.skipReason, dryRun: r.dryRun, depth: r.depth, parentRunId: r.parentRunId, eventId: r.eventId, error: r.error,
        startedAt: r.startedAt ? new Date(r.startedAt).toISOString() : null, finishedAt: r.finishedAt ? new Date(r.finishedAt).toISOString() : null,
        ms, stepsCount: (r.steps || []).length, checks: r.checks || [], steps: r.steps || [],
        eventText: r.input ? describeEvent(r.input) : null, eventPlatform: r.input?.platform ? (PLATFORM_LABEL[r.input.platform] || r.input.platform) : null, eventTest: !!r.input?.test,
    };
}

export function dispatchView(d) {
    return {
        id: d.id, actionType: d.actionType, label: actionType(d.actionType)?.label || d.actionType, target: d.target, status: d.status,
        attempts: d.attempts, deviceId: d.deviceId, error: d.error, createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
        sentAt: d.sentAt ? new Date(d.sentAt).toISOString() : null, ackedAt: d.ackedAt ? new Date(d.ackedAt).toISOString() : null,
        expiresAt: d.expiresAt ? new Date(d.expiresAt).toISOString() : null,
    };
}

export function deviceView(d, onlineIds) {
    return {
        id: d.id, kind: d.kind, name: d.name, tokenHint: d.tokenHint, capabilities: d.capabilities || [], clientInfo: d.clientInfo || null,
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null, lastSeenAt: d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : null,
        revoked: !!d.revokedAt, online: onlineIds.has(d.id),
    };
}

/** What an online CertiFried Studio reported (Devices page), or null: app version and the OBS connection. */
export function studioView(conn) {
    if (!conn || conn.kind !== 'studio') return null;
    const obs = conn.state?.obs || null;
    const version = /^certifried-studio\s+(\S+)/.exec(String(conn.client || ''))?.[1] || null;
    // Studio Web (/studio/web): a browser page, no app version; on standby while the desktop app is connected
    const web = /^certifried-studio-web(\s|$)/.test(String(conn.client || ''));
    return {
        appVersion: version,
        web, standby: web && !!conn.standby,
        reported: !!conn.state,
        obs: obs ? { connected: !!obs.connected, version: obs.version || null, currentScene: obs.currentScene || null, scenes: (obs.scenes || []).length } : null,
        sounds: (conn.state?.sounds || []).length,
    };
}

/** A library sound for the Sounds page and API (no file path). */
export function soundView(s) {
    return { id: s.id, name: s.name, size: Number(s.size) || 0, mime: s.mime, sha256: s.sha256, uploadedAt: s.uploadedAt || null };
}

/** JSON for a page <script>: written raw, every "<" escaped so text can never close the tag. */
export const pageJson = (v) => JSON.stringify(v ?? null).replace(/</g, '\\u003c');

export const TIP_LABEL = Object.freeze({ streamelements: 'StreamElements', streamlabs: 'Streamlabs', kofi: 'Ko-fi', fourthwall: 'Fourthwall', throne: 'Throne', bmac: 'Buy Me a Coffee',
    tipeee: 'Tipeee', patreon: 'Patreon', shopify: 'Shopify', donordrive: 'Extra Life / DonorDrive' });

/**
 * Throne gifts reach the stream bot through Throne's webhook. A streamer who adds Throne gets an address of their own for it
 * (tip source ref '<key>/<Throne name>', dashboard/routes/stream-bot-hooks.js). Older entries hold only the name and live from a
 * server's "Instant gift alerts" for that name (dashboard/routes/webhooks/throne.js): this looks whether there is one ('listening',
 * Connected) or not ('setup', with the step to take); guildIds: only in these servers. `db` is the mysql2 pool (or a fake in tests).
 */
export async function throneHookStatus(db, username, guildIds = null) {
    const [rows] = await db.query(
        `SELECT id FROM throne_webhook_subscriptions WHERE LOWER(throne_username) = ? AND enabled = 1 AND purpose = 'production'${guildIds ? ' AND guild_id IN (?)' : ''} LIMIT 1`,
        [String(username || '').toLowerCase(), ...(guildIds ? [guildIds] : [])]);
    return rows.length
        ? { status: 'listening', error: null }
        : { status: 'setup', error: 'Throne does not send gifts here yet. Remove this entry and add Throne again: you then get an address of your own for Throne\'s webhook.' };
}

export function tipSourceView(s, guildNames, baseUrl = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '')) {
    let refLabel = '';
    let hookUrl = null;
    if (s.source === 'kofi' || s.source === 'fourthwall') refLabel = guildNames.get(String(s.ref)) || `Server ${s.ref}`;
    else if (s.source === 'throne') {
        const [key, name] = String(s.ref).split('/');
        refLabel = `throne.com/${name || key}`;
        if (name) hookUrl = `${baseUrl}/stream/bot/tips/throne/${key}`;
    }
    else if (s.source === 'bmac') refLabel = 'Your linked account';
    // Wave 3: Tipeee (username), DonorDrive (the participant or team), Patreon and Shopify (their webhook address).
    else if (s.source === 'tipeee') refLabel = `${s.ref || 'Tipeee'}${s.has_secret ? ', API key saved' : ''}`;
    else if (s.source === 'donordrive') refLabel = String(s.ref || '').replace(/\/(participants|teams)\//, (m, k) => (k === 'teams' ? ', team ' : ', participant '));
    else if (s.source === 'patreon' || s.source === 'shopify') { hookUrl = `${baseUrl}/stream/bot/tips/${s.source}/${s.ref}`; refLabel = s.has_secret ? 'Signing secret saved' : 'No signing secret'; }
    else refLabel = s.has_secret ? 'Token saved' : 'No token';
    return {
        id: s.id, source: s.source, label: TIP_LABEL[s.source] || s.source, refLabel, hookUrl, enabled: s.enabled, status: s.status,
        lastError: s.last_error || null, lastEventAt: s.last_event_at ? new Date(s.last_event_at).toISOString() : null,
    };
}

// ── messages the OAuth flows send back to the Connections page ──────────────────────────────

export const CONNECTION_MESSAGES = Object.freeze({
    ok: {
        twitch_grant: 'Twitch is connected. The Stream bot grant is saved and your channel is linked.',
        twitch_grant_removed: 'The Stream bot grant was removed and revoked at Twitch. Your linked channels stay linked.',
        linked_twitch: 'Your Twitch channel is linked.',
        linked_kick: 'Your Kick channel is linked and its events arrive. Sending chat, on the channel below, says whether the bot can talk there.',
        kick_ready: 'Your Kick channel is linked and the bot can talk there. It does only what you switch on: start with the Commands and Automations pages.',
        linked_youtube: 'Your YouTube channel is linked. CertiFried looks for a live broadcast every 10 minutes, and at once when you go live on Twitch or Kick or start streaming from CertiFried Studio.',
        unlinked: 'The channel was unlinked.',
        tip_added: 'The tip source was added.',
    },
    warn: {
        channel_taken: 'The grant is saved, but that Twitch channel is linked to another CertiFried account, so it was not linked here.',
        own_account_kept: 'The channel was unlinked, but its account is still linked as your own bot account. Remove it in Studio Web > Commands > Your own bot account, or CertiFried may ignore what you type in chat.',
    },
    error: {
        twitch_declined: 'Twitch was not connected: the permission screen was cancelled.',
        twitch_state: 'The Twitch sign-in expired or was opened in another tab. Start again.',
        twitch_scopes: 'Twitch returned permissions CertiFried does not ask for, so the grant was not saved. Start again.',
        twitch_failed: 'Twitch could not be connected. Try again in a minute.',
        unknown_platform: 'That platform cannot be linked here.',
        platform_coming_soon: 'That platform cannot be linked yet.',
        youtube_off: 'YouTube cannot be linked yet: CertiFried is waiting for its Google sign-in to be approved.',
        youtube_in_review: IN_REVIEW_TEXT,
        oauth_denied: 'The sign-in was cancelled.',
        oauth_state: 'The sign-in expired or was opened in another tab. Start again.',
        no_channel_id: 'That sign-in did not return a channel to link.',
        channel_taken: 'That channel is linked to another CertiFried account.',
        connect_failed: 'The channel could not be linked. Try again in a minute.',
        // /tokes-bot/auth/kick/callback (the Kick channel bot sign-in) when it started on this page
        invalid_state: 'The Kick sign-in took too long or was opened in another tab. Start again.',
        kick_auth_denied: 'The Kick sign-in was cancelled. The Kick channel bot was not changed.',
        no_code: 'Kick did not send a sign-in code back. Start again.',
        missing_pkce: 'The Kick sign-in session expired. Start again.',
        token_failed: 'Kick did not accept the sign-in. Start again.',
        user_fetch_failed: 'Kick did not return your account details. Try again in a minute.',
        auth_error: 'Something went wrong while signing in to Kick. Try again in a minute.',
    },
});

export function connectionNotice(query) {
    for (const tone of ['error', 'warn', 'ok']) {
        const code = typeof query?.[tone] === 'string' ? query[tone] : null;
        if (code && Object.prototype.hasOwnProperty.call(CONNECTION_MESSAGES[tone], code)) return { tone, text: CONNECTION_MESSAGES[tone][code] };
    }
    return null;
}

/**
 * The Connections page's YouTube panel (H-741): off with the reason, or the service's per-channel state and today's quota.
 * canLink: false while Google reviews the app and this user is neither the owner nor a listed reviewer (youtube/gate.js);
 * the page then says so instead of showing the sign-in button.
 */
export function youtubePanel(yt, profileId, { canLink = true } = {}) {
    const cfg = yt?.config || { enabled: false, reason: 'no_client' };
    if (!cfg.enabled || !yt?.service) return { enabled: false, text: YOUTUBE_OFF_TEXT[cfg.reason] || YOUTUBE_OFF_TEXT.no_client };
    const st = yt.service.status(profileId);
    return { enabled: true, channels: st.channels, quota: st.quota, canLink: canLink !== false, inReviewText: IN_REVIEW_TEXT };
}

/** What a permission is really used for, where TWITCH_FEATURES' label does not say it all: also what happens by itself. */
export const ACTION_SCOPES = Object.freeze({
    'channel:manage:broadcast': 'Change the stream title and category',
    'channel:manage:raids': 'Start a raid',
    'channel:edit:commercial': 'Run an ad',
    'clips:edit': 'Create a clip',
    'moderator:manage:announcements': 'Chat announcements',
    'moderator:manage:chat_messages': 'Clear chat and delete messages: your own buttons and automations, and the chat filters, sweeps and chat guard once you switch them on',
    'moderator:manage:shoutouts': 'Shoutouts',
    'moderator:manage:banned_users': 'Time out, ban and unban viewers: your own buttons in Studio Web and the chat dock, and by itself only in what you switch on (chat filters, sweeps, shared ban lists, vote kick, the chat guard, automations)',
    'channel:manage:redemptions': 'Marking redemptions done or refunding them (only rewards CertiFried created)',
    'moderator:manage:blocked_terms': 'Add words to your Twitch blocked terms: from Import when you press the button, and from a sweep that asks for it',
    'channel:manage:clips': 'Clips from past streams (Highlights), and downloading your clips',
    'moderator:manage:unban_requests': 'Show unban requests in Studio Web and answer them when you press a button',
    'moderator:read:moderators': 'The list of every moderator action on your channel',
    'moderator:read:vips': 'The list of every moderator action on your channel',
    'moderator:manage:automod_settings': 'Raise your AutoMod level in a lockdown and set it back afterwards',
    'channel:read:editors': 'Suggest your Twitch editors on the Editors page',
});

/** Asked for, but nothing uses it: the page says so. */
export const LATER_SCOPES = Object.freeze({ 'moderator:manage:suspicious_users': 'Meant for marking or clearing suspicious viewers' });

/** What each Stream bot grant scope enables (scopes.js TWITCH_FEATURES); one nothing uses is marked "later". */
export function scopeRows() {
    return STREAM_BOT_SCOPES.map((scope) => {
        if (LATER_SCOPES[scope]) return { scope, enables: LATER_SCOPES[scope], later: true };
        const own = ACTION_SCOPES[scope] || PLAN_LABELS[scope];
        if (own) return { scope, enables: own, later: false };
        const feats = TWITCH_FEATURES.filter((f) => !f.later && (f.need || []).some((alt) => alt.some((s) => s === scope || s.replace(':read:', ':manage:') === scope)));
        let enables = feats.map((f) => f.label).join(', ');
        if (scope === 'channel:manage:polls' || scope === 'channel:manage:predictions') enables += scope.endsWith('polls') ? ', and starting and ending polls' : ', and starting and ending predictions';
        return { scope, enables: enables || 'Stream events', later: false };
    });
}
