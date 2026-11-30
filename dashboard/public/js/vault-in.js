/*
 * Sender page for "send to my PC" upload links (dashboard/views/vault-in.ejs).
 * Slices the file, hashes each slice, sends it, pauses while the recipient's computer is unavailable
 * and picks up where it left off, even after the tab was closed (the upload id is kept in localStorage,
 * keyed by link + file name + size + last-modified). The logic lives in vault-in-core.js.
 */
import {
    resumeKey, sendFile, createMeter, fmtBytes, fmtDuration, UploadError, parseRetryAfter, retryDelay
} from './vault-in-core.js';

function main() {
    const $ = (id) => document.getElementById(id);
    let config = null;
    try { config = JSON.parse($('vin-config').textContent); } catch (e) { config = null; }
    if (!config || !config.api) return;

    const copy = config.copy || {};
    const els = {
        drop: $('vin-drop'), input: $('vin-file'), resume: $('vin-resume'), resumeBtn: $('vin-resume-btn'),
        progress: $('vin-progress'), name: $('vin-name'), bytes: $('vin-bytes'), bar: $('vin-bar'), fill: $('vin-fill'),
        speed: $('vin-speed'), eta: $('vin-eta'), state: $('vin-state'), files: $('vin-files'), msg: $('vin-msg')
    };

    // Everything storage-related is optional: without it the page works and simply cannot resume.
    const store = {
        get(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } },
        set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* no resume then */ } },
        remove(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
    };

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function digest(blob) {
        if (!(window.crypto && crypto.subtle && crypto.subtle.digest)) return null;
        const buf = await blob.arrayBuffer();
        const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
        let hex = '';
        for (const b of h) hex += b.toString(16).padStart(2, '0');
        return hex;
    }

    async function getJson(path) {
        for (let attempt = 0; ; attempt++) {
            let res;
            try { res = await fetch(config.api + path, { headers: { Accept: 'application/json' } }); } catch (e) { return { status: 0, body: null }; }
            let body = null;
            try { body = await res.json(); } catch (e) { /* not JSON */ }
            if (res.status === 429 && attempt < 5) {
                await sleep(retryDelay(attempt, parseRetryAfter(res.headers.get('Retry-After'))));
                continue;
            }
            return { status: res.status, body };
        }
    }

    // ---- what the page shows ---------------------------------------------------------------
    function setState(name) {
        els.state.dataset.state = name;
        els.state.textContent = copy[name] || (name === 'error' ? 'Stopped' : '');
    }
    function showError(text) {
        els.msg.textContent = text || '';
    }

    const meter = createMeter();
    let lastState = null;
    let current = 0; // last confirmed offset of the file being sent

    function paint(offset, size) {
        const pct = size ? Math.min(100, (offset / size) * 100) : 0;
        els.fill.style.width = pct.toFixed(1) + '%';
        els.bar.setAttribute('aria-valuenow', String(Math.floor(pct)));
        els.bytes.textContent = fmtBytes(offset) + ' / ' + fmtBytes(size);
        const rate = meter.rate();
        if (lastState === 'uploading' && rate > 0 && offset < size) {
            els.speed.textContent = fmtBytes(rate) + '/s';
            els.eta.textContent = fmtDuration((size - offset) / rate) + ' left';
        } else {
            els.speed.textContent = '';
            els.eta.textContent = '';
        }
    }

    // ---- the queue -------------------------------------------------------------------------
    let jobs = [];
    let running = false;

    function itemRow(job) {
        const li = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = job.file.name + ' (' + fmtBytes(job.file.size) + ')';
        const st = document.createElement('span');
        li.append(name, st);
        els.files.appendChild(li);
        job.statusEl = st;
        setItem(job, 'Waiting');
    }
    function setItem(job, text) { job.statusEl.textContent = text; }

    function renderList() {
        els.files.textContent = '';
        for (const job of jobs) itemRow(job);
    }

    async function inspect(job) {
        const key = resumeKey(config.linkKey, job.file);
        job.key = key;
        const saved = store.get(key);
        if (!saved || !saved.uploadId) return;
        const r = await getJson('/uploads/' + encodeURIComponent(saved.uploadId));
        if (r.status === 401 && r.body && r.body.code === 'locked') { relock(); return; }
        if (r.status === 200 && r.body && r.body.size === job.file.size) {
            job.uploadId = saved.uploadId;
            job.offset = r.body.offset;
            job.done = Boolean(r.body.done) || Boolean(saved.done && r.body.offset >= job.file.size);
            return;
        }
        if (r.status === 404 || r.status === 410) store.remove(key);
        // anything else (offline, busy): keep the id and let the upload sort it out
        if (r.status !== 404 && r.status !== 410) { job.uploadId = saved.uploadId; job.offset = 0; job.unsure = true; }
    }

    function relock() {
        showError('Your unlock has run out. Reloading the page...');
        setTimeout(() => location.reload(), 1200);
    }

    async function pick(list) {
        if (running) { showError('Wait for the current upload to finish first.'); return; }
        showError('');
        els.resume.hidden = true;
        let files = Array.from(list || []);
        if (!files.length) return;
        const notes = [];
        files = files.filter((f) => { if (f.size > 0) return true; notes.push(f.name + ' is empty.'); return false; });
        if (config.maxFiles && files.length > config.maxFiles) {
            notes.push('This link takes ' + (config.maxFiles === 1 ? 'one file' : config.maxFiles + ' files') + '. Only the first ' + (config.maxFiles === 1 ? 'was' : config.maxFiles + ' were') + ' kept.');
            files = files.slice(0, config.maxFiles);
        }
        jobs = files.map((file) => ({ file, key: null, uploadId: null, offset: 0, done: false, unsure: false, statusEl: null }));
        renderList();
        els.progress.hidden = true;
        await Promise.all(jobs.map(inspect));

        // On a link that takes no new files, only a file that was already begun can go on.
        if (config.mode === 'resume') {
            for (const job of jobs) if (!job.uploadId && !job.done) { job.skip = true; setItem(job, 'Not part of an earlier upload'); }
            if (jobs.some((j) => j.skip)) notes.push('This link takes no new files. Pick the file you were already sending.');
        }
        for (const job of jobs) if (job.done) setItem(job, 'Already sent');
        showError(notes.join(' '));

        const todo = jobs.filter((j) => !j.done && !j.skip);
        const resumable = todo.filter((j) => j.uploadId && j.offset > 0 && !j.unsure);
        if (!todo.length) return;
        if (resumable.length) {
            const j = resumable[0];
            els.resumeBtn.textContent = resumable.length === 1
                ? 'Resume ' + j.file.name + ' (' + Math.floor((j.offset / j.file.size) * 100) + ' %)'
                : 'Resume ' + resumable.length + ' files';
            els.resume.hidden = false;
            els.resumeBtn.focus();
            return;
        }
        start();
    }

    async function start() {
        if (running) return;
        running = true;
        els.resume.hidden = true;
        els.input.disabled = true;
        showError('');
        for (const job of jobs) {
            if (job.done || job.skip) continue;
            await sendOne(job);
        }
        running = false;
        els.input.disabled = false;
        els.input.value = '';
        if (jobs.length && jobs.every((j) => j.done || j.skip || j.failed)) {
            if (jobs.some((j) => j.failed)) setState('error'); else if (jobs.some((j) => j.done)) setState('done');
        }
    }

    async function sendOne(job) {
        const { file } = job;
        els.progress.hidden = false;
        els.name.textContent = file.name;
        els.fill.classList.remove('done');
        meter.reset();
        lastState = null;
        current = job.offset || 0;
        paint(current, file.size);
        setItem(job, 'Sending');
        try {
            await sendFile({
                api: config.api,
                fetchFn: (u, i) => fetch(u, i),
                sleep,
                digest,
                file,
                uploadId: job.uploadId,
                mode: config.mode,
                chunkBytes: config.chunkBytes,
                // 3 slices in flight (vault-in-core.js DEFAULT_PARALLEL). A literal, not an import: a cached older
                // core without that export would otherwise stop the page loading; it just ignores the option.
                parallel: 3,
                maxParallel: 6,   // vault-in-core.js MAX_PARALLEL: grows while the measured rate keeps rising
                onUploadId(id) { job.uploadId = id; store.set(job.key, { uploadId: id }); },
                onState(s) {
                    if (s === lastState) return;
                    lastState = s;
                    meter.reset();
                    if (s === 'uploading') meter.add(current);
                    setState(s);
                    paint(current, file.size);
                },
                onProgress(offset, size) {
                    current = offset;
                    if (lastState === 'uploading') meter.add(offset);
                    paint(offset, size);
                }
            });
            job.done = true;
            store.set(job.key, { uploadId: job.uploadId, done: true });
            els.fill.classList.add('done');
            paint(file.size, file.size);
            setItem(job, 'Done');
            setState(jobs.every((j) => j.done || j.skip || j.failed) ? 'done' : 'uploading');
        } catch (err) {
            if (err instanceof UploadError && err.code === 'locked') { relock(); return; }
            job.failed = true;
            const gone = err instanceof UploadError && (err.status === 404 || err.status === 410 || err.code === 'gone');
            if (gone && job.key) store.remove(job.key);
            setItem(job, 'Failed');
            setState('error');
            showError((job.file.name ? job.file.name + ': ' : '') + (err && err.message ? err.message : 'The upload stopped.'));
        }
    }

    // ---- wiring ----------------------------------------------------------------------------
    els.input.addEventListener('change', () => pick(els.input.files));
    els.resumeBtn.addEventListener('click', start);
    for (const ev of ['dragenter', 'dragover']) {
        els.drop.addEventListener(ev, (e) => { e.preventDefault(); els.drop.classList.add('over'); });
    }
    for (const ev of ['dragleave', 'drop']) {
        els.drop.addEventListener(ev, (e) => { e.preventDefault(); els.drop.classList.remove('over'); });
    }
    els.drop.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files) pick(e.dataTransfer.files); });
    // A file dropped beside the drop area must not make the browser navigate away from a running upload.
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());
}

main();
