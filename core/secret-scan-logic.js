/*
 * Leaked-secret detection (2026-11-22). Pure: no Discord, no database, no network.
 *
 * Finds credentials pasted into chat: Discord bot tokens, Discord webhook URLs, GitHub tokens, OpenAI and Anthropic
 * API keys, AWS access keys (and a secret access key written next to its name), Stripe secret and restricted keys,
 * Google API keys, private-key PEM blocks and JWTs. Each pattern is tight and most are checked after matching, so
 * ordinary text, links and ids do not trigger it:
 *   Discord token   the first part must decode (base64url) to a user-id snowflake from 2015 or later; random text
 *                   almost never decodes to digits only
 *   webhook URL     discord.com / discordapp.com (ptb, canary) /api/webhooks/<snowflake>/<60-80 char token>
 *   JWT             both the header and the payload must decode to JSON objects, the header with an "alg"
 *   AWS, GitHub, Stripe, Google, OpenAI, Anthropic: their fixed prefixes, exact lengths and character sets, and a
 *                   minimum mix of letters and digits (so "sk-aaaaaaaa..." or a run of one character is not a key)
 *
 * Nothing here keeps a secret: callers get { type, label, last4, start, end } and redactSecrets() returns the text
 * with each secret replaced by "[removed: <label> ending <last4>]". The last four characters are the only part that
 * may be logged or stored (core/secret-scanner.js).
 */

const DISCORD_EPOCH = 1420070400000n;

export const SECRET_TYPES = Object.freeze({
    discord_token: {
        label: 'Discord bot token',
        reset: 'Reset it now in the Discord Developer Portal (https://discord.com/developers/applications): open the application, then Bot, then Reset Token. Anyone who copied it can run your bot until you do.',
    },
    discord_webhook: {
        label: 'Discord webhook URL',
        reset: 'Delete that webhook and make a new one (Server Settings, Integrations, Webhooks). Anyone with the URL can post through it.',
    },
    github_token: {
        label: 'GitHub token',
        reset: 'Revoke it at https://github.com/settings/tokens (or in the app or organisation that issued it) and make a new one.',
    },
    openai_key: {
        label: 'OpenAI API key',
        reset: 'Revoke it at https://platform.openai.com/api-keys and create a new one. Check your usage page for use you did not make.',
    },
    anthropic_key: {
        label: 'Anthropic API key',
        reset: 'Revoke it in the Anthropic Console (https://console.anthropic.com/settings/keys) and create a new one.',
    },
    aws_access_key: {
        label: 'AWS access key',
        reset: 'Deactivate and delete the access key in AWS IAM, create a new one, and check CloudTrail for anything you did not do.',
    },
    aws_secret_key: {
        label: 'AWS secret access key',
        reset: 'Deactivate and delete that access key pair in AWS IAM, create a new one, and check CloudTrail for anything you did not do.',
    },
    stripe_key: {
        label: 'Stripe secret key',
        reset: 'Roll the key in the Stripe Dashboard (Developers, API keys) and update wherever you use it.',
    },
    google_api_key: {
        label: 'Google API key',
        reset: 'Delete or regenerate it in Google Cloud Console (APIs & Services, Credentials), and restrict the new key.',
    },
    private_key: {
        label: 'private key',
        reset: 'Treat the key pair as compromised: make a new one and remove the old public key everywhere it is trusted (servers, Git hosts, certificates).',
    },
    jwt: {
        label: 'JSON Web Token',
        reset: 'Sign out of that service, or revoke the session or token where it was issued, so this one stops working.',
    },
});

const b64urlDecode = (s) => {
    try {
        const norm = String(s).replace(/-/g, '+').replace(/_/g, '/');
        return Buffer.from(norm + '='.repeat((4 - (norm.length % 4)) % 4), 'base64').toString('utf8');
    } catch {
        return '';
    }
};

/** A Discord snowflake string whose timestamp is between the Discord epoch and a day from now. */
export function plausibleSnowflake(id, now = Date.now()) {
    if (!/^\d{17,20}$/.test(String(id))) return false;
    try {
        const ms = Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
        return ms > Number(DISCORD_EPOCH) && ms <= now + 86_400_000;
    } catch {
        return false;
    }
}

/** At least `min` letters and `min` digits, and more than a handful of distinct characters. */
function mixed(s, min = 2) {
    const letters = (s.match(/[A-Za-z]/g) || []).length;
    const digits = (s.match(/\d/g) || []).length;
    return letters >= min && digits >= min && new Set(s).size >= 8;
}

function validDiscordToken(m) {
    return plausibleSnowflake(b64urlDecode(m[1]));
}

function validJwt(m) {
    try {
        const h = JSON.parse(b64urlDecode(m[1]));
        const p = JSON.parse(b64urlDecode(m[2]));
        return !!h && typeof h === 'object' && typeof h.alg === 'string' && !!p && typeof p === 'object' && !Array.isArray(p);
    } catch {
        return false;
    }
}

/*
 * Each detector: type, a global regex, which capture group is the secret (0 = whole match), an optional check on the
 * match. Look-arounds on the token alphabet stop a key glued inside a longer word from matching half of it.
 */
const NB = '(?<![A-Za-z0-9_-])';   // not preceded by a token character
const NA = '(?![A-Za-z0-9_-])';    // not followed by one
const DETECTORS = [
    { type: 'private_key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----([\s\S]*?)(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, group: 0,
        last4: (m) => { const body = String(m[1] || '').replace(/[^A-Za-z0-9+/=]/g, '').replace(/=+$/, ''); return body.length >= 4 ? body.slice(-4) : 'PEM'; } },
    { type: 'discord_webhook', re: /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d{1,2})?\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{60,80})(?![A-Za-z0-9_-])/g, group: 0,
        check: (m) => plausibleSnowflake(m[1]), last4: (m) => m[2].slice(-4) },
    { type: 'discord_token', re: new RegExp(`${NB}([A-Za-z0-9_-]{23,28})\\.([A-Za-z0-9_-]{6,7})\\.([A-Za-z0-9_-]{27,40})${NA}`, 'g'), group: 0,
        check: validDiscordToken },
    { type: 'jwt', re: new RegExp(`${NB}(eyJ[A-Za-z0-9_-]{8,})\\.(eyJ[A-Za-z0-9_-]{8,})\\.([A-Za-z0-9_-]{16,})${NA}`, 'g'), group: 0, check: validJwt },
    { type: 'github_token', re: new RegExp(`${NB}(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})${NA}`, 'g'), group: 0,
        check: (m) => mixed(m[0].replace(/^gh[pousr]_|^github_pat_/, '')) },
    { type: 'anthropic_key', re: new RegExp(`${NB}sk-ant-(?:api|admin|oat)\\d{2}-[A-Za-z0-9_-]{80,120}${NA}`, 'g'), group: 0,
        check: (m) => mixed(m[0].slice(14)) },
    { type: 'openai_key', re: new RegExp(`${NB}sk-(?:(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{40,200}|[A-Za-z0-9]{48})${NA}`, 'g'), group: 0,
        check: (m) => mixed(m[0].slice(3), 4) },
    { type: 'aws_access_key', re: new RegExp(`${NB}(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}${NA}`, 'g'), group: 0,
        check: (m) => /\d/.test(m[0].slice(4)) && /[A-Z]/.test(m[0].slice(4)) && new Set(m[0].slice(4)).size >= 6 },
    { type: 'aws_secret_key', re: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi, group: 1,
        check: (m) => mixed(m[1], 3) },
    { type: 'stripe_key', re: new RegExp(`${NB}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,99}${NA}`, 'g'), group: 0,
        check: (m) => mixed(m[0].replace(/^(?:sk|rk)_(?:live|test)_/, '')) },
    { type: 'google_api_key', re: new RegExp(`${NB}AIza[0-9A-Za-z_-]{35}${NA}`, 'g'), group: 0,
        check: (m) => mixed(m[0].slice(4)) },
];

/**
 * Every secret in a text, in order, overlaps removed (the first detector to claim a span keeps it, so a webhook URL is
 * not also reported as something inside it).
 * @param {string} text
 * @returns {{ type:string, label:string, last4:string, start:number, end:number }[]}
 */
export function findSecrets(text) {
    const s = typeof text === 'string' ? text : '';
    if (s.length < 20) return [];
    const found = [];
    for (const d of DETECTORS) {
        for (const m of s.matchAll(d.re)) {
            if (!m[0] || (d.check && !d.check(m))) continue;
            const value = m[d.group] ?? m[0];
            const start = d.group === 0 ? m.index : m.index + m[0].indexOf(value);
            const end = start + value.length;
            if (found.some((f) => start < f.end && end > f.start)) continue;
            const last4 = d.last4 ? d.last4(m) : value.slice(-4);
            found.push({ type: d.type, label: SECRET_TYPES[d.type].label, last4, start, end });
        }
    }
    return found.sort((a, b) => a.start - b.start);
}

export const containsSecret = (text) => findSecrets(text).length > 0;

/** The text with every secret replaced by "[removed: <label> ending <last4>]". Non-strings pass through. */
export function redactSecrets(text) {
    if (typeof text !== 'string' || text.length < 20) return text;
    const found = findSecrets(text);
    if (!found.length) return text;
    let out = '';
    let at = 0;
    for (const f of found) {
        out += text.slice(at, f.start) + `[removed: ${f.label} ending ${f.last4}]`;
        at = f.end;
    }
    return out + text.slice(at);
}

/** One line per kind of secret found, for the DM: label, last 4 and how to reset it. */
export function resetAdvice(found) {
    const seen = new Set();
    const lines = [];
    for (const f of found || []) {
        if (seen.has(f.type)) continue;
        seen.add(f.type);
        lines.push(`**${SECRET_TYPES[f.type].label}** (ending \`${f.last4}\`): ${SECRET_TYPES[f.type].reset}`);
    }
    return lines;
}

/** "a Discord bot token and a GitHub token", for a sentence. */
export function describeFound(found) {
    const labels = [...new Set((found || []).map((f) => SECRET_TYPES[f.type].label))];
    const art = (l) => (/^[aeio]/i.test(l) && !/^[A-Z]{2}/.test(l) ? `an ${l}` : /^AWS/.test(l) ? `an ${l}` : `a ${l}`);
    const words = labels.map(art);
    if (words.length <= 1) return words[0] || 'a secret';
    return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** What a log line or the database may hold about the findings: types and last 4 characters only. */
export function safeSummary(found) {
    return (found || []).map((f) => `${f.type}:...${f.last4}`).join(', ');
}

export default { SECRET_TYPES, findSecrets, containsSecret, redactSecrets, resetAdvice, describeFound, safeSummary, plausibleSnowflake };
