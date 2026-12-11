'use strict';
/*
 * Studio 0.2.23 (Wave F): the Tools tab and its steps. Everything is off until the streamer turns it on.
 *
 *   createTools({ config, obs, logger, request, onChange, showPrompt, captionsRecogniser, captionsVad, onMicrophone, loupedeckFile, bridgeInfo,
 *                 spawnImpl, fsImpl, net, fetchImpl })
 *     handlers()       router `extra`:
 *                        obs.tween      move, scale, rotate, crop, fade or animate a filter setting (obs-motion.js)     'obsmotion'
 *                        studio.prompt  a question in a window on this PC; the answer back into the automation (prompts.js) 'prompt'
 *                        app.window / app.volume   focus, minimise, restore, close; per-app volume and mute (winapps.js) 'appcontrol'
 *                        printer.print / serial.send   receipt printers and serial devices (printers.js)              'printer'
 *                        obs.ocr        read the text in an OBS source with Windows' own OCR (ocr.js)                    'ocr'
 *     privacy guard    0.2.30 (privacy-guard.js): not a step. While streaming or recording it hides a watched source that shows
 *                      one of the streamer's private words, and shows it again after 3 clean checks. The words stay in the
 *                      local settings: view() has only their count; the tab asks for them with tools:privacyWords.
 *                      onObsEvent(type, data) / onObsStatus(status) from main.js.
 *     capabilities()   the names above (the server sends these steps only to a Studio that says so)
 *     feed(buf)        microphone audio for captions (main.js passes the Voice tab's microphone)
 *     wantsMicrophone() true while captions are on
 *     view()           what the window shows; ipc(handle) the window's calls (tools:*); start() / close()
 *   request(method, params)  main.js passes engine.request. Only 'desktop.chat' (new chat lines of the streamer's own channels,
 *                            while translation is on) goes to CertiFried; captions, translations, pictures and answers to questions
 *                            go nowhere but the automation that asked.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createMotion } = require('./obs-motion');
const { createPrompts } = require('./prompts');
const { createAppControl } = require('./winapps');
const { validateDevice, createPrinters } = require('./printers');
const { createOcr, createOcrWorker } = require('./ocr');
const { createPrivacyGuard, cleanPrivacy } = require('./privacy-guard');
const { createCaptions } = require('./captions');
const { validateTranslate, createTranslator, createChatFeed } = require('./translate');
const { createLocalOverlay } = require('./local-overlay');

const MAX_DEVICES = 10;
const COLOR = /^#[0-9a-f]{6}$/i;

function createTools({ config, obs, logger = null, request = async () => ({}), onChange = () => {}, showPrompt = async () => null, captionsRecogniser = null, captionsVad = null,
    spawnImpl, fsImpl, net, fetchImpl, loupedeckFile = null, bridgeInfo = () => null, onMicrophone = () => {}, onActivity = () => {}, privacyOcr = null } = {}) {
    const t = () => config.get().tools || {};
    const motion = createMotion({ obs });
    const prompts = createPrompts({ enabled: () => !!t().prompts, show: (p) => showPrompt(p) });
    const apps = createAppControl({ enabled: () => !!t().apps, logger, ...(spawnImpl ? { spawnImpl } : {}) });
    const printers = createPrinters({ getList: () => t().printers?.devices || [], enabled: () => !!t().printers?.enabled, logger, ...(spawnImpl ? { spawnImpl } : {}), ...(fsImpl ? { fsImpl } : {}), ...(net ? { net } : {}) });
    const ocr = createOcr({ obs, enabled: () => !!t().ocr, ...(spawnImpl ? { spawnImpl } : {}) });
    const reader = privacyOcr || createOcrWorker({ logger, ...(spawnImpl ? { spawnImpl } : {}) });
    const privacy = createPrivacyGuard({
        obs, logger, onActivity, onChange: () => onChange(),
        getSettings: () => t().privacy || {},
        saveHidden: (hidden) => config.update({ tools: { privacy: { hidden } } }),
        ocr: reader,
    });
    const pages = createLocalOverlay({ port: Number(t().localPort) || 43392, logger, getStyle: () => ({ ...t().captions }) });
    let pagesError = null;
    const captionLines = [];
    const captions = captionsRecogniser && captionsVad ? createCaptions({
        vad: captionsVad, recogniser: captionsRecogniser, logger, onStatus: () => onChange(),
        onText: (c) => { captionLines.push(c); if (captionLines.length > 8) captionLines.shift(); pages.push('caption', { text: c.text }); onChange(); },
    }) : null;
    const translator = createTranslator({ getSettings: () => t().translate || {}, logger, ...(fetchImpl ? { fetchImpl } : {}) });
    const chat = createChatFeed({ request, translator, logger, onLine: (l) => { pages.push('chat', l); onChange(); } });
    let lastPrompt = null;

    async function applyPages() {
        const want = !!(t().captions?.enabled || t().translate?.enabled);
        if (want && !pages.status().running) {
            try { await pages.start(); pagesError = null; } catch (e) { pagesError = e.message; }
        } else if (!want && pages.status().running) await pages.stop();
    }
    function applyCaptions() {
        if (!captions) return;
        if (t().captions?.enabled) captions.start(); else captions.stop();
        try { onMicrophone(); } catch { /* ignore */ }
    }
    function applyTranslate() { if (t().translate?.enabled && t().translate?.model) chat.start(); else chat.stop(); }
    function applyLoupedeck() {
        if (!loupedeckFile) return;
        const info = bridgeInfo();
        try {
            if (t().loupedeck && info) {
                fs.mkdirSync(path.dirname(loupedeckFile), { recursive: true });
                fs.writeFileSync(loupedeckFile, JSON.stringify({ port: info.port, token: info.token, studio: 'CertiFried Studio' }), { encoding: 'utf8', mode: 0o600 });
            } else if (fs.existsSync(loupedeckFile)) fs.unlinkSync(loupedeckFile);
        } catch (e) { logger?.warn?.('[tools] Loupedeck key file', { error: e.message }); }
    }
    async function applyAll() { await applyPages(); applyCaptions(); applyTranslate(); applyLoupedeck(); privacy.apply(); onChange(); }

    const api = {
        handlers: () => ({
            'obs.tween': (p) => motion.run(p || {}),
            'studio.prompt': async (p) => { const r = await prompts.ask(p || {}); lastPrompt = { at: Date.now(), message: String(p?.message || '').slice(0, 80), answered: r.answered }; onChange(); return r; },
            'app.window': (p) => apps.run('window', p || {}),
            'app.volume': (p) => apps.run('volume', p || {}),
            'printer.print': (p) => printers.print(p || {}),
            'serial.send': (p) => printers.send(p || {}),
            'obs.ocr': (p) => ocr.read(p || {}),
        }),
        capabilities: () => ['obsmotion', 'prompt', 'appcontrol', 'printer', 'ocr'],
        feed(buf) { if (captions && t().captions?.enabled) captions.feed(buf); },
        wantsMicrophone: () => !!(captions && t().captions?.enabled),
        refreshLoupedeck: () => applyLoupedeck(),
        view() {
            const s = t();
            return {
                prompts: !!s.prompts, apps: !!s.apps, ocr: !!s.ocr, loupedeck: !!s.loupedeck, localPort: Number(s.localPort) || 43392,
                printers: { enabled: !!s.printers?.enabled, devices: (s.printers?.devices || []).slice(0, MAX_DEVICES) },
                captions: { ...s.captions, ...(captions ? captions.status() : { state: 'unavailable' }), recent: captionLines.slice(-4).map((c) => c.text) },
                translate: { ...s.translate, running: chat.running, recent: chat.recent().slice(-8) },
                pages: { ...pages.status(), urls: pages.urls(), error: pagesError },
                lastPrompt,
                loupedeckFile: loupedeckFile || null,
                privacy: privacy.status(),
            };
        },
        ipc(handle) {
            handle('tools:settings', async (p = {}) => {
                const patch = {};
                for (const k of ['prompts', 'apps', 'ocr', 'loupedeck']) if (p[k] !== undefined) patch[k] = !!p[k];
                if (p.localPort !== undefined) {
                    const n = Number(p.localPort);
                    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('The port is 1024 to 65535.');
                    patch.localPort = n;
                }
                if (p.printersEnabled !== undefined) patch.printers = { enabled: !!p.printersEnabled };
                if (p.captions) {
                    const c = p.captions;
                    const cur = { ...t().captions };
                    if (c.enabled !== undefined) cur.enabled = !!c.enabled;
                    if (c.size !== undefined) { const n = Number(c.size); if (!(n >= 12 && n <= 96)) throw new Error('The text size is 12 to 96.'); cur.size = Math.round(n); }
                    if (c.color !== undefined) { if (!COLOR.test(String(c.color))) throw new Error('Pick a colour.'); cur.color = String(c.color); }
                    if (c.background !== undefined) { const n = Number(c.background); if (!(n >= 0 && n <= 1)) throw new Error('The background is 0 to 1.'); cur.background = n; }
                    if (c.align !== undefined) cur.align = ['left', 'center', 'right'].includes(c.align) ? c.align : 'center';
                    patch.captions = cur;
                }
                if (p.translate) {
                    const v = validateTranslate({ ...t().translate, ...p.translate });
                    if (!v.ok) throw new Error(v.error);
                    patch.translate = v.value;
                }
                if (p.privacy) {
                    const cur = t().privacy || {};
                    const next = { enabled: cur.enabled, words: cur.words, sources: cur.sources, everySec: cur.everySec };
                    for (const k of ['enabled', 'words', 'sources', 'everySec']) if (p.privacy[k] !== undefined) next[k] = p.privacy[k];
                    const v = cleanPrivacy(next);
                    if (!v.ok) throw new Error(v.error);
                    patch.privacy = v.value;
                }
                config.update({ tools: patch });
                if (patch.localPort && pages.status().running) await pages.stop();
                await applyAll();
                if (patch.captions) pages.push('style', { ...t().captions });
                return {};
            });
            handle('tools:saveDevice', async ({ device } = {}) => {
                const v = validateDevice(device || {});
                if (!v.ok) throw new Error(v.error);
                const list = (t().printers?.devices || []).filter((x) => x.id !== v.value.id);
                if (list.some((x) => x.name.toLowerCase() === v.value.name.toLowerCase())) throw new Error('Another device already has that name.');
                if (list.length >= MAX_DEVICES) throw new Error(`At most ${MAX_DEVICES} devices.`);
                config.update({ tools: { printers: { devices: [...list, v.value] } } });
                onChange();
                return { device: v.value };
            });
            handle('tools:removeDevice', async ({ id } = {}) => {
                config.update({ tools: { printers: { devices: (t().printers?.devices || []).filter((x) => x.id !== String(id || '')) } } });
                onChange();
                return {};
            });
            handle('tools:testDevice', async ({ id } = {}) => {
                const d = (t().printers?.devices || []).find((x) => x.id === String(id || ''));
                if (!d) throw new Error('That device is not saved.');
                const r = d.kind === 'serial' ? await printers.send({ device: d.name, text: 'CertiFried test' }) : await printers.print({ printer: d.name, text: 'CertiFried Studio\nTest print' });
                return { text: `Sent ${r.bytes} bytes to ${r.device}.` };
            });
            // The private words, only for the Tools tab's editor (never in view(), which every state push carries).
            handle('tools:privacyWords', async () => ({ words: [...(t().privacy?.words || [])] }));
            handle('tools:ollama', async () => {
                try { return await translator.check(); } catch (e) { return { ok: false, error: e.message }; }
            });
            handle('tools:promptTest', async () => {
                const was = t().prompts;
                if (!was) throw new Error('Turn on questions first.');
                const r = await prompts.ask({ kind: 'yesno', title: 'CertiFried Studio', message: 'This is what a question from an automation looks like. Answer it to try.', timeoutSec: 30 });
                return { text: r.answered ? `You answered: ${r.value}` : 'No answer (it would use the fallback answer).' };
            });
        },
        onObsEvent: (type, data) => privacy.onObsEvent(type, data),
        onObsStatus: (status) => privacy.onObsStatus(status),
        async start() { await applyAll(); },
        close() { chat.stop(); captions?.stop(); motion.cancelAll(); pages.stop().catch(() => {}); privacy.stop(); },
        _parts: { motion, prompts, apps, printers, ocr, pages, captions, translator, chat, privacy, reader },
    };
    return api;
}

module.exports = { createTools, MAX_DEVICES };
