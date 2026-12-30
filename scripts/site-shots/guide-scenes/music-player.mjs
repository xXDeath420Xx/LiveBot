// Screenshot for the music guide: the web player (dashboard/views/music-player.ejs). The state has the shape of
// core/music-web.js musicState; what the page loads afterwards is GET /api/player/:id/mine (dashboard/routes/music-player.js).
export const SONGS = [['Lanterns over the hollow', 'The Paper Moths', 214], ['Slow river home', 'Juniper Vale', 187], ['Kettle on the stove', 'Quiet Harbour', 201], ['Nine letters from the coast', 'The Paper Moths', 246], ['Marigold hour', 'Ashen Lark', 172], ['Copper roofs, first rain', 'Juniper Vale', 233]];
export const song = (i, by, extra = {}) => ({ id: `s${i}`, title: SONGS[i][0], author: SONGS[i][1], url: `https://www.youtube.com/watch?v=demo${i}`, thumbnail: null, seconds: SONGS[i][2], by, ...extra });

export default async function ({ page, ctx, demo }) {
    const { guild, member: M } = demo;
    const cover = await ctx.file('song-cover.png', () => ctx.artwork({ width: 240, height: 240, from: '#3a4f7a', to: '#b8793e', seed: 11 }));
    ctx.stub(/^\/api\/player\/\d+\/mine$/, () => ({ playlists: [{ id: 1, name: 'Rainy evenings', count: 24 }, { id: 2, name: 'Sunday clean-up', count: 11 }], asked: [] }));
    const state = () => ({
        server: guild.name, channel: demo.voiceChannels[0].name, at: 0, volume: 65, loop: 'queue', total: 4, vote: null,
        you: { inVoice: true, add: null, control: null, skip: 'now' },
        now: song(0, M.juniper.displayName, { position: 78_000, paused: true, thumbnail: cover() }),
        queue: [song(1, demo.members[1].displayName), song(2, demo.members[2].displayName), song(3, M.juniper.displayName), song(5, demo.members[3].displayName)],
        history: [song(4, demo.members[2].displayName)],
    });
    page('music-player', 'music-player', () => ({ guildId: guild.id, state: state(), closed: null, retry: false, settingsUrl: null }), {
        alt: 'The web player of a server: the song that plays with its picture and progress, buttons to pause, skip and stop, repeat and volume, the queue of four songs with arrows to move them, and on the right the field to add a song and two saved playlists.',
        guides: ['music'], height: 860,
    });
}
