/*
 * Twitch names → account ids for imports that carry names only (Wave H, gap #24: Nightbot regulars, StreamElements points and
 * watch time, loyalty CSVs). GET https://api.twitch.tv/helix/users?login=…&login=… (100 a call) with CertiFried's app token
 * (client credentials; no streamer sign-in, no scopes). Nothing is sent to Nightbot or StreamElements. Names and ids are not
 * logged. Capped at MAX_LOOKUPS names a run so a huge file cannot use up the app's rate limit.
 *
 *   createLoginResolver({ clientId?, clientSecret?, fetchImpl?, now? }) → async (platform, logins) → Map(login → { id, name })
 */
export const MAX_LOOKUPS = 20_000;

export function createLoginResolver({ clientId = process.env.TWITCH_CLIENT_ID, clientSecret = process.env.TWITCH_CLIENT_SECRET, fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
    let app = null;
    async function token() {
        if (app && app.until > now()) return app.token;
        if (!clientId || !clientSecret) throw new Error('Twitch is not set up on this server');
        const res = await fetchImpl('https://id.twitch.tv/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' }) });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.access_token) throw new Error('Twitch did not give an app token');
        app = { token: data.access_token, until: now() + Math.max(60, Number(data.expires_in) || 3600) * 1000 - 60_000 };
        return app.token;
    }
    return async function resolveLogins(platform, logins) {
        const out = new Map();
        if (platform !== 'twitch') return out;
        const list = [...new Set((logins || []).map((l) => String(l).toLowerCase()).filter((l) => /^[a-z0-9_]{1,25}$/.test(l)))].slice(0, MAX_LOOKUPS);
        for (let i = 0; i < list.length; i += 100) {
            const qs = new URLSearchParams();
            for (const l of list.slice(i, i + 100)) qs.append('login', l);
            let res = await fetchImpl(`https://api.twitch.tv/helix/users?${qs}`, { headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${await token()}` } });
            if (res.status === 401) { app = null; res = await fetchImpl(`https://api.twitch.tv/helix/users?${qs}`, { headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${await token()}` } }); }
            if (!res.ok) break;
            const body = await res.json().catch(() => ({}));
            for (const u of Array.isArray(body?.data) ? body.data : []) if (u?.id && u?.login) out.set(String(u.login).toLowerCase(), { id: String(u.id), name: u.display_name || null });
        }
        return out;
    };
}

export default { createLoginResolver, MAX_LOOKUPS };
