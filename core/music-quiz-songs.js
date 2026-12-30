/*
 * The songs of the music quiz (commands/games/arcade-musicquiz-handler.js): the server's own ones first
 * (music_quiz_songs, from the LFG & Music Quiz page), the list below for the rest, as trivia does with its questions.
 *
 *   createQuizSongs({ db }).own / add / remove / pick
 *   parseSongs(text)              the page's box: one song a line, "Artist - Title | hint | hint"
 *   hintsFor(song)                what a round without sound shows
 *   isCorrectAnswer(guess, title)
 */
import pool from '../utils/db.js';

export const MAX_ROUNDS = 10;
const MAX_TEXT = 200, MAX_HINT = 100, MAX_HINTS = 3;           // the columns of migration 695
const HEARD_LATELY = 30, MAX_SERVERS = 500;

// A hint is a plain fact and never has the title in it (tests/music-quiz-songs.test.js).
const S = (artist, song, ...hints) => ({ artist, song, hints });
export const BUILT_IN_SONGS = Object.freeze([
    S('The Beatles', 'Hey Jude', 'British band', '1968', 'Paul McCartney'),
    S('Queen', 'Bohemian Rhapsody', '6 minutes long', 'Freddie Mercury', 'Opera section'),
    S('Michael Jackson', 'Billie Jean', 'Thriller album', 'Moonwalk', '1982'),
    S('Nirvana', 'Smells Like Teen Spirit', 'Grunge', '1991', 'Seattle'),
    S('Led Zeppelin', 'Stairway to Heaven', '8 minutes', 'Jimmy Page', '1971'),
    S('Pink Floyd', 'Wish You Were Here', '1975', 'Progressive rock', 'Syd Barrett'),
    S('AC/DC', 'Back in Black', '1980', 'Hard rock', 'Brian Johnson'),
    S('Guns N Roses', 'Sweet Child O Mine', 'Slash guitar solo', '1987', 'Appetite for Destruction'),
    S('Metallica', 'Enter Sandman', 'Black Album', '1991', 'Thrash metal'),
    S('Radiohead', 'Creep', '1992', 'Alternative rock', 'Thom Yorke'),
    S('ABBA', 'Dancing Queen', 'Swedish group', '1976', 'A night out at seventeen'),
    S('Eagles', 'Hotel California', 'American band', '1977', 'Ends with two guitars'),
    S('Toto', 'Africa', 'American rock band', '1982', 'Named after a continent'),
    S('a-ha', 'Take On Me', 'Norwegian band', '1985', 'Pencil drawings in the video'),
    S('Journey', "Don't Stop Believin'", 'American rock band', '1981', 'The last song in The Sopranos'),
    S('Bon Jovi', "Livin' on a Prayer", 'Band from New Jersey', '1986', 'Tommy and Gina'),
    S('Survivor', 'Eye of the Tiger', 'American rock band', '1982', 'Rocky III'),
    S('Europe', 'The Final Countdown', 'Swedish band', '1986', 'A keyboard fanfare'),
    S('The Rolling Stones', 'Paint It Black', 'British band', '1966', 'Played with a sitar'),
    S('The Police', 'Every Breath You Take', 'British band', '1983', 'Sting'),
    S('U2', 'With or Without You', 'Irish band', '1987', 'The Joshua Tree'),
    S('David Bowie', 'Space Oddity', 'British singer', '1969', 'Major Tom'),
    S('Elton John', 'Rocket Man', 'British singer at the piano', '1972', 'An astronaut far from home'),
    S('Fleetwood Mac', 'Dreams', 'From the album Rumours', '1977', 'Stevie Nicks'),
    S('Bee Gees', "Stayin' Alive", 'Three brothers', '1977', 'Saturday Night Fever'),
    S('Gloria Gaynor', 'I Will Survive', 'Disco', '1978', 'Getting over a break-up'),
    S('Whitney Houston', 'I Will Always Love You', 'The Bodyguard', '1992', 'Written by Dolly Parton'),
    S('Celine Dion', 'My Heart Will Go On', 'Canadian singer', '1997', 'Titanic'),
    S('Britney Spears', 'Baby One More Time', 'Her first single', '1998', 'A school in the video'),
    S('Backstreet Boys', 'I Want It That Way', 'Five singers from Florida', '1999', 'An airport in the video'),
    S('Spice Girls', 'Wannabe', 'British group', '1996', 'Five singers'),
    S('Oasis', 'Wonderwall', 'Band from Manchester', '1995', 'The Gallagher brothers'),
    S('The Verve', 'Bitter Sweet Symphony', 'British band', '1997', 'A man walks down a street in the video'),
    S('The Cranberries', 'Zombie', 'Irish band', '1994', "Dolores O'Riordan"),
    S('Alanis Morissette', 'Ironic', 'Canadian singer', '1996', 'Rain on a wedding day'),
    S('No Doubt', "Don't Speak", 'Band from California', '1996', 'Gwen Stefani'),
    S('Rage Against the Machine', 'Killing in the Name', 'Band from Los Angeles', '1992', 'Christmas number one in Britain in 2009'),
    S('Foo Fighters', 'Everlong', 'American rock band', '1997', 'Dave Grohl'),
    S('Red Hot Chili Peppers', 'Californication', 'Band from Los Angeles', '1999', 'A video like a computer game'),
    S('System of a Down', 'Chop Suey', 'American band with Armenian roots', '2001', 'From the album Toxicity'),
    S('Linkin Park', 'In the End', 'American rock band', 'From the album Hybrid Theory', 'Chester Bennington'),
    S('Eminem', 'Lose Yourself', 'Rapper from Detroit', '2002', '8 Mile'),
    S('Evanescence', 'Bring Me to Life', 'From the film Daredevil', '2003', 'Amy Lee'),
    S('OutKast', 'Hey Ya', 'Duo from Atlanta', '2003', 'Polaroid pictures'),
    S('The White Stripes', 'Seven Nation Army', 'Duo from Detroit', '2003', 'Sung in football stadiums'),
    S('The Killers', 'Mr. Brightside', 'Band from Las Vegas', '2003', 'About jealousy'),
    S('Green Day', 'Boulevard of Broken Dreams', 'Band from California', '2004', 'American Idiot'),
    S('Shakira', "Hips Don't Lie", 'Colombian singer', '2006', 'With Wyclef Jean'),
    S('Rihanna', 'Umbrella', 'Singer from Barbados', '2007', 'With Jay-Z'),
    S('Coldplay', 'Viva la Vida', 'British band', '2008', 'A king who lost his throne'),
    S('Beyoncé', 'Single Ladies', 'American singer', '2008', 'A dance video in black and white'),
    S('Lady Gaga', 'Bad Romance', 'American singer', '2009', 'The Fame Monster'),
    S('Adele', 'Rolling in the Deep', 'British singer', '2010', 'From the album 21'),
    S('Gotye', 'Somebody That I Used to Know', 'Sung with Kimbra', '2011', 'Painted bodies in the video'),
    S('Carly Rae Jepsen', 'Call Me Maybe', 'Canadian singer', '2011', 'Handing over a phone number'),
    S('PSY', 'Gangnam Style', 'South Korea', '2012', 'A dance like riding a horse'),
    S('Imagine Dragons', 'Radioactive', 'Band from Las Vegas', '2012', 'From the album Night Visions'),
    S('Daft Punk', 'Get Lucky', 'French duo', '2013', 'With Pharrell Williams'),
    S('Pharrell Williams', 'Happy', 'Despicable Me 2', '2013', 'A video 24 hours long'),
    S('Avicii', 'Wake Me Up', 'Swedish DJ', '2013', 'Sung by Aloe Blacc'),
    S('Hozier', 'Take Me to Church', 'Irish singer', '2013', 'His first single'),
    S('Taylor Swift', 'Shake It Off', 'American singer', '2014', 'From the album 1989'),
    S('Mark Ronson', 'Uptown Funk', 'British producer', '2014', 'Sung by Bruno Mars'),
    S('Ed Sheeran', 'Shape of You', 'British singer', '2017', 'From an album named after the division sign'),
    S('Luis Fonsi', 'Despacito', 'Singer from Puerto Rico', '2017', 'With Daddy Yankee'),
    S('Billie Eilish', 'Bad Guy', 'American singer', '2019', 'Made with her brother'),
    S('The Weeknd', 'Blinding Lights', 'Canadian singer', '2019', 'Sounds like the eighties'),
    S('Harry Styles', 'As It Was', 'British singer', '2022', 'Once in One Direction'),
    S('Miley Cyrus', 'Flowers', 'American singer', '2023', 'Buying them for herself'),
    S('Elvis Presley', 'Jailhouse Rock', 'Rock and roll', '1957', 'Also the name of his film'),
    S('Johnny Cash', 'Ring of Fire', 'Country', '1963', 'Mexican-style trumpets'),
    S('Aretha Franklin', 'Respect', 'Soul', '1967', 'Written by Otis Redding'),
    S('Dolly Parton', 'Jolene', 'Country', '1973', 'A plea to another woman'),
    S('Bob Marley', 'Three Little Birds', 'Jamaica', '1977', 'Reggae'),
    S('Bonnie Tyler', 'Total Eclipse of the Heart', 'Welsh singer', '1983', 'Written by Jim Steinman'),
    S('Cyndi Lauper', 'Girls Just Want to Have Fun', 'American singer', '1983', 'Her first big hit'),
    S('Prince', 'Purple Rain', 'Singer from Minneapolis', '1984', 'Also the name of his film'),
    S('Kate Bush', 'Running Up That Hill', 'British singer', '1985', 'Back in the charts through Stranger Things'),
    S('Rick Astley', 'Never Gonna Give You Up', 'British singer', '1987', 'A famous joke on the internet'),
]);

/** Lower-case, strip accents/apostrophes/punctuation and collapse spaces, for answer matching. Any alphabet. */
export function normalizeAnswer(text) {
    return String(text ?? '')
        .toLowerCase()
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/['’`]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
        .trim();
}

// "Livin' on a Prayer" and "living on a prayer" are the same answer.
const fold = (text) => normalizeAnswer(text).replace(/ing(?= |$)/g, 'in');

/** What counts as naming the song: the title, and without what is in brackets or after a dash ("Single Ladies (Put a Ring on It)"). */
function answersFor(title) {
    const t = String(title ?? '');
    return [...new Set([t, t.replace(/\([^)]*\)|\[[^\]]*\]/g, ' '), t.split(/\s[-–—]\s/)[0]].map(fold))].filter(Boolean);
}

/**
 * True when a chat message names the song: the title on its own, or the title with a little
 * around it ("bohemian rhapsody by queen"). Case/punctuation-insensitive; whole words only, and a
 * message much longer than the title (a list of guesses) does not count.
 */
export function isCorrectAnswer(guess, title) {
    const said = fold(guess);
    return !!said && answersFor(title).some((answer) => said === answer
        || (said.length <= answer.length + 30 && ` ${said} `.includes(` ${answer} `)));
}

/** The song's own hints, else two made from what is known. */
export function hintsFor({ artist, song, hints = [] }) {
    if (hints.length) return hints;
    const words = String(song).trim().split(/\s+/);
    const first = /[\p{L}\p{N}]/u.exec(song)?.[0] ?? '';
    return [`By ${artist}`, `${words.length === 1 ? 'One word' : `${words.length} words`}, the first letter is ${first.toUpperCase()}`];
}

/** One song a line, "Artist - Title | hint | hint" → { songs, unread: the lines that are not that }. */
export function parseSongs(text) {
    const songs = [], unread = [];
    for (const line of String(text ?? '').split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
        const [name, ...hints] = line.split('|').map((part) => part.trim());
        const [, artist, song] = /^(.+?) [-–—] (.+)$/.exec(name) || [];
        if (!artist || artist.length > MAX_TEXT || song.length > MAX_TEXT || !answersFor(song).length) unread.push(line);
        else songs.push({ artist, song, hints: hints.filter(Boolean).slice(0, MAX_HINTS).map((h) => h.slice(0, MAX_HINT)) });
    }
    return { songs, unread };
}

const keyOf = (s) => `${normalizeAnswer(s.artist)}|${normalizeAnswer(s.song)}`;

export function createQuizSongs({ db = pool, random = Math.random } = {}) {
    const lately = new Map();        // server -> the songs of its last quizzes, so the next one has others

    function shuffle(list) {
        const out = [...list];
        for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
        return out;
    }

    /** The server's own songs, newest first. */
    async function own(guildId) {
        const [rows] = await db.execute('SELECT id, artist, title, hints FROM music_quiz_songs WHERE guild_id = ? ORDER BY id DESC', [guildId]);
        return rows.map((r) => {
            let hints = [];
            try { hints = JSON.parse(r.hints || '[]'); } catch { /* none */ }
            return { id: r.id, artist: r.artist, song: r.title, hints: Array.isArray(hints) ? hints : [] };
        });
    }

    /** → how many were new, and how many the list had already. */
    async function add(guildId, songs) {
        const have = new Set((await own(guildId)).map(keyOf));
        const fresh = songs.filter((s) => !have.has(keyOf(s)) && have.add(keyOf(s)));
        for (const s of fresh) {
            await db.execute('INSERT INTO music_quiz_songs (guild_id, artist, title, hints) VALUES (?, ?, ?, ?)',
                [guildId, s.artist, s.song, s.hints.length ? JSON.stringify(s.hints) : null]);
        }
        return { added: fresh.length, known: songs.length - fresh.length };
    }

    /** → the song that was taken off the list, or null. */
    async function remove(guildId, id) {
        const song = (await own(guildId)).find((s) => String(s.id) === String(id));
        if (!song) return null;
        await db.execute('DELETE FROM music_quiz_songs WHERE id = ? AND guild_id = ?', [song.id, guildId]);
        return song;
    }

    /** `count` different songs for one quiz: the server's own first, the built-in ones for the rest, those heard lately last. */
    async function pick({ guildId, count }) {
        const mine = await own(guildId).catch(() => []);       // before migration 695 has run: the built-in ones
        const heard = lately.get(guildId) || [];
        const inTurn = (list) => { const l = shuffle(list); return [...l.filter((s) => !heard.includes(keyOf(s))), ...l.filter((s) => heard.includes(keyOf(s)))]; };
        const theirs = new Set(mine.map(keyOf));
        const picked = [...inTurn(mine), ...inTurn(BUILT_IN_SONGS.filter((s) => !theirs.has(keyOf(s))))].slice(0, count);
        lately.delete(guildId);
        lately.set(guildId, [...picked.map(keyOf), ...heard].slice(0, HEARD_LATELY));
        if (lately.size > MAX_SERVERS) lately.delete(lately.keys().next().value);
        return shuffle(picked);
    }

    return { own, add, remove, pick };
}

export const quizSongs = createQuizSongs();
export default quizSongs;
