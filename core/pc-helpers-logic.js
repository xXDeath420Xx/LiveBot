/*
 * What only the owner can repair and nobody else would notice: a helper on their PC that has fallen silent, and clips in a
 * member's own voice that cannot be marked. Rows of cron_job_runs in, lines for the owner out, the same ones in the owner console
 * (/super-admin) and in the weekly health report. Pure, because the report runs outside the bot. The rows are written by
 * core/pc-helpers.js.
 *
 *   ROWS                      the query for the rows
 *   helpersFrom(rows, now)    [{ key, name, lastSeenAt, quietSince, lastError, lastErrorAt, fix }]   the helpers that are set up
 *   attentionFrom(rows, now)  [{ before, since, after }]      nothing to do: []
 *   lineOf(entry, format)     the line; format(date) puts the time in the reader's words
 */

const DAY = 86_400_000;
/** The owner may be live or play for hours, and the helpers rightly keep quiet then. A whole day is something else. */
export const QUIET_AFTER_MS = DAY;

/** token: the setting without which the server does not talk to this helper, so it is not set up. The link to the model has none. */
export const HELPERS = {
    'voice-training': { name: 'Voice training', token: 'VOICE_WORKER_TOKEN', log: 'worker.log in %LOCALAPPDATA%\\CertiFriedVoiceWorker' },
    highlights: { name: 'Stream highlights', token: 'HIGHLIGHTS_WORKER_TOKEN', log: 'worker.log in %LOCALAPPDATA%\\CertiFriedHighlightsWorker' },
    'send-to-pc': { name: 'Send to PC', token: 'VAULT_RELAY_TOKEN', log: 'receiver.log in %LOCALAPPDATA%\\CertiFriedVaultReceiver' },
    'model-link': { name: 'The link to the language model', token: null, log: 'ollama-tunnel.log in %USERPROFILE%\\.certifried' },
};
export const MARKS = 'voice:marks';

/** pc:<key>: last_started_at watched since, last_finished_at last heard, last_error the last one it told us, as "<time> <text>".
 *  voice:marks: last_ok 0 while clips cannot be marked, last_started_at since when. */
export const ROWS = `SELECT job_key, last_started_at, last_finished_at, last_ok, last_error FROM cron_job_runs WHERE job_key LIKE 'pc:%' OR job_key = '${MARKS}'`;

export function helpersFrom(rows, now = Date.now()) {
    const byKey = new Map(rows.map((r) => [r.job_key, r]));
    return Object.entries(HELPERS).filter(([key]) => byKey.has(`pc:${key}`)).map(([key, { name, log }]) => {
        const row = byKey.get(`pc:${key}`), since = row.last_finished_at ?? row.last_started_at;
        const [, at = null, text = null] = /^(\S+) ([^]+)$/.exec(row.last_error ?? '') ?? [];
        return {
            key, name, lastSeenAt: row.last_finished_at ?? null, quietSince: since && now - new Date(since).getTime() > QUIET_AFTER_MS ? since : null,
            lastError: text, lastErrorAt: at, fix: `Start the PC. If it is on, ${log} says why.`,
        };
    });
}

export function attentionFrom(rows, now = Date.now()) {
    const list = helpersFrom(rows, now).filter((h) => h.quietSince).map((h) => ({ before: `${h.name} on your PC has not answered since `, since: h.quietSince, after: `. ${h.fix}` }));
    const marks = rows.find((r) => r.job_key === MARKS && Number(r.last_ok) === 0);
    if (marks) list.push({ before: 'Clips in a member\'s own voice cannot be marked since ', since: marks.last_started_at, after: ', an ordinary voice speaks instead. The log of voice-sidecar says why.' });
    return list;
}

export const lineOf = ({ before, since, after }, format) => `${before}${format(new Date(since))}${after}`;

export default { QUIET_AFTER_MS, HELPERS, MARKS, ROWS, helpersFrom, attentionFrom, lineOf };
