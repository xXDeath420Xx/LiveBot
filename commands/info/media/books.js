import { EmbedBuilder } from 'discord.js';
import axios from 'axios';
import { themeColor } from '../../../core/guild-theme.js';

/*
 * Google Books answers 429 to keyless requests from this server's address (2026-11-22 command smoke test: every
 * /media book subcommand failed), so the request carries GOOGLE_BOOKS_API_KEY when one is set and, when Google says
 * no (429 / 403 / 5xx / timeout), the same query goes to Open Library (free, no key). Open Library results are shaped
 * like Google Books volumes so the embeds below work unchanged; `source` says who answered. Exported for tests.
 */
const OL_UA = { 'User-Agent': 'CertiFriedBot/1.0 (+https://certifriedmultitool.com)' };
export function openLibraryUrl(googleUrl) {
    const u = new URL(googleUrl);
    const q = u.searchParams.get('q') || '';
    const max = Math.min(40, Number(u.searchParams.get('maxResults')) || 10);
    const subject = q.match(/^subject:(.+)$/);
    if (subject) return `https://openlibrary.org/search.json?subject=${encodeURIComponent(subject[1])}&limit=${max}${u.searchParams.get('orderBy') === 'newest' ? '&sort=new' : ''}`;
    return `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=${max}`;
}
export function openLibraryVolume(d) {
    return {
        volumeInfo: {
            title: d.title || 'Unknown title',
            authors: Array.isArray(d.author_name) && d.author_name.length ? d.author_name.slice(0, 5) : undefined,
            publishedDate: d.first_publish_year ? String(d.first_publish_year) : undefined,
            description: Array.isArray(d.first_sentence) ? d.first_sentence[0] : (typeof d.first_sentence === 'string' ? d.first_sentence : undefined),
            pageCount: d.number_of_pages_median || undefined,
            categories: Array.isArray(d.subject) ? d.subject.slice(0, 3) : undefined,
            publisher: Array.isArray(d.publisher) ? d.publisher[0] : undefined,
            averageRating: typeof d.ratings_average === 'number' ? Math.round(d.ratings_average * 10) / 10 : undefined,
            ratingsCount: d.ratings_count || undefined,
            imageLinks: d.cover_i ? { thumbnail: `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` } : undefined,
            infoLink: d.key ? `https://openlibrary.org${d.key}` : undefined,
            previewLink: d.key ? `https://openlibrary.org${d.key}` : undefined,
        },
    };
}
export async function getBooks(url, { get = axios.get, key = process.env.GOOGLE_BOOKS_API_KEY } = {}) {
    try {
        const { data } = await get(key ? `${url}&key=${encodeURIComponent(key)}` : url, { timeout: 10000 });
        return { data, source: 'Google Books' };
    } catch (err) {
        const status = err.response?.status;
        if (!(status === 429 || status === 403 || status >= 500 || ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(err.code))) throw err;
    }
    const r = await get(openLibraryUrl(url), { timeout: 10000, headers: OL_UA });
    return { data: { items: (r.data?.docs || []).map(openLibraryVolume) }, source: 'Open Library' };
}

export async function execute(interaction) {
    const subcommand = interaction.options.getSubcommand();

    try {
        switch (subcommand) {
            case 'search':
                return await handleSearch(interaction);
            case 'bygenre':
                return await handleByGenre(interaction);
            case 'bestsellers':
                return await handleBestsellers(interaction);
            case 'random':
                return await handleRandom(interaction);
        }
    } catch (error) {
        console.error('[Books Command Error]', error);
        const method = interaction.deferred ? 'editReply' : 'reply';
        return interaction[method]({
            content: '❌ Failed to fetch book data. Please try again later.',
            ephemeral: true
        });
    }
}

async function handleSearch(interaction) {
    await interaction.deferReply();

    const query = interaction.options.getString('query');

    try {
        const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=5&orderBy=relevance`;
        const response = await getBooks(url);

        if (!response.data.items || response.data.items.length === 0) {
            return interaction.editReply({
                content: `❌ No books found for "${query}". Try a different search term.`
            });
        }

        const book = response.data.items[0].volumeInfo;
        const embed = createBookEmbed(book, response.source);

        if (response.data.items.length > 1) {
            const otherBooks = response.data.items.slice(1, 5).map((item, index) => {
                const b = item.volumeInfo;
                return `${index + 2}. **${b.title}** by ${b.authors ? b.authors.join(', ') : 'Unknown'}`;
            }).join('\n');

            embed.addFields({ name: '📚 Other Results', value: otherBooks, inline: false });
        }

        return interaction.editReply({ embeds: [embed] });

    } catch (error) {
        console.error('[Books Search Error]', error);
        return interaction.editReply({
            content: '❌ Failed to search books. Google Books and Open Library did not answer; try again in a moment.',
            ephemeral: true
        });
    }
}

async function handleByGenre(interaction) {
    await interaction.deferReply();

    const genre = interaction.options.getString('genre');

    try {
        const url = `https://www.googleapis.com/books/v1/volumes?q=subject:${genre}&maxResults=10&orderBy=relevance`;
        const response = await getBooks(url);

        if (!response.data.items || response.data.items.length === 0) {
            return interaction.editReply({ content: `❌ No books found in the ${genre} genre.` });
        }

        const book = response.data.items[0].volumeInfo;
        const embed = createBookEmbed(book, response.source);
        embed.setTitle(`📚 ${genre.replace('+', ' ')} Recommendation`);

        if (response.data.items.length > 1) {
            const otherBooks = response.data.items.slice(1, 6).map((item, index) => {
                const b = item.volumeInfo;
                const rating = b.averageRating ? ` ⭐ ${b.averageRating}` : '';
                return `${index + 2}. **${b.title}**${rating}`;
            }).join('\n');

            embed.addFields({ name: `📖 More ${genre.replace('+', ' ')} Books`, value: otherBooks, inline: false });
        }

        return interaction.editReply({ embeds: [embed] });

    } catch (error) {
        console.error('[Books By Genre Error]', error);
        return interaction.editReply({
            content: '❌ Failed to fetch books by genre. Please try again later.',
            ephemeral: true
        });
    }
}

async function handleBestsellers(interaction) {
    await interaction.deferReply();

    try {
        // No free source has sales figures. Open Library counts what its readers open; the newest entries of a
        // catalogue, which stood here, are books that are not out yet.
        const response = await axios.get('https://openlibrary.org/trending/weekly.json?limit=8', { timeout: 10000, headers: OL_UA });
        const books = (response.data?.works || []).slice(0, 8).map(openLibraryVolume);

        if (books.length === 0) {
            return interaction.editReply({ content: 'Open Library has no list of popular books right now. Try again later.' });
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'warning'))
            .setTitle('🏆 Popular books this week')
            .setDescription('The books readers opened most on Open Library in the last seven days.')
            .setFooter({ text: 'From Open Library' })
            .setTimestamp();

        books.forEach((item, index) => {
            const book = item.volumeInfo;
            const rating = book.averageRating ? ` ⭐ ${book.averageRating}/5` : '';
            const authors = book.authors ? ` by ${book.authors[0]}` : '';
            const year = book.publishedDate ? ` (${book.publishedDate.substring(0, 4)})` : '';

            embed.addFields({
                name: `${index + 1}. ${book.title}`.slice(0, 256),
                value: `${authors}${year}${rating}`.trim() || 'No details',
                inline: true
            });
        });

        return interaction.editReply({ embeds: [embed] });

    } catch (error) {
        console.error('[Books Bestsellers Error]', error);
        return interaction.editReply({
            content: '❌ Failed to fetch bestsellers. Please try again later.',
            ephemeral: true
        });
    }
}

async function handleRandom(interaction) {
    await interaction.deferReply();

    try {
        const genres = ['fiction', 'mystery', 'science+fiction', 'fantasy', 'biography', 'history'];
        const randomGenre = genres[Math.floor(Math.random() * genres.length)];

        const url = `https://www.googleapis.com/books/v1/volumes?q=subject:${randomGenre}&maxResults=40&orderBy=relevance`;
        const response = await getBooks(url);

        if (!response.data.items || response.data.items.length === 0) {
            return interaction.editReply({ content: '❌ Failed to find a random book. Please try again.' });
        }

        const randomBook = response.data.items[Math.floor(Math.random() * response.data.items.length)];
        const book = randomBook.volumeInfo;

        const embed = createBookEmbed(book, response.source);
        embed.setTitle('🎲 Random Book Recommendation');

        return interaction.editReply({ embeds: [embed] });

    } catch (error) {
        console.error('[Books Random Error]', error);
        return interaction.editReply({
            content: '❌ Failed to get random book. Please try again later.',
            ephemeral: true
        });
    }
}

function createBookEmbed(book, source) {
    const embed = new EmbedBuilder()
        .setColor('#2ECC71')
        .setTitle(`📖 ${book.title}`)
        .setFooter({ text: `From ${source}` })
        .setTimestamp();

    if (book.authors) {
        embed.addFields({ name: '✍️ Author(s)', value: book.authors.join(', '), inline: true });
    }
    if (book.publishedDate) {
        embed.addFields({ name: '📅 Published', value: book.publishedDate.substring(0, 4), inline: true });
    }
    if (book.pageCount) {
        embed.addFields({ name: '📄 Pages', value: book.pageCount.toString(), inline: true });
    }
    if (book.averageRating) {
        embed.addFields({ name: '⭐ Rating', value: `${book.averageRating}/5 (${book.ratingsCount || 0} ratings)`, inline: true });
    }
    if (book.categories && book.categories.length > 0) {
        embed.addFields({ name: '📚 Genre', value: book.categories.slice(0, 3).join(', '), inline: true });
    }
    if (book.publisher) {
        embed.addFields({ name: '🏢 Publisher', value: book.publisher, inline: true });
    }
    if (book.description) {
        const description = book.description.length > 500
            ? book.description.substring(0, 497) + '...'
            : book.description;
        embed.setDescription(description.replace(/<[^>]*>/g, ''));
    }
    if (book.imageLinks?.thumbnail) {
        embed.setThumbnail(book.imageLinks.thumbnail);
    }
    if (book.infoLink) {
        embed.addFields({ name: '🔗 More Info', value: `[View the book](${book.infoLink})`, inline: false });
    }

    return embed;
}
