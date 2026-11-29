/*
 * The chat side of Wave B moderation: the commands a moderator (or a trusted viewer allowed to) can type in Twitch, Kick or
 * YouTube chat. Pure parsing and permission; index.js carries them out.
 *
 *   !lockdown            start a lockdown           !lockdown off     end it
 *   !sweep <phrase>      sweep the phrase with the saved sweep settings      !sweep undo   undo the last sweep
 *   !ping <message>      alert the streamer in Studio (never shown on stream)
 *   !timeout <name> [seconds]   for trusted viewers (moderators already have Twitch's own); default 600 seconds
 *
 *   parseModCommand(text) → { cmd, permission, args } | null    permission: the TRUSTED_COMMANDS key that allows it
 *   mayRun(settings, platform, user, permission, { live })        broadcaster and moderators always; trusted viewers per command
 * Tested in tests/wave-b-viewers.test.js.
 */
import { isTrusted } from './viewer-rules.js';

export function parseModCommand(text) {
    const t = String(text || '').trim();
    if (!t.startsWith('!')) return null;
    const [head, ...rest] = t.slice(1).split(/\s+/);
    const name = String(head || '').toLowerCase();
    const arg = rest.join(' ').trim();
    switch (name) {
        case 'lockdown': return { cmd: /^(off|end|stop|over)$/i.test(arg) ? 'unlock' : 'lockdown', permission: 'lockdown', args: {} };
        case 'sweep':
            if (/^undo$/i.test(arg)) return { cmd: 'sweep_undo', permission: 'sweep', args: {} };
            return arg.length >= 2 ? { cmd: 'sweep', permission: 'sweep', args: { phrase: arg.slice(0, 200) } } : null;
        case 'ping': return { cmd: 'ping', permission: 'ping', args: { text: arg.slice(0, 300) } };
        case 'timeout': {
            const m = arg.match(/^@?([A-Za-z0-9_.-]{1,40})(?:\s+(\d{1,7}))?/);
            if (!m) return null;
            return { cmd: 'timeout', permission: 'timeout', args: { login: m[1].toLowerCase(), seconds: Math.max(1, Math.min(1_209_600, Number(m[2] || 600))) } };
        }
        default: return null;
    }
}

const has = (u, r) => Array.isArray(u?.roles) && u.roles.includes(r);

export function mayRun(settings, platform, user, permission, { live = true } = {}) {
    if (has(user, 'broadcaster')) return true;
    if (has(user, 'moderator')) return permission !== 'ping' || settings?.ping?.mods !== false;
    return isTrusted(settings, platform, user, permission, { live });
}

export default { parseModCommand, mayRun };
