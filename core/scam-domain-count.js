/**
 * Scam domains on the shared blocklist (phishing_domains + the Kick defender's own kbd_malicious_sites), for the home
 * page stat. Read from the database so every process gets the same number: the Kick defender's in-memory Set is only
 * filled in the bot process, and the home page is served by cf-dashboard, where it is empty (the page said 0,
 * 2026-12-28). Cached for 10 minutes per process: a COUNT over ~430k rows is not for every visit.
 */
let cache = { at: 0, value: 0 };

export async function scamDomainCount(db, now = Date.now()) {
    if (cache.at && now - cache.at < 10 * 60 * 1000) return cache.value;
    const [[a]] = await db.execute('SELECT COUNT(*) AS c FROM phishing_domains');
    let extra = 0;
    try {
        const [[b]] = await db.execute('SELECT COUNT(*) AS c FROM kbd_malicious_sites');
        extra = Number(b?.c) || 0;
    } catch { /* optional table */ }
    cache = { at: now, value: (Number(a?.c) || 0) + extra };
    return cache.value;
}

export function _resetScamCountCache() { cache = { at: 0, value: 0 }; }
