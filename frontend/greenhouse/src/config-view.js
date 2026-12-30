// The extension's configuration page on Twitch (config.html), from version 1.1.0 on. The game itself needs no setup. Here the streamer
// switches on the two parts next to it, the channel's leaderboard and text to speech, and checks the messages viewers send from the
// panel: approve, turn down, stop. Both parts are off until they are switched on here or on CertiFried; both places show the same
// settings, and every change is saved at once.
//
// The two parts read loyalty points, so the channel must be linked with CertiFried, the free stream bot. A channel that is not gets the
// steps. While Twitch tests or reviews a version, such a channel can use example data instead (made-up names, nothing saved, no sound),
// so that everything can be tried without an account.
import { h, fill } from './lib/dom.js';
import { connectTwitch, reviewState } from './lib/twitch.js';
import { SITE_ORIGIN, AUTH_TIMEOUT_MS } from './config.js';
import { ask } from './lib/ext-api.js';

const LOOK_AGAIN_MS = 5000;
const FROM = { chat: 'chat', youtube: 'YouTube chat', bits: 'Bits', tips: 'a tip', resub: 'a resub', kicks: 'KICKs', points: 'channel points', extension: 'the panel', automation: 'an automation' };
const CHECKS = [['none', 'Read messages without a check'], ['viewers', 'Viewers\' messages wait for a check'], ['all', 'Every message waits for a check']];

const root = document.getElementById('cfg');
const link = (path, text, cls = null) => h('a', { href: `${SITE_ORIGIN}${path}`, target: '_blank', rel: 'noopener', class: cls }, text);
const button = (text, key, click, cls = null) => h('button', { type: 'button', class: cls, dataset: { key }, on: { click } }, text);

let shown = null;      // the last answer
let drawn = '';        // the messages as they are on the page
let busy = false;

// ------------------------------------------------------------------ the page

// What just happened: next to the switches once they are there, at the top of the page before.
const top = h('p', { class: 'status', role: 'status', 'aria-live': 'polite' }, 'Loading.');
const saved = h('p', { class: 'status', role: 'status', 'aria-live': 'polite' });
function say(text, bad = false) {
    for (const line of [top, saved]) {
        line.className = bad ? 'status bad' : 'status';
        fill(line, (line === top) === parts.hidden ? text : null);
    }
}

const linkSteps = h('section', { class: 'group', hidden: true },
    h('h2', null, 'Leaderboard and text to speech'),
    h('p', null, 'The panel can also show who watches most on your channel, and let viewers send messages that are read aloud on your stream. Both come from CertiFried, the free stream bot behind this game, and this channel is not linked with it yet.'),
    h('ol', null,
        h('li', null, 'Open CertiFried and sign in with Discord.'),
        h('li', null, 'On the Connections page, link this Twitch channel.'),
        h('li', null, 'Come back here and check again.')),
    h('div', { class: 'buttons' }, link('/stream/bot/connections', 'Open CertiFried', 'button main'), button('Check again', 'again', () => load())));

const exampleText = h('p');
const exampleButton = button('', 'example', () => save({ example: !shown.example }));
const reviewers = h('section', { class: 'group', hidden: true }, h('h2', null, 'For Twitch reviewers'), exampleText, h('div', { class: 'buttons' }, exampleButton));

const boardSwitch = h('input', { type: 'checkbox', role: 'switch', class: 'switch', id: 'board', on: { change: (e) => save({ board: e.target.checked }) } });
const ttsSwitch = h('input', { type: 'checkbox', role: 'switch', class: 'switch', id: 'tts', on: { change: (e) => save({ tts: e.target.checked }) } });
const ttsAlso = h('p');
const check = h('select', { id: 'check', on: { change: (e) => save({ approval: e.target.value }) } }, CHECKS.map(([value, text]) => h('option', { value }, text)));
const checkRow = h('div', { class: 'setting' }, h('div', { class: 'setting-text' }, h('label', { for: 'check' }, 'Check messages first'), check,
    h('p', null, 'A message you turn down is not read, and the viewer gets the points back.')));
const points = h('p', null, 'Loyalty points are switched off on your channel, so nobody has any to show or to spend. ', link('/stream/bot/viewers/settings', 'Switch them on'));
const sound = h('p');
const soundRow = h('div', { class: 'setting' }, h('div', { class: 'setting-text' }, h('h3', null, 'Sound'), sound));
const parts = h('section', { class: 'group', hidden: true },
    h('div', { class: 'head' }, h('h2', null, 'Next to the game'), saved),
    points,
    h('div', { class: 'setting' }, h('div', { class: 'setting-text' }, h('label', { for: 'board' }, 'Leaderboard'),
        h('p', null, 'Viewers see who has the most loyalty points and watch time on your channel, and their own card.'),
        h('p', null, link('/studio/web/ext-board', 'Periods and lists'))), boardSwitch),
    h('div', { class: 'setting' }, h('div', { class: 'setting-text' }, h('label', { for: 'tts' }, 'Text to speech'),
        h('p', null, 'Viewers spend loyalty points to have a message read aloud on your stream. The panel never takes Bits or money.'),
        ttsAlso, h('p', null, link('/studio/web/tts', 'Voices, price and blocked words'))), ttsSwitch),
    checkRow, soundRow);

const lists = h('div', { class: 'group-lists' });
const messages = h('section', { class: 'group', hidden: true }, h('h2', null, 'Messages'), lists);

fill(root, top, linkSteps, reviewers, parts, messages);

// ------------------------------------------------------------------ the messages

function messageRow(m, buttons) {
    return h('li', { class: 'message' },
        h('p', { class: 'message-text' }, h('strong', null, m.name), m.text, h('span', { class: 'message-from' }, `${m.login ? `${m.login}, ` : ''}from ${FROM[m.source] || 'your stream'}`)),
        buttons.length ? h('div', { class: 'buttons' }, buttons) : null);
}

function renderMessages(all) {
    const now = JSON.stringify(all);
    if (now === drawn) return;   // leave the buttons alone while nothing changed: someone may be about to press one
    drawn = now;
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    const act = (action, m) => () => sendAction(action, m && m.id);
    const list = (title, items, buttonsFor) => (items.length ? h('div', null, h('h3', null, title), h('ul', { class: 'messages' }, items.map((m) => messageRow(m, buttonsFor(m))))) : null);
    const waiting = all.review.length + all.waiting.length;
    fill(lists,
        waiting || all.read.length ? null : h('p', null, 'No messages right now. They appear here as viewers send them.'),
        list('Waiting for your check', all.review, (m) => [button('Read it', `approve-${m.id}`, act('approve', m), 'main'), button('Turn it down', `reject-${m.id}`, act('reject', m))]),
        list('Read next', all.waiting, (m) => [button('Remove', `skip-${m.id}`, act('skip', m))]),
        list('Sent to your stream', all.read, () => []),
        all.read.length ? h('p', null, button('Stop the message being read', 'stop', act('skip', null))) : null);
    const again = focused && [...lists.querySelectorAll('[data-key]')].find((el) => el.dataset.key === focused);
    if (again) again.focus();
}

// ------------------------------------------------------------------ what the server says

function render(answer) {
    shown = answer;
    const open = !!(answer.linked || answer.example);
    linkSteps.hidden = open;
    parts.hidden = !open;
    reviewers.hidden = !!answer.linked || !reviewState();
    fill(exampleText, answer.example ? 'This channel uses example data: the names are made up, nothing is saved and no sound is played. Open the panel on the channel page to see what you switch on below.'
        : 'This channel has no CertiFried account. Use example data to try the settings and both parts of the panel without one.');
    fill(exampleButton, answer.example ? 'Stop using example data' : 'Use example data');
    if (!open) { messages.hidden = true; return; }
    const t = answer.tts;
    points.hidden = answer.points !== false;
    boardSwitch.checked = answer.board.on;
    ttsSwitch.checked = t.on;
    ttsSwitch.disabled = !t.ready;
    fill(ttsAlso, !t.ready ? 'Text to speech is starting. Check again in a minute.' : !t.on && t.alsoStarts.length ? `This also starts: ${t.alsoStarts.join(', ')}.` : null);
    ttsAlso.hidden = !ttsAlso.textContent;
    checkRow.hidden = soundRow.hidden = messages.hidden = !t.on;
    check.value = t.approval;
    if (answer.example) fill(sound, 'On a linked channel the sound plays in the streamer\'s broadcast software.');
    else if (t.sound > 0) fill(sound, 'Your CertiFried sound source is open in OBS. Messages are read there.');
    else fill(sound, 'Your CertiFried sound source is not open in OBS. Until it is, messages are not read and the points go back. ', link('/stream/bot/community/media', 'Set it up'));
    if (t.on) renderMessages(answer.messages);
}

async function run(request, done) {
    if (busy) return;
    busy = true;
    const answer = await request();
    busy = false;
    if (answer.ok) { render(answer); say(done); return; }
    if (shown) render(shown);   // put the switch back where it is on the server
    say(answer.message || 'This page could not reach CertiFried. Try again.', true);
}

const load = () => run(() => ask('GET', 'setup'), '');
function save(change) {
    say('Saving.');
    run(() => ask('PUT', 'setup', change), 'Saved.');
}
function sendAction(action, id) {
    run(() => ask('POST', 'setup/message', id ? { action, id } : { action }), { approve: 'It will be read.', reject: 'Turned down. The viewer has the points back.', skip: id ? 'Removed. The viewer has the points back.' : 'Stopped.' }[action]);
}

/** Keep the list of messages current without touching anything the streamer is doing. */
async function lookAgain() {
    if (busy || document.hidden || !shown || !(shown.tts && shown.tts.on)) return;
    const answer = await ask('GET', 'setup');
    if (answer.ok && !busy) render(answer);
}

// ------------------------------------------------------------------ start

const late = setTimeout(() => say('Twitch has not signed this page in. Reload it, or open it from your Creator Dashboard.', true), AUTH_TIMEOUT_MS);
const twitch = connectTwitch({
    authorized() {
        clearTimeout(late);
        if (!shown) load();
    },
    context(ctx) {
        if (ctx.theme === 'light') document.documentElement.dataset.theme = 'light';
        else delete document.documentElement.dataset.theme;
    },
    visible() {}
});
if (twitch) setInterval(lookAgain, LOOK_AGAIN_MS);
else { clearTimeout(late); say('This page only works on Twitch, in your Creator Dashboard under Extensions.', true); }
