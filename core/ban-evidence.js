/*
 * Where the pictures behind entries of the shared ban list are kept (events/globalBanReportWatcher.js saves them, dashboard/routes/evidence.js
 * shows them to people who run a server). They come from moderators' private channels.
 *
 * Until 2026-12-29 they were in dashboard/public/evidence. The check in front of that address could be walked around by spelling the path
 * differently (/%65vidence/..., //evidence/...), because the public folder is served after it. Nothing private belongs in dashboard/public.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVIDENCE_DIR = path.join(root, 'data', 'ban-evidence');
export const OLD_EVIDENCE_DIR = path.join(root, 'dashboard', 'public', 'evidence');

/** Bring the pictures from the public folder over. Safe to run at every start; returns how many were moved and how many could not be. */
export function moveOldEvidence({ from = OLD_EVIDENCE_DIR, to = EVIDENCE_DIR } = {}) {
    let names = [];
    try { names = fs.readdirSync(from); } catch { return { moved: 0, failed: 0 }; }
    fs.mkdirSync(to, { recursive: true });
    let moved = 0, failed = 0;
    for (const name of names) {
        try { fs.renameSync(path.join(from, name), path.join(to, name)); moved++; } catch { failed++; }
    }
    try { fs.rmdirSync(from); } catch { /* not empty, or not ours to remove */ }
    return { moved, failed };
}

export default { EVIDENCE_DIR, OLD_EVIDENCE_DIR, moveOldEvidence };
