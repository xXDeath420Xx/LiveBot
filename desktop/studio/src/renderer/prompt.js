'use strict';
/* 0.2.23: the question window. Text from the main process is only ever set with textContent. */
(async function () {
    const $ = (id) => document.getElementById(id);
    const q = await window.cfPrompt.get();
    if (!q) { window.close(); return; }
    document.documentElement.dataset.theme = ['light', 'sand'].includes(q.theme) ? q.theme : 'dark';
    document.title = q.title || 'CertiFried Studio';
    $('message').textContent = q.message;
    let sent = false;
    const send = (v) => { if (sent) return; sent = true; window.cfPrompt.answer(v); };
    const button = (text, value, primary) => {
        const b = document.createElement('button');
        b.type = value === '__submit__' ? 'submit' : 'button';
        b.className = `btn${primary ? ' primary' : ''}`;
        b.textContent = text;
        if (value !== '__submit__') b.addEventListener('click', () => send(value));
        return b;
    };
    if (q.kind === 'yesno') {
        $('buttons').append(button('No', 'no'), button('Yes', 'yes', true));
    } else if (q.kind === 'choice') {
        for (const c of q.choices || []) $('choices').append(button(c, c));
        $('buttons').append(button('Skip', null));
    } else {
        $('text').hidden = false;
        $('buttons').append(button('Skip', null), button('Send', '__submit__', true));
        $('text').focus();
    }
    $('form').addEventListener('submit', (e) => { e.preventDefault(); if (q.kind === 'text') send($('text').value); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') send(null); });
    const end = Date.now() + (Number(q.timeoutMs) || 30000);
    const tick = () => { const s = Math.max(0, Math.round((end - Date.now()) / 1000)); $('left').textContent = `${s} s left`; if (s > 0) setTimeout(tick, 500); };
    tick();
    if (q.kind !== 'text') { const first = document.querySelector('.btn.primary, .prompt-choices .btn'); if (first) first.focus(); }
})();
