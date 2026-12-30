// Checked against: dashboard/views/partials/manage/security.ejs and _trusted-people.ejs, dashboard/server.js (POST /manage/:guildId/security/
// antinuke, agegate, spammer, rejoin, network-intel), commands/admin/protection.js, commands/admin/protection/antinuke.js,
// commands/admin/protection/joingate.js, core/anti-nuke-manager.js, core/anti-nuke-settings.js, core/anti-nuke-action.js, events/channelDelete.js,
// events/guildRoleDelete.js, events/guildBanAdd.js, core/join-gate.js, core/spammer-guard.js, core/protection-exempt.js,
// core/manage-nav.js.
export default {
    slug: 'anti-nuke-join-gate',
    title: 'Anti-nuke and the join gate',
    area: 'moderation',
    summary: 'Stop a rogue admin or bot deleting your channels and roles, and keep brand-new and spam-flagged accounts out at the door.',
    result: {
        image: 'anti-nuke-join-gate-alert',
        caption: 'The alert anti-nuke posts when one person deletes three channels within five minutes.',
    },
    before: [
        'The dashboard page needs **Manage Server**, Administrator or a bot-manager role. It is under **Safety**, then **Join gate and anti-nuke**. The `/protection` commands need Administrator.',
        'Everything on this page is off until you turn it on. Raid detection and lockdowns are covered in [Raid protection and lockdown](/docs/guides/raid-protection).',
    ],
    steps: [
        {
            title: 'Turn on anti-nuke',
            text: [
                'Anti-nuke watches for one person or bot deleting channels or roles, removing members, creating webhooks or deleting messages in a hurry. By default it acts when someone deletes 3 channels, deletes 3 roles or bans or kicks 3 people within 5 minutes, and takes away their roles with dangerous permissions. If your moderators ban or kick by hand after a raid, raise those limits; **Turn on the basics** on the overview starts at 10. Anti-nuke also counts channels and roles that somebody creates: 50 of either within 5 minutes, which nobody reaches by setting up a server by hand.',
                'Switch on **Anti-nuke** and select **Save**. When it fires, the alert goes to the server log and to the server owner by DM (**DM the server owner** switches that off), and to the **Anti-nuke alert channel** if you pick one. **Send a test** shows whether it arrives: it posts a sample, marked as a test, and leaves the owner alone.',
            ],
            command: '/protection antinuke enable',
        },
        {
            title: 'Set the limits, the action and who is trusted',
            text: [
                'Each limit can be set on the page. **Messages deleted** starts at 100 within 5 minutes and counts every message of a bulk delete. The action can kick or ban the person, remove their roles with dangerous permissions, or only alert. **When channels or roles are created in bulk** can do the same or only alert; it only alerts in servers that had anti-nuke on before this was added, until you choose. Every change of these settings, and of the trusted list, is posted in the server log and the alert channel with who made it.',
                'The server owner is never acted on, and nor is anyone on the anti-nuke trusted list. Add the admins and bots you trust to delete things in bulk under **Trusted by anti-nuke** on the same page, or with `/protection antinuke whitelist action:add user:@name`. This list is separate from the shared allowlist on **Protection settings**, which anti-nuke ignores. The pause on that page does hold anti-nuke.',
                'The bot can only act on someone whose highest role is below its own. If they are above it, the alert still posts but nothing else happens, so keep the bot\'s role near the top.',
            ],
            command: '/protection antinuke config max_channel_deletes:3 max_role_deletes:3 max_bans:3 action:strip',
        },
        {
            title: 'Keep brand-new accounts out',
            text: [
                'The **Account age gate** checks every new member\'s account age. Accounts younger than **Remove accounts younger than** (24 hours by default, 1 to 720) are removed with a DM saying when to come back. Accounts younger than **Application required under** (7 days by default; 0 turns applications off) are removed with an Apply button in the DM.',
                'Applications go to **Applications appear in**, where staff approve or decline them on buttons. Approving DMs the applicant a single-use invite to the **Approval invite points at** channel, and an approved applicant gets in whatever their account age. **What to do** is Kick (the default), Ban or Nothing; Nothing only logs who it would have caught, which is a safe way to try it for a day.',
            ],
            command: '/protection joingate config kick-under-hours:24 apply-under-days:7 review-channel:#mod-log',
            image: 'anti-nuke-join-gate-page',
        },
        {
            title: 'Act on accounts Discord has flagged as spammers',
            text: [
                'Turn on **Act on flagged spammers when they join** and choose the **Action for flagged spammers**: Kick (the default), Ban, Flag (give them the **Role for flagged members**; a "Flagged Spammer" role is made if you leave it empty) or Nothing. **Silent** stops the log post for each one; the action still happens.',
                'Under **Scan current members**, **Scan** finds flagged accounts already in the server. Nothing happens until you confirm, and staff and allowlisted members are left alone. Someone flagged by mistake can appeal to Discord at dis.gd/request.',
            ],
            command: '/protection joingate spammer enabled:True action:kick',
        },
        {
            title: 'Limit members who keep leaving and rejoining',
            text: [
                'The rejoin limit acts on anyone who joins more than a set number of times: 3 by default, counted over every join ever or the last number of days you choose. It can ban (the default), kick every time, remove them with an application, or only log. Its settings and each member\'s join history are on **Members**, then **Rejoin limit**.',
                'The first time you switch it on, the bot counts past joins from Discord\'s own join messages so returning members are not treated as new.',
            ],
            command: '/protection joingate rejoin enabled:True max-joins:3 action:ban',
        },
        {
            title: 'Catch new accounts that look like a banned one',
            text: [
                'Alt detection compares every new member with the accounts this server banned (and, if you choose, kicked or removed with a protection): the same or a near-identical avatar, a near-identical name, an account made or joined soon after the ban. Each match is High, Medium or Low, with the reasons. By default High matches are quarantined and Medium ones are only logged; Low matches are never acted on.',
                'Turn it on under **Safety**, then **Alt detection**. The first time, the bot reads your ban list. Flagged joins wait there for **Not an alt** or **Confirm and ban**. No IP addresses or device data are used.',
            ],
            command: '/protection joingate alts user:@member',
        },
    ],
    notes: [
        'Anti-nuke counts channel deletions, role deletions, bans and kicks (together), webhooks created, messages deleted for other people, and channels and roles created. Nothing this bot does is counted, such as its purge commands, a backup restore or a server layout. Another bot that builds or restores your server is: put it on the trusted list first.',
        'The allowlist and the pause on **Protection settings** apply to the age gate, the rejoin limit and the spammer check. Bots that join are never checked by them.',
        'On a join the checks run in this order: flagged spammers, network intel, name and avatar filters, the rejoin limit, alt detection, then the account age. The first one that removes or quarantines someone ends it.',
        'The **Verification** switch on this page is the same setting as on the [Verification](/docs/guides/verification) page, where the CAPTCHA and the setup wizard are.',
        '**Network intel** on the same page acts on accounts that members of several servers using this bot reported for scam DMs, and whose reports the staff of those servers confirmed. Members report a DM with `/engage report-dm`.',
        '`/protection joingate status` shows the age gate\'s settings, the last 30 days and the other join checks. `/protection joingate applications` lists pending, approved or declined applications. `/protection antinuke status` shows the anti-nuke settings.',
    ],
    related: ['raid-protection', 'verification', 'global-ban', 'quarantine-name-avatar'],
};
