/*
 * Which fields and buttons of a template have no name for a screen reader, read from the template's source: most of our pages
 * need data to render, and a control behind a condition would never be seen by a check of the finished page.
 *
 * A field has a name from aria-label, aria-labelledby, title, a <label for>, or the <label> around it (its first field only).
 * A button has one from the same attributes or from text in it; an icon, a cross or an arrow alone is not a name.
 * Left out: fields nobody can reach (hidden), buttons the page's script fills (empty, with an id), and on a page that ties
 * its labels itself (tieLabels) a field right under a label.
 */
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`)); return m ? (m[2] ?? m[3]) : null; };
/** EJS output (<%= %>, <%- %>) counts as text; everything else of EJS, comments, scripts and styles is blanked, positions kept. */
function clean(src) {
    const blank = (s) => s.replace(/[^\n]/g, ' ');
    return src
        .replace(/<!--[\s\S]*?-->/g, blank)
        .replace(/<%[=-][\s\S]*?%>/g, (s) => ('\u0001' + ' '.repeat(s.length - 1)).replace(/ /g, (c, i) => (s[i] === '\n' ? '\n' : ' ')))
        .replace(/<%[\s\S]*?%>/g, blank)
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, blank);
}
const SIGN_ONLY = /^[\s×✕✖+\-–—<>←→↑↓‹›«»•·.…]*$/;

export function namelessControls(source) {
    const src = clean(source);
    const tied = /\btieLabels\(\)/.test(source);
    const lineOf = (i) => src.slice(0, i).split('\n').length;
    const fors = new Set([...src.matchAll(/<label\b[^>]*>/gi)].map((m) => attr(m[0], 'for')).filter(Boolean));
    const labels = [...src.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/gi)].map((m) => ({ from: m.index, to: m.index + m[0].length, hasFor: attr(m[0].slice(0, m[0].indexOf('>') + 1), 'for') !== null, used: false }));
    const named = (tag) => ['aria-label', 'aria-labelledby', 'title'].some((a) => (attr(tag, a) || '').trim());
    const fields = [], buttons = [];
    for (const m of src.matchAll(/<(input|select|textarea)\b[^>]*>/gi)) {
        const type = (attr(m[0], 'type') || '').toLowerCase();
        if (m[1].toLowerCase() === 'input' && ['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
        if (/\shidden(\s|>|=)/.test(m[0])) continue;
        if (tied && /<\/label>\s*$/.test(src.slice(Math.max(0, m.index - 200), m.index))) continue;
        const around = labels.find((l) => !l.hasFor && m.index > l.from && m.index < l.to);
        const first = around && !around.used; if (around) around.used = true;
        const id = attr(m[0], 'id');
        if (named(m[0]) || (id && fors.has(id)) || first) continue;
        fields.push({ line: lineOf(m.index), tag: source.slice(m.index, m.index + 140).split('\n')[0] });
    }
    for (const m of src.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
        const open = m[0].slice(0, m[0].length - m[1].length - '</button>'.length);
        if (named(open) || (!m[1].trim() && attr(open, 'id'))) continue;
        const text = m[1].replace(/<img\b[^>]*\salt="[^"]+"[^>]*>/gi, 'img').replace(/<[^>]*\saria-label="[^"]+"[^>]*>/gi, 'label').replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, (e) => (/^&(nbsp|times|#10005|#215|minus|plus|rarr|larr|lsaquo|rsaquo|hellip);$/i.test(e) ? '' : 'x'));
        if (!SIGN_ONLY.test(text.replace(/\u0001/g, 'x'))) continue;
        buttons.push({ line: lineOf(m.index), tag: source.slice(m.index, m.index + 140).split('\n')[0] });
    }
    return { fields, buttons };
}
