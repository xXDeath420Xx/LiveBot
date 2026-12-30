// Checked against: utils/backup-utils.js (what a backup holds), core/backup-tables.js (which of the bot's settings, and what is
// left out), core/backup-settings.js + core/backup-restore.js (restore), core/backup-guards.js (what a restore never undoes), jobs/backup-scheduler.js, index.js (startBackupScheduler), dashboard/routes/features/backups.js (create, restore, delete, compare),
// dashboard/views/partials/manage/backups.ejs, events/guildMemberAdd.js (roles back on rejoin),
// commands/admin/admin.js + commands/admin/admin-backup-handler.js (/admin backup), dashboard/server.js
// (checkGuildAdmin, import-csv, export), dashboard/views/partials/manage/csv.ejs, core/server-transfer-manager.js,
// dashboard/routes/api/features/server-transfer.js, dashboard/views/manage-tailwind.ejs (transfer banner),
// core/manage-nav.js.
export default {
    slug: 'backups',
    title: 'Server backups',
    area: 'tools',
    summary: 'Keep a copy of your roles, channels, permissions and bot settings, and put them back if something goes wrong.',
    result: {
        image: 'backups-page',
        caption: 'The Backups page: name a new backup, then compare, restore or delete the ones already saved.',
    },
    before: [
        'You need **Manage Server**. Backups are on the dashboard under **Settings**, then **Backups**.',
    ],
    steps: [
        {
            title: 'Know what a backup holds',
            text: [
                'A backup saves your roles (name, colour, permissions, display separately, mentionable), the @everyone permissions, categories and channels with their permission overwrites, topics and slow mode, server settings, emojis, stickers, webhooks, bans, and which roles each member has.',
                'It also saves the bot\'s settings for this server: welcome messages, logging, AutoMod, levels, tickets, forms with their questions, role panels with their roles, custom commands, feeds, reminders and the other features.',
                'What members earned, wrote or sent in (levels, coins, tickets, answers to forms) is not in a backup, and a restore leaves it as it is. Messages are never backed up, and sign-ins such as Ko-fi or Fourthwall are not copied.',
                'Discord does not tell the bot the name or permissions of a channel it cannot see. A backup keeps what an earlier one had for such a channel, or leaves it out; the Backups page says which. To have it saved, give the bot\'s role **View Channel** there.',
            ],
        },
        {
            title: 'Let the weekly backup run, or make one now',
            text: [
                'Every server gets an automatic backup each week, on Sunday from 04:00 UTC, named "Auto Weekly" with the date. One that could not be made then follows as soon as the bot can. The 4 newest weekly backups are kept and older ones are deleted. Backups you make yourself are never deleted for you.',
                'The bot also makes one a few minutes after it joins a server ("First backup"), and one before **Replace other bots** or the server tune-up changes anything.',
                'Before a big change, type a **Name** under **Create a backup** (up to 100 characters) and press **Create backup**. It takes a few seconds on a large server.',
            ],
        },
        {
            title: 'Compare a backup with the server',
            text: [
                '**Compare** lists what changed since the backup: roles deleted, added or changed (colour, permissions, display separately), categories and channels deleted or added, the server name, verification level and content filter, and how many emojis were added or removed. It changes nothing.',
            ],
        },
        {
            title: 'Restore a backup',
            text: [
                'Choose how long to **Give roles back to members who rejoin** (7 to 90 days, 30 by default, or Off), then press **Restore…** next to the backup. A preview lists what would be created, changed and deleted; nothing changes until you press **Restore** in it. Restoring takes the server owner or somebody with the Administrator permission, on this page as with the command. Members who were kicked or banned get no roles with staff permissions back when they rejoin.',
                'Roles, categories and channels are matched to the ones in the server (the same item first, then by name). Missing ones are made again, the others are set back to how they were, including their permissions and order, and members still in the server get their roles back. Missing emojis and stickers are added, and the bot\'s settings from the backup are written back; settings added since the backup stay.',
                'A role or channel that is made again gets a new id at Discord. The bot\'s settings are pointed at the new ones, and the role panels it posted are updated. A panel whose channel was deleted has to be posted again.',
                'What the bot counts or remembers itself is not set back, such as the number in a counting channel or the last video a feed posted. A scheduled message that was deleted comes back switched off.',
                'A restore never lifts a block. People blocked from modmail, blocked streamers, filtered words and allowlists from the backup are added to the ones you have now, and a protection that is on stays on. Whoever is muted, in quarantine or shut out of a channel stays so, and a locked channel stays locked. The preview lists it under **Blocks and protections**.',
                'Birthdays and reminders belong to the members, so they stay as they are now. They come back only when the bot had been gone for more than 30 days, because everything kept for the server is deleted then. Nothing comes back of somebody who used `/privacy delete` after the backup was made.',
                'Roles, categories and channels made since the backup are kept. Tick **Also remove channels, categories and roles that are not in the backup** to delete them: they are deleted last, and only if everything before worked. **Ban again** re-applies the backup\'s bans and is off by default.',
                'A restore can take several minutes; progress shows on the page, and only one restore runs at a time. If the bot restarts or a step fails, press **Resume restore**: finished steps are not repeated.',
                'Members who were not in the server get their roles and nickname back if they rejoin within the time you chose.',
            ],
        },
        {
            title: 'Export and import your streamers',
            text: [
                '**Import and export**, in the same section, covers stream alerts only. **Download CSV** gives one row per streamer with the platform, announcement channel, live role, custom message and linked Discord user.',
                'To import, choose a **CSV file** (up to 1 MB and 200 rows) with `platform` and `username` columns, and press **Import**. Platforms are twitch, youtube, kick and tiktok. New streamers are added; for streamers already there, the channel, role and message in the file replace the current ones. A downloaded file imports as it is.',
            ],
        },
    ],
    notes: [
        'A restore does not bring back AutoMod rules, scheduled events, webhooks (a new webhook gets a new address), the server name, icon or banner, or anything posted in channels.',
        '`/admin backup create`, `list`, `info`, `restore` and `delete` need Administrator. `/admin backup create` saves the same full backup as the dashboard; backups it made before 20 November 2026 have no permission overwrites and none of the bot\'s settings, so a restore of one leaves permissions as they are.',
        '`/admin backup restore` shows the same preview with buttons (**Restore**, **Preview with "also remove"**, **Cancel**) and reads every kind of backup: weekly, dashboard and command-made.',
        'When your own custom bot joins a server that has CertiFried, the dashboard offers a server transfer. That is not a backup: it moves the live panels (reaction roles, tickets, embeds, giveaways, polls, sticky messages, music) to the custom bot, and then the main bot leaves. Giveaway entries cannot be moved.',
    ],
    related: ['custom-bot', 'replace-bots', 'go-live-alerts'],
};
