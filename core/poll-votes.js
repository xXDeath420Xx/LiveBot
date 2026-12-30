/*
 * Poll votes and results — dependency-free (tests/poll-votes.test.js).
 *
 * polls.votes is { user id: [option indexes] } (older rows hold a bare index); the indexes of write-in answers come
 * after those of the standard options.
 */

const parsed = (value, empty) => {
    try { return (typeof value === 'string' ? JSON.parse(value) : value) || empty; } catch { return empty; }
};

/**
 * What pressing an option does to one member's votes. On a one-choice poll the new choice replaces the old one; on a
 * poll with more than one choice, pressing a chosen option again takes it back.
 * @returns {{ votes: number[], action: 'added'|'changed'|'removed'|'same', from?: number }}
 */
export function applyVote(current, optionIndex, allowMultiple) {
    const had = [].concat(current ?? []);
    if (had.includes(optionIndex)) {
        return allowMultiple ? { votes: had.filter(i => i !== optionIndex), action: 'removed' } : { votes: had, action: 'same' };
    }
    if (allowMultiple || !had.length) return { votes: [...had, optionIndex], action: 'added' };
    return { votes: [optionIndex], action: 'changed', from: had[0] };
}

/** How many answers a poll has: its options and, after them, the write-ins. */
export const optionCount = (poll) => parsed(poll?.options, []).length + parsed(poll?.write_in_answers, []).length;

/**
 * The results of one poll (a polls row): every option and write-in answer with its votes, its share of the members
 * who voted, and whether it leads (more than one does on a tie).
 * @returns {{ voters: number, options: { label: string, votes: number, percent: number, leads: boolean }[] }}
 */
export function pollResults(poll) {
    const labels = [...parsed(poll?.options, []), ...parsed(poll?.write_in_answers, []).map(w => w.answer)];
    const counts = Array(labels.length).fill(0);
    const votes = Object.values(parsed(poll?.votes, {}));
    for (const own of votes) for (const i of [].concat(own)) if (i in counts) counts[i]++;
    const top = Math.max(0, ...counts);
    return {
        voters: votes.length,
        options: labels.map((label, i) => ({
            label: String(label), votes: counts[i],
            percent: votes.length ? Math.round((counts[i] / votes.length) * 100) : 0,
            leads: top > 0 && counts[i] === top,
        })),
    };
}
