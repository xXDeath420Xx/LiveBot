import axios from 'axios';

/*
 * Meme pictures for /fun creatememe, from memegen.link: free, open source, no account. The address
 * is the whole order (https://api.memegen.link/docs/). Imgflip, used before, wants an account of our own; the shared one
 * the command used was switched off.
 */

/** What a server member can choose -> its name and the picture's id at memegen.link. */
export const MEMES = Object.freeze({
    drake: ['Drake', 'drake'],
    boyfriend: ['Distracted Boyfriend', 'db'],
    buttons: ['Two Buttons', 'ds'],
    brain: ['Expanding Brain', 'gb'],
    changemymind: ['Change My Mind', 'cmm'],
    pigeon: ['Is This A Pigeon?', 'pigeon'],
    woman_cat: ['Woman Yelling at Cat', 'woman-cat'],
    success: ['Success Kid', 'success'],
    mordor: ['One Does Not Simply', 'mordor'],
});
export const MEME_CHOICES = Object.entries(MEMES).map(([value, [name]]) => ({ name, value }));

// Characters that mean something in the address, and what stands for them there.
const ESCAPED = { ' ': '_', _: '__', '-': '--', '?': '~q', '&': '~a', '%': '~p', '#': '~h', '/': '~s', '\\': '~b', '"': "''", '\n': '~n', '<': '~l', '>': '~g' };

function part(text) {
    let line = String(text ?? '').trim().slice(0, 200) || ' ';
    if (/^\.+$/.test(line)) line += ' ';   // "." and ".." alone would be steps in the address
    return encodeURIComponent([...line].map((c) => ESCAPED[c] ?? c).join(''));
}

export function memeUrl(template, lines) {
    const [, id] = MEMES[template] || MEMES.drake;
    return `https://api.memegen.link/images/${id}/${lines.map(part).join('/')}.jpg`;
}

/** The finished picture as a Buffer. Throws when the service does not answer. */
export async function memeImage(template, lines) {
    const { data } = await axios.get(memeUrl(template, lines), { responseType: 'arraybuffer', timeout: 15000, maxContentLength: 5_000_000 });
    return Buffer.from(data);
}
