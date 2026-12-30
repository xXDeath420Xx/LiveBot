/**
 * Reads what a page or a program sends: JSON and forms, up to 100 KB. A form with a file is left to its route (middleware/one-file.js).
 * JSON that is larger is refused with a sentence: the route used to get an empty request, and said that a name was missing.
 */
import express from 'express';

// Here a picture comes back as text: 256 KB, Discord's limit for an emoji, and a third more as text.
const PICTURE_AS_TEXT = /^\/api\/guilds\/\d+\/emoji-manager\/emojis\/generated$/;

export function readBody() {
    const json = express.json(), withPicture = express.json({ limit: '400kb' }), form = express.urlencoded({ extended: true });
    return (req, res, next) => {
        if (String(req.headers['content-type']).includes('multipart/form-data')) return next();
        (PICTURE_AS_TEXT.test(req.path) ? withPicture : json)(req, res, (err) => {
            if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'That is too large to send at once.' });
            form(req, res, next);
        });
    };
}
