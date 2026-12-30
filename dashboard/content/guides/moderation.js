// Checked against: commands/admin/admin.js + admin-mod-handler.js, warn.js, timeout.js, kick.js, history.js, commands/admin/moderation.js,
// core/moderation-manager.js, core/escalation-manager.js, core/automod.js, core/log-manager.js, core/log-actions.js,
// commands/admin/ban.js + core/ban-requests.js, commands/admin/logs-setup.js + core/logs-setup-plan.js, core/deleted-pings.js,
// dashboard/views/partials/manage/moderation.ejs, automod.ejs, logging.ejs, _member-moderation.ejs, core/member-actions.js,
// dashboard/routes/api/features/member-moderation.js, core/member-erase.js + _erase-members.ejs, commands/admin/erase.js.
export default {
    slug: 'moderation',
    title: 'Moderation, AutoMod and logs',
    area: 'moderation',
    summary: 'Warn, time out, kick and ban with a record of every action, let AutoMod handle the obvious cases, and log what happens.',
    result: {
        image: 'moderation-discord',
        caption: 'A warning in the moderation log channel.',
    },
    before: [
        'Moderators do not need **Manage Server**: `/warn`, `/timeout` and `/history` are there for everybody with **Timeout Members**, `/kick` for everybody with **Kick Members**. The other moderation commands are under `/admin`, which needs **Manage Server**. To give a command to other roles, use **Server Settings**, **Integrations** in Discord.',
        'Each command also asks for its own Discord permission (**Ban Members** to ban, **Kick Members** to kick, **Timeout Members** to time out, **Manage Messages** to purge, **Manage Roles** to quarantine), and works only on members who rank below you. The server owner and administrators can use all of them on anyone the bot can act on.',
    ],
    steps: [
        {
            title: 'Pick the log channel and mute role',
            text: [
                'On the dashboard, open **Safety**, then **Moderation**. Set the **Moderation log channel**, where every warning, timeout, kick and ban is posted, and the **Mute role**. Muted members have it for as long as their timeout lasts. A role with staff permissions is not given to them.',
                'Under **Messages to members** you choose which actions send the member a DM and what it says.',
                'Each action gets this server\'s next case number, counted from 1 in every server, and the log shows it as **Case 12 | Ban | name**. Turn on **Announce actions in the channel** to have ban, kick, unban, timeout and warn commands also post a short line where they were used, such as "**name** was banned. Spamming"; the moderator still gets the private confirmation.',
            ],
            image: 'moderation-page',
        },
        {
            title: 'Use the moderation commands',
            text: [
                '`/warn`, `/timeout` and `/kick` take a member and a reason. A timeout lasts up to 28 days (`duration:2h`), or as long as the default on the Moderation page when you leave the length out; `duration:off` ends it early. `/history user:` shows the last 10 entries for a member. Reasons you type often can have a short form: add them under **Short reasons** on the Moderation page, and typing the short form alone saves the full text. All four can also be typed, for example `!warn @Fennel Spoilers outside #spoilers`.',
                '`/admin mod ban` and `unban` do the same for bans. A ban can end on its own: `duration:7d`. `/admin mod purge` deletes up to 100 recent messages, filtered to one member, bots, text, links or files.',
                '`/ban` lets moderators without Ban Members ask for a ban: it kicks the member and posts a request that an admin approves or declines. Members with Ban Members ban straight away. Pick the request channel and any extra approver or requester roles under **Ban requests** on the Moderation page; adding an approver role takes Ban Members, adding a requester role Kick Members. `/ban` is not in every server\'s `/` menu: every custom bot has it, and the main bot has it only in the servers it has been added to. Typed as a message it works in the same servers only, and where it is missing the Moderation page does not show **Ban requests**.',
            ],
            command: '/warn user:@Fennel reason:Spoilers outside #spoilers',
        },
        {
            title: 'Act on one member from the dashboard',
            text: [
                'Open **Roles**, then **Members**, and look the member up by name, mention or user ID; or select a case number under **Recent infractions** on the Moderation page. **Warn**, **Time out**, **Kick**, **Ban**, **Unban** and **Add note** do the same as the commands, with the same checks: your own Discord permission, and only members who rank below you. Each one asks for a reason first, gets a case number and is posted in the moderation log with your name and **Dashboard**.',
                'A note is for staff only. The member is not told, and it does not count for escalation rules. Where every member can read the moderation log, the log says only that there is a note, and a typed `!history` leaves notes out.',
                'Every case of the member is listed below the buttons. **Edit reason** and **Remove** need **Timeout Members** or **Manage Server**. Removing a case does not undo the ban or timeout itself. The moderation log says who changed what, and **Recent changes** on the same page keeps the old case for 180 days with a **Revert** button.',
            ],
        },
        {
            title: 'Add escalation rules',
            text: [
                'An escalation rule acts on repeat offenders: for example, 3 **Infractions** **Within (hours)** 24 gives a timeout. **Action** is Timeout, Kick or Ban. When several rules match, the one with the highest count runs.',
                'Warnings, timeouts, kicks and bans count, by moderators and by AutoMod. Unmutes, unbans, the records the raid and self-bot detectors keep, and the action the escalation itself takes do not, and `/admin mod clearinfractions` starts the count again. The member gets the DM set under **Messages to members** for that action, or none if it is switched off.',
                'What the spam protections record counts only when you switch on **Spam protection counts too**. Then a record by adaptive spam, by the spam limits or by a Message spam rule with longer and longer timeouts counts like a warning. Records less than ten minutes apart are one, because one burst of spam often makes several, and an alert that only told staff never counts. `/moderation settings` shows the rules and this switch in Discord, and changes the switch.',
            ],
        },
        {
            title: 'Turn on AutoMod rules',
            text: [
                'On the **AutoMod** page, add a rule and pick its **Filter type**: Banned words, Mass mentions, All caps or Message spam. Then pick what happens: delete the message, or delete it and warn, mute, kick or ban the member.',
                'Each rule can ignore roles and channels, so staff and bot channels are left alone. The switch in the list pauses a rule without losing its settings.',
                'There are two word lists. **Filtered words** deletes the message and asks your moderators what to do; it catches respellings and can match whole words only. A **Banned words** rule matches anywhere, inside longer words too, and acts at once. **Filtered words** and the link and invite filters also look at what members type into commands and forms when the bot shows it to others, such as a tag or a poll. Reports and tickets are left alone.',
                '**Warn automatically**, under **Filtered words**, also records a warning for the member and shows them the message you wrote. Your moderators still get the buttons to mute, kick or ban.',
                '**Own patterns** catch what the rules have no name for: a phrase, one exact message, links to one website or a regular expression. Each shows how often it caught something; press **Wrong catch** when it should not have.',
            ],
            image: 'automod-page',
        },
        {
            title: 'Log what happens',
            text: [
                'Open **Safety**, then **Logging**. Choose a **Default log channel** and tick the events to record, such as deleted and edited messages, joins and leaves, and bans. Each kind of event can go to its own channel instead.',
                '`/manage logs-setup apply` does this in one go: it creates private log channels under a **CF Logs** category (moderation, members, messages, voice, channels, roles, invites, webhooks, events and system) and routes every kind of event to one of them. `preview` shows what it would do first. Categories you already unticked on the Logging page stay off.',
                'Every log says who did it, from Discord\'s own audit log: give the bot the **View Audit Log** permission. When the bot did it, the log says for whom, such as the moderator who used the command or the admin on the dashboard. The **Action log** page keeps the same for a year, and finds what a member did or what was done to them.',
                'Channels that a bot renames every few minutes to show a member count or the time are left out. **Also log counter channels** on the Logging page brings them back. The same goes for temporary voice channels: when one is made, changed by its owner or deleted, the log leaves that out until you turn on **Also log temporary voice channels**. Who joined, moved and left is always logged.',
                '**Deleted pings** on the same page answers "who pinged me?". Switch on **Say who pinged when the message is deleted**, and when a message that pinged a person, a role or everyone is gone within 5 minutes (**Deleted within**, up to 30), the bot says in that channel who wrote it. Nobody is pinged again. It stays quiet when a moderator or the bot removed the message, in tickets, in channels your members cannot read, and in the ignored channels. The bot needs View Audit Log for this. **Show what it said** adds the text, except for members who opted out of message logging.',
            ],
            image: 'logging-page',
        },
        {
            title: 'Erase people who have left',
            text: [
                'At the end of the **Moderation** page, **Erase former members** deletes what people who have left wrote in your server, and what bots posted about them. Only administrators can do it. Press **Count** first: it reads every channel, which takes minutes, and deletes nothing. Then you see how many messages would go, in which channels, whose they are and what stays.',
                '**Erase them** asks once more and then deletes exactly what the count showed. Discord has no undo for that. With **Keep a copy for 30 days** on, administrators can download the texts as a file for that long; pictures and files are not in it.',
                'Channels for moderation logs and cases stay unless you say otherwise, so that you can still see why somebody was banned. Add others under **Channels to leave alone**. What other members wrote stays too, also when it mentions the person, and so does a bot post that names somebody else as well. **Also delete what mentions them** changes that.',
                '**Erase people automatically** does it for whoever leaves from then on, once the **Waiting time** is over. It is off until you switch it on.',
            ],
            command: '/utilities erase backfill',
        },
    ],
    notes: [
        'Banned words match anywhere in a message, including inside longer words.',
        'Message spam catches the same or nearly the same message sent again and again (**Message limit** copies within the **Time window**), not fast typing. It deletes the copies and keeps deleting the sender\'s messages until they stop for a minute. Warn, mute, kick and ban happen as soon as the spam is caught. **Delete and time out, longer each time** waits until the spam stops, then gives 1 minute, then 5, 15, 30 and so on up to a day for repeat spam within 24 hours.',
        '**Protected roles** on the Moderation page can never be warned, muted, kicked, banned or quarantined with the bot.',
        '`/modreason` saves short reasons, so `gh` can stand for a longer one. Type the short reason as the whole reason in `/warn`, `/timeout`, `/kick`, `/ban` or an `/admin mod` command. `/modreason` itself is in the same servers as `/ban`; **Short reasons** on the Moderation page are there for every server.',
    ],
    related: ['raid-protection', 'support-tickets', 'privacy'],
};
