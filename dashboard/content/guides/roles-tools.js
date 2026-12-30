// Checked against: dashboard/views/partials/manage/role-manager.ejs, dashboard/routes/api/features/role-manager.js
// (Manage Roles check, restore), core/role-manager-logic.js (who can change which role),
// dashboard/views/partials/manage/bulk-roles.ejs, dashboard/routes/api/features/bulk-roles.js, core/bulk-role-creator.js
// (limits), commands/admin/admin.js + commands/admin/admin-roles-handler.js (/admin roles bulk-create),
// dashboard/views/partials/manage/stat-roles.ejs, core/statrole-rules.js, jobs/statrole-scheduler.js,
// dashboard/views/partials/manage/utilities.ejs (Autoroles), partials/manage/_role-invites.ejs, core/role-invites.js (invite links
// that give a role), core/feature-config-spec.js (sticky-roles, colorroles),
// events/guildMemberAdd.js, dashboard/views/partials/manage/channel-access.ejs,
// dashboard/routes/api/features/channel-access.js, guest-trials.js, core/guest-trials.js, core/temp-access-manager.js, commands/admin/channel-access.js,
// commands/tools/tools.js + commands/tools/tools-color-handler.js (/tools colorrole), core/manage-nav.js.
export default {
    slug: 'roles-tools',
    title: 'Role tools',
    area: 'community',
    summary: 'Edit and hand out roles from the dashboard, create many at once, give roles for activity, and give members their roles back when they return.',
    result: {
        image: 'roles-tools-page',
        caption: 'Stat roles: rules that give a role for messages sent, time in voice and account age.',
    },
    before: [
        'You need **Manage Server** for the pages, which are on the dashboard under **Members**. Editing or creating roles on **Roles** and **Bulk roles** also needs **Manage Roles**, and you can only change roles below your own highest role (the server owner can change any of them). The bot can only give or change roles below its own highest role.',
    ],
    steps: [
        {
            title: 'Edit and give roles',
            text: [
                'The **Roles** page lists every role, highest first. Pick one to change its name, colour, permissions, **Display separately** and **Allow anyone to @mention it**, move it up or down, see who has it, give it to someone, or delete it.',
                'On the **Members** tab, look a member up by name, mention or user ID (a user ID also finds people who have left) to see their roles, their role history and what they had when they last left. The **Restore** button gives back the roles they had then. The same page has the buttons to warn, time out, kick or ban them: see [Moderation, AutoMod and logs](/docs/guides/moderation).',
            ],
        },
        {
            title: 'Create many roles at once',
            text: [
                'On **Bulk roles**, write one role name per line; lines starting with `//` are skipped. **Colour** (a hex code, a name such as `blurple`, or `random`), **Permissions**, **Placement**, **Display separately** and **Allow @mention** apply to every role, or set them for one line with `Name | #ff0000 | hoist`. **Start from a list** fills in ready-made colour, pronoun or ping roles.',
                'Press **Preview**, then **Create roles**. Names that already exist are skipped. The bot makes up to 50 roles at a time, and a server can have 250 in all.',
            ],
            command: '/admin roles bulk-create color:random',
        },
        {
            title: 'Give roles for activity',
            text: [
                '**Stat roles** gives a role when a member reaches a number. Press **Add rule** and choose the **Role to give**, the **Statistic** and the **Required value**, then **Save**. Statistics are **Messages sent**, **Minutes in voice**, **Level** (leveling must be on), **Members invited** (joins through their invites in the last 180 days), **Account age (days)**, **Days in this server** and **Wears the server tag** (while they show your server\'s tag next to their name; it has no value to fill in).',
                'Members are checked as they are active, and everyone every 15 minutes. A role is only taken back when **Remove if no longer met** is ticked, and only if the bot gave it. A server can have up to 50 rules.',
                'A role for only as long as somebody is in a voice channel is on the **Utilities** page, under **Voice channel roles**.',
            ],
        },
        {
            title: 'Give roles on join and on return',
            text: [
                '**Autoroles**, on the **Utilities** page, gives **Roles for new members** (up to 10) and separate **Roles for bots**. You can **Wait before giving them** (up to 10080 minutes, which is 7 days), give them **Only members with one of these roles** such as Verified, or **Skip members with any of these roles**. **Give the roles to existing members** hands them to everyone already in the server, about one member a second.',
                '**Sticky Roles** gives members who leave and come back the roles they had. Switch on **Give roles back on rejoin**, set **Remember roles for (days)** (30 by default, 1 to 365) and pick any roles under **Never give back these roles**. Boost roles, bot roles and roles at or above the bot\'s are never given back, and somebody who was kicked or banned does not get roles with staff permissions back.',
            ],
        },
        {
            title: 'Give a role through an invite link',
            text: [
                'On the **Utilities** page, under **Invite links that give a role**, choose the **Roles to give**, the **Channel people land in**, when the link ends and how often it can be used, then **Make the link**. The list below the title shows every link of your server that gives a role, also those made in Discord, with how often each was used, how many members joined with it and how many of them are still here.',
                'Discord gives the role itself the moment somebody accepts the link. That also works for members who are already in the server, and it does not wait for Verification, Autoroles or the server rules, so only put a role in a link that everybody who gets the link may have. The role stays when the link ends.',
                'You can only choose roles you could give by hand, and none with **Administrator** or **Manage Server**.',
            ],
        },
        {
            title: 'Turn per-member channel access into a role',
            text: [
                '**Channel access** finds channels where members were let in one by one. Pick the role that should give access, press **Preview**, then **Convert**: everyone on the list gets the role, the role gets only the permissions every listed member shares, and a member\'s own overwrite is deleted only once the role covers it.',
                'Ticket channels and channels with fewer than 3 listed members are skipped. Tick **Keep it enforced** to move anyone given access later onto the role.',
            ],
            command: '/utilities channel-access scan',
        },
        {
            title: 'Let guests in on a trial',
            text: [
                '**Trial access for guests**, on the same page, gives people a role for a while. Choose the **Guest role** and the **Roles guests get as well**, for example the one that opens your channels, and set the **Length of a trial** (24 hours by default, 1 to 720). Then make a link under **Guest links**: whoever comes in by it is on a trial, and so is anybody you give the guest role by hand.',
                'A message, a voice channel or any other role from your staff ends the trial and they stay. Who shows no sign of life is removed when it runs out, with a direct message that says why. **Guests on a trial** shows who is left with how long, and **Let them stay** ends it early. If **Roles for new members** gives everybody a role, guests stay at once; the page says so.',
            ],
            command: '/systems temp-access invite',
        },
    ],
    notes: [
        'Members can choose their own name colour by typing `/tools colorrole set hex:#3f8f6b` as a message, and remove it with `/tools colorrole remove`. The **Colour Roles & AFK** page switches this on or off (on by default) and sets the **Level needed to pick a colour** and the **Most colour roles in the server** (50 by default).',
        'Self-assign role panels are in [Reaction roles](/docs/guides/reaction-roles), and level rewards in [Levels](/docs/guides/levels).',
        '`/utilities channel-access` needs Administrator; `/admin roles bulk-create` needs Manage Server and Manage Roles, and asks for the names in a form.',
        'Overwrites that only deny permissions are restrictions, so Channel access never counts or changes them.',
    ],
    related: ['reaction-roles', 'levels', 'welcome', 'verification'],
};
