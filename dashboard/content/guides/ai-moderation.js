// Checked against: core/ai-moderation.js and ai-moderation-logic.js (when the AI is asked, categories, actions and their limits), core/auto-escalation.js
// ("Act on its own"), dashboard/views/partials/manage/ai-moderation.ejs and mod-accuracy.ejs.
export default {
    slug: 'ai-moderation',
    title: 'AI moderation',
    area: 'moderation',
    summary: 'A second look at messages the other filters let through, with your moderators deciding unless you say otherwise.',
    result: {
        image: 'ai-moderation-page',
        caption: 'What happens for each kind of problem. Everything starts as a card for your moderators; here a few are set to more.',
    },
    before: [
        'You need **Manage Server** or a bot-manager role. The pages are on the dashboard under **Safety**: **AI moderation** and **Moderation accuracy**.',
    ],
    steps: [
        {
            title: 'Know what it looks at',
            text: [
                'Quick checks run on every message that got past the other filters. Only when they are unsure is the AI asked. It looks for scams, crypto and giveaway fraud, bad links, impersonation, spam bots, raids, harassment, sexual content, self-harm and ways around your filters.',
                'It never reads direct messages. Staff, the shared allowlist, ignored channels and age-restricted channels are left out.',
            ],
        },
        {
            title: 'Turn it on',
            text: [
                'Until you set **Check messages with AI moderation** yourself, it follows **Phishing links**: on when that is on. Catches are posted in the evidence channel you choose on **Message threats** and wait in the review queue there.',
                '**Confidence bar** is how sure it has to be. Higher means fewer false alarms and more misses.',
            ],
        },
        {
            title: 'Decide what happens for each kind',
            text: [
                'Everything starts as **Log + mod card**: the message stays up, and your moderators get a card with **Ban** and **Dismiss**. You can have the bot delete the message, time the member out or ban instead.',
                'A ban needs very high certainty and other strong signs; without them it becomes a timeout or a delete. Harassment and sexual content go up to a timeout at most. Self-harm is only ever a card, so that somebody can reach out.',
            ],
            image: 'ai-moderation-page',
        },
        {
            title: 'Let it deal with clear cases (optional)',
            text: [
                'Under **Act on its own**, the bot can act without waiting for a moderator when caught content is posted in several channels, when a message matches a scam you confirmed before, or when several new members post the same thing at once.',
                'It applies to catches from every filter. Each card says what was done and why and has an **Undo** button. All of it is off until you switch it on.',
            ],
        },
        {
            title: 'Teach it',
            text: [
                'Under **Catches**, confirm a catch or mark it as fine. A confirmed scam is recognised at once the next time. A catch you mark as fine makes the signs behind it count for less.',
                '**Try a message** shows what it would make of a text. Nothing is posted or recorded.',
            ],
        },
        {
            title: 'See how well it does',
            text: [
                '**Moderation accuracy** shows, for every filter, how much it caught, what the bot did by itself and how often your staff undid it, week by week.',
            ],
        },
    ],
    notes: [
        'Messages are checked on CertiFried\'s own computers. Google\'s model is only asked when those cannot be reached; **Cloud fallback** switches that off. Messages of members who opted out of message logging are never sent to it.',
        'When you confirm a scam, a fingerprint of it goes on a list the other servers use, so they recognise it too. It holds no names and no whole messages. You can switch that off, and still use the list.',
        'At most 400 messages a day are sent to the AI at first; **Daily limit** changes it. The same text is only asked once.',
    ],
    related: ['scam-links', 'spam-filters', 'moderation', 'privacy'],
};
