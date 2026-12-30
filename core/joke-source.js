import axios from 'axios';

/**
 * A joke from JokeAPI (v2.jokeapi.dev: free, no key), for /fun joke. Without its safe mode it also sends
 * crude and offensive ones. In safe mode it has none from the category Dark.
 * @param {string} categories one category, or several with commas between them
 * @param {{ safe?: boolean }} [opts] safe: only jokes the source marks as safe for everyone
 * @returns {Promise<{ category: string, type: 'single'|'twopart', joke?: string, setup?: string, delivery?: string }>} throws when it has none
 */
export async function fetchJoke(categories, { safe = true } = {}) {
    const { data } = await axios.get(`https://v2.jokeapi.dev/joke/${categories}${safe ? '?safe-mode' : ''}`, { timeout: 10000 });
    if (data.error) throw new Error(data.message || 'no joke');
    return data;
}
