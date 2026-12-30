/*
 * Stream bot: the name of a copy, for things that cannot share one (rewards) or are hard to tell apart when they do (automations, overlays).
 *
 *   copyName('Hydrate', ['Hydrate', 'Hydrate (copy)'], 45) → 'Hydrate (copy 2)'     never longer than `max`, and none of `taken`
 *
 * Tested in tests/stream-bot-automation-tools.test.js.
 */
export function copyName(name, taken = [], max = 100) {
    const have = new Set(taken.map((t) => String(t).trim().toLowerCase()));
    const base = String(name).trim().replace(/ \(copy(?: \d+)?\)$/, '');
    for (let i = 1; ; i++) {
        const end = i === 1 ? ' (copy)' : ` (copy ${i})`;
        const t = `${base.slice(0, max - end.length).trimEnd()}${end}`;
        if (!have.has(t.toLowerCase())) return t;
    }
}
