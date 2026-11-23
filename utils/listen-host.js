/**
 * Bind address for an HTTP listener (2026-11-22 ops audit: several listeners were on every interface and ufw was the
 * only layer in front of them). Everything here is reached through nginx or cf-edge on 127.0.0.1, so the default is
 * loopback. Set the variable to '*' (or 'all') to listen on every interface, or to an address.
 *
 *   listenHost('CF_EDGE_HOST')  -> '127.0.0.1' | undefined (all interfaces) | the given address
 */
export function listenHost(name, env = process.env, def = '127.0.0.1') {
    const raw = env?.[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') return def;
    const v = String(raw).trim();
    return v === '*' || v.toLowerCase() === 'all' ? undefined : v;
}
