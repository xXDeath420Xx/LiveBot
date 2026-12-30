/**
 * The open addresses about scams, as /docs/open-data explains them (dashboard/views/docs-open-data.ejs): what an answer holds, how
 * often one may ask, and whose lists the domains come from. The answers: dashboard/routes/public/scams.js, checkurl.js, threats.js.
 * tests/open-data-page.test.js compares the fields named here with what the addresses answer.
 */

/**
 * Whether programs get through to these addresses. Cloudflare turns them away (403), so the page only says: open it in your browser.
 * True adds the part for programs; the rule in Cloudflare lets GET requests to the addresses below through (since 30 December 2026); a new address has to be added there.
 */
export const PROGRAMS_WELCOME = true;

/** Requests a minute from one internet connection: the lookup, the same check under /checkurl, and every other address under /api. */
export const PER_MINUTE = Object.freeze({ lookup: 40, checkurl: 30, other: 60 });

/** The most domains in one answer of /threats/domains. */
export const MOST_DOMAINS = 10_000;

/**
 * Where phishing_domains gets its entries (jobs/phishing-list-updater.js), by the name in its `source` column. A list without a licence
 * protects servers through the bots, but we do not pass its entries on. Licences read on 29 December 2026.
 */
export const SOURCES = Object.freeze({
    'phishing-database': {
        name: 'Phishing.Database', url: 'https://github.com/Phishing-Database/Phishing.Database',
        licence: 'MIT', licence_url: 'https://github.com/Phishing-Database/Phishing.Database/blob/master/LICENSE',
        copyright: '© 2018-2026 Mitchell Krog, Nissar Chababy and the Phishing.Database Contributors',
    },
    'discord-phishing-links': {
        name: 'discord-phishing-links', url: 'https://github.com/nikolaischunk/discord-phishing-links',
        licence: 'MIT', licence_url: 'https://github.com/nikolaischunk/discord-phishing-links/blob/main/LICENSE',
        copyright: '© 2021 nikolaischunk',
    },
    'discord-antiscam': { name: 'scam-links', by: 'the Discord-AntiScam project', url: 'https://github.com/Discord-AntiScam/scam-links', licence: null },
    manual: { name: 'CertiFried', own: true },
});

/** The sources whose entries /threats/domains leaves out. */
export const WITHHELD = Object.keys(SOURCES).filter((s) => !SOURCES[s].own && !SOURCES[s].licence);

/** What `sources` in the answer of /threats/domains says. */
export const sourceCredits = () => Object.fromEntries(Object.entries(SOURCES).filter(([s]) => !WITHHELD.includes(s))
    .map(([s, { name, url, licence, licence_url, copyright }]) => [s, licence ? { name, url, licence, licence_url, copyright } : { name }]));

/** `fields`: [names in the answer, what they mean]. A name with a dot is inside the one before it; `[]` is a list. */
export const ADDRESSES = Object.freeze([
    {
        id: 'lookup', title: 'Is this site on the list?', path: '/api/public/scams/lookup', query: () => '?domain=example.com',
        text: 'Write a domain or a whole link after `domain=`. The [scam domain lookup](/scams) is the same check as a page.',
        fields: [
            ['verdict', '`flagged`: it is on the list. `safe`: a well-known site that we never count as a scam. `unknown`: neither. That is no proof that a site is safe.'],
            ['flagged, safe', 'The same as true or false.'],
            ['listed_as', 'The entry that matched, for example the main domain of the site you asked about.'],
            ['shared_host', 'True for a site where anybody can publish. The lists name some of them as a whole, which says nothing about one page.'],
            ['domains_checked_against', 'How many entries the list has.'],
            ['ok, input, host, attribution, checked_at', 'What you sent, the domain we read from it, our name and the time.'],
        ],
        also: 'For whole links there is also `/api/public/checkurl?url=https://example.com/page` with the same answer.',
    },
    {
        id: 'domains', title: 'Scam domains added lately', path: '/api/public/threats/domains', query: (now) => `?since=${new Date(now - 86_400_000).toISOString().slice(0, 10)}`,
        text: 'The domains that came onto our list since a day or time, the newest first. Without `since` it is the last 24 hours.',
        fields: [
            ['since, count', 'From when, and how many are in the answer.'],
            ['cut', `True when there were more than ${MOST_DOMAINS.toLocaleString('en-US')}. Then the answer has only the newest.`],
            ['items', 'The domains.'],
            ['items[].domain, items[].source, items[].added_at', 'The domain, which list it is from (`manual`: added by our team), and since when we have it.'],
            ['sources', 'The projects behind the lists, with their licences. Name them when you pass domains on.'],
        ],
    },
    {
        id: 'stats', title: 'How many', path: '/api/public/threats/stats', query: () => '',
        text: 'How much our protection has to go by.',
        fields: [
            ['phishing_domains', 'Entries on the list of scam domains, and when the newest was last confirmed.'],
            ['global_bans', 'Accounts on the shared ban list at the start of this month, in tens.'],
            ['blocked_images', 'Known scam pictures.'],
            ['generated_at', 'When we counted. The answer is up to five minutes old.'],
        ],
    },
    {
        id: 'global-bans', title: 'The shared ban list in numbers', path: '/api/public/threats/global-bans', query: () => '',
        text: 'Only numbers: who is on the [shared ban list](/privacy#global-ban-list) is not public.',
        fields: [
            ['count', 'Bans in force, in tens.'],
            ['by_category, by_severity', 'The same bans by what they are for and how serious it is, in tens. A kind with fewer than ten is counted under `other`.'],
            ['as_of, note', 'The day the numbers are from: the first of this month. What changes on the list shows here next month, so that no number points to one person.'],
        ],
    },
]);
