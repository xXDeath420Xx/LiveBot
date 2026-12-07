/*
 * The `checks` field type (a group of checkboxes) as the feature-config API stores it.
 * Pure, so it can be tested without the dashboard route's database imports.
 *
 * Returns a JSON array string in option order, null when nothing is ticked, or undefined when
 * any ticked value is not one of the field's options (the caller turns undefined into a 400).
 */
export function coerceChecks(field, raw) {
    const list = Array.isArray(raw)
        ? raw
        : String(raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length) return null;
    const allowed = (field.options || []).map(o => String(o.value));
    const picked = list.map(String);
    if (picked.some(v => !allowed.includes(v))) return undefined;
    return JSON.stringify(allowed.filter(v => picked.includes(v)));
}
