// Screenshots for the guide to a person's own tools. Texts copied from: core/personal-tools.js (addReminder: the first private
// message), core/reminder-manager.js (personalText), core/word-alerts.js (alertMessage) and commands/tools/my.js (remind). The page is the real template
// dashboard/views/settings-tools.ejs with an invented person's settings.
export default async function ({ discord, page, ctx, demo }) {
    const BOT = 'CertiFried Utility', M = demo.member;
    const B = () => ctx.av('x').slice(0, -'/__demo/x.png'.length);
    discord('your-tools-discord', () => ({
        dm: true, channel: BOT, topic: 'Private message',
        ctx: { users: [{ id: demo.BOT_ID, name: BOT }] },
        messages: [
            { username: BOT, avatarUrl: `${B()}/images/CertiFried.png`, time: 'Yesterday at 6:02 PM',
                content: 'Your CertiFried reminders arrive here. The first one is set for **Friday, November 20, 2026 8:00 PM**.' },
            { username: BOT, avatarUrl: `${B()}/images/CertiFried.png`, time: 'Today at 8:00 PM',
                content: '**Reminder:** Water the plants\n-# This comes every day. Stop it with /my reminders.' },
        ],
    }), {
        alt: 'A private chat with CertiFried: first the note that reminders arrive here, then the reminder "Water the plants" at the time that was set, with a small line on how to stop it.',
        guides: ['your-tools'],
    });
    discord('your-tools-words', () => ({
        dm: true, channel: BOT, topic: 'Private message',
        ctx: { users: [{ id: demo.BOT_ID, name: BOT }], channels: demo.channels.map((c) => ({ id: c.id, name: c.name })) },
        messages: [
            { username: BOT, avatarUrl: `${B()}/images/CertiFried.png`, time: 'Today at 7:31 PM',
                content: `${M.hazel.displayName} wrote **movie night** in <#${demo.channels[0].id}>, ${demo.guild.name}.\n-# You follow this word there. Stop with the button, with /words in the server, or on https://certifriedmultitool.com/settings/tools.`,
                buttons: [{ label: 'Open the message', style: 'link' }, { label: 'Stop following this word', style: 'secondary' }] },
        ],
    }), {
        alt: 'A private message from CertiFried: Hazel Marsh wrote "movie night" in a channel of Maple Hollow, with a button that opens the message and one that stops following the word.',
        guides: ['your-tools'],
    });
    page('your-tools-page', 'settings-tools', () => ({
        note: null, servers: [], zones: ['America/New_York', 'Europe/Berlin'], now: 'Fri, Nov 20 · 18:02 CET', language: 'en',
        time: { time_zone: 'Europe/Berlin', time_format: '24', private_mode: 0 },
        languages: [{ code: 'en', name: 'English', label: 'English' }, { code: 'de', name: 'Deutsch', label: 'German' }],
        reminders: [
            { id: 1, text: 'Water the plants', at: '2026-11-20T19:00:00.000Z', when: 'Fri, Nov 20 · 20:00 CET', every: 'every day', inChannel: false },
            { id: 2, text: 'Send Hazel the photos from the meetup', at: '2026-11-23T08:00:00.000Z', when: 'Mon, Nov 23 · 09:00 CET', every: null, inChannel: false },
        ],
    }), {
        alt: 'The Your tools page: a button to add CertiFried to your own account, then your time zone, the language of your translations and your reminders.',
        guides: ['your-tools'], height: 1180,
    });
}
