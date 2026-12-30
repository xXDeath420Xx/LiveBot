/*
 * Game news: a watcher (`id`) with the newest thing its source has now, read as the watcher reads it, or the watcher that is being added.
 * A source somebody is still typing is not read; one from the catalogue is.
 */
import pool from '../../utils/db.js';
import { buildConfig, getPreset } from '../game-news-presets.js';
import { PROVIDERS, itemPost } from '../game-patch-watcher-manager.js';
import { fromSite } from './outside.js';
import { dayOf, span } from './when.js';

const parsed = (config) => (typeof config === 'string' ? JSON.parse(config || '{}') : config ?? {});
const words = (text) => (text ?? '').split(',').map((w) => w.trim()).filter(Boolean);

function added(form) {
    const preset = getPreset(form.text('preset_key'));
    const custom = form.text('preset_key') === '__custom__';
    if (!preset && !custom) return { game_label: 'Game name', provider: null, is_enabled: 1, chosen: false };
    return { is_enabled: 1, chosen: true, preset_key: preset?.key ?? null, provider: preset?.provider ?? form.one('provider', 'rss', ['rss', 'steam-news', 'twitter-rss']), game_label: preset?.label ?? form.text('game_label', null, 80) ?? 'Game name', provider_config: preset ? preset.config : null };
}

export default {
    async settings({ guild, form, id }) {
        const [[row]] = id ? await pool.execute('SELECT * FROM game_patch_watchers WHERE id = ? AND guild_id = ?', [id, guild.id]) : [[added(form)]];
        if (!row) return null;
        const saved = parsed(row.provider_config);
        const list = (key) => (form.has(key) ? words(form.text(key, null, 500)) : saved[key] ?? []);
        return {
            ...row, chosen: row.chosen ?? true, channelId: form.id('channel_id', row.channel_id), role_ping_id: form.id('role_ping_id', row.role_ping_id), minutes: form.number('check_interval_minutes', row.check_interval_minutes || 15, 5, 1440),
            config: row.provider_config == null ? null : { ...(getPreset(row.preset_key) ? buildConfig({ preset_key: row.preset_key }) : saved), include: list('include'), exclude: list('exclude') },
        };
    },
    channel: (s) => s.channelId,
    next: async (s) => (!s.chosen ? { missing: ['choose a game or source'] } : !Number(s.is_enabled) ? { missing: ['it is paused'] } : `when ${s.game_label} has something new, looked at every ${span(s.minutes)}`),
    async build(s) {
        const items = s.config && PROVIDERS[s.provider] ? await fromSite(`news:${s.provider}:${JSON.stringify(s.config)}`, () => PROVIDERS[s.provider](s.config, s)) : null;
        if (items?.length) return { message: itemPost(s, items[0]), from: `the newest item of ${s.game_label}${items[0].posted_at ? `, ${dayOf(items[0].posted_at)}` : ''}` };
        const example = { title: 'Patch notes for the latest update', url: 'https://example.com/', description: 'The first part of the article, up to about 1,900 characters, so that members can read the changes without leaving Discord.', posted_at: new Date().toISOString() };
        return { message: itemPost(s, example), example: items ? 'the source has nothing that gets past the words you set, so this item is made up' : s.config ? 'the source did not answer just now, so this item is made up' : 'the item is made up' };
    },
};
