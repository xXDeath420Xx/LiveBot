/*
 * The player panel (core/music-panel.js) obeys the rules of /music: Music is on, the DJ role, and the buttons work from the
 * channel the music plays in. It can be posted, moved and removed from the dashboard's process too. Fakes only.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const { default: MusicPanel, getPanel, postPanel, removePanel, redrawPanel, panelChangedInProcess } = await import('../core/music-panel.js');
const GUILD = '200000000000000001', DJ = '400000000000000001', ROOM = '300000000000000001', ELSEWHERE = '300000000000000002', TEXT = '300000000000000003', TEXT2 = '300000000000000004';

let config, aiDj, stored;
pool.execute = async (q, p) => {
    if (/FROM music_config/.test(q)) return [[{ guild_id: GUILD, enabled: 1, ...config }]];
    if (/FROM ai_dj_config/.test(q)) return [[{ enabled: aiDj }]];
    if (/FROM music_panels WHERE/.test(q) && /^\s*SELECT/.test(q)) return [stored ? [stored] : []];
    if (/INSERT INTO music_panels/.test(q)) { stored = { channel_id: p[1], message_id: p[2] }; return [{}]; }
    if (/DELETE FROM music_panels/.test(q)) { stored = null; return [{}]; }
    return [[]];
};
test.beforeEach(() => { config = {}; aiDj = 1; stored = null; invalidateMusicConfigCache(GUILD); });

const statesOf = (id, people) => Array.from({ length: people }, () => ({ channelId: id }));
function press(customId, { room = ROOM, people = 3, roles = [], value = null } = {}) {
    const did = { paused: null, replies: [], modal: 0 };
    const queue = { currentTrack: { title: 't' }, tracks: { size: 1, data: [{ title: 'Next one', author: 'Somebody' }] }, node: { isPaused: () => false, setPaused: (v) => { did.paused = v; } } };
    const panel = new MusicPanel({ player: { nodes: { get: () => queue } } }, GUILD);
    panel.updatePanel = async () => {};
    const own = room ? { id: room } : null;
    const states = [...(room ? statesOf(room, people) : []), ...(room === ROOM ? [] : statesOf(ROOM, 3))];
    const interaction = {
        guildId: GUILD, customId, values: [value], channelId: TEXT, user: { id: '100000000000000001' },
        guild: { id: GUILD, channels: { cache: new Map() }, members: { me: { voice: { channelId: ROOM, channel: { id: ROOM } } } }, voiceStates: { cache: new Map(states.map((s, i) => [i, s])) } },
        member: { id: '100000000000000001', roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: () => false }, voice: { channel: own, channelId: own?.id ?? null } },
        isButton: () => !value, isStringSelectMenu: () => !!value,
        reply: async (m) => { did.replies.push(m); }, followUp: async (m) => { did.replies.push(m); }, deferUpdate: async () => {}, showModal: async () => { did.modal++; },
    };
    return panel.handleInteraction(interaction).then(() => did);
}

test('buttons: the DJ role decides who controls the music; everybody listening may look at the queue', async () => {
    config = { dj_role_id: DJ };
    const guest = await press('music-play-pause');
    assert.equal(guest.paused, null, 'nothing was paused');
    assert.match(guest.replies[0].content, new RegExp(`You need the <@&${DJ}> role`));
    assert.equal(guest.replies[0].ephemeral, true);
    assert.equal((await press('music-play-pause', { roles: [DJ] })).paused, true);
    assert.match((await press('music-queue')).replies[0].content, /Next one/);
});

test('buttons: Music switched off, not in voice, and in another channel than the music', async () => {
    const away = await press('music-play-pause', { room: ELSEWHERE });
    assert.equal(away.paused, null);
    assert.match(away.replies[0].content, new RegExp(`The music plays in <#${ROOM}>\\. Join that channel`));
    assert.match((await press('music-play-pause', { room: null })).replies[0].content, /must be in a voice channel/);
    assert.equal((await press('music-play-pause')).paused, true, 'no DJ role is set: everybody in the room, as before');
    config = { enabled: 0 }; invalidateMusicConfigCache(GUILD);
    const off = await press('music-play-pause');
    assert.equal(off.paused, null);
    assert.match(off.replies[0].content, /disabled on this server/);
});

test('the forms: refused before anybody types anything', async () => {
    assert.equal((await press('music-add-song', { value: 'add_song_modal' })).modal, 1);
    assert.equal((await press('music-add-song', { value: 'add_song_modal', room: ELSEWHERE })).modal, 1, 'adding a song from another channel works as with /music play');
    aiDj = 0;
    const dj = await press('music-add-song', { value: 'start_dj_modal' });
    assert.deepEqual([dj.modal, /AI DJ is not enabled/.test(dj.replies[0].content)], [0, true]);
    config = { dj_role_id: DJ }; invalidateMusicConfigCache(GUILD);
    const guest = await press('music-add-song', { value: 'add_song_modal' });
    assert.deepEqual([guest.modal, /You need the/.test(guest.replies[0].content)], [0, true]);
});

function textChannels() {
    const sent = [], deleted = [], edited = [];
    let next = 1;
    const make = (id) => ({ id, name: `c${id.slice(-1)}`, send: async (m) => { sent.push([id, m]); return { id: `m${next++}`, channelId: id, edit: async () => {} }; }, messages: { fetch: async (mid) => ({ id: mid, channel: {}, delete: async () => { deleted.push(mid); }, edit: async (m) => { edited.push([mid, m]); } }) } });
    const cache = new Map([[TEXT, make(TEXT)], [TEXT2, make(TEXT2)]]);
    const guild = { id: GUILD, channels: { fetch: async (id) => cache.get(id) } };
    for (const c of cache.values()) c.guild = guild;
    // As in the dashboard's process: a client that can post, and no player.
    return { sent, deleted, edited, cache, client: { user: { displayAvatarURL: () => 'https://cdn.example/a.png' }, guilds: { cache: new Map([[GUILD, guild]]) } } };
}

test('posting, moving and removing the panel, also where no player runs', async () => {
    const before = [global.player, global.musicPanelManager];
    global.player = undefined; global.musicPanelManager = undefined;
    try {
        const w = textChannels();
        assert.equal(await getPanel(GUILD), null);
        assert.equal(await removePanel(w.client, GUILD), false);
        await postPanel(w.client, w.cache.get(TEXT));
        assert.equal(w.sent[0][1].components.length, 3, 'the buttons are there');
        assert.deepEqual(await getPanel(GUILD), { channel_id: TEXT, message_id: 'm1' });
        await postPanel(w.client, w.cache.get(TEXT2));
        assert.deepEqual([(await getPanel(GUILD)).channel_id, w.deleted], [TEXT2, ['m1']], 'moved: one panel per server');
        assert.equal(await removePanel(w.client, GUILD), true);
        assert.deepEqual([stored, w.deleted], [null, ['m1', 'm2']]);
    } finally { [global.player, global.musicPanelManager] = before; }
});

test('the button to the web player is there while the server has it on, and comes and goes with the switch', async () => {
    const before = [global.musicPanelManager, global.botManager];
    const w = textChannels();
    const links = (m) => m.components.flatMap((r) => r.components).map((b) => b.data.url).filter(Boolean);
    config = { web_player: 1 };
    try {
        await postPanel(w.client, w.cache.get(TEXT));
        assert.equal(w.sent[0][1].components.length, 4);
        assert.match(links(w.sent[0][1])[0], new RegExp(`/player/${GUILD}$`));
        global.musicPanelManager = new Map();
        global.botManager = { getLocalClientForGuild: () => w.client, getClientForGuild: () => w.client };
        config = { web_player: 0 }; invalidateMusicConfigCache(GUILD);
        await redrawPanel(GUILD);
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual([w.edited.length, links(w.edited[0][1])], [1, []]);
        config = { enabled: 0, web_player: 1 }; invalidateMusicConfigCache(GUILD);
        await redrawPanel(GUILD);
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(links(w.edited[1][1]), [], 'Music itself is off');
        stored = null;
        await redrawPanel(GUILD);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(w.edited.length, 2, 'no panel: nothing to draw');
    } finally { [global.musicPanelManager, global.botManager] = before; }
});

test('a panel posted by another process is drawn by the one that runs the server\'s bot, and only by that one', async () => {
    const before = [global.musicPanelManager, global.botManager];
    const w = textChannels();
    stored = { channel_id: TEXT, message_id: 'm7' };
    global.musicPanelManager = new Map([[GUILD, { old: true }]]);
    try {
        global.botManager = { getLocalClientForGuild: () => null };   // its bot runs elsewhere
        panelChangedInProcess(GUILD, true);
        assert.equal(global.musicPanelManager.size, 0);
        global.botManager = { getLocalClientForGuild: () => w.client, getClientForGuild: () => w.client };
        panelChangedInProcess(GUILD, true);
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(w.edited.map(([id]) => id), ['m7']);
        assert.equal(global.musicPanelManager.get(GUILD).message.id, 'm7');
        panelChangedInProcess(GUILD, false);
        assert.equal(global.musicPanelManager.size, 0, 'removed');
    } finally { [global.musicPanelManager, global.botManager] = before; }
});
