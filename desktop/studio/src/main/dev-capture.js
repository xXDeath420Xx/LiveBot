'use strict';
/*
 * Development only (not packaged): CF_STUDIO_CAPTURE_DIR=<folder> takes a PNG of every tab in every theme after the
 * window has loaded, then quits. Used to check the layout and to make the guide's screenshots with demo data
 * (point the app at test/mock-obs.js and seed the activity with CF_STUDIO_DEMO=1).
 */
const fs = require('node:fs');
const path = require('node:path');

async function captureAll(win, dir, { themes = (process.env.CF_STUDIO_CAPTURE_THEMES || 'dark,light,sand').split(','), tabs = (process.env.CF_STUDIO_CAPTURE_TABS || 'status,activity,sounds,hotkeys,lights,audio,settings').split(','), wait = 700 } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const files = [];
    // CF_STUDIO_CAPTURE_CLICK=tab:id,id,...  (0.2.17) open a tab and click elements in order before the screenshots, then wait
    // CF_STUDIO_CAPTURE_CLICK_WAIT ms (for example the heart-rate scan: heart:heart-all,heart-scan).
    if (process.env.CF_STUDIO_CAPTURE_CLICK) {
        const [tab, ids] = process.env.CF_STUDIO_CAPTURE_CLICK.split(':');
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab=${JSON.stringify(tab)}]').click();${(ids || '').split(',').filter(Boolean).map((id) => `document.getElementById(${JSON.stringify(id)})?.click();`).join('')}`);
        await sleep(Number(process.env.CF_STUDIO_CAPTURE_CLICK_WAIT || 10000));
    }
    for (const theme of themes) {
        for (const tab of tabs) {
            await win.webContents.executeJavaScript(`window.studio.call('app:settings',{theme:${JSON.stringify(theme)}});document.documentElement.dataset.theme=${JSON.stringify(theme)};document.querySelector('[data-tab=${JSON.stringify(tab)}]').click();document.querySelector('.content').scrollTop=${Number(process.env.CF_STUDIO_CAPTURE_SCROLL || 0)};${process.env.CF_STUDIO_CAPTURE_SCROLL_TO ? `document.getElementById(${JSON.stringify(process.env.CF_STUDIO_CAPTURE_SCROLL_TO)})?.scrollIntoView({block:'center'});` : ''}`);
            await sleep(wait);
            const img = await win.webContents.capturePage();
            const f = path.join(dir, `${theme}-${tab}.png`);
            fs.writeFileSync(f, img.toPNG());
            files.push(f);
        }
    }
    return files;
}

function demoActivity(add) {
    const now = Date.now();
    const items = [
        { kind: 'info', title: 'Connected to CertiFried', ok: true },
        { kind: 'info', title: 'OBS connected (OBS 31.0.0, WebSocket 5.5.0)', ok: true },
        { kind: 'action', title: 'Play sound', detail: 'Airhorn.mp3', ok: true },
        { kind: 'event', title: 'Scene changed', detail: 'Starting Soon', ok: true },
        { kind: 'action', title: 'Switch scene', detail: 'Main', ok: true },
        { kind: 'hotkey', title: 'Hotkey Ctrl+Shift+F1: run BRB', detail: 'run ok', ok: true },
        { kind: 'action', title: 'Show or hide source', detail: 'Webcam · hide', ok: false, error: 'source_not_found: No scene item was found.' },
        { kind: 'action', title: 'Set text', detail: 'Now Playing', ok: true },
    ];
    items.forEach((it, i) => add({ ...it, t: now - (items.length - i) * 47000 }));
}

module.exports = { captureAll, demoActivity };
