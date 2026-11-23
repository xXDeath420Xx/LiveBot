/*
 * Go-live message fields: a live check while typing, and the bot's own renderer for the previews.
 * Load with <script type="module" src="/js/announce-template-check.js">. The rules are utils/announce-template.js,
 * served unchanged at /js/announce-template.js, so the dashboard checks and previews with the bot's code.
 *
 *   <textarea data-announce-template>             checked against the go-live placeholders
 *   <textarea data-announce-template="tiktok">     also accepts {description} and {here} (TikTok new-video text)
 *   data-announce-platform="<select id>"           TikTok rules while that select says tiktok
 *   data-announce-preview="text"                   adds a one-line text preview with sample details
 *
 * A field with an unknown {token} or unbalanced braces shows why under it and is marked invalid, so the form
 * does not submit until it is fixed (the server refuses it too). Fields added later (the Edit streamer dialog)
 * are picked up. window.CFAnnounceTemplate.render is what the rich previews call; 'cf-announce-template-ready'
 * fires on document once it exists so they can redraw.
 */
import * as T from '/js/announce-template.js';

window.CFAnnounceTemplate = {
    render: T.renderAnnounceTemplate,
    validate: T.validateAnnounceTemplate,
    placeholders: T.placeholderListText,
    SAMPLE: T.SAMPLE_VARS,
};

const SELECTOR = 'textarea[data-announce-template], input[data-announce-template]';

function isTikTok(field) {
    if (field.dataset.announceTemplate === 'tiktok') return true;
    const sel = field.dataset.announcePlatform && document.getElementById(field.dataset.announcePlatform);
    return !!sel && String(sel.value).toLowerCase() === 'tiktok';
}

function line(field, kind) {
    const id = field.id ? `${field.id}-tpl${kind}` : null;
    let node = id ? document.getElementById(id) : null;
    if (!node) {
        node = document.createElement('p');
        node.className = 'cf-field-hint';
        if (id) node.id = id;
        if (kind === 'check') {
            node.setAttribute('role', 'status');
            node.setAttribute('aria-live', 'polite');
            if (id) field.setAttribute('aria-describedby', `${field.getAttribute('aria-describedby') || ''} ${id}`.trim());
        }
        const after = kind === 'preview' && field.id ? document.getElementById(`${field.id}-tplcheck`) : null;
        (after || field).insertAdjacentElement('afterend', node);
    }
    return node;
}

function check(field) {
    const tiktok = isTikTok(field);
    const result = T.validateAnnounceTemplate(field.value, { tiktok });
    if (!result.ok || (field.id && document.getElementById(`${field.id}-tplcheck`))) {
        const node = line(field, 'check');
        node.textContent = result.ok ? '' : result.error.replace(/`/g, '');
        node.className = result.ok ? 'cf-field-hint' : 'cf-status-line is-bad';
    }
    field.setCustomValidity(result.ok ? '' : result.error.replace(/`/g, ''));
    if (result.ok) field.removeAttribute('aria-invalid'); else field.setAttribute('aria-invalid', 'true');
    if (field.dataset.announcePreview === 'text') {
        const node = line(field, 'preview');
        node.textContent = field.value.trim()
            ? `Preview: ${T.renderAnnounceTemplate(field.value, T.SAMPLE_VARS)}`
            : `Valid placeholders: ${T.placeholderListText({ tiktok })}.`;
    }
}

document.addEventListener('input', (e) => { if (e.target.matches?.(SELECTOR)) check(e.target); });
document.addEventListener('change', (e) => {
    if (e.target.matches?.(SELECTOR)) return check(e.target);
    if (e.target.id) document.querySelectorAll(`[data-announce-platform="${CSS.escape(e.target.id)}"]`).forEach(check);
});
document.querySelectorAll(SELECTOR).forEach(check);
new MutationObserver((records) => {
    for (const r of records) {
        for (const n of r.addedNodes) {
            if (n.nodeType !== 1) continue;
            if (n.matches(SELECTOR)) check(n);
            n.querySelectorAll?.(SELECTOR).forEach(check);
        }
    }
}).observe(document.body, { childList: true, subtree: true });
document.dispatchEvent(new Event('cf-announce-template-ready'));
