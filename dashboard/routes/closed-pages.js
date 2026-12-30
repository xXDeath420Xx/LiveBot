/*
 * Addresses of things that were closed: a short page that says so (410), JSON for a program. None of our pages leads here.
 */
import express from 'express';
import { CLOSED_ON } from '../../core/sprites-closed.js';

const error = `The sprite tracker was closed on ${CLOSED_ON}.`;
const router = express.Router();
router.use(['/sprites', '/api/public/sprites'], (req, res) => {
    res.status(410).set('Cache-Control', 'no-store');
    if (['GET', 'HEAD'].includes(req.method) && req.baseUrl === '/sprites' && req.accepts(['json', 'html']) === 'html') return res.render('error', { user: null, title: 'The sprite tracker is closed', error });
    return res.json({ error });
});

export default router;
