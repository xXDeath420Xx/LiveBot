/*
 * Server tune-up, "build from answers" (2026-12-28). Pure. A few questions about the server give up to three layouts
 * (Simple, Standard, Complete): categories, channels with who can post, and roles. The dashboard shows each as a tree
 * marked with what the server already has; buildPlan() turns the chosen one (minus anything the admin unticked) into
 * the steps core/tune-up/tune-up-apply.js applyBuild() carries out. Nothing that exists is made again: a channel or
 * role with the same name (ignoring case, emoji and dashes) anywhere on the server counts as there.
 *
 * Staff roles get only the powers moderators use, never Administrator: the tune-up itself suggests replacing that.
 */
import { P } from './tune-up-logic.js';

export const QUESTIONS = Object.freeze([
    { key: 'purpose', label: 'What is the server for?', type: 'one', options: [
        { value: 'gaming', label: 'Playing games together' },
        { value: 'streamer', label: 'A streamer\'s community' },
        { value: 'friends', label: 'Friends hanging out' },
        { value: 'study', label: 'Study, work or support' },
        { value: 'creative', label: 'Art, music or writing' },
        { value: 'community', label: 'A community around a topic' },
    ] },
    { key: 'size', label: 'How many people do you expect?', type: 'one', options: [
        { value: 'small', label: 'Up to 50' }, { value: 'medium', label: '50 to 500' }, { value: 'large', label: 'More than 500' },
    ] },
    { key: 'voice', label: 'Do people talk in voice?', type: 'one', options: [
        { value: 'lots', label: 'A lot' }, { value: 'some', label: 'Sometimes' }, { value: 'none', label: 'No' },
    ] },
    { key: 'extras', label: 'What else should it have?', type: 'many', options: [
        { value: 'rules', label: 'Rules and announcements' },
        { value: 'introductions', label: 'Introductions' },
        { value: 'events', label: 'Events' },
        { value: 'media', label: 'Clips, art and screenshots' },
        { value: 'self_roles', label: 'Roles members pick themselves' },
        { value: 'support', label: 'A help or support channel' },
        { value: 'stream_alerts', label: 'Go-live alerts' },
        { value: 'off_topic', label: 'Off-topic chat' },
        { value: 'bot_commands', label: 'A channel for bot commands' },
    ] },
]);

const bitsOf = (names) => names.reduce((b, n) => b | P[n], 0n).toString();
const MOD_PERMS = bitsOf(['KickMembers', 'BanMembers', 'ModerateMembers', 'ManageMessages', 'ManageNicknames', 'ManageThreads', 'ViewAuditLog', 'MuteMembers', 'MoveMembers', 'PinMessages']);
const HELPER_PERMS = bitsOf(['ModerateMembers', 'ManageMessages', 'ManageThreads']);

/** "🎮・game-chat", "Game Chat" and "game_chat" are the same name. */
export const normName = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');

/** Clean answers: unknown values fall back to the first option, extras to a known subset. */
export function cleanAnswers(raw = {}) {
    const pick = (key) => { const q = QUESTIONS.find(x => x.key === key); return q.options.some(o => o.value === raw[key]) ? raw[key] : q.options[0].value; };
    const extrasQ = QUESTIONS.find(q => q.key === 'extras');
    const extras = [...new Set((Array.isArray(raw.extras) ? raw.extras : []).filter(v => extrasQ.options.some(o => o.value === v)))];
    return { purpose: pick('purpose'), size: pick('size'), voice: pick('voice'), extras };
}

const ch = (name, channelType = 'text', topic = null, access = null) => ({ name, channelType, topic, access });
const READONLY = { mode: 'readonly', staff: ['moderator'] };
const STAFF = { mode: 'staff', staff: ['moderator', 'helper'] };

const CHAT = {
    gaming: [ch('general', 'text', 'Talk about anything'), ch('looking-for-group', 'text', 'Find people to play with'), ch('game-chat', 'text', 'Talk about what you are playing')],
    streamer: [ch('general', 'text', 'Hang out between streams'), ch('stream-chat', 'text', 'Talk about the streams'), ch('clips', 'text', 'Share clips from the streams')],
    friends: [ch('general', 'text', 'Talk about anything'), ch('memes', 'text', 'Memes and funny stuff'), ch('plans', 'text', 'Plan things to do')],
    study: [ch('general', 'text', 'Talk about anything'), ch('questions', 'forum', 'Ask a question, one post each'), ch('resources', 'text', 'Useful links and notes')],
    creative: [ch('general', 'text', 'Talk about anything'), ch('showcase', 'forum', 'Show what you made, one post each'), ch('feedback', 'text', 'Ask for and give feedback')],
    community: [ch('general', 'text', 'Talk about anything'), ch('discussion', 'forum', 'Longer discussions, one post each'), ch('news', 'text', 'Share news about the topic')],
};

/** One layout for these answers at a level of detail: 1 Simple, 2 Standard, 3 Complete. */
function layoutAt(a, level) {
    const x = new Set(a.extras);
    const big = a.size === 'large' || level === 3;
    const cats = [];
    const info = [];
    if (x.has('rules') || level >= 2) info.push(ch('rules', 'text', 'Read these first', READONLY), ch('announcements', 'announcement', 'News from the staff', READONLY));
    if (x.has('stream_alerts') || (a.purpose === 'streamer' && level >= 2)) info.push(ch('going-live', 'text', 'Go-live alerts', READONLY));
    if (x.has('events') && level >= 2) info.push(ch('events', 'text', 'What is coming up', READONLY));
    if (x.has('self_roles')) info.push(ch('pick-roles', 'text', 'Pick the roles you want', READONLY));
    if (info.length) cats.push({ name: 'Information', channels: info });

    const chat = [...CHAT[a.purpose]].slice(0, level === 1 ? 1 : level === 2 ? 2 : 3);
    if (x.has('introductions')) chat.push(ch('introductions', 'text', 'Say hello and tell us about you'));
    if (x.has('off_topic') && level >= 2) chat.push(ch('off-topic', 'text', 'Anything that does not fit elsewhere'));
    if (x.has('media')) chat.push(ch(a.purpose === 'creative' ? 'art' : 'media', 'text', 'Pictures, videos and clips'));
    if (x.has('bot_commands')) chat.push(ch('bot-commands', 'text', 'Use bot commands here'));
    cats.push({ name: 'Chat', channels: chat });

    if (x.has('support')) cats.push({ name: 'Help', channels: [ch(a.purpose === 'study' ? 'help-desk' : 'support', level >= 2 ? 'forum' : 'text', 'Ask for help, one post each')] });

    if (a.voice !== 'none') {
        const voice = [ch('Lounge', 'voice')];
        if (a.voice === 'lots' || level >= 2) voice.push(ch(a.purpose === 'gaming' ? 'Gaming' : a.purpose === 'study' ? 'Study room' : 'Hangout', 'voice'));
        if (a.voice === 'lots' && level === 3) voice.push(ch('AFK', 'voice'));
        if (a.purpose === 'streamer' && level === 3) voice.push(ch('Watch party', 'stage'));
        cats.push({ name: 'Voice', channels: voice });
    }
    if (level >= 2 || big) cats.push({ name: 'Staff', access: STAFF, channels: [ch('staff-chat', 'text', 'For the staff only', STAFF), ch('mod-log', 'text', 'Moderation records', STAFF)] });

    const roles = [{ key: 'moderator', name: 'Moderator', color: 0x3498db, hoist: true, mentionable: false, permissions: MOD_PERMS, note: 'Kick, ban, time out and clean up. Not Administrator.' }];
    if (big) roles.push({ key: 'helper', name: 'Helper', color: 0x2ecc71, hoist: true, mentionable: false, permissions: HELPER_PERMS, note: 'Time out and delete messages only.' });
    if (x.has('stream_alerts') || a.purpose === 'streamer') roles.push({ key: 'live-pings', name: 'Live pings', color: 0x9146ff, hoist: false, mentionable: true, permissions: '0', note: 'Pinged when a stream goes live. Members pick it.' });
    if (x.has('events')) roles.push({ key: 'event-pings', name: 'Event pings', color: 0xe67e22, hoist: false, mentionable: true, permissions: '0', note: 'Pinged about events. Members pick it.' });
    if (a.purpose === 'gaming' && x.has('self_roles')) roles.push({ key: 'lfg', name: 'Looking for group', color: 0x1abc9c, hoist: false, mentionable: true, permissions: '0', note: 'Ping it to find players.' });

    const names = { 1: 'Simple', 2: 'Standard', 3: 'Complete' };
    const blurb = { 1: 'A few channels to start with; add more when people ask for them.', 2: 'The usual set: information, chat, voice and a staff area.', 3: 'Everything you picked, with separate channels for each kind of chat.' };
    return { key: names[level].toLowerCase(), name: names[level], blurb: blurb[level], categories: cats, roles };
}

/** Give every node a stable key, then drop layouts identical to a simpler one. */
function keyed(layout) {
    return {
        ...layout,
        roles: layout.roles.map(r => ({ ...r, key: `role:${r.key}` })),
        categories: layout.categories.map(c => ({ ...c, key: `cat:${normName(c.name)}`, channels: c.channels.map(x => ({ ...x, key: `ch:${normName(c.name)}:${normName(x.name)}` })) })),
    };
}
const signature = (l) => JSON.stringify([l.roles.map(r => r.key), l.categories.map(c => [c.key, c.channels.map(x => x.key)])]);

export function layouts(rawAnswers) {
    const a = cleanAnswers(rawAnswers);
    const out = [];
    const seen = new Set();
    for (const level of [1, 2, 3]) {
        const l = keyed(layoutAt(a, level));
        const sig = signature(l);
        if (seen.has(sig)) continue;
        seen.add(sig);
        out.push(l);
    }
    return { answers: a, layouts: out };
}

/** Mark what the server already has. model: { channels: [{ id, name, type, parentId }], roles: [{ id, name }] }. */
export function markExisting(layout, model) {
    const chans = (model.channels || []).filter(c => !c.threadParentId);
    const cats = chans.filter(c => Number(c.type) === 4);
    const catByName = new Map(cats.map(c => [normName(c.name), c]));
    const chanByName = new Map(chans.filter(c => Number(c.type) !== 4).map(c => [normName(c.name), c]));
    const roleByName = new Map((model.roles || []).map(r => [normName(r.name), r]));
    return {
        ...layout,
        roles: layout.roles.map(r => ({ ...r, existingId: roleByName.get(normName(r.name))?.id ?? null })),
        categories: layout.categories.map(c => ({
            ...c, existingId: catByName.get(normName(c.name))?.id ?? null,
            channels: c.channels.map(x => ({ ...x, existingId: chanByName.get(normName(x.name))?.id ?? null })),
        })),
    };
}

/** Steps for applyBuild(): roles, then categories, then channels; only what is missing and not unticked. */
export function buildPlan(layout, model, exclude = []) {
    const skip = new Set(exclude);
    const m = markExisting(layout, model);
    const create = [];
    const existingRoles = [];
    const existingCategories = [];
    for (const r of m.roles) {
        if (r.existingId) { existingRoles.push({ key: r.key.replace(/^role:/, ''), id: r.existingId }); continue; }
        if (skip.has(r.key)) continue;
        create.push({ type: 'role', key: r.key.replace(/^role:/, ''), name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions });
    }
    const chanSteps = [];
    for (const c of m.categories) {
        const wanted = c.channels.filter(x => !x.existingId && !skip.has(x.key));
        if (c.existingId) existingCategories.push({ key: c.key, id: c.existingId });
        else if (!skip.has(c.key) && wanted.length) create.push({ type: 'category', key: c.key, name: c.name, access: c.access || null });
        const parent = c.existingId || (!skip.has(c.key) && wanted.length) ? c.key : null;
        for (const x of wanted) chanSteps.push({ type: 'channel', key: x.key, name: x.name, channelType: x.channelType, topic: x.topic, access: x.access || null, category: parent });
    }
    return { layoutName: layout.name, create: [...create, ...chanSteps], existingRoles, existingCategories };
}

export default { QUESTIONS, cleanAnswers, layouts, markExisting, buildPlan, normName };
