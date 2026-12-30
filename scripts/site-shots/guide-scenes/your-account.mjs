// Screenshots for the your-account guide: views/settings-accounts.ejs with the rows core/linked-accounts.js would read, and
// views/settings-notifications.ejs. Everything in them is invented.
import { linkedAccounts } from '../../../core/linked-accounts.js';
import { CATEGORIES } from '../../../core/web-push/service.js';

export default async function ({ page, ctx, demo }) {
    const { user, guild, D } = demo;
    const rows = {
        community_twitch_links: [{ twitch_username: 'juniperplays', link_source: 'oauth' }],
        steam_links: [{ steam_id64: '76561190000000001', linked_at: D(2026, 11, 2), game_count: 214, sync_status: 'ok' }],
        spotify_links: [{ spotify_user: 'juniper.vale', linked_at: D(2026, 11, 12) }],
        stream_bot_channels: [{ platform: 'twitch', display_name: 'JuniperPlays', login: 'juniperplays' }],
    };
    const accounts = await linkedAccounts(user.id, { db: { execute: async (sql) => [rows[sql.match(/FROM\s+(\w+)/)[1]] || []] } });
    page('your-account-linked', 'settings-accounts', accounts, {
        alt: 'The Linked accounts page: Twitch, Steam and Spotify are linked and have an Unlink button, the others say how to link them.',
        guides: ['your-account'], height: 860,
    });

    ctx.stub(/^\/api\/push\/config$/, () => ({ ok: true, enabled: true, publicKey: 'demo' }));
    page('your-account-notifications', 'settings-notifications', () => ({
        ready: true, enabled: true, publicKey: 'demo',
        prefs: { categories: Object.fromEntries(CATEGORIES.map((c) => [c.key, c.default])), guilds: { [guild.id]: { mod_alerts: true, needs_fixing: true } } },
        categories: CATEGORIES.filter((c) => !c.ownerOnly), guilds: [{ id: guild.id, name: guild.name }, ...demo.otherGuilds.slice(0, 2).map((name, i) => ({ id: `10000000000000010${i}`, name }))],
        devices: [{ id: 1, label: 'Phone', kind: 'android', createdAt: D(2026, 11, 14), lastSuccessAt: D(2026, 11, 18) }],
    }), {
        alt: 'What to send: mod alerts, something needs fixing, go-live posts and more, and a table that says from which servers they come.',
        guides: ['your-account'], height: 860,
        prepare: { fn: () => { const h = document.querySelector('#pn-what-title'); window.scrollTo(0, Math.max(0, h.getBoundingClientRect().top + window.scrollY - 80)); } },
    });
}
