// Checked against: the automod-spam, automod-heat and invite-policy settings in core/feature-config-spec.js (limits, defaults, notes), core/automod-heat.js,
// events/inviteCreate.js, core/channel-post-rules.js and dashboard/views/partials/manage/channel-post-rules.ejs.
export default {
    slug: 'spam-limits',
    title: 'Spam limits, invite rules and rules for one channel',
    area: 'moderation',
    summary: 'Limit how fast members can post, let small offences add up, keep invite links short-lived, and decide what may be posted in a channel.',
    result: {
        image: 'spam-limits-page',
        caption: 'The Spam limits page: how much one member may post, and what happens above that.',
    },
    before: [
        'You need **Manage Server**. All four pages are on the dashboard under **Safety**: **Spam limits**, **AutoMod heat**, **Invite link rules** and **Channel post rules**. Each is off until you switch it on.',
    ],
    steps: [
        {
            title: 'Limit how much one member can post',
            text: [
                'On **Spam limits**, set the most messages in a time window (5 in 10 seconds to begin with), the most mentions in one message, the longest run of emoji and the most repeats of one character. Sending the same message more than 3 times in the window counts too.',
                '**What happens** always deletes the message, and warns the member, times them out for 10 minutes or kicks them. A warning here is a short note in the channel. Whichever it is, the member\'s record gets an entry named Spam.',
            ],
            image: 'spam-limits-page',
        },
        {
            title: 'Let small offences add up',
            text: [
                '**AutoMod heat** gives points for each rule somebody breaks. The points run out after a while (60 minutes to begin with). When a member reaches a number you set, they are warned, timed out, kicked or banned.',
                'With it on, AutoMod rules set to delete, warn or mute only add points and leave the message up until a step is reached. Rules set to kick or ban still act at once.',
                '**Heat carries on after a step** decides what happens to somebody who goes on. Off, their points start again at zero after a step, so they get the lowest step again and again. On, the points stay until they run out, so they get the next step: after the warning the timeout, then the kick or the ban. Between two steps only their message is deleted, and at the last step every further offence gets it again.',
            ],
        },
        {
            title: 'Keep invite links short-lived',
            text: [
                '**Invite link rules** checks every invite somebody makes. A single-use invite that ends within your limit stays. Any other is deleted: staff and the roles you choose get a single-use one by direct message, and everybody else is told why.',
                'Invites that existed before are not touched. To delete invites that members post in chat, use the invite filter on **Raid lockdown**.',
            ],
        },
        {
            title: 'Set rules for one channel',
            text: [
                'On **Channel post rules**, choose a channel under **Add a channel**. It starts with pictures only, and posts that break the rules are deleted and the member is told why.',
                'You can also ask for a level, for a number of messages elsewhere or for days in the server, leave out links to certain sites, and set how long a member waits between two posts. Nothing changes until you save.',
            ],
        },
    ],
    notes: [
        'Administrators, the server owner, and the roles and channels an AutoMod rule ignores are never checked by the spam limits.',
        'Members with **Manage Messages** or **Manage Channels** can always post in a channel with rules.',
        'For members who keep getting warned, use the escalation rules on **Moderation**. `/moderation settings` shows them in Discord together with AutoMod heat.',
    ],
    related: ['moderation', 'spam-filters', 'raid-protection'],
};
