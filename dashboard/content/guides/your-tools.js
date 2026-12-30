// Checked against: commands/tools/my.js (every subcommand and option), core/personal-install.js, core/personal-tools.js (reminders),
// core/word-alerts.js, core/word-alerts-logic.js, commands/community/words.js, core/feature-config-spec.js ('word-alerts'),
// core/timezone-manager.js (parseWhen: how a time is read), commands/context/translate-message.js and user-info.js (the right-click menus),
// dashboard/routes/my-tools.js, dashboard/views/settings-tools.ejs.
export default {
    slug: 'your-tools',
    title: 'Your own tools, in any server',
    area: 'tools',
    summary: 'Add CertiFried to your own Discord account and translate messages, set reminders, and look up the time and the weather, in any server and in private chats. And hear when somebody writes a word you follow.',
    result: {
        image: 'your-tools-discord',
        caption: 'Your reminder arrives as a private message. What you ask with /my is answered where you are, and only you see it.',
    },
    before: [
        'You need no permission, and the server you are in does not need CertiFried. It works in private chats and group chats too.',
    ],
    steps: [
        {
            title: 'Add CertiFried to your account',
            text: [
                'Open the menu behind your picture at the top right, choose [Your tools](/settings/tools) and press **Add to your account**, or use [this link](/invite?account=1). Discord asks you to confirm.',
                'Then type `/my` in any chat and pick what you want. To take it off again, open Discord\'s **User settings**, **Authorized apps**, and remove CertiFried there.',
            ],
        },
        {
            title: 'Set your time zone',
            text: [
                'A city is enough, such as `Berlin` or `New York`. `clock:` chooses between 8:00 PM and 20:00. Times you write are then read in your zone, also after the clocks change.',
            ],
            command: '/my zone zone:Berlin',
        },
        {
            title: 'Translate',
            text: [
                'Right-click a message, or hold it on a phone, and choose **Apps**, then **Translate**. You read it in your own language: the one you chose with `/my language`, otherwise the one of your Discord.',
                '`/my translate` translates what you type. Add `to:` for another language. Any of 50 languages work.',
            ],
            command: '/my translate text:See you tomorrow to:French',
        },
        {
            title: 'Set a reminder',
            text: [
                'Write the time as you would say it: `2h`, `tomorrow 8pm`, `friday 18:30` or `2027-01-05 09:00`. A day without a time means nine in the morning. `repeat:` sends it every day or every week until you delete it.',
                'It arrives as a private message from CertiFried. The first one is announced right away, so you know that messages reach you.',
                '`/my reminders` lists them and deletes one. [Your tools](/settings/tools) shows the same list.',
            ],
            command: '/my remind when:tomorrow 8pm about:Water the plants',
            image: 'your-tools-page',
        },
        {
            title: 'Look up a time or the weather',
            text: [
                '`/my time` tells you the time somewhere else, and `/my convert` turns a time there into yours. `/my weather` shows the weather now, or the next seven days with `week:`.',
            ],
            command: '/my convert time:8pm from:Tokyo',
        },
        {
            title: 'Hear when somebody writes a word you follow',
            text: [
                'This one works in servers that have CertiFried and switched **Word alerts** on. Type `/words add` there, or use [Your tools](/settings/tools#words). When somebody writes the word in a channel you can read, you get a private message that says who and where, with a link.',
                'You hear about a word at most once in five minutes in each channel, never about your own messages, and not while you are writing in that channel yourself. What comes within a minute of the last message is sent together. The button under the message stops it, and so does `/words remove`.',
                'Staff: open **Community**, then **Word alerts**, on the dashboard. It is off until you switch it on, and you can leave out channels such as support. Nobody but the member sees which words they follow.',
            ],
            command: '/words add word:movie night',
            image: 'your-tools-words',
        },
    ],
    notes: [
        'Only you see the answers, and no server sees that you used it. In a server that has CertiFried, `/timezone`, `/weather` and the other commands work as before.',
        'CertiFried keeps your time zone, your language and your reminders until you delete them or they are sent. It does not keep what you translate, the places you ask the weather for, or where you use the tools. `/my data` says the same.',
        'Authors who asked not to be translated are left alone here too.',
    ],
    related: ['your-account', 'reminders-utilities', 'translation', 'weather-timezones'],
};
