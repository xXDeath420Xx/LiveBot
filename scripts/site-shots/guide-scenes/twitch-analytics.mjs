// Screenshots for the twitch-analytics guide: dashboard/views/twitch-analytics.ejs with a month of invented streams, in the shape
// dashboard/routes/twitch-analytics-page.js hands it over (renderAnalytics).
export default async function ({ page, ctx, demo }) {
    const { guild, channel, streamers: S } = demo;
    const DAY = 86_400_000, end = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 22 * 3_600_000;
    const at = (daysAgo, hour, min = 0) => new Date(end - daysAgo * DAY - 22 * 3_600_000 + (hour * 60 + min) * 60_000).toISOString();
    const wave = (i, base, swing) => Math.round(base + swing * Math.sin(i * 1.7) + (swing / 2) * Math.cos(i * 0.6));

    const sessions = Array.from({ length: 13 }, (_, i) => ({
        id: 13 - i, started_at: at(i * 2 + 1, 18), ended_at: at(i * 2 + 1, 21, 20), duration_minutes: 200, peak_viewers: wave(i, 86 - i * 2, 14), avg_viewers: wave(i, 58 - i, 9),
        total_msgs: wave(i, 1450, 320), unique_chatters: wave(i, 64, 12), total_follows: wave(i, 9, 4), total_subs: wave(i, 4, 2), total_gift_subs: 1, total_bits: wave(i, 420, 180), total_raids_in: i % 3 ? 0 : 1,
        total_mod_actions: 2, title_at_start: 'Quiet building and questions', primary_category_name: i % 3 ? 'Minecraft' : 'Just Chatting', title_change_count: 1, category_change_count: 1,
    }));
    const live = [];
    for (const s of [...sessions].reverse()) for (let k = 0; k < 7; k++) live.push({ t: new Date(s.started_at).getTime() + k * 30 * 60_000, avg: Math.max(8, s.avg_viewers - Math.abs(3 - k) * 7), peak: Math.max(10, s.peak_viewers - Math.abs(3 - k) * 8), msgs: 90 + k * 14 });
    const hoursGrid = Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (_, h) => ([1, 3, 5, 6].includes(d) && h >= 18 && h <= 21 ? 60 + d * 9 + (h === 19 ? 40 : 0) : 0)));
    const daily = Array.from({ length: 30 }, (_, i) => ({ date: at(29 - i, 0).slice(0, 10), follows: i % 2 ? wave(i, 9, 4) : 1, subs: i % 2 ? 4 : 0, gift_subs: 0, bits: i % 2 ? wave(i, 420, 160) : 0, live_min: i % 2 ? 200 : 0 }));

    const data = {
        sessions, capture: {}, clipsMade: { total: 11, rate_per_hour_live: 0.25 }, dataSince: at(210, 10),
        headline: { live_minutes: 2600, stream_days: 13, peak_viewers: 104, avg_viewers: 53, total_msgs: 18_940, total_follows: 121, total_subs: 47, total_gift_subs: 9, total_bits: 5_300, total_raids: 5, total_mod_actions: 26 },
        headlineDisplay: { total_follows: 121, total_subs: 47, total_bits: 5_300, total_msgs: 18_940, follows_source: 'window', subs_source: 'window', bits_source: 'window' },
        backfill: { follower_count: 2_840, subscriber_count: 96, last_run_at: at(0, 3) }, deltas: { live_minutes: 8, peak_viewers: 12, avg_viewers: 6, total_msgs: 15, total_follows: 22, total_subs: 9, total_bits: -4 },
        engagement: { viewer_hours: 2296, msgs_per_viewer_hour: 8.2, follows_per_viewer_hour: 0.05, subs_per_viewer_hour: 0.02, bits_per_viewer_hour: 2.3, mod_actions_per_1k_msgs: 1.4, avg_chatters: 41, peak_chatters: 78, sub_conversion_pct: 39 },
        churn: { new_subs: 47, ended_subs: 31, net: 16 }, viewerTimeline: live, dailyGrowth: daily, hoursGrid,
        topGames: [{ game: 'Minecraft', category_name: 'Minecraft', minutes: 1800, avg_viewers: 55, peak_viewers: 104 }], titleChanges: { title_changes: 14, category_changes: 9 }, adBreaksSummary: { n: 12, s: 1080, auto_n: 12 },
        charitySummary: { raised: 0, campaigns: 0, events: 0 }, topRewards: [], hypeTrains: [], goals: [], polls: [], predictions: [], shoutouts: [], resubs: [], vipMod: [], recentAlerts: [], categoryHistory: [],
        chattersSummary: {}, linkedMembers: { total: 38, vips: 4, mods: 5, subs: 0, synced_24h: 38, synced_7d: 38 }, clipsSummary: { total: 11, daily: [], recent: [], rate_per_hour_live: 0.25 }, teams: [],
        subsHealth: { total_expected: 39, enabled: 39, degraded: [], missing: [], conduit: null, last_ingest: { last_snapshot: at(1, 21), last_hype: at(5, 20), last_ad: at(1, 20), last_category_change: at(1, 18) } },
        chatVelocity: live.map((p) => ({ t: p.t, msgs: p.msgs * 3 })), dowStats: Array.from({ length: 7 }, (_, d) => ({ dow: d, sessions: [1, 3, 5, 6].includes(d) ? 3 : 0, avg_viewers: 40 + d * 3, total_msgs: 2400 + d * 300 })),
        subTierBreakdown: null, followerAgeHistogram: null, bannedSummary: {}, topVods: [], topClips: [], bitsLeaderboard: [], customRewards: [], backfillHistory: [],
        alertsConfig: { alert_channel_id: channel['stream-alerts'].id, unfollow_channel_id: null, notify_hype_train: 1, notify_record_peak: 1, notify_goal_reached: 1, notify_raid_in: 0, notify_chatter_watch: 1, weekly_digest_enabled: 1,
            chat_sampling_enabled: 1, chatter_identities_enabled: 1, kbd_mode: 'off', ai_enabled: 0, ai_pii_redaction: 1, ai_provider_preference: 'ollama', ai_cloud_consent: 0 },
        knownBotBans: { counts: {}, recent: [] }, kbdActions: { counts: {}, recent: [] }, shareTokens: [], userPrefs: { timezone: 'UTC', auto_refresh_enabled: 0 }, collapsedSections: [], gamesCache: {},
        milestones: { biggest_peak: { milestone_value: 104, label: 'Community build night', achieved_at: at(3, 20) }, longest_stream: { milestone_value: 384, label: 'Winter marathon', achieved_at: at(17, 12) }, longest_streak: { milestone_value: 6, label: 'Six days in a row' }, most_chat: { milestone_value: 2210, achieved_at: at(3, 20) } },
        unbanEvents: [], chatNoticeTypes: [], chatSettingsTimeline: [], topChatters: [], suspiciousUsers: [], warnings: [], unbanRequests: [], shieldModeEvents: [], guestStarSessions: [], automodSettings: null, blockedTerms: [], channelEditors: [],
        chatterWatch: [], chatSampleStats: null, anomalyBySeverity: [], anomalyByType: [], topChattersByMsgs: [], topWords: [], churnBreakdown: [], churnEvents: [], clipDelta: [], redemptionRewards: [], followedChannels: [],
    };
    const scopes = ['channel:read:hype_train', 'channel:read:goals', 'channel:read:ads', 'channel:read:charity', 'channel:read:redemptions', 'channel:read:polls', 'channel:read:predictions', 'moderator:read:shoutouts', 'moderator:read:chatters',
        'moderator:read:moderators', 'moderator:read:vips', 'moderator:read:banned_users', 'moderator:read:chat_messages', 'moderator:read:chat_settings', 'moderator:read:followers', 'channel:read:subscriptions', 'bits:read', 'channel:moderate', 'user:read:chat', 'user:bot'];
    const locals = {
        user: demo.user, guildId: guild.id, guildName: guild.name, range: '30d',
        ranges: { '24h': { label: 'Last 24 hours' }, '7d': { label: 'Last 7 days' }, '30d': { label: 'Last 30 days' }, '90d': { label: 'Last 90 days' } },
        broadcaster: { login: S.rowan.name, scopes, tier_b_granted: false, tier_b_scopes: [], needs_reauth: false, role_sync_configured: true },
        data, backfillStatus: null, isSuperAdmin: false, shareMode: false,
        channels: ['stream-alerts', 'new-videos', 'mod-log', 'general'].map((n) => channel[n]).filter(Boolean).map((c) => ({ id: c.id, name: c.name })),
    };
    /** Open a tab of the page and put one of its parts at the top of the picture. */
    const openTab = ([tab, sel, above]) => {
        document.querySelector(`.tab-nav [data-tab="${tab}"]`).click();
        const el = document.querySelector(sel);
        window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - above));
        return new Promise((r) => setTimeout(r, 900));   // the charts draw
    };
    page('twitch-analytics-audience', 'twitch-analytics', locals, {
        alt: 'Twitch analytics of an invented channel, Audience tab: live time, peak viewers, chat, follows, subs and bits of the last 30 days, records, and the viewer chart.',
        guides: ['twitch-analytics'], height: 860, prepare: { fn: openTab, arg: ['audience', '.tab-nav', 90] },
    });
    page('twitch-analytics-alerts', 'twitch-analytics', locals, {
        alt: 'Alerts and tools tab: alerts posted in #stream-alerts, with hype trains, viewer records, goals, the watch list and the weekly summary ticked.',
        guides: ['twitch-analytics'], height: 760, prepare: { fn: openTab, arg: ['admin', '#admin', 160] },
    });
}
