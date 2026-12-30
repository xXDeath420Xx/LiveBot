/**
 * What scripts/forms-to-labels.mjs makes better while it moves a form over; see there.
 *
 * BETTER   { how the custom id begins, or the file: { field: { what to set, null takes something away } } }
 *   - A help line stays while somebody types. A placeholder is gone with the first letter, and is never seen in a box that comes
 *     filled in. So what people have to know moves to the help line, and an example stays a placeholder.
 *   - Where people had to type one of a few words, they choose. The values are the words the code behind knows already, so it also
 *     understands a form that was open while the bot restarted.
 * AFTER    { file: [[text, what replaces it], ...] }, once the forms of the file were moved. Each text is there exactly once, or
 *          none of the file's is replaced
 */

/** Source text in place of a value. */
export class Code { constructor(text) { this.text = text; } }
const code = (text) => new Code(text);
const toHelp = (help, more = {}) => ({ help, placeholder: null, ...more });
const chosen = { placeholder: null, min: null, max: null, required: null };

export const BETTER = {
    embed_create_: {
        embed_description: toHelp('Markdown works here.'),
        embed_color: { label: 'Colour', help: 'A hex code such as #5865F2. That one is used when this is empty.' },
        embed_image: { label: 'Picture', help: 'A link to it that begins with https://' },
    },
    embed_edit_: {
        embed_description: { help: 'Markdown works here.' },
        embed_color: { label: 'Colour', help: 'A hex code such as #5865F2. That one is used when this is empty.' },
        embed_image: { label: 'Picture', help: 'A link to it that begins with https://. Empty: no picture.' },
    },
    'commands/admin/admin-roles-handler.js': {
        names: { label: 'Roles, one per line', help: 'After the name you can add a colour, or "random", and "hoist", each behind a |' },
    },
    'announce_modal:': { body: toHelp('Line breaks, **bold**, ### headings and emoji all work.') },
    bmc_link_submit: { api_key: toHelp('It is stored encrypted and never shown.') },
    scam_report_modal_: { evidence: toHelp('One link per line: screenshots, messages or whatever else shows it.') },
    vendor_report_modal_: { evidence: toHelp('One link per line: screenshots, reviews or forum posts.') },
    'dmreport:': { content: toHelp('Paste the text. If it was mostly pictures, say briefly what they showed.') },
    confession_modal: { confession_text: toHelp(code("`Members won't see who sent this. Server admins can, for ${SENDER_RETENTION_DAYS} days.`")) },
    formrep_m_: { body: toHelp('The bot sends it to them as a direct message.') },
    'ai-dj-modal': { 'dj-playlist-input': toHelp('A Spotify or YouTube link. It is played with the DJ.', { label: 'A playlist' }) },
    'poll_bet_modal:': {
        option: {
            label: code("all.length > 25 ? `Option number (1-${all.length})` : 'What you bet on'"),
            type: code("all.length > 25 ? 'text' : 'select'"),   // 25 is the most Discord shows in one list
            options: code('all.map((o, i) => ({ label: o, value: i + 1 }))'),
            placeholder: code('all.length > 25 ? legend : null'),
            max: code('all.length > 25 ? 3 : 1'),
        },
        amount: toHelp(code('`From ${Number(poll.min_bet).toLocaleString()} to ${Number(poll.max_bet).toLocaleString()}.`')),
    },
    staff_modal_report_user: {
        reported_user: toHelp('Their username or ID, so that staff find the right person.'),
        report_evidence: toHelp('Links to the messages, for example.'),
        anonymous: { ...chosen, label: 'Leave my name out', help: 'Staff see the report, but not who sent it.', type: 'check' },
    },
    staff_modal_report_scam: {
        scammer: toHelp('Their username or ID. They do not have to be in this server.'),
        scam_evidence: toHelp('What shows it: links, payments, or what is on your pictures.'),
        anonymous: { ...chosen, label: 'Leave my name out', help: 'Staff see the report, but not who sent it.', type: 'check' },
    },
    staff_modal_contact: { contact_back: { ...chosen, label: 'I would like an answer', type: 'check' } },
    cinema_seek_modal: { ts: { label: 'Jump to', help: 'For example 1:12:30, or a number of seconds.' } },
    'build_add_channel_modal:': {
        topic: { label: 'What is it for?', help: 'Shown at the top of the channel.' },
        kind: { ...chosen, label: 'Kind of channel', type: 'radio', options: [{ label: 'Text', value: 'text' }, { label: 'Voice', value: 'voice' }], value: 'text' },
    },
    build_add_role_modal: {
        colour: { label: 'Colour', help: 'A hex code or a name such as lavender. Empty: no colour.' },
        band: {
            ...chosen, label: 'Where it sits', type: 'radio', value: 'tag', options: [
                { label: 'Tag', value: 'tag', description: 'Below Member, where it cannot change the colour of anybody\'s name' },
                { label: 'Display', value: 'display', description: 'In the display band, above Member' },
                { label: 'Staff', value: 'staff', description: 'With the staff ranks, above the colour picker' },
            ],
        },
    },
    build_rename_modal: { from: { ...chosen, label: 'Which channel', type: 'channel' } },
    build_restyle_modal: {
        alphabet: { ...chosen, type: 'select', options: code("ALPHABET_NAMES.map((n) => ({ label: letteringName(n), value: n, description: applyStyle('Movie-Night', { alphabet: n }) }))") },
    },
    'domrep_modal:': {
        reason: toHelp(code("kind === 'dispute' ? 'What the site is, who runs it, how you use it.' : 'What it pretends to be, where you saw it, what it asks for.'")),
    },
    forum_suggestion_submit: {
        suggestion_category: { ...chosen, type: 'select', options: ['Game Feature', 'Server Improvement', 'Community Event', 'Quality of life', 'Other'] },
    },
    forum_bug_report_submit: {
        // As a text box this had a name of 52 characters. discord.js takes 45, so the form never opened.
        bug_severity: {
            ...chosen, label: 'How severe is it?', type: 'radio', options: [
                { label: 'Low', value: 'low', description: 'A small annoyance' },
                { label: 'Medium', value: 'medium', description: 'Something does not work as it should' },
                { label: 'High', value: 'high', description: 'Something important does not work' },
                { label: 'Critical', value: 'critical', description: 'A core part is broken' },
            ],
        },
    },
    giveaway_create_modal: { duration: { label: 'How long?', help: 'For example 30m, 12h, 3d or 1w.' } },
    'heist_stake:': { stake: toHelp(code('target ? `From ${target.minStake} to ${maxStake(target)}.` : null')) },
    'selfpromo_friend_modal:': { links: { label: 'Their channel links', help: 'One per line.' } },
    'selfpromo_join_modal:': { links: { label: 'Your channel links', help: 'One per line.' } },
    stream_signup_submit: {
        platform: {
            ...chosen, label: 'Platform', type: 'select', options: [
                { label: 'Twitch', value: 'twitch' }, { label: 'Kick', value: 'kick' }, { label: 'YouTube', value: 'youtube' }, { label: 'TikTok', value: 'tiktok' },
            ],
        },
    },
    'sgr:rejectmodal:': { reason: { label: 'Reason', help: 'It is sent to the member.' } },
    'trade_ctr:': {
        give: toHelp('For example 500 coins, item 12 x2, card 45. Or: nothing.'),
        want: toHelp('For example 1.5k coins, item 7, card 102. Or: nothing.'),
    },
    'wfilter_modal:': { duration: { label: 'Duration', help: 'For example 30m, 1h or 1d.' } },
    'interactions/modmail-handlers.js': { reason: { label: 'Reason (optional)', help: 'It is sent to the member.' } },
    'interactions/select-menus/birthday_month.js': { year: { label: 'Birth year (optional)', help: 'Shows your age on your birthday', min: null } },
};

export const AFTER = {
    // A list of the letterings the code knows, by the names it has for them, and a channel that was picked in place of a name
    'interactions/buttons/build_panel.js': [
        [
            "export async function handleRestyle(interaction) {",
            "/** boldItalic → Bold italic */\nconst letteringName = (n) => n[0].toUpperCase() + n.slice(1).replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`);\n\nexport async function handleRestyle(interaction) {",
        ],
        [
            "const alphabet = fieldText(interaction, 'alphabet').trim().toLowerCase().replace(/\\s+/g, '-');",
            "const given = fieldText(interaction, 'alphabet').toLowerCase().replace(/[^a-z]/g, '');   // bold-italic, as it used to be typed, is boldItalic\n    const alphabet = ALPHABET_NAMES.find((n) => n.toLowerCase() === given) ?? given;",
        ],
        ["channels and categories get converted to **${alphabet}**.", "channels and categories get converted to **${letteringName(alphabet)}**."],
        [
            "{ content: `No channel called **${from}**. Use the plain name, like \\`Yummy-Eats\\`.`, ephemeral: true }",
            "{ content: /^\\d+$/.test(from) ? 'The bot cannot see that channel, so it cannot rename it.' : `No channel called **${from}**. Use the plain name, like \\`Yummy-Eats\\`.`, ephemeral: true }",
        ],
        ["import { applyStyle, toPlain } from '../../utils/channel-name-style.js';", "import { ALPHABET_NAMES, applyStyle, toPlain } from '../../utils/channel-name-style.js';"],
        [".find((c) => bare(c.name).toLowerCase() === from.replace(/\\s+/g, '-'));", ".find((c) => c.id === from || bare(c.name).toLowerCase() === from.replace(/\\s+/g, '-'));"],
    ],
    // The poll's options are a list now, and a text box only when there are more than fit in one
    'core/polls-manager.js': [[
        "content: '❌ Type the option as a number (e.g. 2) and the bet as a whole number (e.g. 100).'",
        "content: '❌ Type the bet as a whole number (e.g. 100), and the option as its number where it is not a list.'",
    ]],
    // Forms whose fields came from a small function in the file
    'commands/community/fourthwall-handler.js': [
        [
            "    const input = (id, label, placeholder, { required = true, value = '' } = {}) => {\n        return { id, label, required, value, placeholder, max: 255 };\n    };\n",
            "    const input = (id, label, help, { required = true, value = '' } = {}) => ({ id, label, help, required, value, max: 255 });\n",
        ],
        ["'Fourthwall: Settings, For developers, Open API'", "'In Fourthwall under Settings, For developers, Open API.'"],
        ["'Shown with the API username'", "'It is shown with the API username.'"],
        ["'On the same page, under Webhooks'", "'On the same page, under Webhooks.'"],
        ["'Storefront token (optional)', 'ptkn_...'", "'Storefront token (optional)', 'It begins with ptkn_.'"],
    ],
    'commands/games/arcade-lfg-handler.js': [
        [`    const input = (id, label, style, extra = {}) => {
        return { id, label, type: style, required: !!extra.required, value: extra.value, placeholder: extra.placeholder, max: extra.max };
    };
`, ''],
        [
            "input('players', 'Players (including you, 2-25)', TextInputStyle.Short, { required: true, value: String(a.players), max: 2 })",
            "{ id: 'players', label: 'Players', help: 'Including you, from 2 to 25.', value: a.players, max: 2 }",
        ],
        [
            "input('time', 'Start time', TextInputStyle.Short, { placeholder: 'e.g. Tonight 8pm ET, in 30 minutes', max: 100 })",
            "{ id: 'time', label: 'Start time', required: false, placeholder: 'e.g. Tonight 8pm ET, in 30 minutes', max: 100 }",
        ],
        [
            "input('details', 'What are you running?', TextInputStyle.Paragraph, { placeholder: 'e.g. Heroic raid, need 2 tanks and a healer', max: 500 })",
            "{ id: 'details', label: 'What are you running?', type: 'paragraph', required: false,\n            placeholder: 'e.g. Heroic raid, need 2 tanks and a healer', max: 500 }",
        ],
        ['PermissionFlagsBits, TextInputStyle } from', 'PermissionFlagsBits } from'],
    ],
    'interactions/buttons/stream_requests.js': [
        ['const field = (id, label, style, { max, placeholder, required = false }) => ({ id, label, type: style, required, placeholder, max });\n\n', ''],
        [
            "field('link', 'Link to your channel', TextInputStyle.Short, { max: 200, placeholder: 'https://twitch.tv/yourname', required: true })",
            "{ id: 'link', label: 'Link to your channel', placeholder: 'https://twitch.tv/yourname', max: 200 }",
        ],
        [
            "field('note', 'Anything staff should know? (optional)', TextInputStyle.Paragraph, { max: NOTE_MAX, placeholder: 'What you stream, and when' })",
            "{ id: 'note', label: 'Anything staff should know? (optional)', type: 'paragraph', required: false, placeholder: 'What you stream, and when', max: NOTE_MAX }",
        ],
        [
            "field('reason', 'Reason, the member reads it (optional)', TextInputStyle.Paragraph, { max: REASON_MAX, placeholder: 'Leave empty to refuse without a reason' })",
            "{ id: 'reason', label: 'Reason (optional)', help: 'The member reads it. Leave it empty to refuse without one.', type: 'paragraph', required: false, max: REASON_MAX }",
        ],
        ['ButtonStyle, TextInputStyle } from', 'ButtonStyle } from'],
    ],
    'core/voice-room-panel.js': [
        ["label: 'New name (Discord: twice in ten minutes)',", "label: 'New name', help: 'Discord allows two new names in ten minutes.',"],
        ["label: 'How many people fit in (0: no limit)',", "label: 'How many people fit in', help: '0 means no limit.',"],
        ["label: 'Topic (leave it empty to clear it)',", "label: 'Topic', help: 'Leave it empty to clear it.',"],
        ["{ id: 'value', label: form.label, required:", "{ id: 'value', label: form.label, help: form.help, required:"],
    ],
};
