// Screenshot for the clear-channels guide: dashboard/views/partials/manage/smart-purge.ejs with two invented rules (channel_purge_rules rows).
export default async function ({ manage, demo }) {
    const { channel, D } = demo;
    const rule = (o) => ({ enabled: 1, dry_run: 0, target: 'all', match_mode: 'any', filters: '{}', exempt_pinned: 1, exempt_bots: 0, exempt_role_ids: '[]', exempt_user_ids: '[]', total_deleted: 0, last_deleted: 0, last_run_at: D(2026, 11, 18, 19, 30), scan_complete: 1, last_error: null, ...o });
    manage('clear-channels-page', 'smart-purge', {
        purgeRules: [
            rule({ id: 1, name: 'Promotion posts go after a day', channel_id: channel['stream-alerts'].id, delete_after_seconds: 86400, total_deleted: 212, last_deleted: 3 }),
            rule({ id: 2, name: 'Pictures only', channel_id: channel.starboard.id, delete_after_seconds: 3600, target: 'non_matching', filters: JSON.stringify({ has_image: true }), total_deleted: 0, dry_run: 1 }),
        ],
    }, { alt: 'The Smart purge rules page with two rules: one deletes every message a day after it was posted, the other everything except pictures after an hour, as a dry run.', guides: ['clear-channels'], height: 780 });
}
