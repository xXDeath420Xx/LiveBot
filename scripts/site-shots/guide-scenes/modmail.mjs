// Screenshots for the modmail guide: dashboard/views/partials/manage/modmail.ejs, and the Staff contact panel as the bot posts it
// (core/staff-contact-panel.js buildStaffContactPanel: the same texts and buttons).
import { buildStaffContactPanel } from '../../../core/staff-contact-panel.js';

export default async function ({ manage, discord, ctx, demo }) {
    const { guild, channel, categories, role } = demo;
    manage('modmail-page', 'modmail', {
        modmailConfig: { enabled: 1, category_id: categories[2].id, log_channel_id: channel['mod-log'].id, staff_role_id: role.moderators.id, greeting_message: '', close_message: '', anonymous_replies: 1 },
        modmailStats: { total_threads: 18, active_threads: 0, avg_response_time: '9 min', avg_resolution_time: '5 h' }, modmailThreads: [], modmailHistory: [], modmailBlockedUsers: [],
    }, { alt: 'The Modmail settings: switched on, with a category for conversations, the Moderators role, a log channel and anonymous replies.', guides: ['modmail'], height: 900, scrollTo: '#modmail-config-form' });

    const origin = () => ctx.av('x').slice(0, -'/__demo/x.png'.length);
    discord('modmail-panel', () => {
        const { embeds, components } = buildStaffContactPanel(guild.id);
        const e = embeds[0].toJSON();
        const STYLE = { 1: 'primary', 2: 'secondary', 3: 'success', 4: 'danger' };
        return {
            channel: 'support', ctx: { channels: [], roles: [], users: [] },
            messages: [{
                username: 'CertiFried Utility', avatarUrl: `${origin()}/images/CertiFried.png`,
                embeds: [{ color: `#${Number(e.color).toString(16).padStart(6, '0')}`, title: e.title, description: e.description }],
                buttons: components[0].toJSON().components.map((b) => ({ label: b.label, style: STYLE[b.style] })),
            }],
        };
    }, { alt: 'A message in #support titled Contact staff, with the buttons Report a user, Report a scam, Contact staff and Suggestion.', guides: ['modmail'] });
}
