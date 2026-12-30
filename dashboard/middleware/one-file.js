/**
 * One small file of a form, kept in memory as req.file; the other fields are in req.body. Without a file, or with one that is too large, the
 * answer is a sentence. A file sent as text in JSON would stop at the 100 KB that server.js reads.
 *
 *   router.post('/', oneFile('sound', 512 * 1024), handler)
 */
import multer from 'multer';

export function oneFile(field, maxBytes) {
    const take = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1, fields: 10 } }).single(field);
    return (req, res, next) => take(req, res, (err) => {
        if (!err && req.file?.buffer.length) return next();
        const why = err?.code === 'LIMIT_FILE_SIZE' ? `That file is over ${maxBytes / 1024} KB.` : err ? 'The file did not arrive. Try again.' : 'Choose a file first.';
        res.status(400).json({ error: why });
    });
}
