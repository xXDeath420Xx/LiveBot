/**
 * Words people type after our address because other sites have them: /login, /help, /privacy-policy. They ended on "Page not found"
 * (29 December 2026). Whole words only, for page visits; what has a page of its own is never in this list (tests/short-addresses.test.js).
 */
const to = (target, ...words) => words.map((word) => [`/${word}`, target]);

export const SHORT = Object.freeze(Object.fromEntries([
    ...to('/auth/discord', 'login', 'signin', 'sign-in'),
    ...to('/invite', 'add', 'add-bot'),
    ...to('/settings', 'account', 'me'),
    ...to('/docs', 'help', 'faq', 'guide', 'tutorial', 'features'),
    ...to('/docs/guides/music', 'music'),
    ...to('/docs/guides/levels', 'leaderboard', 'leaderboards'),
    ...to('/discord', 'support', 'contact', 'feedback', 'bug'),
    ...to('/donate', 'premium'),
    ...to('/changelog', 'news', 'updates', 'blog'),
    ...to('/privacy', 'privacy-policy'),
    ...to('/terms', 'terms-of-service', 'tos'),
    ...to('/.well-known/security.txt', 'security'),
    ...to('/', 'about'),
]));

export function shortAddresses(req, res, next) {
    const word = req.path.toLowerCase().replace(/(.)\/$/, '$1');
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !Object.hasOwn(SHORT, word)) return next();
    return res.redirect(302, SHORT[word]);
}
