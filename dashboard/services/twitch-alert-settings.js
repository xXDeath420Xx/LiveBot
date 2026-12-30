/**
 * What a save of "Alerts and tools" on the Twitch analytics page writes to twitch_analytics_alerts_config
 * (POST /manage/:guildId/twitch-analytics/alerts, dashboard/routes/twitch-analytics-page.js).
 *
 * The page is open to every admin of the server. Four things on it are the bot owner's own: the Streamer.bot bridge and
 * the local AI address (both are addresses our server connects to, so an admin must not be able to point them at
 * something inside it), the AI model there, and the daily AI limit. They are shown to and saved for the owner only; a
 * save by an admin leaves what is stored alone.
 */
const FLAGS = [
    'notify_hype_train', 'notify_record_peak', 'notify_goal_reached', 'notify_raid_in', 'notify_chatter_watch',
    'weekly_digest_enabled', 'chat_sampling_enabled', 'chatter_identities_enabled', 'known_bot_autoban_enabled',
    'ai_enabled', 'ai_auto_recap', 'ai_auto_sentiment', 'ai_auto_clip_hype', 'ai_chat_mod_enabled',
    'ai_prediction_commentary', 'ai_pii_redaction', 'ai_cloud_consent',
];
const id = (v) => (/^\d{17,20}$/.test(String(v ?? '').trim()) ? String(v).trim() : null);
const text = (v, max) => String(v ?? '').trim().slice(0, max) || null;

/**
 * @param {object} body           the posted form
 * @param {object} o
 * @param {boolean} o.owner       the bot owner is saving
 * @param {(id: string) => boolean} o.isChannel   may be saved: a channel of this server, or what was saved before
 * @returns {Record<string, string|number|null>} column -> value; a channel that is not this server's becomes null
 */
export function alertSettings(body = {}, { owner = false, isChannel = () => true } = {}) {
    const channel = (v) => { const c = id(v); return c && isChannel(c) ? c : null; };
    const out = {
        alert_channel_id: channel(body.alert_channel_id),
        unfollow_channel_id: channel(body.unfollow_channel_id),
        weekly_digest_dm_user_id: id(body.weekly_digest_dm_user_id),
        // Local only is the default; Gemini needs ai_cloud_consent as well (core/twitch-ai.js providerPlan).
        ai_provider_preference: ['gemini', 'ollama', 'fallback_chain'].includes(body.ai_provider_preference) ? body.ai_provider_preference : 'ollama',
        kbd_mode: ['off', 'detect', 'enforce'].includes(body.kbd_mode) ? body.kbd_mode : 'off',
    };
    for (const f of FLAGS) out[f] = body[f] ? 1 : 0;
    if (owner) {
        out.streamerbot_bridge_url = text(body.streamerbot_bridge_url, 500);
        out.streamerbot_bridge_enabled = body.streamerbot_bridge_enabled ? 1 : 0;
        out.ai_ollama_url = text(body.ai_ollama_url, 500);
        out.ai_ollama_model = text(body.ai_ollama_model, 100);
        out.ai_daily_call_cap = Math.max(10, Math.min(10000, Number(body.ai_daily_call_cap) || 200));
    }
    return out;
}

/** Channels of a server to choose from: text and announcement channels, and what was chosen before if it still exists. */
export function channelChoices(guild, saved = []) {
    const keep = saved.filter(Boolean).map(String);
    return [...(guild?.channels?.cache?.values?.() || [])].filter((c) => c.type === 0 || c.type === 5 || keep.includes(String(c.id)))
        .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)).map((c) => ({ id: String(c.id), name: c.name }));
}

/**
 * Save the form. `guild` is the server as its bot sees it, or null while no bot is connected (then ids are not checked).
 * @returns {Promise<'ok'|'member'>} 'member': the weekly summary would go to somebody who is not in this server; nothing saved
 */
export async function saveAlertSettings({ db, guildId, broadcasterId = null, body, owner = false, guild = null }) {
    const [[row]] = await db.execute(
        'SELECT alert_channel_id, unfollow_channel_id, weekly_digest_dm_user_id FROM twitch_analytics_alerts_config WHERE guild_id = ?', [guildId]);
    const before = row ? [row.alert_channel_id, row.unfollow_channel_id, row.weekly_digest_dm_user_id].filter(Boolean).map(String) : [];
    const known = guild?.channels?.cache;
    const set = alertSettings(body, { owner, isChannel: (c) => before.includes(c) || !known?.size || known.has(c) });
    const reader = set.weekly_digest_dm_user_id;
    if (reader && guild && !before.includes(reader)) {
        // 10007 Unknown Member, 10013 Unknown User. Any other answer says nothing about the member.
        const here = await guild.members.fetch(reader).then(() => true, (e) => ![10007, 10013].includes(Number(e?.code)));
        if (!here) return 'member';
    }
    const cols = Object.keys(set);
    await db.execute(
        `INSERT INTO twitch_analytics_alerts_config (guild_id, broadcaster_id, ${cols.join(', ')})
         VALUES (?, ?, ${cols.map(() => '?').join(', ')})
         ON DUPLICATE KEY UPDATE broadcaster_id = VALUES(broadcaster_id), ${cols.map((c) => `${c} = VALUES(${c})`).join(', ')}`,
        [guildId, broadcasterId, ...Object.values(set)]);
    return 'ok';
}
