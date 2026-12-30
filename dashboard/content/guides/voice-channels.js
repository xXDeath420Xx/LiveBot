// Checked against: dashboard/views/partials/manage/utilities.ejs (Temporary voice channels), dashboard/server.js
// (POST /manage/:guildId/temp-channels/save, remove and buttons), core/temp-channel-config.js (checks, one row per creator channel), events/voiceStateUpdate.js (required role, {username}/{user}/{number}, permission
// overwrites, user limit, delete when empty), commands/admin/admin.js (temp-channel setup and disable, Administrator),
// commands/voice/voice.js and core/voice-room-actions.js (rename, limit, lock, unlock, topic, transfer, claim, kick, trust,
// untrust, info; owner checks), core/voice-room-panel.js (the message with buttons and its switch), core/voice-status.js (the topic),
// core/command-access.js (rules for a command count for its button), core/voice-rooms.js (keptOut: who cannot be invited),
// migrations/098_temp_vc_multi_creator.js (one row per creator channel), core/manage-nav.js (Utilities under Scheduling & automation),
// core/voice-channel-lock.js (locked voice channels: who may join, saved on the Utilities page),
// core/voice-roles.js (voice channel roles: given on joining, taken back on leaving, saved on the Utilities page),
// docs/command-split-2026-11-18.md (/voice is text, /admin is slash).
export default {
    slug: 'voice-channels',
    title: 'Join-to-create voice channels',
    area: 'music',
    summary: 'Members join one voice channel and get a room of their own, which they can rename, limit and lock. It is deleted once it is empty.',
    result: {
        image: 'voice-channels-page',
        caption: 'Temporary voice channels on the Utilities page: the creator channel, the category new rooms go in, and the name each room gets.',
    },
    before: [
        'You need **Manage Server** for the dashboard and **Administrator** for `/admin temp-channel`. The settings are on the dashboard under **Automation**, then **Utilities**, in **Temporary voice channels**.',
        'In Discord, make a voice channel for people to join (for example "Join to create") and a category for the new rooms. The bot needs **Manage Channels** and **Move Members** to make rooms and move people into them.',
    ],
    steps: [
        {
            title: 'Add a creator channel',
            text: [
                'Under **Add a creator channel**, choose the **Creator channel** (the voice channel members join) and the **Category** the rooms are made in, and choose **Add**.',
                '**Channel name** is the name each room gets. `{username}` is the member\'s name in this server and `{number}` the next free number (1, 2, 3...). Left as it is, rooms are called "Juniper Vale\'s Channel" and so on.',
            ],
            image: 'voice-channels-page',
        },
        {
            title: 'Add a role, a limit or more creator channels',
            text: [
                'You can have several creator channels, for example one for games and one for study rooms. Each is in the list with settings of its own; **Save** changes only that one, and **Remove** takes it off.',
                '**Only for members with** lets only members with that role use a creator channel; anyone else who joins it is disconnected. **People in each channel** (1 to 99) caps how many fit in each new room. The command does the same; running it again for the same creator channel updates it.',
            ],
            command: '/admin temp-channel setup creator-channel:Join to create category:Community naming-template:{user}\'s room default-user-limit:5',
        },
        {
            title: 'What members get',
            text: [
                'A member who joins the creator channel gets a new voice channel and is moved into it. They are its owner: they can edit the channel and move people in Discord as well as with the commands below. The room is deleted as soon as the last person leaves.',
            ],
        },
        {
            title: 'Let members run their own room',
            text: [
                'The bot posts one message with buttons in the chat of every new room: **Rename**, **Limit**, **Lock** or **Unlock**, **Invite**, **Topic** and **Claim**. Nobody is pinged by it, and only the owner of the room can use the buttons (**Claim** is for everybody else in it, once the owner has left). Turn it off with **Buttons in the channel\'s chat** on the same page.',
                'The `/voice` commands do the same and are typed as a message while you are in your room. The owner can use `/voice rename`, `/voice limit` (0 for no limit, up to 99), `/voice lock` and `/voice unlock`.',
                '`/voice topic` writes a line under the room in the channel list, for example what you are playing; without a text it takes your line away. The bot needs the permission **Set Voice Channel Status** and **Manage Channels** for it. A line somebody wrote there in Discord stays as it is.',
                '`/voice lock` stops anyone new from joining; people already inside stay, and `/voice trust` lets someone in anyway (`/voice untrust` takes it back). `/voice kick` disconnects someone and `/voice transfer` hands the room to someone in it. These are for the owner too.',
                'If the owner has left the room, anyone in it can take it over with `/voice claim`. `/voice info` shows the owner, whether it is locked, the limit and who is trusted.',
            ],
            command: '/voice lock',
        },
        {
            title: 'Keep a voice channel for certain people (optional)',
            text: [
                'Any voice channel of your server can be kept for some of your members, for example a staff room. On the same page, under **Locked voice channels**, choose the channel and the roles and people who may be in it, then **Lock the channel**. Anyone else who joins it is disconnected straight away, bots too.',
                'Discord\'s own channel permissions keep most people out as well. The lock also works on people those permissions let through: with **Let administrators in** off, only the roles and people on the list can stay. **Remove the lock** opens the channel again.',
            ],
        },
        {
            title: 'Give a role while somebody is in voice (optional)',
            text: [
                'Members can have a role for as long as they are in a voice channel, for example to open a text channel for the people in the call. On the same page, under **Voice channel roles**, choose the **Role to give**, pick **Every voice channel** or **Only these**, and choose **Add the role**. A category stands for all voice channels in it, so the category of your temporary rooms covers every room members make.',
                'The bot gives the role a second after somebody joins and takes it back when they leave, also when they left while the bot was restarting. Make a role that is only for this: somebody who already has it keeps it. The AFK channel only counts when you choose it yourself, and quarantined members and bots get nothing.',
                'You can only choose a role you could give by hand, and no role with **Administrator** or **Manage Server**, because everybody who can join the channel gets it.',
            ],
        },
    ],
    notes: [
        '**Knock to join**, on the same page, is for calls that look private. When someone types "Knock knock" in the chat of a voice channel before joining, the bot asks the people in the call, who answer **Come in** or **Not now**. With **Say knocks out loud** it also says so in the call. It is off until you switch it on.',
        'To turn it all off, remove every creator channel from the list, or use `/admin temp-channel disable`. With `creator-channel:` the command takes off just one. Rooms already made stay until they are empty.',
        'New rooms take the category\'s permissions, so a room in a hidden or staff-only category is just as hidden. Members who want a private room can lock it.',
        'In the command\'s **naming-template**, `{user}` works the same as `{username}`.',
        'The `/voice` room commands and the buttons only work in rooms made from a creator channel.',
        'Discord allows a voice channel two new names in ten minutes. After that the bot says how long to wait.',
        'What you set for a `/voice` command on the **Commands** page (off, certain roles or channels, a cooldown) counts for its button too. **Invite** is `/voice trust`.',
        'The owner of a room cannot invite anybody your server keeps out of the category, for example members with a quarantine or muted role. A mute or a block your staff set for somebody in a room stays when the owner takes an invitation back.',
    ],
    related: ['music', 'ai-assistant', 'roles-tools'],
};
