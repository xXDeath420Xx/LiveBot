/**
 * A birthday card out of a PDF (Birthdays page of a server, "From a PDF file"): the first page becomes the picture at the top of the card,
 * and every other page a picture on the board. A PDF with one page is both. The PDF itself is not kept.
 *
 *   importCardPdf({ db, pdf, guildId, userId, cardId?, folder, baseUrl }) → { text, cardId }     what happened, as a sentence
 *                                                                           { error }            why not, as a sentence
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDF_LIMITS, PdfError, pdfPages } from '../../core/pdf-pages.js';

const WHY = {
    not_pdf: 'That file is not a PDF.',
    too_large: `That PDF is larger than ${PDF_LIMITS.maxBytes / 1024 / 1024} MB.`,
    password: 'That PDF asks for a password. Save it without one and try again.',
    unreadable: 'That PDF could not be read. Open it, save it again as a PDF and try that file.',
    too_slow: 'That PDF took too long to read. Try one with fewer pages or smaller pictures.',
    busy: 'Another PDF is being read right now. Try again in a minute.',
};
const isId = (v) => /^\d{17,20}$/.test(String(v ?? ''));

export async function importCardPdf({ db, pdf, guildId, userId, cardId = null, folder, baseUrl, read = pdfPages }) {
    if (!pdf?.length) return { error: 'Choose a PDF file first.' };
    if (!isId(userId)) return { error: 'The birthday member has to be a Discord user ID, a number of 17 to 20 digits.' };
    // Pages are added to a card by its number: only to a card of this server.
    if (cardId) {
        const [[own]] = await db.execute('SELECT id FROM birthday_cards WHERE id = ? AND guild_id = ?', [cardId, guildId]);
        if (!own) return { error: 'That card is not one of this server.' };
    }
    let found;
    try { found = await read(pdf); } catch (err) {
        if (err instanceof PdfError) return { error: WHY[err.code] };
        throw err;
    }

    const batch = `card_pdf_${guildId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const links = [];
    for (const [i, picture] of found.pages.entries()) {
        await fs.writeFile(path.join(folder, `${batch}_${i + 1}.jpg`), picture);
        links.push(`${baseUrl}/uploads/${batch}_${i + 1}.jpg`);
    }
    const [cover, ...rest] = links;
    let id = cardId;
    if (id) await db.execute('UPDATE birthday_cards SET card_background_url = ? WHERE id = ? AND guild_id = ?', [cover, id, guildId]);
    else {
        const today = new Date();
        const [made] = await db.execute(
            'INSERT INTO birthday_cards (guild_id, user_id, birthday_month, birthday_day, share_token, is_posted, card_background_url) VALUES (?, ?, ?, ?, ?, 0, ?)',
            [guildId, userId, today.getMonth() + 1, today.getDate(), crypto.randomBytes(16).toString('hex'), cover]);
        id = made.insertId;
    }
    const first = rest.length ? 2 : 1;
    for (const [i, link] of (rest.length ? rest : links).entries()) {
        await db.execute('INSERT INTO birthday_card_signatures (card_id, signer_user_id, signer_username, message, gif_url) VALUES (?, ?, ?, ?, ?)',
            [id, `imported_${i + first}`, `Page ${i + first}`, 'From the imported PDF', link]);
    }
    const n = found.pages.length;
    const less = found.total > PDF_LIMITS.maxPages ? `A PDF is read up to page ${PDF_LIMITS.maxPages}.` : 'The others could not be drawn.';
    return { cardId: id, text: n < found.total ? `Imported ${n} of ${found.total} pages. ${less}` : n === 1 ? 'Imported the page.' : `Imported all ${n} pages.` };
}
