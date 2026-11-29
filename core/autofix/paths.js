/**
 * Auto-fix (pure): paths a proposed fix must not ship by a single button press.
 *
 * A fix that touches one of these is stored as `needs_owner` (no Ship button): the owner reads the diff and applies it by hand.
 */

/** Directory/file prefixes, relative to the repo root. */
export const SENSITIVE_PREFIXES = Object.freeze([
    'migrations/',
    'scripts/deploy',
    'scripts/autofix/',
    'scripts/publish/', // the public-mirror secret scan and its allowlist
    'scripts/internal-git/', // the internal repo's secret gate (scan-check.sh, baseline)
    'core/autofix/', // the auto-fix guards themselves (these paths, the git checks, the applier)
    'handlers/autofix-', // the Ship/Skip button handler
    '.github/',
    '.forgejo/',
    'ops/',
]);

/** Base names that are sensitive wherever they sit. */
// .gitattributes can switch on built-in merge drivers (merge=union) or hide a diff; .gitmodules adds code from elsewhere;
// .gitleaks.toml and .publishignore decide what the secret gates check and what the public mirror leaves out.
const SENSITIVE_FILES = Object.freeze(['package.json', 'package-lock.json', '.gitattributes', '.gitmodules', '.gitleaks.toml', '.publishignore']);

/** Exact files: the owner id (who may press Ship) and the bot token lookup. */
const SENSITIVE_EXACT = Object.freeze(['utils/constants.js', 'utils/bot-resolver.js']);

/** True when `path` (repo-relative) is one a fix may not ship unattended. */
export function sensitivePath(path) {
    if (typeof path !== 'string') return true; // unknown shapes are not safe
    const p = path.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
    if (!p) return true;
    if (SENSITIVE_PREFIXES.some((pre) => p.startsWith(pre))) return true;
    if (SENSITIVE_EXACT.includes(p)) return true;
    const segments = p.split('/');
    if (segments.some((s) => s.startsWith('.env'))) return true;
    return SENSITIVE_FILES.includes(segments[segments.length - 1]);
}
