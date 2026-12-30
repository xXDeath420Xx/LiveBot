/*
 * Studio Web page (/studio/web): wires the CertiFried connection (engine.js), OBS (obs-client.js), the job runner
 * (runner.js) and heart rate (heart.js) to dashboard/views/studio-web.ejs.
 *
 * Kept in this browser's localStorage only (each read and write in try/catch; the page works without it):
 *   cfsw.<userKey>.device   { token, deviceId }   this browser's Studio device key (POST /stream/bot/api/devices/token)
 *   cfsw.obs                { host, port, remember, password? }   the OBS password only when "Remember" is on; never sent
 *                                                                  anywhere but OBS's own password check on 127.0.0.1
 *   cfsw.<userKey>.heart    { name }              the watch's name, to find it again where Chrome allows that
 * While the desktop app is connected (engine.desktop), nothing is sent: no state, OBS events or heart rate.
 */
import { createEngine } from './engine.js';
import { createObsClient } from './obs-client.js';
import { createRunner, cleanOverlays, addOverlay, planOverlay, browserInputs, obsSnapshot, WEB_CAPABILITIES } from './runner.js';
import { createHeartLink, createSender, linkState } from './heart.js';

const $ = (id) => document.getElementById(id);
const data = (() => { try { return JSON.parse($('sw-data').textContent); } catch { return {}; } })();
const KEY_DEVICE = `cfsw.${data.userKey}.device`;
const KEY_OBS = 'cfsw.obs';
const KEY_HEART = `cfsw.${data.userKey}.heart`;
const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window: this visit only */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
let memDevice = null;   // when storage is blocked, the key lives for this visit only
const device = () => store.get(KEY_DEVICE) || memDevice;

function pill(el, text, tone) { el.textContent = text; el.className = `cf-pill${tone ? ` is-${tone}` : ''}`; }
function line(el, text, tone) { el.textContent = text || ''; el.className = `cf-status-line${tone ? ` is-${tone}` : ''}`; }
const show = (el, on) => { el.hidden = !on; };

function browserName() {
    if (data.dock) return 'OBS dock';
    const ua = navigator.userAgent;
    if (/Edg\//.test(ua)) return 'Edge';
    if (/OPR\//.test(ua)) return 'Opera';
    if (/Firefox\//.test(ua)) return 'Firefox';
    if (/Chrome\//.test(ua)) return 'Chrome';
    if (/Safari\//.test(ua)) return 'Safari';
    return 'browser';
}

// ── activity ──
const LABEL = {
    'obs.add_browser_source': 'Added a CertiFried overlay to OBS', 'obs.set_scene_items': 'Showed or hid sources', 'obs.scene_items': 'Read the scene list',
    'obs.output_status': 'Checked whether OBS is live', 'obs.transform': 'Moved or resized a source', 'obs.screenshot': 'Took a screenshot',
    'obs.mute': 'Muted or unmuted an input', 'obs.scene': 'Switched scene', 'obs.source': 'Showed or hid a source', 'obs.volume': 'Changed a volume',
    'obs.filter': 'Changed a filter', 'obs.text': 'Changed a text source', 'obs.read': 'Read a value from OBS',
};
const activity = [];
function addActivity({ title, detail, ok }) {
    activity.unshift({ title, detail, ok, at: new Date() });
    activity.length = Math.min(activity.length, 50);
    const ul = $('sw-activity');
    ul.replaceChildren(...activity.map((a) => {
        const li = document.createElement('li');
        if (!a.ok) li.className = 'is-bad';
        const what = document.createElement('span'); what.className = 'sw-what'; what.textContent = a.title;
        const when = document.createElement('time'); when.className = 'sw-when'; when.dateTime = a.at.toISOString(); when.textContent = a.at.toLocaleTimeString();
        li.append(what, when);
        if (a.detail) { const d = document.createElement('span'); d.className = 'sw-detail'; d.textContent = a.detail; li.append(d); }
        return li;
    }));
}

// ── OBS ──
const obs = createObsClient();
let obsWanted = false;
let obsRetry = null;
let obsAttempt = 0;

function obsForm() {
    return { host: $('sw-obs-host').value.trim() || '127.0.0.1', port: Number($('sw-obs-port').value) || 4455, password: $('sw-obs-pass').value, remember: $('sw-obs-remember').checked };
}
function saveObs(f) { store.set(KEY_OBS, { host: f.host, port: f.port, remember: f.remember, ...(f.remember && f.password ? { password: f.password } : {}) }); }

function obsUi() {
    const s = obs.status;
    const map = { connected: ['Connected', 'ok'], connecting: ['Connecting', 'info'], auth_failed: ['Wrong password', 'bad'], unreachable: ['Not reachable', 'warn'], closed: ['Disconnected', 'warn'], off: ['Not connected', ''] };
    const [t, tone] = map[s] || map.off;
    pill($('sw-obs-pill'), t, tone);
    show($('sw-obs-connect'), s !== 'connected');
    show($('sw-obs-disconnect'), s === 'connected' || obsWanted);
}

async function connectObs() {
    clearTimeout(obsRetry);
    const f = obsForm();
    obsWanted = true;
    obsUi();
    try {
        await obs.connect(f);
        obsAttempt = 0;
        $('sw-obs-text').textContent = `Connected to OBS${obs.version ? ` (obs-websocket ${obs.version})` : ''}.`;
        reportState();
    } catch (e) {
        $('sw-obs-text').textContent = e?.message || 'OBS could not be reached.';
        // A wrong password is not retried (OBS logs every failed login); "not reachable" is, while OBS starts.
        if (obs.status !== 'auth_failed' && obsWanted) { obsAttempt += 1; obsRetry = setTimeout(connectObs, Math.min(30000, 2000 * 2 ** Math.min(obsAttempt, 4))); }
    }
    obsUi();
}

obs.on('close', () => {
    obsUi();
    if (overlays.length) renderOverlays();
    reportState();
    if (obsWanted && obs.status !== 'auth_failed') { $('sw-obs-text').textContent = 'OBS closed the connection. Trying again.'; obsRetry = setTimeout(connectObs, 2000); }
});

let previousScene = null;
let stateTimer = null;
function reportState() {
    clearTimeout(stateTimer);
    stateTimer = setTimeout(async () => {
        if (!engine || engine.standby) return;
        let snap;
        try { snap = await obsSnapshot(obs); } catch { return; }
        previousScene = snap.currentScene;
        engine.sendState({ obs: snap, sounds: [] });
    }, 1000);
}
const REFRESH = ['SceneListChanged', 'SceneCreated', 'SceneRemoved', 'SceneNameChanged', 'InputCreated', 'InputRemoved', 'InputNameChanged', 'SceneItemCreated', 'SceneItemRemoved', 'StudioModeStateChanged'];
for (const ev of REFRESH) obs.on(ev, reportState);
const OUTPUT = {
    StreamStateChanged: { OBS_WEBSOCKET_OUTPUT_STARTED: 'obs.stream_started', OBS_WEBSOCKET_OUTPUT_STOPPED: 'obs.stream_stopped' },
    RecordStateChanged: { OBS_WEBSOCKET_OUTPUT_STARTED: 'obs.recording_started', OBS_WEBSOCKET_OUTPUT_STOPPED: 'obs.recording_stopped', OBS_WEBSOCKET_OUTPUT_PAUSED: 'obs.recording_paused', OBS_WEBSOCKET_OUTPUT_RESUMED: 'obs.recording_resumed' },
    VirtualcamStateChanged: { OBS_WEBSOCKET_OUTPUT_STARTED: 'obs.virtualcam_started', OBS_WEBSOCKET_OUTPUT_STOPPED: 'obs.virtualcam_stopped' },
};
const sendObsEvent = (type, metadata = {}) => { if (engine && !engine.standby) engine.sendEvent({ type, metadata, occurredAt: new Date().toISOString() }); };
obs.on('CurrentProgramSceneChanged', (d) => { const scene = String(d?.sceneName || '').slice(0, 200); sendObsEvent('obs.scene_changed', { scene, previous: previousScene }); previousScene = scene; reportState(); });
for (const [name, map] of Object.entries(OUTPUT)) obs.on(name, (d) => { const t = map[d?.outputState]; if (t) sendObsEvent(t); });
obs.on('ReplayBufferSaved', () => sendObsEvent('obs.replay_saved', { file: null }));

$('sw-obs-form').addEventListener('submit', (e) => { e.preventDefault(); const f = obsForm(); saveObs(f); obsAttempt = 0; connectObs(); });
$('sw-obs-remember').addEventListener('change', () => saveObs(obsForm()));
$('sw-obs-disconnect').addEventListener('click', () => { obsWanted = false; clearTimeout(obsRetry); obs.close(); $('sw-obs-text').textContent = 'Disconnected from OBS.'; obsUi(); reportState(); });

// ── overlays ──
let overlays = [];
const siteHost = (() => { try { return new URL(data.site).hostname; } catch { return location.hostname; } })();
async function loadOverlays() {
    if (!engine || engine.status !== 'connected') return overlays;
    const r = await engine.request('overlays.list', { others: true }, 10000);
    overlays = cleanOverlays(r?.overlays, { origin: location.origin, siteHost });
    return overlays;
}
async function resolveOverlay(id) {
    try { await loadOverlays(); } catch { /* the last list */ }
    return overlays.find((o) => o.id === Number(id)) || null;
}
async function renderOverlays() {
    const list = $('sw-ov-list');
    try { await loadOverlays(); } catch (e) { line($('sw-ov-status'), `Could not list your overlays (${e?.code || 'error'}).`, 'bad'); return; }
    const none = overlays.some((o) => o.type !== 'mediashare') ? []
        : [Object.assign(document.createElement('div'), { className: 'cf-state cf-state--compact', innerHTML: '<p class="cf-state-title">No overlays yet. Make one on the Overlays page.</p>' })];
    list.replaceChildren(...none, ...overlays.map((o) => {
        const row = document.createElement('div'); row.className = 'cf-row';
        const text = document.createElement('div'); text.className = 'cf-row-text';
        const lab = document.createElement('span'); lab.className = 'cf-row-label'; lab.textContent = o.name ? `${o.label}: ${o.name}` : o.label;
        const url = document.createElement('code'); url.className = 'sw-ov-url'; url.textContent = o.url.replace(/(sb[os]_)[A-Za-z0-9_-]{32}$/, '$1...');
        url.title = 'The full address is copied by Copy address';
        text.append(lab, url);
        if (o.notes.length) {
            const about = document.createElement('p'); about.className = 'cf-row-desc'; about.textContent = `${o.notes.join(' ')} `;
            if (o.type === 'mediashare') about.append(Object.assign(document.createElement('a'), { href: '/stream/bot/community/media', textContent: 'Media share settings' }));
            text.append(about);
        }
        const ctl = document.createElement('div'); ctl.className = 'cf-row-control';
        const inl = document.createElement('div'); inl.className = 'cf-inline';
        const add = document.createElement('button'); add.type = 'button'; add.className = 'btn btn-primary btn-sm'; add.textContent = 'Add to OBS'; add.disabled = !obs.connected;
        add.addEventListener('click', () => addToObs(o, add));
        const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'btn btn-secondary btn-sm'; copy.textContent = 'Copy address';
        copy.addEventListener('click', () => copyText(o.url, `Copied the ${o.label} address. In OBS add a Browser source, 1920 x 1080, and paste it as the URL.`));
        inl.append(add, copy); ctl.append(inl); row.append(text, ctl);
        return row;
    }));
    line($('sw-ov-status'), obs.connected ? '' : 'Connect OBS above to add overlays with one click.');
}
async function addToObs(o, btn) {
    btn.disabled = true;
    try {
        const cur = await obs.call('GetCurrentProgramScene');
        const scene = cur.currentProgramSceneName || cur.sceneName;
        const items = ((await obs.call('GetSceneItemList', { sceneName: scene })).sceneItems || []).map((s) => s.sourceName);
        const plan = planOverlay({ currentScene: scene, sources: { [scene]: items } }, o, await browserInputs(obs));
        if (plan.action === 'there') { line($('sw-ov-status'), plan.text, 'ok'); return; }
        if (!await CFDialog.ask('Add this to OBS?', 'Add it', [plan.text, ...o.notes].join(' '))) return;
        const r = await addOverlay(obs, o);
        line($('sw-ov-status'), `${r.sourceName} is in ${r.scene}.`, 'ok');
        addActivity({ title: `Added ${r.sourceName} to OBS`, detail: r.scene, ok: true });
    } catch (e) {
        line($('sw-ov-status'), e?.code === 'obs_live' ? 'OBS is streaming or recording: nothing was changed. Add it when you are off air, or copy the address.' : (e?.message || 'OBS refused it.'), 'bad');
    } finally { btn.disabled = !obs.connected; }
}
async function copyText(text, done) {
    try { await navigator.clipboard.writeText(text); line($('sw-ov-status'), done, 'ok'); } catch { line($('sw-ov-status'), 'Your browser did not allow the copy. The overlay\'s own page shows the address.', 'bad'); }
}
$('sw-ov-refresh').addEventListener('click', renderOverlays);
document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const input = $(b.dataset.copy);
    try { await navigator.clipboard.writeText(input.value); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 2000); } catch { input.select(); }
}));
obs.on('open', () => { obsUi(); if (overlays.length) renderOverlays(); });

// ── screenshots ──
function onScreenshot({ source, dataUrl, at }) {
    return new Promise((resolve) => {
        const img = $('sw-shot-img');
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => resolve(null);
        img.src = dataUrl;
        img.alt = `Screenshot of ${source}`;
        const stamp = new Date(at).toISOString().slice(0, 19).replace(/[T:]/g, '-');
        $('sw-shot-save').href = dataUrl;
        $('sw-shot-save').download = `${String(source).replace(/[^A-Za-z0-9 _.-]/g, '_').slice(0, 60)} ${stamp}.png`;
        $('sw-shot-cap').textContent = `${source}, ${new Date(at).toLocaleTimeString()}`;
        show($('sw-shot'), true);
    });
}
const runner = createRunner({ obs, resolveOverlay, onScreenshot });

// ── CertiFried ──
let engine = null;
function cfUi() {
    const d = device();
    const s = engine?.status || 'idle';
    show($('sw-cf-on'), !d || ['auth_failed', 'revoked', 'replaced'].includes(s));
    show($('sw-cf-off'), !!d);
    $('sw-cf-on').textContent = s === 'replaced' ? 'Use this tab' : 'Turn on';
    show($('sw-desktop'), !!engine?.standby);
    $('sw-desktop').textContent = engine?.desktop
        ? 'CertiFried Studio (the desktop app) is connected to your account, so it does the work. Studio Web is standing by and takes over by itself when the desktop app closes.'
        : 'Studio Web is also open in a newer tab or OBS dock, which does the OBS jobs. This page stands by and still sends heart rate if you use it here.';
    $('sw-ov-refresh').disabled = s !== 'connected';
    const text = $('sw-cf-text');
    if (!d) { pill($('sw-cf-pill'), 'Off', ''); text.textContent = 'Turn it on to let CertiFried send OBS jobs here.'; return; }
    if (s === 'connected' && engine.standby) { pill($('sw-cf-pill'), 'Standing by', 'info'); text.textContent = engine.desktop ? 'The desktop app is connected and does the work.' : 'A newer Studio Web page does the OBS jobs.'; return; }
    const map = {
        connected: ['Connected', 'ok', 'CertiFried can send OBS jobs here while this page is open.'],
        connecting: ['Connecting', 'info', 'Connecting to CertiFried.'], reconnecting: ['Reconnecting', 'warn', 'Lost the connection; trying again.'],
        auth_failed: ['Key not valid', 'bad', 'This browser\'s key was not accepted. Turn Studio Web on again.'],
        revoked: ['Revoked', 'bad', 'This browser\'s key was revoked on the Devices page. Turn Studio Web on again to get a new one.'],
        replaced: ['Open elsewhere', 'warn', 'Studio Web was opened in another tab or window with this key, so this tab stopped.'],
        stopped: ['Off', '', 'Stopped.'], idle: ['Off', '', ''],
    };
    const [t, tone, msg] = map[s] || map.idle;
    pill($('sw-cf-pill'), t, tone);
    text.textContent = msg;
}

function startEngine() {
    const d = device();
    if (!d?.token) { cfUi(); return; }
    engine?.stop();
    engine = createEngine({
        url: data.wsUrl, getToken: () => device()?.token, version: data.version, capabilities: WEB_CAPABILITIES,
        onAction: async ({ action, params }) => {
            if (engine.standby) return { ok: false, error: engine.desktop ? 'desktop_active: the desktop app is connected' : 'web_active: a newer Studio Web page is open' };
            const r = await runner.run(action, params);
            addActivity({ title: LABEL[action] || action, detail: r.ok ? '' : r.error, ok: r.ok });
            return r;
        },
    });
    engine.on('status', (s) => {
        cfUi();
        if (s === 'connected') { renderOverlays(); reportState(); sendHeartLink(true); }
        if (s === 'auth_failed' || s === 'revoked') { store.del(KEY_DEVICE); memDevice = null; cfUi(); }
    });
    engine.on('peers', (desktop, standby) => { cfUi(); if (!standby) reportState(); if (!desktop) sendHeartLink(true); });
    engine.start();
    cfUi();
}

$('sw-cf-on').addEventListener('click', async () => {
    if (device() && engine?.status === 'replaced') { startEngine(); return; }
    const btn = $('sw-cf-on');
    btn.disabled = true;
    try {
        const res = await fetch('/stream/bot/api/devices/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
            body: JSON.stringify({ kind: 'studio', name: `Studio Web (${browserName()})` }) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.token) throw new Error(j.error || 'CertiFried did not make a key. Try again.');
        const d = { token: j.token, deviceId: j.deviceId };
        store.set(KEY_DEVICE, d);
        if (!store.get(KEY_DEVICE)) memDevice = d;
        startEngine();
    } catch (e) {
        $('sw-cf-text').textContent = e?.message || 'Could not turn it on.';
    } finally { btn.disabled = false; }
});
$('sw-cf-off').addEventListener('click', async () => {
    const d = device();
    if (!d) return;
    if (!await CFDialog.ask('Turn off Studio Web in this browser?', 'Turn it off', { text: 'Its key is revoked. You can turn it on again at any time.', keep: 'Leave it on', danger: true })) return;
    engine?.stop();
    engine = null;
    try { if (d.deviceId) await fetch(`/stream/bot/api/devices/${encodeURIComponent(d.deviceId)}/revoke`, { method: 'POST', credentials: 'same-origin' }); } catch { /* revoke it on Devices */ }
    store.del(KEY_DEVICE);
    memDevice = null;
    overlays = [];
    $('sw-ov-list').replaceChildren(Object.assign(document.createElement('div'), { className: 'cf-state cf-state--compact', innerHTML: '<p class="cf-state-title">Turn on Studio Web to list your overlays.</p>' }));
    cfUi();
});

// ── heart rate ──
let lastLink = null;
const sender = createSender({ send: (r) => { if (engine?.status === 'connected' && !engine.desktop) engine.request('heart.rate', r, 4000).catch(() => {}); } });
function sendHeartLink(force = false) {
    if (!engine || engine.status !== 'connected' || engine.desktop) return;
    const link = linkState(heart.status().state);
    if (!force && link === lastLink) return;
    if (lastLink === null && link === 'off') return;   // never started here: nothing to say
    lastLink = link;
    engine.request('heart.link', { state: link }, 4000).catch(() => { lastLink = null; });
}
const heart = createHeartLink({
    onReading: (r) => { sender.push(r); },
    onState: (st) => { heartUi(st); sendHeartLink(); },
});
let heldTimer = null;
function heartUi(st = heart.status()) {
    const map = { off: ['Off', ''], connecting: ['Connecting', 'info'], waiting: ['Waiting for a reading', 'info'], connected: ['Live', 'ok'], reconnecting: ['Reconnecting', 'warn'], error: ['Error', 'bad'] };
    const [t, tone] = map[st.state] || map.off;
    pill($('sw-hr-pill'), t, tone);
    $('sw-hr-name').textContent = st.name || 'No watch chosen';
    const age = st.lastAt ? Date.now() - st.lastAt : Infinity;
    $('sw-hr-bpm').textContent = st.bpm != null && age < 60_000 ? String(st.bpm) : '--';
    $('sw-hr-bpm').parentElement.classList.toggle('is-held', age >= 5000 && age < 60_000);
    if (st.error) $('sw-hr-text').textContent = st.error;
    else if (st.state === 'connected') $('sw-hr-text').textContent = engine?.desktop ? 'Live here; the desktop app sends its own heart rate, so this one is not sent.' : `Sending to CertiFried${st.battery != null ? `; watch battery ${st.battery}%` : ''}.`;
    show($('sw-hr-reconnect'), st.state !== 'off' || !!st.name);
    show($('sw-hr-stop'), st.state !== 'off');
    clearTimeout(heldTimer);
    if (st.bpm != null && age < 60_000) heldTimer = setTimeout(() => heartUi(), 5000);
}
if (heart.supported && !data.dock) {
    $('sw-hr-pick').disabled = false;
    $('sw-hr-text').textContent = 'Start the heart-rate broadcast on the watch, then choose it here.';
} else if (data.dock) {
    $('sw-hr-text').textContent = 'OBS docks cannot use Bluetooth. Open Studio Web in a Chrome or Edge tab for heart rate; the dock and the tab can both be open (the newer one does the OBS jobs).';
}
$('sw-hr-pick').addEventListener('click', async () => {
    try { const name = await heart.pick(); store.set(KEY_HEART, { name }); } catch (e) {
        if (e?.name !== 'NotFoundError') $('sw-hr-text').textContent = e?.message || 'No watch was chosen.';
    }
});
$('sw-hr-reconnect').addEventListener('click', async () => {
    const r = heart.reconnect();
    if (!r.ok) { const saved = store.get(KEY_HEART); const n = saved?.name ? await heart.restore(saved.name).catch(() => null) : null; if (!n) $('sw-hr-text').textContent = 'Choose the watch again (the browser forgets it after a reload).'; }
});
$('sw-hr-stop').addEventListener('click', () => heart.stop());

// ── start ──
(function boot() {
    const saved = store.get(KEY_OBS);
    if (saved) {
        $('sw-obs-host').value = saved.host || '127.0.0.1';
        $('sw-obs-port').value = saved.port || 4455;
        $('sw-obs-remember').checked = saved.remember !== false;
        if (saved.password) $('sw-obs-pass').value = saved.password;
        connectObs();
    }
    obsUi();
    startEngine();
    cfUi();
    const hs = store.get(KEY_HEART);
    if (hs?.name && heart.supported && !data.dock) heart.restore(hs.name).catch(() => null);
    window.addEventListener('pagehide', () => { sender.close(); });
}());
