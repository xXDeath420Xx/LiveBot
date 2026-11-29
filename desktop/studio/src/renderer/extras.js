'use strict';
/*
 * Studio 0.2.15: the Triggers and Apps tabs, and the raw OBS request switch in Settings. Draws from the state app.js
 * receives (the 'studio:state' event) and talks to the main process only through window.studio. Text from the main process
 * is always set with textContent.
 */
(function () {
    const api = window.studio;
    const $ = (id) => document.getElementById(id);
    let S = null;
    let X = null;
    let editingId = null;
    let lastMidi = null;
    let lastPad = null;
    let values = {};

    function el(tag, attrs, ...children) {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === 'class') n.className = v;
            else if (k === 'text') n.textContent = v;
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v === true ? '' : v);
        }
        for (const c of children) if (c != null) n.append(c);
        return n;
    }
    function setMsg(id, text, kind) { const m = $(id); m.textContent = text || ''; m.className = `msg${kind ? ` ${kind}` : ''}`; }
    async function call(channel, payload) {
        const r = await api.call(channel, payload);
        if (!r || !r.ok) throw new Error((r && r.error) || 'Something went wrong');
        return r;
    }
    const field = (label, input) => el('label', { class: 'field' }, el('span', { text: label }), input);
    function select(name, pairs, current) {
        const s = el('select', { 'data-name': name }, ...pairs.map(([v, t]) => el('option', { value: v, text: t })));
        if (current != null && pairs.some(([v]) => String(v) === String(current))) s.value = String(current);
        s.addEventListener('change', () => { values[name] = s.value; });
        return s;
    }
    function input(name, attrs) {
        const i = el('input', { 'data-name': name, ...attrs });
        if (values[name] != null) i.value = values[name];
        i.addEventListener('input', () => { values[name] = i.value; });
        return i;
    }
    const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const noteName = (n) => `${NOTE[n % 12]}${Math.floor(n / 12) - 1}`;
    const midiText = (m) => (!m ? '-' : m.kind === 'cc' ? `CC ${m.number} = ${m.value}, channel ${m.channel}`
        : m.kind === 'note_on' || m.kind === 'note_off' ? `${noteName(m.number)} (${m.number}) ${m.kind === 'note_on' ? 'pressed' : 'released'}, channel ${m.channel}`
            : `${m.kind} ${m.number}, channel ${m.channel}`) + (m && m.device ? ` (${m.device})` : '');

    // ── the trigger list ──
    function actionText(a) {
        if (!a) return '';
        if (a.kind === 'automation') return `Run ${a.automationName || `automation ${a.automationId}`}`;
        const p = a.params || {};
        const what = { 'sound.play': `Play ${p.sound || 'a sound'}`, 'sound.stop': 'Stop all sounds', 'obs.scene': `Switch to ${p.scene || 'a scene'}`, 'obs.source': `${p.visible || 'toggle'} ${p.source || 'a source'}`,
            'obs.mute': `${p.state || 'toggle'} ${p.input || 'audio'}`, 'obs.record': 'Recording', 'obs.replay': 'Save replay', 'obs.screenshot': 'Screenshot' }[a.type];
        return what || a.type;
    }
    function saveTriggers(list) { return call('triggers:save', { triggers: list }); }
    function renderList() {
        const list = X.triggers || [];
        $('tr-table').tBodies[0].replaceChildren(...list.map((t) => el('tr', null,
            el('td', { text: t.label ? `${t.label}: ${t.text}` : t.text }),
            el('td', { text: actionText(t.action) }),
            el('td', null, el('input', { type: 'checkbox', 'aria-label': 'On', checked: t.enabled !== false, onchange: (e) => saveTriggers(list.map((x) => (x.id === t.id ? { ...x, enabled: e.target.checked } : x))).catch((err) => setMsg('tr-msg', err.message, 'bad')) })),
            el('td', { class: 'right' },
                el('button', { class: 'btn small', type: 'button', text: 'Test', onclick: () => call('triggers:run', { id: t.id }).catch((err) => setMsg('tr-msg', err.message, 'bad')) }), ' ',
                el('button', { class: 'btn small', type: 'button', text: 'Edit', onclick: () => editTrigger(t) }), ' ',
                el('button', { class: 'btn small danger', type: 'button', text: 'Remove', onclick: () => saveTriggers(list.filter((x) => x.id !== t.id)).catch((err) => setMsg('tr-msg', err.message, 'bad')) })))));
        $('tr-table').hidden = !list.length;
        $('tr-empty').hidden = !!list.length;
    }

    // ── the form: what starts it ──
    function renderMatch() {
        const src = $('tr-source').value;
        const box = $('tr-match');
        const f = [];
        let hint = '';
        if (src === 'midi') {
            const ins = (X.midi.open || []).concat((X.midi.inputs || []).filter((n) => !(X.midi.open || []).includes(n)));
            f.push(field('Device', select('device', [['', 'Any'], ...ins.map((n) => [n, n])], values.device)));
            f.push(field('Message', select('kind', [['note_on', 'Note pressed'], ['note_off', 'Note released'], ['cc', 'Control change (knob, fader)'], ['program', 'Program change']], values.kind)));
            f.push(field('Channel', select('channel', [['0', 'Any'], ...Array.from({ length: 16 }, (_, i) => [String(i + 1), String(i + 1)])], values.channel)));
            f.push(field('Note or control number (empty: any)', input('number', { type: 'number', min: '0', max: '127' })));
            if ((values.kind || 'note_on') === 'cc') f.push(field('Runs when the value reaches', input('min', { type: 'number', min: '1', max: '127', placeholder: '64' })));
            f.push(el('div', { class: 'field' }, el('span', { id: 'tr-last', text: lastMidi ? `Last: ${midiText(lastMidi)}` : 'Press something on the device to see it here' }),
                el('div', { class: 'actions tight' }, el('button', { class: 'btn small', type: 'button', id: 'tr-use', text: 'Use the last message', disabled: !lastMidi || null, onclick: () => {
                    if (!lastMidi) return;
                    values = { ...values, device: lastMidi.device, kind: ['note_on', 'note_off', 'cc', 'program'].includes(lastMidi.kind) ? lastMidi.kind : 'note_on', channel: String(lastMidi.channel), number: String(lastMidi.number) };
                    renderMatch();
                } }))));
            if (!X.midi.enabled) hint = 'Turn on MIDI below first.';
        } else if (src === 'gamepad') {
            f.push(field('Controller', select('pad', [['', 'Any'], ...(X.gamepad.pads || []).map((p) => [p.id, p.name])], values.pad)));
            f.push(field('Button', input('control', { maxlength: '20', spellcheck: 'false', placeholder: 'A' })));
            f.push(field('When it is', select('on', [['press', 'Pressed'], ['release', 'Released']], values.on)));
            f.push(el('div', { class: 'field' }, el('span', { id: 'tr-last', text: lastPad ? `Last: ${lastPad.control} on ${lastPad.name || lastPad.pad}` : 'Press a button to see its name here' }),
                el('div', { class: 'actions tight' }, el('button', { class: 'btn small', type: 'button', id: 'tr-use', text: 'Use the last press', disabled: !lastPad || null, onclick: () => { if (!lastPad) return; values = { ...values, pad: lastPad.pad, control: lastPad.control }; renderMatch(); } }))));
            if (!X.gamepad.enabled) hint = 'Turn on game controllers below first.';
        } else if (src === 'mouse') {
            f.push(field('Button', select('button', [['middle', 'Middle (wheel)'], ['back', 'Side: back'], ['forward', 'Side: forward'], ['left', 'Left'], ['right', 'Right']], values.button)));
            const mods = (values.mods || '').split(',').filter(Boolean);
            f.push(el('div', { class: 'field' }, el('span', { text: 'Held down' }), el('div', { class: 'check-grid' }, ...['ctrl', 'alt', 'shift', 'win'].map((m) => el('label', { class: 'check' },
                el('input', { type: 'checkbox', checked: mods.includes(m) || null, onchange: (e) => { const set = new Set((values.mods || '').split(',').filter(Boolean)); if (e.target.checked) set.add(m); else set.delete(m); values.mods = [...set].join(','); } }),
                ` ${m[0].toUpperCase()}${m.slice(1)}`)))));
            if (!X.mouse.enabled) hint = 'Turn on mouse buttons below first.';
        } else if (src === 'file') {
            const folders = X.folders || [];
            f.push(field('Folder', select('folder', folders.length ? folders.map((x) => [x.name, x.name]) : [['', 'Add a folder below first']], values.folder)));
            f.push(field('File (* and ? match any)', input('file', { maxlength: '200', spellcheck: 'false', placeholder: 'chat.log' })));
            f.push(field('When', select('event', [['changed', 'It changes'], ['line', 'It gets a new line']], values.event)));
            f.push(field('Only lines containing (optional)', input('contains', { maxlength: '100' })));
            hint = 'A new line runs the trigger once per line, up to 20 lines at a time. Lines already in the file never do.';
        } else if (src === 'process') {
            f.push(field('Program file', input('name', { maxlength: '104', spellcheck: 'false', placeholder: 'eldenring.exe' })));
            f.push(field('When it', select('event', [['started', 'Starts'], ['stopped', 'Stops']], values.event)));
            hint = 'Studio checks which programs are running every 5 seconds while you have a trigger like this. It never starts or closes them.';
        } else if (src === 'audio') {
            const inputs = ((S.obs.snapshot && S.obs.snapshot.inputs) || []).map((i) => i.name);
            f.push(field('OBS audio source', select('input', inputs.length ? inputs.map((n) => [n, n]) : [['', 'Connect OBS to list sources']], values.input)));
            f.push(field('When it gets', select('direction', [['above', 'Louder than'], ['below', 'Quieter than']], values.direction)));
            f.push(field('Level (dB, -60 to 0)', input('db', { type: 'number', min: '-60', max: '0', step: '1', placeholder: '-20' })));
            f.push(field('For at least (ms)', input('holdMs', { type: 'number', min: '0', max: '10000', step: '50', placeholder: '200' })));
            const lv = (X.audio && X.audio.levels) || [];
            f.push(el('div', { class: 'field' }, el('span', { text: lv.length ? `Now: ${lv.map((l) => `${l.input} ${l.db} dB`).join(', ')}` : 'Levels show here once a trigger like this is saved' })));
            hint = 'Talking into a microphone usually peaks around -20 to -10 dB; a shout or a loud game near -6 to 0. It runs once each time the level crosses the line and stays there; the wait below applies on top.';
        }
        box.replaceChildren(...f);
        $('tr-hint').textContent = hint;
        const kindSel = box.querySelector('[data-name="kind"]');
        if (kindSel) kindSel.addEventListener('change', renderMatch);
    }

    // ── the form: what it does ──
    function renderDoes() {
        const kind = $('tr-kind').value;
        const snap = S.obs.snapshot;
        const f = [];
        const names = (list, empty) => (list.length ? list.map((n) => [n, n]) : [['', empty]]);
        if (kind === 'automation') {
            const list = S.automations || [];
            f.push(field('Automation', select('automationId', list.length ? list.map((a) => [String(a.id), a.enabled ? a.name : `${a.name} (off)`]) : [['', 'Needs a connection to CertiFried']], values.automationId)));
        } else if (kind === 'sound.play') {
            f.push(field('Sound', select('sound', names(S.sound.library.map((x) => x.name), 'No sounds in the library'), values.sound)));
            f.push(field('Volume (0-100)', input('volume', { type: 'number', min: '0', max: '100', placeholder: '100' })));
        } else if (kind === 'obs.scene') {
            f.push(field('Scene', select('scene', names(snap.scenes || [], 'Connect OBS to list scenes'), values.scene)));
        } else if (kind === 'obs.source') {
            const scenes = snap.scenes || [];
            const sc = el('select', { 'data-name': 'scene' }, ...names(scenes, 'Connect OBS to list scenes').map(([v, t]) => el('option', { value: v, text: t })));
            if (values.scene) sc.value = values.scene;
            sc.addEventListener('change', () => { values.scene = sc.value; renderDoes(); });
            f.push(field('Scene', sc));
            f.push(field('Source', select('source', names((snap.sources || {})[values.scene || scenes[0]] || [], 'No sources'), values.source)));
            f.push(field('Make it', select('visible', [['toggle', 'Toggle'], ['show', 'Show'], ['hide', 'Hide']], values.visible)));
        } else if (kind === 'obs.mute') {
            f.push(field('Audio source', select('input', names((snap.inputs || []).map((i) => i.name), 'Connect OBS to list sources'), values.input)));
            f.push(field('Action', select('state', [['toggle', 'Toggle'], ['mute', 'Mute'], ['unmute', 'Unmute']], values.state)));
        } else if (kind === 'obs.record') {
            f.push(field('Action', select('state', [['toggle', 'Start or stop'], ['toggle_pause', 'Pause or resume']], values.state)));
        }
        $('tr-fields').replaceChildren(...f);
    }

    function read(box) {
        const out = {};
        for (const n of box.querySelectorAll('[data-name]')) out[n.dataset.name] = n.value;
        return out;
    }
    function editTrigger(t) {
        editingId = t.id;
        $('tr-form-title').textContent = 'Change trigger';
        $('tr-cancel').hidden = false;
        $('tr-source').value = t.source;
        $('tr-label').value = t.label || '';
        $('tr-cooldown').value = String(t.cooldownSec ?? 1);
        $('tr-send').checked = !!t.sendValues;
        const m = { ...t.match };
        if (t.source === 'midi') { m.number = m.number < 0 ? '' : m.number; m.channel = String(m.channel || 0); }
        if (t.source === 'mouse') m.mods = (m.mods || []).join(',');
        values = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v == null ? '' : String(v)]));
        $('tr-kind').value = t.action.kind === 'automation' ? 'automation' : t.action.type;
        Object.assign(values, t.action.kind === 'automation' ? { automationId: String(t.action.automationId) } : Object.fromEntries(Object.entries(t.action.params || {}).map(([k, v]) => [k, String(v)])));
        renderMatch(); renderDoes();
        $('tr-form').scrollIntoView({ behavior: 'smooth' });
    }
    function resetForm() {
        editingId = null; values = {};
        $('tr-form-title').textContent = 'Add a trigger';
        $('tr-cancel').hidden = true;
        $('tr-label').value = ''; $('tr-cooldown').value = '1'; $('tr-send').checked = false;
        renderMatch(); renderDoes();
    }
    $('tr-source').addEventListener('change', () => { values = {}; renderMatch(); });
    $('tr-kind').addEventListener('change', () => { renderDoes(); });
    $('tr-cancel').addEventListener('click', () => { resetForm(); setMsg('tr-msg', ''); });
    $('tr-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const source = $('tr-source').value;
        const m = read($('tr-match'));
        const match = { ...m };
        if (source === 'midi') { match.channel = Number(m.channel || 0); match.number = m.number === '' || m.number == null ? -1 : Number(m.number); if (m.min !== undefined && m.min !== '') match.min = Number(m.min); }
        if (source === 'mouse') match.mods = (values.mods || '').split(',').filter(Boolean);
        const kind = $('tr-kind').value;
        const f = read($('tr-fields'));
        let action;
        if (kind === 'automation') {
            const a = (S.automations || []).find((x) => String(x.id) === f.automationId);
            if (!a) { setMsg('tr-msg', 'Pick an automation.', 'bad'); return; }
            action = { kind: 'automation', automationId: a.id, automationName: a.name };
        } else {
            const params = {};
            for (const [k, v] of Object.entries(f)) if (v !== '') params[k] = k === 'volume' ? Number(v) : v;
            action = { kind: 'action', type: kind, params };
        }
        const t = { id: editingId || undefined, label: $('tr-label').value, source, match, action, cooldownSec: Number($('tr-cooldown').value || 1), enabled: true,
            sendValues: kind === 'automation' && $('tr-send').checked };
        const list = X.triggers || [];
        const next = editingId ? list.map((x) => (x.id === editingId ? { ...t, enabled: x.enabled } : x)) : [...list, t];
        try { await saveTriggers(next); setMsg('tr-msg', 'Saved.', 'ok'); resetForm(); } catch (err) { setMsg('tr-msg', err.message, 'bad'); }
    });

    // ── MIDI, controllers, mouse ──
    function renderInputs() {
        const M = X.midi;
        if (document.activeElement !== $('midi-enabled')) $('midi-enabled').checked = !!M.enabled;
        const helperBad = X.helper && X.helper.error === 'helper_missing';
        $('midi-pill').textContent = !M.enabled ? 'Off' : helperBad ? 'Missing' : (M.open || []).length ? `${M.open.length} open` : 'On';
        $('midi-pill').className = `pill ${M.enabled ? ((M.missing || []).length || helperBad ? 'warn' : 'ok') : ''}`;
        const ins = M.devices ? M.devices.inputs.map((d) => d.name) : [];
        const chosen = new Set(M.inputs || []);
        const all = [...new Set([...ins, ...chosen])];
        $('midi-inputs').replaceChildren(...(M.enabled ? all.map((n) => el('label', { class: 'check' },
            el('input', { type: 'checkbox', checked: chosen.has(n) || null, onchange: (e) => {
                const set = new Set(M.inputs || []); if (e.target.checked) set.add(n); else set.delete(n);
                call('midi:settings', { inputs: [...set] }).catch((err) => setMsg('midi-msg', err.message, 'bad'));
            } }), ` ${n}${ins.includes(n) ? '' : ' (not plugged in)'}`)) : []));
        $('midi-outputs').textContent = M.devices && M.devices.outputs.length ? M.devices.outputs.map((d) => d.name).join(', ') : M.enabled ? 'None' : '-';
        $('midi-last').textContent = midiText(lastMidi || (M.recent || []).slice(-1)[0]);
        if (M.enabled && !all.length) setMsg('midi-msg', 'No MIDI inputs found. Plug the device in, then choose Look again.');
        const G = X.gamepad;
        if (document.activeElement !== $('pad-enabled')) $('pad-enabled').checked = !!G.enabled;
        $('pad-pill').textContent = G.enabled ? ((G.pads || []).length ? `${G.pads.length} found` : 'On') : 'Off';
        $('pad-pill').className = `pill ${G.enabled ? 'ok' : ''}`;
        $('pad-list').textContent = G.enabled ? ((G.pads || []).map((p) => p.name).join(', ') || 'None') : '-';
        const lp = lastPad || (G.recent || []).slice(-1)[0];
        $('pad-last').textContent = lp ? `${lp.control} on ${lp.name || lp.pad}` : '-';
        const Mo = X.mouse;
        if (document.activeElement !== $('mouse-enabled')) $('mouse-enabled').checked = !!Mo.enabled;
        $('mouse-pill').textContent = Mo.listening ? 'Listening' : Mo.enabled ? 'No mouse triggers' : 'Off';
        $('mouse-pill').className = `pill ${Mo.listening ? 'ok' : ''}`;
        if (Mo.error) setMsg('mouse-msg', Mo.error, 'bad');
    }
    $('midi-enabled').addEventListener('change', async (e) => {
        try { await call('midi:settings', { enabled: e.target.checked }); setMsg('midi-msg', e.target.checked ? 'MIDI is on. Tick the inputs to listen to.' : 'MIDI is off.', 'ok'); } catch (err) { e.target.checked = !e.target.checked; setMsg('midi-msg', err.message, 'bad'); }
    });
    $('midi-refresh').addEventListener('click', async () => { try { await call('midi:list'); setMsg('midi-msg', ''); } catch (err) { setMsg('midi-msg', err.message, 'bad'); } });
    $('pad-enabled').addEventListener('change', async (e) => {
        try { await call('gamepad:settings', { enabled: e.target.checked }); setMsg('pad-msg', e.target.checked ? 'Press a button to check it is seen.' : 'Game controllers are off.', 'ok'); } catch (err) { e.target.checked = !e.target.checked; setMsg('pad-msg', err.message, 'bad'); }
    });
    $('mouse-enabled').addEventListener('change', async (e) => {
        try { await call('mouse:settings', { enabled: e.target.checked }); setMsg('mouse-msg', ''); } catch (err) { e.target.checked = !e.target.checked; setMsg('mouse-msg', err.message, 'bad'); }
    });

    // ── folders ──
    function renderFolders() {
        const list = X.folders || [];
        $('folders-table').tBodies[0].replaceChildren(...list.map((f) => el('tr', null, el('td', { text: f.name }), el('td', { text: f.path }),
            el('td', null, el('button', { class: 'btn small ghost', type: 'button', text: 'Remove', 'aria-label': `Remove ${f.name}`, onclick: async () => {
                try { await call('files:remove', { id: f.id }); setMsg('folders-msg', `${f.name} removed.`, 'ok'); } catch (err) { setMsg('folders-msg', err.message, 'bad'); }
            } })))));
        $('folders-table').hidden = !list.length;
        $('folders-empty').hidden = !!list.length;
    }
    $('folders-pick').addEventListener('click', async () => { try { const r = await call('files:pick'); if (r.path) $('folders-path').value = r.path; } catch (err) { setMsg('folders-msg', err.message, 'bad'); } });
    $('folders-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const r = await call('files:save', { folder: { name: $('folders-name').value, path: $('folders-path').value } });
            setMsg('folders-msg', `${r.folder.name} added.`, 'ok');
            $('folders-name').value = ''; $('folders-path').value = '';
        } catch (err) { setMsg('folders-msg', err.message, 'bad'); }
    });

    // ── apps ──
    const APP_HELP = {
        vts: 'In VTube Studio open Settings and turn on Start API. The first time you choose Connect, VTube Studio asks you to allow CertiFried Studio.',
        voicemod: 'The Voicemod Control API needs an API key, which Voicemod gives to developers (control-api.voicemod.net). Paste your own key here. Voicemod must be running.',
        wavelink: 'Wave Link 3. Studio finds it by itself while it is running; there is nothing to set up in Wave Link.',
        lumia: 'In Lumia Stream open Settings, Advanced, Developers API. Turn it on and copy the token.',
        tits: 'In T.I.T.S. turn on the API in its settings. The port is 42069 unless you changed it.',
        obsbot: 'In OBSBOT Center open Settings, turn on OSC, choose UDP and type the same port here. Camera 0 is the first camera in OBSBOT Center.',
    };
    const STATE = { off: 'Off', connected: 'Connected', not_running: 'Not running', needs_approval: 'Needs approval', needs_key: 'Needs a key', error: 'Problem' };
    const LISTS = { vts: [['hotkeys', 'Hotkeys'], ['models', 'Models'], ['expressions', 'Expressions']], voicemod: [['voices', 'Voices'], ['sounds', 'Sounds']],
        wavelink: [['channels', 'Channels'], ['mixes', 'Mixes']], lumia: [['commands', 'Commands']], tits: [['items', 'Items'], ['triggers', 'Triggers']] };
    const appMsg = {};
    let appsBuilt = false;
    function buildApps() {
        const box = $('apps-list');
        const cards = [];
        for (const [k, a] of Object.entries(X.apps)) {
            const id = (s) => `app-${k}-${s}`;
            const parts = [
                el('div', { class: 'card-head' }, el('h2', { text: a.label }), el('span', { class: 'pill', id: id('pill') })),
                el('p', { class: 'muted', text: APP_HELP[k] }),
                el('label', { class: 'check' }, el('input', { type: 'checkbox', id: id('on'), onchange: async (e) => {
                    try { await call('apps:settings', { app: k, enabled: e.target.checked }); setMsg(id('msg'), ''); } catch (err) { e.target.checked = !e.target.checked; setMsg(id('msg'), err.message, 'bad'); }
                } }), ` Control ${a.label} from CertiFried`),
            ];
            const grid = [];
            if (a.port) grid.push(field('Port', el('input', { id: id('port'), type: 'number', min: '1024', max: '65535' })));
            if (k === 'obsbot') grid.push(field('Camera', el('select', { id: id('device') }, ...[0, 1, 2, 3].map((n) => el('option', { value: String(n), text: String(n) })))));
            if (k === 'voicemod' || k === 'lumia') grid.push(field(k === 'voicemod' ? 'API key' : 'Token', el('input', { id: id('key'), type: 'password', autocomplete: 'off', maxlength: '500', spellcheck: 'false' })));
            if (grid.length) parts.push(el('div', { class: 'form-grid' }, ...grid));
            parts.push(el('dl', { class: 'kv wide', id: id('lists') }));
            parts.push(el('p', { class: 'msg', id: id('msg'), role: 'status' }));
            const buttons = [];
            if (grid.length) buttons.push(el('button', { class: 'btn', type: 'button', text: 'Save', onclick: async () => {
                try {
                    const p = $(id('port')); const d = $(id('device')); const key = $(id('key'));
                    await call('apps:settings', { app: k, ...(p ? { port: p.value } : {}), ...(d ? { device: Number(d.value) } : {}) });
                    if (key && key.value) { await call('apps:secret', { app: k, value: key.value }); key.value = ''; }
                    setMsg(id('msg'), 'Saved.', 'ok');
                } catch (err) { setMsg(id('msg'), err.message, 'bad'); }
            } }));
            buttons.push(el('button', { class: 'btn primary', type: 'button', text: k === 'vts' ? 'Connect' : 'Check', onclick: async () => {
                setMsg(id('msg'), k === 'vts' ? 'Waiting for VTube Studio. Allow CertiFried Studio in the pop-up there.' : 'Checking...');
                try {
                    const r = await call('apps:check', { app: k });
                    setMsg(id('msg'), k === 'obsbot' ? (r.lists && r.lists.replied ? 'OBSBOT Center answered.' : 'OBSBOT Center did not answer. Check OSC is on, set to UDP, and the port matches.') : 'Connected.', k === 'obsbot' && !(r.lists && r.lists.replied) ? 'bad' : 'ok');
                } catch (err) { setMsg(id('msg'), err.message, 'bad'); }
            } }));
            if (k === 'vts') buttons.push(el('button', { class: 'btn ghost', type: 'button', id: id('forget'), text: 'Forget the approval', onclick: async () => {
                try { await call('apps:forget', { app: k }); setMsg(id('msg'), 'Forgotten. Choose Connect to ask VTube Studio again.', 'ok'); } catch (err) { setMsg(id('msg'), err.message, 'bad'); }
            } }));
            if (k === 'voicemod' || k === 'lumia') buttons.push(el('button', { class: 'btn ghost', type: 'button', id: id('clear'), text: 'Remove the saved key', onclick: async () => {
                try { await call('apps:secret', { app: k, value: '' }); setMsg(id('msg'), 'Removed.', 'ok'); } catch (err) { setMsg(id('msg'), err.message, 'bad'); }
            } }));
            parts.push(el('div', { class: 'actions' }, ...buttons));
            cards.push(el('div', { class: 'card', id: id('card') }, ...parts));
            appMsg[k] = id('msg');
        }
        box.replaceChildren(...cards);
        appsBuilt = true;
    }
    function renderApps() {
        if (!appsBuilt) buildApps();
        for (const [k, a] of Object.entries(X.apps)) {
            const id = (s) => `app-${k}-${s}`;
            const on = $(id('on'));
            if (document.activeElement !== on) on.checked = !!a.enabled;
            $(id('pill')).textContent = STATE[a.state] || a.state;
            $(id('pill')).className = `pill ${a.state === 'connected' ? 'ok' : a.enabled && a.state !== 'off' ? 'warn' : ''}`;
            const port = $(id('port'));
            if (port && document.activeElement !== port) port.value = String(a.port || '');
            const dev = $(id('device'));
            if (dev && document.activeElement !== dev) dev.value = String(a.device || 0);
            const key = $(id('key'));
            if (key) key.placeholder = a.hasKey ? 'Saved (type a new one to replace it)' : 'Not saved';
            const clear = $(id('clear'));
            if (clear) clear.hidden = !a.hasKey;
            const forget = $(id('forget'));
            if (forget) forget.hidden = !a.hasToken;
            const dl = $(id('lists'));
            const rows = [];
            if (a.lists && LISTS[k]) for (const [field, label] of LISTS[k]) rows.push(el('dt', { text: label }), el('dd', { text: (a.lists[field] || []).join(', ') || 'None' }));
            if (a.enabled && a.detail && a.state !== 'connected') rows.push(el('dt', { text: 'Note' }), el('dd', { text: a.detail }));
            dl.replaceChildren(...rows);
            dl.hidden = !rows.length;
        }
    }

    // ── raw OBS requests ──
    $('obs-raw').addEventListener('change', async (e) => {
        try { await call('obs:raw', { allow: e.target.checked }); setMsg('obs-raw-msg', e.target.checked ? 'Raw requests from automations are allowed.' : 'Raw requests are off.', 'ok'); } catch (err) { e.target.checked = !e.target.checked; setMsg('obs-raw-msg', err.message, 'bad'); }
    });

    let formReady = false;
    window.addEventListener('studio:state', (e) => {
        S = e.detail;
        X = S && S.extras;
        if (!X) return;
        renderList();
        renderInputs();
        renderFolders();
        renderApps();
        if (document.activeElement !== $('obs-raw')) $('obs-raw').checked = !!X.allowRaw;
        const busy = document.activeElement && ($('tr-match').contains(document.activeElement) || $('tr-fields').contains(document.activeElement));
        if (!formReady || !busy) { renderMatch(); renderDoes(); formReady = true; }
    });
    api.on('input-seen', (ev) => {
        if (ev.source === 'midi') { lastMidi = ev; $('midi-last').textContent = midiText(ev); }
        if (ev.source === 'gamepad') { lastPad = ev; $('pad-last').textContent = `${ev.control} on ${ev.name || ev.pad}`; }
        if ($('tr-source').value === ev.source && $('tr-last')) {
            $('tr-last').textContent = ev.source === 'midi' ? `Last: ${midiText(ev)}` : `Last: ${ev.control} on ${ev.name || ev.pad}`;
            $('tr-use').disabled = false;
        }
    });
})();
